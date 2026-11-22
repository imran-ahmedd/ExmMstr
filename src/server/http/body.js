// Reads a JSON request body with a hard size cap. The cap is enforced while streaming, so a client that lies about (or omits)
// Content-Length cannot make the server buffer more than `maxBytes`.
import { httpError } from './errors.js';

export async function readJsonBody(request, { maxBytes, types = ['application/json'] }) {
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!types.includes(type)) throw httpError.unsupportedMediaType();

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw httpError.payloadTooLarge(maxBytes);

  if (!request.body) throw httpError.badRequest('invalid_json', 'The request body is empty.');
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw httpError.payloadTooLarge(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const text = new TextDecoder('utf-8', { fatal: true });
  let raw;
  try {
    raw = text.decode(Buffer.concat(chunks));
  } catch {
    throw httpError.badRequest('invalid_json', 'The request body is not valid UTF-8.');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError.badRequest('invalid_json', 'The request body is not valid JSON.');
  }
}
