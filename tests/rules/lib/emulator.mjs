// Runs a rules case table against the Firestore EMULATOR. Shared by the two emulator runners:
//   tests/rules/characterization.rules.mjs   today's firestore.rules      (blocking in CI)
//   tests/rules/r3.rules.mjs                 the candidate firestore.rules.r3 (advisory in CI until R3 is deployed)
//
// STATUS: written without access to the emulator (its download host was blocked in the sandbox where this was authored), so it has not
// been executed yet. The offline interpreter (offline.mjs, tests/rules-offline.test.mjs) has decided every case of both tables the same
// way, which is what makes a failing case here worth reading carefully: judge it against the rules file before changing either side.
// The SDK calls below are the ones offline.mjs mirrors (doc.set = create, doc.update = update, batch.set = batch); change them together.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { PROJECT_ID, tokenFor } from './fixtures.mjs';
import { hasSentinel, resolveSentinels } from './sentinels.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');

/**
 * Registers one test per group of the table.
 * @param {{
 *   rulesFile: string, cases: object[], seed: object, actors: object, what: string,
 *   sdk?: { serverTimestamp: () => unknown, timestampFromMillis: (ms: number) => unknown },
 * }} options `sdk` turns the table's sentinels (the server's clock, a Timestamp) into SDK values; required when the table has any
 */
export function registerRulesSuite({ rulesFile, cases, seed, actors, what, sdk }) {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const skipReason = emulator
    ? false
    : 'FIRESTORE_EMULATOR_HOST is not set: run the npm script that starts the emulator for you (test:rules:emulator, test:rules:r3:emulator)';
  if (!emulator && process.env.CI) throw new Error(skipReason); // in CI a missing emulator must fail, never skip silently

  const needsSdk = cases.some((c) => hasSentinel(c.data) || (c.writes ?? []).some(([, d]) => hasSentinel(d)));
  if (needsSdk && !sdk) throw new Error('the table uses server timestamps or Timestamps: pass `sdk`');
  const resolve = (value) => (value === undefined ? value : resolveSentinels(value, sdk));

  let env;

  before(async () => {
    if (skipReason) return;
    const [host, port] = emulator.split(':');
    env = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { rules: readFileSync(path.join(ROOT, rulesFile), 'utf8'), host, port: Number(port) },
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
      for (const [p, data] of Object.entries(seed)) await db.doc(p).set(data);
    });
  }

  /** Puts every touched document back to its seed state (or removes it if the seed does not have it). */
  async function restore(paths) {
    if (!paths.length) return;
    await adminWrite(async (db) => {
      for (const p of paths) {
        if (seed[p]) await db.doc(p).set(seed[p]);
        else await db.doc(p).delete();
      }
    });
  }

  function perform(db, c) {
    switch (c.op) {
      case 'get':
        return db.doc(c.path).get();
      case 'list': // collection.where(field, '==', value) [.where(f, '==', v) for each of `also`]
        return Object.entries(c.query.also ?? {})
          .reduce(
            (q, [field, value]) => q.where(field, '==', value),
            db.collection(c.collection).where(c.query.field, '==', c.query.value),
          )
          .get();
      case 'create': // the document is not in the seed, so set() is evaluated as a create
        return db.doc(c.path).set(resolve(c.data));
      case 'update':
        return db.doc(c.path).update(resolve(c.data));
      case 'delete':
        return db.doc(c.path).delete();
      case 'batch': {
        const batch = db.batch();
        for (const [p, data] of c.writes) batch.set(db.doc(p), resolve(data));
        return batch.commit();
      }
      default:
        throw new Error(`unknown op ${c.op}`);
    }
  }

  for (const group of [...new Set(cases.map((c) => c.group))]) {
    test(`${what}: ${group}`, { skip: skipReason }, async () => {
      await seedAll(); // a clean start for the group; each case restores what it touched
      const failures = [];
      for (const c of cases.filter((x) => x.group === group)) {
        const actor = actors[c.actor];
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
        `${failures.length} case(s) differ from the expected behaviour:\n  ${failures.join('\n  ')}`,
      );
    });
  }
}
