// The rules case tables, decided OFFLINE by the rules interpreter (tests/rules/lib/rules-eval.mjs) instead of the emulator.
//
// Two rule sets are checked the same way: today's firestore.rules against the characterization table (tests/rules/lib/cases.mjs), and
// the prepared tightened set firestore.rules.r3 against its table (tests/rules/lib/r3.mjs). For each:
//   - every case is decided as the table expects (the table was derived from the permission matrix, independently of the rules text)
//   - the answer does not depend on the semantics that the language documentation leaves open (lazy or eager evaluation), and the
//     one that does matter (errors inside && / ||) is counted and reported
//   - the table is a sound script for the SDK (creates hit absent documents, updates hit present ones)
//   - the rules stay within Firestore's limit on document reads per request
//   - every `allow` statement is exercised, and every condition inside it is the reason for at least one refusal
// The emulator suites (tests/rules/*.rules.mjs) remain the final authority; this file is what catches a mistake before they run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRules } from './rules/lib/rules-eval.mjs';
import { ACCESS_CALL_LIMIT, coverage, decideCase } from './rules/lib/offline.mjs';
import { SUITES as SUITE_DEFINITIONS } from './rules/lib/suites.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SUITES = SUITE_DEFINITIONS.map((suite) => ({ ...suite, cases: suite.buildCases() }));

const describeTrace = (r) =>
  r.detail.map((d) => d.trace.map((t) => `${t.id} ${t.methods}: ${t.outcome}`).join('; ')).join(' | ');

for (const suite of SUITES) {
  const text = readFileSync(path.join(ROOT, suite.file), 'utf8');
  const rules = createRules(text);
  const decided = suite.cases.map((c) => ({ c, r: decideCase(rules, c, suite.world) }));

  test(`${suite.name}: the interpreter decides every case as the table expects`, () => {
    const wrong = decided
      .filter(({ c, r }) => r.allowed !== c.expect)
      .map(
        ({ c, r }) =>
          `${c.id}: expected ${c.expect ? 'ALLOW' : 'DENY'}, the rules say ${r.allowed ? 'ALLOW' : 'DENY'} (${describeTrace(r)})`,
      );
    assert.equal(
      wrong.length,
      0,
      `${wrong.length} of ${decided.length} cases differ:\n  ${wrong.slice(0, 25).join('\n  ')}`,
    );
    assert.ok(decided.length > 1400, `${decided.length} cases`);
  });

  test(`${suite.name}: lazy and eager evaluation of let/arguments give the same decisions`, () => {
    const lazy = createRules(text, { lazy: true });
    const different = suite.cases.filter((c, i) => decideCase(lazy, c, suite.world).allowed !== decided[i].r.allowed);
    assert.deepEqual(
      different.map((c) => c.id),
      [],
    );
  });

  test(`${suite.name}: strict error handling differs only where an error was overruled by the other side of && / ||`, (t) => {
    const strict = createRules(text, { absorbErrors: false });
    const dependent = [];
    for (const { c, r } of decided) {
      const s = decideCase(strict, c, suite.world);
      if (s.allowed !== r.allowed) {
        dependent.push(c.id);
        assert.ok(
          r.detail.some((d) => d.absorbed > 0),
          `${c.id}: the strict reading differs although no error was overruled`,
        );
      }
    }
    // The language documentation does not say how an error on one side of && / || is treated. The interpreter treats the sides as
    // commutative (as CEL does), which is also what the live invitation flow needs. These are the decisions the emulator must confirm.
    t.diagnostic(`${dependent.length} of ${decided.length} decisions depend on the commutative error semantics`);
    const lists = dependent.filter((id) => / list /.test(id)).length;
    assert.ok(
      dependent.length - lists <= 2,
      `unexpected semantic dependence outside list queries: ${dependent.join(', ')}`,
    );
  });

  test(`${suite.name}: the table is a sound script for the SDK`, () => {
    for (const { c, r } of decided) {
      assert.ok(!r.notFound, `${c.id}: update of a document that is not in the seed (NOT_FOUND, not a rules decision)`);
      if (c.op === 'create')
        assert.ok(
          !(c.path in suite.world.seed),
          `${c.id}: create on a document that exists (set() would be an update)`,
        );
    }
  });

  test(`${suite.name}: no decision needs more document reads than Firestore allows`, (t) => {
    let most = 0;
    for (const { c, r } of decided) {
      const limit = c.op === 'batch' ? ACCESS_CALL_LIMIT.batch : ACCESS_CALL_LIMIT.single;
      assert.ok(r.calls <= limit, `${c.id}: ${r.calls} get()/exists() calls (limit ${limit})`);
      for (const d of r.detail) assert.ok(!d.overLimit, c.id);
      most = Math.max(most, r.calls);
    }
    t.diagnostic(`most get()/exists()/getAfter() calls in one request: ${most} (limit ${ACCESS_CALL_LIMIT.single})`);
  });

  test(`${suite.name}: every allow statement and every condition in it is exercised`, () => {
    const problems = [];
    for (const s of coverage(text, suite.cases, suite.world).values()) {
      if (s.evaluated === 0) problems.push(`${s.id} [${s.methods}] is never evaluated`);
      if (!s.denyAll && s.allowed === 0) problems.push(`${s.id} [${s.methods}] never allows anything in the table`);
      if (s.refused === 0) problems.push(`${s.id} [${s.methods}] never refuses anything in the table`);
      s.decisive.forEach((n, i) => {
        if (n === 0 && !s.denyAll)
          problems.push(
            `${s.id} [${s.methods}]: the condition \`${s.operands[i]}\` never refuses a request on its own`,
          );
      });
    }
    assert.deepEqual(problems, []);
  });
}
