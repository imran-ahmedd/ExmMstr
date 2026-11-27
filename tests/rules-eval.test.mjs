// Tests of the rules interpreter itself (tests/rules/lib/rules-eval.mjs): the language semantics it implements, written as tiny
// rule sets with known answers. They are what makes "the interpreter agrees with the case table" mean something, so a change to the
// interpreter that breaks a semantic fails here first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  MapDiff,
  RulesSyntaxError,
  RulesUnsupported,
  Ts,
  applyUpdate,
  conjuncts,
  createRules,
  deepEqual,
  parseRules,
} from './rules/lib/rules-eval.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const wrap = (body) => `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
${body}
  }
}`;

const T = 1_700_000_000_000;
const alice = { uid: 'alice', token: { email: 'alice@example.test', email_verified: true } };

/** One decision on `rules`; `path` like 't/x'. `db` is an object path -> document. */
function decide(rulesText, { op = 'get', at = 't/x', db = {}, auth = alice, data = null, ...rest } = {}, options) {
  const rules = createRules(rulesText, options);
  return rules.decide({ db: new Map(Object.entries(db)), auth, op, segments: at.split('/'), data, time: T, ...rest });
}

/** The answer to `allow read, write: if <expression>;` on t/x (or the document the request names). */
const readIf = (expression, request, options) =>
  decide(wrap(`match /t/{id} { allow read, write: if ${expression}; }`), request, options);
const yes = (expression, request, options) =>
  assert.equal(readIf(expression, request, options).allowed, true, expression);
const no = (expression, request, options) =>
  assert.equal(readIf(expression, request, options).allowed, false, expression);

test('the interpreter parses both rule sets and gives every allow statement a unique id', () => {
  for (const file of ['firestore.rules', 'firestore.rules.r3']) {
    const blocks = parseRules(readFileSync(path.join(ROOT, file), 'utf8'));
    assert.equal(blocks.length, 1, file);
    const ids = [];
    const walk = (list) =>
      list.forEach((b) => {
        b.allows.forEach((a) => ids.push(a.id));
        walk(b.matches);
      });
    walk(blocks);
    assert.ok(ids.length > 40, `${file}: ${ids.length} allow statements`);
    assert.equal(new Set(ids).size, ids.length, `${file}: allow ids are unique`);
  }
});

test('literals, arithmetic and operator precedence', () => {
  yes('1 + 2 * 3 == 7');
  yes('(1 + 2) * 3 == 9');
  yes('10 % 4 == 2 && 7 / 2 == 3.5 && 5 - 8 == -3');
  yes("'a' + 'b' == 'ab'");
  yes('[1] + [2] == [1, 2]');
  yes('1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3');
  yes("'a' < 'b'");
  yes('!false && !(1 == 2)');
  yes('true ? 1 == 1 : false');
  no('false ? true : 1 == 2');
  // `in` and `is` bind tighter than == : this is (1 in [1]) == true
  yes('1 in [1] == true');
  // && binds tighter than ||
  yes('true || false && false');
  no('(true || false) && false');
});

test('equality is deep and type-aware', () => {
  yes('[1, 2] == [1, 2]');
  no('[1, 2] == [2, 1]');
  yes('1 == 1.0');
  yes("'1' != 1");
  yes('null == null');
  const nested = { 't/x': { m: { a: [1, { b: 2 }] } } };
  yes('request.resource.data.m == resource.data.m', { op: 'update', db: nested, data: { m: { a: [1, { b: 2 }] } } });
  no('request.resource.data.m == resource.data.m', { op: 'update', db: nested, data: { m: { a: [1, { b: 3 }] } } });
  assert.ok(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }));
  assert.ok(!deepEqual({ a: 1 }, { a: 1, b: 2 }));
  assert.ok(deepEqual(new Ts(5), new Ts(5)) && !deepEqual(new Ts(5), 5));
});

test('`in` works on lists and maps, `is` on the documented types', () => {
  yes("'a' in ['a', 'b']");
  no("'c' in ['a', 'b']");
  no("7 in ['a']"); // a different type is simply not in the list
  yes("'k' in request.resource.data", { op: 'create', at: 't/y', data: { k: 1 } });
  no("'z' in request.resource.data", { op: 'create', at: 't/y', data: { k: 1 } });
  yes("'x' is string && 1 is int && 1.5 is float && 1 is number && [] is list && true is bool && null is null");
  yes('request.resource.data is map', { op: 'create', at: 't/y', data: {} });
  yes('request.time is timestamp && request.path is path');
  no('1 is string');
  assert.throws(() => readIf('1 is duration'), RulesUnsupported); // not implemented: loud, never a silent deny
});

test('an evaluation error means deny, not a crash', () => {
  const d = readIf('resource.data.x == 1'); // the document does not exist: resource is null
  assert.equal(d.allowed, false);
  assert.match(String(d.trace[0].outcome), /^error:/);
  no('resource.data.x == 1', { db: { 't/x': { y: 1 } } }); // missing field
  yes('resource.data.x == 1', { db: { 't/x': { x: 1 } } });
  no("'a' < 1"); // mixed types
  no('1 && true'); // not a boolean
  no('1 / 0 == 1');
  no('get(/databases/$(database)/documents/t/missing).data.x == 1'); // get() of a missing document
});

test('&& and || are commutative with respect to errors by default, and strict on request; the difference is counted', () => {
  const E = 'resource.data.x == 1'; // errors: no such document
  const cases = [
    // [expression, commutative, strict]
    [`${E} || true`, true, false],
    [`true || ${E}`, true, true],
    [`!(${E} && false)`, true, false],
    [`!(false && ${E})`, true, true],
    [`false || ${E}`, false, false],
    [`true && ${E}`, false, false],
    [`${E} || false`, false, false],
    [`${E} && true`, false, false],
  ];
  for (const [expression, commutative, strict] of cases) {
    assert.equal(readIf(expression).allowed, commutative, `commutative: ${expression}`);
    assert.equal(readIf(expression, {}, { absorbErrors: false }).allowed, strict, `strict: ${expression}`);
  }
  assert.equal(readIf(`${E} || true`).absorbed, 1);
  assert.equal(readIf(`true || ${E}`).absorbed, 0); // short-circuited, nothing was absorbed
  assert.equal(readIf('true && true').absorbed, 0);
});

test('let values and arguments: eager by default, lazy on request', () => {
  const rules = wrap(`
    function ignores(x) { return true; }
    function unusedLet() { let boom = resource.data.x; return true; }
    match /t/{id} { allow read: if ignores(resource.data.x) && unusedLet(); }`);
  assert.equal(decide(rules).allowed, false, 'eager: the failing argument fails the call');
  assert.equal(decide(rules, {}, { lazy: true }).allowed, true, 'lazy: it is never used, so it never fails');
});

test('keys(), hasOnly/hasAll/hasAny, get(key, default), size()', () => {
  const create = (expression, data) => readIfWrite(expression, data);
  const readIfWrite = (expression, data) =>
    decide(wrap(`match /t/{id} { allow create: if ${expression}; }`), { op: 'create', at: 't/new', data }).allowed;
  assert.equal(create("request.resource.data.keys().hasOnly(['a', 'b'])", { a: 1 }), true);
  assert.equal(create("request.resource.data.keys().hasOnly(['a', 'b'])", { a: 1, c: 2 }), false);
  assert.equal(create("request.resource.data.keys().hasAll(['a', 'b'])", { a: 1 }), false);
  assert.equal(create("request.resource.data.keys().hasAny(['z', 'a'])", { a: 1 }), true);
  assert.equal(create("request.resource.data.get('a', 5) == 5", {}), true);
  assert.equal(create("request.resource.data.get('a', 5) == 5", { a: 6 }), false);
  assert.equal(create('request.resource.data.size() == 2', { a: 1, b: 2 }), true);
  assert.equal(create('request.resource.data.m is map && request.resource.data.m.size() <= 2', { m: { a: 1 } }), true);
  assert.equal(create('request.resource.data.m is map', { m: 'text' }), false);
  assert.equal(create('request.resource.data.m is map', {}), false); // no such field: an error, so deny
  assert.equal(create("request.resource.data.l.hasAll(['x'])", { l: ['x', 'y'] }), true);
  assert.equal(
    create("request.resource.data.s.size() == 3 && request.resource.data.s.lower() == 'abc'", { s: 'ABC' }),
    true,
  );
  assert.equal(create("request.resource.data.s.matches('[a-c]+')", { s: 'abca' }), true);
  assert.equal(create("request.resource.data.s.matches('[a-c]+')", { s: 'abcd' }), false); // the whole string must match
});

test('diff() and affectedKeys() compare the new document with the stored one', () => {
  const stored = { 't/x': { a: 1, b: 2, gone: 1 } };
  const update = (expression, data) =>
    decide(wrap(`match /t/{id} { allow update: if ${expression}; }`), { op: 'update', db: stored, data }).allowed;
  const next = { a: 1, b: 3, c: 4 };
  const d = 'request.resource.data.diff(resource.data)';
  assert.equal(update(`${d}.affectedKeys().hasOnly(['b', 'c', 'gone'])`, next), true);
  assert.equal(update(`${d}.affectedKeys().hasOnly(['b', 'c'])`, next), false);
  assert.equal(update(`${d}.addedKeys().hasOnly(['c']) && ${d}.addedKeys().size() == 1`, next), true);
  assert.equal(update(`${d}.changedKeys().hasOnly(['b']) && ${d}.changedKeys().size() == 1`, next), true);
  assert.equal(update(`${d}.removedKeys().hasOnly(['gone']) && ${d}.removedKeys().size() == 1`, next), true);
  assert.equal(update(`${d}.unchangedKeys().hasOnly(['a'])`, next), true);
  assert.equal(update(`${d}.affectedKeys().size() == 0`, stored['t/x']), true); // an identical document changes nothing
  // a nested change counts as a change of the top-level key
  const nested = decide(
    wrap("match /t/{id} { allow update: if request.resource.data.diff(resource.data).affectedKeys().hasOnly(['m']); }"),
    {
      op: 'update',
      db: { 't/x': { m: { a: 1 }, k: 1 } },
      data: { m: { a: 2 }, k: 1 },
    },
  );
  assert.equal(nested.allowed, true);
  assert.ok(new MapDiff({}, {}) instanceof MapDiff);
});

test('request.time and the server timestamp', () => {
  const create = (data) =>
    decide(wrap('match /t/{id} { allow create: if request.resource.data.at == request.time; }'), {
      op: 'create',
      at: 't/n',
      data,
    }).allowed;
  assert.equal(create({ at: new Ts(T) }), true);
  assert.equal(create({ at: new Ts(0) }), false);
  assert.equal(create({ at: T }), false); // a plain number is not a timestamp
  assert.equal(create({}), false); // no field: an error, so deny
});

test('document access: exists(), get(), getAfter(), path interpolation and the call limit', () => {
  const db = { 'm/alice': { role: 'admin' } };
  const p = (id) => `/databases/$(database)/documents/m/$(${id})`;
  yes(`exists(${p('request.auth.uid')})`, { db });
  no(`exists(${p("'bob'")})`, { db });
  yes(`get(${p('request.auth.uid')}).data.role == 'admin'`, { db });
  no(`get(${p("'bob'")}).data.role == 'admin'`, { db }); // get() of a missing document is an error
  no(`exists(${p('1')})`, { db }); // an interpolated value must be a string
  // getAfter sees the state after the write, get the state before it
  const afterDb = new Map([...Object.entries(db), ['m/bob', { role: 'x' }]]);
  const rules = wrap(`match /t/{id} {
    allow create: if !exists(/databases/$(database)/documents/m/bob) && existsAfter(/databases/$(database)/documents/m/bob)
      && getAfter(/databases/$(database)/documents/m/bob).data.role == 'x';
  }`);
  const r = createRules(rules).decide({
    db: new Map(Object.entries(db)),
    after: afterDb,
    auth: alice,
    op: 'create',
    segments: ['t', 'n'],
    data: {},
    time: T,
  });
  assert.equal(r.allowed, true);
  assert.equal(r.calls, 3);
  // the limit: ten calls are fine, eleven are refused even though every one of them is true
  const many = (n) => Array.from({ length: n }, () => `exists(${p("'alice'")})`).join(' && ');
  assert.equal(readIf(many(10), { db }).allowed, true);
  const over = readIf(many(11), { db });
  assert.equal(over.allowed, false);
  assert.equal(over.overLimit, true);
  assert.equal(over.distinctDocuments, 1);
  assert.equal(readIf(many(11), { db, limit: 20 }).allowed, true);
});

test('matching: nesting, wildcards, read = get + list, write = create + update + delete', () => {
  const rules = wrap(`
    match /a/{id} {
      allow read: if true;
      allow create, update: if request.auth.uid == 'alice';
      match /sub/{sid} { allow get: if id == 'x' && sid == 'y'; }
    }
    match /w/{id} { allow write: if true; }
    match /{coll}/{docId} { allow delete: if coll == 'any'; }`);
  const ok = (op, at, extra) =>
    decide(rules, { op, at, data: {}, db: { 'a/x': {}, 'a/x/sub/y': {}, 'any/1': {} }, ...extra }).allowed;
  assert.equal(ok('get', 'a/x'), true);
  assert.equal(ok('list', 'a/__q__', { query: { field: 'f', value: 1 } }), true);
  assert.equal(ok('create', 'a/new'), true);
  assert.equal(ok('create', 'a/new', { auth: { uid: 'bob', token: {} } }), false);
  assert.equal(ok('delete', 'a/x'), false); // read and create/update do not cover delete
  assert.equal(ok('get', 'a/x/sub/y'), true); // nested wildcard variables are visible
  assert.equal(ok('get', 'a/z/sub/y'), false);
  assert.equal(ok('list', 'a/x/sub', { query: { field: 'f', value: 1 } }), false); // the sub rule allows get only
  assert.equal(ok('update', 'w/1', { db: { 'w/1': {} } }), true);
  assert.equal(ok('delete', 'w/1', { db: { 'w/1': {} } }), true);
  assert.equal(ok('delete', 'any/1'), true); // the generic wildcard
  assert.equal(ok('delete', 'other/1', { db: { 'other/1': {} } }), false);
  assert.equal(ok('get', 'nothing/here'), false); // no rule: denied
  assert.equal(ok('get', 'a/x/sub/y/deeper/z'), false);
});

test('functions: parameters, let, closures over path variables, hoisting, arity and unknown names', () => {
  const rules = wrap(`
    function inDb() { return database == '(default)'; }
    function pick(a, b) { let sum = a + b; let twice = sum * 2; return twice; }
    function viaLater() { return later(); }
    match /t/{id} {
      allow read: if inDb() && pick(1, 2) == 6 && viaLater();
    }
    function later() { return true; }`); // defined after its first use: functions are visible everywhere in their scope
  assert.equal(decide(rules).allowed, true);
  assert.throws(() => readIf('nope()'), RulesUnsupported);
  assert.throws(() => readIf('[].nope()'), RulesUnsupported);
  no('(1).size() == 1'); // size() exists, just not for a number: a type error at run time, so deny
  assert.throws(() => readIf('somewhere == 1'), RulesUnsupported);
  assert.throws(
    () => decide(wrap('function f(a) { return a; } match /t/{id} { allow read: if f(1, 2); }')),
    RulesUnsupported,
  );
  // a function sees the path variables of the match it is defined in, also when it is called from a match nested below
  const scoped = wrap(`
    match /t/{id} {
      function ownId() { return id == 'x'; }
      allow read: if ownId();
      match /s/{sid} { allow read: if ownId() && sid == 'y'; }
    }`);
  assert.equal(decide(scoped, { at: 't/x' }).allowed, true);
  assert.equal(decide(scoped, { at: 't/x/s/y' }).allowed, true);
  assert.equal(decide(scoped, { at: 't/z' }).allowed, false);
});

test('syntax errors are reported with a line number', () => {
  const bad = (text, pattern) =>
    assert.throws(
      () => createRules(wrap(text)),
      (e) => e instanceof RulesSyntaxError && pattern.test(e.message),
    );
  bad('match /t/{id} { allow read: if true }', /expected ";"/);
  bad('match /t/{id} { allow fetch: if true; }', /unknown method/);
  bad("match /t/{id} { allow read: if 'open; }", /unterminated string/);
  bad('match /t/{id=**} { allow read: if true; }', /recursive wildcards/);
  assert.throws(() => createRules('service cloud.firestore {}'), RulesSyntaxError);
});

test('conjuncts() lists the top-level operands of a condition, and probe reports each of them', () => {
  const rules = wrap(`match /t/{id} {
    allow read: if request.auth != null && request.auth.uid == 'alice' && resource.data.open == true;
  }`);
  const [rule] = parseRules(rules)[0].matches;
  assert.equal(conjuncts(rule.allows[0].condition).length, 3);
  const ask = (auth, data) =>
    decide(rules, { auth, db: { 't/x': data } }, undefined) &&
    createRules(rules).decide(
      { db: new Map([['t/x', data]]), auth, op: 'get', segments: ['t', 'x'], time: T },
      { probe: true },
    );
  assert.deepEqual(ask(alice, { open: true }).trace[0].conjuncts, [true, true, true]);
  assert.deepEqual(ask(alice, { open: false }).trace[0].conjuncts, [true, true, false]);
  assert.deepEqual(ask({ uid: 'bob', token: {} }, { open: true }).trace[0].conjuncts, [true, false, true]);
  assert.deepEqual(ask(null, { open: true }).trace[0].conjuncts, [false, 'error', true]);
});

test('applyUpdate follows the SDK: dotted paths reach into maps, a map value replaces the whole map', () => {
  assert.deepEqual(applyUpdate({ a: { b: 1 } }, { 'a.c': 2, d: 3 }), { a: { b: 1, c: 2 }, d: 3 });
  assert.deepEqual(applyUpdate({ m: { a: 1 } }, { m: { b: 2 } }), { m: { b: 2 } });
  assert.deepEqual(applyUpdate({}, { 'x.y.z': 1 }), { x: { y: { z: 1 } } });
  const original = { a: { b: 1 } };
  applyUpdate(original, { 'a.b': 9 });
  assert.deepEqual(original, { a: { b: 1 } }, 'the stored document is not modified');
});
