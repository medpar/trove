// Two-factor authentication: a 6-digit code from an authenticator app on every password sign-in,
// or one of ten single-use recovery codes. Turned on from Settings → Security.
//
// The shared secret is kept in Trove's state store sealed with the vault key (lib/vault.ts), so
// the store alone can't produce codes; recovery codes are kept only as keyed hashes.
//   TROVE_2FA=off   ignore two-factor authentication (if you lose the phone and the recovery codes)
import 'server-only';
import { env } from './env';
import { readState, writeState } from './state';
import { open, seal } from './vault';
import { looksLikeRecovery, matchStep, newRecoveryCodes, newSecret, otpauthUri, recoveryHash } from './totp';

const DOC = 'vault/two-factor.json';
/** How long a half-finished setup (QR code shown, no code entered yet) stays valid. */
const SETUP_MINUTES = 15;

type Saved = { secret: string; recovery: string[]; enabledAt: string; lastStep: number };
type Box = Parameters<typeof open>[0];

export const twoFactorOff = () => process.env.TROVE_2FA?.trim().toLowerCase() === 'off';

const hashKey = () => `${env().sessionSecret}:trove-2fa`;

/** The saved setup, or null when two-factor authentication is off. Throws when it can't be read: never treat that as "off". */
async function load(): Promise<Saved | null> {
  const box = await readState<Box>(DOC);
  if (!box || !(box as { data?: string }).data) return null;
  const saved = open<Saved>(box);
  if (!saved?.secret) throw Object.assign(new Error('Two-factor settings can’t be read (was TROVE_SESSION_SECRET changed?). Set TROVE_2FA=off in Vercel to sign in, then set it up again.'), { status: 503 });
  return saved;
}

const save = (s: Saved | null) => writeState(DOC, s ? seal(s) : {});

export async function twoFactorEnabled() {
  if (twoFactorOff()) return false;
  return !!(await load());
}

export async function twoFactorStatus() {
  const s = twoFactorOff() ? null : await load();
  return { enabled: !!s, since: s?.enabledAt || null, recoveryLeft: s?.recovery.length ?? 0, disabledByEnv: twoFactorOff() };
}

export type Factor = { ok: true; via: 'app' | 'recovery'; recoveryLeft: number } | { ok: false };

/**
 * Checks a code from the authenticator app (or a recovery code) against the saved setup.
 * `consume`: a sign-in uses the code up (each app code works once, a recovery code is gone);
 * confirming who you are in Settings doesn't.
 */
export async function checkSecondFactor(code: string, { consume = true } = {}): Promise<Factor> {
  const s = await load();
  if (!s) return { ok: false };
  // Only sign-ins use a code up: confirming it's you right after signing in may show the same code.
  const step = matchStep(s.secret, code, { after: consume ? s.lastStep : -1 });
  if (step !== null) {
    if (consume) await save({ ...s, lastStep: step });
    return { ok: true, via: 'app', recoveryLeft: s.recovery.length };
  }
  if (looksLikeRecovery(code)) {
    const h = recoveryHash(code, hashKey());
    if (s.recovery.includes(h)) {
      const recovery = consume ? s.recovery.filter((x) => x !== h) : s.recovery;
      if (consume) await save({ ...s, recovery });
      return { ok: true, via: 'recovery', recoveryLeft: recovery.length };
    }
  }
  return { ok: false };
}

/** Step 1 of turning it on: a new secret to scan, carried by a sealed token until a code confirms it. */
export async function beginSetup(account: string) {
  const secret = newSecret();
  const uri = otpauthUri(secret, account);
  const token = Buffer.from(JSON.stringify(seal({ secret, exp: Date.now() + SETUP_MINUTES * 60e3, purpose: '2fa-setup' }))).toString('base64url');
  const { renderSVG } = await import('uqr');
  return { secret, uri, token, qr: renderSVG(uri, { border: 2 }) };
}

/** Step 2: the first code from the app proves it was scanned. Returns the recovery codes, shown once. */
export async function finishSetup(token: string, code: string) {
  let box: Box = null;
  try {
    box = JSON.parse(Buffer.from(String(token || ''), 'base64url').toString('utf8'));
  } catch { /* not a token */ }
  const t = open<{ secret: string; exp: number; purpose: string }>(box);
  if (!t || t.purpose !== '2fa-setup' || t.exp < Date.now()) return { error: 'This setup has expired. Start again.' };
  const step = matchStep(t.secret, code);
  if (step === null) return { error: 'That code isn’t right. Check the time on your phone is set automatically, and try the newest code.' };
  const codes = newRecoveryCodes();
  await save({ secret: t.secret, recovery: codes.map((c) => recoveryHash(c, hashKey())), enabledAt: new Date().toISOString(), lastStep: step });
  return { recoveryCodes: codes };
}

export async function turnOff() {
  await save(null);
}

export async function newRecovery() {
  const s = await load();
  if (!s) throw Object.assign(new Error('Two-factor authentication is off.'), { status: 409 });
  const codes = newRecoveryCodes();
  await save({ ...s, recovery: codes.map((c) => recoveryHash(c, hashKey())) });
  return codes;
}
