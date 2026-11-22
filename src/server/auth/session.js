// Session-cookie logic, shared by /api/session and by every route that needs a signed-in user (auth: 'required').
//
// The browser signs in with the Firebase client SDK and sends the resulting ID token ONCE to POST /api/session. The server verifies it
// (signature, expiry, revocation, disabled account), insists on a RECENT sign-in so a stolen old token cannot start a session,
// checks the e-mail is verified and the account is active, and answers with an HttpOnly cookie. Later requests carry only the cookie.
//
// What happens when an account is suspended: the staff action must set users/{uid}.status AND call revokeRefreshTokens (or disable
// the Auth user). verifySessionCookie(cookie, true) then rejects the cookie on its next use. Status is therefore read once, when a
// session starts, not on every request (a read per request would burn the free Firestore quota).
import { isAccountBlocked } from '../../shared/permissions/account.js';
import { httpError } from '../http/errors.js';
import { clearCookie, parseCookies, serializeCookie } from '../http/cookies.js';

// Errors that mean "this token/cookie is bad" (as opposed to "we could not check it right now").
const BAD_CREDENTIAL_CODES = new Set([
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
  'auth/session-cookie-expired',
  'auth/session-cookie-revoked',
  'auth/invalid-session-cookie',
  'auth/argument-error',
  'auth/user-disabled',
  'auth/user-not-found',
]);

export const isBadCredentialError = (error) => BAD_CREDENTIAL_CODES.has(error?.code);

/**
 * A bad credential becomes a 401; an outage or anything unexpected is NOT reported as "signed out" (it would log everyone out).
 * The Admin SDK reports problems with Firebase itself under two prefixes: `auth/*` (auth/internal-error, auth/insufficient-permission, ...)
 * and `app/*` (app/network-error when Firebase cannot be reached, app/invalid-credential when the service account is wrong). The real
 * SDK was observed throwing app/network-error against an unreachable backend (tests/auth-emulator). Neither is the caller's fault.
 */
function mapAuthError(error) {
  if (isBadCredentialError(error))
    return httpError.unauthenticated('invalid_token', 'Your sign-in is not valid any more. Sign in again.');
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code.startsWith('auth/') || code.startsWith('app/'))
    return httpError.unavailable('auth_unavailable', 'Sign-in is temporarily unavailable. Try again in a moment.');
  return error;
}

/** mapAuthError, and a 503 is logged with the SDK's error CODE (never its message, which can echo input) so the operator can tell why. */
function failAuth(runtime, error) {
  const mapped = mapAuthError(error);
  if (mapped.status === 503)
    runtime.log('auth.sdk_unavailable', { level: 'error', code: String(error?.code ?? 'unknown') });
  return mapped;
}

export function userFromClaims(decoded) {
  return {
    uid: decoded.uid ?? decoded.sub,
    email: decoded.email ?? null,
    emailVerified: decoded.email_verified === true,
    name: decoded.name ?? null,
    picture: decoded.picture ?? null,
    superAdmin: decoded.superAdmin === true,
    platformRole: typeof decoded.platformRole === 'string' ? decoded.platformRole : null,
    authTimeSec: decoded.auth_time ?? null,
    expiresAtMs: decoded.exp ? decoded.exp * 1000 : null,
  };
}

export const sessionCookie = (env, value, maxAgeMs) =>
  serializeCookie(env.cookie.name, value, { ...env.cookie, maxAgeSec: Math.floor(maxAgeMs / 1000), httpOnly: true });
export const expiredSessionCookie = (env) => clearCookie(env.cookie.name, { ...env.cookie, httpOnly: true });

/**
 * Reads and verifies the session cookie of a request.
 * @returns {{ user: object|null, hadCookie: boolean }} user is null when there is no cookie or it is invalid/expired/revoked
 * @throws an HttpError 503 when the check itself could not run
 */
export async function authenticate(request, runtime, { checkRevoked = true } = {}) {
  const env = runtime.env();
  const value = parseCookies(request.headers.get('cookie'))[env.cookie.name];
  if (!value) return { user: null, hadCookie: false };
  try {
    return { user: userFromClaims(await runtime.auth().verifySessionCookie(value, checkRevoked)), hadCookie: true };
  } catch (error) {
    const mapped = failAuth(runtime, error);
    if (mapped.status === 401) return { user: null, hadCookie: true };
    throw mapped;
  }
}

/** Verifies an ID token for session creation. Throws HttpError. */
export async function verifyIdTokenForSession(runtime, idToken) {
  try {
    return await runtime.auth().verifyIdToken(idToken, true);
  } catch (error) {
    throw failAuth(runtime, error);
  }
}

export function assertRecentSignIn(decoded, env, nowMs) {
  const ageSec = nowMs / 1000 - (decoded.auth_time ?? 0);
  if (!(ageSec <= env.sessions.recentLoginSec) || ageSec < -60)
    throw httpError.unauthenticated('recent_login_required', 'Sign in again to continue.');
}

export function assertVerifiedEmail(decoded) {
  if (decoded.email_verified !== true)
    throw httpError.forbidden('email_not_verified', 'Verify your e-mail address to continue.');
}

/** Reads users/{uid} once. A missing document is a first sign-in (the app creates it right after) and is allowed. */
export async function assertAccountActive(runtime, uid) {
  const snap = await runtime.db().collection('users').doc(uid).get();
  const status = snap.exists ? snap.data()?.status : undefined;
  if (isAccountBlocked(status))
    throw httpError.forbidden('account_blocked', 'This account is not active. Contact support.');
}

/** Turns a verified ID token into a session cookie. Returns { cookie, expiresAtMs }. */
export async function mintSession(runtime, idToken) {
  const env = runtime.env();
  try {
    const value = await runtime.auth().createSessionCookie(idToken, { expiresIn: env.sessions.maxAgeMs });
    return {
      cookie: sessionCookie(env, value, env.sessions.maxAgeMs),
      expiresAtMs: runtime.now() + env.sessions.maxAgeMs,
    };
  } catch (error) {
    throw failAuth(runtime, error);
  }
}
