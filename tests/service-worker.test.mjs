// The service worker (public/sw.js) is plain JavaScript that runs inside a browser worker. Here it is evaluated in a sandbox with a fake
// Cache API and a fake network, so its POLICY can be tested in milliseconds: what it may cache, what it must never touch, how it versions
// itself. The real-browser behaviour (offline reopen, deep links, Next.js chunks) is covered by tests/e2e/pwa.e2e.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const keyOf = (req) => (typeof req === 'string' ? req : req.url);

function makeCaches(log) {
  const stores = new Map(); // cache name -> Map(url -> Response)
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async match(req, opts) {
          log.matches.push({ cache: name, url: keyOf(req), opts });
          return store.get(keyOf(req))?.clone();
        },
        async put(req, res) {
          store.set(keyOf(req), res);
        },
        async keys() {
          return [...store.keys()].map((url) => ({ url }));
        },
        async delete(req) {
          return store.delete(keyOf(req));
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match(req, opts) {
      log.matches.push({ cache: '*', url: keyOf(req), opts });
      for (const store of stores.values()) {
        const hit = store.get(keyOf(req));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };
}

const SHELL_HTML = (origin) =>
  `<!doctype html><html><head><link rel="stylesheet" href="/_next/static/chunks/b.css"><script src="/_next/static/chunks/a.js" async></script>` +
  `<script src="https://cdn.example/x.js"></script><script src="${origin}/assets/vite.js"></script></head><body>shell</body></html>`;

function loadWorker({ scope = 'https://app.test/', script = `${scope}sw.js?v=build42` } = {}) {
  const listeners = {};
  const log = { fetches: [], matches: [] };
  const caches = makeCaches(log);
  const net = { online: true, respond: null };
  const origin = new URL(scope).origin;

  const sandbox = {
    URL,
    Request,
    Response,
    Headers,
    setTimeout,
    clearTimeout,
    caches,
    self: {
      registration: { scope },
      location: new URL(script),
      addEventListener: (type, fn) => (listeners[type] = fn),
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    async fetch(input) {
      const url = keyOf(input);
      log.fetches.push(url);
      if (!net.online) throw new TypeError('Failed to fetch');
      if (net.respond) return net.respond(url);
      if (url === scope) return new Response(SHELL_HTML(origin), { headers: { 'content-type': 'text/html' } });
      return new Response(`network:${url}`, { headers: { 'content-type': 'text/plain' } });
    },
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: 'public/sw.js' });

  /** Simulates the browser firing a fetch event; resolves to what the worker answered, or { intercepted: false }. */
  async function request(url, { method = 'GET', mode = 'cors', headers = {} } = {}) {
    let responded;
    const waits = [];
    listeners.fetch({
      request: { url, method, mode, headers: new Headers(headers) },
      respondWith: (p) => (responded = Promise.resolve(p)),
      waitUntil: (p) => waits.push(p),
    });
    if (!responded) return { intercepted: false };
    const response = await responded;
    await Promise.all(waits);
    return { intercepted: true, response, text: await response.clone().text() };
  }

  /** Fires install/activate and waits for the work the worker handed to waitUntil. */
  async function lifecycle(type) {
    const waits = [];
    listeners[type]({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  }

  return { request, lifecycle, caches, net, log, origin, scope };
}

test('the deploy workflow can still stamp the worker: the placeholder appears exactly once', () => {
  assert.equal(SOURCE.match(/__BUILD_ID__/g).length, 1);
  assert.match(readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'), /s\/__BUILD_ID__\//);
});

test('the build id comes from the registration URL; the placeholder is the fallback', async () => {
  const stamped = loadWorker({ script: 'https://app.test/sw.js?v=abc123def456' });
  await stamped.request('https://app.test/', { mode: 'navigate' });
  assert.deepEqual([...stamped.caches.stores.keys()], ['em-shell-abc123def456']);

  const unstamped = loadWorker({ script: 'https://app.test/sw.js' });
  await unstamped.request('https://app.test/', { mode: 'navigate' });
  assert.deepEqual([...unstamped.caches.stores.keys()], ['em-shell-__BUILD_ID__']);
});

test('server endpoints are never intercepted, neither as requests nor as navigations', async () => {
  const w = loadWorker();
  for (const path of ['api/health', 'api/me', 'api/institutions?limit=5', 'api/']) {
    for (const mode of ['cors', 'same-origin', 'navigate']) {
      const answer = await w.request(`https://app.test/${path}`, { mode });
      assert.equal(answer.intercepted, false, `${mode} ${path}`);
    }
  }
  assert.deepEqual(w.log.fetches, [], 'the worker must not even fetch them on its own');
  assert.deepEqual([...w.caches.stores.keys()], [], 'nothing may be stored');
});

test('framework data requests and unknown same-origin files are never cached', async () => {
  const w = loadWorker();
  const urls = [
    ['https://app.test/?_rsc=abc12', { RSC: '1' }],
    ['https://app.test/login?_rsc=abc12', { RSC: '1', 'Next-Router-Prefetch': '1' }],
    ['https://app.test/_next/data/build42/en/index.json', {}],
    ['https://app.test/_next/image?url=%2Fa.png&w=64&q=75', {}],
    ['https://app.test/some-future-endpoint.json', {}],
  ];
  for (const [url, headers] of urls) assert.equal((await w.request(url, { headers })).intercepted, false, url);
  assert.deepEqual([...w.caches.stores.keys()], []);
});

test('only GET requests are handled', async () => {
  const w = loadWorker();
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    assert.equal((await w.request('https://app.test/assets/a.js', { method })).intercepted, false, method);
});

test('cross-origin requests go straight to the network; only Google Fonts are cached', async () => {
  const w = loadWorker();
  for (const url of [
    'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel',
    'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword',
    'https://api.cloudinary.com/v1_1/demo/image/upload',
    'https://cdn.example/x.js',
    'https://other-origin.test/api/health',
    'https://other-origin.test/assets/a.js',
  ])
    assert.equal((await w.request(url)).intercepted, false, url);

  assert.equal((await w.request('https://fonts.googleapis.com/css2?family=Hind+Siliguri')).intercepted, true);
  assert.equal((await w.request('https://fonts.gstatic.com/s/hind/v1/a.woff2')).intercepted, true);
  assert.deepEqual([...w.caches.stores.keys()], ['em-fonts']);
});

test('hashed build files (Vite /assets/, Next.js /_next/static/) are served cache-first', async () => {
  for (const path of ['assets/index-Ab12.js', '_next/static/chunks/0abc.js', '_next/static/css/app.css']) {
    const w = loadWorker();
    const url = `https://app.test/${path}`;
    const first = await w.request(url);
    assert.equal(first.text, `network:${url}`);
    const second = await w.request(url);
    assert.equal(second.text, `network:${url}`);
    assert.equal(
      w.log.fetches.filter((u) => u === url).length,
      1,
      `${path}: the second request must come from the cache`,
    );
    assert.deepEqual([...w.caches.stores.keys()], ['em-assets']);
  }
});

test('cached files match by URL alone, even when the host sends Vary: Origin', async () => {
  const w = loadWorker();
  await w.request('https://app.test/_next/static/chunks/0abc.js');
  await w.request('https://app.test/icons/icon-192.png');
  await w.request('https://app.test/', { mode: 'navigate' });
  // an update is installed but not active yet: the previous version's shell still has to answer
  await (await w.caches.open('em-shell-previous')).put('https://app.test/other', new Response('x'));
  w.caches.stores.get('em-shell-build42').clear();
  await (
    await w.caches.open('em-shell-previous')
  ).put('https://app.test/', new Response('<html>previous shell</html>'));
  w.net.online = false;
  const offline = await w.request('https://app.test/login', { mode: 'navigate' });
  assert.match(offline.text, /previous shell/);
  assert.ok(w.log.matches.length >= 4, 'asset, icon, own shell cache and the all-caches fallback were all consulted');
  for (const m of w.log.matches)
    assert.equal(m.opts?.ignoreVary, true, `cache.match for ${m.url} must pass ignoreVary`);
});

test('icons, favicon and the manifest are stale-while-revalidate', async () => {
  const w = loadWorker();
  for (const path of ['icons/icon-192.png', 'favicon.svg', 'manifest.webmanifest']) {
    const url = `https://app.test/${path}`;
    assert.equal((await w.request(url)).text, `network:${url}`);
    w.net.respond = () => new Response('newer');
    assert.equal((await w.request(url)).text, `network:${url}`, `${path}: the cached copy is answered immediately`);
    w.net.respond = null;
    assert.equal(w.log.fetches.filter((u) => u === url).length, 2, `${path}: and refreshed in the background`);
  }
});

test('pages are network-first; the root page is kept as the offline shell', async () => {
  const w = loadWorker();
  const online = await w.request('https://app.test/login', { mode: 'navigate' });
  assert.equal(online.text, 'network:https://app.test/login', 'a deep link while online comes from the network');
  assert.deepEqual([...w.caches.stores.keys()], [], 'only the root page is stored as the shell');

  await w.request('https://app.test/', { mode: 'navigate' });
  assert.match(await (await (await w.caches.open('em-shell-build42')).match('https://app.test/')).text(), /shell/);

  w.net.online = false;
  for (const route of ['', 'login', 'app/papers/abc', 'does/not/exist']) {
    const offline = await w.request(`https://app.test/${route}`, { mode: 'navigate' });
    assert.equal(offline.response.status, 200, `/${route}`);
    assert.match(offline.text, /shell/, `/${route} is answered with the cached shell`);
  }
});

test('with nothing cached, an offline navigation gets a small offline page, not a browser error', async () => {
  const w = loadWorker();
  w.net.online = false;
  const answer = await w.request('https://app.test/', { mode: 'navigate' });
  assert.equal(answer.response.status, 503);
  assert.match(answer.text, /You are offline/);
});

test('install keeps the shell and the files it names (Next.js and Vite), never other origins', async () => {
  const w = loadWorker();
  await w.lifecycle('install');
  const assets = [
    ...(await w.caches
      .open('em-assets')
      .then(() => w.caches.stores.get('em-assets'))
      .then((s) => s.keys())),
  ].sort();
  assert.deepEqual(assets, [
    'https://app.test/_next/static/chunks/a.js',
    'https://app.test/_next/static/chunks/b.css',
    'https://app.test/assets/vite.js',
  ]);
  assert.ok(w.caches.stores.get('em-shell-build42').has('https://app.test/'));
  assert.ok(!w.log.fetches.includes('https://cdn.example/x.js'));
});

test('a new worker version drops the old shell caches and keeps the build-file cache', async () => {
  const w = loadWorker({ script: 'https://app.test/sw.js?v=new1' });
  for (const name of ['em-shell-old1', 'em-shell-old2', 'em-assets', 'em-fonts', 'unrelated'])
    await w.caches.open(name);
  await w.lifecycle('activate');
  assert.deepEqual([...w.caches.stores.keys()].sort(), ['em-assets', 'em-fonts', 'unrelated']);
});

test('under a sub-path (GitHub Pages project site) the same rules apply below the scope only', async () => {
  const w = loadWorker({ scope: 'https://user.github.io/EXAM-MASTER/' });
  const base = 'https://user.github.io/EXAM-MASTER/';
  assert.equal((await w.request(`${base}api/me`)).intercepted, false);
  assert.equal((await w.request(`${base}api/me`, { mode: 'navigate' })).intercepted, false);
  assert.equal((await w.request(`${base}assets/a.js`)).intercepted, true);
  assert.equal((await w.request(`${base}_next/static/chunks/a.js`)).intercepted, true);
  assert.equal((await w.request(`${base}login`, { mode: 'navigate' })).intercepted, true);
  // another project of the same GitHub account lives outside the scope
  assert.equal((await w.request('https://user.github.io/other-project/assets/a.js')).intercepted, false);
  assert.equal((await w.request('https://user.github.io/assets/a.js')).intercepted, false);
});
