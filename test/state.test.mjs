// Trove's state store: Workers KV behind the worker (TROVE_STATE_URL), documents moving over from the
// Vercel Blob store older versions used, and failures reported as errors, never as "absent".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./helpers/web-resolve.mjs', import.meta.url);
Object.assign(process.env, { TROVE_STATE_URL: 'https://kv.test/state/', TROVE_STATE_KEY: 'kv-secret', BLOB_READ_WRITE_TOKEN: 'fake' });
globalThis.__TROVE_TIME_SCALE__ = 0;

// The Blob store (test/helpers/fake-blob.mjs reads this map); a suspended Hobby store refuses every read.
let suspended = false;
globalThis.__fakeBlob = new (class extends Map {
  has(key) {
    if (suspended) throw new Error('Vercel Blob: This store has been suspended.');
    return super.has(key);
  }
})();

// The worker's /state endpoint over an in-memory KV.
const kv = new Map();
let failures = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (init.headers?.authorization !== 'Bearer kv-secret') return new Response('Unauthorized', { status: 401 });
  if (failures > 0) {
    failures--;
    return new Response('KV busy', { status: 503 });
  }
  const name = decodeURIComponent(u.pathname.replace(/^\/state\//, ''));
  const method = init.method || 'GET';
  if (method === 'GET') return kv.has(name) ? new Response(kv.get(name)) : new Response('Not found', { status: 404 });
  if (method === 'PUT') {
    kv.set(name, String(init.body));
    return Response.json({ ok: true });
  }
  return new Response('Method not allowed', { status: 405 });
};

const { readState, writeState, stateBackend } = await import('../web/lib/state.ts');

test('state lives in KV; a document still in the Blob store moves over once', async () => {
  assert.equal(stateBackend(), 'kv');
  globalThis.__fakeBlob.set('state/shows.json', JSON.stringify({ shows: [{ id: 'yc' }] }));
  assert.deepEqual(await readState('shows.json'), { shows: [{ id: 'yc' }] });
  assert.equal(kv.get('shows.json'), JSON.stringify({ shows: [{ id: 'yc' }] }));
  globalThis.__fakeBlob.delete('state/shows.json');
  assert.deepEqual(await readState('shows.json'), { shows: [{ id: 'yc' }] }, 'read from KV now');

  // Not in either: remembered as absent, so the Blob store isn't asked about it again.
  assert.equal(await readState('nothing.json'), null);
  assert.equal(kv.get('nothing.json'), 'null');

  await writeState('feeds.json', { feeds: [] });
  assert.equal(kv.get('feeds.json'), '{"feeds":[]}');
  assert.equal(globalThis.__fakeBlob.has('state/feeds.json'), false, 'writes never go to Blob');
  assert.deepEqual(await readState('feeds.json'), { feeds: [] });
});

test('an unreadable (suspended) Blob store counts as absent and is left alone for hours', async () => {
  suspended = true;
  assert.equal(await readState('vault/spotify.json'), null);
  assert.ok(Number(kv.get('_legacy/down')) > Date.now(), 'other instances are told too');
  assert.equal(kv.has('vault/spotify.json'), false, 'nothing is remembered for it');
  suspended = false;
  globalThis.__fakeBlob.set('state/vault/spotify.json', '{"x":1}');
  assert.equal(await readState('vault/spotify.json'), null, 'not asked again yet');
  await writeState('vault/spotify.json', { y: 2 });
  assert.deepEqual(await readState('vault/spotify.json'), { y: 2 });
});

test('a failing store throws instead of answering "absent"; short hiccups are retried', async () => {
  failures = 1;
  assert.deepEqual(await readState('feeds.json'), { feeds: [] });
  failures = 3;
  await assert.rejects(readState('feeds.json'), /503/);
  failures = 3;
  await assert.rejects(writeState('feeds.json', { feeds: [1] }), /503/);
  assert.equal(kv.get('feeds.json'), '{"feeds":[]}');
  kv.set('broken.json', '{not json');
  await assert.rejects(readState('broken.json'), /not valid JSON/);
});
