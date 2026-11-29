// POST /api/uploads as the browser (or an attacker with a modified browser) would call it: "may I upload this file?" -> an upload ticket.
// Real route kit, real settings, real schema, real Cloudinary signing; fake Firebase. Nothing here talks to Cloudinary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TENANT_ROLES, roleCan } from '../../src/shared/permissions/index.js';
import { UPLOAD_PURPOSES } from '../../src/shared/schemas/server.js';
import { UPLOAD_RULES, uploadRoutes } from '../../src/server/api/uploads.js';
import { assertTicketShape } from '../../src/server/storage/contract.js';
import { T0, makeRuntime, req, sessionCookieFor } from './helpers/runtime.mjs';
import { memoryProvider } from './helpers/storage.mjs';

const open = { check: () => ({ allowed: true }) };
const SECRET = 'cloudinary-secret-0123456789';
const CLOUDINARY_ENV = {
  CLOUDINARY_CLOUD_NAME: 'democloud',
  CLOUDINARY_API_KEY: '123456789012345',
  CLOUDINARY_API_SECRET: SECRET,
};

function setup({ env = CLOUDINARY_ENV, permissive = true, provider } = {}) {
  const t = makeRuntime({
    env,
    ...(permissive ? { limiter: () => open } : {}),
    ...(provider ? { uploadProvider: () => provider } : {}),
  });
  return { ...t, routes: uploadRoutes(t.runtime) };
}
async function seedTenant(t, { id = 'inst1', members = { u_alice: 'teacher' } } = {}) {
  await t.db.doc(`institutions/${id}`).set({ name: 'School', plan: 'free', createdBy: 'u_owner' });
  for (const [uid, role] of Object.entries(members))
    await t.db.doc(`memberships/${uid}_${id}`).set({ uid, institutionId: id, role });
}
const PNG = { purpose: 'question-image', fileName: 'diagram.png', contentType: 'image/png', size: 120_000 };
const ask = (t, body, { uid = 'u_alice', institutionId = 'inst1', ...extra } = {}) =>
  t.routes.POST(
    req('/api/uploads', {
      method: 'POST',
      body: body === undefined ? undefined : { institutionId, ...body },
      cookie: sessionCookieFor(t, uid),
      ...extra,
    }),
  );
const errorOf = async (res) => (await res.json()).error;

test('a teacher asking for a question image gets a ticket for her own institution, signed by the server, with no secret in it', async () => {
  const t = setup();
  await seedTenant(t);
  const res = await ask(t, PNG);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.ok(!text.includes(SECRET));
  const { ok, ticket } = JSON.parse(text);
  assert.equal(ok, true);
  assertTicketShape(ticket);
  assert.equal(ticket.provider, 'cloudinary');
  assert.match(ticket.key, /^exam-master\/inst1\/question-image\/[0-9a-f]{32}$/);
  assert.equal(ticket.fields.public_id, ticket.key);
  const seconds = Math.floor(T0 / 1000);
  assert.equal(
    ticket.fields.signature,
    createHash('sha1').update(`public_id=${ticket.key}&timestamp=${seconds}${SECRET}`).digest('hex'),
  );
  assert.deepEqual(ticket.constraints, {
    contentType: 'image/png',
    maxBytes: UPLOAD_PURPOSES['question-image'].maxBytes,
  });
  assert.ok(!JSON.stringify(ticket).includes(SECRET));
});

test('every ticket gets its own random key, so one cannot be reused for a second file', async () => {
  const t = setup();
  await seedTenant(t);
  const keys = new Set();
  for (let i = 0; i < 20; i++) keys.add((await (await ask(t, PNG)).json()).ticket.key);
  assert.equal(keys.size, 20);
});

test('who may ask for what is decided by the role, per purpose', async () => {
  const t = setup({ provider: memoryProvider() });
  const roles = Object.fromEntries(TENANT_ROLES.map((r) => [`u_${r}`, r]));
  await seedTenant(t, { members: roles });
  const liveRoles = (purpose) => {
    const rule = UPLOAD_RULES[purpose];
    return TENANT_ROLES.filter((r) => (rule.anyOf === null ? true : rule.anyOf.some((p) => roleCan(r, p))));
  };
  for (const purpose of ['logo', 'avatar', 'question-image']) {
    const body = { ...PNG, purpose };
    for (const role of TENANT_ROLES) {
      const res = await ask(t, body, { uid: `u_${role}` });
      const allowed = liveRoles(purpose).includes(role);
      assert.equal(res.status, allowed ? 200 : 403, `${purpose} as ${role}`);
      if (!allowed) assert.equal((await errorOf(res)).code, 'forbidden');
    }
  }
  // the matrix is not accidentally empty or open to everyone for the two purposes that need a permission
  assert.ok(liveRoles('question-image').length > 0 && liveRoles('question-image').length < TENANT_ROLES.length);
  assert.ok(liveRoles('logo').length > 0 && liveRoles('logo').length < TENANT_ROLES.length);
  assert.equal(liveRoles('avatar').length, TENANT_ROLES.length);
});

test('every upload purpose has a rule: a new purpose cannot be added without deciding who may use it', () => {
  assert.deepEqual(Object.keys(UPLOAD_RULES).sort(), Object.keys(UPLOAD_PURPOSES).sort());
  for (const [purpose, rule] of Object.entries(UPLOAD_RULES)) {
    assert.equal(typeof rule.live, 'boolean', purpose);
    if (rule.live) assert.ok(rule.anyOf === null || (Array.isArray(rule.anyOf) && rule.anyOf.length > 0), purpose);
  }
});

test('attachments and voice messages are refused for now (private storage is decision D7, Phase 6), and no ticket is issued', async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await seedTenant(t);
  const cases = [
    { purpose: 'attachment', fileName: 'notes.pdf', contentType: 'application/pdf', size: 1000 },
    { purpose: 'voice-message', fileName: 'note.webm', contentType: 'audio/webm', size: 1000 },
  ];
  for (const body of cases) {
    const res = await ask(t, body);
    assert.equal(res.status, 422, body.purpose);
    const error = await errorOf(res);
    assert.equal(error.code, 'validation_failed');
    assert.deepEqual(error.details, [
      { path: 'purpose', code: 'not_available', message: 'This kind of upload is not available yet.' },
    ]);
  }
  assert.equal(provider.issued.length, 0);
});

test('the file rules of the schema apply: type, size, name', async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await seedTenant(t);
  const refuse = async (change, path) => {
    const res = await ask(t, { ...PNG, ...change });
    assert.equal(res.status, 422, JSON.stringify(change));
    assert.ok(
      (await errorOf(res)).details.some((d) => d.path === path),
      `${JSON.stringify(change)} -> ${path}`,
    );
  };
  await refuse({ contentType: 'image/svg+xml', fileName: 'a.svg' }, 'contentType');
  await refuse({ contentType: 'text/html', fileName: 'a.html' }, 'contentType');
  await refuse({ contentType: 'application/pdf', fileName: 'a.pdf' }, 'contentType'); // allowed for attachments, not for question images
  await refuse({ size: UPLOAD_PURPOSES['question-image'].maxBytes + 1 }, 'size');
  await refuse({ size: 0 }, 'size');
  await refuse({ fileName: 'diagram.exe' }, 'fileName');
  await refuse({ purpose: 'not-a-purpose' }, 'purpose');
  assert.equal(provider.issued.length, 0, 'nothing is signed for a request that is refused');
});

test('a request cannot carry anything the schema does not name (no key, folder, provider or resource type of its own)', async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await seedTenant(t);
  for (const extra of [
    { key: 'other/inst2/logo/x' },
    { folder: 'x' },
    { provider: 'memory' },
    { public_id: 'x' },
    { resource_type: 'raw' },
  ]) {
    const res = await ask(t, { ...PNG, ...extra });
    assert.equal(res.status, 422, JSON.stringify(extra));
  }
  assert.equal(provider.issued.length, 0);
});

test('not a member: the same answer whether the institution exists or not, and nothing is issued', async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await seedTenant(t); // inst1 exists, u_mallory is not in it
  const stranger = await ask(t, PNG, { uid: 'u_mallory' });
  const missing = await ask(t, PNG, { uid: 'u_mallory', institutionId: 'nope' });
  assert.equal(stranger.status, 404);
  assert.equal(missing.status, 404);
  const [a, b] = [await errorOf(stranger), await errorOf(missing)];
  assert.deepEqual({ ...a, requestId: 'x' }, { ...b, requestId: 'x' });
  assert.equal(a.code, 'institution_not_found');
  assert.equal(provider.issued.length, 0);
});

test("a member of one institution cannot get a ticket inside another's folder", async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await seedTenant(t, { id: 'inst1', members: { u_alice: 'teacher' } });
  await seedTenant(t, { id: 'inst2', members: { u_bob: 'teacher' } });
  const res = await ask(t, PNG, { uid: 'u_alice', institutionId: 'inst2' });
  assert.equal(res.status, 404);
  assert.equal(provider.issued.length, 0);
  // each member gets a key inside the folder of the institution she belongs to, and no other
  const own = await ask(t, PNG, { uid: 'u_alice', institutionId: 'inst1' });
  assert.match((await own.json()).ticket.key, /^test-files\/inst1\//);
  const bobs = await ask(t, PNG, { uid: 'u_bob', institutionId: 'inst2' });
  assert.match((await bobs.json()).ticket.key, /^test-files\/inst2\//);
});

test('a hand-edited membership (fields that do not match its id) is not a membership', async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await t.db.doc('institutions/inst1').set({ name: 'School', plan: 'free' });
  await t.db
    .doc('memberships/u_alice_inst1')
    .set({ uid: 'u_someone_else', institutionId: 'inst1', role: 'institution_admin' });
  assert.equal((await ask(t, PNG)).status, 404);
  assert.equal(provider.issued.length, 0);
});

test('the kit still applies: no session, no CSRF header, wrong origin, wrong content type', async () => {
  const provider = memoryProvider();
  const t = setup({ provider });
  await seedTenant(t);
  const body = { institutionId: 'inst1', ...PNG };
  assert.equal((await t.routes.POST(req('/api/uploads', { method: 'POST', body }))).status, 401);
  const noCsrf = req('/api/uploads', {
    method: 'POST',
    body,
    cookie: sessionCookieFor(t),
    headers: { 'x-em-csrf': '' },
  });
  assert.equal((await t.routes.POST(noCsrf)).status, 403);
  const foreign = req('/api/uploads', {
    method: 'POST',
    body,
    cookie: sessionCookieFor(t),
    headers: { origin: 'https://evil.example' },
  });
  assert.equal((await t.routes.POST(foreign)).status, 403);
  const text = req('/api/uploads', {
    method: 'POST',
    body: JSON.stringify(body),
    json: false,
    cookie: sessionCookieFor(t),
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal((await t.routes.POST(text)).status, 415);
  assert.equal(provider.issued.length, 0);
});

test('uploads are not set up: a clear 503 that names no setting value, after the permission check, and nothing else changes', async () => {
  const t = setup({ env: {} });
  await seedTenant(t);
  const res = await ask(t, PNG);
  assert.equal(res.status, 503);
  const error = await errorOf(res);
  assert.equal(error.code, 'uploads_not_configured');
  assert.match(error.message, /not set up/i);
  // a stranger is still told "not found", never "not configured", so the answer is not a way to probe institutions
  assert.equal((await ask(t, PNG, { uid: 'u_mallory' })).status, 404);
});

test('half-set Cloudinary settings turn uploads off the same way, without printing the values', async () => {
  const t = setup({ env: { ...CLOUDINARY_ENV, CLOUDINARY_API_KEY: 'bad key!' } });
  await seedTenant(t);
  const res = await ask(t, PNG);
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.ok(!text.includes(SECRET) && !text.includes('bad key!'));
  assert.ok(
    t.logs.some((l) => l.event === 'uploads.unavailable' && /CLOUDINARY_API_KEY/.test(l.reason)),
    'the operator can see which setting is wrong in the log',
  );
  assert.ok(!JSON.stringify(t.logs).includes(SECRET));
});

test('the provider must keep its contract: a ticket with a secret-looking field never reaches the browser', async () => {
  const bad = {
    name: 'bad',
    keyPrefix: 'files',
    createUploadTicket: (i) => ({ ...memoryProvider().createUploadTicket(i), fields: { api_secret: SECRET } }),
  };
  const t = setup({ provider: bad });
  await seedTenant(t);
  const res = await ask(t, PNG);
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes(SECRET));
});

test('a provider that throws becomes a generic 500 with the cause only in the log', async () => {
  const broken = {
    name: 'broken',
    keyPrefix: 'files',
    createUploadTicket: () => {
      throw new Error('boom: internal detail');
    },
  };
  const t = setup({ provider: broken });
  await seedTenant(t);
  const res = await ask(t, PNG);
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes('boom'));
});

test('a rate limit applies per signed-in user', async () => {
  const t = setup({ permissive: false });
  await seedTenant(t);
  let limited = null;
  for (let i = 0; i < 40 && !limited; i++) {
    const res = await ask(t, PNG);
    if (res.status === 429) limited = res;
  }
  assert.ok(limited, 'the 30-per-minute upload limit must stop a script');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  // another user is not affected
  await t.db.doc('memberships/u_bob_inst1').set({ uid: 'u_bob', institutionId: 'inst1', role: 'teacher' });
  assert.equal((await ask(t, PNG, { uid: 'u_bob', ip: '203.0.113.77' })).status, 200);
});
