import { caller, json, unauthorized } from '@/lib/auth';
import { env } from '@/lib/env';
import { confirmIt } from '@/lib/signin';

/**
 * POST /api/auth/keys {code | password} -> {apiKeys: [{name, key}]}
 * API keys skip two-factor authentication, so Settings shows them only after you confirm it's you
 * (the authenticator code, or the password when two-factor authentication is off).
 */
export async function POST(req: Request) {
  if (caller(req)?.kind !== 'session') return unauthorized();
  const body = await req.json().catch(() => ({}));
  try {
    const denied = await confirmIt(req, body);
    if (denied) return denied;
  } catch (e: any) {
    return json({ error: e?.message || String(e) }, { status: e?.status || 502 });
  }
  return json({ apiKeys: env().apiKeys });
}
