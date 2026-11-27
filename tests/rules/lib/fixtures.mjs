// Test data for the Firestore rules characterization suite (see docs/phase-2/02-RULES-CHARACTERIZATION.md).
// Pure data, no Firebase imports, so the offline tests in tests/rules-harness.test.mjs can check it without the emulator.
import { TENANT_ROLES } from '../../../src/shared/permissions/tenant.js';

export const PROJECT_ID = 'demo-exam-master'; // "demo-" projects never touch the real Firebase
export const INST = 'instA'; // the institution all role actors belong to
export const OTHER_INST = 'instB'; // a second tenant, used for isolation checks

// Every kind of caller. `role` is the role in INST (null = no membership there). `uid` undefined = not signed in.
const person = (uid, role, extra = {}) => ({
  uid,
  role,
  verified: true,
  email: `${uid}@example.test`,
  claims: {},
  ...extra,
});

export const ACTORS = {
  anon: { uid: undefined, role: null, verified: false, email: undefined, claims: {} },
  outsider: person('u_outsider', null),
  ...Object.fromEntries(TENANT_ROLES.map((role) => [role, person(`u_${role}`, role)])),
  teacher2: person('u_teacher2', 'teacher'), // a second teacher: owns nothing in the seed
  // a member whose role is not one of the eight (old data, a hand-made document): holds the rights of membership and no role right
  unknownRole: person('u_unknownRole', 'banana'),
  adminB: person('u_adminB', null), // administrator of ANOTHER institution
  super: person('u_super', null, { claims: { superAdmin: true } }),
  invitee: person('u_invitee', null, { email: 'invitee@example.test' }), // has a pending invitation to INST
  inviteeUnverified: person('u_invitee', null, { email: 'invitee@example.test', verified: false }),
};

/** Token claims for @firebase/rules-unit-testing's authenticatedContext(uid, token). */
export const tokenFor = (actor) => ({
  ...(actor.email ? { email: actor.email } : {}),
  email_verified: !!actor.verified,
  ...actor.claims,
});

// The nine collections that share one wildcard rule (`isAcademic` in firestore.rules)
export const ACADEMIC = [
  'branches',
  'departments',
  'classes',
  'groups',
  'subjects',
  'sessions',
  'chapters',
  'topics',
  'examinations',
];

const T = 'u_teacher';
const E = 'u_editor';
const V = 'u_viewer';
const H = 'u_department_head';
const ADMIN = 'u_institution_admin';
const inInst = { institutionId: INST };

/** Documents that exist before every case. path -> data. */
export const SEED = {
  [`institutions/${INST}`]: { name: 'Alpha School', createdBy: ADMIN, plan: 'free', aiUsed: 0 },
  [`institutions/${OTHER_INST}`]: { name: 'Beta College', createdBy: 'u_adminB', plan: 'free', aiUsed: 0 },

  ...Object.fromEntries(
    [...TENANT_ROLES.map((role) => [`u_${role}`, role]), ['u_teacher2', 'teacher'], ['u_unknownRole', 'banana']].map(
      ([uid, role]) => [`memberships/${uid}_${INST}`, { uid, institutionId: INST, role }],
    ),
  ),
  [`memberships/u_adminB_${OTHER_INST}`]: { uid: 'u_adminB', institutionId: OTHER_INST, role: 'institution_admin' },

  'users/u_teacher': { uid: T, displayName: 'Teacher' },

  'invitations/inv1': {
    email: 'invitee@example.test',
    institutionId: INST,
    role: 'teacher',
    status: 'pending',
    invitedBy: ADMIN,
  },
  // the same person's invitation that was answered long ago: it must not be usable a second time
  'invitations/inv_done': {
    email: 'invitee@example.test',
    institutionId: INST,
    role: 'teacher',
    status: 'accepted',
    invitedBy: ADMIN,
  },

  ...Object.fromEntries(ACADEMIC.map((c) => [`${c}/seed`, { ...inInst, name: 'Seed' }])),

  'questionBank/q_teacher': { ...inInst, createdBy: T, status: 'active', text: 'A question', favoritedBy: [] },
  'questionBank/q_teacher/history/h1': { ...inInst, createdBy: T },
  // written by somebody who has been demoted to a viewer since: authorship alone must not keep any right
  'questionBank/q_viewer': {
    ...inInst,
    createdBy: V,
    status: 'active',
    text: 'Written by a viewer-to-be',
    favoritedBy: [],
  },
  'answerKeys/k1': { ...inInst, questionId: 'q_teacher', answer: 'A' },

  'questionPapers/p_draft': { ...inInst, createdBy: T, status: 'draft', title: 'Draft by the teacher' },
  'questionPapers/p_review': { ...inInst, createdBy: T, status: 'review', title: 'In review (teacher)' },
  'questionPapers/p_approved': { ...inInst, createdBy: E, status: 'approved', title: 'Approved (editor)' },
  'questionPapers/p_published': { ...inInst, createdBy: E, status: 'published', title: 'Published (editor)' },
  'questionPapers/p_draft_editor': { ...inInst, createdBy: E, status: 'draft', title: 'Draft by the editor' },
  'questionPapers/p_draft_viewer': { ...inInst, createdBy: V, status: 'draft', title: 'Draft by a viewer-to-be' },
  'questionPapers/p_draft_head': { ...inInst, createdBy: H, status: 'draft', title: 'Draft by the department head' },
  'questionPapers/p_draft/items/i1': { ...inInst, order: 1 },
  'questionPapers/p_review/items/i1': { ...inInst, order: 1 },
  'questionPapers/p_approved/items/i1': { ...inInst, order: 1 },
  'questionPapers/p_published/items/i1': { ...inInst, order: 1 },
  'questionPapers/p_draft_viewer/items/i1': { ...inInst, order: 1 },
  // an item document that claims another institution than the paper it sits in (it cannot be created through the rules)
  'questionPapers/p_draft/items/i_foreign': { institutionId: OTHER_INST, order: 9 },
  'questionPapers/p_draft/versions/v1': { ...inInst, createdBy: T, label: 'v1' },

  'paperTemplates/t_teacher': { ...inInst, createdBy: T, name: 'Teacher template' },
  'paperTemplates/t_admin': { ...inInst, createdBy: ADMIN, name: 'Admin template' },
  'paperTemplates/t_viewer': { ...inInst, createdBy: V, name: 'Template by a viewer-to-be' },
  'questionTypes/qt1': { ...inInst, createdBy: ADMIN, name: 'MCQ' },

  'notifications/n_teacher': { ...inInst, userId: T, createdBy: ADMIN, read: false, title: 'Hello' },
  'activityLogs/l1': { ...inInst, userId: T, action: 'paper.create' },
  'exports/e1': { ...inInst, userId: T },
  'imports/i1': { ...inInst, userId: T },

  [`subscriptions/${INST}`]: { plan: 'free' },
  'payments/pay1': { ...inInst, amount: 0 },
  'systemSettings/global': { maintenance: false },
  'rateLimits/x': { count: 1 },
};
