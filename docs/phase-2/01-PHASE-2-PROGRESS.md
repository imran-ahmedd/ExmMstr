# Phase 2 — Progress report

2026-11-30 · branch `phase-2b` · 24 commits after the tag `phase-2a` · every number below comes from a run made on the committed code on that day.

## In one paragraph

Phase 2 is **built and verified as far as this workspace allows. It is not accepted.** The code of every work package except two deliberately deferred ones is written and committed, and it passes 506 unit tests, 35 browser tests, 11 tests against the real Firebase Admin SDK (on the Auth emulator) and an offline analysis of the security rules. What has **never** happened is anything that needs a real Firebase project, the Firestore emulator, a hosting platform or a real Cloudinary account: none of them was reachable from here. The master prompt says a feature is not complete until its main workflow has worked, so four lines of the exit gate are open and the migration stops before step R2. Nothing was pushed, deployed or changed in the `tvexam` project, and no production data was touched.

What you need to do next is in [`../HANDOFF.md`](../HANDOFF.md).

## Work packages

| WP | What | State | What exists | What is open |
| --- | --- | --- | --- | --- |
| 2.1 | Hygiene, CI, rules harness | **Done, one gap** | `npm ci` lockfile; ESLint 10 (layering rules, the Firebase Storage ban, one door to zod; at most 9 warnings, all in old code); Prettier; audit gate with reviewed exceptions; policy tests (no Firebase Storage, no secrets in git, `.env.example` clean); Dependabot; CI workflow with 5 jobs; the rules characterization suite (1,974 cases) | **CI has never run on GitHub** (nothing was pushed). The two emulator jobs are the first real run of the rules: read them case by case |
| 2.2 | Next.js shell, legacy bridge, parity suite | **Done** | Next.js 16.4.6 renders the old app (moved to `src/legacy`) through one catch-all route; the Vite build still builds and stays as the rollback and the GitHub Pages deploy; one env adapter for both; service worker hardened; a browser suite runs the same screens on both builds | Signed-out screens only. Signed-in parity is a manual checklist ([`HANDOFF.md`](../HANDOFF.md)) |
| 2.3 | Server foundation | **Done** | Admin SDK wrapper (auth and Firestore only); `defineRoute` (request id, CSRF, rate limits, session, strict body, JSON errors, logs); `/api/health`, `/api/csp-report`, JSON 404; security headers; CSP in **report-only** mode; audit entries; in-memory rate limiter | Never run on a host. The limiter is per process, so weak on serverless ([`03`](03-SERVER-FOUNDATION.md) section 9) |
| 2.4 | `src/shared` | **Done** | tenant and platform permissions, plans and entitlements, the 50-template matrix, request schemas (zod 4), activity actions; drift tests tie the rules helpers, the Cloud Function constants and the plan seed to it | The old app's own constants are still a copy (guarded by tests, not yet re-exported) |
| 2.5 | Authentication | **Done in code** | `/api/session` (create, read, sign out this device or all devices); e-mail must be verified and `users/{uid}.status` active; revocation checked on every request; 11 tests on the real Admin SDK found and fixed two bugs | No re-authentication dialog in the old app yet (needed before R2); TOTP is built but not wired; no login history or lockout |
| 2.6 | Migration, chokepoint, rules | **R1 done · R2 not done · R3 prepared** | `POST /api/institutions` (cap per account, with a lock document of its own), `/questions`, `/papers` (layout gate), `/invitations/accept`; each is one transaction: limit, data, counters, audit entry; the first server write counts the real documents (the additive migration M4: nothing is rewritten); the browser switch `NEXT_PUBLIC_USE_SERVER_WRITES` is **off** by default; `firestore.rules.r3` is generated, checked offline and **not deployed** | R2 needs a host that runs the server (D3). R3 needs the emulator, a staging project and a Firebase project of EXAM MASTER's own (S-01) |
| 2.7 | Storage abstraction | **Skeleton done** | provider contract, key scheme, Cloudinary signed-upload tickets, `POST /api/uploads` (logo, avatar, question image), settings; nothing uses Firebase Storage | No upload to a real Cloudinary account was made; not wired into the app; Phase 6 must verify what actually arrives |
| 2.8 | UI foundation (shadcn base, tokens, i18n infrastructure) | **Deferred** | none, on purpose | Tailwind's base reset and shadcn's CSS variables would restyle the old screens that live in the same page. Do it with the first ported screen (Phase 3), where the difference can be seen and compared |
| 2.9 | Read efficiency | **2.9a done · 2.9b deferred** | the dashboard asks Firestore for 6 papers instead of up to 300; paper-list queries are filtered by role and bounded; the free-quota message (Part A) | Search and "load more" for the library and the question bank change what people see and need a real Firestore (indexes, cursors) to check. The library still shows the newest 300 papers (as before) |
| — | Backup engine | **Engine only** | encrypted, checksummed export, verify and guarded restore; tamper and truncation tests; the restore drill passes on a local directory | No Firestore source or sink, nothing imports it, no schedule: **no real backup can be made yet** |

## The exit gate

| Gate | State | Evidence, or what is missing |
| --- | --- | --- |
| `next build` green | **Met** | `npm run build:next` and `npm run build` both pass |
| Parity suite green | **Met for signed-out screens** | 35 of 35 browser tests on both builds; signed-in flows need a real Firebase project |
| Isolation matrix green | **Offline only** | the case tables (1,974 today, 2,202 for R3) agree with an independent interpreter of the rules language; **never run on the Firestore emulator** |
| Scripted bypass attempts denied | **Offline and against fakes** | direct creates, planting documents in another institution, forged profile fields and role values are cases in the R3 table; the server refuses cross-site, header-less and unauthenticated calls (browser tests on the production build); nothing was tried against a real Firestore |
| Backup, then restore drill | **Open** | see the backup engine above |
| CSP report-only clean | **Met on the screens tested** | no violation on the public screens in a real browser on both builds; the signed-in screens are untested |
| Firebase Storage ban verified | **Met** | an ESLint rule, a policy test, and `@google-cloud/storage` replaced by an empty package so it is not even installed |

## Numbers

Run on 2026-11-30 on the committed code (`a8f911c`; the commit after it changes documents only), in this order:

| Check | Command | Result |
| --- | --- | --- |
| Unit and policy tests | `npm test` | **506 pass**, 0 fail (14 s). Part A ended at 121 |
| Browser tests, both builds | `npm run build && npm run build:next && npm run test:e2e` | **35 pass**, 0 fail (2 min) |
| Session API, real Admin SDK | `npx --yes firebase-tools@15.37.0 emulators:exec --only auth --project demo-exam-master "npm run test:auth-emulator"` | **11 pass** |
| Lint | `npm run lint` | 0 errors, 9 warnings (the ceiling; all in old code) |
| Formatting | `npm run format:check` | clean |
| Bundle and import graph | `npm run check` | OK |
| Dependency audit | `npm run audit:gate` | passes; 10 accepted high advisories, earliest review date 2027-01-31 |
| R3 candidate is current | `npm run rules:r3:check` | up to date |
| Rules mutation analysis | `npm run rules:mutation` | today's rules: 448 of 457 mutants killed by 1,974 cases; R3: 463 of 475 by 2,202 cases; every survivor has a written reason, 0 unexplained |

The rules suites that need the Firestore emulator (`test:rules:emulator`, `test:rules:r3:emulator`) were **not run**: the emulator program is downloaded from `storage.googleapis.com`, which this workspace cannot reach (and this workspace did not try to get around that).

## What was NOT verified

1. **The rules on the real engine.** The decisions come from an interpreter written here. It is strong evidence against a typo and weak evidence against a misunderstanding of the language. Two of its assumptions are listed in [`04-RULES-R3.md`](04-RULES-R3.md); 14 R3 decisions change under the strict reading of them.
2. **Transactions on a real Firestore.** The quota code was tested against a fake that has never been compared with the real engine. One test runs it on the weakest reading of Firestore's isolation (a transaction protects only the documents it read; see the self-review below).
3. **Any real project.** No real ID token, session cookie or document was touched. The first staging run is the first real test.
4. **A signed-in browser** against the real server, including Google sign-in and the signed-in screens under the CSP.
5. **Any hosting platform**, including how it reports the client address (decisions D3 and D8).
6. **A real Cloudinary upload.**
7. **CI on GitHub.**
8. **An independent security review.** One was started and could not run: the account's usage limit stopped it twice before it produced anything. Everything above was checked by the same hands that wrote it; the self-review below is not a substitute.
9. **Performance and the free-quota estimates** of [`00-ZERO-COST-ADDENDUM.md`](00-ZERO-COST-ADDENDUM.md).

Details and the reasoning: [`03-SERVER-FOUNDATION.md`](03-SERVER-FOUNDATION.md) sections 13 and 17, [`04-RULES-R3.md`](04-RULES-R3.md).

## Self-review (mine, not independent)

Before the last code commit I read the server again as a reviewer instead of as the author: the request pipeline (`src/server/http`, the CSRF check, the rate limiter), the session and tenant checks, the quota transaction and its helpers, the endpoint handlers, the audit writer, the settings reader (the client-address logic), the request schemas, the route files, the CI workflow and `firestore.indexes.json`. Same author, same blind spots: this is **not** the independent review that [`../HANDOFF.md`](../HANDOFF.md) still asks for.

| Found | Why it mattered | What was done |
| --- | --- | --- |
| The per-account institution cap (S-03) was safe only if Firestore stops a **new** document from appearing in the range of a counted query that a transaction has read | Google describes transactions as serializable, which would be enough, but nothing here ran on a real project. If the protection does not hold for `count()`, parallel requests from one account could pass the cap | A test first: on a fake that protects only the documents a transaction read, ten parallel requests created **ten** institutions. Then a server-only `accountUsage/{uid}` document that every attempt of one account reads and rewrites: the same ten requests now create three (the other seven get `403 institution_limit_reached`), and removing the account read, or making the tally a constant, makes the test fail. The rules tests pin the new collection as closed to every client |
| A comment in the fake-Firestore helper said the same tests also run on the Firestore emulator in CI, and named a helper file that does not exist | A reader would believe the transactions had been checked on the real engine | Corrected: the fake has never been compared with the real engine, and no test of that folder has run on the emulator |
| `.env.example` listed none of the optional server settings | The host spike (D8) depends on the client-address settings (`TRUSTED_PROXY_HOPS`, `CLIENT_IP_HEADER`) being right: a wrong value gives one shared rate-limit bucket or an address the visitor can choose | The settings are listed (commented out, with their defaults) and point to the table in [`03-SERVER-FOUNDATION.md`](03-SERVER-FOUNDATION.md) section 2 |

Nothing else turned up that I could show with a failing test or a wrong statement. That is what a second look by the same hands can find; it does not say there is nothing else.

## Findings of the Phase 1 security audit

| | Finding | State |
| --- | --- | --- |
| S-01 | `tvexam` may be shared with another app | **Open, needs you.** R3 must not be deployed to a shared project; nothing was deployed |
| S-02 | Plan limits only in the browser | **Built, switched off** (R1). Real for an attacker only after R2 and R3 |
| S-03 | Unlimited institutions | **Built, switched off**: server cap (default 3, `MAX_INSTITUTIONS_PER_USER`) |
| S-04 | AI key held in the browser | **Open** (D5). The vault exists, not wired |
| S-05 | pdf.js | Mitigated (Part A); bundling and upgrade later |
| S-06 | `xlsx` 0.18.5 | **Accepted** with a review date (2027-01-31); replaced in Phase 5.1 |
| S-07 | Answer keys in `localStorage` | **Fixed** (Part A) |
| S-08 | Audit and activity logs written by the client | **Partly**: the four server writes record server-only `auditLogs`; the activity feed is still written by the browser (R3 narrows its shape) |
| S-09 | `users/{uid}` accepts any field | R3 prepared, not deployed |
| S-10 | Little field validation in rules | R3 prepared for users, activity and roles; the rest later |
| S-11 | Rules never run or tested | **Partly**: characterization suite, offline interpreter and mutation analysis exist; the first emulator run is still to come |
| S-12 | No rate limiting, no App Check | **Partly**: limits on every server route (per process); no App Check |
| S-13 | No security headers or CSP | **Partly**: all headers; CSP in report-only mode, enforcing after a signed-in walk-through |
| S-14 | Payment lifecycle gaps | Unchanged (later phase) |
| S-15 | Permission matrix in three places | **Guarded** by drift tests; one source in `src/shared` |
| S-16 | Membership edge cases | **Partly** (R3, prepared): no direct membership creates, roles limited to the 8; a last-admin rule and ownership transfer are still open |
| S-17 | Notifications for any member | Unchanged (Phase 8) |
| S-18 | No lockfiles or scanning | **Fixed**: lockfile, `npm ci`, audit gate, Dependabot, secret and policy tests |
| S-19 | Functions runtime and scripts | Unchanged: `functions/` is reference only on the free plan |
| S-20 | API key restrictions, committed `.env.production` | **Partly**: tests keep secrets out of git; the **key restrictions in the Google Cloud console need you** |
| S-21 | Rich-text images from any host | Unchanged (Phase 6); the upload route is the way out |
| S-22 | Unused Storage bucket setting | **Fixed** and enforced |
| S-23 | No MFA, sessions, lockout | **Partly**: sessions with revocation; MFA built not wired; no login history or lockout |

## What a user of the old app can notice

With the default settings, almost nothing. The GitHub Pages build is the same app.

| Change | Effect |
| --- | --- |
| Print payload is deleted when read and expires after 10 minutes (S-07, Part A) | Reloading the print tab shows the "expired" state; print again from the builder |
| pdf.js runs with `isEvalSupported: false` (S-05, Part A) | No visible change |
| `storageBucket` removed from the config (S-22, Part A) | No visible change |
| Firestore "quota exceeded" gets a clear English/Bengali message (Part A) | New text in the toast |
| The dashboard reads 6 papers instead of up to 300 | Same dashboard, fewer reads |
| The four forms are validated with zod 4 and a new form resolver | Same forms; checked in a real browser on both builds |
| The main application chunk is about 12 kB gzip larger (471.7 kB, 154.7 kB gzip) | Slightly longer first load |
| `NEXT_PUBLIC_USE_SERVER_WRITES=true` (off by default) | Creating an institution, questions or a paper goes through the server and its limits |

## The commits

```
9655226 package-lock.json                       68dffce WP 2.1  ESLint, audit gate, CI, Dependabot
332ea02 WP 2.2  legacy app moved to src/legacy  906d209 WP 2.2  env adapter
99ed494 WP 2.2  Next.js shell, parity suite     0b6538d WP 2.2  service worker
6a3bb67 WP 2.1  rules characterization          49f4764 WP 2.3  Admin SDK, route kit, sessions
0d6e909 WP 2.3b headers and CSP report-only     54a9230 WP 2.5  sessions on the real Admin SDK
5c2333e WP 2.6a institutions, usage, tenant     596dc43 WP 2.6b questions
d024329 WP 2.6c papers and layout gate          8a243ef WP 2.6d browser switch (R1)
0919988 WP 2.6e invitations                     3871509 WP 2.6f R3 rules, interpreter, mutation
be51855 zod 4 + resolvers + CSP                 7b397d3 WP 2.9a dashboard reads
664abd3 WP 2.7  uploads skeleton                (+ 97a0426, f70406b: Prettier and blame-ignore)
56b375d handoff, progress report, README        a8f911c self-review: institution cap
```

`git log --oneline phase-2a..` lists all 24, including the one that holds this report.

## Run it

```bash
npm install
npm test                         # 506 tests
npm run lint && npm run format:check && npm run check
npm run build && npm run build:next && npm run test:e2e
npm run audit:gate               # needs the npm registry
npm run rules:mutation           # offline, about 35 s
npm run rules:r3:check
```
