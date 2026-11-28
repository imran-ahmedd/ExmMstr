// The paper list of the legacy app (src/legacy/services/paperService.js -> listPapers). The dashboard shows six papers but used to read up
// to 300 (600 for a teacher, who needs two queries) on every visit, which is what a free Firestore quota (50,000 reads a day for the whole
// project) cannot afford. listPapers now takes `max`. These tests pin the part that decides correctness: the queries each role sends, the
// limit, and that asking each query for only `max` papers still yields exactly the newest `max` papers the person may see.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PAPER_FULL_ACCESS, PUBLISHED_STATUSES } from '../src/legacy/constants/roles.js';
import { PAPER_LIST_LIMIT, mergePaperLists, paperLimit, paperListFilters } from '../src/legacy/services/paperList.js';

const millis = (v) => v;

test('which queries each role sends (this mirrors the paper read rule in firestore.rules)', () => {
  for (const role of PAPER_FULL_ACCESS) assert.deepEqual(paperListFilters({ role, uid: 'u1' }), [[]], role);
  assert.deepEqual(paperListFilters({ role: 'teacher', uid: 'u1' }), [
    [['createdBy', '==', 'u1']],
    [['status', 'in', PUBLISHED_STATUSES]],
  ]);
  for (const role of ['viewer', 'print_operator', 'anything_else'])
    assert.deepEqual(paperListFilters({ role, uid: 'u1' }), [[['status', 'in', PUBLISHED_STATUSES]]], role);
});

test('the limit: the old ceiling by default, a smaller one on request, never above the ceiling, never nonsense', () => {
  assert.equal(PAPER_LIST_LIMIT, 300);
  assert.equal(paperLimit(undefined), 300);
  assert.equal(paperLimit(6), 6);
  assert.equal(paperLimit('12'), 12);
  assert.equal(paperLimit(6.9), 6);
  assert.equal(paperLimit(5000), 300);
  for (const bad of [0, -1, NaN, 'x', null, Infinity, {}]) assert.equal(paperLimit(bad), 300, String(bad));
});

test('merging: one entry per paper, newest first', () => {
  const merged = mergePaperLists(
    [
      [
        { id: 'a', updatedAt: 5 },
        { id: 'b', updatedAt: 3 },
      ],
      [
        { id: 'b', updatedAt: 3 },
        { id: 'c', updatedAt: 9 },
      ],
    ],
    millis,
  );
  assert.deepEqual(
    merged.map((p) => p.id),
    ['c', 'a', 'b'],
  );
  assert.deepEqual(mergePaperLists([], millis), []);
});

// ---- the property: Firestore answers each query with "filter, newest first, first n"; the app merges. Simulate exactly that.
const answers = (papers, filters, n) =>
  papers
    .filter((p) => filters.every(([field, op, value]) => (op === '==' ? p[field] === value : value.includes(p[field]))))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, n);

const mayRead = (role, uid, p) =>
  PAPER_FULL_ACCESS.includes(role) ||
  (role === 'teacher' && (p.createdBy === uid || PUBLISHED_STATUSES.includes(p.status))) ||
  (role !== 'teacher' && PUBLISHED_STATUSES.includes(p.status));

// a small deterministic generator, so a failure can be reproduced
function rng(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

test('asking each query for only `max` papers still gives exactly the newest `max` papers the person may read', () => {
  const STATUSES = ['draft', 'review', 'approved', 'published'];
  const OWNERS = ['u1', 'u2', 'u3'];
  const ROLES = [...PAPER_FULL_ACCESS, 'teacher', 'viewer', 'print_operator'];
  let cases = 0;
  for (let seed = 1; seed <= 400; seed += 1) {
    const rand = rng(seed);
    const count = Math.floor(rand() * 60);
    // distinct times: ties are broken by document id in Firestore, which does not matter for "the newest few"
    const times = Array.from({ length: count }, (_, i) => i + 1).sort(() => rand() - 0.5);
    const papers = times.map((updatedAt, i) => ({
      id: `p${i}`,
      updatedAt,
      createdBy: OWNERS[Math.floor(rand() * OWNERS.length)],
      status: STATUSES[Math.floor(rand() * STATUSES.length)],
    }));
    for (const role of ROLES) {
      for (const max of [1, 2, 6, 7, 25]) {
        const uid = OWNERS[seed % OWNERS.length];
        const lists = paperListFilters({ role, uid }).map((filters) => answers(papers, filters, paperLimit(max)));
        const got = mergePaperLists(lists, millis)
          .slice(0, max)
          .map((p) => p.id);
        const want = papers
          .filter((p) => mayRead(role, uid, p))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, max)
          .map((p) => p.id);
        assert.deepEqual(got, want, `seed ${seed}, role ${role}, max ${max}`);
        // and the saving is real: no query returns more than max
        for (const l of lists) assert.ok(l.length <= max);
        cases += 1;
      }
    }
  }
  assert.ok(cases > 10000);
});
