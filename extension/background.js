// CivicReady service worker: the only part of the extension that talks to the CivicReady server.
// For HTML forms it receives field *labels* only (never values). For PDFs, images, and general pages
// it can capture the visible viewport or page text on explicit user request, and caches per content hash.
import { getSettings } from './lib/i18n.js';

/** In-flight requests, so two quick clicks cost one call. */
const pending = new Map();
/** Short-lived in-memory PDF transfers from content script to viewer.html. */
const pendingPdfs = new Map();
const MAX_CAPTURE_EDGE = 1600;

async function sha256(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Captures the visible tab as a resized JPEG (<= 1600 px edge) using OffscreenCanvas.
 * When `cropRect` is supplied in viewport CSS pixels, crops to that element before scaling.
 * @param {number} windowId
 * @param {{ left: number, top: number, width: number, height: number, viewportWidth: number, viewportHeight: number }} [cropRect]
 */
async function captureTabJpeg(windowId, cropRect) {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 88 });
  const rawBlob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(rawBlob);
  try {
    let sx = 0;
    let sy = 0;
    let sw = bitmap.width;
    let sh = bitmap.height;

    if (
      cropRect &&
      cropRect.viewportWidth > 0 &&
      cropRect.viewportHeight > 0 &&
      cropRect.width >= 20 &&
      cropRect.height >= 20
    ) {
      const scaleX = bitmap.width / cropRect.viewportWidth;
      const scaleY = bitmap.height / cropRect.viewportHeight;
      const rx = Math.max(0, Math.round(cropRect.left * scaleX));
      const ry = Math.max(0, Math.round(cropRect.top * scaleY));
      const rw = Math.min(bitmap.width - rx, Math.round(cropRect.width * scaleX));
      const rh = Math.min(bitmap.height - ry, Math.round(cropRect.height * scaleY));
      if (rw >= 20 && rh >= 20) {
        sx = rx;
        sy = ry;
        sw = rw;
        sh = rh;
      }
    }

    const scale = Math.min(1, MAX_CAPTURE_EDGE / Math.max(sw, sh));
    const outW = Math.max(1, Math.round(sw * scale));
    const outH = Math.max(1, Math.round(sh * scale));
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
    const jpegBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.86 });
    return { mimeType: 'image/jpeg', data: await blobToBase64(jpegBlob) };
  } finally {
    bitmap.close();
  }
}

/**
 * @param {{ page: { title: string, host: string, headings: string[] }, path: string, fields: { id: string, label: string, type: string, required: boolean, options?: string[] }[] }} scan
 */
async function guideFor(scan) {
  const { language, backendUrl } = await getSettings();
  const structure = await sha256(JSON.stringify(scan.fields.map((f) => [f.id, f.label, f.type, f.required, f.options ?? []])));
  const key = `guide:${scan.page.host}${scan.path}:${language}:${structure}`;
  const cached = (await chrome.storage.session.get(key))[key];
  if (cached) return cached;
  if (pending.has(key)) return pending.get(key);

  const work = (async () => {
    const response = await fetch(new URL('/api/assist/form', backendUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page: scan.page, fields: scan.fields, language }),
      signal: AbortSignal.timeout(60_000),
      credentials: 'omit',
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      throw Object.assign(new Error(body?.error?.message ?? `HTTP ${response.status}`), { code: body?.error?.code ?? 'SERVER_ERROR' });
    }
    await chrome.storage.session.set({ [key]: body.data }).catch(() => {});
    return body.data;
  })();
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}

/**
 * Calls `POST /api/assist/content` for PDFs, images, general webpages, or text selections.
 * @param {{ mode?: string, page?: any, image?: { mimeType: string, data: string } }} payload
 */
async function contentGuideFor(payload) {
  const { language, backendUrl } = await getSettings();
  const digest = await sha256(JSON.stringify([
    payload.mode ?? 'auto',
    payload.page ?? {},
    payload.image?.data ?? '',
  ]));
  const key = `content:v3:${language}:${digest}`;
  const cached = (await chrome.storage.session.get(key))[key];
  if (cached) return cached;
  if (pending.has(key)) return pending.get(key);

  const work = (async () => {
    let response;
    try {
      response = await fetch(new URL('/api/assist/content', backendUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, language }),
        signal: AbortSignal.timeout(95_000),
        credentials: 'omit',
      });
    } catch (err) {
      throw Object.assign(new Error(`Could not reach ${backendUrl} (${err?.message ?? err})`), { code: 'NETWORK' });
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      throw Object.assign(new Error(body?.error?.message ?? `HTTP ${response.status}`), { code: body?.error?.code ?? 'SERVER_ERROR' });
    }
    await chrome.storage.session.set({ [key]: body.data }).catch(() => {});
    return body.data;
  })();
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}

/**
 * Sends a follow-up chat turn from the extension bubble to `POST /api/assist/chat`.
 * @param {{ message: string, history?: { role: 'user' | 'assistant', content: string }[], context?: any }} payload
 */
async function chatAssist(payload) {
  const { language, backendUrl } = await getSettings();
  let response;
  try {
    response = await fetch(new URL('/api/assist/chat', backendUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, language }),
      signal: AbortSignal.timeout(45_000),
      credentials: 'omit',
    });
  } catch (err) {
    throw Object.assign(new Error(`Could not reach ${backendUrl} (${err?.message ?? err})`), { code: 'NETWORK' });
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    throw Object.assign(new Error(body?.error?.message ?? `HTTP ${response.status}`), { code: body?.error?.code ?? 'SERVER_ERROR' });
  }
  return body.data;
}

async function ensureContentScript(tabId) {
  try {
    const hello = await chrome.tabs.sendMessage(tabId, { type: 'civic:hello' });
    if (hello) return true;
  } catch { /* not injected yet */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch {
    return false;
  }
}

// ---------- Context menus (right-click on page, PDF, image, or selected text) ----------

function setupContextMenus() {
  const ignoreErr = () => { void chrome.runtime.lastError; };
  chrome.contextMenus.removeAll(() => {
    ignoreErr();
    chrome.contextMenus.create({
      id: 'civicready-scan-page',
      title: 'CivicReady: Scan & explain this page / PDF',
      contexts: ['page', 'frame'],
    }, ignoreErr);
    chrome.contextMenus.create({
      id: 'civicready-scan-image',
      title: 'CivicReady: Explain this image',
      contexts: ['image'],
    }, ignoreErr);
    chrome.contextMenus.create({
      id: 'civicready-scan-selection',
      title: 'CivicReady: Explain selected text',
      contexts: ['selection'],
    }, ignoreErr);
  });
}

chrome.runtime.onInstalled.addListener(() => setupContextMenus());
chrome.runtime.onStartup?.addListener(() => setupContextMenus());

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  const isPdfUrl = /\.pdf([?#].*)?$/i.test(tab.url ?? '');
  const injected = await ensureContentScript(tab.id);
  if (!injected) {
    if (isPdfUrl) {
      await openPdfViewer({ url: tab.url, title: tab.title, tabId: tab.id });
    }
    return;
  }
  if (info.menuItemId === 'civicready-scan-image') {
    await chrome.tabs.sendMessage(tab.id, { type: 'civic:scan-content', mode: 'image', srcUrl: info.srcUrl }).catch(() => {});
  } else if (info.menuItemId === 'civicready-scan-selection') {
    await chrome.tabs.sendMessage(tab.id, { type: 'civic:scan-content', mode: 'selection', selectionText: info.selectionText }).catch(() => {});
  } else {
    await chrome.tabs.sendMessage(tab.id, { type: 'civic:scan-content', mode: 'auto', forceVisual: true }).catch(() => {});
  }
});

function buildViewerUrl({ url = '', title = '', base64, embed = false }) {
  const now = Date.now();
  for (const [k, v] of pendingPdfs) {
    if (v.expires < now) pendingPdfs.delete(k);
  }
  const params = new URLSearchParams();
  if (url) params.set('url', url);
  if (title) params.set('title', title);
  if (embed) params.set('embed', '1');
  if (base64) {
    const token = crypto.randomUUID();
    pendingPdfs.set(token, { base64, expires: now + 120_000 });
    params.set('token', token);
  }
  return chrome.runtime.getURL(`viewer.html?${params.toString()}`);
}

async function openPdfViewer({ url = '', title = '', base64, tabId }) {
  const viewerUrl = buildViewerUrl({ url, title, base64, embed: false });
  if (tabId !== undefined) {
    await chrome.tabs.update(tabId, { url: viewerUrl });
  } else {
    await chrome.tabs.create({ url: viewerUrl });
  }
}

// ---------- Live pages: the CivicReady tab shows the portal page the person has open ----------
// Each portal tab with the helper on reports its labels (never values). CivicReady tabs connect a
// port named 'civic-live' (through the content script relay) and receive every change.

/** Open CivicReady tabs. */
const livePorts = new Set();

/** tabId → { scan, focus, at }. Kept in session storage so a service-worker restart doesn't lose it. */
async function livePages() {
  return (await chrome.storage.session.get('livePages')).livePages ?? {};
}
async function saveLivePages(pages) {
  await chrome.storage.session.set({ livePages: pages });
}
/** Live-page updates run one at a time, so two quick reports can't overwrite each other. */
let liveQueue = Promise.resolve();
function enqueue(work) {
  liveQueue = liveQueue.then(work).catch(() => {});
}
function broadcast(message) {
  for (const port of livePorts) {
    try { port.postMessage(message); } catch { livePorts.delete(port); }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'civic-live') return;
  livePorts.add(port);
  port.onDisconnect.addListener(() => livePorts.delete(port));
  port.onMessage.addListener(async (message) => {
    if (message?.type === 'hello') {
      const pages = await livePages();
      port.postMessage({ type: 'live:pages', pages: Object.entries(pages).map(([tabId, page]) => ({ tabId: Number(tabId), ...page })) });
    } else if (message?.type === 'enable' && typeof message.host === 'string' && /^[a-z0-9.-]{1,253}$/i.test(message.host)) {
      // "Help me on this site": remember the host, and switch on any tab already open there.
      const host = message.host.toLowerCase();
      const { alwaysHosts = [] } = await chrome.storage.local.get('alwaysHosts');
      if (!alwaysHosts.includes(host)) await chrome.storage.local.set({ alwaysHosts: [...alwaysHosts, host] });
      for (const tab of await chrome.tabs.query({})) {
        if (tab.id !== undefined) chrome.tabs.sendMessage(tab.id, { type: 'civic:start-if-host', host }).catch(() => {});
      }
    }
  });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const pages = await livePages();
  if (!pages[tabId]) return;
  delete pages[tabId];
  await saveLivePages(pages);
  broadcast({ type: 'live:gone', tabId });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'civic:assist') {
    guideFor(message.scan).then(
      (data) => sendResponse({ ok: true, data }),
      (error) => sendResponse({ ok: false, code: error.code ?? 'NETWORK', message: String(error.message ?? error) }),
    );
    return true;
  }
  if (message?.type === 'civic:assist-content') {
    contentGuideFor(message.payload).then(
      (data) => sendResponse({ ok: true, data }),
      (error) => sendResponse({ ok: false, code: error.code ?? 'NETWORK', message: String(error.message ?? error) }),
    );
    return true;
  }
  if (message?.type === 'civic:assist-chat') {
    chatAssist(message.payload).then(
      (data) => sendResponse({ ok: true, data }),
      (error) => sendResponse({ ok: false, code: error.code ?? 'NETWORK', message: String(error.message ?? error) }),
    );
    return true;
  }
  if (message?.type === 'civic:prepare-pdf-embed') {
    const viewerUrl = buildViewerUrl({
      url: typeof message.url === 'string' ? message.url : '',
      title: typeof message.title === 'string' ? message.title : '',
      base64: typeof message.base64 === 'string' ? message.base64 : undefined,
      embed: true,
    });
    sendResponse({ ok: true, viewerUrl });
    return false;
  }
  if (message?.type === 'civic:open-pdf-viewer') {
    openPdfViewer({
      url: typeof message.url === 'string' ? message.url : '',
      title: typeof message.title === 'string' ? message.title : '',
      base64: typeof message.base64 === 'string' ? message.base64 : undefined,
      tabId: message.tabId ?? sender.tab?.id,
    }).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, message: String(error.message ?? error) }),
    );
    return true;
  }
  if (message?.type === 'civic:take-pdf' && typeof message.token === 'string') {
    const entry = pendingPdfs.get(message.token);
    pendingPdfs.delete(message.token);
    sendResponse(entry ? { ok: true, base64: entry.base64 } : { ok: false });
    return false;
  }
  if (message?.type === 'civic:fetch-pdf' && typeof message.url === 'string') {
    (async () => {
      const url = new URL(message.url);
      if (!/^https?:$/.test(url.protocol)) throw new Error('Unsupported PDF URL');
      const res = await fetch(url.href, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      if (buf.byteLength > 20 * 1024 * 1024) throw new Error('PDF too large');
      return { base64: await blobToBase64(new Blob([buf])) };
    })().then(
      ({ base64 }) => sendResponse({ ok: true, base64 }),
      (error) => sendResponse({ ok: false, message: String(error.message ?? error) }),
    );
    return true;
  }
  if (message?.type === 'civic:capture-tab') {
    const windowId = message.windowId ?? sender.tab?.windowId;
    if (windowId === undefined) {
      sendResponse({ ok: false, code: 'NO_WINDOW', message: 'No active browser window.' });
      return false;
    }
    captureTabJpeg(windowId, message.cropRect).then(
      (image) => sendResponse({ ok: true, image }),
      (error) => sendResponse({ ok: false, code: 'CAPTURE_ERROR', message: String(error.message ?? error) }),
    );
    return true;
  }
  if (message?.type === 'civic:capture-and-assist') {
    (async () => {
      const image = await captureTabJpeg(message.windowId);
      const data = await contentGuideFor({
        mode: message.mode ?? 'auto',
        page: message.page ?? {},
        image,
      });
      return data;
    })().then(
      (data) => sendResponse({ ok: true, data }),
      (error) => sendResponse({ ok: false, code: error.code ?? 'NETWORK', message: String(error.message ?? error) }),
    );
    return true;
  }

  const tabId = sender.tab?.id;
  if (tabId !== undefined && message?.type === 'civic:live') {
    enqueue(async () => {
      const pages = await livePages();
      pages[tabId] = { scan: message.scan, focus: message.focus ?? null, at: Date.now() };
      await saveLivePages(pages);
      broadcast({ type: 'live:page', tabId, ...pages[tabId] });
    });
    return false;
  }
  if (tabId !== undefined && message?.type === 'civic:live-focus') {
    enqueue(async () => {
      const pages = await livePages();
      if (!pages[tabId]) return;
      pages[tabId].focus = typeof message.id === 'string' ? message.id : null;
      await saveLivePages(pages);
      broadcast({ type: 'live:focus', tabId, focus: pages[tabId].focus });
    });
    return false;
  }
  if (tabId !== undefined && message?.type === 'civic:live-stop') {
    enqueue(async () => {
      const pages = await livePages();
      delete pages[tabId];
      await saveLivePages(pages);
      broadcast({ type: 'live:gone', tabId });
    });
    return false;
  }
  if (message?.type === 'civic:status' && sender.tab?.id !== undefined) {
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#7A243B' });
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: message.active ? 'ON' : '' });
  }
  return false;
});
