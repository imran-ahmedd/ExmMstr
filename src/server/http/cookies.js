// Minimal, strict cookie helpers (no dependency). Values are restricted to the token alphabet, which is what a Firebase session
// cookie (a JWT) uses, so nothing user-controlled can inject attributes into a Set-Cookie header.
const NAME_RE = /^[\w.-]+$/;
const VALUE_RE = /^[\w.~+/=-]*$/;

export function parseCookies(header) {
  const out = Object.create(null); // no prototype: a cookie called "constructor" or "__proto__" is just a name
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (!NAME_RE.test(name) || name in out) continue; // the first occurrence wins, as browsers send the most specific first
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    out[name] = value;
  }
  return out;
}

const SAME_SITE = { lax: 'Lax', strict: 'Strict', none: 'None' };

export function serializeCookie(
  name,
  value,
  { maxAgeSec, secure = true, sameSite = 'lax', path = '/', httpOnly = true } = {},
) {
  if (!NAME_RE.test(name)) throw new Error('Invalid cookie name');
  if (!VALUE_RE.test(value)) throw new Error('Invalid cookie value');
  if (name.startsWith('__Host-') && (!secure || path !== '/'))
    throw new Error('__Host- cookies need Secure and Path=/');
  const parts = [`${name}=${value}`, `Path=${path}`];
  if (maxAgeSec !== undefined) {
    const age = Math.max(0, Math.floor(maxAgeSec));
    parts.push(`Max-Age=${age}`);
    if (age === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  parts.push(`SameSite=${SAME_SITE[sameSite] ?? 'Lax'}`);
  return parts.join('; ');
}

export const clearCookie = (name, opts) => serializeCookie(name, '', { ...opts, maxAgeSec: 0 });
