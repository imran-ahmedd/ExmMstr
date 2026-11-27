// The two rule files that are checked offline, each with its case table and the world (seed documents and cast) the table assumes.
// Shared by tests/rules-offline.test.mjs (decisions, coverage) and scripts/rules-mutation.mjs (mutation analysis).
import { buildCases } from './cases.mjs';
import { ACTORS, SEED } from './fixtures.mjs';
import { R3_ACTORS, R3_SEED, buildR3Cases } from './r3.mjs';

export const SUITES = [
  {
    id: 'base',
    name: "today's rules",
    file: 'firestore.rules',
    buildCases: () => buildCases(),
    world: { seed: SEED, actors: ACTORS },
  },
  {
    id: 'r3',
    name: 'R3 rules',
    file: 'firestore.rules.r3',
    buildCases: () => buildR3Cases(),
    world: { seed: R3_SEED, actors: R3_ACTORS },
  },
];
