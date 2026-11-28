// ESLint flat config (ESLint 10). Policy-first: the rules below encode decisions from the master prompt and the architecture
// (docs/phase-1/04-TARGET-ARCHITECTURE.md section 4 "Import rules"), not style preferences. Style is Prettier's job.
//
// Areas
//   src/shared   isomorphic, pure: no node:, no Firebase, no React, no Next
//   src/server   Node only: never React or the browser Firebase SDK
//   src/legacy   the original Vite app (frozen until each screen is ported): browser + React
//   src/app ...  new Next.js code: browser + React (route handlers under src/app/api, and src/proxy.js, are Node)
//   tests/       Node test runner
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

// Firebase Storage is forbidden by the master prompt (section 2). Also enforced by tests/policy.test.mjs.
const STORAGE_BAN = [
  {
    name: 'firebase/storage',
    message: 'Firebase Storage is not allowed. Use the storage provider abstraction (Cloudinary / S3-compatible).',
  },
  { name: 'firebase-admin/storage', message: 'Firebase Storage is not allowed.' },
  {
    name: '@google-cloud/storage',
    message: 'Cloud Storage buckets are not allowed. Use the storage provider abstraction.',
  },
];
const STORAGE_PATTERNS = [
  { group: ['@firebase/storage', '@firebase/storage-*'], message: 'Firebase Storage is not allowed.' },
];

// zod 4 probes `new Function` when it creates its first object schema; our Content-Security-Policy refuses that and the browser reports it
// as a violation. The wrapper sets zod's `jitless` option before any schema exists (docs/phase-2/03-SERVER-FOUNDATION.md section 10).
const BROWSER_ZOD = {
  name: 'zod',
  message:
    "Browser code takes zod from src/legacy/validators/zod.js (import { z } from '.../validators/zod.js'): it switches off zod's eval probe, which the CSP reports.",
};

const SERVER_ONLY_FROM_BROWSER = [
  { group: ['**/server/**'], message: 'Server-only code must never be imported by client code.' },
  { group: ['node:*'], message: 'Node built-ins are not available in the browser.' },
  { group: ['firebase-admin', 'firebase-admin/*'], message: 'The Admin SDK is server-only.' },
];

const BROWSER_FROM_SERVER = [
  { group: ['react', 'react-dom', 'react-dom/*', 'react/*'], message: 'Server modules must not depend on React.' },
  {
    group: ['firebase/app', 'firebase/auth', 'firebase/firestore', 'firebase/functions'],
    message: 'Server modules use the Admin SDK, not the browser SDK.',
  },
  { group: ['**/legacy/**'], message: 'Server modules must not import the legacy browser app.' },
];

const ISOMORPHIC_ONLY = [
  {
    group: ['node:*', 'fs', 'path', 'crypto', 'os', 'child_process'],
    message: 'src/shared must run in the browser and on the server: no Node built-ins.',
  },
  {
    group: ['firebase', 'firebase/*', 'firebase-admin', 'firebase-admin/*', 'react', 'react-dom', 'next', 'next/*'],
    message: 'src/shared must not depend on a platform SDK or framework.',
  },
  { group: ['**/server/**', '**/legacy/**'], message: 'src/shared must not import server or legacy code.' },
];

// What browser code may read from process.env. Everything not named NEXT_PUBLIC_* is a server secret or setting: the bundler would
// leave it undefined here, and the day somebody "fixes" that by renaming it, a secret ships to every visitor.
const PROCESS_ENV = "[object.type='MemberExpression'][object.object.name='process'][object.property.name='env']";
const BROWSER_ENV_RULES = [
  {
    selector: `MemberExpression${PROCESS_ENV}[computed=false][property.name!=/^(NEXT_PUBLIC_[A-Z0-9_]+|NODE_ENV)$/]`,
    message:
      'Browser code may only read process.env.NEXT_PUBLIC_* (and NODE_ENV). Anything else is a server-only setting.',
  },
  {
    selector: `MemberExpression${PROCESS_ENV}[computed=true]`,
    message:
      'Computed process.env[...] cannot be inlined by the bundlers and would be empty in the browser. Write each NEXT_PUBLIC_* name literally.',
  },
  {
    selector: "VariableDeclarator[init.type='MemberExpression'][init.object.name='process'][init.property.name='env']",
    message:
      'Do not destructure or alias process.env in browser code: the bundlers only replace literal process.env.NEXT_PUBLIC_* reads.',
  },
];

const unusedVars = [
  'warn',
  {
    args: 'after-used',
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    caughtErrors: 'none',
    ignoreRestSiblings: true,
  },
];

export default [
  {
    ignores: [
      'node_modules/**',
      '.next/**',
      'dist/**',
      'out/**',
      'coverage/**',
      'playwright-report/**',
      'test-results/**',
      'functions/node_modules/**',
      'backups/**',
    ],
  },

  js.configs.recommended,

  {
    linterOptions: { reportUnusedDisableDirectives: 'warn' },
    rules: {
      'no-unused-vars': unusedVars,
      'no-var': 'error',
      'prefer-const': 'warn',
      // try { x = parse() } catch { x = fallback } after `let x = fallback` is deliberate defensive code in the legacy app.
      'no-useless-assignment': 'warn',
      eqeqeq: ['warn', 'smart'],
      'no-restricted-imports': ['error', { paths: STORAGE_BAN, patterns: STORAGE_PATTERNS }],
      // The legacy code uses empty catch blocks with a comment on purpose (best-effort browser APIs).
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },

  // ---- Browser + React code: legacy app and (soon) the new Next.js client code
  {
    files: ['src/**/*.{js,jsx}'],
    ignores: ['src/server/**', 'src/shared/**', 'src/app/api/**', 'src/proxy.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      // `process` exists in browser code only as a build-time constant: the bundlers replace the literal reads below.
      globals: { ...globals.browser, process: 'readonly' },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'no-restricted-syntax': ['error', ...BROWSER_ENV_RULES],
      'no-restricted-imports': [
        'error',
        { paths: [...STORAGE_BAN, BROWSER_ZOD], patterns: [...STORAGE_PATTERNS, ...SERVER_ONLY_FROM_BROWSER] },
      ],
    },
  },

  // ---- The one browser module that may import zod itself: it switches off the eval probe before any schema exists
  {
    files: ['src/legacy/validators/zod.js'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: STORAGE_BAN, patterns: [...STORAGE_PATTERNS, ...SERVER_ONLY_FROM_BROWSER] },
      ],
    },
  },

  // ---- Server code (Node)
  {
    files: ['src/server/**/*.js', 'src/app/api/**/*.js', 'src/proxy.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: STORAGE_BAN, patterns: [...STORAGE_PATTERNS, ...BROWSER_FROM_SERVER] },
      ],
    },
  },

  // ---- Isomorphic shared code (browser and Node): only standard globals that exist in both
  {
    files: ['src/shared/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        console: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        structuredClone: 'readonly',
      },
    },
    rules: {
      'no-restricted-imports': ['error', { paths: STORAGE_BAN, patterns: [...STORAGE_PATTERNS, ...ISOMORPHIC_ONLY] }],
    },
  },

  // ---- Service worker
  {
    files: ['public/sw.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: { ...globals.serviceworker } },
  },

  // ---- Node tooling, tests, scripts, configs
  {
    files: [
      'tests/**/*.mjs',
      'config/**/*.mjs',
      'scripts/**/*.{js,mjs}',
      '*.config.{js,mjs}',
      'next.config.mjs',
      'functions/scripts/**/*.js',
    ],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
  },

  // ---- End-to-end tests: the callbacks passed to page.evaluate() run inside the browser page
  {
    files: ['tests/e2e/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },

  // ---- Cloud Functions (kept as reference; CommonJS or ESM depending on the file)
  {
    files: ['functions/src/**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
  },
];
