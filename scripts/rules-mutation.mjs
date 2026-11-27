#!/usr/bin/env node
// Mutation analysis of the Firestore rules: weakens every condition one at a time and checks that the case table notices.
//
//   node scripts/rules-mutation.mjs                run both rule files          (npm run rules:mutation)
//   node scripts/rules-mutation.mjs r3             only firestore.rules.r3      (ids: base, r3)
//   node scripts/rules-mutation.mjs --list         also print every survivor, explained or not
//
// Exit code 1 when a mutant survives that tests/rules/lib/equivalent-mutants.mjs does not explain, or when an explained one is killed
// now (the list must stay exact). What this proves and what it does not: docs/phase-2/02-RULES-CHARACTERIZATION.md. It decides with the
// offline interpreter, so it needs neither the emulator nor the network.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRules } from '../tests/rules/lib/rules-eval.mjs';
import { analyse, compareWithEquivalents, describeSite } from '../tests/rules/lib/mutation.mjs';
import { EQUIVALENT_MUTANTS } from '../tests/rules/lib/equivalent-mutants.mjs';
import { SUITES } from '../tests/rules/lib/suites.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wanted = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const list = process.argv.includes('--list');
const unknown = wanted.filter((id) => !SUITES.some((s) => s.id === id));
if (unknown.length) {
  console.error(`unknown suite(s): ${unknown.join(', ')} (known: ${SUITES.map((s) => s.id).join(', ')})`);
  process.exit(2);
}

let failed = false;
for (const suite of SUITES.filter((s) => !wanted.length || wanted.includes(s.id))) {
  const started = Date.now();
  const blocks = parseRules(readFileSync(path.join(ROOT, suite.file), 'utf8'));
  const cases = suite.buildCases();
  const { total, killed, crashed, survivors } = analyse(blocks, cases, suite.world);
  const { unexpected, stale } = compareWithEquivalents(survivors, EQUIVALENT_MUTANTS, suite.id);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `${suite.file}: ${killed} of ${total} mutants killed by ${cases.length} cases (${seconds}s); ` +
      `${survivors.length - unexpected.length} survive for a documented reason, ${unexpected.length} unexplained, ${stale.length} stale` +
      (crashed ? ` (${crashed} killed because the interpreter could not decide a case)` : ''),
  );
  if (list) for (const s of survivors) console.log(`    survivor: ${describeSite(s)}`);
  for (const line of unexpected)
    console.error(
      `  UNEXPLAINED  ${line}\n    the table has no case that tells this weaker rule from the real one: add one, or explain it`,
    );
  for (const line of stale)
    console.error(
      `  STALE        ${line}\n    equivalent-mutants.mjs lists a mutant that is not (or no longer) a survivor: remove the entry`,
    );
  if (unexpected.length || stale.length) failed = true;
}
process.exit(failed ? 1 : 0);
