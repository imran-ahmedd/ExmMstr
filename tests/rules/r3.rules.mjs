// The PREPARED tightened rules (firestore.rules.r3, migration step R3) against the Firestore EMULATOR.
//
//   npm run test:rules:r3:emulator     (starts the emulator, runs this file, stops it)
//
// The cases are today's table plus the deliberate differences (tests/rules/lib/r3.mjs); what R3 changes, why, and the order in which it
// may be deployed: docs/phase-2/04-RULES-R3.md. The CI job that runs this is ADVISORY until R3 is deployed: it must be green (and a
// first run must have been read case by case) before anybody deploys firestore.rules.r3.
//
// STATUS: written without access to the emulator, so this file has not been executed yet. tests/rules-offline.test.mjs decided every one
// of these cases with the offline interpreter. The decisions that interpreter could only approximate, and that this run settles:
//   1. an error on one side of && / || (a missing field, a missing document) is treated as commutative, as in CEL
//   2. `list` queries are judged as if every document of the result had the queried fields
// The two points together affect a few dozen cases, printed by `node --test tests/rules-offline.test.mjs` as a diagnostic.
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import { registerRulesSuite } from './lib/emulator.mjs';
import { R3_ACTORS, R3_SEED, buildR3Cases } from './lib/r3.mjs';

registerRulesSuite({
  what: 'rules R3',
  rulesFile: 'firestore.rules.r3',
  cases: buildR3Cases(),
  seed: R3_SEED,
  actors: R3_ACTORS,
  // the emulator's Firestore (from @firebase/rules-unit-testing) is the compat SDK: its sentinels come from the compat namespace
  sdk: {
    serverTimestamp: () => firebase.firestore.FieldValue.serverTimestamp(),
    timestampFromMillis: (ms) => firebase.firestore.Timestamp.fromMillis(ms),
  },
});
