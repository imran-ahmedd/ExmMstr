#!/usr/bin/env node
// Derives the PREPARED tightened ruleset (migration step R3) from the deployable firestore.rules.
//
//   node scripts/rules-r3.mjs            write firestore.rules.r3          (npm run rules:r3)
//   node scripts/rules-r3.mjs --check    fail if firestore.rules.r3 is stale (npm run rules:r3:check, also run by `npm test`)
//
// firestore.rules.r3 is a CANDIDATE. Nothing in this repository deploys it: firebase.json still points at firestore.rules. It becomes
// the deployed file only at migration step R3, after the clients use the server APIs everywhere and the emulator suite is green
// (docs/phase-2/04-RULES-R3.md has the order and the rollback).
//
// Why a generator and not a second hand-edited copy: the candidate must differ from today's rules ONLY where this list says so, and every
// difference must be a tightening. Each edit below has a `kind` that tests/rules-r3.test.mjs checks structurally against the two files:
//   deny    the statement becomes `if false` (the server does this write now)
//   and     the statement keeps its old condition and gains extra conditions (it can only allow less than before)
//   narrow  one sub-condition is replaced by a stricter one (allowed set shrinks)
//   add     text that grants nothing by itself (comments, helper functions used by an `and` edit)
//   remove  helper functions that nothing uses any more
// Every `from` must occur exactly once in firestore.rules, so a change to today's rules that touches these places fails loudly here
// instead of producing a candidate that quietly means something else.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_ACTIVITY_ACTIONS } from '../src/shared/audit/activityActions.js';
import { TENANT_ROLES } from '../src/shared/permissions/tenant.js';
import { TIER_IDS } from '../src/shared/plans/tiers.js';
import { PAID_TODAY_TEMPLATE_IDS } from '../src/shared/templates/catalog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CURRENT_RULES = path.join(ROOT, 'firestore.rules');
export const R3_RULES = path.join(ROOT, 'firestore.rules.r3');

/** The fields the app writes when it creates a profile (ensureUserDoc in src/legacy/services/authService.js). */
export const PROFILE_CREATE_KEYS = ['uid', 'email', 'displayName', 'photoURL', 'status', 'prefs', 'createdAt'];
/** The fields a signed-in person may change on their own profile afterwards (updateUserProfile, savePrefs). */
export const PROFILE_UPDATE_KEYS = ['displayName', 'photoURL', 'prefs', 'updatedAt'];
/** The fields of an activity-log entry (logActivity in src/legacy/services/activityService.js). */
export const ACTIVITY_LOG_KEYS = ['institutionId', 'userId', 'action', 'meta', 'createdAt'];
export const PAID_PLAN_IDS = TIER_IDS.filter((id) => id !== 'free');

const list = (items) => `[${items.map((item) => `'${item}'`).join(', ')}]`;

const BANNER = `// EXAM MASTER security rules - PREPARED TIGHTENED SET (migration step R3). NOT DEPLOYED.
// Generated from firestore.rules by scripts/rules-r3.mjs (npm run rules:r3): do not edit by hand. What changes and why:
// docs/phase-2/04-RULES-R3.md. Deploy it only after every client uses the server APIs and the emulator suite is green
// (npm run test:rules:r3:emulator); the order and the rollback are in that document.
`;

export const R3_EDITS = [
  {
    id: 'banner',
    kind: 'add',
    from: '// EXAM MASTER security rules.\n',
    to: `${BANNER}//\n// EXAM MASTER security rules.\n`,
  },

  // ---------------------------------------------------------------------------------------------------------------- users
  {
    id: 'users-create',
    kind: 'and',
    from: `      allow create: if signedIn() && request.auth.uid == uid;
`,
    to: `      allow create: if signedIn() && request.auth.uid == uid
        && request.resource.data.uid == uid
        && request.resource.data.status == 'active'
        && request.resource.data.keys().hasOnly(${list(PROFILE_CREATE_KEYS)});
`,
  },
  {
    id: 'users-update',
    kind: 'and',
    from: `      allow update: if signedIn() && request.auth.uid == uid && request.resource.data.uid == resource.data.uid;
`,
    to: `      allow update: if signedIn() && request.auth.uid == uid && request.resource.data.uid == resource.data.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(${list(PROFILE_UPDATE_KEYS)});
`,
  },

  // ----------------------------------------------------------------------------------------------------------- institutions
  {
    id: 'institutions-create',
    kind: 'deny',
    from: `      allow create: if signedIn()
        && request.resource.data.createdBy == request.auth.uid
        && request.resource.data.plan == 'free'
        && request.resource.data.aiUsed == 0
        && request.resource.data.name is string
        && request.resource.data.name.size() >= 2;
`,
    to: `      // R3: institutions are created by POST /api/institutions (per-account cap, usage counters, audit entry), never by the browser.
      allow create: if false;
`,
  },

  // ----------------------------------------------------------------------------------------------------------- memberships
  {
    id: 'memberships-helpers',
    kind: 'remove',
    from: `    function creatorBootstrap(d) {
      return d.role == 'institution_admin'
        && getAfter(/databases/$(database)/documents/institutions/$(d.institutionId)).data.createdBy == request.auth.uid;
    }
    function acceptsInvitation(d) {
      let inv = get(/databases/$(database)/documents/invitations/$(d.invitationId)).data;
      return emailVerified()
        && inv.email == request.auth.token.email
        && inv.status == 'pending'
        && inv.institutionId == d.institutionId
        && inv.role == d.role;
    }

`,
    to: `    // R3: memberships are created only by the server (the creator's admin membership by POST /api/institutions, an invited person's by
    // POST /api/invitations/accept, which is where the plan's member limit is enforced). The browser still changes roles and removes.
`,
  },
  {
    id: 'memberships-create',
    kind: 'deny',
    from: `      allow create: if signedIn()
        && request.resource.data.uid == request.auth.uid
        && mid == request.auth.uid + '_' + request.resource.data.institutionId
        && (creatorBootstrap(request.resource.data) || acceptsInvitation(request.resource.data));
`,
    to: `      allow create: if false;
`,
  },
  {
    id: 'memberships-update',
    kind: 'and',
    from: `        && resource.data.uid != request.auth.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['role']);
`,
    to: `        && resource.data.uid != request.auth.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['role'])
        && request.resource.data.role in ${list(TENANT_ROLES)};
`,
  },

  // ----------------------------------------------------------------------------------------------------------- invitations
  {
    id: 'invitations-comment',
    kind: 'add',
    from: `      allow update: if signedIn() && (
        isAdminOf(resource.data.institutionId)
`,
    to: `      // R3: the invited person can only DECLINE here; accepting is POST /api/invitations/accept (it creates the membership).
      allow update: if signedIn() && (
        isAdminOf(resource.data.institutionId)
`,
  },
  {
    id: 'invitations-update',
    kind: 'narrow',
    from: `            && request.resource.data.status in ['accepted', 'declined']
`,
    to: `            && request.resource.data.status == 'declined'
`,
  },

  // ---------------------------------------------------------------------------------------------------------- question bank
  {
    id: 'questions-create',
    kind: 'deny',
    from: `      allow create: if signedIn()
        && canWriteQuestions(roleIn(request.resource.data.institutionId))
        && request.resource.data.createdBy == request.auth.uid
        && request.resource.data.status == 'active';
`,
    to: `      // R3: questions are created by POST /api/questions (role, plan limit on questions, answer key, audit entry), never by the browser.
      allow create: if false;
`,
  },

  {
    id: 'history-create',
    kind: 'and',
    from: `        allow create: if signedIn()
          && canWriteQuestions(roleIn(request.resource.data.institutionId))
          && request.resource.data.createdBy == request.auth.uid;
`,
    to: `        // R3: a history entry must carry the institution of the question it is written under, and that question must exist. Today any
        // institution's administrator can plant documents in another institution's question (found by the rules table, see the R3 document).
        allow create: if signedIn()
          && canWriteQuestions(roleIn(request.resource.data.institutionId))
          && request.resource.data.createdBy == request.auth.uid
          && get(/databases/$(database)/documents/questionBank/$(qid)).data.institutionId == request.resource.data.institutionId;
`,
  },

  // ---------------------------------------------------------------------------------------------------------- question papers
  {
    id: 'papers-helpers',
    kind: 'add',
    from: `    match /questionPapers/{pid} {
`,
    to: `    // R3: a paid layout can be put on a paper only by an institution on a paid plan. A paper that already uses one keeps working (an
    // unchanged layout is never refused), and a paper with no design at all (older data) is not affected. The id lists are generated
    // from src/shared (templates/catalog.js PAID_TODAY_TEMPLATE_IDS, plans/tiers.js) by scripts/rules-r3.mjs. The gate checks the layout
    // ID (what the plan sells); individual design settings cannot be priced by a rule.
    function hasLayout(d) { return 'design' in d && d.design is map; }
    function layoutId(d) { return d.design.get('templateId', 'classic'); }
    function paidPlan(inst) {
      return get(/databases/$(database)/documents/institutions/$(inst)).data.plan in ${list(PAID_PLAN_IDS)};
    }
    function paidLayoutBlocked(o, n) {
      return hasLayout(n)
        && layoutId(n) in ${list(PAID_TODAY_TEMPLATE_IDS)}
        && !(hasLayout(o) && layoutId(o) == layoutId(n))
        && !paidPlan(o.institutionId);
    }

    match /questionPapers/{pid} {
`,
  },
  {
    id: 'papers-create',
    kind: 'deny',
    from: `      allow create: if signedIn()
        && canWritePapers(roleIn(request.resource.data.institutionId))
        && request.resource.data.createdBy == request.auth.uid
        && request.resource.data.status == 'draft';
`,
    to: `      // R3: papers are created by POST /api/papers (role, plan limit on papers, layout gate, audit entry), never by the browser.
      allow create: if false;
`,
  },
  {
    id: 'papers-update',
    kind: 'and',
    from: `        && paperUpdate(resource.data, request.resource.data);
`,
    to: `        && paperUpdate(resource.data, request.resource.data)
        && !paidLayoutBlocked(resource.data, request.resource.data);
`,
  },
  {
    id: 'versions-create',
    kind: 'and',
    from: `        allow create: if signedIn()
          && canVersion(roleIn(request.resource.data.institutionId))
          && request.resource.data.createdBy == request.auth.uid;
`,
    to: `        // R3: a version must carry the institution of the paper it is written under, and that paper must exist (same finding as history).
        allow create: if signedIn()
          && canVersion(roleIn(request.resource.data.institutionId))
          && request.resource.data.createdBy == request.auth.uid
          && get(/databases/$(database)/documents/questionPapers/$(pid)).data.institutionId == request.resource.data.institutionId;
`,
  },

  // --------------------------------------------------------------------------------------------------------------- activity
  {
    id: 'activity-create',
    kind: 'and',
    from: `      allow read: if signedIn() && canSeeLogs(roleIn(resource.data.institutionId));
      allow create: if isMember(request.resource.data.institutionId) && request.resource.data.userId == request.auth.uid;
`,
    to: `      allow read: if signedIn() && canSeeLogs(roleIn(resource.data.institutionId));
      // R3: the browser still writes the activity feed, but only entries of the shape the app writes: no invented actions, no extra
      // fields, no back-dated time. The feed is a convenience, not evidence: the evidence is \`auditLogs\`, written only by the server.
      allow create: if isMember(request.resource.data.institutionId) && request.resource.data.userId == request.auth.uid
        && request.resource.data.keys().hasOnly(${list(ACTIVITY_LOG_KEYS)})
        && request.resource.data.action in ${list(CLIENT_ACTIVITY_ACTIONS)}
        && request.resource.data.meta is map
        && request.resource.data.meta.size() <= 10
        && request.resource.data.createdAt == request.time;
`,
  },
];

/** Applies every edit to the text of firestore.rules. Each `from` must match exactly once. */
export function renderR3Rules(current, edits = R3_EDITS) {
  let text = current;
  for (const edit of edits) {
    const first = text.indexOf(edit.from);
    if (first === -1) throw new Error(`R3 edit "${edit.id}": the text it replaces is not in firestore.rules any more`);
    if (text.indexOf(edit.from, first + 1) !== -1)
      throw new Error(`R3 edit "${edit.id}": the text it replaces occurs more than once in firestore.rules`);
    text = text.slice(0, first) + edit.to + text.slice(first + edit.from.length);
  }
  return text;
}

export const readCurrentRules = () => readFileSync(CURRENT_RULES, 'utf8');

// ---------------------------------------------------------------------------------------------------------------- command line
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const generated = renderR3Rules(readCurrentRules());
  if (process.argv.includes('--check')) {
    let committed = '';
    try {
      committed = readFileSync(R3_RULES, 'utf8');
    } catch {
      /* missing file: reported below */
    }
    if (committed !== generated) {
      console.error('firestore.rules.r3 is stale or missing. Run `npm run rules:r3` and commit the result.');
      process.exit(1);
    }
    console.log('firestore.rules.r3 is up to date.');
  } else {
    writeFileSync(R3_RULES, generated);
    console.log(`Wrote ${path.relative(ROOT, R3_RULES)} (${generated.split('\n').length - 1} lines).`);
  }
}
