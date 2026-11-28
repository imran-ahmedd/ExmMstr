// Parity suite for work package 2.2: the Next.js shell must behave exactly like the legacy Vite build for everything a signed-out
// visitor can do. Every scenario runs against BOTH builds and the observations must be identical; each scenario also asserts absolute
// expectations, so "both broken in the same way" cannot pass.
//
// Not covered here (needs a reachable Firestore, see docs/phase-2/): signed-in flows. Those are listed in the manual parity checklist.
//
//   npm run build && npm run build:next && npm run test:e2e
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, openObserved, pathOf, settle } from './lib/page.mjs';
import { requireBuilds, startLegacy, startNext } from './lib/servers.mjs';

let browser;
let legacy;
let shell;

before(async () => {
  requireBuilds();
  [legacy, shell] = await Promise.all([startLegacy(), startNext()]);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  legacy?.stop();
  shell?.stop();
});

const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
const h1Of = async (page) =>
  norm(
    await page
      .locator('#root h1')
      .first()
      .innerText({ timeout: 1000 })
      .catch(() => ''),
  );
const rootText = async (page) => norm(await page.evaluate(() => document.getElementById('root')?.innerText ?? ''));

/** Runs a scenario on both builds, requires identical observations and no problems, and returns the shell's observation. */
async function onBoth(scenario) {
  const result = {};
  for (const [key, target] of [
    ['legacy', legacy],
    ['shell', shell],
  ]) {
    const { problems, data } = await scenario(target);
    assert.deepEqual(problems, [], `${target.name}: unexpected browser problems`);
    result[key] = data;
  }
  assert.deepStrictEqual(result.shell, result.legacy, 'the Next.js shell and the legacy build disagree');
  return result.shell;
}

const PUBLIC_ROUTES = ['/', '/login', '/register', '/forgot-password', '/verify-email', '/definitely-not-a-page'];
const PROTECTED_ROUTES = [
  '/app',
  '/app/dashboard',
  '/app/papers',
  '/app/papers/abc123',
  '/app/question-bank',
  '/app/design-studio/xyz',
  '/onboarding',
  '/print',
];

test('public routes render the same screens in both builds', async () => {
  const observed = await onBoth(async (target) => {
    const { context, page, problems } = await openObserved(browser, target.baseURL);
    const data = [];
    for (const route of PUBLIC_ROUTES) {
      await page.goto(route, { waitUntil: 'load' });
      await settle(page);
      data.push({
        route,
        finalPath: pathOf(page),
        title: await page.title(),
        h1: await h1Of(page),
        text: (await rootText(page)).slice(0, 700),
        fields: await page.$$eval('#root input, #root select, #root textarea', (els) =>
          els.map((e) => ({
            tag: e.tagName.toLowerCase(),
            type: e.getAttribute('type'),
            name: e.getAttribute('name'),
            autocomplete: e.getAttribute('autocomplete'),
            placeholder: e.getAttribute('placeholder'),
          })),
        ),
        links: await page.$$eval('#root a[href]', (as) => [...new Set(as.map((a) => a.getAttribute('href')))].sort()),
      });
    }
    await context.close();
    return { problems, data };
  });

  const byRoute = Object.fromEntries(observed.map((o) => [o.route, o]));
  assert.equal(byRoute['/'].finalPath, '/');
  assert.match(byRoute['/'].text, /Build the whole exam paper in one place/);
  assert.match(byRoute['/login'].h1, /Sign in/i);
  assert.ok(
    byRoute['/login'].fields.some((f) => f.type === 'password'),
    'login has a password field',
  );
  assert.ok(byRoute['/register'].fields.length >= 3, 'register has its form fields');
  assert.match(byRoute['/definitely-not-a-page'].text, /404/);
  for (const o of observed) assert.equal(o.title, 'EXAM MASTER', `${o.route} title`);
});

test('protected routes send a signed-out visitor to /login (and never loop)', async () => {
  const observed = await onBoth(async (target) => {
    const { context, page, problems } = await openObserved(browser, target.baseURL);
    const data = [];
    for (const route of PROTECTED_ROUTES) {
      await page.goto(route, { waitUntil: 'load' });
      await settle(page);
      data.push({ route, finalPath: pathOf(page), h1: await h1Of(page) });
    }
    await context.close();
    return { problems, data };
  });
  for (const o of observed) assert.equal(o.finalPath, '/login', `${o.route} must end at /login`);
});

test('client-side navigation keeps the app mounted and history works', async () => {
  const observed = await onBoth(async (target) => {
    const { context, page, problems } = await openObserved(browser, target.baseURL);
    await page.goto('/', { waitUntil: 'load' });
    await settle(page);
    // Tag the document and a node owned by the app's providers: a reload or a remount of the provider tree removes the tags.
    await page.evaluate(() => {
      window.__sameDocument = true;
      document.querySelector('[aria-live="polite"]').setAttribute('data-tag', 'providers-alive');
    });
    const steps = [];
    const snap = async (label) =>
      steps.push({
        label,
        path: pathOf(page),
        h1: await h1Of(page),
        sameDocument: await page.evaluate(() => window.__sameDocument === true),
        providersAlive: await page.evaluate(
          () => document.querySelector('[aria-live="polite"][data-tag="providers-alive"]') !== null,
        ),
      });
    const go = async (action, expectedPath) => {
      await action();
      await page.waitForFunction((p) => location.pathname === p, expectedPath);
      await settle(page);
    };

    await snap('landing');
    await go(() => page.getByRole('link', { name: 'Sign in' }).first().click(), '/login');
    await snap('clicked Sign in');
    await go(() => page.goBack(), '/');
    await snap('back to landing');
    await go(
      () =>
        page
          .getByRole('link', { name: /Create account/i })
          .first()
          .click(),
      '/register',
    );
    await snap('clicked Create account');
    await go(() => page.goBack(), '/');
    await snap('back to landing again');
    await go(() => page.goForward(), '/register');
    await snap('forward to register');
    await context.close();
    return { problems, data: steps };
  });

  assert.deepEqual(
    observed.map((s) => s.path),
    ['/', '/login', '/', '/register', '/', '/register'],
  );
  for (const s of observed) {
    assert.equal(s.sameDocument, true, `${s.label}: the page was reloaded`);
    assert.equal(s.providersAlive, true, `${s.label}: the provider tree was remounted`);
  }
});

test('deep links, reloads, query strings, hashes and the redirect back-button', async () => {
  const observed = await onBoth(async (target) => {
    const { context, page, problems } = await openObserved(browser, target.baseURL);
    const data = {};
    await page.goto('/forgot-password', { waitUntil: 'load' });
    await settle(page);
    data.beforeReload = { path: pathOf(page), h1: await h1Of(page) };
    await page.reload({ waitUntil: 'load' });
    await settle(page);
    data.afterReload = { path: pathOf(page), h1: await h1Of(page) };

    await page.goto('/login?ref=abc&x=1#top', { waitUntil: 'load' });
    await settle(page);
    data.queryAndHash = pathOf(page);

    // visit "/", then a protected deep link that redirects with replace: Back must return to "/" and not bounce into a loop
    await page.goto('/', { waitUntil: 'load' });
    await settle(page);
    await page.goto('/app/papers', { waitUntil: 'load' });
    await settle(page);
    data.redirected = pathOf(page);
    await page.goBack({ waitUntil: 'load' });
    await settle(page);
    data.backAfterRedirect = pathOf(page);
    await context.close();
    return { problems, data };
  });
  assert.deepEqual(observed.beforeReload, observed.afterReload);
  assert.equal(observed.queryAndHash, '/login?ref=abc&x=1#top');
  assert.equal(observed.redirected, '/login');
  assert.equal(observed.backAfterRedirect, '/');
});

test('language and theme choices persist and cause no hydration errors', async () => {
  const observed = await onBoth(async (target) => {
    const data = {};
    const problems = [];

    // language: toggle to Bengali, reload, the choice sticks
    let s = await openObserved(browser, target.baseURL);
    await s.page.goto('/', { waitUntil: 'load' });
    await settle(s.page);
    await s.page.getByRole('button', { name: 'বাংলা' }).first().click();
    await s.page.waitForFunction(() => localStorage.getItem('em-lang') === 'bn');
    await s.page.reload({ waitUntil: 'load' });
    await settle(s.page);
    data.language = {
      stored: await s.page.evaluate(() => localStorage.getItem('em-lang')),
      htmlLang: await s.page.evaluate(() => document.documentElement.lang),
      signIn: /সাইন ইন/.test(await rootText(s.page)),
    };
    problems.push(...s.problems);
    await s.context.close();

    // theme: a stored "dark" wins before first paint
    s = await openObserved(browser, target.baseURL, { init: () => localStorage.setItem('em-theme', 'dark') });
    await s.page.goto('/', { waitUntil: 'load' });
    await settle(s.page);
    data.storedDark = await s.page.evaluate(() => document.documentElement.classList.contains('dark'));
    problems.push(...s.problems);
    await s.context.close();

    // theme: nothing stored -> follow the operating system
    s = await openObserved(browser, target.baseURL, { colorScheme: 'dark' });
    await s.page.goto('/', { waitUntil: 'load' });
    await settle(s.page);
    data.osDark = await s.page.evaluate(() => document.documentElement.classList.contains('dark'));
    problems.push(...s.problems);
    await s.context.close();

    s = await openObserved(browser, target.baseURL, { colorScheme: 'light' });
    await s.page.goto('/', { waitUntil: 'load' });
    await settle(s.page);
    data.osLight = await s.page.evaluate(() => document.documentElement.classList.contains('dark'));
    problems.push(...s.problems);
    await s.context.close();
    return { problems, data };
  });
  assert.deepEqual(observed.language, { stored: 'bn', htmlLang: 'bn', signIn: true });
  assert.deepEqual([observed.storedDark, observed.osDark, observed.osLight], [true, true, false]);
});

test('PWA files are served: manifest, icons, favicon and a JavaScript service worker', async () => {
  const observed = await onBoth(async (target) => {
    const { context, problems } = await openObserved(browser, target.baseURL);
    const data = {};
    for (const file of [
      '/manifest.webmanifest',
      '/favicon.svg',
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      '/icons/maskable-512.png',
      '/icons/apple-touch-icon.png',
      '/sw.js',
    ]) {
      const res = await context.request.get(file);
      const type = (res.headers()['content-type'] ?? '').split(';')[0];
      // text/javascript and application/javascript are both valid JavaScript MIME types; the two static servers just pick different ones
      data[file] = { status: res.status(), type: /javascript/.test(type) ? 'javascript' : type };
    }
    const manifest = await (await context.request.get('/manifest.webmanifest')).json();
    data.manifest = {
      name: manifest.name,
      display: manifest.display,
      start_url: manifest.start_url,
      icons: manifest.icons.length,
    };
    await context.close();
    return { problems, data };
  });
  for (const file of [
    '/manifest.webmanifest',
    '/favicon.svg',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/maskable-512.png',
    '/icons/apple-touch-icon.png',
    '/sw.js',
  ]) {
    assert.equal(observed[file].status, 200, file);
  }
  assert.equal(observed['/sw.js'].type, 'javascript');
  assert.equal(observed.manifest.display, 'standalone');
});

test('the document head carries the same metadata (PWA, icons, theme colour, fonts)', async () => {
  const observed = await onBoth(async (target) => {
    const { context, page, problems } = await openObserved(browser, target.baseURL);
    await page.goto('/', { waitUntil: 'load' });
    await settle(page);
    const data = await page.evaluate(() => {
      const clean = (s) => (s ?? '').replace(/initial-scale=1\.0/, 'initial-scale=1').replace(/,\s+/g, ',');
      const LINK_RELS = ['icon', 'manifest', 'apple-touch-icon', 'preconnect'];
      return {
        lang: document.documentElement.lang,
        title: document.title,
        metas: [...document.querySelectorAll('head meta[name]')]
          .filter((m) => m.name !== 'next-size-adjust')
          .map((m) => `${m.name}=${clean(m.content)}`)
          .sort(),
        links: [...document.querySelectorAll('head link[rel]')]
          .map((l) => `${l.getAttribute('rel')} ${l.getAttribute('href')}`)
          // Next adds a same-origin preconnect of its own to <head>; index.html never had one and nothing depends on it
          .filter((s) => s !== 'preconnect /')
          .filter(
            (s) =>
              LINK_RELS.some((r) => s.startsWith(`${r} `)) || /^stylesheet https:\/\/fonts\.googleapis\.com/.test(s),
          )
          .sort(),
      };
    });
    await context.close();
    return { problems, data };
  });
  for (const expected of [
    'theme-color=#0E2F26',
    'apple-mobile-web-app-capable=yes',
    'apple-mobile-web-app-title=EXAM MASTER',
    'apple-mobile-web-app-status-bar-style=default',
    'viewport=width=device-width,initial-scale=1',
  ])
    assert.ok(observed.metas.includes(expected), `missing <meta> ${expected}`);
  assert.ok(observed.links.includes('manifest /manifest.webmanifest'));
  assert.ok(observed.links.includes('apple-touch-icon /icons/apple-touch-icon.png'));
});

// The forms validate with zod through @hookform/resolvers. A resolver that cannot read the installed zod's errors makes every invalid
// submission throw instead of showing a message (that is what @hookform/resolvers 3 does with zod 4), and nothing else would notice:
// the schemas are fine and the forms render. tests/legacy-validators.test.mjs pins the same pair without a browser.
test('forms validate in the browser: invalid input shows its message next to the field, in both builds, with no script errors', async () => {
  const observed = await onBoth(async (target) => {
    const { context, page, problems } = await openObserved(browser, target.baseURL);
    const data = {};
    const errorsShown = async () =>
      (await page.$$eval('#root form p.err', (ps) => ps.map((p) => p.innerText.replace(/\s+/g, ' ').trim()))).sort();
    // a fresh page for every case, so a message left over from the previous case can never satisfy the wait
    const attempt = async (route, values) => {
      await page.goto(route, { waitUntil: 'load' });
      await settle(page);
      for (const [name, value] of Object.entries(values))
        await page.locator(`#root form input[name="${name}"]`).fill(value);
      await page.locator('#root form button[type="submit"]').first().click();
      await page.waitForSelector('#root form p.err', { timeout: 5000 });
      await page.waitForTimeout(250); // the messages of one submission are rendered together; this only lets the commit finish
      return errorsShown();
    };
    data.loginEmpty = await attempt('/login', {});
    data.loginBadEmail = await attempt('/login', { email: 'not-an-email', password: 'x' });
    data.registerManyProblems = await attempt('/register', { name: 'A', email: 'x', password: '123', confirm: '456' });
    data.registerMismatch = await attempt('/register', {
      name: 'Imran',
      email: 'imran@example.com',
      password: '123456',
      confirm: '1234567',
    });
    data.resetBadEmail = await attempt('/forgot-password', { email: 'nope' });
    await context.close();
    return { problems, data };
  });

  assert.deepEqual(observed.loginEmpty, ['Enter a valid email address', 'Enter your password']);
  assert.deepEqual(observed.loginBadEmail, ['Enter a valid email address']);
  for (const message of ['Enter your name', 'Enter a valid email address', 'Password must be at least 6 characters'])
    assert.ok(observed.registerManyProblems.includes(message), `register must say: ${message}`);
  assert.deepEqual(observed.registerMismatch, ['Passwords do not match']);
  assert.deepEqual(observed.resetBadEmail, ['Enter a valid email address']);
});
