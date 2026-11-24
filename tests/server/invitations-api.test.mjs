// POST /api/invitations/accept as the invited person (or an attacker with a modified browser) would call it.
// The scripted attempts here are the "somebody else's invitation", "past the member limit" and "forged role" cases of the Phase 2 gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TENANT_ROLES } from '../../src/shared/permissions/index.js';
import { acceptInvitation, invitationRoutes } from '../../src/server/api/invitations.js';
import { loadAccess } from '../../src/server/data/tenant.js';
import { T0, makeRuntime, req, sessionCookieFor } from './helpers/runtime.mjs';

const open = { check: () => ({ allowed: true }) };

function setup({ env, permissive = false } = {}) {
  const t = makeRuntime({ env, ...(permissive ? { limiter: () => open } : {}) });
  return { ...t, routes: invitationRoutes(t.runtime) };
}

// sessionCookieFor() signs people in as `<uid>@Example.test`, so their invitation is addressed to the lower-case form
const addressOf = (uid) => `${uid}@example.test`;
const invitation = (over = {}) => ({
  institutionId: 'inst1',
  institutionName: 'School',
  email: addressOf('u_bob'),
  role: 'teacher',
  status: 'pending',
  invitedBy: 'u_admin',
  createdAt: T0,
  ...over,
});
// an invitation with some fields really missing (Firestore refuses `undefined` as a value, so a field is left out, not set to undefined)
const lacking = (...keys) => Object.fromEntries(Object.entries(invitation()).filter(([key]) => !keys.includes(key)));
async function seed(
  t,
  {
    id = 'inst1',
    plan = 'free',
    members = { u_admin: 'institution_admin' },
    usage,
    invitations = { inv1: invitation() },
  } = {},
) {
  await t.db.doc(`institutions/${id}`).set({ name: 'School', plan, createdBy: 'u_admin' });
  for (const [uid, role] of Object.entries(members))
    await t.db.doc(`memberships/${uid}_${id}`).set({ uid, institutionId: id, role });
  if (usage) await t.db.doc(`usage/${id}`).set({ schemaVersion: 1, institutionId: id, counters: usage, months: {} });
  for (const [invitationId, data] of Object.entries(invitations))
    await t.db.doc(`invitations/${invitationId}`).set(data);
}
const accept = (t, invitationId = 'inv1', { uid = 'u_bob', body, cookie, ...extra } = {}) =>
  t.routes.POST(
    req('/api/invitations/accept', {
      method: 'POST',
      body: body ?? { invitationId },
      cookie: cookie ?? sessionCookieFor(t, uid),
      ...extra,
    }),
  );
const errorOf = async (res) => (await res.json()).error;
const read = async (t, path) => (await t.db.doc(path).get()).data();
const members = async (t) => (await read(t, 'usage/inst1'))?.counters?.members;
const memberDocs = (t) => t.db.list('memberships').filter((m) => m.institutionId === 'inst1');

test('accepting: one transaction creates the membership, marks the invitation accepted, moves the member counter and writes an audit entry', async () => {
  const t = setup();
  await seed(t, { usage: { members: 1, papers: 0, questions: 0 } });
  const res = await accept(t);
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true, institutionId: 'inst1', role: 'teacher' });

  const { createdAt, ...member } = await read(t, 'memberships/u_bob_inst1');
  assert.ok(createdAt);
  assert.deepEqual(
    member,
    {
      uid: 'u_bob',
      institutionId: 'inst1',
      role: 'teacher',
      invitationId: 'inv1',
      displayName: 'User u_bob',
      email: 'u_bob@example.test',
      photoURL: '',
    },
    'the document the old client wrote, field for field; the name and address come from the verified session, the address lower-cased',
  );

  const { respondedAt, ...inv } = await read(t, 'invitations/inv1');
  assert.ok(respondedAt);
  assert.deepEqual(
    inv,
    { ...invitation(), status: 'accepted', acceptedBy: 'u_bob' },
    'only status, acceptedBy and respondedAt change',
  );

  assert.deepEqual((await read(t, 'usage/inst1')).counters, { members: 2, papers: 0, questions: 0 });

  const entries = t.db.list('auditLogs');
  assert.equal(entries.length, 1);
  assert.deepEqual(
    [entries[0].action, entries[0].actor.uid, entries[0].target, entries[0].meta],
    [
      'member.join',
      'u_bob',
      { type: 'member', id: 'u_bob', institutionId: 'inst1' },
      { role: 'teacher', invitationId: 'inv1' },
    ],
  );
});

test('an institution made by the old app has no usage document: the first accept counts the real members, then adds the new one', async () => {
  const t = setup();
  await seed(t, { members: { u_admin: 'institution_admin', u_old: 'viewer' } });
  assert.equal((await accept(t)).status, 201);
  assert.equal(await members(t), 3, 'two real members were counted, plus the one who joined');
});

test('the new membership is exactly what every other endpoint reads: loadAccess() accepts it, with the invited role', async () => {
  const t = setup();
  await seed(t, { invitations: { inv1: invitation({ role: 'paper_reviewer' }) } });
  assert.equal((await accept(t)).status, 201);
  const access = await t.db.runTransaction((tx) =>
    loadAccess(tx, t.db, { uid: 'u_bob', institutionId: 'inst1', permission: 'papers.review', now: T0 }),
  );
  assert.equal(access.role, 'paper_reviewer');
  await assert.rejects(
    t.db.runTransaction((tx) =>
      loadAccess(tx, t.db, { uid: 'u_bob', institutionId: 'inst1', permission: 'billing.manage', now: T0 }),
    ),
    (e) => e.status === 403,
    'and the role is what limits him, not the invitation',
  );
});

test('every role an invitation can carry is accepted and stored as it is', async () => {
  for (const role of TENANT_ROLES) {
    const t = setup();
    await seed(t, { invitations: { inv1: invitation({ role }) } });
    assert.equal((await accept(t)).status, 201, role);
    assert.equal((await read(t, 'memberships/u_bob_inst1')).role, role);
  }
});

test('who may call it: no cookie is 401, a foreign or header-less request is 403, junk is 422 - nothing is written in any of those cases', async () => {
  const t = setup();
  await seed(t);
  const before = JSON.stringify([...t.db.docs]);
  assert.equal(
    (await t.routes.POST(req('/api/invitations/accept', { method: 'POST', body: { invitationId: 'inv1' } }))).status,
    401,
  );
  const foreign = await accept(t, 'inv1', { headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await errorOf(foreign)).code, 'csrf_failed');
  for (const body of [
    {},
    { invitationId: '' },
    { invitationId: 'a/b' },
    { invitationId: 'inv1 ' },
    { invitationId: 5 },
    { invitationId: 'x'.repeat(129) },
    [],
    'str',
  ])
    assert.equal((await accept(t, 'inv1', { body })).status, 422, JSON.stringify(body));
  assert.equal(JSON.stringify([...t.db.docs]), before, 'no document of any kind changed');
});

test('forged fields: the request cannot name the institution, the role, the person or the counters - the schema refuses unknown keys', async () => {
  const t = setup();
  await seed(t, { invitations: { inv1: invitation(), other: invitation({ institutionId: 'inst2' }) } });
  const before = JSON.stringify([...t.db.docs]);
  for (const extra of [
    { institutionId: 'inst2' },
    { role: 'institution_admin' },
    { uid: 'u_someone_else' },
    { status: 'accepted' },
    { counters: { members: -5 } },
    { email: 'admin@example.test' },
    { __proto__: { role: 'institution_admin' }, role: 'institution_admin' },
  ])
    assert.equal(
      (await accept(t, 'inv1', { body: { invitationId: 'inv1', ...extra } })).status,
      422,
      JSON.stringify(extra),
    );
  assert.equal(JSON.stringify([...t.db.docs]), before);
});

test("somebody else's invitation gets exactly the answer a missing one gets, and nothing changes", async () => {
  const t = setup();
  await seed(t);
  const before = JSON.stringify([...t.db.docs]);
  const stolen = await accept(t, 'inv1', { uid: 'u_mallory' });
  const missing = await accept(t, 'no-such-invitation', { uid: 'u_mallory' });
  assert.equal(stolen.status, 404);
  assert.equal(missing.status, 404);
  const [a, b] = [await errorOf(stolen), await errorOf(missing)];
  assert.deepEqual([a.code, a.message], [b.code, b.message], 'the two cannot be told apart');
  assert.equal(a.code, 'invitation_not_found');
  assert.equal(JSON.stringify([...t.db.docs]), before);
});

test('the address is compared in lower case on both sides: "Bob@Example.test " in the invitation matches the signed-in address', async () => {
  const t = setup();
  await seed(t, { invitations: { inv1: invitation({ email: ' U_Bob@EXAMPLE.test ' }) } });
  assert.equal((await accept(t)).status, 201);
  assert.equal((await read(t, 'memberships/u_bob_inst1')).email, 'u_bob@example.test');
});

test('an address that is not verified (or missing) cannot accept, even with a valid session', async () => {
  const t = setup();
  await seed(t);
  const before = JSON.stringify([...t.db.docs]);
  for (const claims of [
    { email_verified: false },
    { email_verified: undefined },
    { email: undefined },
    { email: '' },
  ]) {
    const res = await accept(t, 'inv1', { cookie: sessionCookieFor(t, 'u_bob', claims) });
    assert.equal(res.status, 403, JSON.stringify(claims));
    assert.equal((await errorOf(res)).code, 'email_not_verified');
  }
  assert.equal(JSON.stringify([...t.db.docs]), before);
});

test('only a pending invitation can be accepted: accepted, declined and replayed ones are 409 and change nothing', async () => {
  const t = setup();
  await seed(t, {
    invitations: {
      inv1: invitation(),
      done: invitation({ status: 'accepted' }),
      no: invitation({ status: 'declined' }),
      odd: lacking('status'),
    },
  });
  assert.equal((await accept(t)).status, 201);
  const afterFirst = JSON.stringify([...t.db.docs]);
  for (const id of ['inv1', 'done', 'no', 'odd']) {
    const res = await accept(t, id);
    assert.equal(res.status, 409, id);
    assert.equal((await errorOf(res)).code, 'invitation_not_pending');
  }
  assert.equal(
    JSON.stringify([...t.db.docs]),
    afterFirst,
    'the replay changed nothing: one membership, one counter step, one audit entry',
  );
  assert.equal(await members(t), 2);
  assert.equal(t.db.list('auditLogs').length, 1);
});

test('an invitation whose stored data is not usable is refused with 409 and never reaches the database as a path or a role', async () => {
  const t = setup();
  await seed(t, {
    invitations: {
      owner: invitation({ role: 'owner' }),
      sup: invitation({ role: 'super_admin' }),
      norole: lacking('role'),
      slash: invitation({ institutionId: 'inst1/memberships/x' }),
      dots: invitation({ institutionId: '..' }),
      noinst: lacking('institutionId'),
      num: invitation({ institutionId: 7 }),
    },
  });
  const before = JSON.stringify([...t.db.docs]);
  for (const id of ['owner', 'sup', 'norole', 'slash', 'dots', 'noinst', 'num']) {
    const res = await accept(t, id);
    assert.equal(res.status, 409, id);
    assert.equal((await errorOf(res)).code, 'invitation_invalid');
  }
  assert.equal(JSON.stringify([...t.db.docs]), before);
});

test('an invitation to an institution that does not exist is "not found"', async () => {
  const t = setup();
  await seed(t, { invitations: { inv1: invitation({ institutionId: 'gone' }) } });
  const res = await accept(t);
  assert.equal(res.status, 404);
  assert.equal((await errorOf(res)).code, 'invitation_not_found');
  assert.equal(t.db.list('memberships').filter((m) => m.institutionId === 'gone').length, 0);
});

test('somebody who is a member already gets 409 already_member; the invitation stays pending and the counter does not move', async () => {
  const t = setup();
  await seed(t, {
    members: { u_admin: 'institution_admin', u_bob: 'viewer' },
    usage: { members: 2, papers: 0, questions: 0 },
  });
  const res = await accept(t);
  assert.equal(res.status, 409);
  assert.equal((await errorOf(res)).code, 'already_member');
  assert.equal(
    (await read(t, 'memberships/u_bob_inst1')).role,
    'viewer',
    'the existing role is not replaced by the invited one',
  );
  assert.equal((await read(t, 'invitations/inv1')).status, 'pending');
  assert.equal(await members(t), 2);
});

// ---- the plan limit (free plan: 3 members)
test('free plan, institution full: 403 plan_limit_exceeded, no numbers in the answer, nothing joins, the invitation stays pending', async () => {
  const t = setup();
  await seed(t, {
    members: { u_admin: 'institution_admin', u_a: 'teacher', u_b: 'teacher' },
    usage: { members: 3, papers: 0, questions: 0 },
  });
  const res = await accept(t);
  assert.equal(res.status, 403);
  const error = await errorOf(res);
  assert.equal(error.code, 'plan_limit_exceeded');
  assert.equal(
    error.details,
    undefined,
    'an outsider is not told how many members the institution has or what its limit is',
  );
  assert.doesNotMatch(error.message, /\d/);
  assert.equal(await read(t, 'memberships/u_bob_inst1'), undefined);
  assert.equal(memberDocs(t).length, 3);
  assert.equal((await read(t, 'invitations/inv1')).status, 'pending');
  assert.equal(await members(t), 3);
  assert.equal(t.db.list('auditLogs').length, 0, 'a refusal is not a join');
});

test('with no usage document yet, a refusal still keeps the first count (so the next request does not count again)', async () => {
  const t = setup();
  await seed(t, { members: { u_admin: 'institution_admin', u_a: 'teacher', u_b: 'teacher' } });
  assert.equal((await accept(t)).status, 403);
  assert.deepEqual((await read(t, 'usage/inst1')).counters, { members: 3, papers: 0, questions: 0 });
});

test('a stored counter that is too high (the old app deletes members without telling it) is recounted before anybody is refused, and repaired', async () => {
  const t = setup();
  await seed(t, { usage: { members: 3, papers: 4, questions: 5 } }); // really one member
  assert.equal((await accept(t)).status, 201);
  assert.deepEqual((await read(t, 'usage/inst1')).counters.members, 2);
  assert.equal(memberDocs(t).length, 2);
});

test('a paid plan has room: starter allows 10 members, so the 4th joins; its 11th does not', async () => {
  const t = setup();
  await seed(t, {
    plan: 'starter',
    members: { u_admin: 'institution_admin', u_a: 'teacher', u_b: 'teacher' },
    usage: { members: 3, papers: 0, questions: 0 },
  });
  assert.equal((await accept(t)).status, 201);
  const full = setup();
  const ten = Object.fromEntries(
    ['u_admin', 'u_1', 'u_2', 'u_3', 'u_4', 'u_5', 'u_6', 'u_7', 'u_8', 'u_9'].map((u) => [u, 'teacher']),
  );
  await seed(full, { plan: 'starter', members: ten, usage: { members: 10, papers: 0, questions: 0 } });
  const res = await accept(full);
  assert.equal(res.status, 403);
  assert.equal((await errorOf(res)).code, 'plan_limit_exceeded');
});

test('an unknown plan name is treated as the free plan (fail safe)', async () => {
  const t = setup();
  await seed(t, {
    plan: 'platinum-forever',
    members: { u_admin: 'institution_admin', u_a: 'teacher', u_b: 'teacher' },
    usage: { members: 3, papers: 0, questions: 0 },
  });
  assert.equal((await accept(t)).status, 403);
});

test('the race for the last seat: five people accept at the same moment for one free seat, exactly one gets it', async () => {
  const t = setup({ permissive: true });
  const people = ['u_p1', 'u_p2', 'u_p3', 'u_p4', 'u_p5'];
  await seed(t, {
    members: { u_admin: 'institution_admin', u_a: 'teacher' },
    usage: { members: 2, papers: 0, questions: 0 },
    invitations: Object.fromEntries(people.map((uid) => [`inv_${uid}`, invitation({ email: addressOf(uid) })])),
  });
  const results = await Promise.all(people.map((uid) => accept(t, `inv_${uid}`, { uid })));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 403, 403, 403, 403]);
  assert.equal(memberDocs(t).length, 3);
  assert.equal(await members(t), 3);
  assert.equal(t.db.list('auditLogs').length, 1);
});

test('the same invitation sent twice at the same moment makes one membership and one counter step; the other call is 409', async () => {
  const t = setup({ permissive: true });
  await seed(t, { usage: { members: 1, papers: 0, questions: 0 } });
  const results = await Promise.all([accept(t), accept(t), accept(t)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
  assert.equal(memberDocs(t).length, 2);
  assert.equal(await members(t), 2);
});

test('all or nothing: if the audit entry cannot be written, no membership, no status change and no counter change is stored', async () => {
  const t = setup();
  await seed(t, { usage: { members: 1, papers: 0, questions: 0 } });
  t.db.failWrites = /^auditLogs\//;
  const res = await accept(t);
  assert.equal(res.status, 500);
  assert.equal(await read(t, 'memberships/u_bob_inst1'), undefined);
  assert.equal((await read(t, 'invitations/inv1')).status, 'pending');
  assert.equal(await members(t), 1);
});

test('heavy contention on the counter ends as a retryable 503 busy, never as a half-done join', async () => {
  const t = setup({ permissive: true });
  await seed(t, { plan: 'enterprise', usage: { members: 1, papers: 0, questions: 0 } });
  const original = t.db.runTransaction.bind(t.db);
  t.db.runTransaction = async () => {
    throw Object.assign(new Error('10 ABORTED: Too much contention on these documents.'), { code: 10 });
  };
  const res = await accept(t);
  t.db.runTransaction = original;
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'busy');
  assert.equal(res.headers.get('retry-after'), '1');
  assert.equal(await read(t, 'memberships/u_bob_inst1'), undefined);
});

test('a revoked session cannot accept (the route kit checks revocation before anything else)', async () => {
  const t = setup();
  await seed(t);
  await t.auth.revokeRefreshTokens('u_bob');
  t.clock.advance(2000);
  const res = await accept(t, 'inv1', { cookie: sessionCookieFor(t, 'u_bob', { iat: Math.floor(T0 / 1000) - 600 }) });
  assert.equal(res.status, 401);
  assert.equal(await read(t, 'memberships/u_bob_inst1'), undefined);
});

test('without Admin credentials the endpoint says so (503) and writes nothing', async () => {
  const t = setup({ env: { FIREBASE_AUTH_EMULATOR_HOST: '' } });
  await seed(t);
  const res = await accept(t);
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'server_not_configured');
  assert.equal(await read(t, 'memberships/u_bob_inst1'), undefined);
});

test('the Next route file exposes POST only, on the Node runtime, never cached', async () => {
  const mod = await import('../../src/app/api/invitations/accept/route.js');
  assert.equal(typeof mod.POST, 'function');
  assert.equal(mod.runtime, 'nodejs');
  assert.equal(mod.dynamic, 'force-dynamic');
  for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal(mod[m], undefined, `${m} must not exist`);
});

test('defence in depth: even if a body with extra keys reached the handler, the stored invitation decides the institution and the role', async () => {
  const t = setup();
  await seed(t, {
    invitations: { inv1: invitation({ role: 'viewer' }), inv2: invitation({ institutionId: 'inst2' }) },
  });
  await t.db.doc('institutions/inst2').set({ name: 'Other', plan: 'free', createdBy: 'u_x' });
  const ctx = {
    body: {
      invitationId: 'inv1',
      institutionId: 'inst2',
      role: 'institution_admin',
      uid: 'u_evil',
      status: 'accepted',
    },
    user: { uid: 'u_bob', email: 'U_Bob@Example.test', emailVerified: true, name: 'Bob', picture: null },
    runtime: t.runtime,
    env: t.env,
    requestId: 'request-0001',
    ip: '203.0.113.9',
    request: new Request('https://exam.test/api/invitations/accept', { method: 'POST' }),
    now: () => T0,
  };
  const body = await (await acceptInvitation(ctx)).json();
  assert.deepEqual(body, { ok: true, institutionId: 'inst1', role: 'viewer' });
  const { createdAt, ...member } = await read(t, 'memberships/u_bob_inst1');
  assert.ok(createdAt);
  assert.deepEqual(member, {
    uid: 'u_bob', // the session's user, not the one named in the body
    institutionId: 'inst1',
    role: 'viewer',
    invitationId: 'inv1',
    displayName: 'Bob',
    email: 'u_bob@example.test',
    photoURL: '',
  });
  assert.equal((await read(t, 'invitations/inv1')).acceptedBy, 'u_bob');
  assert.deepEqual(
    [await read(t, 'memberships/u_bob_inst2'), await read(t, 'memberships/u_evil_inst1')],
    [undefined, undefined],
  );
  assert.equal((await read(t, 'invitations/inv2')).status, 'pending');
});
