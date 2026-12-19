// Sidebar counts: a small facet index kept in the state store, refreshed with only the pages edited
// since the last look instead of a read of the whole library on every cold start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fakeNotion } from './helpers/fake-notion.mjs';

register('./helpers/web-resolve.mjs', import.meta.url);
Object.assign(process.env, { NOTION_TOKEN: 'test', TROVE_LIBRARY_DS: 'lib-ds', TROVE_SESSION_SECRET: 'stats-secret', TROVE_STATE_URL: 'https://kv.test/state', TROVE_STATE_KEY: 'kv-secret' });

const { L, X_TYPE, librarySchema } = await import('../extension/lib/schema.js');
const N = fakeNotion(librarySchema());
const kv = new Map();
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (u.hostname !== 'kv.test') return N.fetch(url, init);
  const name = decodeURIComponent(u.pathname.replace(/^\/state\//, ''));
  if ((init.method || 'GET') === 'GET') return kv.has(name) ? new Response(kv.get(name)) : new Response('Not found', { status: 404 });
  kv.set(name, String(init.body));
  return Response.json({ ok: true });
};

// The fake Notion's clock starts on 2026-11-15 and moves a minute per write: keep ours just behind it.
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
const lastEdit = () => Math.max(...[...N.pages.values()].map((p) => Date.parse(p.last_edited_time)));
const setNow = (t) => (offset = t - realNow());
setNow(Date.parse('2026-11-15T09:00:00Z'));

const sel = (name) => ({ select: { name } });
const page = (title, props = {}) =>
  N.fetch('https://api.notion.com/v1/pages', { method: 'POST', body: JSON.stringify({ parent: { data_source_id: 'lib-ds' }, properties: { [L.title]: { title: [{ type: 'text', text: { content: title } }] }, ...props } }) }).then((r) => r.json());

const a = await page('A', { [L.type]: sel('Article'), [L.collection]: sel('Dev'), [L.tags]: { multi_select: [{ name: 'js' }] }, [L.favorite]: { checkbox: true } });
const b = await page('B', { [L.type]: sel('Video'), [L.collection]: sel('Dev'), [L.read]: { checkbox: true } });
await page('C', { [L.type]: sel(X_TYPE) });

const store = await import('../web/lib/store.ts');
const count = (facets, name) => facets.find((f) => f.name === name)?.count || 0;
// Saves to the state store run in the background.
const settle = () => new Promise((r) => setTimeout(r, 50));

test('one full read, then only what was edited since; deletions in Trove count right away', async () => {
  setNow(lastEdit() + 30_000);
  const s = await store.stats();
  assert.equal(s.total, 3);
  assert.equal(s.x, 1);
  assert.equal(s.library, 2);
  assert.equal(s.favorites, 1);
  assert.equal(s.unread, 2);
  assert.equal(s.unsorted, 1);
  assert.equal(s.noTags, 2);
  assert.equal(count(s.collections, 'Dev'), 2);
  assert.equal(count(s.tags, 'js'), 1);
  await settle();
  assert.ok(kv.has('library-facets.json'), 'kept for cold starts');

  const q = N.calls.query;
  await store.stats();
  assert.equal(N.calls.query, q, 'within a minute: from memory');

  N.edit(b.id, { [L.collection]: sel('Talks'), [L.tags]: { multi_select: [{ name: 'js' }, { name: 'video' }] } });
  setNow(lastEdit() + 31_000);
  const s2 = await store.stats();
  assert.equal(N.calls.query, q + 1, 'one query for what changed');
  assert.equal(count(s2.collections, 'Dev'), 1);
  assert.equal(count(s2.collections, 'Talks'), 1);
  assert.equal(count(s2.tags, 'js'), 2);
  assert.equal(s2.noTags, 1);
  assert.equal(s2.total, 3);

  await store.remove(a.id);
  const s3 = await store.stats();
  assert.equal(s3.total, 2);
  assert.equal(s3.favorites, 0);
  assert.equal(count(s3.collections, 'Dev'), 0);
});

test('a cold start reads the saved index and asks Notion only for recent edits', async () => {
  await settle();
  const cold = await import('../web/lib/store.ts?cold');
  setNow(Date.now() + 5_000);
  const q = N.calls.query;
  const s = await cold.stats();
  assert.equal(N.calls.query, q + 1);
  assert.equal(s.total, 2);
  assert.equal(count(s.collections, 'Talks'), 1);

  // Once a day the whole library is read again (that's what drops items deleted in Notion itself).
  N.pages.get(b.id).in_trash = true;
  setNow(Date.now() + 25 * 3600e3);
  const s2 = await cold.stats();
  assert.equal(s2.total, 1);
  await settle();
  assert.ok(Date.now() - JSON.parse(kv.get('library-facets.json')).full < 60_000);
});
