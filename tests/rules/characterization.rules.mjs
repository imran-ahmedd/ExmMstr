// Characterization of the CURRENT firestore.rules against the Firestore EMULATOR.
//
//   npm run test:rules:emulator     (starts the emulator, runs this file, stops it)
//
// What it is, how to read a failure and what the known weaknesses are: docs/phase-2/02-RULES-CHARACTERIZATION.md.
// The cases come from tests/rules/lib/cases.mjs; the offline checks of that generator are in tests/rules-harness.test.mjs.
//
// STATUS: written without access to the emulator (its download host was blocked in the sandbox where this was authored), so this file
// has not been executed yet. The first run in CI may expose a mistake in an expectation or a fixture; judge every failing case
// against firestore.rules before changing either side.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { buildCases } from './lib/cases.mjs';
import { ACTORS, PROJECT_ID, SEED, tokenFor } from './lib/fixtures.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const skipReason = emulator
  ? false
  : 'FIRESTORE_EMULATOR_HOST is not set: run `npm run test:rules:emulator` (it starts the emulator for you)';
if (!emulator && process.env.CI) throw new Error(skipReason); // in CI a missing emulator must fail, never skip silently

let env;

before(async () => {
  if (skipReason) return;
  const [host, port] = emulator.split(':');
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8'), host, port: Number(port) },
  });
});

after(async () => {
  await env?.cleanup();
});

/** Writes with the rules switched off: used only to prepare and restore fixtures. */
async function adminWrite(fn) {
  await env.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));
}

async function seedAll() {
  await env.clearFirestore();
  await adminWrite(async (db) => {
    for (const [p, data] of Object.entries(SEED)) await db.doc(p).set(data);
  });
}

/** Puts every touched document back to its seed state (or removes it if the seed does not have it). */
async function restore(paths) {
  if (!paths.length) return;
  await adminWrite(async (db) => {
    for (const p of paths) {
      if (SEED[p]) await db.doc(p).set(SEED[p]);
      else await db.doc(p).delete();
    }
  });
}

function perform(db, c) {
  switch (c.op) {
    case 'get':
      return db.doc(c.path).get();
    case 'list':
      return db.collection(c.collection).where(c.query.field, '==', c.query.value).get();
    case 'create': // the document is not in the seed, so set() is evaluated as a create
      return db.doc(c.path).set(c.data);
    case 'update':
      return db.doc(c.path).update(c.data);
    case 'delete':
      return db.doc(c.path).delete();
    case 'batch': {
      const batch = db.batch();
      for (const [p, data] of c.writes) batch.set(db.doc(p), data);
      return batch.commit();
    }
    default:
      throw new Error(`unknown op ${c.op}`);
  }
}

const cases = buildCases();
const groups = [...new Set(cases.map((c) => c.group))];

for (const group of groups) {
  test(`rules: ${group}`, { skip: skipReason }, async () => {
    await seedAll(); // a clean start for the group; each case restores what it touched
    const failures = [];
    for (const c of cases.filter((x) => x.group === group)) {
      const actor = ACTORS[c.actor];
      const ctx = actor.uid ? env.authenticatedContext(actor.uid, tokenFor(actor)) : env.unauthenticatedContext();
      try {
        await (c.expect ? assertSucceeds(perform(ctx.firestore(), c)) : assertFails(perform(ctx.firestore(), c)));
      } catch (error) {
        failures.push(
          `${c.id}\n    expected ${c.expect ? 'ALLOW' : 'DENY'} for ${c.op} ${c.path ?? c.collection}` +
            `${c.note ? `  [${c.note}]` : ''}\n    ${String(error?.message ?? error).split('\n')[0]}`,
        );
      } finally {
        await restore(c.touched);
      }
    }
    assert.equal(
      failures.length,
      0,
      `${failures.length} case(s) differ from the characterised behaviour:\n  ${failures.join('\n  ')}`,
    );
  });
}
