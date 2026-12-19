// Signing in to the web app. The password alone works only in browsers you approved before; a new
// browser (another computer, a phone, a private window, anywhere in the world) also needs the code
// Trove sends to your Telegram, or one of your API keys. That keeps working when you travel, while
// someone who learns the password still can't get in. Wrong guesses are slowed down, limited per
// address and overall, and you hear about them on Telegram.
//   TROVE_NEW_DEVICE_CHECK=off   password only (not recommended)
import 'server-only';
import { apiKeyName, checkPassword, CODE_MINUTES, codeMatches, cookieValue, DEVICE_COOKIE, DEVICE_DAYS, json, newChallenge, openChallenge, SESSION_COOKIE, SESSION_DAYS, signDevice, signSession, verifyDevice } from './auth';
import { env } from './env';
import { esc, telegramConfig, tg } from './telegram';

type Client = { ip: string; where: string; device: string };

const WINDOW = 10 * 60e3;
/** Wrong passwords or codes per address in the window before it has to wait. */
const PER_ADDRESS = 8;
/** Wrong attempts from everywhere in the window before new browsers have to wait (approved ones still sign in). */
const OVERALL = 40;
/** Wrong codes per challenge. */
const CODE_TRIES = 5;
/** A new code at most this often per address: asking again sooner returns the one already sent. */
const RESEND_MS = 30_000;

const failures = new Map<string, { n: number; at: number; alerted?: number }>();
const codeTries = new Map<string, number>();
const lastSent = new Map<string, { token: string; at: number }>();
let recent: number[] = [];

const scaled = (ms: number) => ms * ((globalThis as any).__TROVE_TIME_SCALE__ ?? 1);

/** How a new browser proves it's you: Telegram when the bot is set up, else an API key. */
export function secondFactor(): 'telegram' | 'key' | null {
  if (process.env.TROVE_NEW_DEVICE_CHECK?.trim().toLowerCase() === 'off') return null;
  const t = telegramConfig();
  if (t?.allowed.size) return 'telegram';
  return env().apiKeys.length ? 'key' : null;
}

export function clientOf(req: Request, hint?: unknown): Client {
  const h = req.headers;
  const ip = h.get('x-real-ip') || h.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown address';
  const dec = (v: string | null) => {
    try {
      return v ? decodeURIComponent(v) : '';
    } catch {
      return v || '';
    }
  };
  const code = h.get('x-vercel-ip-country') || '';
  let country = code;
  try {
    if (code) country = new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code;
  } catch { /* keep the code */ }
  const where = [dec(h.get('x-vercel-ip-city')), country].filter(Boolean).join(', ') || 'an unknown place';
  return { ip, where, device: deviceOf(h.get('user-agent') || '', hint) };
}

/** The iOS app signs in with the password or an API key, and has no place to type a code. */
const isApp = (ua: string) => /^Trove-iOS\//.test(ua);

function deviceOf(ua: string, hint?: unknown) {
  if (isApp(ua)) return 'the Trove iOS app';
  let browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /CFNetwork|Darwin/.test(ua) ? 'the Trove app' : 'a browser';
  // Brave looks like Chrome from the server; the sign-in page says so (it only changes this label).
  if (browser === 'Chrome' && hint === 'Brave') browser = 'Brave';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh|Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

/** A message to you (every allowed Telegram user). */
async function notify(html: string) {
  const t = telegramConfig();
  if (!t?.allowed.size) throw new Error('Telegram is not set up');
  await Promise.all([...t.allowed].map((chat_id) => tg('sendMessage', { chat_id, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } })));
}

const from = (c: Client) => `${esc(c.device)} · ${esc(c.where)} · IP ${esc(c.ip)}`;

function prune(now: number) {
  recent = recent.filter((t) => now - t < WINDOW);
  if (failures.size > 2000) for (const [k, f] of failures) if (now - f.at > WINDOW) failures.delete(k);
  if (lastSent.size > 2000) for (const [k, s] of lastSent) if (now - s.at > RESEND_MS) lastSent.delete(k);
  if (codeTries.size > 2000) codeTries.clear();
}

async function failed(c: Client, what: 'password' | 'code') {
  const now = Date.now();
  const f = failures.get(c.ip);
  const n = f && now - f.at < WINDOW ? f.n + 1 : 1;
  const entry = { n, at: now, alerted: f?.alerted };
  failures.set(c.ip, entry);
  recent.push(now);
  // Someone keeps guessing: tell you once an hour per address.
  if (n === 5 && (!entry.alerted || now - entry.alerted > 3600e3)) {
    entry.alerted = now;
    notify(`⚠️ <b>Someone is guessing your Trove ${what === 'code' ? 'sign-in codes' : 'password'}</b>\n5 wrong tries from ${from(c)}.`).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, scaled(600)));
}

function granted(c: Client, remember: boolean) {
  failures.delete(c.ip);
  const res = json({ ok: true });
  res.headers.append('set-cookie', `${SESSION_COOKIE}=${signSession()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`);
  if (remember) res.headers.append('set-cookie', `${DEVICE_COOKIE}=${signDevice()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${DEVICE_DAYS * 86400}`);
  return res;
}

const needsCode = (message: string, extra: Record<string, unknown> = {}) => json({ error: message, needsCode: true, ...extra }, { status: 403 });

/** POST /api/auth/login {password, code?, challenge?} */
export async function signIn(req: Request): Promise<Response> {
  const now = Date.now();
  prune(now);
  const body = await req.json().catch(() => ({}));
  const c = clientOf(req, body.browser);
  const trusted = verifyDevice(cookieValue(req.headers.get('cookie'), DEVICE_COOKIE));
  const f = failures.get(c.ip);
  if (f && f.n >= PER_ADDRESS && now - f.at < WINDOW) return json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 });
  if (!trusted && recent.length >= OVERALL) return json({ error: 'Signing in from new browsers is paused for a few minutes after many wrong attempts.' }, { status: 429 });

  if (!checkPassword(String(body.password || ''))) {
    await failed(c, 'password');
    return json({ error: 'Wrong password' }, { status: 401 });
  }
  const factor = secondFactor();
  if (!factor) return granted(c, false);
  if (trusted) return granted(c, true);

  const code = String(body.code || '').trim();
  if (code) {
    if (apiKeyName(code)) {
      notify(`🔑 <b>New browser signed in to Trove with an API key</b>\n${from(c)}`).catch(() => {});
      return granted(c, true);
    }
    if (factor === 'key' || !body.challenge) {
      await failed(c, 'code');
      return needsCode('That API key isn’t right.', { wrong: true, via: factor === 'key' ? 'key' : 'telegram' });
    }
    const nonce = openChallenge(String(body.challenge));
    if (!nonce) return needsCode('That code has expired. Send a new one.', { expired: true });
    const tries = (codeTries.get(nonce) || 0) + 1;
    codeTries.set(nonce, tries);
    if (tries > CODE_TRIES) return needsCode('Too many wrong codes. Send a new one.', { expired: true });
    if (codeMatches(nonce, code.replace(/\s+/g, ''))) {
      codeTries.delete(nonce);
      lastSent.delete(c.ip);
      return granted(c, true);
    }
    await failed(c, 'code');
    return needsCode('That code isn’t right.', { wrong: true });
  }

  if (factor === 'key') return needsCode('This browser is new to Trove: enter one of your API keys to approve it.', { via: 'key' });
  if (isApp(req.headers.get('user-agent') || '')) {
    // No code for the app (it couldn't take one), but you still hear that your password was used.
    const key = `app:${c.ip}`;
    if (!(now - (lastSent.get(key)?.at || 0) < RESEND_MS)) {
      lastSent.set(key, { token: '', at: now });
      notify(`📱 <b>Your Trove password was used to sign in to the iOS app</b> on a new device: ${from(c)}\nThe app needs an API key to finish. Not you? Then someone knows your Trove password: change TROVE_PASSWORD in Vercel.`).catch(() => {});
    }
    return needsCode('This device is new to Trove. Sign in with one of your API keys instead of the password (make one in Settings in the web app).', { via: 'key' });
  }
  const sent = lastSent.get(c.ip);
  if (sent && now - sent.at < RESEND_MS && openChallenge(sent.token)) return needsCode('Enter the code Trove sent to your Telegram, or one of your API keys.', { via: 'telegram', challenge: sent.token });
  const ch = newChallenge();
  try {
    await notify(`🔐 <b>Trove sign-in code: <code>${ch.code}</code></b>\nA new browser is signing in: ${from(c)}\nThe code works for ${CODE_MINUTES} minutes. Not you? Then someone knows your Trove password: change TROVE_PASSWORD in Vercel.`);
  } catch (e: any) {
    return needsCode(`Couldn’t send a code to your Telegram (${e?.message || e}). Enter one of your API keys instead.`, { via: 'key', challenge: ch.token });
  }
  lastSent.set(c.ip, { token: ch.token, at: now });
  return needsCode('This browser is new to Trove: enter the code just sent to your Telegram (or one of your API keys).', { via: 'telegram', challenge: ch.token });
}
