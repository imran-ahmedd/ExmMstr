// The API as it really runs: `next start` of the production build, called over HTTP. No browser is needed, so this uses fetch.
//   npm run build:next && npm run test:e2e
//
// The server has NO Firebase credentials here, so every call that needs the Admin SDK must fail closed with 503 "server_not_configured".
// What cannot be exercised here (real ID tokens, real session cookies) is covered by tests/server/* with fakes, and by
// tests/auth-emulator/* against the Firebase Auth emulator.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { freePort, requireBuilds, startNext } from './lib/servers.mjs';

requireBuilds({ legacy: false });

let server;
let base;
let origin;
let misconfigured;

before(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  base = origin;
  server = await startNext({ port, env: { APP_ORIGIN: origin, TRUSTED_PROXY_HOPS: '1' } });
  // A second server whose environment is wrong on purpose: emulator settings in production.
  const badPort = await freePort();
  misconfigured = await startNext({
    port: badPort,
    env: {
      APP_ORIGIN: `http://127.0.0.1:${badPort}`,
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIREBASE_ADMIN_PROJECT_ID: 'demo-x',
    },
  });
});

after(async () => {
  await Promise.all([server?.stop(), misconfigured?.stop()]);
});

let ipCounter = 0;
// every call gets its own client address, so the in-memory rate limiter of one test never affects another
const freshIp = () => `198.51.100.${(ipCounter += 1)}`;
const call = (path, { method = 'GET', headers = {}, body, ip = freshIp(), at = base } = {}) =>
  fetch(`${at}${path}`, {
    method,
    headers: { 'x-forwarded-for': ip, ...headers },
    body,
    signal: AbortSignal.timeout(10_000),
  });
const sameSite = (extra = {}) => ({ origin, 'x-em-csrf': '1', 'content-type': 'application/json', ...extra });

test('GET /api/health: 200, JSON, never cached, no secrets', async () => {
  const res = await call('/api/health');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.deepEqual(body.server, { firebaseConfigured: false, sessionsEnabled: true });
  assert.ok(!JSON.stringify(body).match(/key|secret|token|project/i));
});

test('unknown API paths are JSON 404 for every method, never the HTML app shell', async () => {
  for (const [method, path] of [
    ['GET', '/api'],
    ['GET', '/api/nope'],
    ['POST', '/api/nope'],
    ['DELETE', '/api/a/b/c'],
    ['GET', '/api/session/extra'],
    ['GET', '/api/health/deep'],
  ]) {
    const res = await call(path, { method });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.match(res.headers.get('content-type'), /^application\/json/, `${method} ${path}`);
    assert.equal((await res.json()).error.code, 'route_not_found');
  }
});

test('the app pages are unchanged: HTML shell on / and on deep links', async () => {
  for (const path of ['/', '/app/dashboard', '/login']) {
    const res = await call(path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/, path);
    assert.match(await res.text(), /<div id="root"/, path);
  }
});

test('GET /api/session without a cookie says "not signed in" (200), without needing credentials', async () => {
  const res = await call('/api/session');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { authenticated: false, sessionsEnabled: true });
});

test('POST /api/session: a cross-site or header-less request is refused (403) before anything else', async () => {
  const body = JSON.stringify({ idToken: `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}` });
  const attempts = {
    'no origin, no header': { 'content-type': 'application/json' },
    'foreign origin': sameSite({ origin: 'https://evil.example' }),
    'right origin, no csrf header': { origin, 'content-type': 'application/json' },
  };
  for (const [label, headers] of Object.entries(attempts)) {
    const res = await call('/api/session', { method: 'POST', headers, body });
    assert.equal(res.status, 403, label);
    assert.equal((await res.json()).error.code, 'csrf_failed', label);
  }
});

test('POST /api/session from our own origin, with no Admin credentials configured: 503, nothing created', async () => {
  const body = JSON.stringify({ idToken: `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}` });
  const res = await call('/api/session', { method: 'POST', headers: sameSite(), body });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'server_not_configured');
  assert.equal(res.headers.getSetCookie().length, 0, 'no cookie is ever set on a failure');
});

test('POST /api/session: a body over the cap is refused with 413, and junk is refused with 422 / 415', async () => {
  const huge = await call('/api/session', {
    method: 'POST',
    headers: sameSite(),
    body: JSON.stringify({ idToken: 'x'.repeat(200_000) }),
  });
  assert.equal(huge.status, 413);
  const wrongShape = await call('/api/session', { method: 'POST', headers: sameSite(), body: '{"idToken":5}' });
  assert.equal(wrongShape.status, 422);
  const wrongType = await call('/api/session', {
    method: 'POST',
    headers: sameSite({ 'content-type': 'text/plain' }),
    body: 'hello',
  });
  assert.equal(wrongType.status, 415);
});

test('POST /api/institutions on the real server: cross-site is 403, no cookie is 401, a cookie without Admin credentials is 503', async () => {
  const body = JSON.stringify({ name: 'Dhaka Model School', type: 'school' });
  const foreign = await call('/api/institutions', {
    method: 'POST',
    headers: sameSite({ origin: 'https://evil.example' }),
    body,
  });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, 'csrf_failed');

  const anonymous = await call('/api/institutions', { method: 'POST', headers: sameSite(), body });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const withCookie = await call('/api/institutions', {
    method: 'POST',
    headers: sameSite({ cookie: '__Host-em_session=aaaa.bbbb.cccc' }),
    body,
  });
  assert.equal(withCookie.status, 503, 'nothing can be verified without credentials, and nothing is created');
  assert.equal((await withCookie.json()).error.code, 'server_not_configured');
  assert.equal(withCookie.headers.getSetCookie().length, 0);
});

test('POST /api/questions on the real server: cross-site is 403, no cookie is 401, a cookie without Admin credentials is 503, other methods are 405', async () => {
  const body = JSON.stringify({
    institutionId: 'inst1',
    questions: [{ type: 'mcq', marks: 1, data: '{"stem":"x"}' }],
  });
  const foreign = await call('/api/questions', {
    method: 'POST',
    headers: sameSite({ origin: 'https://evil.example' }),
    body,
  });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, 'csrf_failed');

  const anonymous = await call('/api/questions', { method: 'POST', headers: sameSite(), body });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const withCookie = await call('/api/questions', {
    method: 'POST',
    headers: sameSite({ cookie: '__Host-em_session=aaaa.bbbb.cccc' }),
    body,
  });
  assert.equal(withCookie.status, 503, 'nothing can be verified without credentials, and nothing is stored');
  assert.equal((await withCookie.json()).error.code, 'server_not_configured');
  assert.equal(withCookie.headers.getSetCookie().length, 0);

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    assert.equal(
      (await call('/api/questions', { method, headers: sameSite() })).status,
      405,
      `${method} must not exist`,
    );
});

test('POST /api/papers on the real server: cross-site is 403, no cookie is 401, a cookie without Admin credentials is 503, other methods are 405', async () => {
  const body = JSON.stringify({ institutionId: 'inst1', title: 'Half yearly', design: { templateId: 'board' } });
  const foreign = await call('/api/papers', {
    method: 'POST',
    headers: sameSite({ origin: 'https://evil.example' }),
    body,
  });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, 'csrf_failed');

  const anonymous = await call('/api/papers', { method: 'POST', headers: sameSite(), body });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const withCookie = await call('/api/papers', {
    method: 'POST',
    headers: sameSite({ cookie: '__Host-em_session=aaaa.bbbb.cccc' }),
    body,
  });
  assert.equal(withCookie.status, 503, 'nothing can be verified without credentials, and nothing is created');
  assert.equal((await withCookie.json()).error.code, 'server_not_configured');
  assert.equal(withCookie.headers.getSetCookie().length, 0);

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    assert.equal((await call('/api/papers', { method, headers: sameSite() })).status, 405, `${method} must not exist`);
});

test('POST /api/uploads on the real server: cross-site is 403, no cookie is 401, a cookie without Admin credentials is 503, other methods are 405', async () => {
  const body = JSON.stringify({
    institutionId: 'inst1',
    purpose: 'question-image',
    fileName: 'diagram.png',
    contentType: 'image/png',
    size: 120000,
  });
  const foreign = await call('/api/uploads', {
    method: 'POST',
    headers: sameSite({ origin: 'https://evil.example' }),
    body,
  });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, 'csrf_failed');

  const anonymous = await call('/api/uploads', { method: 'POST', headers: sameSite(), body });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const withCookie = await call('/api/uploads', {
    method: 'POST',
    headers: sameSite({ cookie: '__Host-em_session=aaaa.bbbb.cccc' }),
    body,
  });
  assert.equal(withCookie.status, 503, 'nothing can be verified without credentials, and no ticket is issued');
  const text = await withCookie.text();
  assert.equal(JSON.parse(text).error.code, 'server_not_configured');
  assert.ok(!/signature|api_key|public_id/.test(text), 'no ticket material in a refusal');

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    assert.equal((await call('/api/uploads', { method, headers: sameSite() })).status, 405, `${method} must not exist`);
});

test('POST /api/invitations/accept on the real server: cross-site is 403, no cookie is 401, a cookie without Admin credentials is 503, other methods are 405', async () => {
  const body = JSON.stringify({ invitationId: 'inv1' });
  const foreign = await call('/api/invitations/accept', {
    method: 'POST',
    headers: sameSite({ origin: 'https://evil.example' }),
    body,
  });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, 'csrf_failed');

  const anonymous = await call('/api/invitations/accept', { method: 'POST', headers: sameSite(), body });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const withCookie = await call('/api/invitations/accept', {
    method: 'POST',
    headers: sameSite({ cookie: '__Host-em_session=aaaa.bbbb.cccc' }),
    body,
  });
  assert.equal(withCookie.status, 503, 'nothing can be verified without credentials, and nobody joins');
  assert.equal((await withCookie.json()).error.code, 'server_not_configured');
  assert.equal(withCookie.headers.getSetCookie().length, 0);

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    assert.equal(
      (await call('/api/invitations/accept', { method, headers: sameSite() })).status,
      405,
      `${method} must not exist`,
    );
});

test('rate limiting works on the real server: the 61st sign-in attempt from one address in a minute gets 429', async () => {
  const ip = freshIp();
  const codes = [];
  for (let i = 0; i < 62; i++) {
    const res = await call('/api/session', { method: 'POST', headers: sameSite(), body: '{"idToken":5}', ip });
    codes.push(res.status);
  }
  assert.ok(
    codes.slice(0, 60).every((c) => c === 422),
    `first 60: ${[...new Set(codes.slice(0, 60))]}`,
  );
  assert.equal(codes[60], 429);
  assert.ok(
    Number(
      (await call('/api/session', { method: 'POST', headers: sameSite(), body: '{}', ip })).headers.get('retry-after'),
    ) >= 1,
  );
  // another address is unaffected
  assert.equal(
    (await call('/api/session', { method: 'POST', headers: sameSite(), body: '{"idToken":5}' })).status,
    422,
  );
});

test('a forged X-Forwarded-For prefix does not escape the rate limit (the proxy-appended address is what counts)', async () => {
  const real = freshIp();
  const codes = [];
  for (let i = 0; i < 62; i++) {
    const res = await call('/api/session', {
      method: 'POST',
      headers: sameSite(),
      body: '{"idToken":5}',
      ip: `10.0.0.${i % 250}, ${real}`,
    });
    codes.push(res.status);
  }
  assert.equal(codes[60], 429, 'forging the left-most entry changed nothing');
});

test('emulator settings in a production server are refused: health says "misconfigured", everything else 503', async () => {
  const at = misconfigured.baseURL;
  const health = await call('/api/health', { at });
  assert.equal(health.status, 503);
  const body = await health.json();
  assert.equal(body.status, 'misconfigured');
  assert.deepEqual(body.problems, ['emulator_in_production']);
  const session = await call('/api/session', { at });
  assert.equal(session.status, 503);
  assert.equal((await session.json()).error.code, 'server_not_configured');
});
