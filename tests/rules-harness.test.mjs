// Offline checks of the Firestore rules characterization harness (tests/rules/). They run in `npm test` without the emulator and
// catch the mistakes that would otherwise only show up as confusing failures in the emulator job:
//   - the generator is consistent (unique ids, valid paths, fixtures present, nothing undefined)
//   - EVERY rule in firestore.rules is exercised, with both an allowed and a denied case
//   - for the pure role-list rules, the generated expectations equal the role lists written in firestore.rules itself
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { TENANT_ROLES } from '../src/shared/permissions/tenant.js';
import { buildCases } from './rules/lib/cases.mjs';
import { ACADEMIC, ACTORS, INST, SEED } from './rules/lib/fixtures.mjs';

const RULES = readFileSync(path.resolve(import.meta.dirname, '../firestore.rules'), 'utf8');
const cases = buildCases();

// ---------------------------------------------------------------------------------------------------- reading firestore.rules
/** Role-list helper functions: name -> sorted roles. */
function roleFunctions(text) {
  const out = {};
  for (const m of text.matchAll(/function (\w+)\(r\) \{ return r in \[([^\]]*)\]; \}/g))
    out[m[1]] = [...m[2].matchAll(/'(\w+)'/g)].map((x) => x[1]).sort();
  return out;
}

/** Every `allow` statement with the collection path of its enclosing `match` blocks. */
function ruleStatements(text) {
  const lines = text.replace(/\/\/.*$/gm, '').split('\n');
  const stack = [];
  const found = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const open = (lines[i].match(/\{/g) || []).length;
    const close = (lines[i].match(/\}/g) || []).length;
    const block = lines[i].match(/^\s*match\s+\/([^/\s]+)\/\{\w+\}\s*\{\s*$/);
    if (block) stack.push({ name: block[1], depth });
    const allow = lines[i].match(/^\s*allow\s+([a-z, ]+):/);
    if (allow) {
      let statement = lines[i];
      while (!statement.includes(';') && i + 1 < lines.length) statement += ` ${lines[++i]}`;
      found.push({
        collection: stack.map((b) => b.name).join('/'),
        ops: allow[1].split(',').map((o) => o.trim()),
        isFalse: /:\s*if\s+false\s*;/.test(statement),
      });
    }
    depth += open - close;
    while (stack.length && depth <= stack.at(-1).depth) stack.pop();
  }
  return found;
}

const EXPAND = { read: ['get'], write: ['create', 'update', 'delete'] }; // `read` also covers list; list cases are chosen, not required
const rulesKeyOf = (p) => {
  const parts = p.split('/');
  return parts.length >= 4 ? `${parts[0]}/${parts[2]}` : parts[0];
};

// ---------------------------------------------------------------------------------------------------- the generator itself
test('the generator produces a large, consistent case list', () => {
  assert.ok(cases.length >= 600, `only ${cases.length} cases`);
  const ids = cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'case ids must be unique');
  for (const c of cases) {
    assert.ok(c.actor in ACTORS, `${c.id}: unknown actor`);
    assert.ok(['get', 'list', 'create', 'update', 'delete', 'batch'].includes(c.op), c.id);
    assert.equal(typeof c.expect, 'boolean', c.id);
    for (const p of c.touched) assert.ok(p.split('/').length % 2 === 0, `${c.id}: "${p}" is not a document path`);
  }
});

test('paths match the seed: reads, updates and deletes hit existing documents, creates hit new ones', () => {
  for (const c of cases) {
    if (c.op === 'create') assert.ok(!(c.path in SEED), `${c.id}: create must target a path that is not seeded`);
    if (c.op === 'batch')
      for (const [p] of c.writes) assert.ok(!(p in SEED), `${c.id}: batch writes must be new documents`);
    if (['update', 'delete'].includes(c.op)) assert.ok(c.path in SEED, `${c.id}: ${c.path} is not in the seed`);
    if (c.op === 'get' && !/does not exist/.test(c.note ?? ''))
      assert.ok(c.path in SEED, `${c.id}: ${c.path} is not in the seed`);
    if (c.op === 'list') assert.ok(c.collection && c.query?.field, c.id);
  }
});

test('no value is undefined (the Firestore SDK would throw before the rules are even asked)', () => {
  const walk = (value, where) => {
    assert.notEqual(value, undefined, where);
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, `${where}.${k}`);
  };
  for (const c of cases) {
    if (c.data !== undefined) walk(c.data, `${c.id} data`);
    for (const [, d] of c.writes ?? []) walk(d, `${c.id} write`);
  }
});

test('the seed is self-consistent: every role actor has its membership, every document belongs to an existing institution', () => {
  for (const [key, a] of Object.entries(ACTORS)) {
    if (a.role)
      assert.deepEqual(SEED[`memberships/${a.uid}_${INST}`], { uid: a.uid, institutionId: INST, role: a.role }, key);
  }
  for (const role of TENANT_ROLES) assert.ok(SEED[`memberships/u_${role}_${INST}`], `no membership for ${role}`);
  for (const [p, d] of Object.entries(SEED))
    if (d.institutionId) assert.ok(`institutions/${d.institutionId}` in SEED, `${p} refers to a missing institution`);
});

// ---------------------------------------------------------------------------------------------------- coverage of firestore.rules
test('every rule in firestore.rules is exercised, with an allowed and a denied case', () => {
  const statements = ruleStatements(RULES).filter((s) => s.collection !== '{coll}');
  assert.ok(statements.length >= 25, `the parser found only ${statements.length} allow statements`);
  const known = new Set(statements.map((s) => s.collection));
  for (const c of [
    'users',
    'institutions',
    'memberships',
    'invitations',
    'questionBank',
    'questionBank/history',
    'answerKeys',
    'questionPapers',
    'questionPapers/items',
    'questionPapers/versions',
    'paperTemplates',
    'questionTypes',
    'notifications',
    'activityLogs',
    'exports',
    'imports',
    'subscriptions',
    'payments',
    'systemSettings',
  ])
    assert.ok(known.has(c), `the rules parser did not find ${c}`);

  // key -> op -> [expectations]
  const seen = {};
  const note = (key, op, expect) => ((seen[key] ??= {})[op] ??= []).push(expect);
  for (const c of cases) {
    if (c.op === 'batch') for (const [p] of c.writes) note(rulesKeyOf(p), 'create', c.expect);
    else note(rulesKeyOf(c.path ?? c.collection), c.op, c.expect);
  }

  const problems = [];
  for (const s of statements) {
    const ops = s.ops.flatMap((o) => EXPAND[o] ?? [o]);
    if (s.isFalse) {
      if (!ops.some((op) => (seen[s.collection]?.[op] ?? []).includes(false)))
        problems.push(`${s.collection}: "${s.ops}: if false" has no denied case`);
      continue;
    }
    for (const op of ops) {
      const outcomes = seen[s.collection]?.[op] ?? [];
      if (!outcomes.includes(true)) problems.push(`${s.collection}: no ALLOWED ${op} case`);
      if (!outcomes.includes(false)) problems.push(`${s.collection}: no DENIED ${op} case`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the nine academic collections of the wildcard rule are all exercised', () => {
  const listed = [...RULES.match(/function isAcademic\(c\) \{ return c in \[([^\]]*)\]/)[1].matchAll(/'(\w+)'/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    [...listed].sort(),
    [...ACADEMIC].sort(),
    'the fixture list differs from isAcademic() in firestore.rules',
  );
  const touched = new Set(
    cases.filter((c) => c.group === 'academic').map((c) => (c.path ?? c.collection).split('/')[0]),
  );
  for (const name of ACADEMIC) assert.ok(touched.has(name), `${name} is not exercised`);
});

// ---------------------------------------------------------------------------------------------------- expectations vs the rules' own role lists
test('for the pure role-list rules, the expected outcomes equal the role lists written in firestore.rules', () => {
  const fn = roleFunctions(RULES);
  assert.ok(Object.keys(fn).length >= 15, 'could not read the role helper functions');
  const union = (...names) => [...new Set(names.flatMap((n) => fn[n]))].sort();
  const allowedRoles = (id) => {
    const rows = cases.filter((c) => c.id.startsWith(`${id} / `) && TENANT_ROLES.includes(c.actor));
    assert.equal(rows.length, TENANT_ROLES.length, `scenario "${id}" does not cover all eight roles`);
    return rows
      .filter((c) => c.expect)
      .map((c) => c.actor)
      .sort();
  };

  const pairs = [
    ['questionBank / read', fn.canViewQuestions],
    ['questionBank / create', fn.canWriteQuestions],
    ['questionBank / delete', fn.canDeleteQuestions],
    ['questionBank/history / read', fn.canViewQuestions],
    ['questionBank/history / create', fn.canWriteQuestions],
    ['answerKeys / read', fn.canViewKeys],
    ['answerKeys / create', fn.canEditKeys],
    ['answerKeys / update', fn.canEditKeys],
    ['answerKeys / delete', fn.canEditKeys],
    ['academic / create (classes)', fn.canManageAcademics],
    ['academic / update (classes)', fn.canManageAcademics],
    ['academic / delete (classes)', fn.canManageAcademics],
    ['questionTypes / create', fn.canManageTypes],
    ['questionTypes / update', fn.canManageTypes],
    ['questionTypes / delete', fn.canManageTypes],
    ['paperTemplates / create', fn.canManageTemplates],
    ['activityLogs / read', fn.canSeeLogs],
    ['questionPapers / create a draft', fn.canWritePapers],
    ['questionPapers / update: review -> approved', fn.canReviewPapers],
    ['questionPapers / update: approved -> draft', fn.canReviewPapers],
    ['questionPapers / update: approved -> published', fn.canPublishPapers],
    ['questionPapers / update: published -> approved', fn.canPublishPapers],
    ['questionPapers/versions / create', union('canWritePapers', 'canReviewPapers', 'canPublishPapers')],
    ['questionBank / toggle favourite', fn.canViewQuestions],
    ['questionBank / list the institution questions', fn.canViewQuestions],
    ['questionPapers / list the institution papers', fn.paperFullRead],
  ];
  for (const [id, expected] of pairs) assert.deepEqual(allowedRoles(id), [...expected].sort(), id);

  // the member-only reads (isMember): every role, i.e. all eight
  for (const id of [
    'academic / read (classes)',
    'paperTemplates / read',
    'questionTypes / read',
    'exports / read',
    'imports / read',
  ])
    assert.deepEqual(allowedRoles(id), [...TENANT_ROLES].sort(), id);
  // administrator-only rules (isAdminOf)
  for (const id of [
    'institutions / rename',
    'invitations / create',
    'invitations / delete',
    'billing / read the subscription',
    'billing / read a payment',
    'questionPapers/versions / delete',
  ])
    assert.deepEqual(allowedRoles(id), ['institution_admin'], id);
});

test('the known weaknesses are recorded, so work packages R1-R3 flip them on purpose', () => {
  const weaknesses = cases.filter((c) => c.weakness);
  assert.ok(weaknesses.length >= 6);
  for (const w of weaknesses) assert.match(w.weakness, /^R[123]: /);
  assert.deepEqual([...new Set(weaknesses.map((w) => w.weakness.slice(0, 2)))].sort(), ['R1', 'R2', 'R3']);
});
