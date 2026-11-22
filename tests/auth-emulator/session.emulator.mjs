// The session endpoints against the REAL Firebase Admin SDK, talking to the Firebase Auth emulator. The unit tests in tests/server use a
// fake Admin SDK; this file checks that the real one behaves the way those fakes assume: token verification, session cookies,
// revocation, disabled and deleted users, custom claims, and the ERROR CODES the server branches on.
//
//   npm run test:auth-emulator:run     (starts the Auth emulator, runs this file, stops it)
//
// The Auth emulator is part of firebase-tools (no extra download). Firestore is faked here (users/{uid} and auditLogs): the Firestore
// emulator is exercised by the rules suite.
//
// What the emulator cannot show: it issues UNSIGNED tokens and the Admin SDK skips the signature check while an emulator is configured
// (this is why the server refuses emulator settings in production: tests/server/env-cookies.test.mjs), so a token with a forged
// signature cannot be tested here. Expired tokens cannot be produced without changing the clock either. Both stay covered by the fakes.
// The SDK also checks revocation on EVERY verification while an emulator is configured, whatever the checkRevoked argument says, so
// the argument itself ("revocation is checked") is pinned by the fake-based tests in tests/server, not here (mutation-tested).
//
// Every test that needs a session goes through startSession(), which FAILS unless sign-in returned 200 and set a cookie. A test can
// therefore never pass just because "nothing worked" (an early version of this file did exactly that).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getAdminAuth } from '../../src/server/firebase/admin.js';
import { readServerEnv } from '../../src/server/env.js';
import { sessionRoutes } from '../../src/server/api/session.js';
import { isBadCredentialError } from '../../src/server/auth/session.js';
import { cookieHeaderFrom, makeRuntime, req, TEST_ENV } from '../server/helpers/runtime.mjs';

const HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!HOST) {
  // Never skip silently: a skipped suite looks like a green one.
  throw new Error(
    'FIREBASE_AUTH_EMULATOR_HOST is not set. Run `npm run test:auth-emulator:run`, which starts the emulator for you.',
  );
}

const PROJECT = TEST_ENV.FIREBASE_ADMIN_PROJECT_ID;
const IDENTITY = `http://${HOST}/identitytoolkit.googleapis.com/v1`;
const PASSWORD = 'correct-horse-battery';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const realAuth = getAdminAuth(readServerEnv({ ...TEST_ENV, FIREBASE_AUTH_EMULATOR_HOST: HOST })); // the real Admin SDK
const t = makeRuntime({ env: { FIREBASE_AUTH_EMULATOR_HOST: HOST }, auth: () => realAuth, now: () => Date.now() });
const routes = sessionRoutes(t.runtime);
const COOKIE = t.env.cookie.name;

class EmulatorError extends Error {
  constructor(path, json) {
    super(`${path}: ${json?.error?.message ?? JSON.stringify(json)}`);
    this.emulatorMessage = json?.error?.message ?? '';
  }
}
async function identity(path, body) {
  const res = await fetch(`${IDENTITY}/${path}?key=fake-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new EmulatorError(path, json);
  return json;
}

let counter = 0;
/** Creates a user in the emulator. `signIn()` returns a FRESH ID token, as the browser's Firebase SDK would after a login. */
async function newUser({ verified = true, claims } = {}) {
  counter += 1;
  const email = `student${Date.now()}x${counter}@example.test`;
  const { localId } = await identity('accounts:signUp', { email, password: PASSWORD, returnSecureToken: true });
  if (verified) await realAuth.updateUser(localId, { emailVerified: true });
  if (claims) await realAuth.setCustomUserClaims(localId, claims);
  const signIn = async () =>
    (await identity('accounts:signInWithPassword', { email, password: PASSWORD, returnSecureToken: true })).idToken;
  return { uid: localId, email, signIn };
}

const signInRequest = (idToken) => req('/api/session', { method: 'POST', body: { idToken } });
const payload = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
const whoAmI = async (cookie) => (await routes.GET(req('/api/session', cookie ? { cookie } : {}))).json();
const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
};

/** Signs in through the real route. Fails the test unless the answer is 200 with a cookie. */
async function startSession(user) {
  const idToken = await user.signIn();
  const res = await routes.POST(signInRequest(idToken));
  assert.equal(res.status, 200, `sign-in should succeed: ${await res.clone().text()}`);
  const cookie = cookieHeaderFrom(res);
  assert.ok(cookie, 'a session cookie was set');
  assert.equal((await whoAmI(cookie)).authenticated, true, 'the new cookie works');
  return { idToken, cookie, value: cookie.slice(cookie.indexOf('=') + 1), res };
}

after(async () => {
  await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' }).catch(() => {});
});

test('a real ID token becomes a real session cookie that the real Admin SDK verifies', async () => {
  const user = await newUser();
  const { idToken, value, res } = await startSession(user);
  const body = await res.json();
  assert.equal(body.user.uid, user.uid);
  assert.equal(body.user.email, user.email);
  assert.equal(body.user.emailVerified, true);

  assert.equal(value.split('.').length, 3, 'it is a JWT, not an opaque id');
  assert.notEqual(value, idToken, 'the cookie is NOT the ID token');
  const claims = payload(value);
  assert.equal(claims.sub, user.uid);
  assert.ok(Math.abs(claims.exp - claims.iat - 5 * 24 * 3600) <= 2, 'the session lasts the configured five days');
  assert.notEqual(claims.iss, payload(idToken).iss, 'it is issued as a session cookie, not as an ID token');
  assert.match(claims.iss, /session\.firebase\.google\.com/);

  const who = await whoAmI(`${COOKIE}=${value}`);
  assert.equal(who.user.uid, user.uid);
  assert.equal(who.superAdmin, false);
  assert.equal(new Date(who.expiresAt).getTime(), claims.exp * 1000);
});

test('a user whose e-mail is not verified gets 403 and no cookie, and can sign in once verified', async () => {
  const user = await newUser({ verified: false });
  const res = await routes.POST(signInRequest(await user.signIn()));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'email_not_verified');
  assert.equal(res.headers.getSetCookie().length, 0);
  await realAuth.updateUser(user.uid, { emailVerified: true });
  await startSession(user); // a fresh ID token now carries email_verified: true
});

test('garbage that is not a token is a 401, never a 500', async () => {
  const junk = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}`;
  const res = await routes.POST(signInRequest(junk));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.code, 'invalid_token');
  assert.equal(res.headers.getSetCookie().length, 0);
});

test('an ID token is not accepted as a session cookie, and the other way round', async () => {
  const user = await newUser();
  const { idToken, value } = await startSession(user);
  assert.equal((await whoAmI(`${COOKIE}=${idToken}`)).authenticated, false);
  const reverse = await routes.POST(signInRequest(value));
  assert.equal(reverse.status, 401, 'a session cookie cannot be traded for a new session');
});

test('"sign out everywhere" really revokes: the old cookie and the old ID token die, a new sign-in works', async () => {
  const user = await newUser();
  const { idToken, cookie } = await startSession(user);

  await wait(1100); // revocation has one-second resolution: a token issued in the same second is not "before" it
  const out = await routes.DELETE(req('/api/session?scope=all', { method: 'DELETE', cookie }));
  assert.equal(out.status, 200);
  assert.deepEqual(await out.json(), { ok: true, revokedAll: true });
  assert.match(
    out.headers.getSetCookie().join('\n'),
    new RegExp(`${COOKIE}=;`),
    'and the browser is told to drop the cookie',
  );

  const after = await routes.GET(req('/api/session', { cookie }));
  assert.equal((await after.json()).authenticated, false, 'the old cookie is dead');
  const replay = await routes.POST(signInRequest(idToken));
  assert.equal(replay.status, 401, 'the ID token issued before the revocation cannot start a new session either');

  await wait(1100);
  await startSession(user); // signing in again afterwards works
});

test('a disabled account loses its session and cannot start a new one', async () => {
  const user = await newUser();
  const { idToken, cookie } = await startSession(user);
  await realAuth.updateUser(user.uid, { disabled: true });

  assert.equal((await whoAmI(cookie)).authenticated, false, 'the existing session stops working');
  const replay = await routes.POST(signInRequest(idToken));
  assert.equal(replay.status, 401, 'the ID token cannot start a session any more');
  const refused = await user.signIn().catch((error) => error);
  assert.match(refused.emulatorMessage, /USER_DISABLED/, 'and the sign-in service itself refuses the account');
});

test('a deleted account loses its session', async () => {
  const user = await newUser();
  const { cookie } = await startSession(user);
  await realAuth.deleteUser(user.uid);
  assert.equal((await whoAmI(cookie)).authenticated, false);
});

test('the super-administrator claim is reported to the browser, other claims are not', async () => {
  const user = await newUser({ claims: { superAdmin: true, internalNote: 'do-not-leak' } });
  const { cookie, res } = await startSession(user);
  assert.ok(!(await res.clone().text()).includes('do-not-leak'));
  const text = await (await routes.GET(req('/api/session', { cookie }))).text();
  assert.equal(JSON.parse(text).superAdmin, true, 'the claim survives the trip through a real session cookie');
  assert.ok(!text.includes('do-not-leak'));
});

test('a suspended profile (users/{uid}.status) blocks the session even though Firebase Auth would allow it', async () => {
  const user = await newUser();
  t.db.docs.set(`users/${user.uid}`, { uid: user.uid, status: 'suspended' });
  const res = await routes.POST(signInRequest(await user.signIn()));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'account_blocked');
  assert.equal(res.headers.getSetCookie().length, 0);
  const denied = t.db.list('auditLogs').find((e) => e.action === 'session.create_denied' && e.actor?.uid === user.uid);
  assert.equal(denied?.meta?.reason, 'account_blocked', 'and the refusal is audited with its reason');
});

test('the errors the real SDK throws are the ones the server treats as "bad credential"', async () => {
  const user = await newUser();
  const { idToken, value } = await startSession(user);
  const thrown = {
    'ID token as cookie': await rejection(realAuth.verifySessionCookie(idToken, true)),
    'cookie as ID token': await rejection(realAuth.verifyIdToken(value, true)),
    junk: await rejection(realAuth.verifyIdToken('not-a-token', true)),
  };

  await wait(1100);
  await realAuth.revokeRefreshTokens(user.uid);
  thrown['revoked cookie'] = await rejection(realAuth.verifySessionCookie(value, true));
  thrown['revoked ID token'] = await rejection(realAuth.verifyIdToken(idToken, true));
  assert.equal(thrown['revoked cookie'].code, 'auth/session-cookie-revoked');
  assert.equal(thrown['revoked ID token'].code, 'auth/id-token-revoked');

  const second = await newUser();
  const live = await startSession(second);
  await realAuth.updateUser(second.uid, { disabled: true });
  thrown['disabled cookie'] = await rejection(realAuth.verifySessionCookie(live.value, true));
  thrown['disabled ID token'] = await rejection(realAuth.verifyIdToken(live.idToken, true));
  assert.equal(thrown['disabled cookie'].code, 'auth/user-disabled');

  const third = await newUser();
  const gone = await startSession(third);
  await realAuth.deleteUser(third.uid);
  thrown['deleted cookie'] = await rejection(realAuth.verifySessionCookie(gone.value, true));

  for (const [what, error] of Object.entries(thrown))
    assert.ok(isBadCredentialError(error), `${what}: the SDK threw ${error.code}, which the server does not recognise`);
});

// A second Admin SDK instance whose emulator host is a port nobody listens on. The SDK captures the host when the instance is
// created, so the environment variable can be restored straight away.
function unreachableAuth() {
  const saved = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:1';
  try {
    const app = initializeApp({ projectId: PROJECT }, `unreachable-${Date.now()}`);
    return { app, auth: getAuth(app) };
  } finally {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = saved;
  }
}

test('when Firebase Auth cannot be reached the answer is a retryable 503, and nobody is signed out by it', async () => {
  const user = await newUser();
  const { idToken, cookie } = await startSession(user);
  const dead = unreachableAuth();
  try {
    const down = sessionRoutes(
      makeRuntime({ env: { FIREBASE_AUTH_EMULATOR_HOST: HOST }, auth: () => dead.auth, now: () => Date.now() }).runtime,
    );
    const read = await down.GET(req('/api/session', { cookie }));
    assert.equal(read.status, 503, await read.clone().text());
    assert.equal((await read.json()).error.code, 'auth_unavailable');
    assert.ok(
      !read.headers.getSetCookie().some((c) => c.startsWith(`${COOKIE}=`)),
      "an outage must not clear anyone's cookie",
    );

    const create = await down.POST(signInRequest(idToken));
    assert.equal(create.status, 503, await create.clone().text());
    assert.equal((await create.json()).error.code, 'auth_unavailable');
    assert.equal(create.headers.getSetCookie().length, 0);
  } finally {
    await deleteApp(dead.app);
  }
  assert.equal((await whoAmI(cookie)).authenticated, true, 'with the backend back, the same cookie works again');
});
