// One error type for everything the API refuses on purpose. The route kit turns it into the standard JSON body
// { error: { code, message, requestId, details? } }. Anything that is NOT an HttpError becomes a generic 500: its message is
// logged on the server and never sent to the client.
export class HttpError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code stable machine-readable code (clients branch on this, never on the message)
   * @param {string} message short human-readable text, safe to show to the user
   * @param {{ details?: unknown, headers?: Record<string,string> }} [options]
   */
  constructor(status, code, message, { details, headers } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export const httpError = {
  badRequest: (code = 'bad_request', message = 'The request is not valid.', o) => new HttpError(400, code, message, o),
  unauthenticated: (code = 'unauthenticated', message = 'Sign in to continue.', o) =>
    new HttpError(401, code, message, o),
  forbidden: (code = 'forbidden', message = 'You do not have permission to do this.', o) =>
    new HttpError(403, code, message, o),
  notFound: (code = 'not_found', message = 'Not found.', o) => new HttpError(404, code, message, o),
  conflict: (code = 'conflict', message = 'The request conflicts with the current state.', o) =>
    new HttpError(409, code, message, o),
  payloadTooLarge: (maxBytes) =>
    new HttpError(413, 'payload_too_large', 'The request body is too large.', { details: { maxBytes } }),
  unsupportedMediaType: () =>
    new HttpError(415, 'unsupported_media_type', 'Send the request body as application/json.'),
  unprocessable: (details) => new HttpError(422, 'validation_failed', 'Some fields are not valid.', { details }),
  tooManyRequests: (retryAfterSec) =>
    new HttpError(429, 'rate_limited', 'Too many requests. Try again later.', {
      headers: { 'Retry-After': String(retryAfterSec) },
      details: { retryAfterSec },
    }),
  unavailable: (code = 'unavailable', message = 'The service is not available right now.', o) =>
    new HttpError(503, code, message, o),
};
