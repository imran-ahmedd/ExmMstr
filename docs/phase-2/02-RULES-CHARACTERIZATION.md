# Firestore rules: characterization suite and the offline rules checker

**Status: written, decided offline by an independent interpreter, NOT yet executed on the emulator.** It was authored in a sandbox where the
Firestore emulator program could not be downloaded (`storage.googleapis.com` was blocked, and was never worked around). The `rules` job in
`.github/workflows/ci.yml` runs the table on the emulator on every push; the first run may show a wrong expectation or fixture. Judge each
failing case against `firestore.rules` before changing either side.

## What it is

A table of about 1,970 cases that records what the **current** `firestore.rules` allow or deny, for 16 kinds of caller (signed out, signed in
without membership, each of the 8 institution roles, a second teacher, a member whose role is not one of the eight, an administrator of
another institution, a super admin, a verified and an unverified invitee) against every collection and operation, including the queries the
app really runs (`loadMemberships`, `listMyInvitations`, `listInvitations`). It is a safety net: step R3 tightens the rules
([`04-RULES-R3.md`](04-RULES-R3.md)) and every behaviour change must show up here as a reviewed edit, never as a surprise.

| File | Role |
| --- | --- |
| `tests/rules/lib/fixtures.mjs` | the callers and the documents that exist before every case (pure data) |
| `tests/rules/lib/cases.mjs` | generates the cases. Expectations come from the permission matrix (`src/shared/permissions`) plus the non-list rules (ownership, paper status transitions, field guards), **not from the rules text** |
| `tests/rules/lib/emulator.mjs` | the emulator runner: one test per collection group, failures listed together |
| `tests/rules/characterization.rules.mjs` | today's table on the emulator (`npm run test:rules:emulator`, blocking CI job) |
| `tests/rules/r3.rules.mjs`, `tests/rules/lib/r3.mjs` | the R3 candidate's table and runner (advisory CI job) |
| `tests/rules/lib/rules-eval.mjs` | **the offline interpreter** of the rules language (see below) |
| `tests/rules/lib/offline.mjs`, `suites.mjs` | feed a table to the interpreter; the two rule files with their tables |
| `tests/rules/lib/mutation.mjs`, `equivalent-mutants.mjs`, `scripts/rules-mutation.mjs` | the mutation analysis and the list of mutants that cannot differ |

## The offline checker

The emulator is the final authority, but it needs Java and a download. `tests/rules/lib/rules-eval.mjs` interprets the part of the rules
language these files use: `match` nesting and wildcards, `function`, `let`, `allow` with `read`/`write` and their parts, the operators with
their precedence, `in`, `is`, `Map.get/keys/size/diff`, `MapDiff.affectedKeys()`, `Set.hasOnly/hasAll/hasAny`, string methods,
path literals with `$()`, `get/exists/getAfter/existsAfter`, `request.time` and `serverTimestamp()`. It mirrors the SDK as the runner
uses it (`doc.set` of an absent document is a create, `doc.update` merges dotted paths and fails on a missing document, `batch.set` is
all-or-nothing and `getAfter` sees the batch), and it counts document reads against Firestore's limits (10, or 20 in a batch).

What an unknown construct does: a method that exists nowhere, an unknown function or a name that is not defined **stops the run** with
`RulesUnsupported` (never a silent deny); a known method on the wrong type is a rules error, which denies, as in Firestore.

**Two points are assumptions, not facts** (the documentation does not settle them; the emulator run does):
an error on one side of `&&` / `||` is treated as commutative, as in CEL (`true || error` is true), and a `list` query is judged as if
every document of the result had the queried fields. A strict left-to-right mode exists; the decisions that differ under it are counted and
printed by `node --test tests/rules-offline.test.mjs` (15 of 1,974 for today's rules, mostly queries and the invited person's
accept/decline). They are the cases to read first if the emulator disagrees.

## What `npm test` guarantees offline (everywhere, no emulator)

- the case list is consistent (unique ids, valid paths, creates hit absent documents, updates and deletes hit seeded ones, nothing `undefined`) and is a sound script for the SDK;
- the interpreter decides **every case as the table expects**, for today's rules and for the R3 candidate (`tests/rules-offline.test.mjs`);
- the answer does not depend on lazy versus eager evaluation of `let` and arguments;
- no decision needs more document reads than Firestore allows (the largest uses 3);
- **every `allow` statement is exercised**, with an allowed and a denied case, and **every top-level condition inside it is the first
  failing condition of at least one refused request** ("decisive"), so a condition that never matters is reported;
- for the pure role-list rules, the generated expectations equal the role lists written in `firestore.rules` (`tests/rules-harness.test.mjs`);
- the interpreter itself behaves (`tests/rules-eval.test.mjs`: operators, precedence, errors, diff, get-limits, syntax errors with line numbers).

## Mutation analysis: is the table sharp?

`npm run rules:mutation` (about 40 seconds, a CI step) weakens every condition of both rule files one at a time (an operand of `&&` or an
alternative of `||` dropped, a `!` dropped, `==` turned into `!=`, a bound relaxed, a role removed from a list, a type check skipped) and runs the
table against the result. A mutant that every case still agrees with is a **survivor**: either the condition cannot matter, or a case is missing.
448 of 457 mutants of today's rules and 463 of 475 of R3's are killed. Every survivor is explained in `tests/rules/lib/equivalent-mutants.mjs`
(for example: "`canPublishPapers(r)` adds no role that `canReviewPapers(r)` does not already admit"), and that list must stay **exact in both
directions**: an unexplained survivor fails the run, and so does an explained one that a case now kills.

The analysis refuses to start when the real rules disagree with the table (a wrong case would "kill" every mutant). Its own tests
(`tests/rules-mutation.test.mjs`) run it on a toy rule file whose answers are known.

It found real gaps in the first version of the table: a demoted author who still owns a document, invented paper statuses, an invitation
that was already answered, items that claim another institution than their paper, the app's own list queries, and a member with an unknown role.

## Running it

```bash
npm test                         # everything offline, including the interpreter and the R3 checks
npm run rules:mutation           # the mutation analysis
npm run test:rules:emulator      # needs Java 21+ and the firebase CLI; starts the emulator, runs the table, stops it
npm run test:rules:r3:emulator   # the same for the R3 candidate
```

In CI the `rules` job runs the first with a pinned `firebase-tools` and a cached emulator download (blocking), and `rules-r3` runs the second
(advisory). Without the emulator, `npm run test:rules` skips with an explanation and **fails** when `CI` is set, so a broken job can never pass silently.

## Reading a failure

```
rules: questionPapers
  questionPapers / update: review -> approved / editor
    expected DENY for update questionPapers/p_review
    <what the SDK said>
```

Open `firestore.rules`, find the rule and decide: is the expectation wrong (fix `cases.mjs`), or did the rules change behaviour (that is
exactly what this suite is for)? If the offline run agreed with the table and the emulator does not, the cause is one of the two assumptions
above or a difference between the interpreter and the real engine: fix the interpreter too, and say so in the commit.

## Known weaknesses of the current rules (tagged `weakness` in the cases)

| Tag | Weakness | Fixed by |
| --- | --- | --- |
| R1 | Any signed-in user can create any number of institutions (even with a 2-character name), and the creator bootstrap batch is unmetered | `POST /api/institutions` + R3 denies the client write |
| R2 | Questions and papers are created straight from the browser: no plan limit, no usage metering | `POST /api/questions`, `/api/papers` + R3 denies the client write |
| R3 | Activity logs are written by the browser and can be forged or skipped | R3 limits them to the app's own shape; the server's `auditLogs` are the evidence; **remains** |
| R3 | History and version documents can be planted in **another institution's** question or paper, and under documents that do not exist (found by the mutation analysis) | R3 checks the parent |

Also true of the current rules (reasoned, and covered by cases): `systemSettings` are readable by every signed-in user; `users/{uid}` accepts
any fields and any status from its owner (R3 narrows both); an administrator may set a member's role to any value, not only the 8 roles (R3
narrows it); a super admin cannot read tenant data through the rules (no membership), which is intended for now; reading a document that does
not exist is denied (permission, not "not found") wherever the rule reads `resource.data`.

## Query (`list`) cases

Firestore evaluates a `list` rule against the **query**, not against each document. The table records what the app's real queries get
(`where('uid','==',me)` on memberships; `where('email','==',mine)` and `where('status','==','pending')` on invitations; the
`institutionId` queries on questions, papers, classes, templates and members). The paper case predicts that only roles that can read every
paper may list them. Confirm these on the first emulator run: this is where the interpreter's approximation is weakest.
