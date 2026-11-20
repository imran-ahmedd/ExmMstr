// The browser-visible settings are resolved in ONE place (config/public-env.mjs) and read in ONE place (src/legacy/env.js), because the
// same source must build under Vite (legacy build) and Next.js. The failure mode of getting this wrong is silent (an empty Firebase
// config in production), so the rules are pinned here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PUBLIC_ENV_KEYS, normalizeBasePath, resolveBuildId, resolvePublicEnv } from '../config/public-env.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

// Documenting the old API in a comment is fine; calling it is not.
const withoutComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test('NEXT_PUBLIC_* wins, the old VITE_* names still work, unset becomes an empty string', () => {
  const out = resolvePublicEnv({
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'new',
    VITE_FIREBASE_PROJECT_ID: 'old',
    VITE_FIREBASE_APP_ID: 'only-old',
    NEXT_PUBLIC_USE_EMULATORS: false, // non-strings are converted
  });
  assert.equal(out.NEXT_PUBLIC_FIREBASE_PROJECT_ID, 'new');
  assert.equal(out.NEXT_PUBLIC_FIREBASE_APP_ID, 'only-old');
  assert.equal(out.NEXT_PUBLIC_USE_EMULATORS, 'false');
  assert.equal(out.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME, '');
  for (const key of PUBLIC_ENV_KEYS) assert.equal(typeof out[`NEXT_PUBLIC_${key}`], 'string', key);
});

test('an explicitly empty NEXT_PUBLIC_ value is honoured (it does not fall back to VITE_)', () => {
  assert.equal(
    resolvePublicEnv({ NEXT_PUBLIC_AI_MODE: '', VITE_AI_MODE: 'functions' }).NEXT_PUBLIC_AI_MODE,
    '',
    '?? only falls back on undefined/null',
  );
});

test('the base path is normalised the way both bundlers and the router need it', () => {
  for (const [input, expected] of [
    ['', ''],
    ['/', ''],
    [undefined, ''],
    [null, ''],
    ['repo', '/repo'],
    ['/repo', '/repo'],
    ['/repo/', '/repo'],
    ['//repo//', '/repo'],
    ['  /EXAM-MASTER/ ', '/EXAM-MASTER'],
    ['/a/b/', '/a/b'],
  ])
    assert.equal(normalizeBasePath(input), expected, JSON.stringify(input));
  assert.equal(resolvePublicEnv({}, '/EXAM-MASTER/').NEXT_PUBLIC_BASE_PATH, '/EXAM-MASTER');
});

test('the build id: explicit value first, then the CI/host commit, URL-safe and short', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(resolveBuildId({}), '');
  assert.equal(resolveBuildId({ GITHUB_SHA: sha }), '0123456789ab');
  assert.equal(resolveBuildId({ VERCEL_GIT_COMMIT_SHA: sha }), '0123456789ab');
  assert.equal(resolveBuildId({ CF_PAGES_COMMIT_SHA: sha }), '0123456789ab');
  assert.equal(resolveBuildId({ NEXT_PUBLIC_BUILD_ID: 'release-7', GITHUB_SHA: sha }), 'release-7');
  assert.equal(resolveBuildId({ GITHUB_SHA: sha, VERCEL_GIT_COMMIT_SHA: 'ffffffffffffffff' }), '0123456789ab');
  // whatever arrives, the result is safe inside a URL query and a cache name
  assert.equal(resolveBuildId({ NEXT_PUBLIC_BUILD_ID: 'a b&c=d/../é?x#y' }), 'abcd..xy');
  assert.equal(resolvePublicEnv({ GITHUB_SHA: sha }).NEXT_PUBLIC_BUILD_ID, '0123456789ab');
});

test('no secret can be added to the public list by accident', () => {
  for (const key of PUBLIC_ENV_KEYS)
    assert.ok(
      !/(SECRET|PRIVATE|PASSWORD|TOKEN|ADMIN|SERVICE_ACCOUNT|CREDENTIAL)/.test(key),
      `${key} would be published to every visitor`,
    );
});

test('src/legacy/env.js reads every public key as a literal process.env.NEXT_PUBLIC_* (the only form a bundler can inline)', () => {
  const source = withoutComments(read('src/legacy/env.js'));
  for (const key of [...PUBLIC_ENV_KEYS, 'BASE_PATH', 'BUILD_ID'])
    assert.ok(source.includes(`process.env.NEXT_PUBLIC_${key}`), `env.js must contain process.env.NEXT_PUBLIC_${key}`);
  assert.ok(
    !/process\.env\[/.test(source),
    'computed process.env[...] access cannot be inlined, so it would be empty in the browser',
  );
  assert.ok(!/import\.meta/.test(source), 'import.meta only exists under Vite');
});

test('no code under src/ uses import.meta.env (it does not exist under Next.js); settings come from src/legacy/env.js', () => {
  const offenders = walk(path.join(ROOT, 'src'))
    .filter((f) => /\.(js|jsx|mjs)$/.test(f))
    .filter((f) => /import\.meta\.env/.test(withoutComments(readFileSync(f, 'utf8'))))
    .map((f) => path.relative(ROOT, f));
  assert.deepEqual(offenders, []);
});

test('.env.example documents exactly the public keys the adapter knows', () => {
  const documented = read('.env.example')
    .split('\n')
    .filter((l) => /^NEXT_PUBLIC_[A-Z0-9_]+=/.test(l))
    .map((l) => l.slice('NEXT_PUBLIC_'.length, l.indexOf('=')))
    .sort();
  assert.deepEqual(documented, [...PUBLIC_ENV_KEYS].sort());
});

test('the Vite build config feeds the browser from the same adapter', () => {
  assert.match(read('vite.config.js'), /resolvePublicEnv/);
  // Vite replaces the literals; they must therefore never be wrapped (e.g. in JSON.stringify of the whole object)
  assert.match(read('vite.config.js'), /\[`process\.env\.\$\{key\}`, JSON\.stringify\(value\)\]/);
});
