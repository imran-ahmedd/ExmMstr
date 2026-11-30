# Firestore rules, step R3: the prepared tightened set

**Status: prepared, checked by an offline interpreter, NOT run on the Firestore emulator, NOT deployed.**
`firebase.json` still deploys `firestore.rules` (today's rules). The candidate is `firestore.rules.r3`; nothing may deploy it before the
checklist in "Deploying it" is done. This document says what R3 changes, why, what has been verified and what has not.

## Where R3 sits in the migration

| Step | What | State |
| --- | --- | --- |
| R1 | Server APIs exist (`POST /api/institutions`, `/questions`, `/papers`, `/invitations/accept`); the browser can send its creates to them behind `NEXT_PUBLIC_USE_SERVER_WRITES`, **off by default**. Rules unchanged. | built and tested (WP 2.6a-e) |
| R2 | The switch is turned on in the build people load. | **not done** (needs a hosting platform that runs the server, decision D3) |
| R3 | The rules stop accepting the same writes straight from the browser. | **prepared here** |

Until R3 is deployed, a modified browser can still write directly: the server limits are real for the app, not yet for an attacker. R3 is what
turns "the app asks the server" into "only the server can".

## The files

| File | What it is |
| --- | --- |
| `firestore.rules.r3` | the candidate, **generated**, never edited by hand (`npm run rules:r3` rewrites it, `npm run rules:r3:check` fails when it is stale) |
| `scripts/rules-r3.mjs` | the list of edits (each with an id, a kind and the exact text it replaces) and the generator. The lists of paid layouts, paid plans, activity actions and profile fields come from `src/shared`, so they cannot drift |
| `tests/rules/lib/r3.mjs` | the R3 case table: today's table (`cases.mjs`) plus the deliberate differences (`R3_OVERRIDES`, each with a reason) and about 60 extra scenarios |
| `tests/rules/r3.rules.mjs` | runs that table on the emulator (`npm run test:rules:r3:emulator`) |
| `tests/rules-r3.test.mjs` | offline: the checks below that make the candidate trustworthy |

Because the candidate is "today's rules plus edits", the diff `diff firestore.rules firestore.rules.r3` is the whole review.

## What changes

Every edit is one of: **deny** (the statement becomes `if false`), **and** (today's condition is kept, conditions are added), **narrow**
(an accepted set shrinks), **add**/**remove** (helper functions and comments). Nothing is loosened.

| Collection / operation | Today | R3 | Browser path afterwards |
| --- | --- | --- | --- |
| `institutions` create | any signed-in user, any number | **denied** | `POST /api/institutions` (per-account cap with its `accountUsage/{uid}` lock document, usage counters, audit entry) |
| `memberships` create | creator bootstrap batch, or accepting an invitation | **denied** (the two helper functions are removed) | created by the same two server endpoints; the member limit of the plan is enforced in `POST /api/invitations/accept` |
| `memberships` update | an admin changes `role` to any value | `role` must be one of the 8 roles | unchanged otherwise |
| `invitations` update (the invited person) | status to `accepted` or `declined` | `declined` only | accepting is `POST /api/invitations/accept` |
| `questionBank` create | any role that may write questions | **denied** | `POST /api/questions` (up to 50 per request) |
| `questionPapers` create | any role that may write papers | **denied** | `POST /api/papers` |
| `questionPapers` update | the status machine and ownership rules | same, **plus**: a paid layout (board, university, coaching, madrasa, training) cannot be put on a paper by an institution on the free plan; an unchanged layout is never refused; a paper with no design is not affected | unchanged |
| `users` create | any fields, any status | exactly the 7 fields the app writes, `status == 'active'` | unchanged (a blocked or suspended profile cannot be self-created) |
| `users` update | any field except `uid` | only `displayName`, `photoURL`, `prefs`, `updatedAt` (a blocked person cannot un-block themselves) | unchanged |
| `activityLogs` create | any member, any content | only the 5 fields the app writes, an `action` from the list, `meta` a map of at most 10 keys, `createdAt` equal to the server's time | unchanged. The feed stays a convenience; the evidence is `auditLogs`, server-only |
| `questionBank/*/history` create | admins/writers of **any** institution | the document must carry the institution of the question it is written under, and that question must exist | unchanged |
| `questionPapers/*/versions` create | same | same, for the paper | unchanged |

## A finding the tables produced

Both subcollection rules checked the role in the institution written **in the new document**, never the institution of the question or paper
it sits under. The administrator of institution B could therefore plant documents inside institution A's question or paper
(`questionBank/{A's question}/history/x` with `institutionId: B`). Nobody could read the planted document (reads check the claimed
institution against the parent), so it is pollution rather than disclosure, but it is a tenant-isolation hole and a free way to store data in
somebody else's tree. R3 closes it with one `get()` of the parent; `tests/rules/lib/cases.mjs` records it as a `weakness` of today's rules.

## What has been verified, and how

| Claim | Evidence | Where it runs |
| --- | --- | --- |
| The committed candidate is what the generator makes from today's rules | byte comparison | `npm test` (and `npm run rules:r3:check`) |
| Each edit is of the kind it says | the syntax trees before and after each edit, one edit at a time: "deny" changes exactly one statement to `false`; "and" keeps every old condition, in order, and adds; "narrow" shrinks one `in [..]` list; "add"/"remove" change no statement; a removed helper is called nowhere | `npm test` |
| R3 **only tightens** | (1) for all 2,202 cases of the R3 table, R3 allows nothing today's rules deny; (2) the same for 13,116 seeded random variations of those cases (other callers, other data); (3) the check is shown to fail on a candidate that was loosened on purpose | `npm test` |
| The table says what R3 does | every difference from today's table is an ALLOW that became DENY, has a reason, and matches a scenario; every `weakness` of today's rules is fixed by R3 or admitted below | `npm test` |
| The table decides the way the rules text does | an independent interpreter of the rules language (`tests/rules/lib/rules-eval.mjs`, 16 unit tests of its own) decides every case, today's 1,974 and R3's 2,202, the same way the table expects | `npm test` |
| Every statement and every condition in it is the reason for at least one refusal | coverage by "decisive operand" over both rule files | `npm test` |
| The table is sharp | **mutation analysis**: every condition of both rule files is weakened one at a time (an operand dropped, `==` flipped, a role removed from a list, ...) and the table must notice. 448 of 457 mutants of today's rules and 463 of 475 of R3 are killed; the survivors are listed with the reason each cannot differ in `tests/rules/lib/equivalent-mutants.mjs`, and the list must stay exact in both directions | `npm run rules:mutation` (about 40 s; a CI step) |
| The server-only collections stay closed | `auditLogs`, `usage` and `accountUsage` have no rule in either file; the R3 table has 16 cases for each (read, create, change, delete, for a signed-out visitor, an outsider, an institution admin and a super admin), plus one for a member lifting their institution's `usage` counter. All are refusals. Adding a server-only collection means adding it to that list | `npm test` (the emulator run repeats them) |
| The shapes R3 demands are the shapes the app writes | the keys of `ensureUserDoc`, `updateUserProfile`, `savePrefs` and `logActivity` are read from the app's source and compared; every action the app logs is on the list | `npm test` |
| No rule needs more document reads than Firestore allows | the largest decision uses 3 `get()`/`exists()` calls (limit 10, 20 in a batch) | `npm test` |

## What has NOT been verified

1. **Nothing here has run on the real Firestore rules engine.** The emulator program could not be downloaded where this was written. The
   decisions come from an interpreter I wrote, which agrees with the table, which was derived from the permission matrix, not from the rules
   text. That is strong evidence against a typo in the rules and weak evidence against a misunderstanding of the language. The CI job
   `Firestore rules R3 candidate (emulator, advisory)` runs the table on the emulator at the first push; **read its first result case by
   case before trusting anything in this document**.
2. Two semantics are the interpreter's assumptions, not facts:
   - an error on one side of `&&` / `||` (a field that does not exist, a document that does not exist) is treated as commutative, as in the
     language CEL that Firestore's is modelled on: `true || error` is true. The documentation does not say. The live invitation flow works only
     under this reading, which is some evidence.
   - a `list` query is judged as if every document it can return had the queried fields.
   14 of the 2,202 R3 decisions (15 of today's 1,974) change under the strict left-to-right reading, mostly `list` queries and the invited
   person's decline. `node --test tests/rules-offline.test.mjs` prints the count; these are the cases to look at first if the emulator disagrees.
3. The mutation survivor on `paidLayoutBlocked` (`hasLayout(o)`) is only visible under the strict reading: another reason to read the first
   emulator run.
4. No real signed-in flow has been run against real Firebase from here (no network to Firebase).

## What R3 does not fix

- **The activity feed is still written by the browser.** A member can add an entry of the allowed shape that did not happen (for example
  `paper.published` for a paper that was not published). The server's `auditLogs` are the evidence; the feed is for display.
- **Individual design settings are not priced.** The gate checks the layout id (what the plans sell). Anyone can save a custom layout
  with the settings of a paid one. Pricing individual settings needs the server to render or to validate designs (a later phase).
- **Plans that are not in the generated list count as free** until `npm run rules:r3` is run again. Plans become dynamic in Phase 4
  (Firestore `plans`): at that point the gate must move to the server, or the list must be regenerated on every plan change.
- Accepting an invitation does not check that the person who invited is still an administrator, and invitations do not expire.
- **Deletes stay in the browser.** R3 stops direct creates, not deletes: a member with the right role can still delete questions, papers and memberships from a modified
  browser, exactly as the app does. The plan counters can therefore only be too **high** (a deleted document is not subtracted); the server recounts the real documents before it
  ever refuses ([`03-SERVER-FOUNDATION.md`](03-SERVER-FOUNDATION.md), section 7), so nobody is refused for room they have. A server-side delete belongs to a later step.
- Exports are generated in the browser: the monthly export limit cannot be enforced by rules or by the server.
- AI keys are still browser-held until decision D5 (vault) is made.
- `systemSettings` are readable by every signed-in user. `users/{uid}` is readable by its owner and by super admins; the `email` field
  in it is informational (invitations and sessions use the verified token email, never this field).

## Deploying it

**Do not deploy before every step is done. Never deploy rules or indexes to production before the emulator run and a staging run.**

1. **The Firebase project is EXAM MASTER's own.** If `tvexam` is shared with another app (the project notes say it is linked to
   TechVerseCourse), do **not** deploy R3 to it: the `users` allow-list, the `activityLogs` shape and the denied creates would break any
   other app that writes those collections. Create a dedicated project or review every writer first.
2. **R2 is done**: the server is deployed on a platform that runs it (D3), the Admin credentials are set, the session endpoints work, and
   the build people load has `NEXT_PUBLIC_USE_SERVER_WRITES=true`.
3. **Old clients are gone.** A browser that cached the build from before R2 still writes directly, and R3 would refuse it. Bump
   `NEXT_PUBLIC_BUILD_ID`, let the service worker replace the cache, and wait a reasonable time. A check: documents created in the last days
   in `institutions`, `questionBank` and `questionPapers` should each have a matching server `auditLogs` entry.
4. **The emulator job is green on R3**, and its first run was read case by case (see "What has NOT been verified").
5. **Staging**: deploy `firestore.rules.r3` to a staging Firebase project (create one, free), run the signed-in checklist by hand: sign up,
   create an institution, invite and accept, create questions (one, bulk import), create and edit a paper, change a layout on the free
   plan (must fail with a clear message) and on a paid plan, change a role, decline an invitation, export, open the activity feed.
6. **Production**: put the content of `firestore.rules.r3` into `firestore.rules` **in a commit** (so the repository shows what is
   deployed; do not point `firebase.json` at the candidate), then `npm run deploy:firestore`.
7. **Watch** the first hours for `permission-denied` in the browser console of a test account and in user reports.

## Rolling back

Redeploy the previous `firestore.rules` (revert the commit, `npm run deploy:firestore`), or restore the previous release from the Firebase
console (Firestore, Rules, history). Rolling back is safe at any time: the server endpoints use the Admin SDK and do not depend on the
rules, so a client with the switch on keeps working under either set.

## Changing R3 later

Edit `scripts/rules-r3.mjs` (never the generated file), run `npm run rules:r3`, then `npm test` and `npm run rules:mutation`. A new rule
without a case fails the coverage test; a weakened condition the table cannot see fails the mutation analysis; a loosening fails the
"only tightens" checks. Add the case first and watch the check fail for the right reason.
