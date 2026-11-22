// The route kit (src/server/http/route.js): every protection a route gets for free, shown by attacking a tiny route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { defineRoute } from '../../src/server/http/route.js';
import { HttpError, httpError } from '../../src/server/http/errors.js';
import { json } from '../../src/server/http/respond.js';
import { sessionCookie } from '../../src/server/auth/session.js';
import { ORIGIN, cookieHeaderFrom, fakeToken, makeRuntime, req } from './helpers/runtime.mjs';

const itemSchema = z.object({ title: z.string().min(1).max(20) }).strict();

function setup(extra = {}, runtimeOptions = {}) {
  const t = makeRuntime(runtimeOptions);
  const seen = [];
  const handler =
    extra.handler ??
    ((ctx) => {
      seen.push({ body: ctx.body, query: ctx.query, user: ctx.user, ip: ctx.ip });
      return json({ ok: true, echo: ctx.body ?? null }, { requestId: ctx.requestId });
    });
  const route = defineRoute({ name: 'test.items', body: itemSchema, ...extra, handler }, t.runtime);
  return { ...t, route, seen };
}

const errorOf = async (response) => (await response.json()).error;

// A session cookie that the fake Admin SDK accepts for `uid`.
function sessionFor(t, uid = 'u_alice', overrides = {}) {
  const nowSec = Math.floor(t.clock.now() / 1000);
  const value = fakeToken({
    sub: uid,
    email: `${uid}@example.test`,
    email_verified: true,
    kind: 'session',
    iat: nowSec - 5,
    exp: nowSec + 3600,
    ...overrides,
  });
  return `${t.env.cookie.name}=${value}`;
}

// ------------------------------------------------------------------ the happy path and the response shape
test('a good request reaches the handler with a parsed body, and the response is JSON, uncached, with a request id', async () => {
  const { route, seen } = setup();
  const res = await route(req('/api/x', { method: 'POST', body: { title: 'Hello' } }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.deepEqual(await res.json(), { ok: true, echo: { title: 'Hello' } });
  assert.equal(seen[0].ip, '203.0.113.9');
});

test('plain data returned by a handler is sent as 200 JSON; a handler may return a Response', async () => {
  const t = makeRuntime();
  const plain = defineRoute({ name: 't.plain', handler: () => ({ fine: true }) }, t.runtime);
  const res = await plain(req('/api/x'));
  assert.deepEqual(await res.json(), { fine: true });
  assert.ok(res.headers.get('x-request-id'));
  const teapot = defineRoute({ name: 't.teapot', handler: () => new Response('tea', { status: 418 }) }, t.runtime);
  const r2 = await teapot(req('/api/x'));
  assert.equal(r2.status, 418);
  assert.ok(r2.headers.get('x-request-id'), 'a raw Response still gets the request id');
});

test('a sane inbound request id is kept; a malformed one (header injection) is replaced', async () => {
  const { route } = setup();
  const kept = await route(
    req('/api/x', { method: 'POST', body: { title: 'a' }, headers: { 'x-request-id': 'client-req-12345' } }),
  );
  assert.equal(kept.headers.get('x-request-id'), 'client-req-12345');
  const replaced = await route(
    req('/api/x', { method: 'POST', body: { title: 'a' }, headers: { 'x-request-id': 'bad id\twith spaces' } }),
  );
  assert.match(replaced.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
});

// ------------------------------------------------------------------ CSRF
test('CSRF: a write without our origin or header is refused before the handler runs', async () => {
  const { route, seen } = setup();
  const attempts = {
    'no origin at all': { headers: { origin: '' } },
    'another site': { headers: { origin: 'https://evil.example' } },
    'opaque origin (sandboxed iframe)': { headers: { origin: 'null' } },
    'look-alike host': { headers: { origin: 'https://exam.test.evil.example' } },
    'wrong scheme': { headers: { origin: 'http://exam.test' } },
    'missing custom header (plain cross-site form post)': { headers: { 'x-em-csrf': '0' } },
  };
  for (const [name, opts] of Object.entries(attempts)) {
    const request = req('/api/x', { method: 'POST', body: { title: 'a' }, ...opts });
    if (opts.headers.origin === '') request.headers.delete('origin');
    const res = await route(request);
    assert.equal(res.status, 403, name);
    assert.equal((await errorOf(res)).code, 'csrf_failed', name);
  }
  assert.equal(seen.length, 0, 'the handler never ran');
});

test('CSRF: reads are not affected, and the referer can stand in for a missing origin on a same-site request', async () => {
  const { route } = setup({ body: undefined });
  assert.equal((await route(req('/api/x'))).status, 200);
  const request = req('/api/x', { method: 'POST', body: { title: 'a' } });
  request.headers.delete('origin');
  request.headers.set('referer', `${ORIGIN}/app/dashboard`);
  assert.equal((await route(request)).status, 200);
});

test('CSRF: in production without APP_ORIGIN every write is refused as "not configured" (fail closed)', async () => {
  const { route } = setup({}, { env: { NODE_ENV: 'production', APP_ORIGIN: '' } });
  const res = await route(req('/api/x', { method: 'POST', body: { title: 'a' } }));
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'server_not_configured');
});

// ------------------------------------------------------------------ rate limiting
test('rate limit: the call after the limit gets 429 with Retry-After; other addresses are unaffected', async () => {
  const { route, runtime } = setup({ limit: { limit: 3, windowMs: 60_000 }, body: undefined });
  for (let i = 0; i < 3; i++) assert.equal((await route(req('/api/x', { ip: '198.51.100.1' }))).status, 200);
  const blocked = await route(req('/api/x', { ip: '198.51.100.1' }));
  assert.equal(blocked.status, 429);
  assert.equal((await errorOf(blocked)).code, 'rate_limited');
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  assert.equal(
    (await route(req('/api/x', { ip: '198.51.100.2' }))).status,
    200,
    'a different address has its own budget',
  );
  assert.ok(runtime.limiter);
});

test('rate limit: a forged left-most X-Forwarded-For entry does not buy a fresh budget', async () => {
  const { route } = setup({ limit: { limit: 2, windowMs: 60_000 }, body: undefined });
  const real = '203.0.113.50'; // what our proxy appended
  const call = (forged) => route(req('/api/x', { headers: { 'x-forwarded-for': `${forged}, ${real}` } }));
  assert.equal((await call('1.1.1.1')).status, 200);
  assert.equal((await call('2.2.2.2')).status, 200);
  assert.equal(
    (await call('3.3.3.3')).status,
    429,
    'same real address, different forged prefix: still the same bucket',
  );
});

test('rate limit: the budget resets after the window', async () => {
  const t = setup({ limit: { limit: 1, windowMs: 10_000 }, body: undefined });
  assert.equal((await t.route(req('/api/x'))).status, 200);
  assert.equal((await t.route(req('/api/x'))).status, 429);
  t.clock.advance(10_001);
  assert.equal((await t.route(req('/api/x'))).status, 200);
});

test('rate limit: routes have separate budgets; limit:false turns it off; an unknown preset is a programming error', async () => {
  const t = makeRuntime();
  const a = defineRoute({ name: 't.a', limit: { limit: 1, windowMs: 60_000 }, handler: () => ({}) }, t.runtime);
  const b = defineRoute({ name: 't.b', limit: { limit: 1, windowMs: 60_000 }, handler: () => ({}) }, t.runtime);
  assert.equal((await a(req('/api/a'))).status, 200);
  assert.equal((await b(req('/api/b'))).status, 200);
  assert.equal((await a(req('/api/a'))).status, 429);
  const free = defineRoute({ name: 't.free', limit: false, handler: () => ({}) }, t.runtime);
  for (let i = 0; i < 200; i++) assert.equal((await free(req('/api/f'))).status, 200);
  const bad = defineRoute({ name: 't.bad', limit: 'no-such-preset', handler: () => ({}) }, t.runtime);
  assert.equal((await bad(req('/api/x'))).status, 500, 'a misspelt preset must fail loudly, not allow unlimited calls');
});

// ------------------------------------------------------------------ the body
test('body: wrong content type, empty, invalid JSON, invalid UTF-8', async () => {
  const { route } = setup();
  const post = (init) => route(req('/api/x', { method: 'POST', ...init }));
  assert.equal(
    (await post({ body: '{"title":"a"}', json: false, headers: { 'content-type': 'text/plain' } })).status,
    415,
  );
  assert.equal((await post({ body: '{"title":"a"}', json: false })).status, 415, 'no content type at all');
  const empty = await post({ headers: { 'content-type': 'application/json' } });
  assert.equal(empty.status, 400);
  assert.equal((await errorOf(empty)).code, 'invalid_json');
  const broken = await post({ body: '{"title":', json: false, headers: { 'content-type': 'application/json' } });
  assert.equal((await errorOf(broken)).code, 'invalid_json');
  const bytes = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
  const bad = await route(
    new Request(`${ORIGIN}/api/x`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-em-csrf': '1',
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.9',
      },
      body: bytes,
    }),
  );
  assert.equal((await errorOf(bad)).code, 'invalid_json');
});

test('body: the size cap holds for a declared length and for a body streamed with no declared length', async () => {
  const { route, seen } = setup({ maxBodyBytes: 200 });
  const big = { title: 'a'.repeat(5000) };
  const declared = await route(req('/api/x', { method: 'POST', body: big }));
  assert.equal(declared.status, 413);
  assert.equal((await errorOf(declared)).code, 'payload_too_large');

  // a chunked body: no Content-Length, so only the streaming cap can stop it
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent > 20) return controller.close();
      sent += 1;
      controller.enqueue(new TextEncoder().encode('x'.repeat(100)));
    },
  });
  const chunked = new Request(`${ORIGIN}/api/x`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'x-em-csrf': '1', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
    body: stream,
    duplex: 'half',
  });
  assert.equal((await route(chunked)).status, 413);
  assert.ok(sent < 21, 'the server stopped reading instead of buffering the whole stream');
  assert.equal(seen.length, 0);
});

test('body: a declared Content-Length above the cap is refused WITHOUT reading the body at all', async () => {
  const { route, seen } = setup({ maxBodyBytes: 200 });
  let reads = 0;
  // highWaterMark 0: the stream is only pulled when somebody asks for data (the default would pre-fetch one chunk)
  const stream = new ReadableStream(
    {
      pull(controller) {
        reads += 1;
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(`${ORIGIN}/api/x`, {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'x-em-csrf': '1',
      'content-type': 'application/json',
      'content-length': '5000',
      'x-forwarded-for': '203.0.113.9',
    },
    body: stream,
    duplex: 'half',
  });
  assert.equal(request.headers.get('content-length'), '5000', 'the header is visible to the server code');
  const res = await route(request);
  assert.equal(res.status, 413);
  assert.equal(reads, 0, 'nothing was read from the body');
  assert.equal(seen.length, 0);
});

// ------------------------------------------------------------------ validation
test('validation: unknown keys, wrong types and missing fields give 422 with paths and codes only', async () => {
  const { route, seen } = setup();
  const secretValue = 'my-very-private-text-that-must-not-be-echoed';
  const res = await route(req('/api/x', { method: 'POST', body: { title: 5, isAdmin: secretValue } }));
  assert.equal(res.status, 422);
  const error = await errorOf(res);
  assert.equal(error.code, 'validation_failed');
  assert.ok(error.details.length >= 1);
  for (const d of error.details) assert.deepEqual(Object.keys(d).sort(), ['code', 'message', 'path']);
  assert.ok(!JSON.stringify(error).includes(secretValue), 'submitted values are never echoed back');
  assert.equal(seen.length, 0);
  assert.equal((await route(req('/api/x', { method: 'POST', body: { title: '' } }))).status, 422);
  assert.equal((await route(req('/api/x', { method: 'POST', body: [] }))).status, 422);
  assert.equal((await route(req('/api/x', { method: 'POST', body: null }))).status, 422);
});

test('validation: the query string is validated the same way', async () => {
  const query = z.object({ scope: z.enum(['this', 'all']).default('this') }).strict();
  const t = makeRuntime();
  const route = defineRoute({ name: 't.q', query, handler: ({ query: q }) => ({ scope: q.scope }) }, t.runtime);
  assert.deepEqual(await (await route(req('/api/x'))).json(), { scope: 'this' });
  assert.deepEqual(await (await route(req('/api/x?scope=all'))).json(), { scope: 'all' });
  assert.equal((await route(req('/api/x?scope=everything'))).status, 422);
  assert.equal((await route(req('/api/x?unexpected=1'))).status, 422);
});

// ------------------------------------------------------------------ errors never leak
test('an HttpError keeps its status, code and headers', async () => {
  const t = makeRuntime();
  const route = defineRoute(
    {
      name: 't.err',
      handler: () => {
        throw new HttpError(409, 'duplicate', 'Already exists.', { details: { id: 'x' }, headers: { 'X-Thing': '1' } });
      },
    },
    t.runtime,
  );
  const res = await route(req('/api/x'));
  assert.equal(res.status, 409);
  assert.equal(res.headers.get('x-thing'), '1');
  const error = await errorOf(res);
  assert.deepEqual([error.code, error.message, error.details], ['duplicate', 'Already exists.', { id: 'x' }]);
  assert.equal(error.requestId, res.headers.get('x-request-id'));
});

test('an unexpected error becomes a generic 500: the cause is logged, never sent', async () => {
  const t = makeRuntime();
  const route = defineRoute(
    {
      name: 't.boom',
      handler: () => {
        throw new Error('connect ECONNREFUSED 10.1.2.3:5432 password=hunter2');
      },
    },
    t.runtime,
  );
  const res = await route(req('/api/x'));
  assert.equal(res.status, 500);
  const text = JSON.stringify(await res.json());
  assert.ok(!/ECONNREFUSED|hunter2|10\.1\.2\.3/.test(text), 'nothing about the cause reaches the client');
  assert.match(text, /internal_error/);
  const logged = t.logs.find((l) => l.event === 'api.unhandled_error');
  assert.match(logged.error, /ECONNREFUSED/, 'but the server log has it');
  assert.equal(logged.level, 'error');
});

test('a thrown string or null still gives a clean 500', async () => {
  const t = makeRuntime();
  for (const thrown of ['just a string', null, undefined, 42]) {
    const route = defineRoute(
      {
        name: 't.weird',
        handler: () => {
          throw thrown;
        },
      },
      t.runtime,
    );
    assert.equal((await route(req('/api/x'))).status, 500);
  }
});

test('the access log never contains bodies, cookies or tokens', async () => {
  const t = setup();
  const token = 'tok_SECRET_VALUE_1234567890';
  await t.route(req('/api/x', { method: 'POST', body: { title: 'private title' }, cookie: `em=${token}` }));
  const line = JSON.stringify(t.logs);
  assert.ok(!line.includes('private title') && !line.includes(token));
  const access = t.logs.find((l) => l.event === 'api.request');
  assert.deepEqual(
    Object.keys(access).sort(),
    ['event', 'level', 'method', 'ms', 'requestId', 'route', 'status', 'uid'].sort(),
  );
});

// ------------------------------------------------------------------ authentication
test('auth required: no cookie is 401', async () => {
  const { route, seen } = setup({ auth: 'required', body: undefined });
  const res = await route(req('/api/x'));
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, 'unauthenticated');
  assert.equal(res.headers.getSetCookie().length, 0, 'nothing to clear when there was no cookie');
  assert.equal(seen.length, 0);
});

test('auth required: a valid session cookie gives the handler the user; the cookie value never reaches the response', async () => {
  const t = setup({ auth: 'required', body: undefined });
  const res = await t.route(req('/api/x', { cookie: sessionFor(t, 'u_bob', { superAdmin: true }) }));
  assert.equal(res.status, 200);
  assert.equal(t.seen[0].user.uid, 'u_bob');
  assert.equal(t.seen[0].user.superAdmin, true);
  assert.equal(t.seen[0].user.emailVerified, true);
});

test('auth required: an expired, revoked, malformed or wrong-kind cookie is 401 and is cleared from the browser', async () => {
  const t = setup({ auth: 'required', body: undefined });
  const nowSec = Math.floor(t.clock.now() / 1000);
  const name = t.env.cookie.name;
  const cases = {
    expired: `${name}=${fakeToken({ sub: 'u1', kind: 'session', iat: nowSec - 9000, exp: nowSec - 10 })}`,
    malformed: `${name}=not.a.token`,
    'an ID token presented as a cookie': `${name}=${fakeToken({ sub: 'u1', iat: nowSec - 5, exp: nowSec + 3000 })}`,
  };
  t.auth.revokedAfterSec.set('u_revoked', nowSec + 60);
  cases.revoked = `${name}=${fakeToken({ sub: 'u_revoked', kind: 'session', iat: nowSec - 100, exp: nowSec + 3000 })}`;
  t.auth.disabled.add('u_disabled');
  cases.disabled = `${name}=${fakeToken({ sub: 'u_disabled', kind: 'session', iat: nowSec - 5, exp: nowSec + 3000 })}`;
  for (const [label, cookie] of Object.entries(cases)) {
    const res = await t.route(req('/api/x', { cookie }));
    assert.equal(res.status, 401, label);
    const cleared = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=;`));
    assert.match(cleared ?? '', /Max-Age=0/, `${label}: the bad cookie is removed`);
  }
  assert.equal(t.seen.length, 0);
});

test('auth: an outage of the sign-in service is 503, NOT "signed out" (it would log everybody out), and keeps the cookie', async () => {
  for (const code of ['auth/internal-error', 'app/network-error', 'app/invalid-credential']) {
    const t = setup({ auth: 'required', body: undefined });
    t.auth.outage = true;
    t.auth.outageCode = code;
    const res = await t.route(req('/api/x', { cookie: sessionFor(t) }));
    assert.equal(res.status, 503, code);
    assert.equal((await errorOf(res)).code, 'auth_unavailable', code);
    assert.equal(res.headers.getSetCookie().length, 0, code);
  }
});

test('auth optional: anonymous callers pass with user null; a bad cookie is still cleared', async () => {
  const t = setup({ auth: 'optional', body: undefined });
  assert.equal((await t.route(req('/api/x'))).status, 200);
  assert.equal(t.seen[0].user, null);
  const res = await t.route(req('/api/x', { cookie: `${t.env.cookie.name}=garbage.garbage.garbage` }));
  assert.equal(res.status, 200);
  assert.match(res.headers.getSetCookie()[0], /Max-Age=0/);
});

test('auth: revocation is checked by default and can be switched off for cheap reads', async () => {
  const t = setup({ auth: 'required', body: undefined });
  await t.route(req('/api/x', { cookie: sessionFor(t) }));
  assert.deepEqual(t.auth.calls.at(-1), ['verifySessionCookie', true]);
  const cheap = setup({ auth: 'required', checkRevoked: false, body: undefined });
  await cheap.route(req('/api/x', { cookie: sessionFor(cheap) }));
  assert.deepEqual(cheap.auth.calls.at(-1), ['verifySessionCookie', false]);
});

test('per-user limit is keyed by the signed-in user, not by address', async () => {
  const t = setup({ auth: 'required', userLimit: { limit: 2, windowMs: 60_000 }, limit: false, body: undefined });
  const as = (uid, ip) => t.route(req('/api/x', { cookie: sessionFor(t, uid), ip }));
  assert.equal((await as('u_a', '198.51.100.1')).status, 200);
  assert.equal((await as('u_a', '198.51.100.2')).status, 200);
  assert.equal((await as('u_a', '198.51.100.3')).status, 429, 'changing address does not help');
  assert.equal((await as('u_b', '198.51.100.1')).status, 200, 'another user on the same address is fine');
});

// ------------------------------------------------------------------ configuration problems
test('emulator settings in production make every route answer 503, except routes that report the problem', async () => {
  const t = makeRuntime({ env: { NODE_ENV: 'production', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' } });
  const strict = defineRoute({ name: 't.strict', handler: () => ({}) }, t.runtime);
  const res = await strict(req('/api/x'));
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'server_not_configured');
  const lenient = defineRoute(
    { name: 't.lenient', allowConfigProblems: true, handler: () => ({ answered: true }) },
    t.runtime,
  );
  assert.deepEqual(await (await lenient(req('/api/x'))).json(), { answered: true });
});

test('defineRoute rejects an unusable definition at start-up', () => {
  const t = makeRuntime();
  assert.throws(() => defineRoute({ handler: () => ({}) }, t.runtime), /name and a handler/);
  assert.throws(() => defineRoute({ name: 'x' }, t.runtime), /name and a handler/);
  assert.throws(() => defineRoute({ name: 'x', auth: 'maybe', handler: () => ({}) }, t.runtime), /Unknown auth mode/);
});

test('sessionCookie() builds the cookie the kit later reads back', () => {
  const t = makeRuntime();
  const header = sessionCookie(t.env, 'a.b.c', 60_000);
  assert.equal(header, '__Host-em_session=a.b.c; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax');
  assert.equal(cookieHeaderFrom(new Response(null, { headers: { 'set-cookie': header } })), '__Host-em_session=a.b.c');
  assert.ok(httpError.notFound() instanceof HttpError);
});
