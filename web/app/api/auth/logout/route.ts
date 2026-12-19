import { DEVICE_COOKIE, json, SESSION_COOKIE } from '@/lib/auth';

/** Signing out also forgets the browser: the next sign-in there needs a code again. */
export async function POST() {
  const res = json({ ok: true });
  for (const name of [SESSION_COOKIE, DEVICE_COOKIE]) res.headers.append('set-cookie', `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return res;
}
