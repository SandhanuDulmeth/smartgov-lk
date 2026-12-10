import * as pdfjsLib from './lib/pdfjs/pdf.min.mjs';
import { getSettings, languages, t } from './lib/i18n.js';
import { pdfWidgetBox, snapPdfBox } from './lib/pdf-layout.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdfjs/pdf.worker.min.mjs');

const PAGES_PER_BATCH = 15;
const $ = (id) => document.getElementById(id);

const pdfScroll = $('pdf-scroll');
const docTitleEl = $('doc-title');
const langSelect = $('language');
const zoomLabel = $('zoom-label');
const cardEl = $('card');
const pickerBanner = $('fallback-picker');
const pickerPrompt = $('picker-prompt');
const pickerBtnText = $('picker-btn-text');
const fileInput = $('file-input');

const bubbleFab = $('bubble-fab');
const bubbleBadge = $('bubble-badge');
const bubbleWin = $('bubble-win');
const tabGuideBtn = $('tab-guide');
const tabChatBtn = $('tab-chat');
const viewGuide = $('view-guide');
const viewChat = $('view-chat');
const chatMessagesEl = $('chat-messages');
const chatForm = $('chat-form');
const chatInput = $('chat-input');
const chatSend = $('chat-send');

const isEmbedded = new URLSearchParams(location.search).get('embed') === '1';

let settings = await getSettings();
let zoomScale = 1;
let currentPdfBytes = null;
let currentUrl = '';
let currentTitle = 'PDF Document';
let scanToken = 0;

let activeSession = null;
let bubbleOpen = true;
let activeTab = 'guide';

/** @type {{ role: 'user' | 'assistant', content: string, followUps?: string[] }[]} */
const chatHistory = [];
let chatBusy = false;
let chatContextOverride = null;

/** @type {Map<string, { item: any, pin: HTMLButtonElement, boxEl: HTMLDivElement }>} */
const pins = new Map();
let openId;
let hoverCard = false;
let closeTimer = 0;

const tr = (key, vars) => t(settings.language, key, vars);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function applyToolbarStrings() {
  document.documentElement.lang = settings.language;
  pickerPrompt.textContent = tr('pdfLoadPrompt');
  pickerBtnText.textContent = tr('choosePdf');
  tabGuideBtn.textContent = tr('tabGuide');
  tabChatBtn.textContent = tr('tabChat');
  chatInput.placeholder = tr('chatPlaceholder');
  chatSend.textContent = tr('send');
}

for (const { code, name } of languages) {
  langSelect.append(new Option(name, code, false, code === settings.language));
}
applyToolbarStrings();

function setBubbleOpen(open) {
  bubbleOpen = open;
  bubbleWin.hidden = !open;
}

function setBubbleTab(tab) {
  activeTab = tab;
  const isChat = tab === 'chat';
  tabGuideBtn.classList.toggle('active', !isChat);
  tabGuideBtn.setAttribute('aria-selected', String(!isChat));
  tabChatBtn.classList.toggle('active', isChat);
  tabChatBtn.setAttribute('aria-selected', String(isChat));
  viewGuide.hidden = isChat;
  viewChat.hidden = !isChat;
  if (isChat) {
    renderChat();
    setTimeout(() => chatInput.focus(), 30);
  }
}

function closeViewer() {
  if (isEmbedded && window.parent !== window) {
    window.parent.postMessage({ source: 'civicready-viewer', type: 'close' }, '*');
  } else if (currentUrl && /^https?:|^file:/i.test(currentUrl)) {
    location.href = currentUrl;
  } else {
    window.close();
  }
}

bubbleFab.addEventListener('click', () => setBubbleOpen(!bubbleOpen));
$('bubble-min').addEventListener('click', () => setBubbleOpen(false));
$('bubble-close').addEventListener('click', closeViewer);
$('close-viewer').addEventListener('click', closeViewer);
tabGuideBtn.addEventListener('click', () => setBubbleTab('guide'));
tabChatBtn.addEventListener('click', () => setBubbleTab('chat'));

langSelect.addEventListener('change', async () => {
  settings.language = langSelect.value;
  await chrome.storage.local.set({ language: settings.language });
  applyToolbarStrings();
  if (currentPdfBytes) {
    loadAndScanPdf(currentPdfBytes).catch((error) => renderDrawer(null, String(error?.message ?? error), true));
  }
});

function updateZoom(next) {
  zoomScale = Math.max(0.6, Math.min(2.0, Math.round(next * 10) / 10));
  zoomLabel.textContent = `${Math.round(zoomScale * 100)}%`;
  const baseWidth = Math.max(460, Math.min(920, pdfScroll.clientWidth - 48));
  for (const pageEl of pdfScroll.querySelectorAll('.pdf-page')) {
    pageEl.style.width = `${Math.round(baseWidth * zoomScale)}px`;
  }
  placeCard();
}

$('zoom-in').addEventListener('click', () => updateZoom(zoomScale + 0.1));
$('zoom-out').addEventListener('click', () => updateZoom(zoomScale - 0.1));

cardEl.addEventListener('mouseenter', () => { hoverCard = true; clearTimeout(closeTimer); });
cardEl.addEventListener('mouseleave', () => { hoverCard = false; scheduleClose(); });
pdfScroll.addEventListener('scroll', () => placeCard(), { passive: true });
addEventListener('resize', () => placeCard(), { passive: true });
addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCard(); });

function syncActiveItem(id) {
  for (const node of viewGuide.querySelectorAll('.field-item')) {
    node.classList.toggle('active', node.dataset.fieldId === id);
  }
}

// ---------- In-bubble Chat ----------

function renderChat() {
  chatMessagesEl.replaceChildren();
  chatMessagesEl.append(el('div', 'chat-msg intro', tr('chatIntro')));

  for (const msg of chatHistory) {
    const msgEl = el('div', `chat-msg ${msg.role}`, msg.content);
    chatMessagesEl.append(msgEl);
    if (msg.role === 'assistant' && msg.followUps?.length) {
      const chips = el('div', 'chat-followups');
      for (const prompt of msg.followUps) {
        const btn = el('button', 'chat-chip', prompt);
        btn.type = 'button';
        btn.addEventListener('click', () => { void sendChatQuestion(prompt); });
        chips.append(btn);
      }
      chatMessagesEl.append(chips);
    }
  }

  if (chatBusy) {
    chatMessagesEl.append(el('div', 'chat-msg assistant', tr('thinking')));
  }
  chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
}

async function sendChatQuestion(message, fieldOverride) {
  const cleanMsg = String(message ?? '').trim();
  if (!cleanMsg || chatBusy) return;
  if (fieldOverride) chatContextOverride = fieldOverride;

  setBubbleOpen(true);
  setBubbleTab('chat');
  chatHistory.push({ role: 'user', content: cleanMsg });
  chatBusy = true;
  chatInput.value = '';
  chatSend.disabled = true;
  renderChat();

  const guide = activeSession?.aggregated;
  const context = {
    title: guide?.title || currentTitle,
    contentType: 'pdf',
    ...(guide?.summary ? { summary: guide.summary.slice(0, 1200) } : {}),
    ...(guide?.matchedServiceId ? { serviceId: guide.matchedServiceId } : {}),
    ...(chatContextOverride ?? {}),
  };

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'civic:assist-chat',
      payload: {
        message: cleanMsg,
        history: chatHistory.slice(0, -1).slice(-8).map(({ role, content }) => ({ role, content })),
        context,
      },
    });
    if (response?.ok && response.data?.reply) {
      chatHistory.push({ role: 'assistant', content: response.data.reply, followUps: response.data.followUps ?? [] });
    } else {
      chatHistory.push({ role: 'assistant', content: response?.message || tr('serverErrorContent') });
    }
  } catch (err) {
    chatHistory.push({ role: 'assistant', content: String(err?.message ?? err) });
  } finally {
    chatBusy = false;
    chatSend.disabled = false;
    renderChat();
    chatInput.focus();
  }
}

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void sendChatQuestion(chatInput.value);
});

// ---------- Field Pin Cards ----------

function renderCard(item, docTitle) {
  cardEl.replaceChildren();
  const titleText = item.translatedLabel || item.label;
  const h2 = el('h2', '', titleText);
  if (item.kind !== 'section') {
    h2.append(el('span', item.required ? 'badge' : 'badge opt', tr(item.required ? 'required' : 'optional')));
  }
  cardEl.append(h2);
  if (item.translatedLabel && item.translatedLabel !== item.label) {
    cardEl.append(el('p', 'meta', `${tr('onTheForm')}: ${item.label}`));
  }
  const addSection = (heading, text, cls = '') => {
    const box = el('div', `section ${cls}`);
    box.append(el('h3', '', heading));
    const p = el('p', '', text);
    box.append(p);
    cardEl.append(box);
    return p;
  };
  if (item.whatToWrite) addSection(item.kind === 'section' ? tr('meaning') : tr('whatToWrite'), item.whatToWrite);
  if (item.example) {
    const p = addSection(tr('example'), item.example);
    p.className = 'example';
    p.append(el('small', '', `(${tr('fictional')})`));
  }
  if (item.caution) addSection(tr('caution'), item.caution, 'caution');

  const ask = el('button', 'ask', tr('ask'));
  ask.type = 'button';
  ask.addEventListener('click', () => {
    const q = tr('askQuestion', { label: titleText, form: docTitle || currentTitle });
    closeCard();
    void sendChatQuestion(q, {
      fieldLabel: titleText,
      whatToWrite: item.whatToWrite || '',
      caution: item.caution || '',
    });
  });
  cardEl.append(ask);
}

function openCard(id, docTitle) {
  const rec = pins.get(id);
  if (!rec) return;
  clearTimeout(closeTimer);
  if (openId !== id) {
    const prev = pins.get(openId);
    prev?.pin.classList.remove('active');
    prev?.boxEl.classList.remove('active');
    openId = id;
    renderCard(rec.item, docTitle);
  }
  rec.pin.classList.add('active');
  rec.boxEl.classList.add('active');
  syncActiveItem(id);
  cardEl.hidden = false;
  placeCard();
}

function scheduleClose() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (!hoverCard) closeCard();
  }, 200);
}

function closeCard() {
  const prev = pins.get(openId);
  prev?.pin.classList.remove('active');
  prev?.boxEl.classList.remove('active');
  openId = undefined;
  syncActiveItem('');
  cardEl.hidden = true;
}

function placeCard() {
  if (cardEl.hidden || !openId) return;
  const rec = pins.get(openId);
  if (!rec || !rec.boxEl.isConnected) return closeCard();
  const r = rec.boxEl.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight) {
    cardEl.style.opacity = '0';
    cardEl.style.pointerEvents = 'none';
    return;
  }
  cardEl.style.opacity = '';
  cardEl.style.pointerEvents = 'auto';
  const width = cardEl.offsetWidth || 350;
  const height = cardEl.offsetHeight || 220;
  const left = Math.max(8, Math.min(r.left, innerWidth - width - 16));
  const below = r.bottom + 10;
  const top = below + height <= innerHeight - 8 || r.top - height - 10 < 8 ? below : r.top - height - 10;
  cardEl.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.max(8, top))}px)`;
}

function makeContinueButton(remainingPages) {
  const nextCount = Math.min(PAGES_PER_BATCH, remainingPages);
  const btn = el('button', 'btn-primary', tr('continuePages', { next: nextCount }));
  btn.type = 'button';
  btn.addEventListener('click', () => { void continueScanningBatch(); });
  return btn;
}

function renderDrawer(guide, statusText, isError = false, totalPages = 1, pausedRemaining = 0) {
  const count = guide?.fields?.length ?? 0;
  bubbleBadge.hidden = count === 0;
  bubbleBadge.textContent = String(count);

  viewGuide.replaceChildren();
  if (statusText) {
    viewGuide.append(el('p', `status${isError ? ' error' : ''}`, statusText));
  }
  if (pausedRemaining > 0) {
    const wrap = el('div', 'actions');
    wrap.append(makeContinueButton(pausedRemaining));
    viewGuide.append(wrap);
  }
  if (guide) {
    const pillText = totalPages > 1
      ? `${tr('contentType.pdf')} · ${tr('pagesCount', { n: totalPages })}`
      : tr('contentType.pdf');
    viewGuide.append(el('span', 'type-pill', pillText));
    viewGuide.append(el('h2', '', guide.title));
    if (guide.summary) {
      viewGuide.append(el('h3', '', tr('summaryHeading')));
      viewGuide.append(el('p', '', guide.summary));
    }
    if (guide.keyPoints?.length) {
      viewGuide.append(el('h3', '', tr('keyPointsHeading')));
      const ul = el('ul');
      for (const kp of guide.keyPoints) {
        const li = el('li');
        if (kp.title) li.append(el('strong', '', `${kp.title}: `));
        li.append(document.createTextNode(kp.detail));
        ul.append(li);
      }
      viewGuide.append(ul);
    }
    if (guide.steps?.length) {
      viewGuide.append(el('h3', '', tr('stepsHeading')));
      const ol = el('ol');
      for (const step of guide.steps) ol.append(el('li', '', step));
      viewGuide.append(ol);
    }
    if (guide.fields?.length || guide.pageSummaries?.length) {
      viewGuide.append(el('h3', '', tr('fieldsCount', { n: guide.fields.length })));
      const byPage = new Map();
      for (const ps of guide.pageSummaries ?? []) {
        byPage.set(ps.page, { summary: ps.summary, items: [] });
      }
      for (const item of guide.fields) {
        if (!byPage.has(item.pageNumber)) byPage.set(item.pageNumber, { summary: '', items: [] });
        byPage.get(item.pageNumber).items.push(item);
      }
      for (const [pageNum, group] of [...byPage.entries()].sort((a, b) => a[0] - b[0])) {
        if (totalPages > 1) {
          viewGuide.append(el('div', 'page-group-head', tr('pageLabel', { n: pageNum })));
          if (group.summary && pageNum > 1) {
            viewGuide.append(el('p', 'page-group-summary', group.summary));
          }
        }
        if (group.items.length) {
          const list = el('ul', 'field-list');
          for (const item of group.items) {
            const li = el('li', `field-item${openId === item.id ? ' active' : ''}`);
            li.dataset.fieldId = item.id;
            const head = el('div', 'field-item-head');
            head.append(el('span', 'field-num', String(item.n)));
            const title = item.translatedLabel && item.translatedLabel !== item.label
              ? `${item.translatedLabel} (${item.label})`
              : item.label;
            head.append(el('span', '', title));
            li.append(head);
            if (item.whatToWrite) li.append(el('p', '', item.whatToWrite));
            if (item.example) li.append(el('p', 'ex', `${tr('example')}: ${item.example}`));
            if (item.caution) li.append(el('p', 'warn-txt', `${tr('caution')}: ${item.caution}`));
            li.addEventListener('click', () => {
              const rec = pins.get(item.id);
              if (rec) {
                rec.pin.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
                openCard(item.id, guide.title);
              }
            });
            list.append(li);
          }
          viewGuide.append(list);
        }
      }
    }
    if (guide.service) {
      const docs = guide.service.mandatoryDocuments ?? [];
      viewGuide.append(el('p', '', guide.service.name));
      if (docs.length) {
        viewGuide.append(el('strong', '', tr('documentsNeeded')));
        const ul = el('ul');
        docs.forEach((d) => ul.append(el('li', '', d)));
        viewGuide.append(ul);
      }
    }
    const actions = el('div', 'actions');
    if (pausedRemaining > 0) actions.append(makeContinueButton(pausedRemaining));
    const askBtn = el('button', 'btn-sec', tr('askPage'));
    askBtn.type = 'button';
    askBtn.addEventListener('click', () => {
      void sendChatQuestion(tr('askContentQuestion', { form: guide.title }));
    });
    actions.append(askBtn);
    viewGuide.append(actions);
  }
  viewGuide.append(el('p', 'fine', `${tr('privacy')} ${tr('notOfficial')}`));
}

function canvasToJpegBase64(canvas) {
  const maxEdge = 1600;
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(canvas, 0, 0, w, h);
  const dataUrl = out.toDataURL('image/jpeg', 0.86);
  return { mimeType: 'image/jpeg', data: dataUrl.split(',')[1] };
}

function attachPagePins(overlay, fields, docTitle) {
  for (const item of fields) {
    if (!item.box) continue;
    const [ymin, xmin, ymax, xmax] = item.box;
    const approximate = item.geometry === 'approximate';
    const boxEl = el('div', approximate ? 'vbox approximate' : 'vbox');
    boxEl.style.left = `${(xmin / 10).toFixed(2)}%`;
    boxEl.style.top = `${(ymin / 10).toFixed(2)}%`;
    boxEl.style.width = `${(xmax - xmin) / 10}%`;
    boxEl.style.height = `${(ymax - ymin) / 10}%`;

    const pin = el('button', approximate ? 'pin approximate' : 'pin', String(item.n));
    pin.type = 'button';
    const markerLabel = tr(approximate ? 'approximatePointLabel' : 'pointLabel', { n: item.n });
    pin.setAttribute('aria-label', markerLabel);
    if (approximate) pin.title = markerLabel;
    pin.style.left = `${Math.max(1.5, Math.min(97, xmin / 10)).toFixed(2)}%`;
    pin.style.top = `${Math.max(1.5, Math.min(97, (ymin + ymax) / 20)).toFixed(2)}%`;

    overlay.append(boxEl, pin);
    pins.set(item.id, { item, pin, boxEl });

    const show = () => openCard(item.id, docTitle);
    pin.addEventListener('mouseenter', show);
    pin.addEventListener('focus', show);
    pin.addEventListener('mouseleave', () => scheduleClose());
    pin.addEventListener('click', show);
  }
}

async function scanPageRange(session, startPage, endPage) {
  const { token, pdfDoc, totalPages, parsedHost, aggregated, seenKp, seenSteps } = session;
  const baseWidth = Math.max(460, Math.min(920, pdfScroll.clientWidth - 48));

  pdfScroll.querySelector('.continue-card')?.remove();

  for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
    if (token !== scanToken) return;
    renderDrawer(
      aggregated.summary ? aggregated : null,
      tr('scanningPages', { n: pageNum, total: totalPages }),
      false,
      totalPages,
    );

    const pdfPage = await pdfDoc.getPage(pageNum);
    if (token !== scanToken) return;
    const baseVp = pdfPage.getViewport({ scale: 1 });
    const renderScale = Math.min(1600 / baseVp.width, 2200 / baseVp.height);
    const viewport = pdfPage.getViewport({ scale: renderScale });

    const pageWrap = el('div', 'pdf-page');
    pageWrap.style.width = `${Math.round(baseWidth * zoomScale)}px`;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    pageWrap.style.aspectRatio = `${canvas.width} / ${canvas.height}`;
    const overlay = el('div', 'page-overlay');
    const badge = el('span', 'page-badge', `${tr('pageLabel', { n: pageNum })} / ${totalPages}`);
    pageWrap.append(canvas, overlay, badge);
    pdfScroll.append(pageWrap);

    await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    if (token !== scanToken) return;

    const [textContent, annotations] = await Promise.all([
      pdfPage.getTextContent().catch(() => null),
      pdfPage.getAnnotations({ intent: 'display' }).catch(() => []),
    ]);
    if (token !== scanToken) return;
    const textSnippet = textContent?.items.map((it) => ('str' in it ? it.str : '')).join(' ').replace(/\s+/g, ' ').trim().slice(0, 8000);
    const pdfFields = annotations.flatMap((annotation) => {
      if (annotation.subtype !== 'Widget' || annotation.pushButton || (annotation.annotationFlags & 35)) return [];
      const box = pdfWidgetBox(annotation.rect, viewport);
      if (!box) return [];
      return [{ id: String(annotation.id).slice(0, 80), label: (annotation.alternativeText || annotation.fieldName || '').slice(0, 200), box }];
    }).slice(0, 60);

    const image = canvasToJpegBase64(canvas);
    const response = await chrome.runtime.sendMessage({
      type: 'civic:assist-content',
      payload: {
        mode: 'pdf',
        page: {
          title: String(currentTitle).slice(0, 200),
          host: parsedHost,
          url: currentUrl.slice(0, 500),
          contentType: 'application/pdf',
          headings: [],
          ...(textSnippet ? { textSnippet } : {}),
          pageNumber: pageNum,
          totalPages,
          pdfSha256: session.pdfSha256,
          ...(pdfFields.length ? { pdfFields } : {}),
        },
        image,
      },
    }).catch((error) => ({ ok: false, message: String(error) }));

    if (token !== scanToken) return;
    if (!response?.ok) {
      if (pageNum === 1) {
        renderDrawer(null, response?.message || tr('serverErrorContent'), true, totalPages);
        return;
      }
      continue;
    }

    const data = response.data;
    if (pageNum === 1) {
      aggregated.title = data.title || aggregated.title;
      aggregated.summary = data.summary || '';
      aggregated.matchedServiceId = data.matchedServiceId ?? null;
      docTitleEl.textContent = aggregated.title;
    }
    aggregated.pageSummaries.push({ page: pageNum, summary: data.summary || '' });
    if (!aggregated.service && data.service) aggregated.service = data.service;
    if (!aggregated.matchedServiceId && data.matchedServiceId) aggregated.matchedServiceId = data.matchedServiceId;
    for (const kp of data.keyPoints ?? []) {
      const k = `${kp.title}:${kp.detail}`;
      if (!seenKp.has(k)) { seenKp.add(k); aggregated.keyPoints.push(kp); }
    }
    for (const step of data.steps ?? []) {
      if (!seenSteps.has(step)) { seenSteps.add(step); aggregated.steps.push(step); }
    }

    const baseN = aggregated.fields.length;
    let raster;
    const pageFields = (data.fields ?? []).map((f, idx) => {
      const field = { ...f, id: `p${pageNum}_${f.id}_${baseN + idx}`, n: baseN + idx + 1, pageNumber: pageNum };
      if (!f.box || f.geometry === 'exact') return field;
      if (f.kind !== 'section') {
        raster ??= canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        const snapped = snapPdfBox(f.box, raster);
        if (snapped) return { ...field, box: snapped };
      }
      return { ...field, geometry: 'approximate' };
    });
    aggregated.fields.push(...pageFields);
    attachPagePins(overlay, pageFields, aggregated.title);
    session.nextPage = pageNum + 1;

    renderDrawer(
      aggregated,
      pageNum < endPage ? tr('scanningPages', { n: pageNum + 1, total: totalPages }) : '',
      false,
      totalPages,
    );
  }

  const remaining = totalPages - endPage;
  if (remaining > 0) {
    const pauseMsg = tr('pausedAtPage', { done: endPage, total: totalPages });
    const card = el('div', 'continue-card');
    card.append(el('p', '', pauseMsg));
    card.append(makeContinueButton(remaining));
    pdfScroll.append(card);
    renderDrawer(aggregated, pauseMsg, false, totalPages, remaining);
  } else {
    renderDrawer(
      aggregated,
      aggregated.fields.length ? tr('readyContent', { n: aggregated.fields.length }) : tr('readySummaryOnly'),
      false,
      totalPages,
      0,
    );
  }
}

async function continueScanningBatch() {
  if (!activeSession || activeSession.nextPage > activeSession.totalPages) return;
  const startPage = activeSession.nextPage;
  const endPage = Math.min(activeSession.totalPages, startPage + PAGES_PER_BATCH - 1);
  await scanPageRange(activeSession, startPage, endPage);
}

async function loadAndScanPdf(pdfBytes) {
  const token = ++scanToken;
  currentPdfBytes = pdfBytes;
  pickerBanner.hidden = true;
  closeCard();
  pins.clear();
  pdfScroll.replaceChildren();
  activeSession?.pdfDoc?.destroy?.();
  activeSession = null;
  setBubbleOpen(true);
  setBubbleTab('guide');
  renderDrawer(null, tr('workingVisual'));

  // Copy bytes because PDF.js transfers the ArrayBuffer to its Web Worker.
  const copy = new Uint8Array(pdfBytes);
  const [pdfDoc, digest] = await Promise.all([
    pdfjsLib.getDocument({ data: copy }).promise,
    crypto.subtle.digest('SHA-256', pdfBytes),
  ]);
  if (token !== scanToken) { void pdfDoc.destroy(); return; }

  let parsedHost = '';
  try { parsedHost = new URL(currentUrl).hostname; } catch { /* local file */ }

  activeSession = {
    token,
    pdfDoc,
    pdfSha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    totalPages: pdfDoc.numPages,
    nextPage: 1,
    parsedHost,
    aggregated: {
      contentType: 'pdf',
      title: currentTitle || 'PDF Document',
      summary: '',
      matchedServiceId: null,
      pageSummaries: [],
      keyPoints: [],
      steps: [],
      service: null,
      fields: [],
    },
    seenKp: new Set(),
    seenSteps: new Set(),
  };

  const firstEnd = Math.min(pdfDoc.numPages, PAGES_PER_BATCH);
  await scanPageRange(activeSession, 1, firstEnd);
}

function readUrlViaXhr(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      if ((xhr.status === 200 || xhr.status === 0) && xhr.response?.byteLength) {
        resolve(new Uint8Array(xhr.response));
      } else {
        reject(new Error(`HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.send();
  });
}

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  currentTitle = file.name.slice(0, 200);
  docTitleEl.textContent = currentTitle;
  const bytes = new Uint8Array(await file.arrayBuffer());
  loadAndScanPdf(bytes).catch((error) => renderDrawer(null, String(error?.message ?? error), true));
});

async function init() {
  if (isEmbedded && window.parent !== window) {
    window.parent.postMessage({ source: 'civicready-viewer', type: 'ready' }, '*');
  }
  const params = new URLSearchParams(location.search);
  const transferToken = params.get('token');
  currentUrl = params.get('url') || '';
  let fallbackName = 'PDF Document';
  try {
    fallbackName = decodeURIComponent(currentUrl.split('/').pop() || 'PDF Document');
  } catch { /* ignore malformed percent-encoding */ }
  currentTitle = (params.get('title') || fallbackName).slice(0, 200);
  docTitleEl.textContent = currentTitle;

  if (transferToken) {
    const res = await chrome.runtime.sendMessage({ type: 'civic:take-pdf', token: transferToken }).catch(() => null);
    if (res?.ok && res.base64) {
      const bin = atob(res.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      await loadAndScanPdf(bytes).catch((error) => renderDrawer(null, String(error?.message ?? error), true));
      return;
    }
  }

  if (currentUrl) {
    try {
      const bytes = await readUrlViaXhr(currentUrl);
      if (bytes.byteLength >= 5) {
        await loadAndScanPdf(bytes).catch((error) => renderDrawer(null, String(error?.message ?? error), true));
        return;
      }
    } catch { /* fall through to file picker */ }
  }

  pickerBanner.hidden = false;
  setBubbleOpen(true);
  setBubbleTab('guide');
  renderDrawer(null, '');
}

void init();
