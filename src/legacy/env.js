// Build-time settings for the legacy browser app. This module replaces every `import.meta.env` read, which only exists under Vite.
//
// It runs in three places and each resolves the values at build time:
//   - Next.js: the bundler inlines each `process.env.NEXT_PUBLIC_*` literal (next.config.mjs fills them, see config/public-env.mjs)
//   - Vite (legacy build, kept as the rollback target): vite.config.js `define`s the very same literals
//   - Node (unit tests): process.env is the real environment, so a test can set a value before importing this file
//
// Each value must be written as a literal `process.env.NEXT_PUBLIC_NAME`; computed access cannot be inlined by the bundlers.
// Everything here is public (it ships inside the JavaScript). Never put a secret in this file.
export const env = {
  FIREBASE_API_KEY: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || '',
  FIREBASE_AUTH_DOMAIN: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || '',
  FIREBASE_PROJECT_ID: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '',
  FIREBASE_MESSAGING_SENDER_ID: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '',
  FIREBASE_APP_ID: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '',
  FUNCTIONS_REGION: process.env.NEXT_PUBLIC_FUNCTIONS_REGION || '',
  AI_MODE: process.env.NEXT_PUBLIC_AI_MODE || '',
  CLOUDINARY_CLOUD_NAME: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || '',
  CLOUDINARY_UPLOAD_PRESET: process.env.NEXT_PUBLIC_CLOUDINARY_UPLOAD_PRESET || '',
  USE_EMULATORS: process.env.NEXT_PUBLIC_USE_EMULATORS || '',
  // 'true' sends creates (institution, question, paper) to the trusted server instead of writing them straight to Firestore (Phase 2,
  // migration step R1). Off by default. Needs the Next.js server deployed with its Firebase Admin credentials, so it must stay off
  // on GitHub Pages. See docs/phase-2/03-SERVER-FOUNDATION.md.
  USE_SERVER_WRITES: process.env.NEXT_PUBLIC_USE_SERVER_WRITES || '',
  // URL prefix the site is served from: '' at a domain root, '/REPO' on a GitHub Pages project site (never a trailing slash)
  BASE_PATH: process.env.NEXT_PUBLIC_BASE_PATH || '',
  // Identifies this deploy (commit hash); versions the service worker. Empty for local builds.
  BUILD_ID: process.env.NEXT_PUBLIC_BUILD_ID || '',
  // True only in production builds (replaces Vite's import.meta.env.PROD)
  PROD: process.env.NODE_ENV === 'production',
};

// With a trailing slash, for building asset URLs: '/' or '/REPO/' (replaces Vite's import.meta.env.BASE_URL)
export const BASE_URL = `${env.BASE_PATH}/`;
