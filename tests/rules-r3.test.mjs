// The prepared tightened rules (firestore.rules.r3, migration step R3) checked offline. What this proves and what it cannot:
// docs/phase-2/04-RULES-R3.md. The decisions themselves are checked by tests/rules-offline.test.mjs (the R3 table) and the sharpness of
// that table by `npm run rules:mutation`; this file checks that the candidate is what it claims to be:
//   - the committed file is exactly what scripts/rules-r3.mjs generates from today's firestore.rules
//   - every edit is of the kind it says (deny / and / narrow / add / remove), checked on the syntax trees, one edit at a time
//   - R3 only TIGHTENS: it never allows a request today's rules deny (the case table, then a seeded random check around every case)
//   - the table says the same: every deliberate difference is an ALLOW that became DENY, every weakness is fixed or admitted
//   - the shapes it demands are the shapes the app writes (read from the app's source)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { TIER_IDS } from '../src/shared/plans/tiers.js';
import {
  ACTIVITY_LOG_KEYS,
  PAID_PLAN_IDS,
  PROFILE_CREATE_KEYS,
  PROFILE_UPDATE_KEYS,
  R3_EDITS,
  R3_RULES,
  readCurrentRules,
  renderR3Rules,
} from '../scripts/rules-r3.mjs';
import { astEqual, conjuncts, createRules, parseRules, walkExpressions } from './rules/lib/rules-eval.mjs';
import { decideCase } from './rules/lib/offline.mjs';
import { buildCases } from './rules/lib/cases.mjs';
import { ACTORS, SEED } from './rules/lib/fixtures.mjs';
import {
  PAID_INST,
  R3_ACTORS,
  R3_OVERRIDES,
  R3_REMAINING_WEAKNESSES,
  R3_SEED,
  SERVER_TIME,
  buildR3Cases,
  logAsTheAppWritesIt,
  profileAsTheAppWritesIt,
  timestamp,
} from './rules/lib/r3.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CURRENT = readCurrentRules();
const CANDIDATE = readFileSync(R3_RULES, 'utf8');
const r3World = { seed: R3_SEED, actors: R3_ACTORS };

// ------------------------------------------------------------------------------------------------------ the generated file
test('firestore.rules.r3 is exactly what scripts/rules-r3.mjs generates from firestore.rules', () => {
  assert.equal(
    CANDIDATE,
    renderR3Rules(CURRENT),
    'firestore.rules.r3 is stale: run `npm run rules:r3` and commit the result',
  );
});

test('the edits have unique ids, a known kind, and none of them is a no-op', () => {
  const ids = R3_EDITS.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'edit ids must be unique');
  for (const e of R3_EDITS) {
    assert.ok(['add', 'remove', 'deny', 'and', 'narrow'].includes(e.kind), `${e.id}: unknown kind ${e.kind}`);
    assert.notEqual(e.from, e.to, `${e.id} changes nothing`);
  }
});

test("the candidate announces itself as not deployed, and firebase.json still deploys today's rules", () => {
  assert.match(CANDIDATE, /PREPARED TIGHTENED SET .* NOT DEPLOYED/);
  const firebase = JSON.parse(readFileSync(path.join(ROOT, 'firebase.json'), 'utf8'));
  assert.equal(firebase.firestore?.rules, 'firestore.rules', 'nothing may deploy firestore.rules.r3 before step R3');
});

// ------------------------------------------------------------------------------------------- what each edit does, structurally
const NOISE = new Set(['src', 'id', 'path']);

/** Statements and functions of a parsed rule set, keyed so that the same one in two versions of the file has the same key. */
function index(blocks) {
  const allows = new Map();
  const functions = new Map();
  const walk = (list) =>
    list.forEach((block) => {
      for (const a of block.allows) allows.set(a.id, a);
      for (const f of block.functions) functions.set(`${block.path || '/'}::${f.name}`, f);
      walk(block.matches);
    });
  walk(blocks);
  return { allows, functions };
}

/** The places where two expression trees differ, as the highest nodes that differ (a list of [before, after] pairs). */
function differences(a, b, out = []) {
  if (astEqual(a, b)) return out;
  const isNode = (x) => x && typeof x === 'object' && !Array.isArray(x);
  if (isNode(a) && isNode(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !NOISE.has(k));
    const differing = keys.filter((k) => !astEqual(a[k], b[k]));
    if (differing.length === 1) return differences(a[differing[0]], b[differing[0]], out);
  } else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    const differing = a.map((_, i) => i).filter((i) => !astEqual(a[i], b[i]));
    if (differing.length === 1) return differences(a[differing[0]], b[differing[0]], out);
  }
  out.push([a, b]);
  return out;
}

const calledNames = (blocks) => {
  const names = new Set();
  const visit = (node) => {
    if (node.t === 'call' && node.callee?.t === 'id') names.add(node.callee.name);
  };
  const walk = (list) =>
    list.forEach((block) => {
      block.functions.forEach((f) => {
        f.lets.forEach((l) => walkExpressions(l.expr, visit));
        walkExpressions(f.result, visit);
      });
      block.allows.forEach((a) => walkExpressions(a.condition, visit));
      walk(block.matches);
    });
  walk(blocks);
  return names;
};

const BEFORE = index(parseRules(CURRENT));
const FINAL_BLOCKS = parseRules(CANDIDATE);

for (const edit of R3_EDITS) {
  test(`edit "${edit.id}" is a real "${edit.kind}" edit (syntax trees before and after)`, () => {
    const after = index(parseRules(renderR3Rules(CURRENT, [edit])));
    assert.deepEqual(
      [...after.allows.keys()],
      [...BEFORE.allows.keys()],
      'an edit must not add or remove an allow statement',
    );

    const changedAllows = [...BEFORE.allows.keys()].filter((id) => {
      const [x, y] = [BEFORE.allows.get(id), after.allows.get(id)];
      return x.methods.toString() !== y.methods.toString() || !astEqual(x.condition, y.condition);
    });
    const changedFunctions = [...BEFORE.functions.keys()].filter(
      (k) => after.functions.has(k) && !astEqual(BEFORE.functions.get(k), after.functions.get(k)),
    );
    const addedFunctions = [...after.functions.keys()].filter((k) => !BEFORE.functions.has(k));
    const removedFunctions = [...BEFORE.functions.keys()].filter((k) => !after.functions.has(k));
    for (const id of changedAllows)
      assert.equal(
        BEFORE.allows.get(id).methods.toString(),
        after.allows.get(id).methods.toString(),
        `${id}: an edit must not change which operations a statement covers`,
      );

    switch (edit.kind) {
      case 'add':
        assert.deepEqual(changedAllows, [], 'an "add" edit grants nothing: no statement may change');
        assert.deepEqual([changedFunctions, removedFunctions], [[], []], 'an "add" edit only adds');
        break;
      case 'remove': {
        assert.deepEqual([changedAllows, changedFunctions, addedFunctions], [[], [], []]);
        assert.ok(removedFunctions.length > 0, 'a "remove" edit must remove a function');
        // the statements that used the removed helpers are replaced by other edits: in the FINAL file nothing may still call them
        const stillCalled = calledNames(FINAL_BLOCKS);
        for (const key of removedFunctions) {
          const name = key.split('::')[1];
          assert.ok(!stillCalled.has(name), `${name}() is removed but the candidate still calls it`);
        }
        break;
      }
      case 'deny': {
        assert.equal(changedAllows.length, 1, `a "deny" edit changes exactly one statement, changed: ${changedAllows}`);
        assert.ok(
          astEqual(after.allows.get(changedAllows[0]).condition, { t: 'lit', v: false }),
          'a "deny" edit must end in `if false`',
        );
        assert.deepEqual([changedFunctions, addedFunctions, removedFunctions], [[], [], []]);
        break;
      }
      case 'and': {
        assert.equal(changedAllows.length, 1, `an "and" edit changes exactly one statement, changed: ${changedAllows}`);
        assert.deepEqual(changedFunctions, [], 'an "and" edit does not change an existing function');
        const [old, now] = [BEFORE.allows.get(changedAllows[0]), after.allows.get(changedAllows[0])];
        const kept = conjuncts(now.condition);
        let cursor = 0;
        for (const part of conjuncts(old.condition)) {
          const found = kept.findIndex((k, i) => i >= cursor && astEqual(k, part));
          assert.ok(found >= 0, `${changedAllows[0]}: the old condition \`${part.src}\` is not kept, in order`);
          cursor = found + 1;
        }
        assert.ok(kept.length > conjuncts(old.condition).length, 'an "and" edit must add a condition');
        break;
      }
      case 'narrow': {
        assert.equal(
          changedAllows.length,
          1,
          `a "narrow" edit changes exactly one statement, changed: ${changedAllows}`,
        );
        const [old, now] = [BEFORE.allows.get(changedAllows[0]), after.allows.get(changedAllows[0])];
        const found = differences(old.condition, now.condition);
        assert.equal(found.length, 1, 'a "narrow" edit replaces exactly one sub-condition');
        const [was, is] = found[0];
        // `x in [a, b]` becomes `x == a`, or `x in [a]`: the set of accepted values shrinks
        assert.equal(
          was.t === 'bin' && was.op === 'in' && was.r.t === 'list',
          true,
          'only an `in [..]` list may be narrowed',
        );
        const oldValues = was.r.items.map((i) => i.v);
        const newValues = is.op === '==' ? [is.r.v] : is.op === 'in' ? is.r.items.map((i) => i.v) : [];
        assert.ok(
          newValues.length > 0 && newValues.every((v) => oldValues.includes(v)),
          'the new values must be among the old ones',
        );
        assert.ok(newValues.length < oldValues.length, 'the new set must be smaller');
        assert.ok(astEqual(was.l, is.l), 'the compared expression must stay the same');
        break;
      }
      default:
        assert.fail(`unhandled kind ${edit.kind}`);
    }
  });
}

test("every statement of the candidate is either today's statement or the product of exactly one edit", () => {
  const touched = new Map();
  for (const edit of R3_EDITS) {
    const after = index(parseRules(renderR3Rules(CURRENT, [edit])));
    for (const id of BEFORE.allows.keys())
      if (!astEqual(BEFORE.allows.get(id).condition, after.allows.get(id).condition))
        touched.set(id, [...(touched.get(id) ?? []), edit.id]);
  }
  for (const [id, edits] of touched) assert.equal(edits.length, 1, `${id} is changed by several edits: ${edits}`);
  const final = index(FINAL_BLOCKS);
  for (const id of BEFORE.allows.keys())
    if (!touched.has(id))
      assert.ok(
        astEqual(BEFORE.allows.get(id).condition, final.allows.get(id).condition),
        `${id} differs without an edit`,
      );
});

test('every helper function an "add" edit introduces is used by the candidate', () => {
  const final = index(FINAL_BLOCKS);
  const used = calledNames(FINAL_BLOCKS);
  for (const key of final.functions.keys()) {
    if (BEFORE.functions.has(key)) continue;
    assert.ok(used.has(key.split('::')[1]), `${key} was added and nothing calls it`);
  }
});

// ----------------------------------------------------------------------------------------- R3 only tightens (the case table)
const baseRules = createRules(CURRENT);
const r3Rules = createRules(CANDIDATE);
const r3Cases = buildR3Cases();
const baseCases = buildCases();

test("the R3 table is today's table plus deliberate differences, and every difference is an ALLOW that became DENY", () => {
  assert.deepEqual(
    r3Cases.unmatchedOverrides.map((o) => `${o.group} / ${o.name}`),
    [],
    'an override that matches no scenario is dead',
  );
  for (const o of R3_OVERRIDES) assert.ok(o.reason && o.reason.length > 20, `${o.group} / ${o.name} needs a reason`);
  const r3ById = new Map(r3Cases.map((c) => [c.id, c]));
  let denied = 0;
  for (const base of baseCases) {
    const r3 = r3ById.get(base.id);
    assert.ok(r3, `${base.id} is missing from the R3 table`);
    if (r3.expect === base.expect) continue;
    assert.ok(r3.override, `${base.id} changed from ${base.expect} to ${r3.expect} without an override`);
    assert.ok(base.expect === true && r3.expect === false, `${base.id}: an override may only turn ALLOW into DENY`);
    denied++;
  }
  assert.ok(denied >= 15, `only ${denied} cases changed: the tightening is barely tested`);
});

test('every weakness the table records is either fixed by R3 (the case is DENY there) or admitted in R3_REMAINING_WEAKNESSES', () => {
  const r3ById = new Map(r3Cases.map((c) => [c.id, c]));
  const admitted = new Set(R3_REMAINING_WEAKNESSES.map((w) => `${w.group} / ${w.name}`));
  const found = new Set();
  // a weakness is about what is ALLOWED: the cases of the same scenario that are denied anyway (a signed-out caller) do not count
  for (const base of baseCases.filter((c) => c.weakness && c.expect)) {
    const r3 = r3ById.get(base.id);
    const key = `${base.group} / ${base.name}`;
    if (admitted.has(key)) {
      found.add(key);
      assert.equal(r3.expect, true, `${base.id} is admitted as a remaining weakness but R3 denies it`);
      assert.ok(r3.weakness, `${base.id} is a remaining weakness and must still be marked as one`);
    } else {
      assert.equal(r3.expect, false, `${base.id}: "${base.weakness}" is neither fixed nor admitted`);
    }
  }
  assert.deepEqual(
    [...admitted].filter((k) => !found.has(k)),
    [],
    'an admitted weakness that does not exist any more',
  );
  for (const w of R3_REMAINING_WEAKNESSES) assert.ok(w.why.length > 60, `${w.name}: say why it remains`);
});

test("R3 never allows a request of the R3 table that today's rules deny", () => {
  const loosened = r3Cases.filter(
    (c) => decideCase(r3Rules, c, r3World).allowed && !decideCase(baseRules, c, r3World).allowed,
  );
  assert.deepEqual(
    loosened.map((c) => c.id),
    [],
  );
});

// ------------------------------------------------------------------------- R3 only tightens (seeded random check around the table)
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Field values worth trying: the ones the rules look at, and the neighbours that an attacker would try
const POOL = {
  institutionId: ['instA', 'instB', PAID_INST, 'instPro', 'instCustom', 'instNew', 'instMissing'],
  createdBy: ['u_institution_admin', 'u_teacher', 'u_viewer', 'u_outsider', 'u_victim', 'u_adminB', 'u_invitee'],
  userId: ['u_institution_admin', 'u_teacher', 'u_viewer', 'u_outsider', 'u_victim', 'u_blocked'],
  uid: ['u_teacher', 'u_outsider', 'u_victim', 'u_blocked'],
  status: [
    'draft',
    'review',
    'approved',
    'published',
    'archived',
    'active',
    'blocked',
    'suspended',
    'pending',
    'accepted',
    'declined',
    'revoked',
  ],
  plan: ['free', 'starter', 'pro', 'business', 'enterprise', 'custom_gold'],
  aiUsed: [0, 1, 5],
  name: ['A', 'AB', 'New School', 12345, ['A', 'B']],
  role: ['institution_admin', 'teacher', 'viewer', 'editor', 'print_operator', 'banana', 7],
  design: [
    { templateId: 'classic' },
    { templateId: 'board' },
    { templateId: 'modern' },
    { templateId: 'madrasa', pageSize: 'A4' },
    'board',
    null,
    { pageSize: 'A4' },
  ],
  action: [
    'paper.create',
    'paper.review',
    'member.invite',
    'questions.delete',
    'institution.delete',
    'x',
    'paper.create ',
  ],
  meta: [
    {},
    { paperId: 'p1' },
    'paper p1',
    ['p1'],
    Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])),
  ],
  createdAt: [SERVER_TIME, timestamp(0), timestamp(4102444800000), 1700000000000],
  updatedAt: [SERVER_TIME, 1700000000000],
  invitationId: ['inv1', 'inv_done', 'inv_missing'],
  acceptedBy: ['u_invitee', 'u_outsider'],
  respondedAt: [SERVER_TIME, 1700000000000],
  email: ['invitee@example.test', 'u_outsider@example.test'],
  read: [true, false],
  favoritedBy: [[], ['u_teacher'], ['u_x']],
  displayName: ['Renamed', 7],
  photoURL: ['', 'https://example.test/me.png'],
  prefs: [{ lang: 'en' }, 'x', {}],
  superAdmin: [true],
  reviewNote: ['ok'],
  reviewedBy: ['u_institution_admin'],
  title: ['Edited'],
  counters: [{ members: 0, papers: 0, questions: 0 }],
};
const WILD = [null, 0, 1, '', 'x', true, false, [], {}, [1], { a: 1 }, 'draft', 'active'];

function perturbed(c, rnd) {
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const change = (data) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    const out = { ...data };
    for (let steps = 1 + Math.floor(rnd() * 3); steps > 0; steps--) {
      const roll = rnd();
      const keys = Object.keys(out);
      if (roll < 0.55) {
        const key = pick(Object.keys(POOL));
        out[key] = pick(POOL[key]);
      } else if (roll < 0.8 && keys.length) delete out[pick(keys)];
      else if (keys.length) out[pick(keys)] = pick(WILD);
    }
    return out;
  };
  const actor = rnd() < 0.5 ? c.actor : pick(Object.keys(R3_ACTORS));
  if (c.op === 'batch') {
    const writes = c.writes.map(([p, d]) => [p, d]);
    const i = Math.floor(rnd() * writes.length);
    writes[i] = [writes[i][0], change(writes[i][1])];
    return { ...c, actor, writes };
  }
  if (c.op === 'create' || c.op === 'update') return { ...c, actor, data: change(c.data) };
  return { ...c, actor };
}

/** The requests the candidate allows although the reference rules deny them. */
function findLoosening(reference, candidate, requests) {
  const out = [];
  for (const c of requests) {
    if (decideCase(candidate, c, r3World).allowed && !decideCase(reference, c, r3World).allowed) out.push(c);
  }
  return out;
}

function randomRequests(perCase, seed) {
  const rnd = mulberry32(seed);
  const out = [];
  for (const c of r3Cases) for (let i = 0; i < perCase; i++) out.push(perturbed(c, rnd));
  return out;
}

test("R3 never allows a request today's rules deny: seeded random variations of every case (other callers, other data)", (t) => {
  const requests = randomRequests(6, 20261126);
  const loosened = findLoosening(baseRules, r3Rules, requests);
  assert.deepEqual(
    loosened.slice(0, 5).map((c) => `${c.id} as ${c.actor}: ${JSON.stringify(c.data ?? c.writes)}`),
    [],
  );
  // not vacuous: the requests must include plenty that are allowed today, and plenty that only R3 refuses
  const allowedToday = requests.filter((c) => decideCase(baseRules, c, r3World).allowed);
  const refusedOnlyByR3 = allowedToday.filter((c) => !decideCase(r3Rules, c, r3World).allowed);
  t.diagnostic(
    `${requests.length} requests, ${allowedToday.length} allowed today, ${refusedOnlyByR3.length} of those refused by R3`,
  );
  assert.ok(allowedToday.length > 2000, `only ${allowedToday.length} of the random requests are allowed today`);
  assert.ok(refusedOnlyByR3.length > 150, `only ${refusedOnlyByR3.length} requests show the tightening`);
});

test('the random check has teeth: it finds a candidate that was loosened on purpose', () => {
  const requests = randomRequests(2, 7);
  const loosen = (from, to) => {
    assert.ok(CANDIDATE.includes(from), `the candidate no longer contains ${from}`);
    return createRules(CANDIDATE.replace(from, to));
  };
  // a statement today's rules keep closed is opened
  assert.ok(findLoosening(baseRules, loosen('allow delete: if false;', 'allow delete: if true;'), requests).length > 0);
  // a condition R3 added is thrown away AND one of today's conditions is weakened: the candidate now allows a paper layout change
  const weaker = loosen("&& request.resource.data.status == 'active'", '&& true');
  assert.equal(
    findLoosening(baseRules, weaker, requests).length,
    0,
    "removing a condition R3 added only returns to today's rules",
  );
  const looser = loosen('allow create: if false;', 'allow create: if signedIn();');
  assert.ok(findLoosening(baseRules, looser, requests).length > 0);
});

// ---------------------------------------------------- the shapes R3 demands are the shapes the app writes (read from its source)
/** The keys of the first object literal after `marker` in a source file (top level only; handles shorthand, ignores spreads). */
function literalKeys(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `"${marker}" not found`);
  const open = source.indexOf('{', start + marker.length - 1); // the marker may end with the brace itself
  let depth = 0;
  let piece = '';
  const pieces = [];
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if ('{[('.includes(ch)) depth++;
    if ('}])'.includes(ch)) depth--;
    if (depth === 0) {
      pieces.push(piece);
      break;
    }
    if (ch === ',' && depth === 1) {
      pieces.push(piece);
      piece = '';
    } else if (!(i === open)) piece += ch;
  }
  return pieces
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('...'))
    .map((p) => p.match(/^([A-Za-z_$][\w$]*)/)?.[1])
    .filter(Boolean)
    .sort();
}

const AUTH_SERVICE = readFileSync(path.join(ROOT, 'src/legacy/services/authService.js'), 'utf8');
const ACTIVITY_SERVICE = readFileSync(path.join(ROOT, 'src/legacy/services/activityService.js'), 'utf8');

test('the profile the rules accept is the profile ensureUserDoc writes, and the updates are the ones the app makes', () => {
  assert.deepEqual(literalKeys(AUTH_SERVICE, 'const data = {'), [...PROFILE_CREATE_KEYS].sort());
  assert.deepEqual(Object.keys(profileAsTheAppWritesIt('u_x')).sort(), [...PROFILE_CREATE_KEYS].sort());
  // updateUserProfile: { displayName, photoURL, updatedAt }; savePrefs: { prefs, updatedAt }
  const written = new Set([
    ...literalKeys(AUTH_SERVICE, "await updateDoc(ref('users', user.uid), {"),
    ...literalKeys(AUTH_SERVICE, "export const savePrefs = (uid, prefs) => updateDoc(ref('users', uid), {"),
  ]);
  assert.deepEqual([...written].sort(), [...PROFILE_UPDATE_KEYS].sort());
});

test('the activity entry the rules accept is the entry logActivity writes', () => {
  assert.deepEqual(literalKeys(ACTIVITY_SERVICE, "addDoc(col('activityLogs'), {"), [...ACTIVITY_LOG_KEYS].sort());
  assert.deepEqual(Object.keys(logAsTheAppWritesIt('u_x')).sort(), [...ACTIVITY_LOG_KEYS].sort());
});

test('the plan list in the candidate is every plan but "free", and a plan the rules do not know counts as not paid', () => {
  assert.deepEqual(
    PAID_PLAN_IDS,
    TIER_IDS.filter((id) => id !== 'free'),
  );
  assert.ok(CANDIDATE.includes(`plan in [${PAID_PLAN_IDS.map((p) => `'${p}'`).join(', ')}]`));
});

test("the cast and the seed of the R3 table extend today's without changing it", () => {
  for (const [key, actor] of Object.entries(ACTORS)) assert.deepEqual(R3_ACTORS[key], actor, `actor ${key} changed`);
  for (const [p, doc] of Object.entries(SEED)) assert.deepEqual(R3_SEED[p], doc, `seed document ${p} changed`);
});
