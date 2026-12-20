import { caller, json, unauthorized } from '@/lib/auth';
import { env } from '@/lib/env';
import { confirmIt, securityNote } from '@/lib/signin';
import { beginSetup, finishSetup, newRecovery, turnOff, twoFactorStatus } from '@/lib/twofactor';

/** Only a signed-in browser manages two-factor authentication; API keys can't. */
const session = (req: Request) => caller(req)?.kind === 'session';

/** GET /api/auth/2fa -> {enabled, since, recoveryLeft, disabledByEnv} */
export async function GET(req: Request) {
  if (!session(req)) return unauthorized();
  try {
    return json(await twoFactorStatus());
  } catch (e: any) {
    return json({ error: e?.message || String(e) }, { status: e?.status || 502 });
  }
}

/**
 * POST /api/auth/2fa
 *   {action: 'setup', password | code}  -> {secret, uri, qr, token}  (code: replacing an existing setup)
 *   {action: 'finish', token, code}     -> {recoveryCodes}           (turns it on)
 *   {action: 'off', code}               -> {ok}                      (app or recovery code)
 *   {action: 'recovery', code}          -> {recoveryCodes}           (new set; the old one stops working)
 */
export async function POST(req: Request) {
  if (!session(req)) return unauthorized();
  const body = await req.json().catch(() => ({}));
  try {
    switch (body.action) {
      case 'setup': {
        const denied = await confirmIt(req, body);
        if (denied) return denied;
        return json(await beginSetup(new URL(env().publicUrl).host));
      }
      case 'finish': {
        const r = await finishSetup(String(body.token || ''), String(body.code || ''));
        if ('error' in r) return json(r, { status: 400 });
        securityNote(req, 'Two-factor authentication is on for Trove');
        return json(r);
      }
      case 'off': {
        const denied = await confirmIt(req, body, { recovery: true });
        if (denied) return denied;
        await turnOff();
        securityNote(req, 'Two-factor authentication was turned OFF for Trove');
        return json({ ok: true });
      }
      case 'recovery': {
        const denied = await confirmIt(req, body);
        if (denied) return denied;
        const recoveryCodes = await newRecovery();
        securityNote(req, 'New Trove recovery codes were made (the old ones stopped working)');
        return json({ recoveryCodes });
      }
      default:
        return json({ error: 'Unknown action' }, { status: 400 });
    }
  } catch (e: any) {
    return json({ error: e?.message || String(e) }, { status: e?.status || 502 });
  }
}
