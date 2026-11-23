// The browser-visible build settings of the app, in one place, so Vite (legacy build) and Next.js resolve them identically.
//
// Canonical names are NEXT_PUBLIC_<KEY>. The original names VITE_<KEY> still work, so existing GitHub/Vercel/Netlify
// variables and a copied .env.production keep building without edits. NEXT_PUBLIC_ wins when both are set.
//
// Everything in this list ends up inside the public JavaScript. Never add a secret here (tests/env-adapter.test.mjs enforces it).
export const PUBLIC_ENV_KEYS = [
  'FIREBASE_API_KEY',
  'FIREBASE_AUTH_DOMAIN',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_MESSAGING_SENDER_ID',
  'FIREBASE_APP_ID',
  'FUNCTIONS_REGION',
  'AI_MODE',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_UPLOAD_PRESET',
  'USE_EMULATORS',
  'USE_SERVER_WRITES',
];

/**
 * @param {Record<string, string | undefined>} source  process.env merged with the .env files (Vite: loadEnv(mode, cwd, ''))
 * @param {string} [basePath]                           URL path prefix the site is served from, e.g. '/EXAM-MASTER' ('' for the domain root)
 * @returns {Record<string, string>}                    { NEXT_PUBLIC_<KEY>: value } for every key, '' when unset
 */
export function resolvePublicEnv(source, basePath = '') {
  const out = {};
  for (const key of PUBLIC_ENV_KEYS) {
    const value = source[`NEXT_PUBLIC_${key}`] ?? source[`VITE_${key}`];
    out[`NEXT_PUBLIC_${key}`] = value === undefined || value === null ? '' : String(value);
  }
  out.NEXT_PUBLIC_BASE_PATH = normalizeBasePath(basePath);
  out.NEXT_PUBLIC_BUILD_ID = resolveBuildId(source);
  return out;
}

/**
 * Identifies one deploy; the service worker is versioned with it. Taken from the CI/host's commit variable (GitHub Actions,
 * Vercel, Cloudflare Pages) unless NEXT_PUBLIC_BUILD_ID is set. Empty when unknown (local builds): the worker then uses its
 * stamped placeholder. Only URL- and cache-name-safe characters survive.
 */
export function resolveBuildId(source) {
  const raw =
    source.NEXT_PUBLIC_BUILD_ID ||
    source.GITHUB_SHA ||
    source.VERCEL_GIT_COMMIT_SHA ||
    source.CF_PAGES_COMMIT_SHA ||
    '';
  return String(raw)
    .replace(/[^\w.-]/g, '')
    .slice(0, 12);
}

/** '/', '' and undefined -> ''; 'repo' / '/repo/' -> '/repo'. */
export function normalizeBasePath(input) {
  const trimmed = String(input ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}
