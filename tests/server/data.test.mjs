// The tenant-access loader and the usage counters, on the in-memory Firestore. These two modules are what every quota-consuming
// endpoint is built from, so the rules of the previous page (who may do what, when is something refused) are pinned here once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { FakeFirestore } from './helpers/firestore.mjs';
import { HttpError } from '../../src/server/http/errors.js';
import { entitlementsOf, loadAccess, membershipId } from '../../src/server/data/tenant.js';
import { checkAndCount, limitError, readUsage, stageUsage, usageRef } from '../../src/server/data/usage.js';
import { MAX_ATTEMPTS, runTransaction } from '../../src/server/data/transaction.js';
import { checkLimit, monthBounds } from '../../src/shared/plans/index.js';

const NOW = Date.UTC(2026, 10, 22, 6, 0, 0); // 12:00 in Dhaka, 22 November 2026
const serverTimestamp = () => FieldValue.serverTimestamp();

async function seed(
  db,
  { id = 'inst1', plan, members = [['u_admin', 'institution_admin']], questions = 0, papers = 0, exportsAt = [] } = {},
) {
  await db.doc(`institutions/${id}`).set({ name: 'Test School', plan, createdBy: members[0]?.[0] ?? 'nobody' });
  for (const [uid, role] of members)
    await db.doc(`memberships/${membershipId(uid, id)}`).set({ uid, institutionId: id, role });
  for (let i = 0; i < questions; i++) await db.doc(`questionBank/${id}-q${i}`).set({ institutionId: id });
  for (let i = 0; i < papers; i++) await db.doc(`questionPapers/${id}-p${i}`).set({ institutionId: id });
  for (const [i, ms] of exportsAt.entries())
    await db.doc(`exports/${id}-e${i}`).set({ institutionId: id, createdAt: Timestamp.fromMillis(ms) });
}
const access = (db, over = {}) =>
  db.runTransaction((tx) =>
    loadAccess(tx, db, { uid: 'u_admin', institutionId: 'inst1', permission: 'questions.create', now: NOW, ...over }),
  );
const refusal = async (promise) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected an HttpError, got ${error}`);
    return error;
  }
  throw new Error('expected a refusal');
};

test('entitlements follow institutions.plan exactly as the old app did; unknown or missing plans fall back to free', () => {
  assert.equal(entitlementsOf({ plan: 'free' }).limits.questions, 100);
  assert.equal(entitlementsOf({}).planId, 'free');
  assert.equal(entitlementsOf(undefined).planId, 'free');
  assert.equal(entitlementsOf({ plan: 'gold-ultra' }).planId, 'free', 'an unknown plan never grants more');
  assert.equal(entitlementsOf({ plan: 'starter' }).limits.users, 10);
  assert.equal(entitlementsOf({ plan: 'starter' }).status, 'active');
  assert.equal(entitlementsOf({ plan: 'enterprise' }).limits.papers, -1);
  assert.equal(entitlementsOf({ plan: 42 }).planId, 'free');
});

test('access: a member with the permission gets role, institution and entitlements', async () => {
  const db = new FakeFirestore();
  await seed(db, {
    plan: 'starter',
    members: [
      ['u_admin', 'institution_admin'],
      ['u_ed', 'editor'],
    ],
  });
  const got = await access(db, { uid: 'u_ed' });
  assert.equal(got.role, 'editor');
  assert.equal(got.institution.id, 'inst1');
  assert.equal(got.institution.name, 'Test School');
  assert.equal(got.entitlements.planId, 'starter');
});

test("access: not a member, no such institution, someone else's institution, a hand-edited or unknown-role membership are one and the same 404", async () => {
  const db = new FakeFirestore();
  await seed(db, { plan: 'free', members: [['u_admin', 'institution_admin']] });
  await seed(db, { id: 'inst2', plan: 'free', members: [['u_other', 'institution_admin']] });
  await db
    .doc(`memberships/${membershipId('u_forged', 'inst1')}`)
    .set({ uid: 'someone_else', institutionId: 'inst1', role: 'institution_admin' });
  await db
    .doc(`memberships/${membershipId('u_wrongInst', 'inst1')}`)
    .set({ uid: 'u_wrongInst', institutionId: 'inst2', role: 'institution_admin' });
  await db
    .doc(`memberships/${membershipId('u_alien', 'inst1')}`)
    .set({ uid: 'u_alien', institutionId: 'inst1', role: 'super_duper_admin' });
  const attempts = {
    'not a member': { uid: 'u_stranger' },
    'member of another institution only': { uid: 'u_other' },
    'institution does not exist': { institutionId: 'nope' },
    'membership whose uid field is not the caller': { uid: 'u_forged' },
    'membership whose institution field differs': { uid: 'u_wrongInst' },
    'role that does not exist': { uid: 'u_alien' },
  };
  const seen = new Set();
  for (const [label, over] of Object.entries(attempts)) {
    const error = await refusal(access(db, over));
    assert.equal(error.status, 404, label);
    seen.add(`${error.code}|${error.message}`);
  }
  assert.deepEqual(
    [...seen],
    ['institution_not_found|Institution not found.'],
    'one answer: the API is not an oracle for which ids exist',
  );
});

test('access: the tenant permission matrix decides, and a refusal names the permission that was missing', async () => {
  const db = new FakeFirestore();
  await seed(db, {
    plan: 'free',
    members: [
      ['u_admin', 'institution_admin'],
      ['u_view', 'viewer'],
      ['u_print', 'print_operator'],
      ['u_teach', 'teacher'],
    ],
  });
  const can = async (uid, permission) =>
    access(db, { uid, permission }).then(
      () => true,
      (e) => (e.status === 403 ? false : Promise.reject(e)),
    );
  assert.equal(await can('u_admin', 'billing.manage'), true);
  assert.equal(await can('u_teach', 'questions.create'), true);
  assert.equal(await can('u_teach', 'members.manage'), false);
  assert.equal(await can('u_view', 'questions.create'), false);
  assert.equal(await can('u_print', 'papers.export'), true);
  assert.equal(await can('u_print', 'papers.create'), false);
  const error = await refusal(access(db, { uid: 'u_view', permission: 'questions.create' }));
  assert.deepEqual([error.status, error.code, error.details], [403, 'forbidden', { permission: 'questions.create' }]);
});

test("usage, first server-side write: the counters are COUNTED from the real documents, and only this month's exports count", async () => {
  const db = new FakeFirestore();
  const [start, end] = monthBounds(NOW);
  await seed(db, {
    plan: 'free',
    members: [
      ['u_admin', 'institution_admin'],
      ['u_t', 'teacher'],
    ],
    questions: 7,
    papers: 3,
    exportsAt: [start - 1, start, NOW, end - 1, end],
  });
  await seed(db, { id: 'inst2', plan: 'free', questions: 50, papers: 50, exportsAt: [NOW] }); // another institution must not leak in
  const loaded = await db.runTransaction((tx) => readUsage(tx, db, 'inst1', NOW));
  assert.equal(loaded.existed, false);
  assert.deepEqual(loaded.usage.counters, { members: 2, papers: 3, questions: 7 });
  assert.deepEqual(
    loaded.usage.months,
    { '2026-11': { exports: 3 } },
    'start, now and end-1 are in November; start-1 and end are not',
  );
  assert.equal(db.docs.has('usage/inst1'), false, 'reading writes nothing');
});

test('usage: once the document exists it is the source of truth and nothing is counted again', async () => {
  const db = new FakeFirestore();
  await seed(db, { plan: 'free', questions: 40 });
  await db
    .doc('usage/inst1')
    .set({ schemaVersion: 1, institutionId: 'inst1', counters: { members: 1, papers: 0, questions: 5 }, months: {} });
  const loaded = await db.runTransaction((tx) => readUsage(tx, db, 'inst1', NOW));
  assert.equal(loaded.existed, true);
  assert.equal(loaded.usage.counters.questions, 5);
});

test('usage: stageUsage writes counters, schema version and timestamp, never goes below zero, and keeps 13 months of history', async () => {
  const db = new FakeFirestore();
  const monthName = (i) => new Date(Date.UTC(2025, i, 1)).toISOString().slice(0, 7); // 2025-01 ... 2026-08
  const months = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [monthName(i), { exports: i }]));
  await db.doc('usage/inst1').set({ counters: { members: 1, papers: 1, questions: 3 }, months });
  await db.runTransaction(async (tx) => {
    const loaded = await readUsage(tx, db, 'inst1', NOW);
    stageUsage(
      tx,
      loaded,
      'inst1',
      [
        { key: 'questions', delta: 2 },
        { key: 'papers', delta: -5 },
        { key: 'exportsPerMonth', delta: 1 },
      ],
      { now: NOW, serverTimestamp },
    );
  });
  const doc = (await db.doc('usage/inst1').get()).data();
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.institutionId, 'inst1');
  assert.deepEqual(doc.counters, { members: 1, papers: 0, questions: 5 });
  assert.equal(doc.months['2026-11'].exports, 1);
  assert.equal(Object.keys(doc.months).length, 13, '20 old months plus the current one, trimmed to the newest 13');
  assert.ok(doc.months['2026-11'] && doc.months['2025-09'] && !doc.months['2025-08'] && !doc.months['2025-01']);
  assert.ok(doc.updatedAt instanceof Timestamp);
});

test("limitError: a refused check becomes a 403 with the tenant's own numbers; a half-configured plan is our problem (503)", () => {
  const free = entitlementsOf({ plan: 'free' });
  const full = { counters: { questions: 100 }, months: {} };
  const over = limitError(checkLimit(free, full, 'questions', 1, NOW));
  assert.deepEqual([over.status, over.code], [403, 'plan_limit_exceeded']);
  assert.deepEqual(over.details, { key: 'questions', limit: 100, used: 100, remaining: 0 });
  assert.match(over.message, /allows 100 questions/);
  const ended = limitError({ ok: false, code: 'SUBSCRIPTION_EXPIRED', key: 'papers', limit: 5, used: 5 });
  assert.deepEqual([ended.status, ended.code], [403, 'subscription_expired']);
  for (const code of ['UNKNOWN_LIMIT', 'LIMIT_NOT_CONFIGURED']) {
    const broken = limitError({ ok: false, code, key: 'x' });
    assert.deepEqual([broken.status, broken.code], [503, 'limits_not_configured'], code);
  }
});

test('the last free slot: two requests racing for it cannot both succeed (transaction retry on the counter)', async () => {
  const db = new FakeFirestore();
  await seed(db, { plan: 'free', questions: 99 }); // the free plan allows 100
  const addOne = () =>
    db.runTransaction(async (tx) => {
      const got = await loadAccess(tx, db, {
        uid: 'u_admin',
        institutionId: 'inst1',
        permission: 'questions.create',
        now: NOW,
      });
      const loaded = await readUsage(tx, db, 'inst1', NOW);
      const verdict = checkLimit(got.entitlements, loaded.usage, 'questions', 1, NOW);
      if (!verdict.ok) throw limitError(verdict);
      stageUsage(tx, loaded, 'inst1', [{ key: 'questions', delta: 1 }], { now: NOW, serverTimestamp });
      tx.create(db.collection('questionBank').doc(), { institutionId: 'inst1' });
    });
  const results = await Promise.allSettled([addOne(), addOne(), addOne()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(refused.length, 2);
  for (const r of refused) assert.equal(r.reason.code, 'plan_limit_exceeded');
  assert.equal(
    (await db.collection('questionBank').where('institutionId', '==', 'inst1').count().get()).data().count,
    100,
  );
  assert.equal(
    (await usageRef(db, 'inst1').get()).data().counters.questions,
    100,
    'the counter and the real count agree',
  );
});

test('contention that outlasts the retries is a retryable 503 "busy"; other errors and deliberate refusals pass through untouched', async () => {
  const db = new FakeFirestore();
  const error = await refusal(
    runTransaction(db, async (tx) => {
      await tx.get(db.doc('c/x'));
      await db.doc('c/x').set({ n: Math.random() }); // somebody else changes what we read, every single time
      tx.set(db.doc('c/y'), { n: 1 });
    }),
  );
  assert.deepEqual(
    [error.status, error.code, error.headers['Retry-After'], error.details],
    [503, 'busy', '1', { retryAfterSec: 1 }],
  );
  assert.equal(db.stats.retries, MAX_ATTEMPTS - 1, 'it tried the full number of times first');
  assert.equal((await db.doc('c/y').get()).exists, false, 'and wrote nothing');
  await assert.rejects(
    runTransaction(db, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  const mine = await refusal(
    runTransaction(db, async () => {
      throw limitError({ ok: false, code: 'LIMIT_EXCEEDED', key: 'papers', limit: 5, used: 5, remaining: 0 });
    }),
  );
  assert.equal(mine.code, 'plan_limit_exceeded');
});

test('checkAndCount: recounts real documents before refusing, only for counters, and says when the stored numbers should be rewritten', async () => {
  const db = new FakeFirestore();
  await seed(db, { plan: 'free', questions: 4 });
  const run = (usageDoc, key = 'questions', delta = 1) =>
    (async () => {
      if (usageDoc) await db.doc('usage/inst1').set({ counters: usageDoc, months: {} });
      return db.runTransaction(async (tx) => {
        const got = await loadAccess(tx, db, { uid: 'u_admin', institutionId: 'inst1', now: NOW });
        return checkAndCount(tx, db, { institutionId: 'inst1', entitlements: got.entitlements, key, delta, now: NOW });
      });
    })();
  const stale = await run({ members: 1, papers: 0, questions: 100 });
  assert.equal(stale.verdict.ok, true, 'room, once the real 4 are counted');
  assert.deepEqual([stale.loaded.usage.counters.questions, stale.loaded.dirty], [4, true]);
  const exact = await run({ members: 1, papers: 0, questions: 4 });
  assert.deepEqual([exact.verdict.ok, exact.loaded.dirty], [true, false], 'accurate numbers are left alone');
  const fresh = await run(null, 'questions', 1);
  assert.equal(fresh.loaded.existed, true);
  await db.doc('usage/inst1').delete();
  const first = await run(null);
  assert.deepEqual([first.loaded.existed, first.loaded.dirty, first.loaded.usage.counters.questions], [false, true, 4]);
  // exports are monthly, not recountable counters: a refusal there stands without a recount
  const full = await run({ members: 1, papers: 0, questions: 4 }, 'exportsPerMonth', 99);
  assert.equal(full.verdict.ok, false);
  assert.equal(full.loaded.dirty, false);
});
