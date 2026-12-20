import { caller, json, unauthorized } from '@/lib/auth';
import { aiStatus } from '@/lib/ai';
import { emailConfig } from '@/lib/email';
import { env } from '@/lib/env';
import { stateReady } from '@/lib/state';
import { telegramConfig } from '@/lib/telegram';

const notionUrl = (id: string) => (id ? `https://www.notion.so/${id.replace(/-/g, '')}` : '');

const hint = (k: string) => (k.length > 12 ? `${k.slice(0, 4)}…${k.slice(-4)}` : '…');

/** GET /api/me -> settings for the web app. API keys come masked: Settings shows one after you confirm it's you (POST /api/auth/keys). */
export async function GET(req: Request) {
  const who = caller(req);
  if (!who) return unauthorized();
  const e = env();
  const tg = telegramConfig();
  const mail = emailConfig();
  return json({
    publicUrl: e.publicUrl,
    notion: { library: notionUrl(e.libraryDb) },
    apiKeys: (who.kind === 'session' ? e.apiKeys : e.apiKeys.filter((k) => k.name === who.via)).map((k) => ({ name: k.name, key: '', hint: who.kind === 'session' ? hint(k.key) : '' })),
    cron: !!e.cronSecret,
    telegram: tg ? { configured: true, bot: process.env.TELEGRAM_BOT_USERNAME || null } : { configured: false },
    email: mail ? { configured: true, address: mail.address || null } : { configured: false },
    ai: aiStatus(),
    storage: stateReady(),
    backup: process.env.TROVE_BACKUP_REPO || null,
  });
}
