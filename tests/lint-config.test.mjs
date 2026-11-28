// Proves the ESLint policy rules actually fire (a rule that never triggers is worse than no rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';

const eslint = new ESLint({ cwd: new URL('..', import.meta.url).pathname });
const lint = async (filePath, code) => {
  const [res] = await eslint.lintText(code, { filePath });
  return res.messages.filter((m) => m.ruleId === 'no-restricted-imports' || m.fatal);
};

const STORAGE = [
  "import { getStorage } from 'firebase/storage';",
  "import { getStorage } from 'firebase-admin/storage';",
  "import { Storage } from '@google-cloud/storage';",
  "import x from '@firebase/storage';",
];
const AREAS = [
  'src/legacy/pages/X.jsx',
  'src/app/page.js',
  'src/server/x.js',
  'src/shared/x.js',
  'src/app/api/x/route.js',
  'src/proxy.js',
  'tests/x.test.mjs',
];

test('firebase/storage and every other storage SDK is banned in every code area', async () => {
  for (const area of AREAS) {
    for (const code of STORAGE) {
      const msgs = await lint(area, code);
      assert.equal(msgs.length >= 1, true, `${area} accepted: ${code}`);
    }
  }
});

test('browser code cannot import server code, node: built-ins or the Admin SDK', async () => {
  for (const code of [
    "import a from '../../server/audit/entry.js';",
    "import fs from 'node:fs';",
    "import admin from 'firebase-admin';",
    "import { getFirestore } from 'firebase-admin/firestore';",
  ]) {
    assert.ok((await lint('src/legacy/pages/X.jsx', code)).length >= 1, `browser code accepted: ${code}`);
  }
});

test('server code cannot import React, the browser Firebase SDK or the legacy app', async () => {
  for (const code of [
    "import React from 'react';",
    "import { getAuth } from 'firebase/auth';",
    "import { getFirestore } from 'firebase/firestore';",
    "import a from '../legacy/utils/x.js';",
  ]) {
    assert.ok((await lint('src/server/x.js', code)).length >= 1, `server code accepted: ${code}`);
  }
});

test('shared code stays isomorphic: no node:, Firebase, React, Next, server or legacy imports', async () => {
  for (const code of [
    "import { randomBytes } from 'node:crypto';",
    "import { getAuth } from 'firebase/auth';",
    "import React from 'react';",
    "import n from 'next/server';",
    "import s from '../server/audit/entry.js';",
  ]) {
    assert.ok((await lint('src/shared/x.js', code)).length >= 1, `shared code accepted: ${code}`);
  }
});

test('allowed imports are not flagged (the rules are not over-broad)', async () => {
  assert.deepEqual(await lint('src/shared/x.js', "import { z } from 'zod'; import a from './b.js';"), []);
  assert.deepEqual(
    await lint(
      'src/server/x.js',
      "import { randomBytes } from 'node:crypto'; import a from '../shared/plans/index.js';",
    ),
    [],
  );
  assert.deepEqual(
    await lint('src/legacy/pages/X.jsx', "import { useState } from 'react'; import { getAuth } from 'firebase/auth';"),
    [],
  );
});

test('browser code takes zod only from the jitless wrapper (the CSP forbids the eval probe zod 4 makes)', async () => {
  for (const area of ['src/legacy/pages/X.jsx', 'src/legacy/validators/other.js', 'src/app/LegacyHost.jsx']) {
    const msgs = await lint(area, "import { z } from 'zod';");
    assert.equal(msgs.length, 1, `${area} imported zod directly`);
    assert.match(msgs[0].message, /validators\/zod\.js/);
  }
  // the wrapper itself is the one place that may, and importing the wrapper is how everything else gets zod
  assert.deepEqual(await lint('src/legacy/validators/zod.js', "import { z } from 'zod';"), []);
  assert.deepEqual(await lint('src/legacy/validators/auth.js', "import { z } from './zod.js';"), []);
  // server and shared code keep zod's fast path
  assert.deepEqual(await lint('src/server/x.js', "import { z } from 'zod';"), []);
  assert.deepEqual(await lint('src/shared/x.js', "import { z } from 'zod';"), []);
  // and the wrapper does not open the door to the storage ban
  assert.equal(
    (await lint('src/legacy/validators/zod.js', "import { getStorage } from 'firebase/storage';")).length,
    1,
  );
});

const lintSyntax = async (filePath, code) => {
  const [res] = await eslint.lintText(code, { filePath });
  return res.messages.filter((m) => m.ruleId === 'no-restricted-syntax' || m.fatal);
};

test('browser code may read only NEXT_PUBLIC_* and NODE_ENV from process.env', async () => {
  for (const code of [
    'export const a = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "";',
    'export const b = process.env.NODE_ENV === "production";',
  ])
    assert.deepEqual(await lintSyntax('src/legacy/env.js', code), [], code);

  for (const code of [
    'export const a = process.env.FIREBASE_ADMIN_PRIVATE_KEY;',
    'export const b = process.env.GEMINI_API_KEY;',
    'export const c = process.env.PUBLIC_NOT_QUITE;',
    'const key = "NEXT_PUBLIC_X"; export const d = process.env[key];',
    'export const { FIREBASE_ADMIN_PRIVATE_KEY } = process.env;',
    'const e = process.env; export default e;',
  ])
    assert.ok((await lintSyntax('src/legacy/pages/X.jsx', code)).length >= 1, `browser code accepted: ${code}`);
  assert.ok((await lintSyntax('src/app/layout.js', 'export const x = process.env.APP_ORIGIN;')).length >= 1);
});

test('server code is free to read process.env', async () => {
  assert.deepEqual(await lintSyntax('src/server/x.js', 'export const x = process.env.APP_ORIGIN;'), []);
  assert.deepEqual(await lintSyntax('src/proxy.js', 'export const x = process.env.APP_ORIGIN;'), []);
  assert.deepEqual(await lintSyntax('src/app/api/x/route.js', 'export const x = process.env.APP_ORIGIN;'), []);
});

test('the request proxy and the API route files are server code: they may import src/server, the layout may not', async () => {
  const code = "import { readServerEnv } from './server/env.js'; export const e = readServerEnv;";
  assert.deepEqual(await lint('src/proxy.js', code), []);
  assert.deepEqual(
    await lint('src/app/api/x/route.js', "import a from '../../../server/env.js'; export default a;"),
    [],
  );
  assert.ok((await lint('src/app/layout.js', "import a from '../server/env.js'; export default a;")).length >= 1);
  assert.ok(
    (await lint('src/proxy.js', "import React from 'react'; export default React;")).length >= 1,
    'no React in the proxy',
  );
});
