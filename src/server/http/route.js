// defineRoute(): the ONE way an API route handler is written. It applies, in this order and for every route:
//
//   request id -> CSRF (unsafe methods) -> rate limit by client address -> authentication -> rate limit by user -> query and JSON body
//   (size cap, content type) -> schema validation (zod, unknown keys rejected) -> handler -> JSON response -> structured log line
//
// A route cannot forget a check because the checks are not in the handler. Anything thrown is mapped to the standard error body:
// an HttpError keeps its status and code; everything else becomes a generic 500 whose cause is logged, never sent to the client.
//
//   export const POST = defineRoute(
//     { name: 'thing.create', limit: 'api', auth: 'required', body: thingSchema, handler: async ({ body, user }) => json({ ok: true }) },
//     runtime,
//   );
//
// `runtime` supplies env/auth/db/limiter/audit/now/log (src/server/runtime.js); tests pass a hand-made one.
import { randomUUID } from 'node:crypto';
import { ServerConfigError, assertServerEnv, clientIpFrom } from '../env.js';
import { checkCsrf, MUTATING_METHODS } from '../security/csrf.js';
import { rateLimitKey } from '../ratelimit/limiter.js';
import { authenticate, expiredSessionCookie } from '../auth/session.js';
import { readJsonBody } from './body.js';
import { HttpError, httpError } from './errors.js';
import { errorResponse, json } from './respond.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
export const requestIdOf = (headers) => {
  const inbound = headers.get('x-request-id');
  return inbound && REQUEST_ID_RE.test(inbound) ? inbound : randomUUID();
};

const DEFAULT_MAX_BODY = 16 * 1024;

/** Turns a zod error into a list the client can show next to fields. It carries paths and codes, never the submitted values. */
export function validationDetails(zodError) {
  return zodError.issues.slice(0, 20).map((issue) => ({
    path: issue.path.join('.'),
    code: issue.code,
    message: String(issue.message).slice(0, 120),
  }));
}

function parseWith(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw httpError.unprocessable(validationDetails(result.error));
  return result.data;
}

function enforceLimit(runtime, preset, route, subject) {
  if (!preset) return;
  const key = rateLimitKey(typeof preset === 'string' ? preset : 'custom', route, subject);
  const verdict = runtime.limiter(preset).check(key);
  if (!verdict.allowed) throw httpError.tooManyRequests(verdict.retryAfterSec);
}

export function defineRoute(config, runtime) {
  const {
    name,
    limit = 'api', // per client address, before authentication
    userLimit = null, // per signed-in user, after authentication (AI, exports, anything that costs money)
    auth = 'none',
    checkRevoked = true,
    csrf = true,
    allowConfigProblems = false, // only for endpoints that must still answer (and say what is wrong) when the settings are broken
    body: bodySchema, // a zod schema, or (env) => zod schema when the shape depends on the server settings
    query: querySchema,
    maxBodyBytes = DEFAULT_MAX_BODY,
    bodyTypes, // content types accepted for the body (default: application/json only)
    handler,
  } = config;
  if (!name || typeof handler !== 'function') throw new Error('defineRoute needs a name and a handler');
  if (!['none', 'optional', 'required'].includes(auth)) throw new Error(`Unknown auth mode: ${auth}`);
  const resolve = () => (typeof runtime === 'function' ? runtime() : runtime);

  return async function route(request, routeContext) {
    const rt = resolve();
    const now = rt.now ? rt.now : () => Date.now();
    const started = now();
    const requestId = requestIdOf(request.headers);
    const ctx = { request, requestId, runtime: rt, route: name, user: null, ip: 'unknown', now };
    let env = null;
    let clearSession = false;
    let response;

    try {
      env = rt.env();
      ctx.env = env;
      ctx.ip = clientIpFrom(request.headers, env.proxy);
      if (env.problems.length && !allowConfigProblems) assertServerEnv(env, { need: 'none' }); // e.g. emulator settings in production

      // 1. CSRF: a write that comes from another site, or without our header, is refused before anything else runs.
      if (csrf && MUTATING_METHODS.has(request.method)) {
        if (!env.allowedOrigins.length)
          throw new ServerConfigError(
            'server_not_configured',
            'APP_ORIGIN is not set, so cross-site checks cannot run.',
          );
        const verdict = checkCsrf({
          method: request.method,
          headers: request.headers,
          allowedOrigins: env.allowedOrigins,
        });
        if (!verdict.ok) {
          rt.log('api.csrf_rejected', { level: 'warn', route: name, reason: verdict.reason, requestId });
          throw httpError.forbidden('csrf_failed', 'The request was rejected because it did not come from this site.');
        }
      }

      // 2. Rate limit by client address (per route, so one busy route cannot starve another).
      enforceLimit(rt, limit, name, ctx.ip);

      // 3. Authentication from the session cookie, then the per-user limit.
      if (auth !== 'none') {
        const { user, hadCookie } = await authenticate(request, rt, { checkRevoked });
        if (!user && hadCookie) clearSession = true; // an invalid cookie is removed so it is not verified again on every request
        if (!user && auth === 'required') throw httpError.unauthenticated();
        ctx.user = user;
        if (user) enforceLimit(rt, userLimit, name, user.uid);
      }

      // 4. Input: query string, then JSON body. Unknown keys are rejected by the schemas (.strict()).
      ctx.query = querySchema ? parseWith(querySchema, Object.fromEntries(new URL(request.url).searchParams)) : {};
      const bodyShape = typeof bodySchema === 'function' ? bodySchema(env) : bodySchema; // a schema, or a function of the settings
      ctx.body = bodyShape
        ? parseWith(bodyShape, await readJsonBody(request, { maxBytes: maxBodyBytes, types: bodyTypes }))
        : undefined;
      ctx.params = routeContext?.params ? await routeContext.params : {};

      // 5. The handler returns a Response, or plain data that is sent as 200 JSON.
      const result = await handler(ctx);
      response = result instanceof Response ? result : json(result ?? { ok: true }, { requestId });
      if (!response.headers.has('x-request-id')) response.headers.set('X-Request-Id', requestId);
      // A stale cookie is removed on success too (e.g. GET /api/session), unless the handler already set that cookie itself.
      if (clearSession && !response.headers.getSetCookie().some((c) => c.startsWith(`${env.cookie.name}=`)))
        response.headers.append('Set-Cookie', expiredSessionCookie(env));
    } catch (error) {
      response = toErrorResponse(error, ctx, clearSession && env ? [expiredSessionCookie(env)] : []);
    }

    rt.log('api.request', {
      level: response.status >= 500 ? 'error' : response.status >= 400 ? 'warn' : 'info',
      route: name,
      method: request.method,
      status: response.status,
      ms: now() - started,
      requestId,
      uid: ctx.user?.uid,
    });
    return response;
  };
}

function toErrorResponse(error, ctx, cookies) {
  const { requestId, runtime, route } = ctx;
  if (error instanceof HttpError) return errorResponse(error, requestId, { cookies });
  if (error instanceof ServerConfigError) {
    runtime.log('api.server_not_configured', {
      level: 'error',
      route,
      code: error.code,
      message: error.message,
      requestId,
    });
    const unavailable = httpError.unavailable(
      'server_not_configured',
      'The server is not configured for this feature yet.',
    );
    return errorResponse(unavailable, requestId, { cookies });
  }
  runtime.log('api.unhandled_error', {
    level: 'error',
    route,
    requestId,
    error: String(error?.message ?? error).slice(0, 500),
    stack: String(error?.stack ?? '')
      .split('\n')
      .slice(0, 6)
      .join('\n'),
  });
  return errorResponse(
    new HttpError(500, 'internal_error', 'Something went wrong on our side. Try again.'),
    requestId,
    { cookies },
  );
}
