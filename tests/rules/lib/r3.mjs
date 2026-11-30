// The PREPARED tightened ruleset (migration step R3, firestore.rules.r3) described as a delta on the characterization table.
//
//   buildR3Cases()  =  the table for the current rules (tests/rules/lib/cases.mjs)
//                      + R3_OVERRIDES   the cases whose outcome R3 deliberately changes (every one of them ALLOW -> DENY, or the same
//                                       outcome with the data the app really writes)
//                      + R3-only cases  the bypass attempts and the "still works" payloads that only make sense for the tightened rules
//
// Everything R3 does not override must behave exactly as today: that is the proof that the tightening did not take away anything the
// app still does directly. Everything it overrides is a write the server API performs now (docs/phase-2/04-RULES-R3.md).
//
// Pure: no Firebase imports. Values that only the SDK can make (the server's clock, a Timestamp) are described as sentinels
// (sentinels.mjs) and turned into the real thing by resolveSentinels(), which the emulator runner (tests/rules/r3.rules.mjs) calls
// with the SDK's factories and the offline interpreter (offline.mjs) with its own.
import { TENANT_ROLES } from '../../../src/shared/permissions/tenant.js';
import { CLIENT_ACTIVITY_ACTIONS } from '../../../src/shared/audit/activityActions.js';
import { PAID_TODAY_TEMPLATE_IDS } from '../../../src/shared/templates/catalog.js';
import { TIER_IDS, tierRank } from '../../../src/shared/plans/tiers.js';
import { buildCases } from './cases.mjs';
import { ACTORS, INST, OTHER_INST, SEED } from './fixtures.mjs';
import { SERVER_TIME, timestamp } from './sentinels.mjs';

export { SERVER_TIME, timestamp, hasSentinel, resolveSentinels } from './sentinels.mjs';

// ------------------------------------------------------------------------------------------------------------- cast and seed
export const PAID_INST = 'instPaid'; // an institution on a paid plan, for the layout gate
const ADMIN = 'u_institution_admin';
const T = 'u_teacher';

export const R3_ACTORS = {
  ...ACTORS,
  // somebody whose account staff blocked: the server refuses their session, and they must not be able to un-block themselves
  blocked: { uid: 'u_blocked', role: null, verified: true, email: 'u_blocked@example.test', claims: {} },
};

const layout = (templateId) => ({ templateId });

/**
 * One institution on each remaining paid plan, and one on a plan id that the rules do not list. The set of plans becomes dynamic in
 * Phase 4 (Firestore `plans`), so an id the generated list does not know must count as NOT paid until the list is regenerated.
 * Each institution has the administrator `u_institution_admin` and a draft paper on the classic layout.
 */
export const PLAN_INSTITUTIONS = {
  instPro: 'professional',
  instInst: 'institution',
  instEnt: 'enterprise',
  instCustom: 'custom_gold',
};
const KNOWN_PAID_PLANS = TIER_IDS.filter((id) => tierRank(id) >= 1);

export const R3_SEED = {
  ...SEED,
  ...Object.fromEntries(
    Object.entries(PLAN_INSTITUTIONS).flatMap(([inst, plan]) => [
      [`institutions/${inst}`, { name: `School on the ${plan} plan`, createdBy: ADMIN, plan, aiUsed: 0 }],
      [`memberships/${ADMIN}_${inst}`, { uid: ADMIN, institutionId: inst, role: 'institution_admin' }],
      [
        `questionPapers/p_${inst}`,
        {
          institutionId: inst,
          createdBy: ADMIN,
          status: 'draft',
          title: `Paper of a ${plan} school`,
          design: layout('classic'),
        },
      ],
    ]),
  ),
  'users/u_blocked': { uid: 'u_blocked', displayName: 'Blocked person', status: 'blocked' },
  [`institutions/${PAID_INST}`]: { name: 'Gamma Institute', createdBy: ADMIN, plan: 'starter', aiUsed: 0 },
  [`memberships/${ADMIN}_${PAID_INST}`]: { uid: ADMIN, institutionId: PAID_INST, role: 'institution_admin' },
  [`memberships/${T}_${PAID_INST}`]: { uid: T, institutionId: PAID_INST, role: 'teacher' },
  'questionPapers/p_free_classic': {
    institutionId: INST,
    createdBy: T,
    status: 'draft',
    title: 'Classic layout',
    design: layout('classic'),
  },
  // an older paper that already uses a paid layout (made before a downgrade, or by the old app): it must stay editable
  'questionPapers/p_free_board': {
    institutionId: INST,
    createdBy: T,
    status: 'draft',
    title: 'Board layout (older)',
    design: layout('board'),
  },
  'questionPapers/p_paid_classic': {
    institutionId: PAID_INST,
    createdBy: T,
    status: 'draft',
    title: 'Paid institution',
    design: layout('classic'),
  },
  // an older paper with no design at all, in an institution on a paid plan
  'questionPapers/p_paid_nodesign': {
    institutionId: PAID_INST,
    createdBy: T,
    status: 'draft',
    title: 'No design (paid institution)',
  },
  // written by the server only
  'auditLogs/a1': { institutionId: INST, action: 'institution.create', actor: { type: 'user', uid: ADMIN } },
  [`usage/${INST}`]: {
    schemaVersion: 1,
    institutionId: INST,
    counters: { members: 9, papers: 0, questions: 0 },
    months: {},
  },
  // the account's own document that POST /api/institutions reads and writes (it makes the per-account cap race-proof)
  [`accountUsage/${ADMIN}`]: { schemaVersion: 1, uid: ADMIN, institutions: 1 },
};

// ---------------------------------------------------------------------------------------------- what the app really writes
const uidOf = (a) => a.uid ?? 'nobody';

/** ensureUserDoc() in src/legacy/services/authService.js */
export const profileAsTheAppWritesIt = (uid, over = {}) => ({
  uid,
  email: `${uid}@example.test`,
  displayName: 'New user',
  photoURL: '',
  status: 'active',
  prefs: { lang: 'en', theme: 'light', notify: { invitations: true, reviews: true, exports: false } },
  createdAt: SERVER_TIME,
  ...over,
});

/** logActivity() in src/legacy/services/activityService.js */
export const logAsTheAppWritesIt = (uid, over = {}) => ({
  institutionId: INST,
  userId: uid,
  action: 'paper.create',
  meta: { paperId: 'p1' },
  createdAt: SERVER_TIME,
  ...over,
});

/** savePaper() in src/legacy/services/paperService.js (the update that follows the item writes) */
export const paperSavedByTheEditor = (templateId, over = {}) => ({
  title: 'Edited',
  info: { examName: 'Mid term' },
  design: layout(templateId),
  sections: [{ id: 's1', title: 'A' }],
  setLabel: null,
  totals: { marks: 10, questions: 2 },
  updatedAt: SERVER_TIME,
  ...over,
});

// ------------------------------------------------------------------------------------------------------ what R3 changes
const deny = { allowed: () => false, weakness: undefined };

export const R3_OVERRIDES = [
  {
    group: 'users',
    name: 'create your own profile',
    reason: 'same outcome; the profile is written exactly as the app writes it (active, known fields only)',
    patch: { data: (a) => profileAsTheAppWritesIt(uidOf(a)) },
  },
  {
    group: 'users',
    name: "create somebody else's profile",
    reason:
      'same outcome; the profile is written as the app writes it, so that only the uid check can be what refuses it',
    patch: { data: () => profileAsTheAppWritesIt('u_victim') },
  },
  {
    group: 'institutions',
    name: 'create a free institution you own',
    reason: 'POST /api/institutions does this (per-account cap, usage counters, audit entry)',
    patch: deny,
  },
  {
    group: 'institutions',
    name: 'create with a 2-character name',
    reason: 'POST /api/institutions does this',
    patch: deny,
  },
  {
    group: 'memberships',
    name: 'bootstrap: create an institution and your admin membership in one batch',
    reason: 'the institution and its first membership are created by POST /api/institutions',
    patch: deny,
  },
  {
    group: 'memberships',
    name: 'join through a pending invitation',
    reason: 'POST /api/invitations/accept does this, and enforces the plan member limit',
    patch: deny,
  },
  {
    group: 'invitations',
    name: 'accept (status, acceptedBy, respondedAt only)',
    reason: 'accepting is the server call; the browser can only decline',
    patch: deny,
  },
  {
    group: 'questionBank',
    name: 'create',
    reason: 'POST /api/questions does this (role, plan limit, answer key, audit entry)',
    patch: deny,
  },
  {
    group: 'questionPapers',
    name: 'create a draft',
    reason: 'POST /api/papers does this (role, plan limit, layout gate, audit entry)',
    patch: deny,
  },
  {
    group: 'questionBank/history',
    name: "create inside another institution's question",
    reason: 'a history entry must carry the institution of the question it is written under',
    patch: deny,
  },
  {
    group: 'questionBank/history',
    name: 'create under a question that does not exist',
    reason: 'the question the entry belongs to must exist',
    patch: deny,
  },
  {
    group: 'questionPapers/versions',
    name: "create inside another institution's paper",
    reason: 'a version must carry the institution of the paper it is written under',
    patch: deny,
  },
  {
    group: 'questionPapers/versions',
    name: 'create under a paper that does not exist',
    reason: 'the paper the version belongs to must exist',
    patch: deny,
  },
  {
    group: 'activityLogs',
    name: 'create',
    reason:
      'same outcome; a feed entry must have the shape the app writes (the weakness itself remains, see R3_REMAINING_WEAKNESSES)',
    patch: { data: (a) => logAsTheAppWritesIt(uidOf(a)) },
  },
];

/** Weaknesses that R3 does NOT remove, and why. The offline test fails if a weakness is neither overridden nor listed here. */
export const R3_REMAINING_WEAKNESSES = [
  {
    group: 'activityLogs',
    name: 'create',
    why:
      'the activity feed stays browser-written (the admin screen reads it): R3 only stops invented actions, extra fields and ' +
      'back-dated times. A member can still write a true-looking entry for something that did not happen. The evidence trail is ' +
      '`auditLogs`, written by the server only; moving these actions server-side is Phase 3+ work.',
  },
];

// ----------------------------------------------------------------------------------------------------- R3-only cases
export function r3Extras({ scenario, only, isAdmin, isMember, uidOf: who, canEditPaper }) {
  const profileOf = (a, over) => profileAsTheAppWritesIt(who(a), over);
  const own = (uid) => (a) => a.uid === uid;

  // ------------------------------------------------------------------------------------------------ users
  scenario('users', 'R3: create a profile that is already blocked', {
    op: 'create',
    path: (a) => `users/${who(a)}`,
    data: (a) => profileOf(a, { status: 'blocked' }),
    actors: only('outsider', 'viewer'),
    allowed: () => false,
  });
  scenario('users', 'R3: create a profile with a status other than "active"', {
    op: 'create',
    path: (a) => `users/${who(a)}`,
    data: (a) => profileOf(a, { status: 'suspended' }),
    actors: only('outsider'),
    allowed: () => false,
  });
  scenario('users', 'R3: create a profile without a status', {
    op: 'create',
    path: (a) => `users/${who(a)}`,
    data: (a) => {
      const { status: _status, ...rest } = profileOf(a);
      return rest;
    },
    actors: only('outsider'),
    allowed: () => false,
  });
  for (const extra of ['role', 'superAdmin', 'plan', 'isAdmin'])
    scenario('users', `R3: create a profile with an extra "${extra}" field`, {
      op: 'create',
      path: (a) => `users/${who(a)}`,
      data: (a) => profileOf(a, { [extra]: 'x' }),
      actors: only('outsider'),
      allowed: () => false,
    });
  scenario('users', 'R3: create a profile whose uid field is somebody else', {
    op: 'create',
    path: (a) => `users/${who(a)}`,
    data: (a) => profileOf(a, { uid: 'u_victim' }),
    actors: only('outsider'),
    allowed: () => false,
  });
  scenario('users', 'R3: a blocked person sets their own status back to "active"', {
    op: 'update',
    path: 'users/u_blocked',
    data: { status: 'active' },
    actors: only('blocked'),
    allowed: () => false,
  });
  scenario('users', 'R3: a blocked person rewrites the whole profile with status "active"', {
    op: 'update',
    path: 'users/u_blocked',
    data: profileAsTheAppWritesIt('u_blocked'),
    actors: only('blocked'),
    allowed: () => false,
  });
  for (const field of ['status', 'email', 'createdAt', 'role', 'superAdmin'])
    scenario('users', `R3: change "${field}" of your own profile`, {
      op: 'update',
      path: 'users/u_teacher',
      data: { [field]: field === 'createdAt' ? timestamp(0) : 'changed' },
      actors: only('teacher'),
      allowed: () => false,
    });
  scenario('users', 'R3: update displayName, photoURL, prefs and updatedAt in one write (as the app does)', {
    op: 'update',
    path: 'users/u_teacher',
    data: {
      displayName: 'Renamed',
      photoURL: 'https://example.test/me.png',
      prefs: { lang: 'en' },
      updatedAt: SERVER_TIME,
    },
    actors: only('teacher', 'outsider'),
    allowed: own('u_teacher'),
  });

  // ------------------------------------------------------------------------------------------------ memberships
  scenario('memberships', "R3: change a colleague's role to something that is not a role", {
    op: 'update',
    path: `memberships/u_viewer_${INST}`,
    data: { role: 'banana' },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('memberships', "R3: change a colleague's role to a non-string", {
    op: 'update',
    path: `memberships/u_viewer_${INST}`,
    data: { role: 7 },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  for (const role of TENANT_ROLES)
    scenario('memberships', `R3: change a colleague's role to ${role}`, {
      op: 'update',
      path: `memberships/u_viewer_${INST}`,
      data: { role },
      actors: only('institution_admin', 'teacher'),
      allowed: isAdmin,
    });
  scenario('memberships', 'R3: create a membership for yourself by hand (the server does that)', {
    op: 'create',
    path: (a) => `memberships/${who(a)}_${INST}`,
    data: (a) => ({ uid: who(a), institutionId: INST, role: 'teacher', displayName: 'x', email: 'x@example.test' }),
    actors: only('outsider', 'super'),
    allowed: () => false,
  });
  scenario('memberships', 'R3: an administrator creates a membership for somebody else by hand', {
    op: 'create',
    path: `memberships/u_newbie_${INST}`,
    data: { uid: 'u_newbie', institutionId: INST, role: 'teacher', displayName: 'x', email: 'x@example.test' },
    actors: only('institution_admin'),
    allowed: () => false,
  });

  // ------------------------------------------------------------------------------------------------ invitations
  scenario(
    'invitations',
    'R3: accept on behalf of the invitee as an administrator, with the membership in the same batch',
    {
      op: 'batch',
      writes: [
        [
          'invitations/inv1',
          { status: 'accepted', institutionId: INST, role: 'teacher', email: 'invitee@example.test', invitedBy: ADMIN },
        ],
        [
          `memberships/u_invitee_${INST}`,
          { uid: 'u_invitee', institutionId: INST, role: 'teacher', invitationId: 'inv1' },
        ],
      ],
      actors: only('institution_admin', 'invitee'),
      allowed: () => false,
    },
  );

  // ------------------------------------------------------------------------------------- paper layout gate (paid ids)
  const freePaper = R3_SEED['questionPapers/p_free_classic'];
  const freeBoard = R3_SEED['questionPapers/p_free_board'];
  const paidMemberAllowed = (a, key) => key === 'teacher' || key === 'institution_admin'; // the two members of instPaid
  const layoutActors = only('teacher', 'teacher2', 'institution_admin', 'editor', 'viewer', 'outsider');
  const patchPaper = (name, id, data, allowed, actors = layoutActors) =>
    scenario('questionPapers', `R3: ${name}`, { op: 'update', path: `questionPapers/${id}`, data, actors, allowed });

  patchPaper('free institution, free layout', 'p_free_classic', { design: layout('modern') }, (a) =>
    canEditPaper(a, freePaper),
  );
  patchPaper('free institution, same layout again', 'p_free_classic', { design: layout('classic') }, (a) =>
    canEditPaper(a, freePaper),
  );
  for (const id of PAID_TODAY_TEMPLATE_IDS)
    patchPaper(
      `free institution, paid layout "${id}"`,
      'p_free_classic',
      { design: layout(id) },
      () => false,
      only('teacher', 'institution_admin'),
    );
  patchPaper(
    'free institution, paid layout "board" with other design fields',
    'p_free_classic',
    { design: { templateId: 'board', pageSize: 'A4' } },
    () => false,
    only('teacher'),
  );
  patchPaper(
    'free institution, layout removed from the design (falls back to the default)',
    'p_free_classic',
    { design: { pageSize: 'A4' } },
    (a) => canEditPaper(a, freePaper),
    only('teacher', 'outsider'),
  );
  patchPaper('older paper already on a paid layout keeps it (rename)', 'p_free_board', { title: 'Renamed' }, (a) =>
    canEditPaper(a, freeBoard),
  );
  patchPaper(
    'older paper already on a paid layout keeps it (same design written again)',
    'p_free_board',
    { design: { templateId: 'board', pageSize: 'A4' } },
    (a) => canEditPaper(a, freeBoard),
  );
  patchPaper(
    'older paper on a paid layout moves to another paid layout',
    'p_free_board',
    { design: layout('university') },
    () => false,
    only('teacher', 'institution_admin'),
  );
  patchPaper(
    'older paper on a paid layout moves to a free layout',
    'p_free_board',
    { design: layout('modern') },
    (a) => canEditPaper(a, freeBoard),
    only('teacher', 'institution_admin', 'outsider'),
  );
  patchPaper(
    'paper without any design gets a paid layout',
    'p_draft',
    { design: layout('board') },
    () => false,
    only('teacher', 'institution_admin'),
  );
  patchPaper(
    'paper without any design gets a free layout',
    'p_draft',
    { design: layout('classic') },
    (a) => canEditPaper(a, R3_SEED['questionPapers/p_draft']),
    only('teacher', 'institution_admin', 'outsider'),
  );
  patchPaper('paid institution, paid layout', 'p_paid_classic', { design: layout('board') }, paidMemberAllowed);
  patchPaper('paid institution, free layout', 'p_paid_classic', { design: layout('modern') }, paidMemberAllowed);
  patchPaper(
    'paid institution, paper without any design gets a paid layout',
    'p_paid_nodesign',
    { design: layout('board') },
    paidMemberAllowed,
    only('teacher', 'institution_admin', 'outsider'),
  );
  for (const [inst, plan] of Object.entries(PLAN_INSTITUTIONS)) {
    const unlocks = KNOWN_PAID_PLANS.includes(plan);
    const admins = only('institution_admin', 'teacher'); // only the administrator is a member of these institutions
    patchPaper(
      `${plan} plan, paid layout "board"`,
      `p_${inst}`,
      { design: layout('board') },
      (a, key) => unlocks && key === 'institution_admin',
      admins,
    );
    patchPaper(
      `${plan} plan, free layout "modern"`,
      `p_${inst}`,
      { design: layout('modern') },
      (a, key) => key === 'institution_admin',
      admins,
    );
  }
  // a design that is not a map names no layout, so there is nothing to price; the print and export screens read the layout from a map only
  patchPaper(
    'design set to null',
    'p_free_classic',
    { design: null },
    (a) => canEditPaper(a, freePaper),
    only('teacher', 'outsider'),
  );
  patchPaper(
    'design replaced by a string that names a paid layout',
    'p_free_classic',
    { design: 'board' },
    (a) => canEditPaper(a, freePaper),
    only('teacher', 'outsider'),
  );
  patchPaper(
    'save as the editor saves it (free layout)',
    'p_free_classic',
    paperSavedByTheEditor('classic'),
    (a) => canEditPaper(a, freePaper),
    only('teacher', 'teacher2', 'institution_admin', 'outsider'),
  );
  patchPaper(
    'save as the editor saves it (the paid layout an older paper already has)',
    'p_free_board',
    paperSavedByTheEditor('board'),
    (a) => canEditPaper(a, freeBoard),
    only('teacher', 'teacher2', 'institution_admin', 'outsider'),
  );
  patchPaper(
    'save as the editor saves it, switching to a paid layout',
    'p_free_classic',
    paperSavedByTheEditor('board'),
    () => false,
    only('teacher', 'institution_admin'),
  );
  patchPaper(
    'send a paper that already has a paid layout for review',
    'p_free_board',
    { status: 'review' },
    (a) => canEditPaper(a, freeBoard),
    only('teacher', 'teacher2', 'institution_admin', 'outsider'),
  );
  patchPaper(
    'send a paper for review while moving it to a paid layout',
    'p_free_classic',
    { status: 'review', design: layout('board') },
    () => false,
    only('teacher', 'institution_admin'),
  );

  // ------------------------------------------------------------------------------------------------ activity feed
  const logs = (name, data, allowed, actors = only('teacher')) =>
    scenario('activityLogs', `R3: ${name}`, { op: 'create', path: 'activityLogs/l_new', data, actors, allowed });
  for (const action of CLIENT_ACTIVITY_ACTIONS)
    logs(
      `entry "${action}"`,
      (a) => logAsTheAppWritesIt(who(a), { action }),
      isMember,
      only('teacher', 'viewer', 'outsider'),
    );
  logs(
    'entry with an invented action',
    (a) => logAsTheAppWritesIt(who(a), { action: 'institution.delete' }),
    () => false,
  );
  logs(
    'entry with an action that only looks like a real one',
    (a) => logAsTheAppWritesIt(who(a), { action: 'paper.create ' }),
    () => false,
  );
  logs(
    'entry with an extra field',
    (a) => ({ ...logAsTheAppWritesIt(who(a)), severity: 'high' }),
    () => false,
  );
  logs(
    'entry back-dated to 1970',
    (a) => logAsTheAppWritesIt(who(a), { createdAt: timestamp(0) }),
    () => false,
  );
  logs(
    'entry dated in the future',
    (a) => logAsTheAppWritesIt(who(a), { createdAt: timestamp(4102444800000) }),
    () => false,
  );
  logs(
    'entry with the time as a plain number',
    (a) => logAsTheAppWritesIt(who(a), { createdAt: 1700000000000 }),
    () => false,
  );
  logs(
    'entry without a time',
    (a) => {
      const { createdAt: _createdAt, ...rest } = logAsTheAppWritesIt(who(a));
      return rest;
    },
    () => false,
  );
  logs(
    'entry without meta',
    (a) => {
      const { meta: _meta, ...rest } = logAsTheAppWritesIt(who(a));
      return rest;
    },
    () => false,
  );
  logs(
    'entry whose meta is not a map',
    (a) => logAsTheAppWritesIt(who(a), { meta: 'paper p1' }),
    () => false,
  );
  logs(
    'entry whose meta is a list',
    (a) => logAsTheAppWritesIt(who(a), { meta: ['p1'] }),
    () => false,
  );
  logs(
    'entry with an empty meta',
    (a) => logAsTheAppWritesIt(who(a), { meta: {} }),
    isMember,
    only('teacher', 'outsider'),
  );
  logs(
    'entry with ten meta keys',
    (a) =>
      logAsTheAppWritesIt(who(a), { meta: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i])) }),
    isMember,
  );
  logs(
    'entry with eleven meta keys',
    (a) =>
      logAsTheAppWritesIt(who(a), { meta: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])) }),
    () => false,
  );
  logs(
    "entry in somebody else's name",
    () => logAsTheAppWritesIt('u_victim'),
    () => false,
    only('institution_admin', 'teacher'),
  );
  logs(
    'entry for an institution you are not in',
    (a) => logAsTheAppWritesIt(who(a), { institutionId: OTHER_INST }),
    (a, key) => key === 'adminB',
    only('teacher', 'adminB'),
  );
  logs(
    'entry with a user id of the wrong type',
    () => logAsTheAppWritesIt(7),
    () => false,
    only('teacher'),
  );

  // ------------------------------------------------------------------------------------- written by the server only
  for (const [coll, id] of [
    ['auditLogs', 'a1'],
    ['usage', INST],
    ['accountUsage', ADMIN],
  ]) {
    const actors = only('anon', 'outsider', 'institution_admin', 'super');
    scenario('server-only', `R3: read ${coll}`, { op: 'get', path: `${coll}/${id}`, actors, allowed: () => false });
    scenario('server-only', `R3: create ${coll}`, {
      op: 'create',
      path: `${coll}/new1`,
      data: { institutionId: INST, counters: { members: 0, papers: 0, questions: 0 } },
      actors,
      allowed: () => false,
    });
    scenario('server-only', `R3: change ${coll}`, {
      op: 'update',
      path: `${coll}/${id}`,
      data: { counters: { members: 0, papers: 0, questions: 0 } },
      actors,
      allowed: () => false,
    });
    scenario('server-only', `R3: delete ${coll}`, {
      op: 'delete',
      path: `${coll}/${id}`,
      actors,
      allowed: () => false,
    });
  }
  scenario('server-only', 'R3: a member lifts the member counter of their institution before inviting', {
    op: 'update',
    path: `usage/${INST}`,
    data: { 'counters.members': 0 },
    actors: only('institution_admin'),
    allowed: () => false,
  });
}

export function buildR3Cases() {
  return buildCases({ overrides: R3_OVERRIDES, extend: r3Extras, actors: R3_ACTORS });
}
