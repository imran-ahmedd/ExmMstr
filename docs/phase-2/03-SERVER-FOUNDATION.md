# The server foundation (Phase 2: work packages 2.3, 2.5 and 2.6)

**Status: built and tested; not deployed anywhere; never run against a real Firestore.** It is verified by fakes (a transactional
in-memory Firestore), by the **Firebase Auth emulator** with the real Admin SDK, and over HTTP on a production build (`next start`). Section 13
lists what none of that proves. Read it before relying on anything here.

This document describes the code as it is. When code and document disagree, the code is right and this file is a bug.

## 1. What exists

| Path | Role |
| --- | --- |
| `src/app/api/**/route.js` | thin Next.js route files (a few lines each, `runtime = 'nodejs'`); they only call into `src/server/api` |
| `src/server/api/` | one file per endpoint (section 4) |
| `src/server/http/` | the route kit: `defineRoute`, JSON body reader, cookies, errors, responses |
| `src/server/auth/session.js` | authentication from the session cookie; creating a cookie from a Firebase sign-in |
| `src/server/data/` | tenant access (`tenant.js`), usage counters (`usage.js`), transactions with retry (`transaction.js`) |
| `src/server/audit/` | the audit log writer and entry builder |
| `src/server/ratelimit/limiter.js` | fixed-window rate limiter and its presets |
| `src/server/security/` | CSRF check, security headers and Content-Security-Policy, TOTP and a secret vault (built, **not wired**, section 12) |
| `src/server/backup/` | backup and restore engine (built, **not wired**, section 12) |
| `src/server/storage/` | file-storage providers: the contract, Cloudinary signing, object keys (section 17). Never Firebase's file storage |
| `src/server/firebase/admin.js` | the only place the Admin SDK is started (`app`, `auth`, `firestore` only) |
| `src/server/env.js` | the only place the server reads `process.env` |
| `src/server/runtime.js` | the process-wide runtime that routes receive: limiter, audit writer, database, auth, clock |
| `src/proxy.js` | the Content-Security-Policy nonce for page requests |
| `src/shared/` | code used by both sides: plans and limits, the permission matrix, zod schemas, activity actions |
| `src/legacy/services/serverApi.js` | the browser's side: the switch, the session set-up, `serverWrite()` |

Layering is enforced by ESLint: `src/server` never imports `src/legacy` and the browser code never imports `src/server`; `src/shared`
imports neither. Nothing under `src/server` can end up in a browser bundle.

## 2. Settings

The server reads settings in one function, `readServerEnv()`. It returns one object; the secrets in it (the Admin private key, the audit
pepper, the Cloudinary secret) are wrapped so that logging the object, `JSON.stringify` or `util.inspect` print `[secret]`.

| Variable | Default | What it does |
| --- | --- | --- |
| `NODE_ENV` | `development` (anything unknown counts as development) | `production` turns on secure cookies, refuses emulator settings and removes the localhost origins |
| `APP_ORIGIN` | none | the one origin allowed to call state-changing endpoints (`https://your-host`; a path is cut off). **Unset in production = every cookie-authenticated write is refused** (fail closed). Outside production the default is `http://localhost:3000` and `http://127.0.0.1:3000` |
| `FIREBASE_ADMIN_PROJECT_ID` | falls back to `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_PROJECT_ID`, `GCLOUD_PROJECT` | project the Admin SDK talks to; must be the project the browser signs in to |
| `FIREBASE_ADMIN_CLIENT_EMAIL` | none | service account e-mail |
| `FIREBASE_ADMIN_PRIVATE_KEY` | none | service account PEM key. Paste it with its `\n` line breaks, with or without the surrounding quotes. A value that is not a PEM key is a configuration problem (`invalid_private_key`) |
| `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST`, `FIREBASE_EMULATOR_HUB` | none | emulator mode (the Admin SDK then needs only the project id). **Refused in production** (`emulator_in_production`): the Auth emulator issues unsigned tokens |
| `SERVER_SESSIONS` | on | `off` disables session creation (`sessions_disabled`) |
| `SESSION_MAX_AGE_HOURS` | `120` (5 days) | session cookie lifetime, clamped to 5 minutes .. 14 days (Firebase's own limits) |
| `AUDIT_IP_PEPPER` | none | at least 16 characters. **Without it client addresses are not stored at all**; with it they are stored as a keyed hash plus a /24 (IPv6: /48) prefix |
| `TRUSTED_PROXY_HOPS` | `1` (0..5) | how many proxies in front of the app append to `x-forwarded-for`; the entry that many places from the **right** is the client. `0` = no proxy: the header is ignored and every client counts as `unknown` |
| `CLIENT_IP_HEADER` | `x-forwarded-for` | name of a header that the platform sets to the client address (used as is, must be a valid address) |
| `CSP_MODE` | `report-only` | `report-only`, `enforce` or `off` (section 10) |
| `CSP_ALLOW_BROWSER_AI` | `true` | `false` removes the Gemini host from `connect-src` once the browser-held AI keys are gone (decision D5) |
| `MAX_INSTITUTIONS_PER_USER` | `3` (1..100) | per-account cap on institutions the person created (finding S-03). Existing institutions are never touched |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | none | file uploads (section 17). **All three or none**: with none, `POST /api/uploads` answers `503 uploads_not_configured`. If one is set but not valid, uploads turn off the same way, the log names the variable (never its value), and **the rest of the server is not affected**. Server-only: not the `NEXT_PUBLIC_CLOUDINARY_*` pair of the old unsigned flow |
| `CLOUDINARY_FOLDER` | `exam-master` | one folder name (lowercase letters, digits, `-`, `_`; at most 40) under which this site's files are kept |
| `NEXT_PUBLIC_BUILD_ID` | `dev` | build label; reported by `/api/health` and used to version the service worker cache |
| `NEXT_PUBLIC_BASE_PATH` | empty | URL prefix when the app is served below a path (the CSP report address and the browser's API calls use it) |
| `NEXT_PUBLIC_USE_SERVER_WRITES` | `false` | the browser switch (section 11). Public, not a secret |

`.env.example` lists them with comments. Secrets belong in `.env.local` (never committed; the secret scanner in `npm test` fails on a
key in git) or in the host's settings page, never in a `NEXT_PUBLIC_` variable.

**Wrong or missing settings fail closed.** A configuration problem (`emulator_in_production`, `invalid_private_key`) or missing Admin
credentials makes every route answer `503 server_not_configured` with a generic message (the log names the cause; the response never does).
The one exception is `GET /api/health`, which exists to show the problem: it answers `200 {"status":"ok"}` or
`503 {"status":"misconfigured","problems":["emulator_in_production"]}`, plus the build id and
`server: { firebaseConfigured, sessionsEnabled }`. **`status: "ok"` does not mean the Admin credentials are present: read
`server.firebaseConfigured` as well.**

## 3. Anatomy of a request (`defineRoute`)

Every endpoint is built with the same kit (`src/server/http/route.js`). In this order:

1. A request id (the caller's `X-Request-Id` if it is 8-64 safe characters, otherwise a new UUID) is attached to the response and the log line.
2. Settings are checked (`503 server_not_configured`), except on `/api/health`.
3. **CSRF** for `POST`, `PUT`, `PATCH`, `DELETE`: the `Origin` (or, without it, the `Referer`) must be in `APP_ORIGIN`, **and** the request must carry the header `x-em-csrf: 1`, which a cross-site form cannot set (`403 csrf_failed`). Only `/api/csp-report` opts out: browsers send reports without our header, and that endpoint changes nothing but a log line.
4. **Rate limit by client address** (the route's preset, section 9; `429 rate_limited` with `Retry-After`).
5. **Authentication** from the session cookie (`auth: 'required' | 'optional' | 'none'`; `401 unauthenticated`). A cookie that fails is cleared. The cookie is checked for **revocation on every request**.
6. **Rate limit by user** (per route).
7. **Body**: the content type must be JSON (`415`), the size is capped while streaming (`413 payload_too_large`; default 16 KiB), broken JSON is `400 invalid_json`, and the body is validated with a **strict** zod schema (unknown fields are refused): `422 validation_failed` with `details` (field paths and error codes, never the submitted values).
8. The handler runs.
9. Success is JSON; every response carries the request id. One structured log line `api.request` is written per request (route, method, status, duration, request id, user id).

Errors have one shape: `{ "error": { "code", "message", "requestId", "details"? } }`. The message is written to be shown to a person.
An unexpected exception is `500 internal_error` with a fixed message: the cause is logged (message cut to 500 characters and a few stack
lines), never sent.

| Status | Codes |
| --- | --- |
| 400 | `invalid_json` |
| 401 | `unauthenticated` (no valid session), `invalid_token` (sign-in token not acceptable), `recent_login_required` |
| 403 | `csrf_failed`, `forbidden` (role lacks the permission; `details.permission`), `account_blocked`, `email_not_verified`, `plan_limit_exceeded`, `subscription_expired`, `template_locked`, `institution_limit_reached` |
| 404 | `institution_not_found` (also for institutions the caller is not a member of), `invitation_not_found`, `route_not_found` |
| 409 | `invitation_not_pending`, `invitation_invalid`, `already_member` |
| 413, 415, 422, 429 | `payload_too_large`, `unsupported_media_type`, `validation_failed`, `rate_limited` |
| 500 | `internal_error` |
| 503 | `server_not_configured`, `auth_unavailable`, `sessions_disabled`, `limits_not_configured`, `busy` (with `Retry-After: 1`) |

## 4. Endpoints

| Method and path | Auth | Per address | Per user | Body | What it does |
| --- | --- | --- | --- | --- | --- |
| `GET /api/health` | none | 300/min | | | settings check (section 2) |
| `POST /api/csp-report` | none | 30/min | | 8 KiB | logs CSP violation reports (section 10) |
| `POST /api/session` | none | 60/min | 10/min | token | creates the session cookie from a recent Firebase sign-in (section 5) |
| `GET /api/session` | optional | 300/min | | | who am I: `{authenticated, user, superAdmin, expiresAt}` |
| `DELETE /api/session?scope=this\|all` | optional | 60/min | | | ends this session, or all of them (`all` revokes the refresh tokens) |
| `POST /api/institutions` | required | 120/min | 20/min | 16 KiB | creates an institution, its free plan, the creator's admin membership and the usage counters in one transaction |
| `POST /api/questions` | required | 120/min | 60/min | 512 KiB | creates up to **50** questions (and their answer keys) |
| `POST /api/papers` | required | 120/min | 30/min | 128 KiB | creates a paper (title, heading info, design, sections); applies the layout gate |
| `POST /api/invitations/accept` | required | 120/min | 20/min | 16 KiB | the invited person joins; the plan's member limit is enforced |
| `POST /api/uploads` | required | 120/min | 30/min | 16 KiB | "may I upload this file?": checks the role for the purpose and the file rules, then returns a signed upload **ticket** for the storage provider. **Writes nothing** (section 17) |
| anything else under `/api` | none | | | | JSON `404 route_not_found` (every method), never an HTML page |

A known path with a method it does not define is `405` (Next.js).

What the four writes have in common:

- the **caller is the session**, never a field of the body (`createdBy`, `uid` and the institution role come from the cookie and the membership document);
- the **role is checked against the permission matrix** in `src/shared/permissions` (the same matrix the rules and the interface use);
- the **plan limit is checked inside the transaction that writes** (section 7);
- an **audit entry** is written in the same transaction (`institution.create`, `question.create`, `paper.create`, `member.join`);
- the **documents have the shape the old client wrote**, field for field, so the rest of the app cannot tell the difference.

Input limits worth knowing (lengths count characters, that is Unicode code points, as zod 4 does: one emoji is one character; `tests/shared/schemas.test.mjs` pins it): an institution name is 2-120 characters; a question body (`data`, JSON text) is at most 30,000 characters and
its answer key at most 20,000; at most 20 tags; a paper has at most 40 sections, `info` at most 20,000 and `design` at most 30,000
characters, depth 8 and 4,000 nodes, and no key of the reserved form `__x__`. `POST /api/papers` writes the paper **shell** only (title,
heading, layout, sections; no questions): the paper's items and answer keys are still written by the browser, as the paper editor needs them.
`POST /api/questions` also writes the answer key (`answerKeys/b_{id}`) of every question that carries one, and then needs the `answerKeys.edit`
permission as well as `questions.create`.

## 5. Sessions

The browser signs in with Firebase as before. The server gets its own **session cookie**, created from a Firebase ID token:

1. `POST /api/session { idToken }`. The token shape is checked (three non-empty parts; the Auth emulator's unsigned tokens are accepted only in emulator mode, which is refused in production).
2. The Admin SDK verifies the token **and its revocation**.
3. **Recent sign-in only:** `auth_time` must be within the last **5 minutes** (`401 recent_login_required`). This is Firebase's own advice for session cookies: an old token that leaked cannot be turned into a five-day session.
4. The e-mail must be verified (`403 email_not_verified`).
5. `users/{uid}.status` must be `active`: `suspended`, `disabled`, `deleted` and any unknown value are refused (`403 account_blocked`). A missing status (a legacy profile) and a
   person with no `users` document yet (first sign-in) are allowed.
6. Per-user limit of 10 session creations a minute; then `createSessionCookie`; the attempt is audited (`session.create`, or `session.create_denied` with the reason).

The cookie is `__Host-em_session` (`em_session` when not served over HTTPS), `HttpOnly`, `Secure` when served over HTTPS, `SameSite=Lax`, `Path=/`,
lifetime `SESSION_MAX_AGE_HOURS`. JavaScript never sees it.

Failures are mapped carefully: **bad credentials** (expired, malformed, revoked, wrong project) are `401 invalid_token`; **anything else from the
Admin SDK** (network, quota, misconfiguration) is `503 auth_unavailable`, logged with the SDK's error code. A glitch on our side is never reported as "your
password is wrong".

**Suspending a person:** the status is read **once, when a session starts**, not on every request (a read per request would burn the free quota).
To cut someone off, staff must set `users/{uid}.status` **and** revoke their tokens (`revokeRefreshTokens` or disabling the Auth user): the cookie is checked
for revocation on every request, so the revocation takes effect immediately; the status alone only stops new sessions. (The staff tooling that
does both belongs to Phase 3.)

**Known limitation, to fix before R2 is switched on for everyone.** A person who is still signed in to Firebase in the browser, but whose server
cookie has expired or never existed (for example they signed in days ago, before the switch was turned on), cannot get a new session: their Firebase
sign-in is older than 5 minutes. The browser then shows "Your secure session has ended. Sign out and sign in again to continue." The code in
`serverApi.js` already tries once to start a session and repeats the call. What is missing is a "confirm it is you" dialog that re-authenticates
(`reauthenticateWithPopup` / `reauthenticateWithCredential`) and then retries; it belongs to the interface work (WP 2.8). Until it exists, turning the
switch on forces everyone to sign in once and then lasts 5 days per sign-in.

## 6. Who may do what: tenant access

`loadAccess` (`src/server/data/tenant.js`) reads the caller's membership document (`{uid}_{institutionId}`) and the institution in the same
transaction as the work. A caller who is not a member, an institution that does not exist, and a membership document that was edited by hand (its `uid`
or `institutionId` do not match, or its role is unknown) all give the **same** `404 institution_not_found`: nobody can probe which institution ids exist.
A member whose role lacks the permission gets `403 forbidden` with `details.permission`.

## 7. The quota chokepoint

Plans and limits live in `src/shared/plans`. The server enforces them with one document per institution, `usage/{institutionId}`
(server-only: the rules have no rule for `usage`, so every client access is denied):

```
{ schemaVersion, institutionId,
  counters: { members, papers, questions },
  months:   { 'YYYY-MM': { exports, aiCredits } },   // the last 13 months are kept
  updatedAt }
```

- **One transaction per write.** Read the counters, check the limit, write the documents **and** the new counters **and** the audit entry. Two requests racing for the
  last free slot cannot both win: Firestore retries the loser, which sees the new counter and is refused. Up to 10 attempts (the SDK default is 5).
  (The per-account institution cap uses a second document of the same kind, `accountUsage/{uid}`: see its bullet below.)
  A transaction that still loses is `503 busy` with `Retry-After: 1`, a "try again", never a 500 and never a silent success.
- **Institutions from the old app have no `usage` document.** The first server-side write counts the real documents (count aggregations, about one read per
  thousand documents) and stores the result with that write. This is the additive data migration (M4): nothing is rewritten and no script has to run.
- **A refusal is double-checked.** Before a "plan limit reached" answer stands, the real documents are recounted once. The old client (and, **even after R3**, the browser) deletes
  documents without telling the counters, so a stored counter can be too high, and a customer must never be refused for room they have. The corrected numbers are saved
  even when the request itself is refused. (R3 stops direct **creates**, which is what keeps a counter from being too low; deletes stay in the browser until a server-side
  delete exists.) A recount takes a read lock on the matched documents (the SDK documents this), which is why it happens only on the first write of an institution and just before a refusal.
- **Fail closed.** An unknown limit or a half-configured plan is `503 limits_not_configured`, not "allowed". An unknown plan name falls back to the free plan.
  Any plan other than free counts as an active subscription without an end date until the subscription engine exists (Phase 4).
- **Answers show the caller's own numbers** (`plan_limit_exceeded` with `limit`, `used`, `remaining`), except `POST /api/invitations/accept`: the caller there is an
  outsider, so the answer says only that the institution cannot add another member.
- **Layout (template) gate.** `POST /api/papers` refuses a paid layout (board, university, coaching, madrasa, training) on a free plan (`403 template_locked`); once R3 is deployed the
  rules refuse the same change on a paper update (`permission-denied` in the browser). A layout id that is not one of the eight presets must be a layout **saved by this institution**
  (otherwise `422 validation_failed` with `unknown_template`). The gate looks at the layout **id** (`design.templateId`) only, which is what the plans sell. Decision D4 is still open: the master prompt's catalogue lists these layouts
  as free, the live app sells them with paid plans. The code follows the live app until the owner decides.
- **Per-account institution cap** (`MAX_INSTITUTIONS_PER_USER`, default 3): the number of `institutions` documents whose `createdBy` is the caller, counted with a `count()`
  aggregation **in the transaction that creates the institution**. That transaction also reads and rewrites one more server-only document, `accountUsage/{uid}`
  (`{ schemaVersion, uid, institutions, updatedAt }`; no client rule exists for it either). It is there for one reason: every attempt of one account touches the **same
  document**, so two attempts can never both commit on a stale count. Without it the cap would depend on Firestore also blocking a **new** document from appearing inside the
  range of a counted query that a transaction read. Google describes transactions as serializable, which would be enough, and the SDK documents locks on the documents a query matched; but
  nothing I ran shows the range protection, least of all for `count()`. The stored
  tally is never used for the decision (the real count is), so a stale tally cannot block anyone; it is only read to take the lock. Test: ten simultaneous requests from one
  account produce exactly three institutions even on a fake that protects only the documents a transaction read (`protectQueryRanges: false`); the test fails with ten institutions when the
  `accountUsage` read is removed.
- **Not enforced yet:** the monthly export and AI-credit limits (exports are generated in the browser; AI runs in the browser with the person's own key).

## 8. The audit log

`auditLogs` is written only by the server (the rules have no rule for it, so every client access is denied). An entry has an actor (`user`, `staff`, `system` or `webhook`), an action
(`area.verb`, lower case), a target, the request id, the hashed address (only with `AUDIT_IP_PEPPER`), a user-agent cut to 200 characters, and optional `meta`.

- Values under keys that look sensitive (password, secret, token, api key, authorization, cookie, otp, private, credential, signature, card, cvv, mfa, recovery) are replaced by `[redacted]`.
- `meta` is at most 4 KiB, strings are cut at 500 characters, arrays at 50 items and nesting at 6 levels; a `change` summary records field names and hashes, never copies of the data.
- In the four write endpoints the entry is written **in the same transaction** as the data, so a write without an audit entry cannot happen. Session events are written on their own, **best effort**: a failing audit write is logged (`audit.write_failed`) and never breaks sign-in.

The activity feed that people see in the app (`activityLogs`) is a different thing: it is still written by the browser, only constrained by R3 to the app's own shape. The audit log is the evidence.

## 9. Rate limiting

A fixed window per key, kept in the **memory of the server process** (at most 50,000 keys; expired and then the oldest are dropped). Presets:

| Preset | Limit | | Preset | Limit |
| --- | --- | --- | --- | --- |
| `login` | 10 / 15 min | | `upload` | 30 / min |
| `mfa` | 5 / 5 min | | `message` | 60 / min |
| `api` (default) | 120 / min | | `session` | 60 / min |
| `ai` | 6 / min | | `sessionRead` | 300 / min |
| `payment` | 5 / min | | `report` | 30 / min |

**Caveat for serverless hosts.** Every warm instance has its own counters and a cold start begins at zero, so on such a host the limiter slows a script down but is not a guarantee.
The authoritative limits are the plan counters in Firestore (section 7), which do not have this weakness. A shared store (for example a free Redis tier) fits behind the same `hit(key, windowMs, now)`
interface when it is needed; nothing is built for it.

**The address must be right.** `TRUSTED_PROXY_HOPS` and `CLIENT_IP_HEADER` have to match the host in front of the app, otherwise every visitor shares one bucket (`unknown`) or a visitor can pick their own address.
This has not been tried on any real host: when a host is chosen, check that two different clients get two different buckets.

## 10. Security headers and the Content-Security-Policy

- **On every response** (`next.config.mjs`): `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, a restrictive `Permissions-Policy`
  (microphone for the app itself, camera, geolocation, payment and USB off), `Cross-Origin-Opener-Policy: same-origin-allow-popups` (the Google sign-in popup keeps working), and
  `Strict-Transport-Security` for one year (not in development, no `preload`).
- **On page requests** (`src/proxy.js`, not on `/api`, static files, icons, the manifest or the service worker): a new nonce per request and the policy
  `default-src 'self'`; `script-src 'self' 'nonce-…' 'strict-dynamic'` (plus Google's and cdnjs's hosts as a fallback for old browsers; `unsafe-eval` only in development);
  `style-src 'self' 'unsafe-inline'` (React inline style attributes; scripts stay strict) and Google Fonts; `connect-src` for the Firebase, Cloudinary and (while `CSP_ALLOW_BROWSER_AI`) Gemini hosts;
  `frame-src` Firebase's auth domain and Google's sign-in; `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`; `upgrade-insecure-requests` only when enforcing in production.
- **Mode:** it starts in `report-only`: nothing is blocked, violations are sent to `POST /api/csp-report`, which writes one log line per report (the address with its query string and fragment stripped, a few whitelisted fields, at most 10 reports per request, 30 requests a minute per address) and stores nothing.
- **Rollout:** use the app for about a week the way people really do (Google sign-in popup, PDF import, print, Word export, AI generation, image upload) while watching the `csp-report` log lines;
  fix or allow what is legitimate; then set `CSP_MODE=enforce`. **Verified** (`tests/e2e/security.e2e.mjs`): a headless browser loads the public screens under the policy with no violations, the nonce in the header is the nonce on that page's scripts, and a
  deliberately violating inline handler is reported to `/api/csp-report` end to end. **Not yet done:** the signed-in screens and the features that reach other hosts (Google sign-in popup, PDF import,
  print, Word export, AI, image upload) have not been exercised against real Firebase, so "CSP report-only clean" of the exit gate is still open.
- **zod in the browser.** zod 4 probes `new Function` when it creates its first object schema (to compile faster parsers), and the policy refuses that (no `unsafe-eval`, and none should be added). zod catches the refusal and carries on, but the browser
  still reports it: the first full browser run after the upgrade showed five `/api/csp-report` requests per page load, and the "no violations on the public screens" check failed. The browser build therefore sets zod's `jitless` option in
  `src/legacy/validators/zod.js` before any schema exists, and every browser module takes `z` from there (`eslint.config.js` refuses `import … from 'zod'` anywhere in browser code except that file).
  `tests/legacy-zod-no-eval.test.mjs` fails if any browser validator evaluates code (with a control that proves the spy sees zod's probe). **Server and shared code keep zod's fast path:** Node has no such policy.
  **When the new-architecture client code starts importing `src/shared/schemas` (which import zod directly), make it import the jitless setup first;** the lint rule sees only direct imports of `zod`, and signed-in screens are not covered by the browser check.

## 11. The browser switch (migration steps R1 and R2)

`NEXT_PUBLIC_USE_SERVER_WRITES` defaults to `false`. While it is off nothing in `serverApi.js` runs and the app writes to Firestore exactly as before (`tests/server-writes-client.test.mjs` checks that no create calls the server while it is off, and that only the exact text `true` turns it on).
When it is on, the three creates that use plan quota go through `POST /api/institutions`, `/questions`, `/papers`, and accepting an invitation through `POST /api/invitations/accept`. Sign-in
then also starts a server session (`GET /api/session`, and if needed `POST /api/session` with a fresh token); sign-out ends it. A 401 on a write makes the browser try once to start a session and repeat the call.

**It must stay off on GitHub Pages.** Pages serves static files only, there is no `/api` there, and every create would fail.

Before R2 (turning the switch on for real users) all of these must be true:

1. The server runs on a platform that executes Next.js route handlers on a **Node.js runtime** (section 14), with the Admin credentials, `APP_ORIGIN`, and the other settings above set there.
2. `GET /api/health` answers `ok` with `firebaseConfigured: true`.
3. The re-authentication dialog of section 5 exists (otherwise every person who is already signed in must sign out and in once).
4. A signed-in walk-through on a **staging** Firebase project passed (sign up, create an institution, invite and accept, bulk-import questions, create and edit a paper, hit a plan limit on purpose).
5. The rules R3 are **not** deployed yet. R3 comes after R2: [`04-RULES-R3.md`](04-RULES-R3.md).

## 12. Built but not wired

- `security/totp.js`: time-based one-time codes and recovery codes (no endpoint, no enrolment screen).
- `security/vault.js`: AES-256-GCM sealing of small secrets with a server-side key ring (key ids for rotation; every value is bound to a context such as `byok:gemini:<uid>`, so a stolen value cannot be replayed for
  another person). Intended for TOTP secrets and "bring your own key" AI keys; waits for decision D5 (vault, or retire the browser-held keys).
- `backup/`: an engine that exports Firestore documents to an encrypted, checksummed file set and restores them with guards (restoring into a production project needs the explicit confirmation `RESTORE <project id>`).
  It works through small interfaces (a source, a sink, a file store); the only file store written is `DirStore`, a local directory (an S3-compatible store such as Backblaze B2 is described, not written). There is **no
  Admin SDK source or sink, nothing imports the engine, and no schedule**, so no real backup can be made with it yet. The "backup, then restore drill" of the exit gate is open. Backups never use Firebase Storage.

## 13. How it is tested, and what that does not prove

| Layer | Where | What it shows |
| --- | --- | --- |
| Unit tests with a transactional fake Firestore | `tests/server/*.test.mjs` | the pipeline, sessions, quota logic (including races, recounts and "busy"), audit, rate limiting, CSP reports, all four writes, the layout gate |
| Shared code | `tests/shared/*.test.mjs` | plans, permission matrix, schemas, activity actions |
| The browser bridge | `tests/server-writes-client.test.mjs` | the switch, session set-up, the retry on 401 |
| The browser forms | `tests/legacy-validators.test.mjs`, `tests/legacy-zod-no-eval.test.mjs`, and "forms validate in the browser" in `tests/e2e/parity.e2e.mjs` | the messages of the sign-in, register, reset-password and create-institution forms through react-hook-form, the resolver and zod 4, in Node and in a real browser on both builds; that no browser validator evaluates code (the CSP) |
| Uploads | `tests/server/storage.test.mjs`, `tests/server/uploads-api.test.mjs`, "POST /api/uploads" in `tests/e2e/api.e2e.mjs` | Cloudinary's signature against the two worked examples of its documentation; the ticket contract; key safety; the settings; the route: session, role per purpose, "not found" for strangers, file rules, nothing signed for a refused request, no secret anywhere in a response or log, rate limit. **No upload to Cloudinary** (section 17) |
| HTTP on the production build | `tests/e2e/api.e2e.mjs`, `security.e2e.mjs` | `next start` with **no** credentials: every endpoint fails closed (`503 server_not_configured`); a cross-site or header-less write is `403` before anything else; no cookie is `401`; other methods `405`; body cap `413`, junk `422`/`415`; the 61st sign-in attempt from one address in a minute is `429` and a forged `X-Forwarded-For` prefix does not escape the limit; the JSON 404; emulator settings in production are refused; static headers on every response; the CSP nonce; `/api/csp-report`; a headless browser on the public screens |
| Real Admin SDK | `tests/auth-emulator/session.emulator.mjs` (CI job "Session API (Auth emulator)") | token verification, cookies, revocation, disabled and deleted users and the **error codes the server branches on** |
| Rules | `docs/phase-2/02-RULES-CHARACTERIZATION.md`, `04-RULES-R3.md` | separate documents |

**Not verified, and why it matters:**

1. **Transactions against a real Firestore.** The fake mimics Firestore's read-before-write rule, retries and contention, but it is a fake. The Firestore emulator could not be downloaded where this was written. Checked
   against the installed SDK's type definitions (`@google-cloud/firestore` 9.4.1 under `firebase-admin` 14.5.1): `Transaction.get()` accepts an aggregate query (`count()`), `runTransaction` accepts `maxAttempts`. Whether
   Firestore returns `ABORTED` (code 10) or "too much contention" exactly as `transaction.js` expects under real load is not shown. The fake models two things that the caps lean on: a read locks the documents it
   matched, and (switchable with `protectQueryRanges`) a query's range is protected against new documents. Whether the real engine does the second for a `count()` inside a transaction is **not shown**, and
   neither is what the locks cost when thousands of documents match a recount (the first write of an old institution, and the check just before a refusal, both recount). The institution cap does not
   depend on the second (it has the `accountUsage` document, section 7), and each institution's counters are one document that every transaction reads and writes. A self-review (mine, not
   independent) found that the cap had relied on the range protection, which is why the `accountUsage` document exists. The header of `tests/server/helpers/firestore.mjs` now says the same:
   the fake has never been compared with the real engine, and no test of that folder has run on the emulator.
2. **Any real project.** No real ID token, no real session cookie from Google, no real Firestore document has been touched from here. The first staging run is the first real test.
3. **Signature checks.** The Auth emulator issues unsigned tokens, so a forged signature and an expired token are covered only by the fakes.
4. **A signed-in browser against the real server** (the Google sign-in popup, the session cookie set by a real response, the signed-in screens under the CSP). The headless browser tests cover the public screens only.
5. **Any hosting platform** (section 14), including the client-address settings.
6. Revocation is checked on every request **by the SDK argument**, which only the fakes can pin (the emulator checks revocation whatever the argument says).

## 14. Hosting constraints (decisions D3 and D8, still open)

- **GitHub Pages cannot run the server.** It is static-only. It can keep serving the legacy Vite build with the switch **off**; that deployment stays as the rollback.
- The server needs a host that runs Next.js route handlers on **Node.js** (the Admin SDK for Firestore is not an edge-runtime library). Candidates for a free tier: Netlify, Cloudflare (check Node support), Vercel Hobby
  (its terms restrict commercial use). **None has been tried.** The compatibility spike (D8) is: deploy the build to a staging project on the candidate, call `/api/health`, create a session, create one institution.
- No Cloud Functions and no Blaze plan are needed anywhere: the server logic is in the Next app, and the Admin SDK talks to Firestore with a service-account key.
- **No Firebase Storage anywhere.** The Admin wrapper starts only the `app`, `auth` and `firestore` modules; `package.json` replaces `@google-cloud/storage` (an optional dependency of `firebase-admin`) with an
  empty package (`overrides`), so it is not even installed; ESLint and a policy test fail on `firebase/storage`, `firebase-admin/storage`, `@google-cloud/storage`, `getStorage` and `uploadBytes`.

## 15. Dependencies and accepted advisories

`npm run audit:gate` (a CI job) runs `npm audit --omit=dev` and fails on any **high** advisory that is not listed in `security/audit-baseline.json` with a reason, a plan and a review date; **critical advisories can never be accepted**;
an accepted advisory whose review date has passed fails the build again, so an exception cannot be forgotten. Today the accepted ones are in `@grpc/grpc-js` and `undici`, which only the Node build of the Firebase **web** SDK pulls in (the
browser bundle does not contain them and the server code uses `firebase-admin`), and in `xlsx` (a prototype-pollution and a ReDoS advisory on a crafted spreadsheet, reachable only through the import screen in the person's own
browser; no fixed build exists on npm; to be replaced in Phase 5.1); review date 2027-01-31, the earliest. (`zod` was an accepted exception too, for memory use on very large constrained arrays; it is gone: the project is on zod 4.6.7, which fixes it, and the exception was removed from the baseline.)

**The zod 3 → 4 upgrade** (`zod` 4.6.7, `@hookform/resolvers` 7.0.9, `react-hook-form` 7.92.0) touched the schemas of the servers' request bodies and the browser's four forms, so it was checked three ways:

- *Behaviour of the schemas:* a differential run of zod 3.25 and zod 4.6.7 over 34,965 inputs (valid, invalid, boundary lengths, Unicode, deep nesting) through every server schema and the four form schemas compared **whether an input is accepted and what is stored**. The only differences (105 inputs) all involve emoji:
  zod 4 counts string length in Unicode code points, zod 3 counted UTF-16 units, so one emoji is one character now (a one-emoji name is refused where it used to pass the 2-character minimum, and a 120-character limit admits 120 emoji where it admitted 60); this is pinned in `tests/shared/schemas.test.mjs`.
  One more difference was found and **removed**: zod 4's own `.url()` refuses a non-ASCII host such as `https://ইমরান.বাংলা` (a real case for Bangladeshi domains), so both web-address checks use the platform's URL parser as zod 3 did (`parsesAsUrl` in `src/shared/schemas/primitives.js` and `src/legacy/validators/auth.js`; pinned too).
  The harness did **not** compare the wording of messages, and it is not kept in the repository (it needs zod 3 installed beside zod 4). Where both versions refuse an input they sometimes list different fields in the `details` of the 422 answer: one entry for an oversized array instead of one per element, and `fileName` as well when an upload request's content type is refused.
- *The forms:* `@hookform/resolvers` 3 cannot read zod 4's errors; with it every invalid submission of the sign-in, register, reset-password and create-institution forms would **throw** instead of showing the message next to the field, and no earlier test noticed. The failing test was written first
  (`tests/legacy-validators.test.mjs`), the resolver upgraded, and the same behaviour is now checked in a real browser on both builds (`forms validate in the browser` in `tests/e2e/parity.e2e.mjs`).
- *The policy:* see the zod bullet in section 10.

Costs to know: the legacy bundle grew by about 12 kB gzip with zod 4 (the main application chunk is now 471.7 kB, 154.7 kB gzip); `ajv` 8 appears in `node_modules` only as an *optional peer* of `@hookform/resolvers` (the project imports only its zod entry; nothing from it is in either bundle).

## 16. Running it on your own computer

Not run end to end here (it needs the Firestore emulator, which needs Java and a download), so treat it as a starting point.

```bash
npm install
npx firebase-tools@15.37.0 emulators:start --only auth,firestore --project demo-exam-master   # Auth 9099, Firestore 8080, UI 4000 (needs Java)
# in a second terminal, with the same project id on both sides (a "demo-" id can never touch a real project):
export FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
export FIREBASE_ADMIN_PROJECT_ID=demo-exam-master NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-exam-master
export NEXT_PUBLIC_USE_EMULATORS=true NEXT_PUBLIC_USE_SERVER_WRITES=true
npm run dev:next                        # http://localhost:3000, API under /api
```

What does run anywhere, without any emulator: `npm test`, `npm run lint`, `npm run build:next && npm run test:e2e`, and the Auth-emulator suite
(`npm run test:auth-emulator:run` needs the `firebase` command on the PATH; without it, this form passed with 11 tests on 2026-11-29:
`npx --yes firebase-tools@15.37.0 emulators:exec --only auth --project demo-exam-master "npm run test:auth-emulator"`).
Only the Firestore emulator needs a download this workspace cannot make.

## 17. Uploads (work package 2.7: the skeleton)

**What it is.** `POST /api/uploads` answers "may I upload this file?" with a **ticket**: everything the browser needs to send the file straight to the storage provider. The file never passes through the server (a free serverless plan caps request bodies far below a file), the server keeps no file, and nothing uses Firebase's file storage (ESLint and a policy test refuse it). The provider sits behind a small contract (`src/server/storage/contract.js`), so a second one, an S3-compatible bucket such as Backblaze B2 (decision D7), is one more file, not a rewrite. The route **writes nothing**: no audit entry, no counter, no Firestore document; recording a file is Phase 6.

**The request** is strict (unknown keys are refused with `422`): `{ institutionId, purpose, fileName, contentType, size }`. The caller is the session, and the key under which the file will live is made by the server: **the request cannot choose it**.

| purpose | who may ask | accepted types, size cap | status |
| --- | --- | --- | --- |
| `logo` | a role with `institution.manage` or `papers.create` (the institution's logo, or the logo in a paper's heading) | PNG, JPEG, WebP; 2 MB | live |
| `avatar` | any member of the institution | PNG, JPEG, WebP; 1 MB | live |
| `question-image` | a role with `questions.create` | PNG, JPEG, WebP, GIF; 5 MB | live |
| `attachment`, `voice-message` | n/a | n/a | **refused** (`422`, `not_available`) until Phase 6: they need private delivery (decision D7) |

SVG and HTML are never accepted (script inside an uploaded image). A test pins that every purpose of the schema has a rule in `UPLOAD_RULES`, so a purpose cannot be added without deciding who may use it.

**Order of the checks**, so that a refusal reveals nothing the caller could not already know: rate limits, session, strict schema, "is this purpose available yet" (the same for everyone), membership and role **in this institution** (a person who is not a member gets `404 institution_not_found`, the same answer as for an institution that does not exist, and is never told whether uploads are set up), a provider is present (`503 uploads_not_configured`; the log says why and names the setting, never its value), and the provider's ticket, which must pass `assertTicketShape` before it is sent: an HTTPS address, string fields, **no field whose name looks like a secret**, a valid key, an expiry. A provider that throws or breaks the contract becomes a generic `500`; the cause is only in the log.

**Cloudinary** (`storage/cloudinary.js`) is a *signed* upload. The ticket carries the address (`https://api.cloudinary.com/v1_1/<cloud>/image/upload`) and the form fields `api_key` (Cloudinary's public key, present in every browser upload form), `public_id` (our key), `timestamp` and `signature`; the file goes in the `file` field. The signature is the SHA-1 of the sorted parameters with the secret appended, **checked against both worked examples of Cloudinary's documentation** and recomputed independently in the tests. Cloudinary accepts it for one hour from its timestamp. The ticket signs only the key and the time, so it cannot put a file anywhere else, but it is a **bearer token for that one key for that hour**. The secret never leaves the server: it is a `Secret` (logging it prints `[secret]`) and the tests search every response and log line for it.

**The key** (`storage/keys.js`) is `folder / institutionId / purpose / 32 random hex characters`. Every part is limited to letters, digits, `_` and `-`, so a key cannot contain a path trick or a character that would change what is signed. An institution's files live in its own folder at the provider as well as in Firestore.

**Not wired into the app.** The old app still uploads with an unsigned preset (`src/legacy/services/uploadService.js`); that preset name is in the public bundle, so anyone can use it, and this route does not replace it yet. Switching needs (a) a real Cloudinary account to test against, (b) a switch like `NEXT_PUBLIC_USE_SERVER_WRITES`, and (c) one design change: **today the institution logo is uploaded before the institution exists, and a ticket needs a membership**, so the create-institution flow has to create the institution first and attach the logo afterwards.

**Not verified, and why it matters:**

1. **No upload to a real Cloudinary account has been made.** The signature algorithm matches the documentation's examples; that Cloudinary accepts exactly these fields (a `public_id` with slashes, no upload preset, `type` left at its default) is not shown. Do this first when credentials exist.
2. **Cloudinary does not enforce the file type or size from the ticket.** `constraints` in the ticket is advice for the browser; the server checks only the *declared* type and size. Someone holding a ticket could post a different file, within the account's own limits. **Phase 6's completion step must verify what actually arrived (type and size, from Cloudinary's answer) before a file is recorded in Firestore, and delete it if it does not match.** Until then nothing records an upload, so a stray file is unreachable from the app but still counts against the Cloudinary quota.
3. **SHA-1** is Cloudinary's documented default and the algorithm of the verified examples; its documentation also accepts SHA-256, a one-line change to make once a real account can confirm it.
4. **No storage quota** (total bytes per plan or institution) exists yet; the 30-per-minute per-user limit is the only brake on ticket requests.
5. **Images only.** Documents and audio (Cloudinary's `raw` and `video` types, private delivery with signed URLs) belong to decision D7 and Phase 6.
