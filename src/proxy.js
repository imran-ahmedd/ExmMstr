// Runs before every page request (Next.js 16 calls this file "proxy"; it used to be "middleware").
// It gives each response a fresh nonce and the Content-Security-Policy, in REPORT-ONLY mode at first (CSP_MODE=report-only):
// the browser reports what the policy would have blocked to /api/csp-report and blocks nothing. CSP_MODE=enforce switches it on
// once the reports are clean; CSP_MODE=off removes it. The nonce is also passed to the page (x-nonce request header) so the inline
// theme script carries it; Next adds it to its own scripts by reading the policy from the request headers.
// The other security headers (nosniff, HSTS, framing, ...) do not depend on the request and are set in next.config.mjs.
import { NextResponse } from 'next/server.js';
import { readServerEnv } from './server/env.js';
import { buildCsp, cspHeaderName, generateNonce } from './server/security/headers.js';

let cached;
const settings = () => (cached ??= readServerEnv());
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

// The logic takes its settings as a parameter so the tests can try every mode. Next calls proxy(request, event): the second argument
// is Next's own event object, so it must never be used as a settings parameter (an earlier version did, and every page answered 500).
export function proxyWith(request, env) {
  const mode = env.csp.mode;
  if (mode === 'off') return NextResponse.next();

  const nonce = generateNonce();
  const header = cspHeaderName(mode === 'report-only');
  const policy = buildCsp({
    nonce,
    isDev: !env.production,
    reportOnly: mode === 'report-only',
    legacyDirectAi: env.csp.allowBrowserAi,
    reportUri: `${basePath}/api/csp-report`,
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set(header, policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(header, policy);
  return response;
}

export const proxy = (request) => proxyWith(request, settings());

export const config = {
  // Pages only: not the API (JSON), not static files, and not prefetches (they are never rendered with a nonce).
  matcher: [
    {
      source: '/((?!api|_next/static|_next/image|favicon.svg|icons|manifest.webmanifest|sw.js).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
