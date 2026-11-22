import { normalizeBasePath, resolvePublicEnv } from './config/public-env.mjs';
import { staticSecurityHeaders } from './src/server/security/headers.js';

// Optional URL prefix (a deployment under https://host/prefix/). Empty at a domain root, which is the normal Next.js hosting case.
const basePath = normalizeBasePath(process.env.BASE_PATH || process.env.NEXT_PUBLIC_BASE_PATH);

// Browser-visible settings. NEXT_PUBLIC_* wins; the old VITE_* names are still accepted (config/public-env.mjs).
const publicEnv = resolvePublicEnv(process.env, basePath);

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  ...(basePath ? { basePath } : {}),
  env: publicEnv,
  // The same id the service worker is versioned with, so several server instances of one commit agree; null = Next's random id.
  generateBuildId: async () => publicEnv.NEXT_PUBLIC_BUILD_ID || null,
  // nosniff, framing, referrer, permissions, COOP and HSTS on EVERY response, static files included. The Content-Security-Policy needs a
  // fresh nonce per request, so it is set in src/proxy.js instead.
  async headers() {
    const isDev = process.env.NODE_ENV !== 'production';
    return [{ source: '/:path*', headers: staticSecurityHeaders({ isDev }).map(([key, value]) => ({ key, value })) }];
  },
};

export default nextConfig;
