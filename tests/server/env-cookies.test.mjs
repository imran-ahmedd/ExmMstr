import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { inspect } from 'node:util';
import {
  Secret,
  ServerConfigError,
  assertServerEnv,
  clientIpFrom,
  normalizeOrigin,
  normalizePrivateKey,
  readServerEnv,
} from '../../src/server/env.js';
import { clearCookie, parseCookies, serializeCookie } from '../../src/server/http/cookies.js';

const { privateKey: PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const PROD = { NODE_ENV: 'production', APP_ORIGIN: 'https://exam.example.com' };
const CREDS = {
  FIREBASE_ADMIN_PROJECT_ID: 'tvexam',
  FIREBASE_ADMIN_CLIENT_EMAIL: 'svc@tvexam.iam.gserviceaccount.com',
  FIREBASE_ADMIN_PRIVATE_KEY: PEM.replace(/\n/g, '\\n'), // how hosts store it: one line with literal \n
};

// ------------------------------------------------------------------ environment
test('development defaults: localhost origins, plain cookie, nothing configured', () => {
  const env = readServerEnv({});
  assert.equal(env.nodeEnv, 'development');
  assert.deepEqual(env.allowedOrigins, ['http://localhost:3000', 'http://127.0.0.1:3000']);
  assert.equal(env.cookie.name, 'em_session');
  assert.equal(env.cookie.secure, false);
  assert.equal(env.firebase.configured, false);
  assert.equal(env.sessions.enabled, true);
  assert.equal(env.sessions.maxAgeMs, 5 * 24 * 3600 * 1000);
  assert.equal(env.buildId, 'dev');
});

test('production fails closed without APP_ORIGIN and uses a __Host- cookie', () => {
  const env = readServerEnv({ NODE_ENV: 'production' });
  assert.deepEqual(env.allowedOrigins, [], 'no origin is trusted until APP_ORIGIN is set');
  assert.equal(env.cookie.name, '__Host-em_session');
  assert.equal(env.cookie.secure, true);
  const withOrigin = readServerEnv(PROD);
  assert.deepEqual(withOrigin.allowedOrigins, ['https://exam.example.com']);
});

test('an https APP_ORIGIN makes the cookie Secure even outside production', () => {
  const env = readServerEnv({ APP_ORIGIN: 'https://staging.example.com' });
  assert.equal(env.cookie.secure, true);
  assert.equal(env.cookie.name, '__Host-em_session');
});

test('normalizeOrigin keeps scheme and host only and refuses other schemes', () => {
  assert.equal(normalizeOrigin('https://Exam.Example.com/some/path?q=1'), 'https://exam.example.com');
  assert.equal(normalizeOrigin('http://localhost:3000/'), 'http://localhost:3000');
  for (const bad of ['', '   ', 'javascript:alert(1)', 'ftp://x.test', 'not a url', undefined, null, 42])
    assert.equal(normalizeOrigin(bad), '', String(bad));
});

test('the private key is accepted as pasted into a host dashboard (\\n escapes, quotes)', () => {
  assert.equal(normalizePrivateKey(`"${PEM.replace(/\n/g, '\\n')}"`), PEM.trim());
  assert.equal(normalizePrivateKey(PEM), PEM.trim());
  const env = readServerEnv({ ...PROD, ...CREDS });
  assert.equal(env.firebase.configured, true);
  assert.equal(env.firebase.privateKey.reveal(), PEM.trim());
});

test('a wrong private key is a named problem, and the message never contains the value', () => {
  const env = readServerEnv({ ...PROD, ...CREDS, FIREBASE_ADMIN_PRIVATE_KEY: 'super-secret-but-not-a-pem' });
  assert.equal(env.firebase.configured, false);
  assert.equal(env.problems[0].code, 'invalid_private_key');
  assert.ok(!JSON.stringify(env.problems).includes('super-secret'));
  assert.throws(
    () => assertServerEnv(env),
    (e) => e instanceof ServerConfigError && e.code === 'invalid_private_key',
  );
});

test('credentials, or an emulator, make the Admin SDK "configured"; a project id alone does not', () => {
  assert.equal(readServerEnv({ ...PROD, FIREBASE_ADMIN_PROJECT_ID: 'tvexam' }).firebase.configured, false);
  assert.equal(readServerEnv({ ...PROD, ...CREDS }).firebase.configured, true);
  assert.equal(
    readServerEnv({
      NODE_ENV: 'test',
      FIREBASE_ADMIN_PROJECT_ID: 'demo-x',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    }).firebase.configured,
    true,
  );
  // the project id falls back to the public one, so the server and the browser cannot disagree by accident
  assert.equal(readServerEnv({ NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'tvexam' }).firebase.projectId, 'tvexam');
  assert.equal(readServerEnv({ VITE_FIREBASE_PROJECT_ID: 'old' }).firebase.projectId, 'old');
});

test('the Auth emulator accepts UNSIGNED tokens, so emulator settings are refused in production', () => {
  for (const name of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST']) {
    const env = readServerEnv({ ...PROD, ...CREDS, [name]: '127.0.0.1:9099' });
    assert.equal(env.problems[0].code, 'emulator_in_production', name);
    assert.throws(
      () => assertServerEnv(env, { need: 'none' }),
      (e) => e.code === 'emulator_in_production',
    );
  }
  // ...but they are fine in development and tests
  assert.deepEqual(readServerEnv({ NODE_ENV: 'test', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }).problems, []);
});

test('assertServerEnv names the missing variables without printing any value', () => {
  assert.throws(
    () => assertServerEnv(readServerEnv(PROD)),
    (e) => e.code === 'server_not_configured' && /FIREBASE_ADMIN_PRIVATE_KEY/.test(e.message),
  );
  assert.doesNotThrow(() => assertServerEnv(readServerEnv(PROD), { need: 'none' }));
});

test('session length is clamped to what Firebase allows (5 minutes to 14 days)', () => {
  const ms = (v) => readServerEnv({ SESSION_MAX_AGE_HOURS: v }).sessions.maxAgeMs;
  assert.equal(ms('1000'), 14 * 24 * 3600 * 1000);
  assert.equal(ms('0.0001'), 5 * 60 * 1000);
  assert.equal(ms('24'), 24 * 3600 * 1000);
  assert.equal(ms('abc'), 5 * 24 * 3600 * 1000);
  assert.equal(ms('-3'), 5 * 24 * 3600 * 1000);
});

test('SERVER_SESSIONS=off is the kill switch', () => {
  assert.equal(readServerEnv({ SERVER_SESSIONS: 'off' }).sessions.enabled, false);
  assert.equal(readServerEnv({ SERVER_SESSIONS: 'OFF ' }).sessions.enabled, false);
  assert.equal(readServerEnv({ SERVER_SESSIONS: 'on' }).sessions.enabled, true);
});

test('Secret never reveals its value through logging, JSON, string conversion or inspect', () => {
  const s = new Secret('hunter2-very-secret');
  for (const text of [String(s), `${s}`, JSON.stringify({ s }), inspect(s), inspect({ nested: { s } })])
    assert.ok(!text.includes('hunter2'), text);
  assert.equal(s.reveal(), 'hunter2-very-secret');
  const env = readServerEnv({ ...PROD, ...CREDS, AUDIT_IP_PEPPER: 'pepper-pepper-pepper-1' });
  const dump = JSON.stringify(env) + inspect(env, { depth: 6 });
  assert.ok(!dump.includes('BEGIN PRIVATE KEY') && !dump.includes('pepper-pepper'), 'whole-env dumps are safe to log');
});

test('a pepper shorter than 16 characters is ignored (too weak to protect addresses)', () => {
  assert.equal(readServerEnv({ AUDIT_IP_PEPPER: 'short' }).audit.ipPepper, null);
  assert.ok(readServerEnv({ AUDIT_IP_PEPPER: 'x'.repeat(16) }).audit.ipPepper instanceof Secret);
});

// ------------------------------------------------------------------ client address
const headers = (o) => new Headers(o);
const proxy = (hops, ipHeader = 'x-forwarded-for') => ({ ipHeader, hops });

test('client address: the entry the trusted proxy appended is used, never the client-written ones', () => {
  const h = headers({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }); // the client forged "6.6.6.6"; the proxy appended the real one
  assert.equal(clientIpFrom(h, proxy(1)), '203.0.113.7');
  assert.equal(clientIpFrom(headers({ 'x-forwarded-for': '203.0.113.7' }), proxy(1)), '203.0.113.7');
  assert.equal(clientIpFrom(headers({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7, 10.0.0.2' }), proxy(2)), '203.0.113.7');
});

test('client address: no proxy, short chain, garbage or missing header all mean "unknown"', () => {
  assert.equal(
    clientIpFrom(headers({ 'x-forwarded-for': '203.0.113.7' }), proxy(0)),
    'unknown',
    'hops=0: header ignored',
  );
  assert.equal(
    clientIpFrom(headers({ 'x-forwarded-for': '203.0.113.7' }), proxy(2)),
    'unknown',
    'chain shorter than hops',
  );
  assert.equal(clientIpFrom(headers({ 'x-forwarded-for': 'not-an-ip' }), proxy(1)), 'unknown');
  assert.equal(clientIpFrom(headers({ 'x-forwarded-for': "1.2.3.4'; DROP TABLE" }), proxy(1)), 'unknown');
  assert.equal(clientIpFrom(headers({}), proxy(1)), 'unknown');
});

test('client address: platform headers and IPv6', () => {
  assert.equal(
    clientIpFrom(headers({ 'cf-connecting-ip': '198.51.100.4' }), proxy(1, 'cf-connecting-ip')),
    '198.51.100.4',
  );
  assert.equal(clientIpFrom(headers({ 'x-forwarded-for': '2001:db8::1' }), proxy(1)), '2001:db8::1');
  assert.equal(clientIpFrom({ 'x-forwarded-for': '203.0.113.7' }, proxy(1)), '203.0.113.7', 'plain objects work too');
});

// ------------------------------------------------------------------ cookies
test('parseCookies: several cookies, quotes, first value wins, prototype-safe', () => {
  const c = parseCookies('a=1; b="two"; a=other; __proto__=x; constructor=y; =bad; bad name=z');
  assert.equal(c.a, '1');
  assert.equal(c.b, 'two');
  assert.equal(Object.getPrototypeOf(c), null);
  assert.equal(c.constructor, 'y', '"constructor" is only a name here');
  assert.equal(c['bad name'], undefined);
  assert.deepEqual(Object.keys(parseCookies('')), []);
  assert.deepEqual(Object.keys(parseCookies(null)), []);
});

test('serializeCookie: all protective attributes, max age in whole seconds', () => {
  const c = serializeCookie('__Host-em_session', 'abc.def.ghi', { maxAgeSec: 432000.9, secure: true, sameSite: 'lax' });
  assert.equal(c, '__Host-em_session=abc.def.ghi; Path=/; Max-Age=432000; HttpOnly; Secure; SameSite=Lax');
  assert.match(
    serializeCookie('em', 'v', { secure: false, httpOnly: false, sameSite: 'strict' }),
    /^em=v; Path=\/; SameSite=Strict$/,
  );
});

test('serializeCookie refuses anything that could inject attributes or headers', () => {
  for (const value of ['a;b', 'a\r\nSet-Cookie: x=y', 'a b', 'a,b', 'é'])
    assert.throws(() => serializeCookie('em', value), /Invalid cookie value/, JSON.stringify(value));
  for (const name of ['a b', 'a;b', '', 'a=b']) assert.throws(() => serializeCookie(name, 'v'), /Invalid cookie name/);
});

test('a __Host- cookie must be Secure and Path=/', () => {
  assert.throws(() => serializeCookie('__Host-x', 'v', { secure: false }), /__Host-/);
  assert.throws(() => serializeCookie('__Host-x', 'v', { path: '/api' }), /__Host-/);
});

test('clearCookie expires the cookie immediately in every browser', () => {
  const c = clearCookie('__Host-em_session', { secure: true });
  assert.match(
    c,
    /^__Host-em_session=; Path=\/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax$/,
  );
});
