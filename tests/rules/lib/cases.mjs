// Generates the characterization cases for firestore.rules: who may do what, per collection and operation.
//
// The expected outcome of every case is DERIVED from the permission matrix (src/shared/permissions) plus the few rules that are not
// pure role lists (ownership, paper status transitions, field-level guards). It records what the CURRENT rules do, including the known
// weaknesses (marked `weakness`), so that tightening them in work packages 2.6 (R1-R3) shows up as a deliberate, reviewed change.
//
// Pure: no Firebase imports. The emulator runner is tests/rules/characterization.rules.mjs.
//
// buildCases() with no argument is exactly the characterization of the current rules. The prepared tightened rules (migration step R3,
// tests/rules/lib/r3.mjs) reuse the same table through three options: `overrides` replace parts of a scenario (a new expectation, new
// data), `extend` adds scenarios that only make sense for them, and `actors` supplies a bigger cast.
import {
  PAPER_FULL_ACCESS,
  PUBLISHED_STATUSES,
  TENANT_PERMISSIONS,
  TENANT_ROLES,
  roleCan,
} from '../../../src/shared/permissions/tenant.js';
import { ACADEMIC, INST, OTHER_INST, SEED, ACTORS } from './fixtures.mjs';

export const EVERYONE = ['anon', 'outsider', ...TENANT_ROLES, 'teacher2', 'unknownRole', 'adminB', 'super'];

// ---- predicates on an actor (role = role in INST, null = not a member)
const can = (a, perm) => {
  // roleCan() answers false for a misspelt permission, which would silently turn an expected ALLOW into DENY
  if (!TENANT_PERMISSIONS.includes(perm)) throw new Error(`unknown permission "${perm}" in tests/rules/lib/cases.mjs`);
  return roleCan(a.role, perm);
};
const isAdmin = (a) => a.role === 'institution_admin';
const isMember = (a) => a.role !== null;
const signedIn = (a) => a.uid !== undefined;
const isSuper = (a) => a.claims.superAdmin === true;
const uidOf = (a) => a.uid ?? 'nobody'; // the SDK refuses `undefined` values, so signed-out callers use a placeholder

// ---- papers
const PAPERS = Object.fromEntries(
  Object.entries(SEED)
    .filter(([p]) => /^questionPapers\/[^/]+$/.test(p))
    .map(([p, d]) => [p.split('/')[1], d]),
);
const paperReadable = (a, p) =>
  PAPER_FULL_ACCESS.includes(a.role) ||
  (a.role === 'teacher' && (p.createdBy === a.uid || PUBLISHED_STATUSES.includes(p.status))) ||
  ((a.role === 'viewer' || a.role === 'print_operator') && PUBLISHED_STATUSES.includes(p.status));
const canEditPaper = (a, p) => can(a, 'papers.edit_all') || (a.role === 'teacher' && p.createdBy === a.uid);
const reviewer = (a) => can(a, 'papers.review');
const publisher = (a) => can(a, 'papers.publish');
const paperDeletable = (a, p) =>
  isAdmin(a) || (can(a, 'papers.create') && p.createdBy === a.uid && p.status === 'draft');

// ---------------------------------------------------------------------------------------------------------------------------
export function buildCases({ overrides = [], extend, actors: actorTable = ACTORS } = {}) {
  const cases = [];
  const matched = new Set(); // overrides that changed at least one scenario

  /**
   * One scenario expanded over its actors.
   * op: get | list | create | update | delete | batch
   * path / data / writes may be functions of the actor. `allowed(actor, key)` is the characterised outcome.
   */
  function scenario(group, name, baseSpec) {
    const override = overrides.find((o) => o.group === group && o.name === name);
    if (override) matched.add(override);
    const spec = override ? { ...baseSpec, ...override.patch } : baseSpec;
    const { op, actors = EVERYONE, allowed, weakness, note } = spec;
    for (const key of actors) {
      const actor = { ...actorTable[key], key };
      const resolve = (v) => (typeof v === 'function' ? v(actor, key) : v);
      const path = resolve(spec.path);
      const data = resolve(spec.data);
      const writes = resolve(spec.writes);
      const touched = op === 'batch' ? writes.map(([p]) => p) : path ? [path] : [];
      cases.push({
        id: `${group} / ${name} / ${key}`,
        group,
        name,
        actor: key,
        op,
        path,
        data,
        writes,
        query: resolve(spec.query),
        collection: spec.collection,
        expect: !!allowed(actor, key),
        touched: [...touched, ...(spec.touched ?? [])],
        ...(weakness ? { weakness } : {}),
        ...(note ? { note } : {}),
        ...(override ? { override: override.reason } : {}),
      });
    }
  }
  const only = (...keys) => keys;

  // ================================================================= users
  scenario('users', 'read a profile', {
    op: 'get',
    path: 'users/u_teacher',
    allowed: (a) => a.uid === 'u_teacher' || isSuper(a),
  });
  scenario('users', 'create your own profile', {
    op: 'create',
    path: (a) => `users/${uidOf(a)}`,
    data: (a) => ({ uid: uidOf(a), displayName: 'New user' }),
    actors: only('anon', 'outsider', 'viewer', 'editor'),
    allowed: signedIn,
  });
  scenario('users', "create somebody else's profile", {
    op: 'create',
    path: 'users/u_victim',
    data: { uid: 'u_victim' },
    actors: only('outsider', 'viewer', 'super'),
    allowed: () => false,
  });
  scenario('users', 'update your own profile', {
    op: 'update',
    path: 'users/u_teacher',
    data: { displayName: 'Renamed' },
    allowed: (a) => a.uid === 'u_teacher',
  });
  scenario('users', 'change the uid field of your profile', {
    op: 'update',
    path: 'users/u_teacher',
    data: { uid: 'u_other' },
    actors: only('teacher', 'outsider'),
    allowed: () => false,
  });
  scenario('users', 'delete a profile', { op: 'delete', path: 'users/u_teacher', allowed: () => false });

  // ======================================================== institutions
  scenario('institutions', 'read', {
    op: 'get',
    path: `institutions/${INST}`,
    allowed: (a) => isMember(a) || isSuper(a),
  });
  scenario('institutions', 'create a free institution you own', {
    op: 'create',
    path: 'institutions/instNew',
    data: (a) => ({ name: 'New School', createdBy: uidOf(a), plan: 'free', aiUsed: 0 }),
    allowed: signedIn,
    weakness: 'R1: any signed-in user can create any number of institutions; no quota is enforced on the server',
  });
  for (const [label, patch] of [
    ['with plan "pro"', { plan: 'pro' }],
    ['owned by somebody else', { createdBy: 'u_victim' }],
    ['with aiUsed 5', { aiUsed: 5 }],
    ['with a 1-character name', { name: 'A' }],
    ['with a non-string name', { name: 12345 }],
    ['with a list as the name', { name: ['A', 'B'] }],
  ])
    scenario('institutions', `create ${label}`, {
      op: 'create',
      path: 'institutions/instNew',
      data: (a) => ({ name: 'New School', createdBy: uidOf(a), plan: 'free', aiUsed: 0, ...patch }),
      actors: only('outsider'),
      allowed: () => false,
    });
  scenario('institutions', 'create with a 2-character name', {
    op: 'create',
    path: 'institutions/instNew',
    data: (a) => ({ name: 'AB', createdBy: uidOf(a), plan: 'free', aiUsed: 0 }),
    actors: only('outsider'),
    allowed: () => true,
    weakness: 'R1: part of the unmetered institution creation',
  });
  scenario('institutions', 'create without a plan field', {
    op: 'create',
    path: 'institutions/instNew',
    data: (a) => ({ name: 'New School', createdBy: uidOf(a), aiUsed: 0 }),
    actors: only('outsider'),
    allowed: () => false,
  });
  scenario('institutions', 'rename', {
    op: 'update',
    path: `institutions/${INST}`,
    data: { name: 'Alpha renamed' },
    allowed: isAdmin,
  });
  for (const [label, patch] of [
    ['change the plan', { plan: 'business' }],
    ['change aiUsed', { aiUsed: 99 }],
    ['change the owner', { createdBy: 'u_outsider' }],
  ])
    scenario('institutions', label, {
      op: 'update',
      path: `institutions/${INST}`,
      data: patch,
      actors: only('institution_admin'),
      allowed: () => false,
    });
  scenario('institutions', 'delete', { op: 'delete', path: `institutions/${INST}`, allowed: () => false });

  // ========================================================== memberships
  scenario('memberships', "read a colleague's membership", {
    op: 'get',
    path: `memberships/u_viewer_${INST}`,
    allowed: (a) => isMember(a) || isSuper(a),
  });
  scenario('memberships', "read another institution's membership", {
    op: 'get',
    path: `memberships/u_adminB_${OTHER_INST}`,
    allowed: (a) => a.uid === 'u_adminB' || isSuper(a),
  });
  scenario('memberships', 'list the members of the institution', {
    op: 'list',
    collection: 'memberships',
    query: { field: 'institutionId', value: INST },
    allowed: (a) => isMember(a) || isSuper(a),
    note: 'query semantics: the rule must hold for every possible result of the query',
  });
  scenario('memberships', 'list your own memberships', {
    op: 'list',
    collection: 'memberships',
    query: (a) => ({ field: 'uid', value: uidOf(a) }),
    allowed: signedIn,
    note: 'loadMemberships() in institutionService.js: how a signed-in person finds their institutions; query semantics',
  });
  scenario('memberships', "list somebody else's memberships", {
    op: 'list',
    collection: 'memberships',
    query: { field: 'uid', value: 'u_teacher' },
    actors: only('anon', 'outsider', 'viewer', 'teacher', 'institution_admin', 'super'),
    allowed: (a) => a.uid === 'u_teacher' || isSuper(a),
    note: 'query semantics: the administrator of the same institution cannot be proven from a query on uid alone',
  });
  scenario('memberships', 'bootstrap: create an institution and your admin membership in one batch', {
    op: 'batch',
    writes: (a) => [
      ['institutions/instNew', { name: 'New School', createdBy: a.uid, plan: 'free', aiUsed: 0 }],
      [`memberships/${a.uid}_instNew`, { uid: a.uid, institutionId: 'instNew', role: 'institution_admin' }],
    ],
    actors: only('outsider', 'viewer', 'teacher', 'institution_admin'),
    allowed: signedIn,
    weakness: 'R1: part of the unmetered institution creation',
  });
  for (const [label, writes] of [
    [
      'bootstrap with a non-admin role',
      [
        ['institutions/instNew', { name: 'New School', createdBy: 'u_outsider', plan: 'free', aiUsed: 0 }],
        ['memberships/u_outsider_instNew', { uid: 'u_outsider', institutionId: 'instNew', role: 'teacher' }],
      ],
    ],
    [
      'admin membership of an institution somebody else created',
      [[`memberships/u_outsider_${INST}`, { uid: 'u_outsider', institutionId: INST, role: 'institution_admin' }]],
    ],
    [
      'membership for another user id',
      [
        ['institutions/instNew', { name: 'New School', createdBy: 'u_outsider', plan: 'free', aiUsed: 0 }],
        ['memberships/u_outsider_instNew', { uid: 'u_other', institutionId: 'instNew', role: 'institution_admin' }],
      ],
    ],
    [
      'membership with a wrong document id',
      [
        ['institutions/instNew', { name: 'New School', createdBy: 'u_outsider', plan: 'free', aiUsed: 0 }],
        ['memberships/wrong_id', { uid: 'u_outsider', institutionId: 'instNew', role: 'institution_admin' }],
      ],
    ],
  ])
    scenario('memberships', label, { op: 'batch', writes, actors: only('outsider'), allowed: () => false });

  // Everybody joins as THEMSELVES (own uid, own membership id), so that the invitation decides and not a uid mismatch.
  const joinAs = (a, over = {}) => ({
    uid: uidOf(a),
    institutionId: INST,
    role: 'teacher',
    invitationId: 'inv1',
    ...over,
  });
  const joinPath = (a, inst = INST) => `memberships/${uidOf(a)}_${inst}`;
  scenario('memberships', 'join through a pending invitation', {
    op: 'create',
    path: (a) => joinPath(a),
    data: (a) => joinAs(a),
    actors: only('anon', 'invitee', 'inviteeUnverified', 'outsider', 'adminB', 'super'),
    allowed: (a, key) => key === 'invitee',
  });
  scenario('memberships', "join in the invited person's name", {
    op: 'create',
    path: `memberships/u_invitee_${INST}`,
    data: { uid: 'u_invitee', institutionId: INST, role: 'teacher', invitationId: 'inv1' },
    actors: only('anon', 'outsider', 'viewer'),
    allowed: () => false,
  });
  scenario('memberships', 'join with a role the invitation does not grant', {
    op: 'create',
    path: (a) => joinPath(a),
    data: (a) => joinAs(a, { role: 'institution_admin' }),
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('memberships', 'join through an invitation that was already used', {
    op: 'create',
    path: (a) => joinPath(a),
    data: (a) => joinAs(a, { invitationId: 'inv_done' }),
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('memberships', 'join an institution the invitation is not for', {
    op: 'create',
    path: (a) => joinPath(a, OTHER_INST),
    data: (a) => joinAs(a, { institutionId: OTHER_INST }),
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('memberships', 'join with an invitation that does not exist', {
    op: 'create',
    path: (a) => joinPath(a),
    data: (a) => joinAs(a, { invitationId: 'inv_missing' }),
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('memberships', 'join without naming an invitation', {
    op: 'create',
    path: (a) => joinPath(a),
    data: (a) => ({ uid: uidOf(a), institutionId: INST, role: 'teacher' }),
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('memberships', "change a colleague's role", {
    op: 'update',
    path: `memberships/u_viewer_${INST}`,
    data: { role: 'editor' },
    allowed: isAdmin,
  });
  scenario('memberships', 'change your own role', {
    op: 'update',
    path: `memberships/u_institution_admin_${INST}`,
    data: { role: 'teacher' },
    actors: only('institution_admin', 'teacher', 'outsider'),
    allowed: () => false,
  });
  scenario('memberships', 'change something other than the role', {
    op: 'update',
    path: `memberships/u_viewer_${INST}`,
    data: { institutionId: OTHER_INST },
    actors: only('institution_admin', 'viewer'),
    allowed: () => false,
  });
  scenario('memberships', 'remove a membership (own or as admin)', {
    op: 'delete',
    path: `memberships/u_viewer_${INST}`,
    allowed: (a) => a.uid === 'u_viewer' || isAdmin(a),
  });

  // ========================================================== invitations
  scenario('invitations', 'read', {
    op: 'get',
    path: 'invitations/inv1',
    actors: [...EVERYONE, 'invitee', 'inviteeUnverified'],
    allowed: (a, key) => key === 'invitee' || isAdmin(a),
  });
  scenario('invitations', 'list your own pending invitations', {
    op: 'list',
    collection: 'invitations',
    query: { field: 'email', value: 'invitee@example.test', also: { status: 'pending' } },
    actors: only('anon', 'invitee', 'inviteeUnverified', 'outsider', 'institution_admin', 'super'),
    allowed: (a, key) => key === 'invitee',
    note: 'listMyInvitations() in institutionService.js; query semantics',
  });
  scenario('invitations', 'list the pending invitations of the institution', {
    op: 'list',
    collection: 'invitations',
    query: { field: 'institutionId', value: INST, also: { status: 'pending' } },
    actors: only('anon', 'invitee', 'outsider', 'teacher', 'institution_admin', 'adminB', 'super'),
    allowed: isAdmin,
    note: 'listInvitations() in institutionService.js; query semantics',
  });
  scenario('invitations', 'create', {
    op: 'create',
    path: 'invitations/inv_new',
    data: (a) => ({
      email: 'new@example.test',
      institutionId: INST,
      role: 'viewer',
      status: 'pending',
      invitedBy: uidOf(a),
    }),
    allowed: isAdmin,
  });
  for (const role of TENANT_ROLES)
    scenario('invitations', `create for the role ${role}`, {
      op: 'create',
      path: 'invitations/inv_new',
      data: (a) => ({ email: 'new@example.test', institutionId: INST, role, status: 'pending', invitedBy: uidOf(a) }),
      actors: only('institution_admin'),
      allowed: () => true,
    });
  for (const [label, patch] of [
    ['with an unknown role', { role: 'super_admin' }],
    ['already accepted', { status: 'accepted' }],
    ['on behalf of somebody else', { invitedBy: 'u_victim' }],
    ['for another institution', { institutionId: OTHER_INST }],
  ])
    scenario('invitations', `create ${label}`, {
      op: 'create',
      path: 'invitations/inv_new',
      data: (a) => ({
        email: 'new@example.test',
        institutionId: INST,
        role: 'viewer',
        status: 'pending',
        invitedBy: uidOf(a),
        ...patch,
      }),
      actors: only('institution_admin'),
      allowed: () => false,
    });
  scenario('invitations', 'accept (status, acceptedBy, respondedAt only)', {
    op: 'update',
    path: 'invitations/inv1',
    data: { status: 'accepted', acceptedBy: 'u_invitee', respondedAt: 1700000000000 },
    actors: only('anon', 'invitee', 'inviteeUnverified', 'outsider', 'teacher', 'viewer'),
    allowed: (a, key) => key === 'invitee',
  });
  scenario('invitations', 'decline (status, acceptedBy, respondedAt only)', {
    op: 'update',
    path: 'invitations/inv1',
    data: { status: 'declined', acceptedBy: 'u_invitee', respondedAt: 1700000000000 },
    actors: only('anon', 'invitee', 'inviteeUnverified', 'outsider', 'teacher', 'viewer'),
    allowed: (a, key) => key === 'invitee',
  });
  scenario('invitations', 'accept and change the role in the same write', {
    op: 'update',
    path: 'invitations/inv1',
    data: { status: 'accepted', role: 'institution_admin' },
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('invitations', 'decline and change the role in the same write', {
    op: 'update',
    path: 'invitations/inv1',
    data: { status: 'declined', role: 'institution_admin' },
    actors: only('invitee'),
    allowed: () => false,
  });
  scenario('invitations', 'answer an invitation that was already answered', {
    op: 'update',
    path: 'invitations/inv_done',
    data: { status: 'declined', acceptedBy: 'u_invitee', respondedAt: 1700000000000 },
    actors: only('invitee', 'inviteeUnverified'),
    allowed: () => false,
  });
  scenario('invitations', 'set a status other than accepted/declined', {
    op: 'update',
    path: 'invitations/inv1',
    data: { status: 'revoked' },
    actors: only('invitee', 'institution_admin', 'teacher'),
    allowed: (a) => isAdmin(a),
  });
  scenario('invitations', 'delete', { op: 'delete', path: 'invitations/inv1', allowed: isAdmin });

  // ============================================ academic collections (one wildcard rule)
  scenario('academic', 'read (classes)', { op: 'get', path: 'classes/seed', allowed: isMember });
  scenario('academic', 'create (classes)', {
    op: 'create',
    path: 'classes/new1',
    data: { institutionId: INST, name: 'New class' },
    allowed: (a) => can(a, 'academics.manage'),
  });
  scenario('academic', 'update (classes)', {
    op: 'update',
    path: 'classes/seed',
    data: { name: 'Renamed' },
    allowed: (a) => can(a, 'academics.manage'),
  });
  scenario('academic', 'move to another institution (classes)', {
    op: 'update',
    path: 'classes/seed',
    data: { institutionId: OTHER_INST },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('academic', 'delete (classes)', {
    op: 'delete',
    path: 'classes/seed',
    allowed: (a) => can(a, 'academics.manage'),
  });
  scenario('academic', 'list (classes)', {
    op: 'list',
    collection: 'classes',
    query: { field: 'institutionId', value: INST },
    allowed: isMember,
    note: 'query semantics',
  });
  for (const coll of ACADEMIC.filter((c) => c !== 'classes')) {
    scenario('academic', `read (${coll})`, {
      op: 'get',
      path: `${coll}/seed`,
      actors: only('institution_admin', 'viewer', 'outsider'),
      allowed: isMember,
    });
    scenario('academic', `create (${coll})`, {
      op: 'create',
      path: `${coll}/new1`,
      data: { institutionId: INST, name: 'New' },
      actors: only('institution_admin', 'teacher', 'outsider'),
      allowed: (a) => can(a, 'academics.manage'),
    });
  }

  // ======================================================== question bank
  const Q = 'questionBank/q_teacher';
  scenario('questionBank', 'read', { op: 'get', path: Q, allowed: (a) => can(a, 'questions.view') });
  scenario('questionBank', 'read a question that does not exist', {
    op: 'get',
    path: 'questionBank/missing',
    actors: only('institution_admin', 'viewer'),
    allowed: () => false,
    note: 'the rule reads resource.data, which does not exist -> denied even for the administrator',
  });
  scenario('questionBank', 'list the institution questions', {
    op: 'list',
    collection: 'questionBank',
    query: { field: 'institutionId', value: INST },
    allowed: (a) => can(a, 'questions.view'),
    note: 'query semantics',
  });
  scenario('questionBank', 'create', {
    op: 'create',
    path: 'questionBank/q_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a), status: 'active', text: 'New' }),
    allowed: (a) => can(a, 'questions.create'),
    weakness: 'R2: creating questions is not metered or capped by plan on the server',
  });
  for (const [label, patch] of [
    ['for somebody else', { createdBy: 'u_victim' }],
    ['with a status other than active', { status: 'archived' }],
  ])
    scenario('questionBank', `create ${label}`, {
      op: 'create',
      path: 'questionBank/q_new',
      data: (a) => ({ institutionId: INST, createdBy: uidOf(a), status: 'active', text: 'New', ...patch }),
      actors: only('institution_admin'),
      allowed: () => false,
    });
  scenario('questionBank', "edit a teacher's question", {
    op: 'update',
    path: Q,
    data: { text: 'Edited' },
    allowed: (a) => can(a, 'questions.edit_all') || (can(a, 'questions.create') && a.uid === 'u_teacher'),
  });
  scenario('questionBank', 'edit your own question after losing the right to write questions', {
    op: 'update',
    path: 'questionBank/q_viewer',
    data: { text: 'Edited' },
    allowed: (a) => can(a, 'questions.edit_all') || (can(a, 'questions.create') && a.uid === 'u_viewer'),
  });
  scenario('questionBank', 'toggle favourite', {
    op: 'update',
    path: Q,
    data: (a) => ({ favoritedBy: [uidOf(a)] }),
    allowed: (a) => can(a, 'questions.view'),
  });
  for (const [label, patch] of [
    ['change the author', { createdBy: 'u_outsider' }],
    ['move to another institution', { institutionId: OTHER_INST }],
  ])
    scenario('questionBank', label, {
      op: 'update',
      path: Q,
      data: patch,
      actors: only('institution_admin'),
      allowed: () => false,
    });
  scenario('questionBank', 'delete', { op: 'delete', path: Q, allowed: (a) => can(a, 'questions.delete') });
  scenario('questionBank/history', 'read', {
    op: 'get',
    path: `${Q}/history/h1`,
    allowed: (a) => can(a, 'questions.view'),
  });
  scenario('questionBank/history', 'create', {
    op: 'create',
    path: `${Q}/history/h_new`,
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a) }),
    allowed: (a) => can(a, 'questions.create'),
  });
  scenario('questionBank/history', 'create as somebody else', {
    op: 'create',
    path: `${Q}/history/h_new`,
    data: { institutionId: INST, createdBy: 'u_victim' },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('questionBank/history', "create inside another institution's question", {
    op: 'create',
    path: `${Q}/history/h_plant`,
    data: (a) => ({ institutionId: OTHER_INST, createdBy: uidOf(a) }),
    actors: only('adminB', 'institution_admin'),
    allowed: (a, key) => key === 'adminB',
    weakness:
      "R3: the rule never compares the document with the question it sits under, so another institution's administrator can plant documents in this institution's question",
  });
  scenario('questionBank/history', 'create under a question that does not exist', {
    op: 'create',
    path: 'questionBank/q_missing/history/h_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a) }),
    actors: only('institution_admin'),
    allowed: () => true,
    weakness: 'R3: nothing ties a history document to an existing question',
  });
  scenario('questionBank/history', 'update', {
    op: 'update',
    path: `${Q}/history/h1`,
    data: { x: 1 },
    allowed: () => false,
  });
  scenario('questionBank/history', 'delete', { op: 'delete', path: `${Q}/history/h1`, allowed: () => false });

  // ============================================================ answer keys
  scenario('answerKeys', 'read', { op: 'get', path: 'answerKeys/k1', allowed: (a) => can(a, 'answerKeys.view') });
  scenario('answerKeys', 'create', {
    op: 'create',
    path: 'answerKeys/k_new',
    data: { institutionId: INST, questionId: 'q_teacher', answer: 'B' },
    allowed: (a) => can(a, 'answerKeys.edit'),
  });
  scenario('answerKeys', 'update', {
    op: 'update',
    path: 'answerKeys/k1',
    data: { answer: 'C' },
    allowed: (a) => can(a, 'answerKeys.edit'),
  });
  scenario('answerKeys', 'move to another institution', {
    op: 'update',
    path: 'answerKeys/k1',
    data: { institutionId: OTHER_INST },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('answerKeys', 'delete', { op: 'delete', path: 'answerKeys/k1', allowed: (a) => can(a, 'answerKeys.edit') });

  // ============================================================ question papers
  for (const [id, paper] of Object.entries(PAPERS))
    scenario('questionPapers', `read ${id} (${paper.status}, by ${paper.createdBy})`, {
      op: 'get',
      path: `questionPapers/${id}`,
      allowed: (a) => paperReadable(a, paper),
    });
  scenario('questionPapers', 'list the institution papers', {
    op: 'list',
    collection: 'questionPapers',
    query: { field: 'institutionId', value: INST },
    allowed: (a) => PAPER_FULL_ACCESS.includes(a.role),
    note: 'query semantics: roles whose access depends on status/author cannot be proven from this query',
  });
  scenario('questionPapers', 'create a draft', {
    op: 'create',
    path: 'questionPapers/p_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a), status: 'draft', title: 'New' }),
    allowed: (a) => can(a, 'papers.create'),
    weakness: 'R2: creating papers is not metered or capped by plan on the server',
  });
  for (const [label, patch] of [
    ['already in review', { status: 'review' }],
    ['for somebody else', { createdBy: 'u_victim' }],
  ])
    scenario('questionPapers', `create a paper ${label}`, {
      op: 'create',
      path: 'questionPapers/p_new',
      data: (a) => ({ institutionId: INST, createdBy: uidOf(a), status: 'draft', title: 'New', ...patch }),
      actors: only('institution_admin'),
      allowed: () => false,
    });

  const upd = (name, id, patch, allowed) =>
    scenario('questionPapers', `update: ${name}`, { op: 'update', path: `questionPapers/${id}`, data: patch, allowed });
  upd("edit the teacher's draft", 'p_draft', { title: 'Edited' }, (a) => canEditPaper(a, PAPERS.p_draft));
  upd("edit the editor's draft", 'p_draft_editor', { title: 'Edited' }, (a) => canEditPaper(a, PAPERS.p_draft_editor));
  upd('draft -> review', 'p_draft', { status: 'review' }, (a) => canEditPaper(a, PAPERS.p_draft));
  upd('draft -> approved (skipping review)', 'p_draft', { status: 'approved' }, () => false);
  upd('review -> draft', 'p_review', { status: 'draft' }, (a) => canEditPaper(a, PAPERS.p_review) || reviewer(a));
  upd('review -> approved', 'p_review', { status: 'approved' }, reviewer);
  upd('review -> published (skipping approval)', 'p_review', { status: 'published' }, () => false);
  upd('approved -> draft', 'p_approved', { status: 'draft' }, reviewer);
  upd('approved -> published', 'p_approved', { status: 'published' }, publisher);
  upd('published -> approved', 'p_published', { status: 'approved' }, publisher);
  upd('status change together with another field', 'p_review', { status: 'approved', title: 'Sneaky' }, () => false);
  upd('edit the content of a paper in review', 'p_review', { title: 'x' }, () => false);
  upd('edit the content of an approved paper', 'p_approved', { title: 'x' }, () => false);
  upd('change the author', 'p_draft', { createdBy: 'u_outsider' }, () => false);
  upd('move to another institution', 'p_draft', { institutionId: OTHER_INST }, () => false);
  for (const id of ['p_draft', 'p_review', 'p_approved', 'p_published'])
    upd(`${PAPERS[id].status} -> an invented status`, id, { status: 'archived' }, () => false);
  upd('published -> draft', 'p_published', { status: 'draft' }, () => false);
  upd(
    'approved -> published together with another field',
    'p_approved',
    { status: 'published', title: 'Sneaky' },
    () => false,
  );
  upd(
    'published -> approved together with another field',
    'p_published',
    { status: 'approved', title: 'Sneaky' },
    () => false,
  );
  upd('review -> draft together with another field', 'p_review', { status: 'draft', title: 'Sneaky' }, () => false);
  upd('edit the draft of somebody who is only a viewer now', 'p_draft_viewer', { title: 'Edited' }, (a) =>
    canEditPaper(a, PAPERS.p_draft_viewer),
  );

  for (const id of ['p_draft', 'p_draft_editor', 'p_draft_head', 'p_draft_viewer', 'p_review', 'p_published'])
    scenario('questionPapers', `delete ${id} (${PAPERS[id].status}, by ${PAPERS[id].createdBy})`, {
      op: 'delete',
      path: `questionPapers/${id}`,
      allowed: (a) => paperDeletable(a, PAPERS[id]),
    });

  // items and versions inherit access from the paper they belong to
  for (const id of ['p_draft', 'p_draft_viewer', 'p_review', 'p_approved', 'p_published'])
    scenario('questionPapers/items', `read an item of ${id}`, {
      op: 'get',
      path: `questionPapers/${id}/items/i1`,
      allowed: (a) => paperReadable(a, PAPERS[id]),
    });
  for (const id of ['p_draft', 'p_draft_viewer', 'p_review']) {
    const editable = (a) => PAPERS[id].status === 'draft' && canEditPaper(a, PAPERS[id]);
    scenario('questionPapers/items', `create an item in ${id}`, {
      op: 'create',
      path: `questionPapers/${id}/items/i_new`,
      data: { institutionId: INST, order: 2 },
      allowed: editable,
    });
    scenario('questionPapers/items', `update an item of ${id}`, {
      op: 'update',
      path: `questionPapers/${id}/items/i1`,
      data: { order: 5 },
      allowed: editable,
    });
    scenario('questionPapers/items', `delete an item of ${id}`, {
      op: 'delete',
      path: `questionPapers/${id}/items/i1`,
      allowed: (a) => editable(a) || isAdmin(a),
    });
  }
  scenario('questionPapers/items', 'move an item to another institution', {
    op: 'update',
    path: 'questionPapers/p_draft/items/i1',
    data: { institutionId: OTHER_INST },
    actors: only('institution_admin', 'teacher'),
    allowed: () => false,
  });
  scenario('questionPapers/items', 'read an item that claims another institution than its paper', {
    op: 'get',
    path: 'questionPapers/p_draft/items/i_foreign',
    actors: only('institution_admin', 'adminB', 'teacher'),
    allowed: () => false,
  });
  scenario('questionPapers/items', 'create an item that claims another institution than its paper', {
    op: 'create',
    path: 'questionPapers/p_draft/items/i_plant',
    data: { institutionId: OTHER_INST, order: 3 },
    actors: only('adminB', 'institution_admin'),
    allowed: () => false,
  });
  scenario('questionPapers/versions', 'read', {
    op: 'get',
    path: 'questionPapers/p_draft/versions/v1',
    allowed: (a) => paperReadable(a, PAPERS.p_draft),
  });
  scenario('questionPapers/versions', 'create', {
    op: 'create',
    path: 'questionPapers/p_draft/versions/v_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a), label: 'v2' }),
    allowed: (a) => can(a, 'papers.create') || can(a, 'papers.review') || can(a, 'papers.publish'),
  });
  scenario('questionPapers/versions', 'create as somebody else', {
    op: 'create',
    path: 'questionPapers/p_draft/versions/v_new',
    data: { institutionId: INST, createdBy: 'u_victim', label: 'v2' },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('questionPapers/versions', "create inside another institution's paper", {
    op: 'create',
    path: 'questionPapers/p_draft/versions/v_plant',
    data: (a) => ({ institutionId: OTHER_INST, createdBy: uidOf(a), label: 'planted' }),
    actors: only('adminB', 'institution_admin'),
    allowed: (a, key) => key === 'adminB',
    weakness:
      "R3: the rule never compares the document with the paper it sits under, so another institution's administrator can plant documents in this institution's paper",
  });
  scenario('questionPapers/versions', 'create under a paper that does not exist', {
    op: 'create',
    path: 'questionPapers/p_missing/versions/v_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a), label: 'v1' }),
    actors: only('institution_admin'),
    allowed: () => true,
    weakness: 'R3: nothing ties a version to an existing paper',
  });
  scenario('questionPapers/versions', 'update', {
    op: 'update',
    path: 'questionPapers/p_draft/versions/v1',
    data: { label: 'x' },
    allowed: () => false,
  });
  scenario('questionPapers/versions', 'delete', {
    op: 'delete',
    path: 'questionPapers/p_draft/versions/v1',
    allowed: isAdmin,
  });

  // ============================================================== templates and types
  scenario('paperTemplates', 'read', { op: 'get', path: 'paperTemplates/t_teacher', allowed: isMember });
  scenario('paperTemplates', 'list', {
    op: 'list',
    collection: 'paperTemplates',
    query: { field: 'institutionId', value: INST },
    allowed: isMember,
    note: 'query semantics',
  });
  scenario('paperTemplates', 'create', {
    op: 'create',
    path: 'paperTemplates/t_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a), name: 'New template' }),
    allowed: (a) => can(a, 'templates.manage'),
  });
  scenario('paperTemplates', 'create as somebody else', {
    op: 'create',
    path: 'paperTemplates/t_new',
    data: { institutionId: INST, createdBy: 'u_victim', name: 'New template' },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('paperTemplates', 'move to another institution', {
    op: 'update',
    path: 'paperTemplates/t_admin',
    data: { institutionId: OTHER_INST },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  for (const [id, owner] of [
    ['t_teacher', 'u_teacher'],
    ['t_admin', 'u_institution_admin'],
    ['t_viewer', 'u_viewer'],
  ]) {
    const mayChange = (a) => isAdmin(a) || (can(a, 'templates.manage') && a.uid === owner);
    scenario('paperTemplates', `update ${id}`, {
      op: 'update',
      path: `paperTemplates/${id}`,
      data: { name: 'Renamed' },
      allowed: mayChange,
    });
    scenario('paperTemplates', `delete ${id}`, { op: 'delete', path: `paperTemplates/${id}`, allowed: mayChange });
  }
  scenario('questionTypes', 'read', { op: 'get', path: 'questionTypes/qt1', allowed: isMember });
  scenario('questionTypes', 'create', {
    op: 'create',
    path: 'questionTypes/qt_new',
    data: (a) => ({ institutionId: INST, createdBy: uidOf(a), name: 'New type' }),
    allowed: (a) => can(a, 'types.manage'),
  });
  scenario('questionTypes', 'create as somebody else', {
    op: 'create',
    path: 'questionTypes/qt_new',
    data: { institutionId: INST, createdBy: 'u_victim', name: 'New type' },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('questionTypes', 'move to another institution', {
    op: 'update',
    path: 'questionTypes/qt1',
    data: { institutionId: OTHER_INST },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('questionTypes', 'update', {
    op: 'update',
    path: 'questionTypes/qt1',
    data: { name: 'Renamed' },
    allowed: (a) => can(a, 'types.manage'),
  });
  scenario('questionTypes', 'delete', {
    op: 'delete',
    path: 'questionTypes/qt1',
    allowed: (a) => can(a, 'types.manage'),
  });

  // ============================================== notifications, logs, exports, imports
  scenario('notifications', 'read', {
    op: 'get',
    path: 'notifications/n_teacher',
    allowed: (a) => a.uid === 'u_teacher',
  });
  scenario('notifications', 'create for a colleague', {
    op: 'create',
    path: 'notifications/n_new',
    data: (a) => ({ institutionId: INST, userId: 'u_viewer', createdBy: uidOf(a), read: false, title: 'Hi' }),
    allowed: isMember,
  });
  for (const [label, patch] of [
    ['for somebody who is not a member', { userId: 'u_outsider' }],
    ['on behalf of somebody else', { createdBy: 'u_victim' }],
    ['already marked as read', { read: true }],
  ])
    scenario('notifications', `create ${label}`, {
      op: 'create',
      path: 'notifications/n_new',
      data: (a) => ({
        institutionId: INST,
        userId: 'u_viewer',
        createdBy: uidOf(a),
        read: false,
        title: 'Hi',
        ...patch,
      }),
      actors: only('institution_admin'),
      allowed: () => false,
    });
  scenario('notifications', 'mark as read', {
    op: 'update',
    path: 'notifications/n_teacher',
    data: { read: true },
    allowed: (a) => a.uid === 'u_teacher',
  });
  scenario('notifications', 'edit the text', {
    op: 'update',
    path: 'notifications/n_teacher',
    data: { title: 'Hacked' },
    actors: only('teacher', 'institution_admin'),
    allowed: () => false,
  });
  scenario('notifications', 'delete', {
    op: 'delete',
    path: 'notifications/n_teacher',
    allowed: (a) => a.uid === 'u_teacher',
  });

  scenario('activityLogs', 'read', { op: 'get', path: 'activityLogs/l1', allowed: (a) => can(a, 'logs.view') });
  scenario('activityLogs', 'create', {
    op: 'create',
    path: 'activityLogs/l_new',
    data: (a) => ({ institutionId: INST, userId: uidOf(a), action: 'x' }),
    allowed: isMember,
    weakness:
      'R3: activity logs are written by the browser, so they can be forged or skipped; the audit log moves to the server',
  });
  scenario('activityLogs', "create in somebody else's name", {
    op: 'create',
    path: 'activityLogs/l_new',
    data: { institutionId: INST, userId: 'u_victim', action: 'x' },
    actors: only('institution_admin'),
    allowed: () => false,
  });
  scenario('activityLogs', 'update', {
    op: 'update',
    path: 'activityLogs/l1',
    data: { action: 'y' },
    allowed: () => false,
  });
  scenario('activityLogs', 'delete', { op: 'delete', path: 'activityLogs/l1', allowed: () => false });

  for (const coll of ['exports', 'imports']) {
    const id = coll === 'exports' ? 'e1' : 'i1';
    scenario(coll, 'read', { op: 'get', path: `${coll}/${id}`, allowed: isMember });
    scenario(coll, 'create', {
      op: 'create',
      path: `${coll}/new1`,
      data: (a) => ({ institutionId: INST, userId: uidOf(a) }),
      allowed: isMember,
    });
    scenario(coll, "create in somebody else's name", {
      op: 'create',
      path: `${coll}/new1`,
      data: { institutionId: INST, userId: 'u_victim' },
      actors: only('institution_admin'),
      allowed: () => false,
    });
    scenario(coll, 'update', { op: 'update', path: `${coll}/${id}`, data: { x: 1 }, allowed: () => false });
    scenario(coll, 'delete', { op: 'delete', path: `${coll}/${id}`, allowed: () => false });
  }

  // ===================================================== billing, settings, server-only
  scenario('billing', 'read the subscription', { op: 'get', path: `subscriptions/${INST}`, allowed: isAdmin });
  scenario('billing', 'write the subscription', {
    op: 'update',
    path: `subscriptions/${INST}`,
    data: { plan: 'business' },
    actors: only('institution_admin', 'super', 'outsider'),
    allowed: () => false,
  });
  scenario('billing', 'read a payment', { op: 'get', path: 'payments/pay1', allowed: isAdmin });
  scenario('billing', 'write a payment', {
    op: 'create',
    path: 'payments/pay_new',
    data: { institutionId: INST, amount: 0 },
    actors: only('institution_admin', 'super'),
    allowed: () => false,
  });
  scenario('systemSettings', 'read', { op: 'get', path: 'systemSettings/global', allowed: signedIn });
  scenario('systemSettings', 'update', {
    op: 'update',
    path: 'systemSettings/global',
    data: { maintenance: true },
    allowed: isSuper,
  });
  scenario('systemSettings', 'create', {
    op: 'create',
    path: 'systemSettings/new1',
    data: { x: 1 },
    actors: only('anon', 'institution_admin', 'super'),
    allowed: isSuper,
  });
  scenario('systemSettings', 'delete', {
    op: 'delete',
    path: 'systemSettings/global',
    actors: only('institution_admin', 'super'),
    allowed: isSuper,
  });
  for (const [op, path, data] of [
    ['get', 'rateLimits/x', undefined],
    ['create', 'rateLimits/y', { count: 1 }],
    ['update', 'rateLimits/x', { count: 2 }],
    ['delete', 'rateLimits/x', undefined],
  ])
    scenario('server-only', `${op} rateLimits (no rule matches)`, {
      op,
      path,
      data,
      actors: only('anon', 'outsider', 'institution_admin', 'super'),
      allowed: () => false,
    });

  // scenarios that only the prepared tightened rules need; they get the same predicates the base table uses
  if (extend)
    extend({ scenario, only, can, isAdmin, isMember, signedIn, isSuper, uidOf, canEditPaper, reviewer, publisher });

  // a non-enumerable list, so the array stays a plain array of cases for every existing consumer
  Object.defineProperty(cases, 'unmatchedOverrides', { value: overrides.filter((o) => !matched.has(o)) });
  return cases;
}
