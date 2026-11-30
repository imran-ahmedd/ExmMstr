// The in-memory Firestore used by the server tests must itself be trustworthy: it is the reason a passing test means something.
// Each case below is a rule of the real service that the server code relies on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { FakeFirestore } from './helpers/firestore.mjs';

const rejects = (promise, pattern) => assert.rejects(promise, (e) => pattern.test(e.message));

test('documents: set, get, update (dotted fields), merge, delete; create and update enforce existence', async () => {
  const db = new FakeFirestore();
  const ref = db.doc('things/a');
  assert.equal((await ref.get()).exists, false);
  await ref.set({ n: 1, nested: { x: 1, y: 2 } });
  await ref.update({ 'nested.x': 9, n: 2 });
  assert.deepEqual((await ref.get()).data(), { n: 2, nested: { x: 9, y: 2 } });
  await ref.set({ extra: true }, { merge: true });
  assert.deepEqual((await ref.get()).data(), { n: 2, nested: { x: 9, y: 2 }, extra: true });
  await rejects(ref.create({ n: 0 }), /ALREADY_EXISTS/);
  await rejects(db.doc('things/missing').update({ n: 1 }), /NOT_FOUND/);
  await ref.delete();
  assert.equal((await ref.get()).exists, false);
  assert.equal((await ref.get()).data(), undefined);
});

test('a snapshot hands out copies: changing them never changes the stored document', async () => {
  const db = new FakeFirestore();
  await db.doc('things/a').set({ list: [1, 2], o: { k: 1 } });
  const copy = (await db.doc('things/a').get()).data();
  copy.list.push(3);
  copy.o.k = 99;
  assert.deepEqual((await db.doc('things/a').get()).data(), { list: [1, 2], o: { k: 1 } });
});

test('undefined is refused anywhere in a document, like the real SDK with its default settings', async () => {
  const db = new FakeFirestore();
  await rejects(db.doc('things/a').set({ a: 1, b: undefined }), /undefined.*field "b"/);
  await rejects(db.doc('things/a').set({ deep: { er: [{ x: undefined }] } }), /undefined.*deep\.er\[0\]\.x/);
  await rejects(db.doc('things/a').set({ matrix: [[1]] }), /Nested arrays/);
  assert.equal((await db.doc('things/a').get()).exists, false, 'nothing was written');
});

test('FieldValue.serverTimestamp() becomes a Timestamp; other FieldValues are not silently accepted', async () => {
  const db = new FakeFirestore({ now: () => 1_700_000_000_000 });
  await db.doc('things/a').set({ at: FieldValue.serverTimestamp() });
  const { at } = (await db.doc('things/a').get()).data();
  assert.ok(at instanceof Timestamp);
  assert.equal(at.toMillis(), 1_700_000_000_000);
  await rejects(db.doc('things/b').set({ n: FieldValue.increment(1) }), /only FieldValue.serverTimestamp/);
});

test('queries: filters, ordering, limit, and documents missing the ordered field are left out', async () => {
  const db = new FakeFirestore();
  const at = (ms) => Timestamp.fromMillis(ms);
  await db.doc('q/1').set({ inst: 'a', n: 1, at: at(1000), tags: ['x'] });
  await db.doc('q/2').set({ inst: 'a', n: 2, at: at(2000), tags: ['y'] });
  await db.doc('q/3').set({ inst: 'b', n: 3, at: at(3000), tags: ['x', 'y'] });
  await db.doc('q/4').set({ inst: 'a', n: 4 }); // no `at`
  await db.doc('q/5/sub/1').set({ inst: 'a', n: 5, at: at(5000) }); // a subcollection is not part of `q`
  const ids = async (query) => (await query.get()).docs.map((d) => d.id);
  assert.deepEqual(await ids(db.collection('q').where('inst', '==', 'a')), ['1', '2', '4']);
  assert.deepEqual(await ids(db.collection('q').where('inst', '==', 'a').orderBy('at', 'desc')), ['2', '1']);
  assert.deepEqual(await ids(db.collection('q').orderBy('n', 'desc').limit(2)), ['4', '3']);
  assert.deepEqual(await ids(db.collection('q').where('at', '>=', at(2000)).where('at', '<', at(3000))), ['2']);
  assert.deepEqual(await ids(db.collection('q').where('n', 'in', [1, 3])), ['1', '3']);
  assert.deepEqual(await ids(db.collection('q').where('tags', 'array-contains', 'y')), ['2', '3']);
  assert.deepEqual(await ids(db.collection('q').where('at', '>', 5)), [], 'a number never matches a timestamp range');
  assert.equal((await db.collection('q').where('inst', '==', 'a').count().get()).data().count, 3);
  assert.equal((await db.doc('q/5').collection('sub').get()).size, 1);
});

test('a transaction must do all its reads before its first write', async () => {
  const db = new FakeFirestore();
  await rejects(
    db.runTransaction(async (tx) => {
      tx.set(db.doc('t/a'), { n: 1 });
      await tx.get(db.doc('t/b'));
    }),
    /all reads to be executed before all writes/,
  );
  assert.equal((await db.doc('t/a').get()).exists, false);
});

test('a transaction is atomic: when one write cannot be applied none of them is', async () => {
  const db = new FakeFirestore();
  await db.doc('t/exists').set({ n: 1 });
  await rejects(
    db.runTransaction(async (tx) => {
      tx.set(db.doc('t/new1'), { n: 1 });
      tx.create(db.doc('t/exists'), { n: 2 });
      tx.set(db.doc('t/new2'), { n: 1 });
    }),
    /ALREADY_EXISTS/,
  );
  assert.deepEqual([...db.docs.keys()], ['t/exists']);
  assert.deepEqual((await db.doc('t/exists').get()).data(), { n: 1 });
});

test('an error thrown inside a transaction aborts it without retrying and without writing', async () => {
  const db = new FakeFirestore();
  let runs = 0;
  await rejects(
    db.runTransaction(async (tx) => {
      runs += 1;
      await tx.get(db.doc('t/a'));
      tx.set(db.doc('t/a'), { n: 1 });
      throw new Error('refused on purpose');
    }),
    /refused on purpose/,
  );
  assert.equal(runs, 1);
  assert.equal(db.docs.size, 0);
});

test('two transactions racing on the same counter are both applied: the loser is retried on fresh data', async () => {
  const db = new FakeFirestore();
  await db.doc('c/x').set({ n: 0 });
  const bump = () =>
    db.runTransaction(async (tx) => {
      const { n } = (await tx.get(db.doc('c/x'))).data();
      tx.set(db.doc('c/x'), { n: n + 1 });
    });
  await Promise.all([bump(), bump(), bump()]);
  assert.equal((await db.doc('c/x').get()).data().n, 3, 'no lost update');
  assert.ok(db.stats.retries >= 2, `the losers were retried (${db.stats.retries})`);
});

test('a transaction that counted a query is retried when a document matching it appears meanwhile', async () => {
  const db = new FakeFirestore();
  await db.doc('inst/1').set({ createdBy: 'u1' });
  let attempts = 0;
  const create = (id) =>
    db.runTransaction(async (tx) => {
      attempts += 1;
      const { count } = (await tx.get(db.collection('inst').where('createdBy', '==', 'u1').count())).data();
      if (count >= 2) throw new Error('limit reached');
      tx.create(db.doc(`inst/${id}`), { createdBy: 'u1' });
    });
  const results = await Promise.allSettled([create('2'), create('3')]);
  assert.deepEqual(
    results.map((r) => r.status).sort(),
    ['fulfilled', 'rejected'],
    'exactly one fits under the limit of two',
  );
  assert.equal((await db.collection('inst').where('createdBy', '==', 'u1').get()).size, 2);
  assert.ok(attempts >= 3, 'the loser ran again');
});

test('protectQueryRanges: false models a store that protects only the documents a transaction read: a counted query is NOT retried', async () => {
  const db = new FakeFirestore({ protectQueryRanges: false });
  await db.doc('inst/1').set({ createdBy: 'u1' });
  let attempts = 0;
  const create = (id) =>
    db.runTransaction(async (tx) => {
      attempts += 1;
      const { count } = (await tx.get(db.collection('inst').where('createdBy', '==', 'u1').count())).data();
      if (count >= 2) throw new Error('limit reached');
      tx.create(db.doc(`inst/${id}`), { createdBy: 'u1' });
    });
  const results = await Promise.allSettled([create('2'), create('3')]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'fulfilled'],
    'both saw a count of one, so both were allowed: the limit of two is broken',
  );
  assert.equal((await db.collection('inst').where('createdBy', '==', 'u1').get()).size, 3);
  assert.equal(attempts, 2, 'nobody ran again');

  // documents that were read stay protected in this mode
  const same = new FakeFirestore({ protectQueryRanges: false });
  await same.doc('c/x').set({ n: 0 });
  const bump = () =>
    same.runTransaction(async (tx) => {
      const { n } = (await tx.get(same.doc('c/x'))).data();
      tx.set(same.doc('c/x'), { n: n + 1 });
    });
  await Promise.all([bump(), bump(), bump()]);
  assert.equal((await same.doc('c/x').get()).data().n, 3, 'no lost update even then');
});

test('batches and documents have the real size limits', async () => {
  const db = new FakeFirestore();
  const batch = db.batch();
  for (let i = 0; i < 500; i++) batch.set(db.doc(`b/${i}`), { i });
  assert.throws(() => batch.set(db.doc('b/over'), { i: 500 }), /At most 500 writes/);
  await batch.commit();
  assert.equal(db.docs.size, 500);
  await rejects(db.doc('big/1').set({ text: 'x'.repeat(1_100_000) }), /1 MiB/);
});

test('failWrites makes every write fail without changing anything (used to test error handling)', async () => {
  const db = new FakeFirestore();
  db.failWrites = true;
  await rejects(db.doc('a/b').set({ n: 1 }), /write refused/);
  await rejects(
    db.runTransaction(async (tx) => tx.set(db.doc('a/b'), { n: 1 })),
    /write refused/,
  );
  assert.equal(db.docs.size, 0);
});
