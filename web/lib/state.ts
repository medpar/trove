// Small JSON documents Trove keeps outside Notion: feed subscriptions, followed shows and their
// catalogs, sync bookkeeping, encrypted sign-ins and a few caches (search index, sidebar counts).
//
// Where they live:
//   TROVE_STATE_URL   a key-value store behind the Cloudflare worker in workers/ai
//                     (https://<worker>/state, Workers KV: free, no Vercel usage). The worker checks
//                     TROVE_STATE_KEY, or AI_API_KEY when it is the same worker as AI_BASE_URL.
//   otherwise         the project's private Vercel Blob store (BLOB_READ_WRITE_TOKEN). Hobby counts
//                     every read and write there, and suspends the store past the monthly limits.
//
// With a state URL set, a document not found there is looked up once in the Blob store (where
// older Trove versions kept everything) and copied over, so moving needs no manual step. While
// that store can't be read (a suspended Hobby store answers 403), the document counts as absent
// and the lookup is retried a few hours later.
//
// Errors are thrown, never reported as "absent": treating a failed read as empty is how a
// transient outage turns into fresh state overwriting the real one. Last writer wins.
import 'server-only';

type Kv = { url: string; key: string };

function kvConfig(): Kv | null {
  const url = process.env.TROVE_STATE_URL?.trim().replace(/\/+$/, '');
  if (!url) return null;
  let key = process.env.TROVE_STATE_KEY?.trim() || '';
  // Same worker as the AI relay: it shares that secret.
  if (!key && process.env.AI_BASE_URL && process.env.AI_API_KEY) {
    try {
      if (new URL(url).origin === new URL(process.env.AI_BASE_URL).origin) key = process.env.AI_API_KEY.trim();
    } catch { /* not a URL */ }
  }
  return key ? { url, key } : null;
}

/** A Vercel Blob store connected to the project (large uploads, and state without a state URL). */
export const blobReady = () => !!(process.env.BLOB_READ_WRITE_TOKEN || (process.env.BLOB_STORE_ID && process.env.VERCEL_OIDC_TOKEN));

export const stateReady = () => !!kvConfig() || blobReady();

/** Where state lives, for Settings. */
export const stateBackend = () => (kvConfig() ? 'kv' : blobReady() ? 'blob' : null);

class StateError extends Error {
  constructor(
    message: string,
    public status = 502,
  ) {
    super(message);
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms * ((globalThis as any).__TROVE_TIME_SCALE__ ?? 1)));

// ---------- Workers KV (through the worker) ----------

async function kvFetch(kv: Kv, name: string, init: RequestInit & { timeout?: number } = {}): Promise<Response> {
  const { timeout = 15_000, ...rest } = init;
  let last: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${kv.url}/${name}`, { ...rest, headers: { authorization: `Bearer ${kv.key}`, ...(rest.headers || {}) }, signal: AbortSignal.timeout(timeout), cache: 'no-store' });
      // KV takes one write per second per key; a busy worker or a hiccup is worth another try.
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        last = new StateError(`State store ${res.status}`);
        await wait(1100 * (attempt + 1));
        continue;
      }
      return res;
    } catch (e) {
      last = e;
      if (attempt < 2) await wait(500 * (attempt + 1));
    }
  }
  throw new StateError(`State store unreachable: ${(last as Error)?.message || last}`);
}

async function kvRead(kv: Kv, name: string): Promise<string | null> {
  const res = await kvFetch(kv, name);
  if (res.status === 404) return null;
  if (!res.ok) throw new StateError(`State store ${res.status} reading ${name}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return res.text();
}

async function kvWrite(kv: Kv, name: string, body: string) {
  const res = await kvFetch(kv, name, { method: 'PUT', body, headers: { 'content-type': 'application/json' }, timeout: 30_000 });
  if (!res.ok) throw new StateError(`State store ${res.status} writing ${name}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
}

// ---------- Vercel Blob ----------

/** The Blob store's own answer: the text, null when there is no such document, 'unavailable' when it won't say. */
async function blobRead(name: string): Promise<string | null | 'unavailable'> {
  const { get } = await import('@vercel/blob');
  try {
    const r = await get(`state/${name}`, { access: 'private', useCache: false });
    if (!r) return null;
    if (r.statusCode !== 200 || !r.stream) return 'unavailable';
    return await new Response(r.stream).text();
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (/not.?found|404|does not exist/i.test(msg)) return null;
    return 'unavailable';
  }
}

async function blobWrite(name: string, body: string) {
  const { put } = await import('@vercel/blob');
  await put(`state/${name}`, body, { access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json' });
}

// ---------- moving from Blob to KV ----------

const LEGACY_RETRY_MS = 6 * 3600e3;
let legacyDownUntil = 0;

/** A document missing from KV: copy it from the Blob store if it is there (once). */
async function fromLegacy(kv: Kv, name: string): Promise<string | null> {
  if (!blobReady() || Date.now() < legacyDownUntil) return null;
  // Another instance found the Blob store unreadable a moment ago: don't ask it again yet.
  const down = Number(await kvRead(kv, '_legacy/down').catch(() => null)) || 0;
  if (Date.now() < down) {
    legacyDownUntil = down;
    return null;
  }
  const text = await blobRead(name);
  if (text === 'unavailable') {
    legacyDownUntil = Date.now() + LEGACY_RETRY_MS;
    await kvWrite(kv, '_legacy/down', String(legacyDownUntil)).catch(() => {});
    return null;
  }
  // Found or not, remember the answer in KV so the Blob store is never asked about it again.
  await kvWrite(kv, name, text ?? 'null');
  return text;
}

// ---------- API ----------

export async function readState<T>(name: string): Promise<T | null> {
  const kv = kvConfig();
  let text: string | null;
  if (kv) {
    text = await kvRead(kv, name);
    if (text === null) text = await fromLegacy(kv, name);
  } else if (blobReady()) {
    const r = await blobRead(name);
    if (r === 'unavailable') throw new StateError(`The Vercel Blob store can't be read (suspended?): ${name}`);
    text = r;
  } else return null;
  if (text === null || text === '' || text === 'null') return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new StateError(`Stored ${name} is not valid JSON`, 500);
  }
}

export async function writeState(name: string, data: unknown): Promise<void> {
  const body = JSON.stringify(data ?? null);
  const kv = kvConfig();
  if (kv) return kvWrite(kv, name, body);
  if (blobReady()) return blobWrite(name, body);
  throw new StateError('Trove keeps settings in a key-value store: set TROVE_STATE_URL (workers/ai) or connect a Vercel Blob store (BLOB_READ_WRITE_TOKEN)', 501);
}
