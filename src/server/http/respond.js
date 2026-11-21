// Response helpers. Every API response is JSON, never cached, and carries the request id so a user report can be matched to a log line.
const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function json(data, { status = 200, headers = {}, requestId, cookies = [] } = {}) {
  const h = new Headers({ ...BASE_HEADERS, ...headers });
  if (requestId) h.set('X-Request-Id', requestId);
  for (const cookie of cookies) h.append('Set-Cookie', cookie);
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function errorResponse(error, requestId, { cookies = [] } = {}) {
  const body = { error: { code: error.code, message: error.message, requestId } };
  if (error.details !== undefined) body.error.details = error.details;
  return json(body, { status: error.status, headers: error.headers, requestId, cookies });
}

/** What the browser needs to know about the signed-in user. Never the raw token, never claims we did not choose. */
export const publicUser = (u) => ({
  uid: u.uid,
  email: u.email ?? null,
  emailVerified: !!u.emailVerified,
  name: u.name ?? null,
  picture: u.picture ?? null,
});
