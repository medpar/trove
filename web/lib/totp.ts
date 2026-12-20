// Time-based one-time passwords (RFC 6238, the 6-digit codes of Google Authenticator, 1Password,
// Authy, iCloud Keychain…) and the recovery codes that stand in for them. No dependencies.
import { createHmac, randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const PERIOD = 30;
export const DIGITS = 6;

export function base32(bytes: Uint8Array) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function unbase32(text: string) {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new shared secret: 160 bits, as authenticator apps expect. */
export const newSecret = () => base32(randomBytes(20));

export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / PERIOD);

export function codeAt(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', unbase32(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  const n = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(n).padStart(DIGITS, '0');
}

/**
 * The time step a code belongs to, or null. One step either side is accepted for clock drift;
 * steps at or before `after` are refused, so a code that already signed someone in can't again.
 */
export function matchStep(secret: string, code: string, { now = Date.now(), after = -1 } = {}): number | null {
  const c = code.replace(/\s+/g, '');
  if (!new RegExp(`^\\d{${DIGITS}}$`).test(c)) return null;
  const at = stepAt(now);
  let found: number | null = null;
  // Compare every candidate so the time taken doesn't say which one matched.
  for (const s of [at - 1, at, at + 1]) {
    const ok = codeAt(secret, s) === c;
    if (ok && s > after && found === null) found = s;
  }
  return found;
}

/** What an authenticator app scans. */
export function otpauthUri(secret: string, account: string, issuer = 'Trove') {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD}`;
}

// ---------- recovery codes ----------

const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Ten single-use codes like "k7m2-9qxp-4hnd" (60 bits each), for when the phone is gone. */
export function newRecoveryCodes(n = 10) {
  return Array.from({ length: n }, () => {
    const bytes = randomBytes(12);
    const chars = [...bytes].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]).join('');
    return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
  });
}

/** Recovery codes are kept only as keyed hashes, compared without case, spaces or dashes. */
export const recoveryHash = (code: string, key: string) =>
  createHmac('sha256', key).update(`recovery.${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`).digest('base64url');

export const looksLikeRecovery = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '').length === 12;
