// Characterization of the CURRENT firestore.rules against the Firestore EMULATOR.
//
//   npm run test:rules:emulator     (starts the emulator, runs this file, stops it)
//
// What it is, how to read a failure and what the known weaknesses are: docs/phase-2/02-RULES-CHARACTERIZATION.md.
// The cases come from tests/rules/lib/cases.mjs; the runner is shared with the R3 candidate (tests/rules/lib/emulator.mjs).
// The offline checks of the generator are in tests/rules-harness.test.mjs, the offline decisions in tests/rules-offline.test.mjs.
//
// STATUS: written without access to the emulator (its download host was blocked in the sandbox where this was authored), so this file
// has not been executed yet. The first run in CI may expose a mistake in an expectation or a fixture; judge every failing case
// against firestore.rules before changing either side.
import { buildCases } from './lib/cases.mjs';
import { registerRulesSuite } from './lib/emulator.mjs';
import { ACTORS, SEED } from './lib/fixtures.mjs';

registerRulesSuite({
  what: 'rules',
  rulesFile: 'firestore.rules',
  cases: buildCases(),
  seed: SEED,
  actors: ACTORS,
});
