// Auth: a signed session cookie for the web app, named API keys for agents and integrations.
// Signing in from a browser Trove hasn't seen takes a second step (lib/signin.ts): a code sent to
// your Telegram, or one of your API keys. Approved browsers keep a signed device cookie.
// TROVE_SESSION_EPOCH: set or change it to sign out every browser and forget every approved one.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from './env';

export const SESSION_COOKIE = 'trove_session';
export const SESSION_DAYS = 120;
export const DEVICE_COOKIE = 'trove_device';
/** Browsers keep a cookie at most 400 days. */
export const DEVICE_DAYS = 400;
/** How long a sign-in code sent to Telegram works. */
export const CODE_MINUTES = 10;

const hmac = (v: string, secret: string) => createHmac('sha256', secret).update(v).digest('base64url');

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** What a token signs: the epoch joins in once it is set, so changing it voids every older token. */
const signed = (v: string) => {
  const epoch = process.env.TROVE_SESSION_EPOCH?.trim();
  return epoch ? `${v}.${epoch}` : v;
};

export function signSession(secret = env().sessionSecret) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return `${exp}.${hmac(signed(String(exp)), secret)}`;
}

export function verifySession(value: string | undefined | null, secret = env().sessionSecret) {
  if (!value) return false;
  const [exp, sig] = value.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, hmac(signed(exp), secret));
}

/** A browser you approved: it signs in with the password alone. */
export function signDevice(secret = env().sessionSecret) {
  const id = randomBytes(9).toString('base64url');
  const exp = Date.now() + DEVICE_DAYS * 864e5;
  return `${id}.${exp}.${hmac(signed(`device.${id}.${exp}`), secret)}`;
}

export function verifyDevice(value: string | undefined | null, secret = env().sessionSecret) {
  if (!value) return false;
  const [id, exp, sig] = value.split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, hmac(signed(`device.${id}.${exp}`), secret));
}

// A sign-in waiting for its code. The code is derived from the challenge with the secret, so
// nothing is stored, and only the challenges Trove handed out (signed, short-lived) have one.
const codeFor = (nonce: string, secret: string) => String(createHmac('sha256', secret).update(signed(`code.${nonce}`)).digest().readUInt32BE(0) % 1_000_000).padStart(6, '0');

export function newChallenge(secret = env().sessionSecret) {
  const nonce = randomBytes(12).toString('base64url');
  const exp = Date.now() + CODE_MINUTES * 60e3;
  return { token: `${nonce}.${exp}.${hmac(signed(`challenge.${nonce}.${exp}`), secret)}`, code: codeFor(nonce, secret) };
}

/** The challenge's id when it is genuine and unexpired, else null. */
export function openChallenge(token: string, secret = env().sessionSecret): string | null {
  const [nonce, exp, sig] = String(token || '').split('.');
  if (!nonce || !exp || !sig || Number(exp) < Date.now()) return null;
  return safeEqual(sig, hmac(signed(`challenge.${nonce}.${exp}`), secret)) ? nonce : null;
}

export const codeMatches = (nonce: string, code: string, secret = env().sessionSecret) => /^\d{6}$/.test(code) && safeEqual(code, codeFor(nonce, secret));

export function checkPassword(pw: string) {
  const want = env().password;
  return !!want && safeEqual(hmac(pw, 'pw'), hmac(want, 'pw'));
}

export function apiKeyName(token: string | null | undefined): string | null {
  if (!token) return null;
  for (const k of env().apiKeys) if (safeEqual(hmac(token, 'k'), hmac(k.key, 'k'))) return k.name;
  return null;
}

export function cookieValue(header: string | null, name: string) {
  return header?.split(/;\s*/).find((c) => c.startsWith(name + '='))?.slice(name.length + 1) || null;
}

export type Caller = { kind: 'session' | 'key'; via: string };

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Did a page on Trove itself make this request? Browsers send cookies along with requests other
 * sites trigger, so a request that changes something only counts its session cookie when it comes
 * from Trove's own pages (cross-site request forgery). Apps and scripts send neither header.
 */
export function fromTrove(req: Request) {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.get('origin');
  if (!origin) return true;
  if (/^(chrome|moz|safari-web)-extension:\/\//.test(origin)) return true;
  let host = '';
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = [new URL(req.url).host, req.headers.get('x-forwarded-host'), req.headers.get('host')].filter(Boolean);
  return hosts.includes(host);
}

/** The API key a request carries: Authorization: Bearer <key>, or X-API-Key (never the URL, where keys end up in logs and history). */
export function requestKey(req: Request) {
  const auth = req.headers.get('authorization');
  const bearer = auth?.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
  return bearer || req.headers.get('x-api-key');
}

/** Who is calling? Session cookie (web app), or an API key (agents, Shortcuts, extension, iOS app). */
export function caller(req: Request): Caller | null {
  const name = apiKeyName(requestKey(req));
  if (name) return { kind: 'key', via: name };
  if (verifySession(cookieValue(req.headers.get('cookie'), SESSION_COOKIE)) && fromTrove(req)) return { kind: 'session', via: '' };
  return null;
}

/** Vercel Cron (Authorization: Bearer <CRON_SECRET>). */
export function isCron(req: Request) {
  const secret = env().cronSecret;
  return !!secret && safeEqual(req.headers.get('authorization') || '', `Bearer ${secret}`);
}

export const json = (data: unknown, init: ResponseInit = {}) =>
  Response.json(data, { ...init, headers: { 'cache-control': 'no-store', ...(init.headers || {}) } });

export const unauthorized = () => json({ error: 'Unauthorized: sign in or pass Authorization: Bearer <api key>' }, { status: 401, headers: { 'www-authenticate': 'Bearer realm="trove"' } });

/** Wrap a route handler with auth + JSON error handling. */
export function guarded<C>(handler: (req: Request, who: Caller, ctx: C) => Promise<Response>) {
  return async (req: Request, ctx: C) => {
    const who = caller(req);
    if (!who) return unauthorized();
    try {
      return await handler(req, who, ctx);
    } catch (e: any) {
      const status = e?.status && e.status >= 400 && e.status < 600 ? (e.status === 401 ? 502 : e.status) : 500;
      return json({ error: e?.message || String(e) }, { status });
    }
  };
}
