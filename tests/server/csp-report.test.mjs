// POST /api/csp-report and the request proxy that sets the policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server.js';
import { cspReportRoutes, normalizeReports, scrubUri } from '../../src/server/api/cspReport.js';
import { config, proxy, proxyWith } from '../../src/proxy.js';
import { readServerEnv } from '../../src/server/env.js';
import { makeRuntime, req } from './helpers/runtime.mjs';

// ------------------------------------------------------------------ cleaning
test('scrubUri removes query strings and fragments (they can carry tokens) and keeps only the scheme of data/blob URIs', () => {
  assert.equal(scrubUri('https://exam.test/app/papers?token=SECRET&x=1#frag'), 'https://exam.test/app/papers');
  assert.equal(scrubUri('inline'), 'inline');
  assert.equal(scrubUri('eval'), 'eval');
  assert.equal(scrubUri('data:image/png;base64,AAAA'), 'data:');
  assert.equal(scrubUri('blob:https://exam.test/1234-5678'), 'blob:');
  assert.equal(scrubUri('chrome-extension://abcdef/content.js'), 'chrome-extension:');
  assert.equal(scrubUri(42), undefined);
  assert.equal(scrubUri('x'.repeat(5000)).length <= 200, true);
  assert.ok(!/[\r\n<>"]/.test(scrubUri('weird\r\n<script>"value"')));
});

const legacy = {
  'csp-report': {
    'document-uri': 'https://exam.test/app/dashboard?session=abc',
    'blocked-uri': 'https://evil.example/x.js?steal=1',
    'violated-directive': 'script-src-elem',
    'effective-directive': 'script-src-elem',
    disposition: 'report',
    'source-file': 'https://exam.test/_next/static/a.js',
    'line-number': 12,
    'column-number': 3,
    'original-policy': 'default-src self; ... (long, never logged)',
    'script-sample': 'secret-looking sample',
  },
};

test('legacy report-uri reports are reduced to a short whitelist of clean fields', () => {
  const [r] = normalizeReports(legacy);
  assert.deepEqual(r, {
    documentUri: 'https://exam.test/app/dashboard',
    blockedUri: 'https://evil.example/x.js',
    violatedDirective: 'script-src-elem',
    effectiveDirective: 'script-src-elem',
    disposition: 'report',
    sourceFile: 'https://exam.test/_next/static/a.js',
    line: 12,
    column: 3,
  });
  assert.ok(!JSON.stringify(r).includes('secret-looking') && !JSON.stringify(r).includes('original-policy'));
});

test('Reporting API reports (application/reports+json) are understood too', () => {
  const rs = normalizeReports([
    {
      type: 'csp-violation',
      url: 'https://exam.test/x?y=1',
      body: {
        documentURL: 'https://exam.test/x?y=1',
        blockedURL: 'inline',
        effectiveDirective: 'script-src',
        lineNumber: 7,
      },
    },
    { type: 'deprecation', body: {} },
    'garbage',
    null,
  ]);
  assert.equal(rs.length, 1);
  assert.deepEqual(rs[0], {
    documentUri: 'https://exam.test/x',
    blockedUri: 'inline',
    violatedDirective: 'script-src',
    effectiveDirective: 'script-src',
    line: 7,
  });
});

test('garbage, wrong types and huge batches are tolerated and capped', () => {
  for (const bad of [
    null,
    undefined,
    5,
    'x',
    [],
    {},
    { 'csp-report': 'x' },
    { 'csp-report': null },
    [{ type: 'csp-violation', body: 5 }],
  ])
    assert.ok(Array.isArray(normalizeReports(bad)), String(bad));
  const many = Array.from({ length: 500 }, () => ({ type: 'csp-violation', body: { blockedURL: 'inline' } }));
  assert.equal(normalizeReports(many).length, 10);
  const [r] = normalizeReports({
    'csp-report': { 'line-number': -5, 'column-number': 1.5, 'violated-directive': 'a\r\nb' },
  });
  assert.deepEqual(
    r,
    { violatedDirective: 'a  b' },
    'negative or fractional numbers and control characters are dropped',
  );
});

// ------------------------------------------------------------------ the endpoint
function setup(options) {
  const t = makeRuntime(options);
  return { ...t, route: cspReportRoutes(t.runtime).POST };
}
const post = (t, body, headers = {}, extra = {}) =>
  t.route(
    new Request('https://exam.test/api/csp-report', {
      method: 'POST',
      headers: { 'content-type': 'application/csp-report', 'x-forwarded-for': '203.0.113.5', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...extra,
    }),
  );

test('a browser report is answered 204 with no body and logged as one line without the query string', async () => {
  const t = setup();
  const res = await post(t, legacy);
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');
  const line = t.logs.find((l) => l.event === 'csp.violation');
  assert.equal(line.level, 'warn');
  assert.equal(line.blockedUri, 'https://evil.example/x.js');
  assert.ok(!JSON.stringify(t.logs).includes('steal=1') && !JSON.stringify(t.logs).includes('session=abc'));
});

test('no cross-site header is needed (browsers do not send one), no sign-in, no Admin credentials', async () => {
  const t = setup({ env: { FIREBASE_AUTH_EMULATOR_HOST: '', FIRESTORE_EMULATOR_HOST: '' } });
  const res = await post(t, legacy, { origin: 'https://exam.test' });
  assert.equal(res.status, 204);
  assert.equal(t.auth.calls.length, 0);
  assert.equal(t.db.list('auditLogs').length, 0, 'nothing is stored');
});

test('every report content type is accepted; other types and invalid JSON are refused', async () => {
  const t = setup();
  for (const type of ['application/csp-report', 'application/reports+json', 'application/json'])
    assert.equal((await post(t, legacy, { 'content-type': type })).status, 204, type);
  assert.equal((await post(t, legacy, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(t, '{not json', {})).status, 400);
});

test('the body cap is 8 KiB and the rate limit is 30 a minute per address', async () => {
  const t = setup();
  assert.equal((await post(t, { 'csp-report': { 'blocked-uri': 'x'.repeat(9000) } })).status, 413);
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await post(t, legacy, { 'x-forwarded-for': '198.51.100.20' })).status);
  assert.equal(codes.filter((c) => c === 204).length, 30);
  assert.equal(codes[30], 429);
});

// ------------------------------------------------------------------ the proxy
const page = (path = '/') => new NextRequest(`https://exam.test${path}`);
const envFor = (extra = {}) => readServerEnv({ NODE_ENV: 'production', APP_ORIGIN: 'https://exam.test', ...extra });

test('proxy: report-only by default; a fresh nonce per request; the policy reaches the page through the request headers', () => {
  const a = proxyWith(page(), envFor());
  const b = proxyWith(page(), envFor());
  const policy = a.headers.get('content-security-policy-report-only');
  assert.ok(policy && !a.headers.get('content-security-policy'), 'report-only, not enforcing');
  const nonceOf = (res) => res.headers.get('content-security-policy-report-only').match(/'nonce-([^']+)'/)[1];
  assert.notEqual(nonceOf(a), nonceOf(b));
  assert.equal(
    a.headers.get('x-middleware-request-x-nonce'),
    nonceOf(a),
    'the page gets the same nonce (x-nonce request header)',
  );
  assert.equal(
    a.headers.get('x-middleware-request-content-security-policy-report-only'),
    policy,
    'Next reads the nonce from this',
  );
  assert.match(policy, /report-uri \/api\/csp-report$/);
  assert.match(policy, /generativelanguage\.googleapis\.com/, 'browser-side Gemini is allowed while it exists (D5)');
  assert.ok(!/unsafe-eval/.test(policy), 'no eval in production');
  assert.ok(!/upgrade-insecure-requests/.test(policy), 'a directive that report-only policies must not contain');
});

test('proxy: CSP_MODE=enforce enforces, CSP_MODE=off adds nothing, CSP_ALLOW_BROWSER_AI=false drops Gemini', () => {
  const enforce = proxyWith(page(), envFor({ CSP_MODE: 'enforce' }));
  assert.ok(
    enforce.headers.get('content-security-policy') && !enforce.headers.get('content-security-policy-report-only'),
  );
  const off = proxyWith(page(), envFor({ CSP_MODE: 'off' }));
  assert.equal(off.headers.get('content-security-policy'), null);
  assert.equal(off.headers.get('content-security-policy-report-only'), null);
  const noAi = proxyWith(page(), envFor({ CSP_ALLOW_BROWSER_AI: 'false' }));
  assert.ok(!/generativelanguage/.test(noAi.headers.get('content-security-policy-report-only')));
  assert.equal(
    envFor({ CSP_MODE: 'nonsense' }).csp.mode,
    'report-only',
    'an unknown value falls back to the safe mode',
  );
});

test('proxy: development allows eval and the hot-reload websocket, production does not', () => {
  const dev = proxyWith(page(), readServerEnv({ NODE_ENV: 'development' })).headers.get(
    'content-security-policy-report-only',
  );
  assert.match(dev, /unsafe-eval/);
  assert.match(dev, /connect-src[^;]* ws:/);
});

test('proxy matcher: pages only, never the API, static files or prefetches', () => {
  const [rule] = config.matcher;
  const re = new RegExp(`^${rule.source.replace(/\\\//g, '/')}$`);
  for (const yes of ['/', '/app/dashboard', '/login', '/print']) assert.ok(re.test(yes), `should run on ${yes}`);
  for (const no of [
    '/api/health',
    '/api/session',
    '/_next/static/chunks/a.js',
    '/_next/image',
    '/favicon.svg',
    '/icons/a.png',
    '/manifest.webmanifest',
    '/sw.js',
  ])
    assert.ok(!re.test(no), `should NOT run on ${no}`);
  assert.deepEqual(
    rule.missing.map((m) => m.key),
    ['next-router-prefetch', 'purpose'],
  );
});

test('the request helper still builds same-site requests for the other routes (sanity)', () => {
  assert.equal(req('/api/x').url, 'https://exam.test/api/x');
});

test('proxy: Next calls proxy(request, event); the event argument must not be mistaken for settings', () => {
  const res = proxy(page(), { waitUntil() {} }); // what Next really passes
  assert.ok(res.headers.get('content-security-policy-report-only') || res.headers.get('content-security-policy'));
  assert.equal(proxy.length, 1, 'proxy takes exactly one parameter');
});
