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
