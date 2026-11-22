// /api/session, /api/health and the JSON 404, driven exactly as the browser (or an attacker) would call them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { sessionRoutes } from '../../src/server/api/session.js';
import { healthRoutes } from '../../src/server/api/health.js';
import { notFoundRoute } from '../../src/server/api/notFound.js';
import { cookieHeaderFrom, fakeToken, idToken, makeRuntime, req } from './helpers/runtime.mjs';

function setup(options) {
  const t = makeRuntime(options);
  return {
    ...t,
    session: sessionRoutes(t.runtime),
    health: healthRoutes(t.runtime),
    notFound: notFoundRoute(t.runtime),
  };
}
const errorOf = async (res) => (await res.json()).error;
const signIn = (t, token, extra = {}) =>
  t.session.POST(req('/api/session', { method: 'POST', body: { idToken: token ?? idToken(t.clock) }, ...extra }));

// ------------------------------------------------------------------ POST /api/session
test('sign-in: a fresh ID token of a verified user becomes an HttpOnly, Secure, SameSite=Lax cookie', async () => {
  const t = setup();
  const res = await signIn(t);
  assert.equal(res.status, 200);
  const setCookie = res.headers.getSetCookie();
  assert.equal(setCookie.length, 1);
  const attrs = setCookie[0].split('; ');
  assert.match(attrs[0], /^__Host-em_session=[\w.-]+$/);
  for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${5 * 24 * 3600}`])
    assert.ok(attrs.includes(flag), `missing ${flag} in ${setCookie[0]}`);
  assert.ok(!attrs.some((a) => /^Domain=/i.test(a)), '__Host- cookies must not set Domain');

  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['expiresAt', 'ok', 'user']);
  assert.deepEqual(body.user, {
    uid: 'u_alice',
    email: 'alice@example.test',
    emailVerified: true,
    name: 'Alice',
    picture: null,
  });
  assert.equal(body.expiresAt, new Date(t.clock.now() + 5 * 24 * 3600 * 1000).toISOString());
  const cookieValue = cookieHeaderFrom(res).split('=')[1];
  assert.ok(!JSON.stringify(body).includes(cookieValue), 'the cookie value is never in the JSON body');
  assert.deepEqual(
    t.auth.calls.filter(([n]) => n === 'verifyIdToken'),
    [['verifyIdToken', true]],
    'revocation is checked',
  );
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('sign-in outside production over plain http uses a plain cookie name (no __Host-, not Secure)', async () => {
  const t = setup({ env: { NODE_ENV: 'development', APP_ORIGIN: 'http://localhost:3000' } });
  const res = await t.session.POST(
    req('/api/session', {
      method: 'POST',
      body: { idToken: idToken(t.clock) },
      headers: { origin: 'http://localhost:3000' },
    }),
  );
  assert.equal(res.status, 200);
  const header = res.headers.getSetCookie()[0];
  assert.match(header, /^em_session=/);
  assert.ok(!/Secure/.test(header) && /HttpOnly/.test(header));
});

test('sign-in is audited with a hashed address, never the raw address or the token', async () => {
  const t = setup();
  const token = idToken(t.clock);
  await signIn(t, token, { ip: '203.0.113.77', headers: { 'user-agent': 'Mozilla/5.0 test' } });
  const [entry] = t.db.list('auditLogs');
  assert.equal(entry.action, 'session.create');
  assert.deepEqual([entry.actor.type, entry.actor.uid], ['user', 'u_alice']);
  assert.equal(entry.ipPrefix, '203.0.113.0/24');
  assert.match(entry.ipHash, /^[0-9a-f]{32}$/);
  assert.deepEqual(entry.at, { __serverTimestamp: true });
  const dump = JSON.stringify(entry);
  assert.ok(!dump.includes('203.0.113.77'), 'the raw address is not stored');
  assert.ok(!dump.includes(token.slice(0, 40)), 'the token is not stored');
});

test('sign-in without a configured pepper stores no address information at all', async () => {
  const t = setup({ env: { AUDIT_IP_PEPPER: '' } });
  await signIn(t);
  const [entry] = t.db.list('auditLogs');
  assert.equal(entry.ipHash, undefined);
  assert.equal(entry.ipPrefix, undefined);
});

test('a failed audit write never blocks sign-in (it is logged instead)', async () => {
  const t = setup();
  t.db.failWrites = true;
  const res = await signIn(t);
  assert.equal(res.status, 200);
  assert.ok(t.logs.some((l) => l.event === 'audit.write_failed' && l.level === 'error'));
});

test('sign-in refuses a token that was issued too long ago (a stolen old token cannot start a session)', async () => {
  const t = setup();
  const nowSec = Math.floor(t.clock.now() / 1000);
  const res = await signIn(t, idToken(t.clock, { auth_time: nowSec - 6 * 60 }));
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, 'recent_login_required');
  assert.equal(res.headers.getSetCookie().length, 0);
  assert.equal(t.auth.calls.filter(([n]) => n === 'createSessionCookie').length, 0);
  // exactly at the limit is still fine; a time in the future (clock games) is not
  assert.equal((await signIn(t, idToken(t.clock, { auth_time: nowSec - 300 }))).status, 200);
  assert.equal((await signIn(t, idToken(t.clock, { auth_time: nowSec + 3600 }))).status, 401);
});

test('sign-in requires a verified e-mail address', async () => {
  const t = setup();
  for (const claim of [{ email_verified: false }, { email_verified: undefined }, { email_verified: 'true' }]) {
    const res = await signIn(t, idToken(t.clock, claim));
    assert.equal(res.status, 403, JSON.stringify(claim));
    assert.equal((await errorOf(res)).code, 'email_not_verified');
  }
  assert.equal(t.auth.calls.filter(([n]) => n === 'createSessionCookie').length, 0);
});

test('sign-in checks the account status once, fails closed on unknown values, and allows legacy accounts without one', async () => {
  const t = setup();
  const attempt = async (status) => {
    if (status === 'absent') t.db.docs.delete('users/u_alice');
    else t.db.docs.set('users/u_alice', status === 'no-field' ? { uid: 'u_alice' } : { uid: 'u_alice', status });
    return signIn(t);
  };
  for (const ok of ['active', 'no-field', 'absent']) assert.equal((await attempt(ok)).status, 200, ok);
  for (const blocked of ['suspended', 'disabled', 'deleted', 'banned', 'ACTIVE ', 'actve']) {
    const res = await attempt(blocked);
    assert.equal(res.status, 403, blocked);
    assert.equal((await errorOf(res)).code, 'account_blocked', blocked);
    assert.equal(res.headers.getSetCookie().length, 0);
  }
});

test('every refusal after the token is verified is audited with its reason', async () => {
  const t = setup();
  await signIn(t, idToken(t.clock, { email_verified: false }));
  t.db.docs.set('users/u_alice', { status: 'suspended' });
  await signIn(t);
  const reasons = t.db.list('auditLogs').map((e) => [e.action, e.meta?.reason]);
  assert.deepEqual(reasons, [
    ['session.create_denied', 'email_not_verified'],
    ['session.create_denied', 'account_blocked'],
  ]);
});

test('sign-in: forged, expired, revoked and disabled tokens are all the same 401 "invalid_token"', async () => {
  const t = setup();
  const nowSec = Math.floor(t.clock.now() / 1000);
  t.auth.revokedAfterSec.set('u_revoked', nowSec + 100);
  t.auth.disabled.add('u_disabled');
  const tokens = {
    expired: idToken(t.clock, { exp: nowSec - 5 }),
    'bad signature': idToken(t.clock, { bad: true }),
    revoked: idToken(t.clock, { sub: 'u_revoked' }),
    disabled: idToken(t.clock, { sub: 'u_disabled' }),
    'no subject': fakeToken({ email: 'x@y.z', exp: nowSec + 100, padding: 'p'.repeat(30) }),
  };
  for (const [label, token] of Object.entries(tokens)) {
    const res = await signIn(t, token);
    assert.equal(res.status, 401, label);
    assert.equal((await errorOf(res)).code, 'invalid_token', label);
    assert.equal(res.headers.getSetCookie().length, 0, label);
  }
  assert.equal(t.db.list('auditLogs').length, 0, 'unauthenticated noise is not written to the audit log');
});

// Codes the Admin SDK uses for "Firebase itself is the problem": auth/internal-error, auth/insufficient-permission (service account
// without rights), app/network-error (unreachable: seen from the real SDK in tests/auth-emulator), app/invalid-credential (wrong key).
const OUTAGE_CODES = [
  'auth/internal-error',
  'auth/insufficient-permission',
  'app/network-error',
  'app/invalid-credential',
];

test('sign-in: an outage of the sign-in service is a retryable 503, not a 401 and not a 500, and the cause is logged by code', async () => {
  for (const code of OUTAGE_CODES) {
    const t = setup();
    t.auth.outage = true;
    t.auth.outageCode = code;
    const res = await signIn(t);
    assert.equal(res.status, 503, code);
    assert.equal((await errorOf(res)).code, 'auth_unavailable', code);
    assert.equal(res.headers.getSetCookie().length, 0, code);
    const logged = t.logs.find((l) => l.event === 'auth.sdk_unavailable');
    assert.equal(logged?.code, code, 'the operator sees which SDK error it was');
    assert.deepEqual(
      Object.keys(logged).sort(),
      ['code', 'event', 'level'],
      'and only the code: messages can echo input',
    );
  }
});

test('sign-in: an SDK error that is neither a credential problem nor a Firebase problem stays a generic 500', async () => {
  const t = setup();
  t.auth.outage = true;
  t.auth.outageCode = 'something-else';
  const res = await signIn(t);
  assert.equal(res.status, 500);
  assert.equal((await errorOf(res)).code, 'internal_error');
});

test('sign-in input: not a token, too short, extra keys, wrong type, no JSON', async () => {
  const t = setup();
  const post = (body, extra) => t.session.POST(req('/api/session', { method: 'POST', body, ...extra }));
  for (const body of [
    {},
    { idToken: '' },
    { idToken: 'abc' },
    { idToken: 'x'.repeat(60) },
    { idToken: 123 },
    { idToken: idToken(t.clock), admin: true },
    [],
    'str',
  ])
    assert.equal((await post(body)).status, 422, JSON.stringify(body).slice(0, 40));
  const notJson = await post(undefined, { headers: { 'content-type': 'text/plain' } });
  assert.equal(notJson.status, 415, 'a body that is not declared as JSON');
  assert.equal(t.auth.calls.length, 0, 'none of the rejected requests reached the Admin SDK');
  const oversized = await post({ idToken: 'a.b.' + 'c'.repeat(20_000) });
  assert.equal(oversized.status, 413);
});

// The Firebase Auth emulator signs nothing: its ID tokens end in an empty part ("header.payload."). Real tokens never do.
const unsigned = (token) => token.replace(/\.[^.]*$/, '.');
// A throw-away key generated at run time (never a literal PEM in the repository: the secret scanner in tests/policy.test.mjs must stay strict).
const { privateKey: THROWAWAY_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const PRODUCTION_LIKE = {
  FIREBASE_AUTH_EMULATOR_HOST: '', // no emulator; the credentials below only make the settings "configured" (the Admin SDK is faked here)
  FIREBASE_ADMIN_CLIENT_EMAIL: 'svc@demo-exam-master.iam.gserviceaccount.com',
  FIREBASE_ADMIN_PRIVATE_KEY: THROWAWAY_PEM,
};

test('sign-in: a token with an empty signature part is refused, unless an Auth emulator is configured', async () => {
  const live = setup({ env: PRODUCTION_LIKE });
  const refused = await signIn(live, unsigned(idToken(live.clock)));
  assert.equal(refused.status, 422, 'against real Firebase the shape check demands a signature part');
  assert.equal(live.auth.calls.length, 0, 'and the Admin SDK is not even asked');

  const emulated = setup(); // TEST_ENV points at an Auth emulator
  const accepted = await signIn(emulated, unsigned(idToken(emulated.clock)));
  assert.equal(accepted.status, 200, 'the emulator issues such tokens, so local development must accept them');
  assert.equal(emulated.auth.calls.filter(([n]) => n === 'verifyIdToken').length, 1, 'the token was still verified');
});

test('sign-in: an emulator can never relax anything in production (the server refuses to run that way)', async () => {
  const t = setup({ env: { NODE_ENV: 'production' } }); // TEST_ENV also sets FIREBASE_AUTH_EMULATOR_HOST
  const res = await signIn(t, unsigned(idToken(t.clock)));
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'server_not_configured');
  assert.equal(res.headers.getSetCookie().length, 0);
  assert.equal(t.auth.calls.length, 0);
});

test('sign-in is CSRF protected', async () => {
  const t = setup();
  const res = await signIn(t, undefined, { headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal((await errorOf(res)).code, 'csrf_failed');
  assert.equal(t.auth.calls.length, 0, 'the token was not even looked at');
});

test('sign-in rate limits: per address, and per user', async () => {
  const t = setup();
  const burst = [];
  for (let i = 0; i < 11; i++) burst.push((await signIn(t, undefined, { ip: `198.51.100.${i + 1}` })).status);
  assert.deepEqual(burst.slice(0, 10), Array(10).fill(200));
  assert.equal(burst[10], 429, 'the 11th session for the same user within a minute');
  const t2 = setup();
  const codes = [];
  for (let i = 0; i < 61; i++)
    codes.push(
      (await t2.session.POST(req('/api/session', { method: 'POST', body: { idToken: 'a.b.c' }, ip: '198.51.100.9' })))
        .status,
    );
  assert.equal(codes[60], 429, 'the 61st call from one address in a minute, even with junk tokens');
});

test('sign-in: switched off (SERVER_SESSIONS=off) or not configured answers 503 before looking at the token', async () => {
  const off = setup({ env: { SERVER_SESSIONS: 'off' } });
  const res = await signIn(off);
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'sessions_disabled');
  assert.equal(off.auth.calls.length, 0);

  const none = setup({ env: { FIREBASE_AUTH_EMULATOR_HOST: '', FIRESTORE_EMULATOR_HOST: '' } });
  const res2 = await signIn(none);
  assert.equal(res2.status, 503);
  assert.equal((await errorOf(res2)).code, 'server_not_configured');
  assert.equal(none.auth.calls.length, 0);
});

// ------------------------------------------------------------------ GET /api/session
test('GET: the cookie from sign-in identifies the user; no cookie means authenticated:false', async () => {
  const t = setup();
  const anon = await (await t.session.GET(req('/api/session'))).json();
  assert.deepEqual(anon, { authenticated: false, sessionsEnabled: true });

  const cookie = cookieHeaderFrom(await signIn(t));
  const res = await t.session.GET(req('/api/session', { cookie }));
  const body = await res.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.user.uid, 'u_alice');
  assert.equal(body.superAdmin, false);
  assert.ok(body.expiresAt);
  assert.ok(!JSON.stringify(body).includes(cookie.split('=')[1]), 'the cookie value is not echoed');
  assert.deepEqual(Object.keys(body.user).sort(), ['email', 'emailVerified', 'name', 'picture', 'uid']);
});

test('GET: an administrator claim is reported, other claims are not leaked', async () => {
  const t = setup();
  const cookie = cookieHeaderFrom(
    await signIn(t, idToken(t.clock, { superAdmin: true, internalNote: 'secret', platformRole: 'finance_admin' })),
  );
  const res = await t.session.GET(req('/api/session', { cookie }));
  const text = await res.text();
  assert.equal(JSON.parse(text).superAdmin, true);
  assert.ok(!text.includes('internalNote') && !text.includes('secret'));
});

test('GET: after "sign out everywhere" the old cookie stops working, and the stale cookie is cleared', async () => {
  const t = setup();
  const cookie = cookieHeaderFrom(await signIn(t));
  assert.equal((await (await t.session.GET(req('/api/session', { cookie }))).json()).authenticated, true);
  t.clock.advance(2000);
  const out = await t.session.DELETE(req('/api/session?scope=all', { method: 'DELETE', cookie }));
  assert.deepEqual(await out.json(), { ok: true, revokedAll: true });
  const after = await t.session.GET(req('/api/session', { cookie }));
  assert.equal((await after.json()).authenticated, false);
  assert.match(after.headers.getSetCookie()[0], /Max-Age=0/);
});

test('GET: an expired session reads as signed out', async () => {
  const t = setup();
  const cookie = cookieHeaderFrom(await signIn(t));
  t.clock.advance(5 * 24 * 3600 * 1000 + 1000);
  assert.equal((await (await t.session.GET(req('/api/session', { cookie }))).json()).authenticated, false);
});

// ------------------------------------------------------------------ DELETE /api/session
test('sign-out clears the cookie, is audited, and revokes nothing by default', async () => {
  const t = setup();
  const cookie = cookieHeaderFrom(await signIn(t));
  const res = await t.session.DELETE(req('/api/session', { method: 'DELETE', cookie }));
  assert.deepEqual(await res.json(), { ok: true, revokedAll: false });
  assert.equal(res.headers.getSetCookie().length, 1, 'exactly one Set-Cookie (the kit does not add a duplicate)');
  assert.match(res.headers.getSetCookie()[0], /^__Host-em_session=; .*Max-Age=0/);
  assert.equal(t.auth.calls.filter(([n]) => n === 'revokeRefreshTokens').length, 0);
  assert.equal(t.db.list('auditLogs').at(-1).action, 'session.destroy');
  // the same cookie value still verifies server-side (cookies are stateless); that is why scope=all exists
});

test('sign-out never fails: without a cookie, or with garbage, it still answers 200 and clears the cookie', async () => {
  const t = setup();
  for (const cookie of [undefined, `${t.env.cookie.name}=garbage.garbage.garbage`]) {
    const res = await t.session.DELETE(req('/api/session', { method: 'DELETE', cookie }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, revokedAll: false });
    assert.match(res.headers.getSetCookie()[0], /Max-Age=0/);
  }
  assert.equal(t.auth.calls.filter(([n]) => n === 'revokeRefreshTokens').length, 0, 'revoking needs a proven identity');
});

test('sign-out everywhere is audited, and unknown scopes or CSRF attempts are refused', async () => {
  const t = setup();
  const cookie = cookieHeaderFrom(await signIn(t));
  assert.equal((await t.session.DELETE(req('/api/session?scope=bogus', { method: 'DELETE', cookie }))).status, 422);
  assert.equal(
    (
      await t.session.DELETE(
        req('/api/session?scope=all', { method: 'DELETE', cookie, headers: { origin: 'https://evil.example' } }),
      )
    ).status,
    403,
  );
  assert.equal(
    t.auth.calls.filter(([n]) => n === 'revokeRefreshTokens').length,
    0,
    'a cross-site request cannot sign the user out everywhere',
  );
  await t.session.DELETE(req('/api/session?scope=all', { method: 'DELETE', cookie }));
  assert.deepEqual(
    t.auth.calls.filter(([n]) => n === 'revokeRefreshTokens'),
    [['revokeRefreshTokens', 'u_alice']],
  );
  assert.equal(t.db.list('auditLogs').at(-1).action, 'session.revoke_all');
});

// ------------------------------------------------------------------ /api/health and the JSON 404
test('health: ok, with no secrets and only coarse facts', async () => {
  const t = setup({ env: { NEXT_PUBLIC_BUILD_ID: 'abc123' } });
  const res = await t.health.GET(req('/api/health'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    status: 'ok',
    buildId: 'abc123',
    time: new Date(t.clock.now()).toISOString(),
    server: { firebaseConfigured: true, sessionsEnabled: true },
  });
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('health: a broken configuration is reported by problem CODE only, with status 503', async () => {
  const t = setup({
    env: {
      NODE_ENV: 'production',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIREBASE_ADMIN_PRIVATE_KEY: 'topsecretvalue',
    },
  });
  const res = await t.health.GET(req('/api/health'));
  assert.equal(res.status, 503);
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(body.status, 'misconfigured');
  assert.deepEqual(body.problems.sort(), ['emulator_in_production', 'invalid_private_key']);
  assert.ok(!text.includes('topsecretvalue') && !text.includes('127.0.0.1'));
});

test('unknown /api paths answer JSON 404 for every method, with no CSRF 403 getting in the way', async () => {
  const t = setup();
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await t.notFound(
      new Request('https://exam.test/api/nope', { method, headers: { 'x-forwarded-for': '203.0.113.9' } }),
    );
    assert.equal(res.status, 404, method);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await errorOf(res)).code, 'route_not_found');
  }
});

// ------------------------------------------------------------------ the Next route files
test('the Next route files export the expected methods, run on Node, and are never statically cached', async () => {
  const load = (p) => import(`../../src/app/api/${p}/route.js`);
  const expectations = {
    health: ['GET'],
    session: ['GET', 'POST', 'DELETE'],
    'csp-report': ['POST'],
    '[...path]': ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  };
  for (const [dir, methods] of Object.entries(expectations)) {
    const mod = await load(dir);
    assert.equal(mod.runtime, 'nodejs', dir);
    assert.equal(mod.dynamic, 'force-dynamic', dir);
    for (const m of methods) assert.equal(typeof mod[m], 'function', `${dir} ${m}`);
  }
  const root = await import('../../src/app/api/route.js');
  assert.equal(typeof root.GET, 'function');
});
