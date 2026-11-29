// Server-only configuration, read from process.env by ONE function so it can be tested with a plain object.
//
// Rules this file enforces (docs/phase-2/03-SERVER-FOUNDATION.md):
//   * secrets are wrapped in `Secret`, which prints as "[secret]" in logs, JSON and util.inspect;
//   * nothing here is ever sent to the browser (src/server must not be imported by client code; ESLint enforces it);
//   * a mis-set variable fails CLOSED with a message that names the variable but never prints its value;
//   * the Firebase Auth emulator accepts UNSIGNED tokens, so emulator settings are refused in production.
import { isIP } from 'node:net';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export class ServerConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ServerConfigError';
    this.code = code;
  }
}

export class Secret {
  #value;
  constructor(value) {
    this.#value = value;
  }
  reveal() {
    return this.#value;
  }
  toString() {
    return '[secret]';
  }
  toJSON() {
    return '[secret]';
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return '[secret]';
  }
}

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

/** "https://Exam.Example.com/path" -> "https://exam.example.com"; anything that is not http(s) -> ''. */
export function normalizeOrigin(value) {
  const v = clean(value);
  if (!v) return '';
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

/** Environment variables often hold the PEM with literal "\n" sequences and surrounding quotes. */
export function normalizePrivateKey(value) {
  let v = clean(value);
  if (!v) return '';
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v.replace(/\\n/g, '\n').trim();
}

const looksLikePem = (k) => /^-----BEGIN (RSA )?PRIVATE KEY-----[\s\S]+-----END (RSA )?PRIVATE KEY-----$/.test(k);

const number = (v, fallback) => {
  const n = Number(clean(v));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

const EMULATOR_VARS = ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_EMULATOR_HUB'];

// File uploads (src/server/storage). Cloudinary is the only provider so far (decision D7 is open). The three variables are all needed;
// when any is set but not valid, uploads turn OFF with a message that names the variable and never prints its value. A bad storage
// setting never stops the rest of the server, so it is NOT one of the global `problems` that every route refuses on.
const CLOUD_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const API_KEY_RE = /^[A-Za-z0-9_-]{4,64}$/;
const FOLDER_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function readStorage(source) {
  const cloudName = clean(source.CLOUDINARY_CLOUD_NAME);
  const apiKey = clean(source.CLOUDINARY_API_KEY);
  const apiSecret = clean(source.CLOUDINARY_API_SECRET);
  const folder = clean(source.CLOUDINARY_FOLDER) || 'exam-master';
  const wrong = [];
  if (cloudName || apiKey || apiSecret) {
    if (!CLOUD_NAME_RE.test(cloudName)) wrong.push('CLOUDINARY_CLOUD_NAME');
    if (!API_KEY_RE.test(apiKey)) wrong.push('CLOUDINARY_API_KEY');
    if (apiSecret.length < 8 || /\s/.test(apiSecret)) wrong.push('CLOUDINARY_API_SECRET');
    if (!FOLDER_RE.test(folder)) wrong.push('CLOUDINARY_FOLDER');
  }
  const configured = Boolean(cloudName || apiKey || apiSecret) && wrong.length === 0;
  return {
    cloudinary: { configured, cloudName, apiKey, apiSecret: configured ? new Secret(apiSecret) : null, folder },
    problem: wrong.length
      ? {
          code: 'invalid_storage_settings',
          message: `File uploads are off: ${wrong.join(', ')} ${wrong.length > 1 ? 'are' : 'is'} missing or not valid.`,
        }
      : null,
  };
}

/**
 * @param {Record<string, string | undefined>} [source] process.env or a test object
 */
export function readServerEnv(source = process.env) {
  const nodeEnv = ['production', 'development', 'test'].includes(source.NODE_ENV) ? source.NODE_ENV : 'development';
  const production = nodeEnv === 'production';

  const appOrigin = normalizeOrigin(source.APP_ORIGIN);
  const allowedOrigins = appOrigin
    ? [appOrigin]
    : production
      ? [] // fail closed: every cookie-authenticated write is refused until APP_ORIGIN is set
      : ['http://localhost:3000', 'http://127.0.0.1:3000'];
  const secure = production || appOrigin.startsWith('https:');

  const emulator = {
    auth: clean(source.FIREBASE_AUTH_EMULATOR_HOST),
    firestore: clean(source.FIRESTORE_EMULATOR_HOST),
  };
  const emulatorMode = Boolean(emulator.auth || emulator.firestore);
  const emulatorVarsSet = EMULATOR_VARS.filter((name) => clean(source[name]));

  const projectId =
    clean(source.FIREBASE_ADMIN_PROJECT_ID) ||
    clean(source.NEXT_PUBLIC_FIREBASE_PROJECT_ID) ||
    clean(source.VITE_FIREBASE_PROJECT_ID) ||
    clean(source.GCLOUD_PROJECT);
  const clientEmail = clean(source.FIREBASE_ADMIN_CLIENT_EMAIL);
  const privateKey = normalizePrivateKey(source.FIREBASE_ADMIN_PRIVATE_KEY);

  const problems = [];
  if (production && emulatorVarsSet.length)
    problems.push({
      code: 'emulator_in_production',
      message: `${emulatorVarsSet.join(', ')} must not be set in production: the Auth emulator accepts unsigned tokens.`,
    });
  if (privateKey && !looksLikePem(privateKey))
    problems.push({
      code: 'invalid_private_key',
      message: 'FIREBASE_ADMIN_PRIVATE_KEY is not a PEM private key (paste it with its \\n line breaks).',
    });

  const pepper = clean(source.AUDIT_IP_PEPPER);
  const hops = Math.round(clamp(number(source.TRUSTED_PROXY_HOPS, 1), 0, 5));

  return {
    nodeEnv,
    production,
    appOrigin,
    allowedOrigins,
    buildId: clean(source.NEXT_PUBLIC_BUILD_ID) || 'dev',
    firebase: {
      projectId,
      clientEmail,
      privateKey: privateKey ? new Secret(privateKey) : null,
      emulator,
      emulatorMode,
      // credentials (or an emulator) are present: the Admin SDK can start
      configured: Boolean(projectId && (emulatorMode || (clientEmail && privateKey && looksLikePem(privateKey)))),
    },
    sessions: {
      enabled: clean(source.SERVER_SESSIONS).toLowerCase() !== 'off',
      // Firebase allows 5 minutes to 14 days. Default 5 days.
      maxAgeMs: clamp(number(source.SESSION_MAX_AGE_HOURS, 120) * HOUR, 5 * 60_000, 14 * DAY),
      recentLoginSec: 5 * 60,
    },
    cookie: {
      name: secure ? '__Host-em_session' : 'em_session', // __Host- needs Secure + Path=/ + no Domain
      secure,
      sameSite: 'lax',
      path: '/',
    },
    // Where the real client address comes from. With "x-forwarded-for" the entry `hops` places from the RIGHT is used,
    // because the left-most entries are written by the client and can be forged.
    proxy: { ipHeader: clean(source.CLIENT_IP_HEADER).toLowerCase() || 'x-forwarded-for', hops },
    audit: { ipPepper: pepper.length >= 16 ? new Secret(pepper) : null },
    limits: {
      // Finding S-03: every new institution starts on its own free plan, so an account that may create any number of them has unlimited
      // free capacity. Existing institutions are never touched; the cap only refuses NEW ones. Platform staff will be exempt (Phase 3).
      maxInstitutionsPerUser: Math.round(clamp(number(source.MAX_INSTITUTIONS_PER_USER, 3), 1, 100)),
    },
    storage: readStorage(source),
    // Content-Security-Policy. Starts in report-only mode: violations are reported to /api/csp-report and logged, nothing is blocked.
    // allowBrowserAi stays true while the legacy browser-side Gemini calls exist (open decision D5); then it is switched off.
    csp: {
      mode: ['report-only', 'enforce', 'off'].includes(clean(source.CSP_MODE).toLowerCase())
        ? clean(source.CSP_MODE).toLowerCase()
        : 'report-only',
      allowBrowserAi: clean(source.CSP_ALLOW_BROWSER_AI).toLowerCase() !== 'false',
    },
    problems,
  };
}

/** Throws when the settings cannot be used safely. Call it at the top of anything that needs the Admin SDK. */
export function assertServerEnv(env, { need = 'firebase' } = {}) {
  if (env.problems.length) throw new ServerConfigError(env.problems[0].code, env.problems[0].message);
  if (need === 'firebase' && !env.firebase.configured)
    throw new ServerConfigError(
      'server_not_configured',
      'Firebase Admin credentials are not configured (FIREBASE_ADMIN_PROJECT_ID, FIREBASE_ADMIN_CLIENT_EMAIL, FIREBASE_ADMIN_PRIVATE_KEY).',
    );
  return env;
}

/** The address used for rate limiting and for the hashed address in audit entries. Never trusts a header it was not told to. */
export function clientIpFrom(headers, proxy) {
  const read = (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name]) || '';
  const raw = read(proxy.ipHeader);
  if (!raw) return 'unknown';
  let candidate = raw;
  if (proxy.ipHeader === 'x-forwarded-for') {
    // TRUSTED_PROXY_HOPS=0 means "no proxy in front of us": the header is then entirely client-controlled, so it is ignored.
    if (!(proxy.hops >= 1)) return 'unknown';
    const chain = String(raw)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const index = chain.length - proxy.hops;
    if (index < 0) return 'unknown'; // shorter than the trusted chain: the request did not come through our proxy
    candidate = chain[index];
  }
  candidate = String(candidate).trim();
  return isIP(candidate) ? candidate : 'unknown';
}
