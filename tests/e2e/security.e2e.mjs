// Security headers and the Content-Security-Policy as the real production server and a real Chromium see them.
//   npm run build:next && npm run test:e2e
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { freePort, requireBuilds, startNext } from './lib/servers.mjs';
import { launchBrowser, openObserved, settle } from './lib/page.mjs';

requireBuilds({ legacy: false });

let server;
let browser;
let base;

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = await startNext({ port, env: { APP_ORIGIN: base } });
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  await server?.stop();
});

const get = (path, headers = {}) => fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
const POLICY = 'content-security-policy-report-only';
const nonceInHeader = (res) => res.headers.get(POLICY)?.match(/'nonce-([^']+)'/)?.[1];

const STATIC = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cross-origin-opener-policy': 'same-origin-allow-popups',
};

test('every response carries the static security headers: pages, API answers and static files', async () => {
  const html = await (await get('/')).text();
  const asset = html.match(/href="(\/_next\/static\/[^"]+\.css)"/)?.[1];
  assert.ok(asset, 'the page links a static stylesheet');
  for (const path of ['/', '/login', '/api/health', '/api/nope', '/favicon.svg', asset]) {
    const res = await get(path);
    for (const [name, value] of Object.entries(STATIC)) assert.equal(res.headers.get(name), value, `${path}: ${name}`);
    assert.match(res.headers.get('permissions-policy'), /camera=\(\)/, path);
    assert.match(res.headers.get('strict-transport-security'), /max-age=31536000; includeSubDomains/, path);
    assert.equal(res.headers.get('x-powered-by'), null, `${path}: the framework is not advertised`);
  }
});

test('pages get a report-only policy with a fresh nonce; the API and static files get none', async () => {
  const a = await get('/');
  const b = await get('/');
  assert.ok(a.headers.get(POLICY) && !a.headers.get('content-security-policy'), 'report-only, nothing is blocked');
  assert.notEqual(nonceInHeader(a), nonceInHeader(b), 'a new nonce for every request');
  assert.match(a.headers.get(POLICY), /report-uri \/api\/csp-report/);
  for (const path of ['/api/health', '/favicon.svg', '/manifest.webmanifest', '/sw.js'])
    assert.equal((await get(path)).headers.get(POLICY), null, `${path} is not a page`);
  assert.equal((await get('/', { 'next-router-prefetch': '1' })).headers.get(POLICY), null, 'prefetches are skipped');
});

test('the nonce in the policy is the nonce on the scripts of that very page (including the inline theme script)', async () => {
  const res = await get('/app/dashboard');
  const nonce = nonceInHeader(res);
  const html = await res.text();
  assert.ok(nonce);
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(scripts.length >= 3, 'Next scripts and the theme script are present');
  for (const tag of scripts)
    assert.ok(tag.includes(`nonce="${nonce}"`), `script without the page nonce: ${tag.slice(0, 120)}`);
  assert.match(html, new RegExp(`<script nonce="${nonce.replace(/[+/=]/g, '\\$&')}">try\\{var t=localStorage`));
});

test('POST /api/csp-report on the real server: 204 for reports, 415 and 400 for junk', async () => {
  const send = (body, type = 'application/csp-report') =>
    fetch(`${base}/api/csp-report`, {
      method: 'POST',
      headers: { 'content-type': type, 'x-forwarded-for': '198.51.100.99' },
      body,
    });
  const report = JSON.stringify({
    'csp-report': { 'document-uri': `${base}/x?secret=1`, 'violated-directive': 'script-src-elem' },
  });
  assert.equal((await send(report)).status, 204);
  assert.equal((await send(report, 'text/plain')).status, 415);
  assert.equal((await send('{nope')).status, 400);
});

test('in a real browser the app runs under the policy with NO violations on its public screens', async () => {
  const { context, page, problems } = await openObserved(browser, base, {
    init: () => {
      window.__csp = [];
      document.addEventListener('securitypolicyviolation', (e) =>
        window.__csp.push(
          `${e.effectiveDirective} blocked=${e.blockedURI} source=${e.sourceFile}:${e.lineNumber} (${e.disposition})`,
        ),
      );
    },
  });
  const reports = [];
  page.on('request', (r) => r.url().endsWith('/api/csp-report') && reports.push(r.postData()?.slice(0, 200)));
  for (const path of ['/', '/login']) {
    await page.goto(`${base}${path}`);
    await settle(page);
    assert.deepEqual(await page.evaluate(() => window.__csp), [], `violations on ${path}`);
  }
  assert.deepEqual(reports, [], 'the browser sent no violation report');
  assert.deepEqual(problems, [], `console errors or failed requests: ${problems.join(' | ')}`);
  await context.close();
});

test('the machinery works end to end: an inline handler without a nonce is reported to /api/csp-report (and still runs, report-only)', async () => {
  const { context, page } = await openObserved(browser, base, {
    init: () => {
      window.__csp = [];
      document.addEventListener('securitypolicyviolation', (e) =>
        window.__csp.push({ directive: e.effectiveDirective, disposition: e.disposition }),
      );
    },
  });
  await page.goto(`${base}/login`);
  await settle(page);
  const reported = page.waitForRequest((r) => r.url().endsWith('/api/csp-report'), { timeout: 10_000 });
  // What injected markup looks like: an inline event handler. (A script that another script creates is trusted by 'strict-dynamic'
  // by design, so it is not a good stand-in for an attack.)
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div id="bait" onclick="window.__intruder = true">x</div>');
    document.getElementById('bait').click();
  });
  const request = await reported;
  assert.equal(request.method(), 'POST');
  assert.equal((await request.response()).status(), 204);
  const events = await page.evaluate(() => window.__csp);
  assert.ok(
    events.some((e) => /^script-src/.test(e.directive) && e.disposition === 'report'),
    JSON.stringify(events),
  );
  assert.equal(await page.evaluate(() => window.__intruder), true, 'report-only never blocks: the app keeps working');
  await context.close();
});
