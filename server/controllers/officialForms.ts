import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { formMapIds, getFormMap } from '../../src/data/forms';
import type { FormMap } from '../../src/data/forms/schema';
import { ApiError } from '../errors';

/** `same`: the live official PDF is the one our guide was mapped on. `changed`: the office has replaced it. `fallback`: their site was unreachable, so our saved copy is served. */
export type OfficialFormStatus = 'same' | 'changed' | 'fallback';

export interface OfficialForm {
  bytes: Buffer;
  status: OfficialFormStatus;
  lastModified?: string;
  checkedAt: string;
  sourceUrl: string;
}

const TTL = 6 * 60 * 60 * 1000;
const MAX_BYTES = 15 * 1024 * 1024;

async function readBundled(file: string) {
  for (const root of ['public', 'dist']) {
    try { return await readFile(path.join(process.cwd(), root, file)); } catch { /* try next */ }
  }
  throw new ApiError(500, 'FORM_FILE_MISSING', 'The saved form copy is missing.');
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let mapsByDigest: Promise<Map<string, FormMap>> | undefined;

/** A filename or URL can refer to a different revision. Match the exact saved PDF bytes. */
export async function findBundledFormMap(digest: string): Promise<FormMap | undefined> {
  mapsByDigest ??= Promise.all(formMapIds.map(async (id) => {
    try {
      const map = await getFormMap(id);
      return map ? [sha(await readBundled(map.file)), map] as const : undefined;
    } catch {
      return undefined;
    }
  })).then((entries) => new Map(entries.filter((entry) => entry !== undefined)));
  return (await mapsByDigest).get(digest);
}

/** Fetches official form PDFs from the department's site (cached 6 h), so people always get the current form. */
export function createOfficialForms(fetcher: typeof fetch = fetch, now = () => Date.now()) {
  const cache = new Map<string, { at: number; form: OfficialForm }>();
  const inflight = new Map<string, Promise<OfficialForm>>();

  async function load(formId: string): Promise<OfficialForm> {
    const map = await getFormMap(formId);
    if (!map) throw new ApiError(404, 'FORM_NOT_FOUND', 'This form has no guide yet.');
    const bundled = await readBundled(map.file);
    const checkedAt = new Date(now()).toISOString();
    try {
      const res = await fetcher(map.source.url, { signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'CivicReady form check' } });
      const type = res.headers.get('content-type') ?? '';
      if (!res.ok || !/pdf/i.test(type)) throw new Error(`status ${res.status} ${type}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_BYTES || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('not a PDF');
      return { bytes, status: sha(bytes) === sha(bundled) ? 'same' : 'changed', lastModified: res.headers.get('last-modified') ?? undefined, checkedAt, sourceUrl: map.source.url };
    } catch {
      return { bytes: bundled, status: 'fallback', checkedAt, sourceUrl: map.source.url };
    }
  }

  return {
    async get(formId: string): Promise<OfficialForm> {
      const hit = cache.get(formId);
      if (hit && now() - hit.at < TTL) return hit.form;
      let pending = inflight.get(formId);
      if (!pending) {
        pending = load(formId).finally(() => inflight.delete(formId));
        inflight.set(formId, pending);
      }
      const form = await pending;
      // A fallback is only kept briefly, so the live form is retried soon.
      cache.set(formId, { at: form.status === 'fallback' ? now() - TTL + 5 * 60 * 1000 : now(), form });
      return form;
    },
  };
}
