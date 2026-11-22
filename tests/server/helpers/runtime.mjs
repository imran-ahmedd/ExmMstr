// A hand-made runtime for route tests: real env parsing, real rate limiter, real audit-entry builder, fake Firebase.
// Nothing here talks to the network. The fakes imitate the error CODES the Admin SDK throws, because the code under test branches on them.
import { readServerEnv } from '../../../src/server/env.js';
import { createRuntime } from '../../../src/server/runtime.js';

export const ORIGIN = 'https://exam.test';
export const T0 = Date.UTC(2026, 10, 21, 12, 0, 0);

export const TEST_ENV = {
  NODE_ENV: 'test',
  APP_ORIGIN: ORIGIN,
  FIREBASE_ADMIN_PROJECT_ID: 'demo-exam-master',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', // makes `firebase.configured` true without credentials (never allowed in production)
  TRUSTED_PROXY_HOPS: '1',
  AUDIT_IP_PEPPER: 'test-pepper-0123456789abcdef',
};

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A string shaped like a JWT whose payload is `claims`. FakeAuth "verifies" it by reading the payload back. */
export function fakeToken(claims) {
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.${'s'.repeat(24)}`;
}
const claimsOf = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};

const authError = (code) => Object.assign(new Error(code), { code });

export class FakeAuth {
  constructor(clock) {
    this.clock = clock;
    this.revokedAfterSec = new Map(); // uid -> seconds: tokens issued before this are revoked
    this.disabled = new Set();
    this.calls = [];
    this.outage = false;
    this.outageCode = 'auth/internal-error'; // the real SDK throws app/network-error when Firebase cannot be reached
  }
  #decode(token, kind) {
    if (this.outage) throw authError(this.outageCode);
    const c = claimsOf(token);
    if (!c || !c.sub) throw authError('auth/argument-error');
    if (c.bad) throw authError(kind === 'cookie' ? 'auth/invalid-session-cookie' : 'auth/invalid-id-token');
    if (c.exp * 1000 <= this.clock.now())
      throw authError(kind === 'cookie' ? 'auth/session-cookie-expired' : 'auth/id-token-expired');
    return { ...c, uid: c.sub };
  }
  #checkRevoked(c, kind) {
    if (this.disabled.has(c.uid)) throw authError('auth/user-disabled');
    if ((this.revokedAfterSec.get(c.uid) ?? 0) > c.iat)
      throw authError(kind === 'cookie' ? 'auth/session-cookie-revoked' : 'auth/id-token-revoked');
  }
  async verifyIdToken(token, checkRevoked = false) {
    this.calls.push(['verifyIdToken', checkRevoked]);
    const c = this.#decode(token, 'id');
    if (checkRevoked) this.#checkRevoked(c, 'id');
    return c;
  }
  async createSessionCookie(idToken, { expiresIn }) {
    this.calls.push(['createSessionCookie', expiresIn]);
    if (this.outage) throw authError(this.outageCode);
    const c = this.#decode(idToken, 'id');
    const nowSec = Math.floor(this.clock.now() / 1000);
    return fakeToken({ ...c, iat: nowSec, exp: nowSec + Math.floor(expiresIn / 1000), kind: 'session' });
  }
  async verifySessionCookie(cookie, checkRevoked = false) {
    this.calls.push(['verifySessionCookie', checkRevoked]);
    const c = this.#decode(cookie, 'cookie');
    if (c.kind !== 'session') throw authError('auth/invalid-session-cookie'); // an ID token is not a session cookie
    if (checkRevoked) this.#checkRevoked(c, 'cookie');
    return c;
  }
  async revokeRefreshTokens(uid) {
    this.calls.push(['revokeRefreshTokens', uid]);
    this.revokedAfterSec.set(uid, Math.floor(this.clock.now() / 1000) + 1);
  }
}

class FakeDoc {
  constructor(store, path) {
    this.store = store;
    this.path = path;
    this.id = path.split('/').pop();
  }
  async get() {
    const data = this.store.docs.get(this.path);
    return {
      exists: data !== undefined,
      id: this.id,
      data: () => (data === undefined ? undefined : structuredClone(data)),
    };
  }
  async set(data) {
    if (this.store.failWrites) throw new Error('write refused (test)');
    this.store.docs.set(this.path, structuredClone(data));
  }
}

/** Just enough Firestore for the session and audit code: collection().doc(id?).get()/set(). */
export class FakeDb {
  constructor() {
    this.docs = new Map();
    this.failWrites = false;
    this.seq = 0;
  }
  collection(name) {
    return { doc: (id) => new FakeDoc(this, `${name}/${id ?? `auto${++this.seq}`}`) };
  }
  list(collection) {
    return [...this.docs].filter(([p]) => p.startsWith(`${collection}/`)).map(([path, data]) => ({ path, ...data }));
  }
}

export function makeRuntime({ env = {}, now, ...overrides } = {}) {
  const clock = { t: T0, now: () => clock.t, advance: (ms) => (clock.t += ms) };
  const auth = new FakeAuth(clock);
  const db = new FakeDb();
  const logs = [];
  const envValue = readServerEnv({ ...TEST_ENV, ...env });
  const runtime = createRuntime({
    env: () => envValue,
    now: now ?? clock.now,
    auth: () => auth,
    db: () => db,
    serverTimestamp: () => ({ __serverTimestamp: true }),
    log: (event, fields) => logs.push({ event, ...fields }),
    ...overrides,
  });
  return { runtime, clock, auth, db, logs, env: envValue };
}

/** A valid, freshly issued ID token for a verified user. */
export function idToken(clock, overrides = {}) {
  const nowSec = Math.floor(clock.now() / 1000);
  return fakeToken({
    sub: 'u_alice',
    email: 'alice@example.test',
    email_verified: true,
    name: 'Alice',
    auth_time: nowSec - 10,
    iat: nowSec - 10,
    exp: nowSec + 3000,
    ...overrides,
  });
}

/** Builds a same-origin browser request. Override headers to simulate attacks. */
export function req(path, { method = 'GET', body, headers = {}, cookie, ip = '203.0.113.9', json = true } = {}) {
  const h = new Headers({ 'x-forwarded-for': ip, ...headers });
  if (cookie) h.set('cookie', cookie);
  const mutating = method !== 'GET' && method !== 'HEAD';
  if (mutating) {
    if (!h.has('origin')) h.set('origin', ORIGIN);
    if (!h.has('x-em-csrf')) h.set('x-em-csrf', '1');
  }
  let payload;
  if (body !== undefined) {
    payload = json ? JSON.stringify(body) : body;
    if (json && !h.has('content-type')) h.set('content-type', 'application/json');
  }
  return new Request(`${ORIGIN}${path}`, { method, headers: h, body: payload });
}

export const cookieHeaderFrom = (response, name = '__Host-em_session') => {
  const raw = response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
};
