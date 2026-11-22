// Security headers + Content-Security-Policy builder (finding S-13). Pure functions so they are unit-tested; the Next.js
// middleware/proxy simply calls securityHeaders({ nonce }). Start with reportOnly:true, read the reports, then enforce.
import { randomBytes } from 'node:crypto';

export const generateNonce = () => randomBytes(16).toString('base64');

const FIREBASE_CONNECT = [
  'https://firestore.googleapis.com',
  'https://identitytoolkit.googleapis.com',
  'https://securetoken.googleapis.com',
  'https://www.googleapis.com',
  'https://firebaseinstallations.googleapis.com',
];

export function buildCsp({
  nonce,
  isDev = false,
  connectSrc = [],
  imgHosts = ['https:'],
  frameSrc = [],
  reportUri = null,
  reportOnly = false,
  legacyDirectAi = false,
  cloudinary = true,
} = {}) {
  if (!nonce || !/^[A-Za-z0-9+/=_-]{16,}$/.test(nonce))
    throw new Error('A random nonce of at least 16 base64 characters is required');
  const connect = [
    "'self'",
    ...FIREBASE_CONNECT,
    ...(cloudinary ? ['https://api.cloudinary.com'] : []),
    ...(legacyDirectAi ? ['https://generativelanguage.googleapis.com'] : []),
    ...(isDev ? ['ws:', 'wss:'] : []), // hot reload
    ...connectSrc,
  ];
  const script = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    'https://apis.google.com',
    'https://cdnjs.cloudflare.com', // pdf.js, loaded on demand by the PDF import (src/legacy/import/parsers.js)
    ...(isDev ? ["'unsafe-eval'"] : []),
  ]; // host list is only a fallback for browsers without strict-dynamic
  const d = {
    'default-src': ["'self'"],
    'script-src': script,
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], // React inline style attributes; scripts stay strict
    'img-src': ["'self'", 'data:', 'blob:', ...imgHosts],
    'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
    'connect-src': connect,
    'frame-src': ['https://*.firebaseapp.com', 'https://accounts.google.com', ...frameSrc],
    'worker-src': ["'self'", 'blob:', 'https://cdnjs.cloudflare.com'],
    'manifest-src': ["'self'"],
    'media-src': ["'self'", 'blob:', 'https:'],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  const parts = Object.entries(d).map(([k, v]) => `${k} ${v.join(' ')}`);
  // Browsers ignore this directive in a report-only policy and log a console error about it, so it is only sent when enforcing.
  if (!isDev && !reportOnly) parts.push('upgrade-insecure-requests');
  if (reportUri) parts.push(`report-uri ${reportUri}`);
  return parts.join('; ');
}

/** Everything except the CSP: the same on every response, so it can be configured statically (next.config.mjs headers()). */
export function staticSecurityHeaders({ isDev = false } = {}) {
  const h = [
    ['X-Content-Type-Options', 'nosniff'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=(), usb=(), interest-cohort=()'],
    ['Cross-Origin-Opener-Policy', 'same-origin-allow-popups'], // Google sign-in popup needs this exact value
    ['X-Frame-Options', 'DENY'],
  ];
  // One year, subdomains included. No "preload": that is a separate, hard-to-undo opt-in (hstspreload.org) the site owner should make deliberately.
  if (!isDev) h.push(['Strict-Transport-Security', 'max-age=31536000; includeSubDomains']);
  return h;
}

export const cspHeaderName = (reportOnly) =>
  reportOnly ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';

export function securityHeaders({ nonce, isDev = false, reportOnly = false, ...cspOptions } = {}) {
  const csp = buildCsp({ nonce, isDev, reportOnly, ...cspOptions });
  return [[cspHeaderName(reportOnly), csp], ...staticSecurityHeaders({ isDev })];
}
