import { guarded, json } from '@/lib/auth';
import { listEpisodes, type Card } from '@/lib/episodes';

export const maxDuration = 60;

/** Notion pages (100 episodes each) read per request: a full resync takes a few requests, not one per hundred. */
const PAGES = 5;

/**
 * GET /api/media/state?since=<ISO>&cursor=  -> {cards, cursor, now}
 * Every episode edited since a time (oldest first, up to 500 per response), for clients that keep their own
 * copy (the extension marks videos from it). Pass the previous `now` as `since` next time.
 */
export const GET = guarded(async (req) => {
  const sp = new URL(req.url).searchParams;
  const now = new Date(Date.now() - 2 * 60_000).toISOString(); // Notion edit times are rounded to the minute
  const since = sp.get('since') || null;
  const started = Date.now();
  const cards: Card[] = [];
  let cursor = sp.get('cursor');
  for (let i = 0; i < PAGES; i++) {
    const page = await listEpisodes({ since, cursor, sort: 'edited' });
    cards.push(...page.cards);
    cursor = page.cursor;
    if (!cursor || Date.now() - started > 20_000) break;
  }
  return json({ cards, cursor, now });
});
