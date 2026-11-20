// registerServiceWorker() puts the deploy id into the worker URL (see public/sw.js). The settings are read when the module is first
// imported, so this file (which node --test runs in its own process) sets them before importing.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
process.env.NEXT_PUBLIC_BUILD_ID = 'abc123def456';
process.env.NEXT_PUBLIC_BASE_PATH = '/EXAM-MASTER';

const registered = [];
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    serviceWorker: {
      register(url) {
        registered.push(url);
        return Promise.resolve({});
      },
    },
  },
});
Object.defineProperty(globalThis, 'document', { configurable: true, value: { readyState: 'complete' } });

const { registerServiceWorker } = await import('../src/legacy/pwa/register.js');

test('the worker is registered below the base path, versioned by the build id', () => {
  registerServiceWorker();
  assert.deepEqual(registered, ['/EXAM-MASTER/sw.js?v=abc123def456']);
});

test('a failing registration never breaks the app', async () => {
  globalThis.navigator.serviceWorker.register = () => Promise.reject(new Error('blocked'));
  assert.doesNotThrow(() => registerServiceWorker());
  await new Promise((r) => setTimeout(r, 10)); // an unhandled rejection would fail the test run
});
