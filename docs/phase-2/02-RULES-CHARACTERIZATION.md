# Firestore rules: characterization suite

**Status: written, verified offline, NOT yet executed on the emulator.** It was authored in a sandbox where the Firestore emulator program
could not be downloaded (`storage.googleapis.com` was blocked). The `rules` job in `.github/workflows/ci.yml` runs it on every push; the
first run may show a wrong expectation or fixture. Judge each failing case against `firestore.rules` before changing either side.

## What it is

A table of roughly 700 cases that records what the **current** `firestore.rules` allow or deny, for 13 kinds of caller (signed out,
signed in without membership, each of the 8 institution roles, a second teacher, an administrator of another institution, a super admin,
a verified and an unverified invitee) against every collection and operation. It is a safety net: work packages R1-R3 will tighten the
rules, and every behaviour change must then show up here as a reviewed edit, never as a surprise.

| File | Role |
| --- | --- |
| `tests/rules/lib/fixtures.mjs` | the callers and the documents that exist before every case (pure data) |
| `tests/rules/lib/cases.mjs` | generates the cases. Expectations come from the permission matrix (`src/shared/permissions`) plus the non-list rules (ownership, paper status transitions, field guards) |
| `tests/rules/characterization.rules.mjs` | runs the cases on the emulator through `@firebase/rules-unit-testing`; one test per collection group, failures listed together |
| `tests/rules-harness.test.mjs` | **offline** checks, part of `npm test` |

## What the offline checks guarantee (they run everywhere)

- the case list is consistent (unique ids, valid paths, creates hit new documents, updates/deletes hit seeded ones, nothing `undefined`);
- **every `allow` statement in `firestore.rules` is exercised** with at least one allowed and one denied case (a new rule without cases fails
  `npm test`; so does a removed one);
- for the pure role-list rules (`canViewQuestions`, `canEditKeys`, ...), the generated expectations **equal the role lists written in
  `firestore.rules` itself**, read from the file, not from the matrix;
- a misspelt permission name in the generator throws instead of silently turning an ALLOW into a DENY.

These were proven to fail by changing a role list, adding an uncovered rule block and removing a block.

## Running it

```bash
npm run test:rules:emulator      # needs Java 21+ and the firebase CLI; starts the emulator, runs the cases, stops it
```

In CI the `rules` job does the same with a pinned `firebase-tools` and a cached emulator download. Without the emulator,
`npm run test:rules` skips with an explanation (and **fails** when `CI` is set, so a broken job can never pass silently).

## Reading a failure

```
rules: questionPapers
  questionPapers / update: review -> approved / editor
    expected DENY for update questionPapers/p_review
    <what the SDK said>
```

Open `firestore.rules`, find the rule and decide: is the expectation wrong (fix `cases.mjs`), or did the rules change behaviour
(that is exactly what this suite is for)?

## Known weaknesses of the current rules (tagged `weakness` in the cases)

| Tag | Weakness | Fixed by |
| --- | --- | --- |
| R1 | Any signed-in user can create any number of institutions, and the creator bootstrap batch is unmetered | server API for institution creation + rules that deny the client write |
| R2 | Questions and papers are created straight from the browser: no plan limit, no usage metering | server APIs for quota-consuming creates |
| R3 | Activity logs are written by the browser and can be forged or skipped | server-side audit writer |

Also worth knowing (not tagged, reasoned from the rules): `systemSettings` are readable by every signed-in user; `users/{uid}` accepts any
fields from its owner; a super admin cannot read tenant data through the rules (no membership), which is intended for now; reading a document
that does not exist is denied (permission, not "not found") wherever the rule reads `resource.data`.

## Query (`list`) cases

Firestore evaluates a `list` rule against the **query**, not against each document. A few cases (`questionBank`, `classes`,
`memberships`, `paperTemplates`, `questionPapers`) record what the app's usual `where('institutionId', '==', …)` queries get. The paper
case predicts that only roles that can read every paper may list them; confirm this on the first emulator run.
