// The mutation analysis (tests/rules/lib/mutation.mjs) on a tiny rule file whose answers are known by construction.
// The real analysis of firestore.rules and firestore.rules.r3 is `npm run rules:mutation` (about 40 seconds, so not part of `npm test`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRules } from './rules/lib/rules-eval.mjs';
import { analyse, compareWithEquivalents, describeSite, mutate, mutationSites } from './rules/lib/mutation.mjs';
import { EQUIVALENT_MUTANTS } from './rules/lib/equivalent-mutants.mjs';

const RULES = `
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function signedIn() { return request.auth != null; }
    function isAdmin() { return signedIn() && request.auth.token.get('admin', false) == true; }
    function shortEnough(d) { return d.text.size() <= 5; }

    match /notes/{id} {
      allow read: if signedIn() && (resource.data.owner == request.auth.uid || isAdmin());
      allow update: if signedIn()
        && resource.data.owner == request.auth.uid
        && request.resource.data.keys().hasOnly(['owner', 'text'])
        && shortEnough(request.resource.data);
      allow delete: if isAdmin() && !(resource.data.get('locked', false) == true);
    }
  }
}`;

const person = (uid, extra = {}) => ({
  uid,
  role: null,
  verified: true,
  email: `${uid}@example.test`,
  claims: {},
  ...extra,
});
const ACTORS = {
  owner: person('u_owner'),
  other: person('u_other'),
  admin: person('u_admin', { claims: { admin: true } }),
};
const SEED = {
  'notes/n1': { owner: 'u_owner', text: 'hello' },
  'notes/n_locked': { owner: 'u_owner', text: 'hello', locked: true },
};
const world = { seed: SEED, actors: ACTORS };

const c = (name, actor, op, path, expect, data) => ({
  id: name,
  name,
  actor,
  op,
  path,
  expect,
  ...(data ? { data } : {}),
});

// a table that pins down every condition of the toy rules
const COMPLETE = [
  c('owner reads', 'owner', 'get', 'notes/n1', true),
  c('other cannot read', 'other', 'get', 'notes/n1', false),
  c('admin reads', 'admin', 'get', 'notes/n1', true),
  c('owner edits', 'owner', 'update', 'notes/n1', true, { text: 'bye' }),
  c('other cannot edit', 'other', 'update', 'notes/n1', false, { text: 'bye' }),
  c('admin cannot edit', 'admin', 'update', 'notes/n1', false, { text: 'bye' }),
  c('owner adds a field', 'owner', 'update', 'notes/n1', false, { pinned: true }),
  c('owner writes a long text', 'owner', 'update', 'notes/n1', false, { text: 'much too long' }),
  c('text of exactly 5 characters', 'owner', 'update', 'notes/n1', true, { text: 'abcde' }),
  c('admin deletes', 'admin', 'delete', 'notes/n1', true),
  c('owner cannot delete', 'owner', 'delete', 'notes/n1', false),
  c('admin cannot delete a locked note', 'admin', 'delete', 'notes/n_locked', false),
];

test('every weakening of the toy rules is found by a complete table', () => {
  const { total, killed, survivors } = analyse(parseRules(RULES), COMPLETE, world);
  assert.ok(total >= 12, `only ${total} mutation sites`);
  assert.deepEqual(survivors.map(describeSite), []);
  assert.equal(killed, total);
});

test('a table that never tests the administrator lets the matching mutants survive, and the report names them', () => {
  const incomplete = COMPLETE.filter((x) => x.actor !== 'admin');
  const names = analyse(parseRules(RULES), incomplete, world).survivors.map(describeSite);
  assert.ok(
    names.some((n) => /isAdmin\(\)/.test(n) && /keep only the left/.test(n)),
    `removing the isAdmin() alternative from read must survive: ${names.join(' | ')}`,
  );
  assert.ok(names.length >= 2, names.join(' | '));
});

test('a table without the boundary case lets a relaxed comparison survive', () => {
  const noBoundary = COMPLETE.filter((x) => x.name !== 'text of exactly 5 characters');
  const names = analyse(parseRules(RULES), noBoundary, world).survivors.map(describeSite);
  assert.ok(
    names.some((n) => n.startsWith('function shortEnough') && /<=/.test(n)),
    `<= turned into < must survive without the boundary case: ${names.join(' | ')}`,
  );
});

test('every kind of mutation changes the rules the way its label says, and leaves the original alone', () => {
  const blocks = parseRules(RULES);
  const before = JSON.stringify(blocks);
  const kinds = new Set();
  for (const site of mutationSites(blocks)) {
    kinds.add(site.op);
    const changed = mutate(blocks, site);
    assert.notEqual(JSON.stringify(changed), before, `${describeSite(site)} changed nothing`);
    assert.equal(JSON.stringify(blocks), before, 'the original rules must not be modified');
  }
  assert.deepEqual([...kinds].sort(), ['cmp', 'flip', 'left', 'right', 'unnot'].sort());
});

test('the signedIn() guard is not offered as a mutation (its removal changes nothing by construction)', () => {
  const labels = mutationSites(parseRules(RULES)).map((s) => s.label);
  assert.ok(!labels.some((l) => /keep only the right \(drop `signedIn\(\)`\)/.test(l)));
});

test('a mutant that the interpreter cannot decide counts as killed, and is reported as crashed', () => {
  // `frobnicate` is a function the interpreter does not know. The real rules never reach it for the one case of the table (the
  // owner check is false first); a mutant that drops the owner check does, and cannot be decided.
  const rules = `rules_version = '2';
service cloud.firestore { match /databases/{database}/documents {
  match /notes/{id} { allow read: if resource.data.owner == request.auth.uid && frobnicate(); }
} }`;
  const table = [c('other cannot read', 'other', 'get', 'notes/n1', false)];
  const { total, killed, crashed, survivors } = analyse(parseRules(rules), table, world);
  assert.equal(total, 3); // keep left, keep right, == -> !=
  assert.equal(crashed, 2); // keep right (frobnicate alone) and == -> != both reach frobnicate()
  assert.equal(killed, 2);
  assert.deepEqual(survivors.map(describeSite), ['/notes/{id} #1: and: keep only the left (drop `frobnicate()`)']);
});

test('a table that disagrees with the real rules is refused: its wrong case would kill every mutant', () => {
  const wrong = [...COMPLETE, c('a case that expects the opposite', 'other', 'get', 'notes/n1', true)];
  assert.throws(
    () => analyse(parseRules(RULES), wrong, world),
    /disagree with the table on 1 of 13 cases.*a case that expects the opposite/,
  );
});

// ---------------------------------------------------------------------------------------------------------- the list of equivalents
test('the list of equivalent mutants must be exact: unexplained survivors and stale entries are both reported', () => {
  const site = (where, label) => ({ where, label });
  const entries = [
    { suites: ['base'], where: 'function f', label: 'drop !', reason: 'x' },
    { suites: ['base'], where: 'function g', label: 'drop !', count: 2, reason: 'x' },
    { suites: ['r3'], where: 'function h', label: 'drop !', reason: 'only in r3' },
  ];
  const exact = compareWithEquivalents(
    [site('function f', 'drop !'), site('function g', 'drop !'), site('function g', 'drop !')],
    entries,
    'base',
  );
  assert.deepEqual(exact, { unexpected: [], stale: [] });

  const extra = compareWithEquivalents(
    [
      site('function f', 'drop !'),
      site('function g', 'drop !'),
      site('function g', 'drop !'),
      site('function z', 'drop !'),
    ],
    entries,
    'base',
  );
  assert.deepEqual(extra.unexpected, ['function z: drop !']);

  const killedNow = compareWithEquivalents(
    [site('function g', 'drop !'), site('function g', 'drop !')],
    entries,
    'base',
  );
  assert.equal(killedNow.stale.length, 1);
  assert.match(killedNow.stale[0], /function f: drop !/);

  const tooFew = compareWithEquivalents([site('function f', 'drop !'), site('function g', 'drop !')], entries, 'base');
  assert.match(tooFew.stale.join(), /function g: drop ! \(expected 2 survivor\(s\), found 1\)/);
});

test('every entry of the real list says which suite it belongs to and why it is harmless', () => {
  for (const e of EQUIVALENT_MUTANTS) {
    assert.ok(e.suites?.length && e.suites.every((s) => ['base', 'r3'].includes(s)), JSON.stringify(e));
    assert.ok(e.where && e.label, JSON.stringify(e));
    assert.ok(typeof e.reason === 'string' && e.reason.length > 40, `${e.where}: ${e.label} has no real reason`);
  }
});
