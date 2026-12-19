// Signing in: the password alone only works in an approved browser; a new one also needs the code
// sent to Telegram (or an API key). Guessing is limited, and old sessions keep working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./helpers/web-resolve.mjs', import.meta.url);
Object.assign(process.env, {
  NOTION_TOKEN: 'test', TROVE_LIBRARY_DS: 'lib-ds', TROVE_PASSWORD: 'correct horse battery', TROVE_SESSION_SECRET: 'signin-secret-0123456789',
  TROVE_API_KEYS: 'Agent:agent-key-0123456789abcdef', TELEGRAM_BOT_TOKEN: 'bot-token', TELEGRAM_ALLOWED_USERS: '42',
});
globalThis.__TROVE_TIME_SCALE__ = 0;

const sent = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (u.hostname !== 'api.telegram.org') throw new Error(`unexpected fetch ${url}`);
  sent.push({ method: u.pathname.split('/').pop(), ...JSON.parse(init.body) });
  return Response.json({ ok: true, result: { message_id: sent.length } });
};

const { POST } = await import('../web/app/api/auth/login/route.ts');
const auth = await import('../web/lib/auth.ts');

let n = 0;
const login = async (body, { cookie = '', ip = `203.0.113.${++n}` } = {}) => {
  const res = await POST(new Request('https://trove.test/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, 'x-real-ip': ip, 'x-vercel-ip-city': 'Springfield', 'x-vercel-ip-country': 'US', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36' },
    body: JSON.stringify(body),
  }));
  const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]);
  return { status: res.status, body: await res.json(), cookies, jar: cookies.join('; ') };
};
const codeIn = (msg) => /<code>(\d{6})<\/code>/.exec(msg.text)?.[1];

test('a new browser needs the code sent to Telegram; then the password alone works there', async () => {
  const ip = '198.51.100.7';
  assert.equal((await login({ password: 'nope' }, { ip })).status, 401);

  const first = await login({ password: 'correct horse battery', browser: 'Brave' }, { ip });
  assert.equal(first.status, 403);
  assert.equal(first.body.needsCode, true);
  assert.equal(first.body.via, 'telegram');
  assert.deepEqual(first.cookies, [], 'no session yet');
  const msg = sent.at(-1);
  assert.equal(msg.chat_id, 42);
  assert.match(msg.text, /Brave on macOS · Springfield, United States · IP 198\.51\.100\.7/);
  const code = codeIn(msg);
  assert.ok(code);

  const wrong = await login({ password: 'correct horse battery', challenge: first.body.challenge, code: code === '000000' ? '111111' : '000000' }, { ip });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.wrong, true);
  // The code without the password is useless.
  assert.equal((await login({ password: 'guess', challenge: first.body.challenge, code }, { ip })).status, 401);

  const ok = await login({ password: 'correct horse battery', challenge: first.body.challenge, code }, { ip });
  assert.equal(ok.status, 200);
  assert.ok(ok.cookies.some((c) => c.startsWith('trove_session=')));
  const device = ok.cookies.find((c) => c.startsWith('trove_device='));
  assert.ok(device);

  const before = sent.length;
  const again = await login({ password: 'correct horse battery' }, { cookie: device, ip: '192.0.2.99' });
  assert.equal(again.status, 200, 'approved browser, from anywhere');
  assert.equal(sent.length, before, 'no code needed');
  assert.equal((await login({ password: 'wrong' }, { cookie: device })).status, 401, 'still needs the password');
});

test('an API key approves a new browser too (and you hear about it)', async () => {
  const r = await login({ password: 'correct horse battery', code: 'agent-key-0123456789abcdef' });
  assert.equal(r.status, 200);
  assert.ok(r.cookies.some((c) => c.startsWith('trove_device=')));
  assert.match(sent.at(-1).text, /API key/);
});

test('the iOS app is asked for an API key instead of a code it could not type', async () => {
  const res = await POST(new Request('https://trove.test/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.30', 'user-agent': 'Trove-iOS/1.0' },
    body: JSON.stringify({ password: 'correct horse battery' }),
  }));
  const body = await res.json();
  assert.equal(res.status, 403);
  assert.equal(body.via, 'key');
  assert.equal(body.challenge, undefined);
  assert.match(body.error, /API keys/);
  const msg = sent.at(-1);
  assert.match(msg.text, /iOS app/);
  assert.equal(codeIn(msg), undefined, 'no code sent');
});

test('codes expire, die after a few wrong tries, and are not resent too often', async () => {
  const ip = '198.51.100.20';
  const first = await login({ password: 'correct horse battery' }, { ip });
  const code = codeIn(sent.at(-1));
  const count = sent.length;
  const again = await login({ password: 'correct horse battery' }, { ip });
  assert.equal(again.body.challenge, first.body.challenge, 'same code within 30 s');
  assert.equal(sent.length, count);
  const bad = code === '123456' ? '654321' : '123456';
  for (let i = 0; i < 5; i++) await login({ password: 'correct horse battery', challenge: first.body.challenge, code: bad }, { ip: `10.0.0.${i}` });
  const dead = await login({ password: 'correct horse battery', challenge: first.body.challenge, code }, { ip: '10.0.1.1' });
  assert.equal(dead.status, 403);
  assert.equal(dead.body.expired, true);

  const fresh = auth.newChallenge();
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60e3;
  try {
    const late = await login({ password: 'correct horse battery', challenge: fresh.token, code: fresh.code }, { ip: '10.0.2.1' });
    assert.equal(late.body.expired, true);
  } finally {
    Date.now = realNow;
  }
  // A forged challenge has no valid code.
  assert.equal(auth.openChallenge('abc.9999999999999.sig'), null);
});

test('guessing is limited per address, and you are told', async () => {
  const ip = '198.51.100.66';
  for (let i = 0; i < 8; i++) assert.equal((await login({ password: `guess ${i}` }, { ip })).status, 401);
  assert.ok(sent.some((m) => /guessing your Trove password/.test(m.text) && m.text.includes(ip)));
  assert.equal((await login({ password: 'correct horse battery' }, { ip })).status, 429);
});

test('sessions from before keep working; TROVE_SESSION_EPOCH signs everyone out', () => {
  const old = auth.signSession();
  assert.equal(auth.verifySession(old), true);
  const device = auth.signDevice();
  process.env.TROVE_SESSION_EPOCH = '2';
  assert.equal(auth.verifySession(old), false);
  assert.equal(auth.verifyDevice(device), false);
  assert.equal(auth.verifySession(auth.signSession()), true);
  delete process.env.TROVE_SESSION_EPOCH;
  assert.equal(auth.verifySession(old), true);
});
