// POST /api/institutions, driven the way the browser (or an attacker with a modified browser) would call it.
// The scripted attempts here are the "50 institutions" and "forged field" cases of the Phase 2 exit gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstitution, institutionRoutes } from '../../src/server/api/institutions.js';
import { FakeFirestore } from './helpers/firestore.mjs';
import { T0 } from './helpers/runtime.mjs';
import { makeRuntime, req, sessionCookieFor } from './helpers/runtime.mjs';

const open = { check: () => ({ allowed: true }) }; // a limiter that never refuses: these tests are about the cap, not about rate limits

function setup({ env, permissive = false } = {}) {
  const t = makeRuntime({ env, ...(permissive ? { limiter: () => open } : {}) });
  return { ...t, routes: institutionRoutes(t.runtime) };
}
const school = (over = {}) => ({ name: 'Dhaka Model School', type: 'school', ...over });
const create = (t, body = school(), { uid = 'u_alice', ...extra } = {}) =>
  t.routes.POST(req('/api/institutions', { method: 'POST', body, cookie: sessionCookieFor(t, uid), ...extra }));
const errorOf = async (res) => (await res.json()).error;
const docsOf = (t, collection) => t.db.list(collection);

test('creating an institution: one transaction writes the institution, the admin membership, the usage counters and an audit entry', async () => {
  const t = setup();
  const res = await create(t, school({ address: 'Mirpur, Dhaka', website: 'https://school.example' }));
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['id', 'ok'], 'the answer carries the new id and nothing else');
  const id = body.id;

  const inst = (await t.db.doc(`institutions/${id}`).get()).data();
  assert.deepEqual(
    Object.keys(inst).sort(),
    [
      'address',
      'aiUsed',
      'createdAt',
      'createdBy',
      'email',
      'info',
      'logoUrl',
      'name',
      'phone',
      'plan',
      'type',
      'updatedAt',
      'website',
    ],
    'exactly the fields the old client wrote, so every existing screen keeps working',
  );
  assert.deepEqual(
    [inst.plan, inst.aiUsed, inst.createdBy, inst.name, inst.address],
    ['free', 0, 'u_alice', 'Dhaka Model School', 'Mirpur, Dhaka'],
  );

  const member = (await t.db.doc(`memberships/u_alice_${id}`).get()).data();
  assert.deepEqual(
    { ...member, createdAt: undefined },
    {
      uid: 'u_alice',
      institutionId: id,
      role: 'institution_admin',
      displayName: 'User u_alice',
      email: 'u_alice@example.test',
      photoURL: '',
      createdAt: undefined,
    },
    'identity and e-mail come from the verified session, lower-cased',
  );

  const usage = (await t.db.doc(`usage/${id}`).get()).data();
  assert.deepEqual(
    [usage.schemaVersion, usage.institutionId, usage.counters, usage.months],
    [1, id, { members: 1, papers: 0, questions: 0 }, {}],
  );

  const [entry, ...rest] = docsOf(t, 'auditLogs');
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [entry.action, entry.actor.uid, entry.target, entry.meta],
    ['institution.create', 'u_alice', { type: 'institution', id, institutionId: id }, { type: 'school' }],
  );
  assert.match(entry.ipHash, /^[0-9a-f]{32}$/);
});

test('who may call it: no cookie is 401, a foreign or header-less request is 403, junk is 422 - nothing is written in any of those cases', async () => {
  const t = setup();
  const anon = await t.routes.POST(req('/api/institutions', { method: 'POST', body: school() }));
  assert.equal(anon.status, 401);
  const foreign = await create(t, school(), { headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await errorOf(foreign)).code, 'csrf_failed');
  for (const body of [
    {},
    school({ name: 'x' }),
    school({ type: 'casino' }),
    school({ website: 'http://insecure.example' }),
    school({ email: 'not-an-email' }),
    [],
    'str',
  ])
    assert.equal((await create(t, body)).status, 422, JSON.stringify(body).slice(0, 50));
  assert.equal(t.db.docs.size, 0, 'no document of any kind was created');
});

test('forged fields: a request cannot choose the plan, the owner, the id, the usage or the counters - the schema refuses unknown keys', async () => {
  const t = setup();
  for (const extra of [
    { plan: 'enterprise' },
    { createdBy: 'u_someone_else' },
    { id: 'chosen-id' },
    { aiUsed: -1000 },
    { counters: { members: -5 } },
    { role: 'super_admin' },
    { createdAt: 0 },
    { __proto__: { plan: 'enterprise' }, plan: 'enterprise' },
  ]) {
    const res = await create(t, { ...school(), ...extra });
    assert.equal(res.status, 422, JSON.stringify(extra));
  }
  assert.equal(t.db.docs.size, 0);
});

test('S-03 "50 institutions": one account can create only MAX_INSTITUTIONS_PER_USER (3); the other 47 attempts are refused and nothing extra exists', async () => {
  const t = setup({ permissive: true });
  const statuses = [];
  for (let i = 0; i < 50; i++) statuses.push((await create(t, school({ name: `School number ${i}` }))).status);
  assert.equal(statuses.filter((s) => s === 201).length, 3);
  assert.equal(statuses.filter((s) => s === 403).length, 47);
  const refusal = await errorOf(await create(t));
  assert.deepEqual([refusal.code, refusal.details], ['institution_limit_reached', { limit: 3, owned: 3 }]);
  assert.equal(docsOf(t, 'institutions').length, 3);
  assert.equal(docsOf(t, 'memberships').length, 3);
  assert.equal(docsOf(t, 'usage').length, 3);
  assert.equal(docsOf(t, 'auditLogs').length, 3, 'only successful creations are audited as creations');
  // the cap is per account: somebody else is not affected
  assert.equal((await create(t, school(), { uid: 'u_bob' })).status, 201);
});

test('S-03 in parallel: ten simultaneous requests from one account still produce exactly three institutions', async () => {
  const t = setup({ permissive: true });
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => create(t, school({ name: `Parallel school ${i}` }))),
  );
  assert.equal(results.filter((r) => r.status === 201).length, 3);
  assert.equal(results.filter((r) => r.status === 403).length, 7);
  assert.equal(docsOf(t, 'institutions').length, 3, 'the transaction retried the losers against the new count');
  assert.ok(t.db.stats.retries > 0, 'the race really happened (otherwise this test proves nothing)');
});

test('S-03 in parallel, without trusting query-range locks: if Firestore protected only the documents a transaction read, ten simultaneous requests still produce exactly three institutions', async () => {
  // The cap counts the account's institutions with a query inside the transaction. Google documents serializable isolation for
  // transactions, which would make that enough, but it has not been tried on a real project. So the account's own document
  // (accountUsage/{uid}) is read and written by every attempt too, and two attempts of one account can never both commit on a stale count.
  const db = new FakeFirestore({ protectQueryRanges: false });
  const made = makeRuntime({ limiter: () => open, db: () => db });
  const t = { ...made, db, routes: institutionRoutes(made.runtime) };
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => create(t, school({ name: `Unprotected school ${i}` }))),
  );
  assert.equal(results.filter((r) => r.status === 201).length, 3);
  assert.equal(results.filter((r) => r.status === 403).length, 7);
  assert.equal(docsOf(t, 'institutions').length, 3);
  assert.equal(docsOf(t, 'memberships').length, 3);
  assert.ok(t.db.stats.retries > 0, 'the race really happened (otherwise this test proves nothing)');
  const account = (await t.db.doc('accountUsage/u_alice').get()).data();
  assert.deepEqual([account.uid, account.institutions], ['u_alice', 3], 'the account document keeps the tally');
});

test('institutions created before the server existed count toward the cap, and are left exactly as they were', async () => {
  const t = setup();
  for (const n of ['a', 'b', 'c'])
    await t.db.doc(`institutions/legacy_${n}`).set({ name: n, createdBy: 'u_alice', plan: 'professional' });
  const res = await create(t);
  assert.equal(res.status, 403);
  assert.equal((await errorOf(res)).code, 'institution_limit_reached');
  assert.deepEqual(
    docsOf(t, 'institutions').map((d) => d.plan),
    ['professional', 'professional', 'professional'],
    'nothing was modified',
  );
  // someone who joined an institution as a member (not creator) is not blocked
  await t.db.doc('institutions/theirs').set({ name: 't', createdBy: 'u_other', plan: 'free' });
  assert.equal((await create(t, school(), { uid: 'u_new' })).status, 201);
});

test('the cap is a setting: 1 means one, and a nonsense value falls back to the default instead of switching the protection off', async () => {
  const one = setup({ env: { MAX_INSTITUTIONS_PER_USER: '1' } });
  assert.equal((await create(one)).status, 201);
  assert.equal((await create(one)).status, 403);
  for (const bad of ['0', '-5', 'abc', '', 'Infinity']) {
    const t = setup({ env: { MAX_INSTITUTIONS_PER_USER: bad }, permissive: true });
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await create(t)).status);
    assert.equal(statuses.filter((s) => s === 201).length, 3, `"${bad}" behaves like the default`);
  }
  const high = setup({ env: { MAX_INSTITUTIONS_PER_USER: '9999' }, permissive: true });
  assert.equal(
    high.env.limits.maxInstitutionsPerUser,
    100,
    'and the setting is clamped, it can never mean "unlimited"',
  );
});

test('all or nothing: when the audit entry cannot be written, the institution, membership and usage are not created either', async () => {
  const t = setup();
  t.db.failWrites = /^auditLogs\//; // only the audit write fails; everything else could have been written
  const res = await create(t);
  assert.equal(res.status, 500);
  assert.equal((await errorOf(res)).code, 'internal_error');
  assert.equal(t.db.docs.size, 0, 'a change without its audit entry never exists');
  t.db.failWrites = false;
  assert.equal((await create(t)).status, 201, 'and the account has not used up any of its allowance');
});

test('bodies shaped like prototype pollution are refused as unknown keys, not merged into anything', async () => {
  const t = setup();
  for (const raw of [
    '{"name":"Dhaka Model School","type":"school","__proto__":{"plan":"enterprise"}}',
    '{"name":"Dhaka Model School","type":"school","constructor":{"prototype":{"plan":"enterprise"}}}',
  ]) {
    const res = await create(t, raw, { json: false, headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 422, raw);
  }
  assert.equal(t.db.docs.size, 0);
  assert.equal({}.plan, undefined, 'and Object.prototype is untouched');
});

test('rate limit per signed-in user: the 21st request in a minute is 429, even though the earlier ones were refused by the cap', async () => {
  const t = setup();
  const codes = [];
  for (let i = 0; i < 22; i++) codes.push((await create(t)).status);
  assert.deepEqual(codes.slice(0, 3), [201, 201, 201]);
  assert.ok(codes.slice(3, 20).every((c) => c === 403));
  assert.equal(codes[20], 429);
  assert.equal((await create(t, school(), { uid: 'u_bob' })).status, 201, 'another user is not affected');
});

test('without Admin credentials the endpoint says so (503) and writes nothing', async () => {
  const t = setup({ env: { FIREBASE_AUTH_EMULATOR_HOST: '' } }); // no emulator and no service account: not configured
  const res = await create(t);
  assert.equal(res.status, 503);
  assert.equal((await errorOf(res)).code, 'server_not_configured');
  assert.equal(t.db.docs.size, 0);
});

test('the Next route file exposes POST only, on the Node runtime, never cached', async () => {
  const mod = await import('../../src/app/api/institutions/route.js');
  assert.equal(typeof mod.POST, 'function');
  assert.equal(mod.runtime, 'nodejs');
  assert.equal(mod.dynamic, 'force-dynamic');
  for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal(mod[m], undefined, `${m} must not exist`);
});

test('defence in depth: even if a body with extra keys reached the handler, only the listed fields and the server-chosen values are stored', async () => {
  const t = setup();
  const ctx = {
    body: {
      ...school(),
      address: '',
      phone: '',
      email: '',
      website: '',
      logoUrl: '',
      info: '',
      plan: 'enterprise',
      createdBy: 'u_evil',
      aiUsed: -50,
      isVerified: true,
      createdAt: 0,
    },
    user: { uid: 'u_alice', email: 'Alice@Example.test', name: 'Alice', picture: null },
    runtime: t.runtime,
    env: t.env,
    requestId: 'request-0001',
    ip: '203.0.113.9',
    request: new Request('https://exam.test/api/institutions', { method: 'POST' }),
    now: () => T0,
  };
  const { id } = await (await createInstitution(ctx)).json();
  const stored = (await t.db.doc(`institutions/${id}`).get()).data();
  assert.deepEqual(Object.keys(stored).sort(), [
    'address',
    'aiUsed',
    'createdAt',
    'createdBy',
    'email',
    'info',
    'logoUrl',
    'name',
    'phone',
    'plan',
    'type',
    'updatedAt',
    'website',
  ]);
  assert.deepEqual([stored.plan, stored.createdBy, stored.aiUsed], ['free', 'u_alice', 0]);
  assert.notEqual(stored.createdAt, 0);
});
