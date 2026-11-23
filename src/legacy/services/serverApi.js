// The browser's side of the trusted server (Phase 2, migration steps R1/R2).
//
// While USE_SERVER_WRITES is off (the default) nothing in here runs and the app writes to Firestore exactly as before. When it is on,
// the three creates that consume plan quota (institution, question, paper) go to /api/* instead, where the server checks who is asking,
// what their role allows and what their plan has left, and writes the documents itself.
//
// The server knows the caller from an HttpOnly session cookie, never from anything this file sends. The cookie is created from a fresh
// Firebase sign-in (startServerSession) and removed on sign-out (endServerSession).
import { auth } from '../firebase/config.js';
import { env } from '../env.js';

export const serverWritesOn = () => env.USE_SERVER_WRITES === 'true';

export class ServerApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ServerApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const SESSION_ENDED = 'Your secure session has ended. Sign out and sign in again to continue.';
const GENERIC = 'Something went wrong. Try again.';

// What the person sees. Server messages are written to be shown (see src/server/http/errors.js), so they pass through, except where the
// app knows a clearer text: a missing session, a list of invalid fields, a rate limit.
function messageFor(status, error) {
  if (status === 401) return SESSION_ENDED;
  if (status === 429) return 'Too many requests. Try again in a moment.';
  if (status === 422 && Array.isArray(error?.details) && error.details.length) {
    const fields = [...new Set(error.details.map((d) => String(d.path || '').split('.')[0]).filter(Boolean))];
    return fields.length ? `Some fields are not valid: ${fields.join(', ')}.` : 'Some fields are not valid.';
  }
  return typeof error?.message === 'string' && error.message ? error.message : GENERIC;
}

const urlOf = (path) => `${env.BASE_PATH}/api${path}`;

export async function apiRequest(method, path, body) {
  let res;
  try {
    res = await fetch(urlOf(path), {
      method,
      headers: { 'content-type': 'application/json', 'x-em-csrf': '1' }, // the server refuses state changes without the marker
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch (e) {
    throw new ServerApiError(0, 'network', 'Network error. Check your connection.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    /* an error page from a proxy, not our JSON */
  }
  if (res.ok) return data;
  const error = data && data.error;
  throw new ServerApiError(res.status, (error && error.code) || 'error', messageFor(res.status, error), error && error.details);
}

// ---- the session cookie
let pending = null;
let currentUser = () => (auth ? auth.currentUser : null);
export const configureServerApi = (options) => { if (options.currentUser) currentUser = options.currentUser; };

/** Resolves when the session set-up that started at sign-in is over (true: there is a session). */
export const sessionReady = () => pending || Promise.resolve(false);

/**
 * Makes sure the server has a session for this Firebase user. The server only accepts a token from a RECENT sign-in, so this works right
 * after signing in, and when the cookie from an earlier sign-in is still valid. Never throws: a write that needs the session reports it.
 */
export function startServerSession(user, { force = false } = {}) {
  if (!serverWritesOn() || !user) return Promise.resolve(false);
  pending = (async () => {
    try {
      if (!force) {
        const state = await apiRequest('GET', '/session');
        if (state && state.authenticated && state.user && state.user.uid === user.uid) return true;
      }
      await apiRequest('POST', '/session', { idToken: await user.getIdToken(true) });
      return true;
    } catch (e) {
      return false;
    }
  })();
  return pending;
}

export async function endServerSession() {
  if (!serverWritesOn()) return;
  pending = null;
  try {
    await apiRequest('DELETE', '/session');
  } catch (e) {
    /* signing out must never fail because the server could not be reached */
  }
}

/**
 * POSTs one create to the server. If the server says there is no session (the cookie expired, or sign-in set-up had not finished),
 * it tries once to set one up from the signed-in user and repeats the call; otherwise the error is the answer.
 */
export async function serverWrite(path, body) {
  await sessionReady();
  try {
    return await apiRequest('POST', path, body);
  } catch (error) {
    const user = currentUser();
    if (!(error instanceof ServerApiError) || error.status !== 401 || !user) throw error;
    if (!(await startServerSession(user, { force: true }))) throw error;
    return apiRequest('POST', path, body);
  }
}
