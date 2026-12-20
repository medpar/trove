// Signing in to the web app.
//
// With two-factor authentication on (Settings → Security), every password sign-in also needs the
// 6-digit code from your authenticator app, or one of your recovery codes, in any browser.
//
// Without it, the password alone works only in browsers you approved before; a new browser
// (another computer, a phone, a private window, anywhere in the world) also needs the code Trove
// sends to your Telegram, or one of your API keys.
//
// Either way, wrong guesses are slowed down, limited per address and overall, you hear about them
// on Telegram, and Telegram tells you about every sign-in.
//   TROVE_NEW_DEVICE_CHECK=off   password only when two-factor authentication is off (not recommended)
//   TROVE_2FA=off                ignore two-factor authentication (lost phone and recovery codes)
import 'server-only';
import { after } from 'next/server';
import { apiKeyName, checkPassword, CODE_MINUTES, codeMatches, cookieValue, DEVICE_COOKIE, DEVICE_DAYS, json, newChallenge, openChallenge, SESSION_COOKIE, SESSION_DAYS, signDevice, signSession, verifyDevice } from './auth';
import { env } from './env';
import { esc, telegramConfig, tg } from './telegram';
import { checkSecondFactor, twoFactorEnabled } from './twofactor';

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
/** Wrong authenticator codes from everywhere in an hour before code sign-ins pause (only someone with the password gets that far). */
const APP_CODE_LIMIT = 20;

const failures = new Map<string, { n: number; at: number; alerted?: number }>();
const codeTries = new Map<string, number>();
const lastSent = new Map<string, { token: string; at: number }>();
let recent: number[] = [];
let appCodeFailures: number[] = [];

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

/** Sends a note after answering (a request's leftover work can be cut off once it has answered). */
function tell(html: string) {
  const run = () => notify(html).catch(() => {});
  try {
    after(run);
  } catch {
    void run(); // outside a request (tests)
  }
}

const from = (c: Client) => `${esc(c.device)} · ${esc(c.where)} · IP ${esc(c.ip)}`;

function prune(now: number) {
  recent = recent.filter((t) => now - t < WINDOW);
  if (failures.size > 2000) for (const [k, f] of failures) if (now - f.at > WINDOW) failures.delete(k);
  if (lastSent.size > 2000) for (const [k, s] of lastSent) if (now - s.at > RESEND_MS) lastSent.delete(k);
  if (codeTries.size > 2000) codeTries.clear();
}

async function failed(c: Client, what: 'password' | 'code' | 'app') {
  const now = Date.now();
  const f = failures.get(c.ip);
  const n = f && now - f.at < WINDOW ? f.n + 1 : 1;
  const entry = { n, at: now, alerted: f?.alerted };
  failures.set(c.ip, entry);
  recent.push(now);
  // Someone keeps guessing: tell you once an hour per address.
  if (n === 5 && (!entry.alerted || now - entry.alerted > 3600e3)) {
    entry.alerted = now;
    tell(
      what === 'app'
        ? `⚠️ <b>Someone who knows your Trove password is guessing two-factor codes</b>\n5 wrong codes from ${from(c)}.\nChange TROVE_PASSWORD in Vercel.`
        : `⚠️ <b>Someone is guessing your Trove ${what === 'code' ? 'sign-in codes' : 'password'}</b>\n5 wrong tries from ${from(c)}.`,
    );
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
  // Two-factor authentication: the app's code (or a recovery code) every time, in every browser.
  let twoFactor: boolean;
  try {
    twoFactor = await twoFactorEnabled();
  } catch (e: any) {
    return json({ error: `Couldn’t check two-factor authentication. Try again in a minute. (${e?.message || e})` }, { status: 503 });
  }
  if (twoFactor) {
    const app = isApp(req.headers.get('user-agent') || '');
    const code = String(body.code || '').trim();
    if (!code) {
      if (app) return needsCode('Two-factor authentication is on. Sign in to the app with one of your API keys instead (make one in Settings in the web app).', { via: 'key' });
      return needsCode('Enter the 6-digit code from your authenticator app.', { via: 'app' });
    }
    appCodeFailures = appCodeFailures.filter((t) => now - t < 3600e3);
    if (appCodeFailures.length >= APP_CODE_LIMIT) return json({ error: 'Too many wrong codes. Signing in is paused for up to an hour.' }, { status: 429 });
    let r: Awaited<ReturnType<typeof checkSecondFactor>>;
    try {
      r = await checkSecondFactor(code);
    } catch (e: any) {
      return json({ error: `Couldn’t check the code. Try again in a minute. (${e?.message || e})` }, { status: 503 });
    }
    if (!r.ok) {
      appCodeFailures.push(now);
      await failed(c, 'app');
      return needsCode('That code isn’t right. Use the newest code in your authenticator app, or a recovery code.', { via: 'app', wrong: true });
    }
    tell(
      r.via === 'recovery'
        ? `🛟 <b>Signed in to Trove with a recovery code</b>\n${from(c)}\n${r.recoveryLeft} recovery code${r.recoveryLeft === 1 ? '' : 's'} left${r.recoveryLeft <= 3 ? ': make new ones in Settings → Security' : ''}.`
        : `✅ <b>Signed in to Trove</b>${trusted ? '' : ' from a new browser'}\n${from(c)}`,
    );
    return granted(c, true);
  }

  const factor = secondFactor();
  if (!factor) return granted(c, false);
  if (trusted) return granted(c, true);

  const code = String(body.code || '').trim();
  if (code) {
    if (apiKeyName(code)) {
      tell(`🔑 <b>New browser signed in to Trove with an API key</b>\n${from(c)}`);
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
      tell(`✅ <b>Signed in to Trove from a new browser</b>\n${from(c)}`);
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
      tell(`📱 <b>Your Trove password was used to sign in to the iOS app</b> on a new device: ${from(c)}\nThe app needs an API key to finish. Not you? Then someone knows your Trove password: change TROVE_PASSWORD in Vercel.`);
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

/**
 * Settings asks again before it shows API keys or changes two-factor authentication: the app's
 * code when two-factor authentication is on (a recovery code only where `recovery`), else the
 * password. Null when it's you, else the answer to send. Same limits as signing in.
 */
export async function confirmIt(req: Request, body: { code?: unknown; password?: unknown }, { recovery = false } = {}): Promise<Response | null> {
  const now = Date.now();
  prune(now);
  const c = clientOf(req);
  const f = failures.get(c.ip);
  if (f && f.n >= PER_ADDRESS && now - f.at < WINDOW) return json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 });
  if (await twoFactorEnabled()) {
    const code = String(body.code || '').trim();
    if (!code) return json({ error: 'Enter the code from your authenticator app.', needs: 'code' }, { status: 403 });
    const r = await checkSecondFactor(code, { consume: false });
    if (r.ok && (r.via === 'app' || recovery)) return null;
    await failed(c, 'app');
    return json({ error: r.ok ? 'Use the code from your authenticator app here.' : 'That code isn’t right.', needs: 'code' }, { status: 403 });
  }
  if (!checkPassword(String(body.password || ''))) {
    await failed(c, 'password');
    return json({ error: body.password ? 'Wrong password' : 'Enter your password.', needs: 'password' }, { status: 403 });
  }
  return null;
}

/** A note to your Telegram about a security change made from this request's browser. */
export function securityNote(req: Request, title: string) {
  if (telegramConfig()?.allowed.size) tell(`🛡️ <b>${esc(title)}</b>\n${from(clientOf(req))}`);
}
