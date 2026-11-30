# HANDOFF — where Phase 2 stands and what happens next

2026-11-30 · branch `phase-2b` (24 commits after the tag `phase-2a`). The evidence is in [`phase-2/01-PHASE-2-PROGRESS.md`](phase-2/01-PHASE-2-PROGRESS.md).

## বাংলায় সারসংক্ষেপ

ফেজ ২-এর কোড লেখা হয়েছে এবং এখানে যতটা সম্ভব যাচাই করা হয়েছে: ৫০৬টি ইউনিট টেস্ট, ৩৫টি ব্রাউজার টেস্ট এবং আসল Firebase Admin SDK-র ১১টি টেস্ট পাস করেছে। তবুও ফেজ ২ **এখনো গৃহীত হয়নি**: আসল Firebase প্রজেক্ট, Firestore emulator, হোস্টিং আর Cloudinary ছাড়া কিছু ধাপ যাচাই করা যায়নি। `tvexam` প্রজেক্টে কোনো ডিপ্লয় বা পরিবর্তন করা হয়নি; পুরনো অ্যাপ আগের মতোই চলে।

এখন আপনার কাজ (এই ক্রমে):

1. প্রজেক্টটি GitHub-এ পুশ করুন (শুধু `phase-2b` ব্রাঞ্চ)। CI প্রথমবার Firestore rules আসল emulator-এ চালাবে। এটাই সবচেয়ে সহজ ও বিনামূল্যের যাচাই; ফলাফলের লগ নতুন চ্যাটে দিন।
2. Firebase-এ একটি ফ্রি **staging** প্রজেক্ট খুলুন (ধাপগুলো নিচে আছে) এবং তার project id জানান।
3. জানান: `tvexam`-এ কি আসল ব্যবহারকারী বা ডেটা আছে, আর প্রজেক্টটি কি অন্য অ্যাপের (TechVerseCourse) সাথে শেয়ার করা?
4. সার্ভার কোথায় চলবে (D3) ঠিক করুন। GitHub Pages সার্ভার চালাতে পারে না; সেটা শুধু পুরনো অ্যাপ হোস্ট করে।

## State in five lines

1. Phase 2 is built and verified offline. It is **not accepted** (the exit gate has four open lines).
2. The old app works as before. The new server (`/api/*`) exists but the app does not use it yet (`NEXT_PUBLIC_USE_SERVER_WRITES=false`), and the tightened rules R3 are **prepared, not deployed**. `firestore.rules` is functionally the original (one comment changed).
3. Nothing was pushed, deployed or changed in `tvexam`; no production data was touched.
4. Never run: the Firestore emulator, any real Firebase project, a host, a real Cloudinary account, the CI on GitHub, an independent review.
5. Deferred on purpose: WP 2.8 (UI foundation) and 2.9b (search and "load more").

## What I need from you

Only the first four block work. Each says what it unblocks.

| # | Question | Why it matters | My recommendation |
| --- | --- | --- | --- |
| 1 | Does `tvexam` hold **real users or data**? Is it **shared** with another app (my notes say TechVerseCourse)? | Decides how careful R2 and R3 must be. A shared project must never get R3 (it would break the other app's writes, S-01). If there is real data, the backup adapter jumps the queue: **today nothing can back up this project** (see "Things to remember") | — |
| 2 | Create a free **staging** Firebase project (steps below) and tell me its id | Every real test happens there. The master prompt forbids testing on production | Do it now; the Spark plan is enough |
| 3 | **D3: where does the server run?** | R2 (the app using the server) cannot happen without a host that runs Node. See the table below | Run the D8 spike on **Netlify Free** first |
| 4 | **D4: template gating.** The master prompt's catalog lists the board, university, coaching, madrasa and training layouts as **Free**; the live app locks them behind paid plans | The server's layout gate and R3 must enforce one of the two | Keep what the live app does (locked). Opening them later is easy; locking them after people have used them is not |
| 5 | Institution cap per account (today **3**, the env var `MAX_INSTITUTIONS_PER_USER`) | Stops one account from creating unlimited institutions (S-03). No code change to alter it | Confirm 3 |
| later | **D5** AI keys: keep them in the browser, or seal them on the server (the vault is built) · **D7** private file storage (Backblaze B2 or Cloudinary) · **D11** AI credits monthly or lifetime | D5 before Phase 3 touches the AI page; D7 before Phase 6 (attachments and voice are refused until then); D11 before Phase 4 (billing) | D5: seal on the server once the host exists, keep today's behaviour until then |

### D3 in numbers: what each host's own documentation says (read 2026-11-29)

| Host | What it says | For EXAM MASTER |
| --- | --- | --- |
| GitHub Pages | static files only | keeps serving the old Vite build (the rollback); cannot run `/api` |
| **Netlify Free** | "300 credits/month with credit hard limit" and "You'll never be charged for the Free plan" ([credit plans](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/)). That page does not say whether a card is asked at sign-up, or what happens to a site when the credits run out: look when you sign up | the first candidate. Support for Next.js 16 and the Admin SDK is **not verified**: that is what the spike checks |
| Vercel Hobby | Terms of Service, section 4: "You shall only use the Services under a Hobby plan for your personal or non-commercial use." ([terms](https://vercel.com/terms)) | EXAM MASTER sells plans, so Hobby does not fit the product |
| Cloudflare Workers (OpenNext adapter) | its page lists "Node.js in Middleware" as not yet supported and recommends `vinext` for new apps ([page](https://developers.cloudflare.com/workers/framework-guides/web-apps/opennext/index.md)) | Next.js 16's `proxy.js` runs on **Node.js** (`runtime` cannot be set there) and ours sets the CSP nonce, so expect changes. Lowest confidence |
| any Node host | the server is `next start` on Node 22 | works in principle wherever that runs |

**The D8 spike** (the compatibility test, about an hour): deploy the staging build to the candidate with the staging project's settings, then check `GET /api/health` says `firebaseConfigured: true`, a session can be created, one institution can be created, a page carries a CSP nonce, and `/api/csp-report` receives a report. Settings: [`phase-2/03-SERVER-FOUNDATION.md`](phase-2/03-SERVER-FOUNDATION.md) sections 2 and 14.

### Creating the staging project (free, about 10 minutes)

1. <https://console.firebase.google.com> → Add project (e.g. `exam-master-staging`; Analytics not needed). **Stay on the Spark plan.**
2. Authentication → Sign-in method: enable **Email/Password** and **Google**. Later, Settings → Authorized domains: add the host's domain.
3. Firestore Database → Create database → **production mode**, in a region near Bangladesh (for example Mumbai, `asia-south1`).
4. Project settings → Your apps → add a **Web app**; its config values become the `NEXT_PUBLIC_FIREBASE_*` settings of the staging build.
5. Project settings → Service accounts → **Generate new private key**. Copy `project_id`, `client_email` and `private_key` into the host's secret settings as `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`. **Never commit the JSON file.**
6. Deploy today's rules and the indexes to **staging**: `firebase deploy --only firestore:rules,firestore:indexes --project <staging id>`.

> **Trap:** `.firebaserc` makes `tvexam` the **default** project, so a bare `firebase deploy` or `npm run deploy:firestore` goes to production. Always pass `--project <id>` until staging has been verified.

## Do this first: push to GitHub (a free emulator run)

1. Use the repository that will also serve GitHub Pages (public, as the README says). In the unzipped folder, which contains the whole history:
   `git remote add origin https://github.com/<you>/<repo>.git` then `git push -u origin phase-2b`.
   **Push only `phase-2b`.** A push to `main` runs `deploy.yml` and publishes the old app to GitHub Pages; do that on purpose, later.
2. Open the repository's **Actions** tab. The workflow `CI` runs five jobs on that push:
   - `Lint, format, unit tests, build`, `Dependency audit gate` and `Session API (Auth emulator)` ran green here with the same commands;
   - `Firestore rules (emulator)` and `Firestore rules R3 candidate (emulator, advisory)` are the **first real run of the rules**. A red result is information: the cause may be the rules, the case table, my interpreter of the rules language or the workflow. **Read the log case by case before deciding which.**
3. The workflow has never run on GitHub, so a small mistake in it is possible; the action versions were looked up, nothing more. Give the next chat the log of any red job.

## How to continue in a new chat

1. Start a **new chat**, upload `exam-master-phase2b.zip`, and write *"Phase 2 চালিয়ে যাও"*. The project, the 9-phase plan and the constraints are remembered; this file gives the exact state.
2. *Optional.* To run the Firestore emulator suites inside that chat, allow `storage.googleapis.com` in the network settings **before** starting it (a chat keeps the network it started with). It is used only to download the emulator program, and has nothing to do with Firebase Storage. If the CI run works for you, you do not need this.

**First actions for the assistant, in order**

1. `unzip`, `npm ci`, then `npm test` (expect **506**), `npm run lint` (0 errors, 9 warnings), `npm run build && npm run build:next && npm run test:e2e` (expect **35**).
2. The emulator results: read the CI logs, or run `npx --yes firebase-tools@15.37.0 emulators:exec --only firestore --project demo-exam-master "npm run test:rules"` and the `:r3` variant. Treat every disagreement as a finding to understand.
3. Write the Firestore-emulator suite for the quota code (the fake-Firestore tests in `tests/server` are the template): races, `ABORTED` and contention, `count()` inside a transaction, and ten parallel `POST /api/institutions` from one account must give at most the cap. The cap carries a second protection (`accountUsage/{uid}`) because nobody knows yet whether Firestore blocks a new document from joining the range of a counted query inside a transaction; the emulator is where to find out whether that second protection is needed (it is harmless either way: one extra document write when an institution is created).
4. The D8 spike on the chosen host with the staging project.
5. The re-authentication dialog in the old app (the rest of WP 2.5), then **R2 on staging**.
6. The signed-in checklist below, then **R3 on staging**, then decide about production.
7. The first upload to a real (staging) Cloudinary account.
8. Then WP 2.8 with the first ported screen (Phase 3), and 2.9b.

## R2, then R3

**R2** (the app uses the server): the host runs the server (D3 and the spike passed); the Admin credentials and `APP_ORIGIN` are set; `/api/health` says `firebaseConfigured: true`; **the re-authentication dialog exists** (a session needs a sign-in from the last 5 minutes, so without the dialog everybody who is already signed in must sign out and in once); a staging walk-through passed; then build with `NEXT_PUBLIC_USE_SERVER_WRITES=true` and bump `NEXT_PUBLIC_BUILD_ID`.

**R3** (the rules refuse what the server now does): only after R2, after old clients are gone (a browser that cached the old build still writes directly, and R3 would refuse it), after the R3 emulator job is green and was read case by case, and after a staging run. Production last, in a commit that puts `firestore.rules.r3` into `firestore.rules`, to a Firebase project of EXAM MASTER's own. The whole checklist and the rollback: [`phase-2/04-RULES-R3.md`](phase-2/04-RULES-R3.md).

## The signed-in checklist (by hand, on staging)

The automated suite can only reach the signed-out screens. Do each step with the switch **off** (today's behaviour) and **on**, and compare with the GitHub Pages build:

1. Register with e-mail, receive the verification mail, sign in; Google sign-in; forgot password.
2. Create an institution (a logo by URL, and by upload as today).
3. Dashboard: the six newest papers and the counts.
4. Question bank: add one question of each family, edit, delete; bulk import (CSV, XLSX, DOCX).
5. Paper: create, add sections and questions, live preview and page breaks, print and PDF, Word export, answer key, sets.
6. Layouts: a free layout works; a paid layout on the free plan is refused with a clear message (switch on; allowed with it off until R3).
7. Team: invite by e-mail, accept from a second account, change a role, decline an invitation.
8. Plan limits: reach the question, paper and member limits on purpose; the message is clear in Bengali and English.
9. The activity feed shows entries.
10. PWA: install, the offline page, the update after a new build id.
11. Sign out on all devices (switch on).
12. Bengali and English, and a phone-width screen.
13. In the browser console of every screen: no Content-Security-Policy violation report (the policy is in report-only mode; enforcing comes only after this).

## Things to remember

- **No backup.** The engine in `src/server/backup` has no Firestore adapter and no file store beyond a local folder, and managed Firestore backups need a paid plan. Until an adapter and a place for the files (Backblaze B2, decision D7, or a private GitHub repository artifact, as the zero-cost addendum proposes) exist, **nothing here can restore production data**. If `tvexam` holds real data this is the most urgent open item.
- **S-01.** Never deploy R3 to a shared Firebase project. Never deploy rules or indexes anywhere before the emulator and staging runs.
- **The accepted advisories expire on 2027-01-31.** `security/audit-baseline.json` lists them with reasons (`xlsx`, replaced in Phase 5.1; `undici` and `@grpc/grpc-js`, only in the Node build of the Firebase web SDK). After that date `npm run audit:gate` fails until they are fixed or renewed with a reason.
- **The rate limiter is per process**, so on a serverless host each instance counts alone. It stops accidents, not a determined attacker. A durable limiter is needed before real traffic.
- **What the server cannot enforce yet:** exports and AI credits (done in the browser); the activity feed (written by the browser); deletes (the plan counters can only be too high, and the server recounts before it ever refuses).
- **Cloudinary.** The first real upload must confirm that the fields we sign are accepted, and whether SHA-256 works. Cloudinary does not enforce file type or size from the ticket, so Phase 6's completion step must verify what arrived ([`phase-2/03-SERVER-FOUNDATION.md`](phase-2/03-SERVER-FOUNDATION.md) section 17). The old unsigned upload preset is still in the public bundle.
- **The bundle** is about 12 kB gzip larger since zod 4 (main chunk 471.7 kB, 154.7 kB gzip).
- `.env.production` is committed on purpose (public identifiers only). `deploy.yml` is the original, unchanged.
- `functions/` is reference only on the free plan (S-19 unchanged).

## An independent review is still missing

A fresh reader of `src/server/**`, the session flow and `firestore.rules.r3` is the most valuable thing that has not happened. It was started twice and stopped both times by the account's usage limit before it produced anything. Ask for it in the new chat (give the reviewer the code, not my conclusions), or have a person who knows Firebase security read `diff firestore.rules firestore.rules.r3` and `src/server/data`. I did read the server once more myself before the last code commit (the progress report, "Self-review"). It found one real weakness, the institution cap, which is fixed; that is a reason to expect a stranger to find more, not a substitute for one.

## Deferred on purpose

- **WP 2.8, UI foundation.** Tailwind's base reset and shadcn's CSS variables would restyle the old screens in the same page. Do it with the first ported screen, where the difference can be seen.
- **WP 2.9b, "load more" and search.** They change what people see and need a real Firestore (indexes, cursors) to check. The paper library still shows the newest 300 papers, as it always did.

## Hard constraints (do not break)

JavaScript only · Firestore is the primary database · **no Firebase Storage** (ESLint and the tests enforce it) · **zero cost: no Blaze, no payment card, no Cloud Functions deploy** · secrets only on the server · permissions and limits enforced on the server, never only in the UI · never fake payments or sign-in · never deploy rules or indexes before the emulator and staging checks · never delete or reset production data · test each stage before the next · a feature is complete only when its main workflow works.

## Where things are

| Need | Look at |
| --- | --- |
| Audit, findings, architecture, migration, roadmap | `docs/phase-1/` |
| Zero-cost decisions and the free-quota maths | `docs/phase-2/00-ZERO-COST-ADDENDUM.md` |
| What is done, verified, not verified; the exit gate; the findings | `docs/phase-2/01-PHASE-2-PROGRESS.md` |
| The rules test suite and what it found | `docs/phase-2/02-RULES-CHARACTERIZATION.md` |
| The server: settings, endpoints, sessions, quotas, audit, limits, CSP, uploads | `docs/phase-2/03-SERVER-FOUNDATION.md` |
| The tightened rules, their checks and the deploy checklist | `docs/phase-2/04-RULES-R3.md`, `firestore.rules.r3` |
| Permissions, plans, templates, input schemas | `src/shared` |
| Server code and its tests | `src/server`, `tests/server` |
| The old app, unchanged in behaviour | `src/legacy` (the Vite build still builds it) |
| The Next.js shell and `/api` routes | `src/app`, `src/proxy.js`, `next.config.mjs` |
| Original baseline and the end of Part A | git tags `legacy-v0.1.0`, `phase-2a` |
