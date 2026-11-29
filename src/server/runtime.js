// The runtime is what route handlers receive: environment, the Admin SDK services, the rate limiter, the audit writer, a clock and a
// logger. Everything is created LAZILY on first use, so importing a route module (which `next build` does) needs no credentials and
// has no side effects; and every part can be replaced in tests by passing `overrides`.
import { assertServerEnv, readServerEnv } from './env.js';
import { LIMIT_PRESETS, MemoryStore, createRateLimiter } from './ratelimit/limiter.js';
import { createAuditWriter } from './audit/writer.js';
import { FieldValue, getAdminAuth, getAdminDb } from './firebase/admin.js';
import { createUploadProvider } from './storage/index.js';

// One JSON object per line: easy to search in any host's log viewer. Secrets and tokens are never passed in.
export function consoleLog(event, fields = {}) {
  const { level = 'info', ...rest } = fields;
  const line = JSON.stringify({ t: new Date().toISOString(), event, ...rest });
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.info)(line);
}

export function createRuntime(overrides = {}) {
  let envCache;
  let uploadProviderCache; // undefined = not built yet; null = no provider is set up
  const store = new MemoryStore();
  const limiters = new Map();
  const memo = (key, make) => overrides[key] ?? make;

  const runtime = {
    env: memo('env', () => (envCache ??= readServerEnv())),
    now: memo('now', () => Date.now()),
    log: memo('log', consoleLog),
    auth: memo('auth', () => getAdminAuth(assertServerEnv(runtime.env()))),
    db: memo('db', () => getAdminDb(assertServerEnv(runtime.env()))),
    serverTimestamp: memo('serverTimestamp', () => FieldValue.serverTimestamp()),
    // The file-storage provider chosen by the settings, or null when none is set up (src/server/storage).
    uploadProvider: memo('uploadProvider', () =>
      uploadProviderCache === undefined
        ? (uploadProviderCache = createUploadProvider(runtime.env()))
        : uploadProviderCache,
    ),
    // preset: a name from LIMIT_PRESETS or { limit, windowMs }. The counters live in this process (see docs: serverless caveat).
    limiter:
      overrides.limiter ??
      ((preset) => {
        const id = typeof preset === 'string' ? preset : `${preset.limit}/${preset.windowMs}`;
        if (!limiters.has(id)) {
          const config = typeof preset === 'string' ? LIMIT_PRESETS[preset] : preset;
          if (!config) throw new Error(`Unknown rate limit preset: ${id}`);
          limiters.set(id, createRateLimiter({ ...config, store, now: () => runtime.now() }));
        }
        return limiters.get(id);
      }),
  };
  runtime.audit =
    overrides.audit ??
    createAuditWriter({
      db: () => runtime.db(),
      serverTimestamp: () => runtime.serverTimestamp(),
      env: () => runtime.env(),
      now: () => runtime.now(),
      log: (...a) => runtime.log(...a),
    });
  return runtime;
}

// The process-wide runtime used by the real route files (src/app/api/**). Built on first request, not at import time.
let shared;
export const getRuntime = () => (shared ??= createRuntime());
