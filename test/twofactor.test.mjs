// Two-factor authentication: the authenticator code on every password sign-in (approved browsers
// too), recovery codes that work once, API keys shown only after confirming it's you, requests
// from other sites ignored, and spoofed senders refused at the email address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./helpers/web-resolve.mjs', import.meta.url);
Object.assign(process.env, {
  NOTION_TOKEN: 'test', TROVE_LIBRARY_DS: 'lib-ds', TROVE_PASSWORD: 'correct horse battery', TROVE_SESSION_SECRET: 'twofactor-secret-0123456789',
  TROVE_API_KEYS: 'Agent:agent-key-0123456789abcdef', TELEGRAM_BOT_TOKEN: 'bot-token', TELEGRAM_ALLOWED_USERS: '42', BLOB_READ_WRITE_TOKEN: 'fake',
  TROVE_PUBLIC_URL: 'https://trove.test', CRON_SECRET: 'cron-secret',
});
globalThis.__TROVE_TIME_SCALE__ = 0;

const sent = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (u.hostname !== 'api.telegram.org') throw new Error(`unexpected fetch ${url}`);
  sent.push({ method: u.pathname.split('/').pop(), ...JSON.parse(init.body) });
  return Response.json({ ok: true, result: { message_id: sent.length } });
};

const totp = await import('../web/lib/totp.ts');
const auth = await import('../web/lib/auth.ts');
const { POST: login } = await import('../web/app/api/auth/login/route.ts');
const twoFactor = await import('../web/app/api/auth/2fa/route.ts');
const keys = await import('../web/app/api/auth/keys/route.ts');
const me = await import('../web/app/api/me/route.ts');
const { senderVerified } = await import('../web/lib/email.ts');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
let n = 0;
const req = (path, { method = 'POST', body, cookie = '', ip = `203.0.113.${++n}`, origin = 'https://trove.test', ua = UA } = {}) =>
  new Request(`https://trove.test${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie, 'x-real-ip': ip, 'user-agent': ua, ...(origin ? { origin } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const read = async (res) => ({ status: res.status, body: await res.json(), cookies: res.headers.getSetCookie().map((c) => c.split(';')[0]) });
const session = `trove_session=${auth.signSession()}`;
const device = `trove_device=${auth.signDevice()}`;

test('TOTP matches the RFC 6238 test vectors and refuses replays', () => {
  const secret = totp.base32(Buffer.from('12345678901234567890'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(totp.codeAt(secret, totp.stepAt(59e3)), '287082');
  assert.equal(totp.codeAt(secret, totp.stepAt(1111111109e3)), '081804');
  assert.equal(totp.codeAt(secret, totp.stepAt(1234567890e3)), '005924');
  const now = 1234567890e3;
  const step = totp.stepAt(now);
  assert.equal(totp.matchStep(secret, '005924', { now }), step);
  assert.equal(totp.matchStep(secret, '005 924', { now }), step, 'spaces are fine');
  assert.equal(totp.matchStep(secret, totp.codeAt(secret, step - 1), { now }), step - 1, 'one step of clock drift');
  assert.equal(totp.matchStep(secret, totp.codeAt(secret, step - 2), { now }), null);
  assert.equal(totp.matchStep(secret, '005924', { now, after: step }), null, 'a used code is refused');
  assert.equal(totp.matchStep(secret, 'abcdef', { now }), null);
  assert.equal(totp.unbase32(totp.newSecret()).length, 20);
  const codes = totp.newRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  assert.match(codes[0], /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
});

let secret = '';
let recovery = [];

test('turning it on: confirm with the password, scan, prove it with a code, get recovery codes', async () => {
  assert.equal((await read(await twoFactor.GET(req('/api/auth/2fa', { method: 'GET', cookie: session })))).body.enabled, false);
  // API keys and other sites can't manage it.
  assert.equal((await twoFactor.POST(new Request('https://trove.test/api/auth/2fa', { method: 'POST', headers: { authorization: 'Bearer agent-key-0123456789abcdef' }, body: '{"action":"setup"}' }))).status, 401);
  assert.equal((await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'setup', password: 'correct horse battery' }, cookie: session, origin: 'https://evil.example' }))).status, 401);

  assert.equal((await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'setup', password: 'nope' }, cookie: session })))).status, 403);
  const setup = await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'setup', password: 'correct horse battery' }, cookie: session })));
  assert.equal(setup.status, 200);
  assert.match(setup.body.uri, /^otpauth:\/\/totp\/Trove%3Atrove\.test\?secret=[A-Z2-7]{32}&issuer=Trove/);
  assert.match(setup.body.qr, /^<svg/);
  secret = setup.body.secret;

  const wrong = await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'finish', token: setup.body.token, code: '000000' === totp.codeAt(secret, totp.stepAt()) ? '111111' : '000000' }, cookie: session })));
  assert.equal(wrong.status, 400);
  const forged = await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'finish', token: 'x' + setup.body.token.slice(1), code: totp.codeAt(secret, totp.stepAt()) }, cookie: session })));
  assert.equal(forged.status, 400);

  const ok = await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'finish', token: setup.body.token, code: totp.codeAt(secret, totp.stepAt()) }, cookie: session })));
  assert.equal(ok.status, 200);
  recovery = ok.body.recoveryCodes;
  assert.equal(recovery.length, 10);
  assert.match(sent.at(-1).text, /Two-factor authentication is on/);

  const status = (await read(await twoFactor.GET(req('/api/auth/2fa', { method: 'GET', cookie: session })))).body;
  assert.equal(status.enabled, true);
  assert.equal(status.recoveryLeft, 10);
  // The secret is sealed in the store, never kept readable.
  assert.ok(![...globalThis.__fakeBlob.values()].some((v) => v.includes(secret)));
});

test('every password sign-in needs the code, even in an approved browser; each code works once', async () => {
  const ip = '198.51.100.20';
  assert.equal((await read(await login(req('/api/auth/login', { body: { password: 'nope' }, ip })))).status, 401);

  const first = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery' }, ip, cookie: device })));
  assert.equal(first.status, 403);
  assert.equal(first.body.via, 'app');
  assert.deepEqual(first.cookies, []);

  const bad = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery', code: '12345' }, ip })));
  assert.equal(bad.status, 403);
  assert.equal(bad.body.wrong, true);
  // The code without the password is useless.
  const next = totp.codeAt(secret, totp.stepAt() + 1);
  assert.equal((await read(await login(req('/api/auth/login', { body: { password: 'guess', code: next }, ip })))).status, 401);

  const ok = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery', code: next }, ip })));
  assert.equal(ok.status, 200);
  assert.ok(ok.cookies.some((c) => c.startsWith('trove_session=')));
  assert.match(sent.at(-1).text, /Signed in to Trove/);

  const again = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery', code: next }, ip: '198.51.100.21' })));
  assert.equal(again.status, 403, 'a code that signed someone in can’t sign in again');

  // The iOS app can't take a code: it's told to use an API key.
  const app = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery' }, ua: 'Trove-iOS/1.1 CFNetwork', origin: '' })));
  assert.equal(app.status, 403);
  assert.equal(app.body.via, 'key');
  // An API key no longer stands in for the second factor.
  assert.equal((await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery', code: 'agent-key-0123456789abcdef' } })))).status, 403);
});

test('a recovery code signs in once', async () => {
  const code = recovery[0].toUpperCase().replace(/-/g, ' ');
  const ok = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery', code } })));
  assert.equal(ok.status, 200);
  assert.match(sent.at(-1).text, /recovery code[\s\S]*9 recovery codes left/);
  assert.equal((await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery', code: recovery[0] } })))).status, 403);
});

test('API keys come masked; the full keys need the code', async () => {
  const mine = (await read(await me.GET(req('/api/me', { method: 'GET', cookie: session })))).body;
  assert.deepEqual(mine.apiKeys, [{ name: 'Agent', key: '', hint: 'agen…cdef' }]);
  assert.ok(!JSON.stringify(mine).includes('agent-key-0123456789abcdef'));

  assert.equal((await keys.POST(req('/api/auth/keys', { body: {} }))).status, 401, 'no session');
  assert.equal((await keys.POST(req('/api/auth/keys', { body: { code: totp.codeAt(secret, totp.stepAt()) }, cookie: session, origin: 'https://evil.example' }))).status, 401, 'another site');
  assert.equal((await read(await keys.POST(req('/api/auth/keys', { body: { password: 'correct horse battery' }, cookie: session })))).status, 403, 'the password isn’t enough with 2FA on');
  assert.equal((await read(await keys.POST(req('/api/auth/keys', { body: { code: recovery[1] }, cookie: session })))).status, 403, 'recovery codes aren’t spent on this');
  const ok = await read(await keys.POST(req('/api/auth/keys', { body: { code: totp.codeAt(secret, totp.stepAt()) }, cookie: session })));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.apiKeys, [{ name: 'Agent', key: 'agent-key-0123456789abcdef' }]);
});

test('requests from other sites don’t count the session cookie; keys only in headers', () => {
  const r = (headers, method = 'POST') => auth.caller(new Request('https://trove.test/api/items', { method, headers: { cookie: session, ...headers } }));
  assert.equal(r({ origin: 'https://trove.test' })?.kind, 'session');
  assert.equal(r({})?.kind, 'session', 'apps send no Origin');
  assert.equal(r({ origin: 'https://evil.example' }), null);
  assert.equal(r({ 'sec-fetch-site': 'cross-site' }), null);
  assert.equal(r({ 'sec-fetch-site': 'same-site', origin: 'https://other.trove.test' }), null);
  assert.equal(r({ origin: 'null' }), null);
  assert.equal(r({ origin: 'chrome-extension://abcdef' })?.kind, 'session');
  assert.equal(r({ origin: 'https://evil.example' }, 'GET')?.kind, 'session', 'reading is fine');
  assert.equal(auth.caller(new Request('https://trove.test/api/items?key=agent-key-0123456789abcdef')), null);
  assert.equal(auth.caller(new Request('https://trove.test/api/items', { headers: { 'x-api-key': 'agent-key-0123456789abcdef' } }))?.via, 'Agent');
  assert.equal(auth.isCron(new Request('https://t', { headers: { authorization: 'Bearer cron-secret' } })), true);
  assert.equal(auth.isCron(new Request('https://t', { headers: { authorization: 'Bearer cron-secreT' } })), false);
});

test('turning it off takes a code (a recovery code works); then the Telegram check is back', async () => {
  assert.equal((await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'off', password: 'correct horse battery' }, cookie: session })))).status, 403);
  const off = await read(await twoFactor.POST(req('/api/auth/2fa', { body: { action: 'off', code: recovery[2] }, cookie: session })));
  assert.equal(off.status, 200);
  assert.match(sent.at(-1).text, /turned OFF/);
  const r = await read(await login(req('/api/auth/login', { body: { password: 'correct horse battery' } })));
  assert.equal(r.body.via, 'telegram');
});

test('the email address refuses senders whose domain didn’t pass SPF, DKIM or DMARC', () => {
  const mail = (ar) => new TextEncoder().encode(`${ar ? `Authentication-Results: ${ar}\r\n` : ''}From: Me <me@example.com>\r\nSubject: hi\r\n\r\nAuthentication-Results: mx.cloudflare.net; spf=pass\r\n`);
  const me = { address: 'me@example.com', envelope: true, headerFrom: 'me@example.com' };
  assert.equal(senderVerified(mail('mx.cloudflare.net; spf=pass smtp.mailfrom=me@example.com; dkim=none; dmarc=none'), me), true);
  assert.equal(senderVerified(mail('mx.cloudflare.net;\r\n dkim=pass header.d=example.com header.s=s1; spf=fail'), me), true);
  assert.equal(senderVerified(mail('mx.cloudflare.net; dkim=pass header.d=mail.example.com'), me), true, 'relaxed alignment');
  assert.equal(senderVerified(mail('mx.cloudflare.net; dmarc=pass header.from=example.com'), me), true);
  assert.equal(senderVerified(mail('mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass'), me), true, 'the simplified form');
  // Signed by someone else's domain while claiming to be me.
  assert.equal(senderVerified(mail('mx.cloudflare.net; spf=softfail smtp.mailfrom=me@example.com; dkim=pass header.d=evil.example; dmarc=fail header.from=example.com'), me), false);
  assert.equal(senderVerified(mail('mx.cloudflare.net; dkim=pass header.d=com'), me), false, 'never a bare TLD');
  assert.equal(senderVerified(mail('mx.cloudflare.net; spf=pass'), { ...me, envelope: false }), false, 'SPF says nothing about the From header');
  assert.equal(senderVerified(mail('mx.cloudflare.net; spf=fail; dkim=fail; dmarc=fail'), me), false);
  // Only Cloudflare's own results count (and only the first field, which it prepends).
  assert.equal(senderVerified(mail('evil.example; spf=pass; dkim=pass; dmarc=pass'), me), null);
  assert.equal(senderVerified(mail(''), me), null, 'a header in the body is ignored');
});
