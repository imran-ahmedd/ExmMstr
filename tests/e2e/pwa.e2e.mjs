// Real-browser checks of the offline behaviour (public/sw.js) on BOTH builds. "Offline" is real: the server process is stopped, so the
// only thing that can answer is the service worker's cache. The worker's policy (what it may cache, never /api, ...) is covered by the
// much faster tests/service-worker.test.mjs.
//
//   npm run build && npm run build:next && npm run test:e2e
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { resolveBuildId } from '../../config/public-env.mjs';
import { launchBrowser, openObserved, pathOf, settle } from './lib/page.mjs';
import { requireBuilds, startLegacy, startNext } from './lib/servers.mjs';

let browser;

before(async () => {
  requireBuilds();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

const BUILDS = [
  { name: 'legacy (Vite)', start: startLegacy },
  { name: 'shell (Next.js)', start: startNext },
];

const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
const h1Of = async (page) =>
  norm(
    await page
      .locator('#root h1')
      .first()
      .innerText({ timeout: 1000 })
      .catch(() => ''),
  );

/** Installs the worker the way a visitor would: open the app, wait until it is active and in control. */
async function installWorker(page) {
  await page.goto('/', { waitUntil: 'load' });
  await settle(page);
  const registration = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return { scope: reg.scope, script: reg.active?.scriptURL, state: reg.active?.state };
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10_000 });
  return registration;
}

/** What a visitor sees for each route while the server is gone. */
async function visitOffline(page, routes) {
  const seen = {};
  for (const route of routes) {
    await page.goto(route, { waitUntil: 'load', timeout: 20_000 });
    await settle(page);
    seen[route] = {
      path: pathOf(page),
      h1: await h1Of(page),
      offlinePage: /You are offline/.test(await page.evaluate(() => document.body.innerText)),
      text: norm(await page.evaluate(() => document.getElementById('root')?.innerText ?? '')).slice(0, 120),
    };
  }
  return seen;
}

for (const { name, start } of BUILDS) {
  test(`${name}: the worker is registered at the site root and versioned by the deploy id`, async () => {
    const server = await start();
    try {
      const { context, page, problems } = await openObserved(browser, server.baseURL, { serviceWorkers: 'allow' });
      const registration = await installWorker(page);
      assert.equal(registration.scope, `${server.baseURL}/`);
      assert.equal(registration.state, 'activated');
      const id = resolveBuildId(process.env); // CI builds carry the commit hash; local builds none
      assert.equal(registration.script, `${server.baseURL}/sw.js${id ? `?v=${id}` : ''}`);
      assert.deepEqual(problems, []);
      await context.close();
    } finally {
      await server.stop();
    }
  });

  test(`${name}: a used app reopens offline on every route, deep links included`, async () => {
    const server = await start();
    try {
      const { context, page, problems } = await openObserved(browser, server.baseURL, { serviceWorkers: 'allow' });
      await installWorker(page);
      // use it online under the worker's control, so everything the app loads passes through the cache
      await page.reload({ waitUntil: 'load' });
      await settle(page);
      await page.goto('/login', { waitUntil: 'load' });
      await settle(page);

      await server.stop(); // the connection is gone

      const seen = await visitOffline(page, ['/', '/login', '/register', '/app/papers', '/definitely-not-a-page']);
      for (const route of Object.keys(seen))
        assert.equal(seen[route].offlinePage, false, `${route} fell back to the offline page`);
      assert.equal(seen['/'].path, '/');
      assert.match(seen['/'].text, /Build the whole exam paper in one place/);
      assert.equal(seen['/login'].path, '/login', 'a deep link must keep its own URL');
      assert.match(seen['/login'].h1, /Sign in/i);
      assert.equal(seen['/register'].path, '/register');
      assert.equal(seen['/app/papers'].path, '/login', 'the signed-out guard still works offline');
      assert.match(seen['/definitely-not-a-page'].text, /404/);
      assert.deepEqual(problems, []);

      // the connection comes back: the same installed worker serves the live site again
      const again = await start({ port: server.port });
      try {
        await page.goto('/', { waitUntil: 'load' });
        await settle(page);
        assert.equal(pathOf(page), '/');
        assert.equal(await page.evaluate(() => navigator.serviceWorker.controller !== null), true);
      } finally {
        await again.stop();
      }
      await context.close();
    } finally {
      await server.stop();
    }
  });

  test(`${name}: a first visit can be reopened offline even if it was never reloaded`, async () => {
    const server = await start();
    try {
      const { context, page, problems } = await openObserved(browser, server.baseURL, { serviceWorkers: 'allow' });
      await installWorker(page); // no reload, no other page: only what the worker pre-cached at install is available
      await server.stop();
      const seen = await visitOffline(page, ['/', '/login']);
      assert.equal(seen['/'].offlinePage, false, 'the app shell and its scripts must have been pre-cached');
      assert.match(seen['/'].text, /Build the whole exam paper in one place/);
      assert.equal(seen['/login'].path, '/login');
      assert.match(seen['/login'].h1, /Sign in/i);
      assert.deepEqual(problems, []);
      await context.close();
    } finally {
      await server.stop();
    }
  });
}
