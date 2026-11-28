// What the paper list asks Firestore for. This file has no Firebase import on purpose, so tests/legacy-paper-list.test.mjs can run it in Node.
//
// The security rules decide what a person MAY read; the filters below decide which queries the app sends, and every one of them has to be
// a query the read rule provably allows (a list query is refused as a whole if it could return a paper the person may not read).
// They mirror the paper read rule in firestore.rules; tests/rules cover the rule itself.
import { PAPER_FULL_ACCESS, PUBLISHED_STATUSES } from '../constants/roles.js';

// The old fixed ceiling, still the default. A free Firestore project has 50,000 reads a day for ALL its users, so a page that needs six
// papers must not read three hundred (see listPapers' `max`).
export const PAPER_LIST_LIMIT = 300;

export function paperLimit(max) {
  const n = Math.floor(Number(max));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, PAPER_LIST_LIMIT) : PAPER_LIST_LIMIT;
}

// One entry per query; each is a list of [field, operator, value] filters. The institution filter is added by the caller.
export function paperListFilters({ role, uid }) {
  if (PAPER_FULL_ACCESS.includes(role)) return [[]];
  if (role === 'teacher') return [[['createdBy', '==', uid]], [['status', 'in', PUBLISHED_STATUSES]]];
  return [[['status', 'in', PUBLISHED_STATUSES]]];
}

// Different queries can return the same paper (a teacher's own published paper matches both): keep one, newest first.
// Each query returns its newest `n` papers, and the newest `n` of the union are always among those, so asking each query for only `n`
// loses nothing (tests/legacy-paper-list.test.mjs proves it for every role against a simulation of the queries).
export function mergePaperLists(lists, millis) {
  const seen = new Set();
  return lists
    .flat()
    .filter((p) => (seen.has(p.id) ? false : seen.add(p.id)))
    .sort((a, b) => millis(b.updatedAt) - millis(a.updatedAt));
}
