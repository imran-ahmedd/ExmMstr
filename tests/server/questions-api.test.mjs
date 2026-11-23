// POST /api/questions as the browser (or an attacker with a modified browser) would call it. The questions are the app's own sample
// questions, packed by the app's own packQuestion(), so "the server accepts what the client produces" is tested, not assumed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSamplePaper } from '../../src/legacy/constants/samplePaper.js';
import { QUESTION_TYPES } from '../../src/legacy/constants/questionTypes.js';
import { packQuestion } from '../../src/legacy/utils/questionPack.js';
import { QUESTION_TYPE_IDS } from '../../src/shared/schemas/index.js';
import { TENANT_ROLE_PERMISSIONS } from '../../src/shared/permissions/index.js';
import { createQuestions, questionRoutes } from '../../src/server/api/questions.js';
import { T0, makeRuntime, req, sessionCookieFor } from './helpers/runtime.mjs';

const open = { check: () => ({ allowed: true }) };
const sample = Object.values(buildSamplePaper().items);
const draftOf = (q, extra = {}) => {
  const { institutionId: _ignored, ...draft } = packQuestion(q, 'x');
  return { ...draft, ...extra };
};
const drafts = sample.map((q) => draftOf(q));
const oneDraft = (i = 0) => structuredClone(drafts[i % drafts.length]);

function setup({ env, permissive = false } = {}) {
  const t = makeRuntime({ env, ...(permissive ? { limiter: () => open } : {}) });
  return { ...t, routes: questionRoutes(t.runtime) };
}
async function seedTenant(t, { id = 'inst1', plan = 'free', members = { u_alice: 'teacher' }, usage, real = 0 } = {}) {
  await t.db.doc(`institutions/${id}`).set({ name: 'School', plan, createdBy: 'u_owner' });
  for (const [uid, role] of Object.entries(members))
    await t.db.doc(`memberships/${uid}_${id}`).set({ uid, institutionId: id, role });
  for (let i = 0; i < real; i++) await t.db.doc(`questionBank/${id}-seed${i}`).set({ institutionId: id });
  if (usage) await t.db.doc(`usage/${id}`).set({ schemaVersion: 1, institutionId: id, counters: usage, months: {} });
}
const add = (t, questions, { uid = 'u_alice', institutionId = 'inst1', body, ...extra } = {}) =>
  t.routes.POST(
    req('/api/questions', {
      method: 'POST',
      body: body ?? { institutionId, questions },
      cookie: sessionCookieFor(t, uid),
      ...extra,
    }),
  );
const errorOf = async (res) => (await res.json()).error;
const countOf = (t, collection) => t.db.list(collection).length;
const counter = async (t, id = 'inst1') => (await t.db.doc(`usage/${id}`).get()).data()?.counters?.questions;

test('the schema knows exactly the question types the app has', () => {
  assert.deepEqual(
    QUESTION_TYPE_IDS,
    QUESTION_TYPES.map((t) => t.id),
  );
});

test('every sample question the app builds is accepted and stored field for field, with owner, status, version and timestamps from the server', async () => {
  const t = setup();
  await seedTenant(t);
  const res = await add(t, drafts);
  assert.equal(res.status, 201);
  const { ids } = await res.json();
  assert.equal(ids.length, sample.length);
  assert.equal(new Set(ids).size, ids.length);
  for (const [i, id] of ids.entries()) {
    const stored = (await t.db.doc(`questionBank/${id}`).get()).data();
    const { createdAt, updatedAt, ...rest } = stored;
    assert.ok(createdAt && updatedAt);
    assert.deepEqual(rest, {
      ...packQuestion(sample[i], 'inst1'),
      createdBy: 'u_alice',
      status: 'active',
      favoritedBy: [],
      version: 1,
    });
  }
  assert.equal(await counter(t), sample.length);
  assert.equal(countOf(t, 'answerKeys'), 0, 'no key was sent, so none is stored');
});

test('answer keys are stored in their own collection, exactly like the old client wrote them', async () => {
  const t = setup();
  await seedTenant(t);
  const key = { correct: ['b'], note: 'শাপলা' };
  const res = await add(t, [oneDraft(0), { ...oneDraft(1), key }]);
  const { ids } = await res.json();
  assert.equal((await t.db.doc(`answerKeys/b_${ids[0]}`).get()).exists, false);
  const { updatedAt, ...stored } = (await t.db.doc(`answerKeys/b_${ids[1]}`).get()).data();
  assert.ok(updatedAt);
  assert.deepEqual(stored, {
    institutionId: 'inst1',
    scope: 'bank',
    paperId: null,
    questionId: ids[1],
    data: JSON.stringify(key),
    createdBy: 'u_alice',
  });
  assert.equal(
    (await t.db.doc(`questionBank/${ids[1]}`).get()).data().key,
    undefined,
    'the key is never part of the question document',
  );
});

test('a role that may write questions but not answer keys can add questions, and is refused (403) when it sends a key, with nothing written', async () => {
  // Today every role that may create questions may also edit answer keys, so for this one test the teacher loses that permission.
  const original = TENANT_ROLE_PERMISSIONS.teacher;
  TENANT_ROLE_PERMISSIONS.teacher = original.filter((permission) => permission !== 'answerKeys.edit');
  try {
    const t = setup({ permissive: true });
    await seedTenant(t);
    assert.equal((await add(t, [oneDraft(0)])).status, 201);
    const refused = await add(t, [oneDraft(1), { ...oneDraft(2), key: { correct: ['a'] } }]);
    assert.equal(refused.status, 403);
    const e = await errorOf(refused);
    assert.deepEqual([e.code, e.details], ['forbidden', { permission: 'answerKeys.edit' }]);
    assert.equal(countOf(t, 'questionBank'), 1, 'not even the question without a key from the refused request');
    assert.equal(countOf(t, 'answerKeys'), 0);
    assert.equal(await counter(t), 1);
  } finally {
    TENANT_ROLE_PERMISSIONS.teacher = original;
  }
});

test("defence in depth: even if a question with server-owned fields reached the handler, owner, status, version, favourites and institution stay the server's", async () => {
  const t = setup();
  await seedTenant(t);
  const ctx = {
    body: {
      institutionId: 'inst1',
      questions: [
        {
          ...oneDraft(0),
          createdBy: 'u_evil',
          status: 'archived',
          version: 99,
          favoritedBy: ['u_evil'],
          institutionId: 'inst_other',
          createdAt: 0,
          updatedAt: 0,
          key: { correct: ['b'] },
          scope: 'paper',
          paperId: 'p_other',
        },
      ],
    },
    user: { uid: 'u_alice', email: 'alice@example.test', name: 'Alice', picture: null },
    runtime: t.runtime,
    env: t.env,
    requestId: 'request-0001',
    ip: '203.0.113.9',
    request: new Request('https://exam.test/api/questions', { method: 'POST' }),
    now: () => T0,
  };
  const { ids } = await (await createQuestions(ctx)).json();
  const stored = (await t.db.doc(`questionBank/${ids[0]}`).get()).data();
  assert.deepEqual(Object.keys(stored).sort(), [
    'chapter',
    'className',
    'createdAt',
    'createdBy',
    'data',
    'department',
    'difficulty',
    'favoritedBy',
    'fingerprint',
    'group',
    'institutionId',
    'marks',
    'searchText',
    'status',
    'subject',
    'tags',
    'topic',
    'type',
    'updatedAt',
    'version',
  ]);
  assert.deepEqual(
    [stored.createdBy, stored.status, stored.version, stored.favoritedBy, stored.institutionId],
    ['u_alice', 'active', 1, [], 'inst1'],
  );
  assert.notEqual(stored.createdAt, 0);
  assert.notEqual(stored.updatedAt, 0);
  const { updatedAt, ...keyDoc } = (await t.db.doc(`answerKeys/b_${ids[0]}`).get()).data();
  assert.notEqual(updatedAt, 0);
  assert.deepEqual(keyDoc, {
    institutionId: 'inst1',
    scope: 'bank',
    paperId: null,
    questionId: ids[0],
    data: JSON.stringify({ correct: ['b'] }),
    createdBy: 'u_alice',
  });
});

test('roles: those who may write questions can; viewers, print operators, reviewers and exam controllers cannot; strangers see "not found"', async () => {
  const t = setup({ permissive: true });
  const roles = {
    u_admin: 'institution_admin',
    u_teacher: 'teacher',
    u_head: 'department_head',
    u_editor: 'editor',
    u_viewer: 'viewer',
    u_print: 'print_operator',
    u_review: 'paper_reviewer',
    u_exam: 'examination_controller',
  };
  await seedTenant(t, { members: roles });
  const outcome = {};
  for (const uid of [...Object.keys(roles), 'u_stranger']) outcome[uid] = (await add(t, [oneDraft()], { uid })).status;
  assert.deepEqual(outcome, {
    u_admin: 201,
    u_teacher: 201,
    u_head: 201,
    u_editor: 201,
    u_viewer: 403,
    u_print: 403,
    u_review: 403,
    u_exam: 403,
    u_stranger: 404,
  });
  assert.equal(countOf(t, 'questionBank'), 4, 'only the four allowed requests wrote anything');
  assert.equal(await counter(t), 4);
  const denied = await errorOf(await add(t, [oneDraft()], { uid: 'u_viewer' }));
  assert.deepEqual([denied.code, denied.details], ['forbidden', { permission: 'questions.create' }]);
});

test('another institution: being a member of one does not give access to another, and nothing is written there', async () => {
  const t = setup();
  await seedTenant(t, { id: 'inst1', members: { u_alice: 'teacher' } });
  await seedTenant(t, {
    id: 'inst2',
    members: { u_bob: 'institution_admin' },
    usage: { members: 1, papers: 0, questions: 7 },
  });
  const res = await add(t, [oneDraft()], { institutionId: 'inst2' });
  assert.equal(res.status, 404);
  assert.equal(await counter(t, 'inst2'), 7);
  assert.equal(countOf(t, 'questionBank'), 0);
});

test("the free plan allows 100 questions: a request that would pass the limit is refused whole, with the tenant's own numbers", async () => {
  const t = setup();
  await seedTenant(t, { usage: { members: 1, papers: 0, questions: 98 }, real: 98 });
  const refused = await add(t, [oneDraft(0), oneDraft(1), oneDraft(2)]);
  assert.equal(refused.status, 403);
  const e = await errorOf(refused);
  assert.deepEqual(
    [e.code, e.details],
    ['plan_limit_exceeded', { key: 'questions', limit: 100, used: 98, remaining: 2 }],
  );
  assert.equal(countOf(t, 'questionBank'), 98, 'not even the two that would have fitted');
  assert.equal((await add(t, [oneDraft(0), oneDraft(1)])).status, 201);
  assert.equal(await counter(t), 100);
  assert.equal((await add(t, [oneDraft()])).status, 403);
  assert.equal(await counter(t), 100);
});

test('scripted attempt "past the limit": 130 single creations, exactly 100 succeed and the bank holds exactly 100', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t);
  const statuses = [];
  for (let i = 0; i < 130; i++) statuses.push((await add(t, [oneDraft(i)])).status);
  assert.equal(statuses.filter((s) => s === 201).length, 100);
  assert.equal(statuses.filter((s) => s === 403).length, 30);
  assert.equal(countOf(t, 'questionBank'), 100);
  assert.equal(await counter(t), 100);
});

test('ten requests of 15 questions at once: the plan holds, exactly six fit (90 of 100) and the counter matches the bank', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t);
  const batch = Array.from({ length: 15 }, (_, i) => oneDraft(i));
  const results = await Promise.all(Array.from({ length: 10 }, () => add(t, batch)));
  assert.equal(results.filter((r) => r.status === 201).length, 6);
  assert.equal(results.filter((r) => r.status === 403).length, 4);
  assert.equal(countOf(t, 'questionBank'), 90);
  assert.equal(await counter(t), 90);
  assert.ok(t.db.stats.retries > 0, 'the race really happened');
});

test('a plan with no limit (-1) takes more than the free plan does', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t, { plan: 'enterprise' });
  for (let i = 0; i < 3; i++)
    assert.equal(
      (
        await add(
          t,
          Array.from({ length: 50 }, (_, j) => oneDraft(j)),
        )
      ).status,
      201,
    );
  assert.equal(await counter(t), 150);
});

test('an institution made by the old app has no counters yet: the first server write counts what is there and keeps the count', async () => {
  const t = setup();
  await seedTenant(t, { real: 99 });
  assert.equal((await t.db.doc('usage/inst1').get()).exists, false);
  const refused = await add(t, [oneDraft(0), oneDraft(1)]);
  assert.equal(refused.status, 403);
  assert.equal((await errorOf(refused)).details.used, 99, 'counted from the real documents');
  assert.equal(await counter(t), 99, 'and the count was stored even though this request was refused');
  assert.equal((await add(t, [oneDraft()])).status, 201);
  assert.equal(await counter(t), 100);
});

test('counters that are too high (documents deleted by the old client) are corrected before anyone is refused; accurate ones refuse', async () => {
  const t = setup();
  await seedTenant(t, { usage: { members: 1, papers: 0, questions: 100 }, real: 10 });
  assert.equal((await add(t, [oneDraft(), oneDraft(1)])).status, 201, 'the bank really has room');
  assert.equal(await counter(t), 12, 'recounted (10 real) plus the two new ones');

  const exact = setup();
  await seedTenant(exact, { usage: { members: 1, papers: 0, questions: 100 }, real: 100 });
  assert.equal((await add(exact, [oneDraft()])).status, 403, 'the bank really is full');
  assert.equal(await counter(exact), 100);
});

test('malformed questions are refused with 422 and nothing is written: types, marks, JSON data, sizes, tags, fingerprints, keys, extra fields', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t);
  const mutate = (fn) => {
    const q = oneDraft();
    fn(q);
    return q;
  };
  const bad = {
    'unknown type': mutate((q) => (q.type = 'essay')),
    'negative marks': mutate((q) => (q.marks = -1)),
    'huge marks': mutate((q) => (q.marks = 1001)),
    'marks as text': mutate((q) => (q.marks = '5')),
    'marks NaN-like': mutate((q) => (q.marks = null)),
    'unknown difficulty': mutate((q) => (q.difficulty = 'impossible')),
    'data not JSON': mutate((q) => (q.data = 'not json')),
    'data is an array': mutate((q) => (q.data = '[1,2]')),
    'data is null': mutate((q) => (q.data = 'null')),
    'data too large': mutate((q) => (q.data = JSON.stringify({ x: 'a'.repeat(30_000) }))),
    'too many tags': mutate((q) => (q.tags = Array.from({ length: 21 }, (_, i) => `t${i}`))),
    'empty tag': mutate((q) => (q.tags = ['ok', '  '])),
    'long tag': mutate((q) => (q.tags = ['x'.repeat(51)])),
    'search text too long': mutate((q) => (q.searchText = 'a'.repeat(6001))),
    'control characters in search text': mutate((q) => (q.searchText = 'a\u0000b')),
    'fingerprint with spaces': mutate((q) => (q.fingerprint = 'mcq: abc def')),
    'long subject': mutate((q) => (q.subject = 's'.repeat(121))),
    'key is a list': mutate((q) => (q.key = ['a'])),
    'key is text': mutate((q) => (q.key = 'a')),
    'key too large': mutate((q) => (q.key = { x: 'k'.repeat(20_001) })),
    'owner supplied': mutate((q) => (q.createdBy = 'u_someone')),
    'status supplied': mutate((q) => (q.status = 'archived')),
    'version supplied': mutate((q) => (q.version = 99)),
    'institution inside the question': mutate((q) => (q.institutionId = 'inst2')),
    'id supplied': mutate((q) => (q.id = 'chosen')),
    'favourites supplied': mutate((q) => (q.favoritedBy = ['u_alice'])),
    'timestamps supplied': mutate((q) => (q.createdAt = 0)),
  };
  for (const [label, q] of Object.entries(bad)) assert.equal((await add(t, [q])).status, 422, label);
  const shapes = {
    'no questions': { institutionId: 'inst1', questions: [] },
    'too many questions': { institutionId: 'inst1', questions: Array.from({ length: 51 }, (_, i) => oneDraft(i)) },
    'questions is an object': { institutionId: 'inst1', questions: oneDraft() },
    'no institution': { questions: [oneDraft()] },
    'path-like institution id': { institutionId: '../inst2', questions: [oneDraft()] },
    'empty institution id': { institutionId: '', questions: [oneDraft()] },
    'extra top-level field': { institutionId: 'inst1', questions: [oneDraft()], plan: 'enterprise' },
  };
  for (const [label, body] of Object.entries(shapes)) assert.equal((await add(t, null, { body })).status, 422, label);
  assert.equal(
    countOf(t, 'questionBank') + countOf(t, 'answerKeys') + countOf(t, 'auditLogs') + countOf(t, 'usage'),
    0,
  );
});

test('a body over 512 KB is refused (413) before it is parsed; no cookie is 401; a foreign page is 403', async () => {
  const t = setup();
  await seedTenant(t);
  const huge = await add(t, null, {
    body: { institutionId: 'inst1', questions: [oneDraft()], padding: 'x'.repeat(600_000) },
  });
  assert.equal(huge.status, 413);
  const anonymous = await t.routes.POST(
    req('/api/questions', { method: 'POST', body: { institutionId: 'inst1', questions: [oneDraft()] } }),
  );
  assert.equal(anonymous.status, 401);
  const foreign = await add(t, [oneDraft()], { headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(countOf(t, 'questionBank'), 0);
});

test('all or nothing: if the audit entry cannot be written, no question, key or counter is stored', async () => {
  const t = setup();
  await seedTenant(t, { usage: { members: 1, papers: 0, questions: 5 } });
  t.db.failWrites = /^auditLogs\//;
  const res = await add(t, [{ ...oneDraft(), key: { correct: ['a'] } }, oneDraft(1)]);
  assert.equal(res.status, 500);
  assert.deepEqual([countOf(t, 'questionBank'), countOf(t, 'answerKeys')], [0, 0]);
  assert.equal(await counter(t), 5);
});

test('one audit entry per request, naming the action, the institution and how many, never the content', async () => {
  const t = setup();
  await seedTenant(t);
  await add(t, [oneDraft(0), { ...oneDraft(1), key: { correct: ['a'] } }, oneDraft(2)]);
  const entries = t.db.list('auditLogs');
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.deepEqual(
    [entry.action, entry.actor.uid, entry.target, entry.meta],
    [
      'question.create',
      'u_alice',
      { type: 'institution', id: 'inst1', institutionId: 'inst1' },
      { count: 3, withKeys: true },
    ],
  );
  assert.ok(!JSON.stringify(entry).includes('শাপলা'));
});

test('the Next route file exposes POST only, on the Node runtime, never cached', async () => {
  const mod = await import('../../src/app/api/questions/route.js');
  assert.equal(typeof mod.POST, 'function');
  assert.deepEqual([mod.runtime, mod.dynamic], ['nodejs', 'force-dynamic']);
  for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal(mod[m], undefined, m);
});
