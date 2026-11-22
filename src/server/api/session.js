// /api/session: the browser trades a fresh Firebase ID token for an HttpOnly session cookie (POST), asks who it is (GET), and signs
// out (DELETE; ?scope=all revokes every session of the user on every device).
//
// Nothing calls these yet: the legacy app still talks to Firebase directly (migration step M3, "invisible to users"). They are
// switched on per environment with SERVER_SESSIONS (default on) and need the Admin credentials in the server environment.
import { z } from 'zod';
import { sessionCreateInputFor } from '../../shared/schemas/server.js';
import { assertServerEnv } from '../env.js';
import { rateLimitKey } from '../ratelimit/limiter.js';
import {
  assertAccountActive,
  assertRecentSignIn,
  assertVerifiedEmail,
  expiredSessionCookie,
  mintSession,
  userFromClaims,
  verifyIdTokenForSession,
} from '../auth/session.js';
import { defineRoute } from '../http/route.js';
import { HttpError, httpError } from '../http/errors.js';
import { json, publicUser } from '../http/respond.js';

const deleteQuery = z.object({ scope: z.enum(['this', 'all']).default('this') }).strict();
const PER_USER_CREATE = { limit: 10, windowMs: 60_000 }; // a signed-in user never needs more than a few sessions a minute

const who = (ctx) => ({ ip: ctx.ip, userAgent: ctx.request.headers.get('user-agent'), requestId: ctx.requestId });
const sessionTarget = (uid) => ({ type: 'session', id: uid });

async function createSession(ctx) {
  const { body, runtime, env, now } = ctx;
  if (!env.sessions.enabled) throw httpError.unavailable('sessions_disabled', 'Server sessions are turned off.');
  assertServerEnv(env); // credentials present? otherwise 503 server_not_configured, before any token is looked at

  const decoded = await verifyIdTokenForSession(runtime, body.idToken);
  const actor = { type: 'user', uid: decoded.uid };
  try {
    assertRecentSignIn(decoded, env, now());
    assertVerifiedEmail(decoded);
    await assertAccountActive(runtime, decoded.uid);
    const verdict = runtime.limiter(PER_USER_CREATE).check(rateLimitKey('session.user', decoded.uid));
    if (!verdict.allowed) throw httpError.tooManyRequests(verdict.retryAfterSec);
  } catch (error) {
    if (error instanceof HttpError && error.status !== 429)
      await runtime.audit.write({
        actor,
        action: 'session.create_denied',
        target: sessionTarget(decoded.uid),
        meta: { reason: error.code },
        ...who(ctx),
      });
    throw error;
  }

  const { cookie, expiresAtMs } = await mintSession(runtime, body.idToken);
  await runtime.audit.write({ actor, action: 'session.create', target: sessionTarget(decoded.uid), ...who(ctx) });
  return json(
    { ok: true, user: publicUser(userFromClaims(decoded)), expiresAt: new Date(expiresAtMs).toISOString() },
    { requestId: ctx.requestId, cookies: [cookie] },
  );
}

function readSession({ user, env, requestId }) {
  if (!user) return json({ authenticated: false, sessionsEnabled: env.sessions.enabled }, { requestId });
  return json(
    {
      authenticated: true,
      user: publicUser(user),
      superAdmin: user.superAdmin,
      expiresAt: user.expiresAtMs ? new Date(user.expiresAtMs).toISOString() : null,
    },
    { requestId },
  );
}

async function deleteSession(ctx) {
  const { user, query, runtime, env, requestId } = ctx;
  const everywhere = Boolean(user) && query.scope === 'all';
  if (everywhere) await runtime.auth().revokeRefreshTokens(user.uid);
  if (user)
    await runtime.audit.write({
      actor: { type: 'user', uid: user.uid },
      action: everywhere ? 'session.revoke_all' : 'session.destroy',
      target: sessionTarget(user.uid),
      ...who(ctx),
    });
  // The cookie is always cleared, even when it was already invalid: signing out must never fail.
  return json({ ok: true, revokedAll: everywhere }, { requestId, cookies: [expiredSessionCookie(env)] });
}

export const sessionRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'session.create',
      limit: 'session',
      auth: 'none',
      // unsigned (emulator) tokens are accepted by the SHAPE check only when an Auth emulator is configured
      body: (env) => sessionCreateInputFor({ emulator: Boolean(env.firebase.emulator.auth) }),
      handler: createSession,
    },
    runtime,
  ),
  GET: defineRoute({ name: 'session.read', limit: 'sessionRead', auth: 'optional', handler: readSession }, runtime),
  DELETE: defineRoute(
    { name: 'session.delete', limit: 'session', auth: 'optional', query: deleteQuery, handler: deleteSession },
    runtime,
  ),
});
