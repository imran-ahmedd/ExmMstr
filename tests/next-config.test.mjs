// next.config.mjs feeds the browser from the same adapter as the Vite build (config/public-env.mjs) and gives Next the deploy's id.
// It reads process.env when it is imported, so the settings are prepared first (node --test runs each file in its own process).
import test from 'node:test';
import assert from 'node:assert/strict';

const SHA = '0123456789abcdef0123456789abcdef01234567';
process.env.GITHUB_SHA = SHA;
process.env.BASE_PATH = '/EXAM-MASTER/';
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'demo-project';
process.env.VITE_FIREBASE_APP_ID = 'legacy-name-still-works';
process.env.FIREBASE_ADMIN_PRIVATE_KEY = 'must-never-reach-the-browser';

const { default: config } = await import('../next.config.mjs');

test('only NEXT_PUBLIC_* settings reach the browser; the old VITE_* names and the base path are honoured', () => {
  assert.ok(Object.keys(config.env).length >= 10);
  for (const key of Object.keys(config.env)) assert.match(key, /^NEXT_PUBLIC_[A-Z0-9_]+$/, key);
  assert.equal(config.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID, 'demo-project');
  assert.equal(config.env.NEXT_PUBLIC_FIREBASE_APP_ID, 'legacy-name-still-works');
  assert.equal(config.basePath, '/EXAM-MASTER');
  assert.equal(config.env.NEXT_PUBLIC_BASE_PATH, '/EXAM-MASTER');
  assert.ok(!JSON.stringify(config.env).includes('must-never-reach-the-browser'));
});

test("Next is given the deploy's id (the same one the service worker is versioned with)", async () => {
  assert.equal(config.env.NEXT_PUBLIC_BUILD_ID, '0123456789ab');
  assert.equal(await config.generateBuildId(), '0123456789ab');
});

test('hardening defaults: no X-Powered-By header, strict mode on', () => {
  assert.equal(config.poweredByHeader, false);
  assert.equal(config.reactStrictMode, true);
});
