// POST /api/papers as the browser (or an attacker with a modified browser) would call it. The request bodies are built with the app's own
// helpers (resolveDesign, infoFromInstitution, newSection, the built-in templates), so "the server accepts what the app sends" is tested,
// not assumed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_TEMPLATES, resolveDesign } from '../../src/legacy/constants/templates.js';
import { infoFromInstitution, newSection } from '../../src/legacy/utils/paper.js';
import { createPaper, paperRoutes } from '../../src/server/api/papers.js';
import { T0, makeRuntime, req, sessionCookieFor } from './helpers/runtime.mjs';

const open = { check: () => ({ allowed: true }) };
const INSTITUTION = {
  name: 'Dhaka Model School',
  address: 'ঢাকা',
  logoUrl: 'https://res.cloudinary.com/demo/logo.png',
};

// exactly what PaperLibrary.create() hands to createPaper(), except the uid: the session knows who is asking
const appPaper = (templateId = 'classic', title = 'অর্ধবার্ষিক পরীক্ষা ২০২৬') => {
  const tpl = BUILTIN_TEMPLATES.find((x) => x.id === templateId);
  return {
    title,
    info: { ...infoFromInstitution(INSTITUTION), examName: title },
    design: { ...resolveDesign(tpl ? tpl.design : {}), templateId: tpl ? tpl.id : 'custom' },
    sections: [newSection({ title: '' })],
  };
};
const LOCKED_TODAY = ['board', 'university', 'coaching', 'madrasa', 'training'];
const FREE_TODAY = ['classic', 'modern', 'minimal', 'custom'];

function setup({ env, permissive = false } = {}) {
  const t = makeRuntime({ env, ...(permissive ? { limiter: () => open } : {}) });
  return { ...t, routes: paperRoutes(t.runtime) };
}
async function seedTenant(t, { id = 'inst1', plan = 'free', members = { u_alice: 'teacher' }, usage, real = 0 } = {}) {
  await t.db.doc(`institutions/${id}`).set({ name: 'School', plan, createdBy: 'u_owner' });
  for (const [uid, role] of Object.entries(members))
    await t.db.doc(`memberships/${uid}_${id}`).set({ uid, institutionId: id, role });
  for (let i = 0; i < real; i++) await t.db.doc(`questionPapers/${id}-seed${i}`).set({ institutionId: id });
  if (usage) await t.db.doc(`usage/${id}`).set({ schemaVersion: 1, institutionId: id, counters: usage, months: {} });
}
const create = (t, paper, { uid = 'u_alice', institutionId = 'inst1', body, ...extra } = {}) =>
  t.routes.POST(
    req('/api/papers', {
      method: 'POST',
      body: body ?? { institutionId, ...paper },
      cookie: sessionCookieFor(t, uid),
      ...extra,
    }),
  );
const errorOf = async (res) => (await res.json()).error;
const countOf = (t, collection) => t.db.list(collection).length;
const counter = async (t, id = 'inst1') => (await t.db.doc(`usage/${id}`).get()).data()?.counters?.papers;

test('every layout the app offers is accepted on a paid plan and stored field for field, with owner, status, version, totals and timestamps from the server', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t, { plan: 'starter' });
  for (const tpl of BUILTIN_TEMPLATES) {
    const paper = appPaper(tpl.id);
    const res = await create(t, paper);
    assert.equal(res.status, 201, tpl.id);
    const { id } = await res.json();
    const { createdAt, updatedAt, ...stored } = (await t.db.doc(`questionPapers/${id}`).get()).data();
    assert.ok(createdAt && updatedAt);
    assert.deepEqual(stored, {
      institutionId: 'inst1',
      createdBy: 'u_alice',
      title: paper.title,
      status: 'draft',
      version: 1,
      info: paper.info,
      design: paper.design,
      sections: paper.sections,
      totals: { marks: 0, questions: 0 },
    });
  }
  assert.equal(await counter(t), BUILTIN_TEMPLATES.length);
});

test('a request with no design, info or sections gets the app defaults: layout "classic", empty heading, no sections', async () => {
  const t = setup();
  await seedTenant(t);
  const { id } = await (await create(t, { title: 'Quick test' })).json();
  const stored = (await t.db.doc(`questionPapers/${id}`).get()).data();
  assert.deepEqual([stored.design, stored.info, stored.sections], [{ templateId: 'classic' }, {}, []]);
});

test('free plan: the five layouts the app locks behind a paid plan are refused (403, nothing written), the others work', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t, { usage: { members: 1, papers: 0, questions: 0 } });
  const outcome = {};
  for (const tpl of BUILTIN_TEMPLATES) outcome[tpl.id] = (await create(t, appPaper(tpl.id))).status;
  assert.deepEqual(
    outcome,
    Object.fromEntries(BUILTIN_TEMPLATES.map((tpl) => [tpl.id, LOCKED_TODAY.includes(tpl.id) ? 403 : 201])),
  );
  assert.deepEqual(
    FREE_TODAY.sort(),
    Object.keys(outcome)
      .filter((id) => outcome[id] === 201)
      .sort(),
  );
  assert.equal(countOf(t, 'questionPapers'), FREE_TODAY.length, 'only the allowed layouts wrote anything');
  assert.equal(await counter(t), FREE_TODAY.length);
  const refused = await errorOf(await create(t, appPaper('board')));
  assert.deepEqual([refused.code, refused.details], ['template_locked', { templateId: 'board' }]);
});

test('scripted attempt "paid template id": ids sent directly by a modified browser are refused unless the plan allows them', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t);
  await seedTenant(t, { id: 'inst2', members: { u_bob: 'institution_admin' } });
  // someone saved a layout whose id equals a paid layout's id: the id still means the paid layout, so the free plan cannot use it
  await t.db.doc('paperTemplates/board').set({ institutionId: 'inst1', name: 'Sneaky', createdBy: 'u_alice' });
  await t.db.doc('paperTemplates/tplmine').set({ institutionId: 'inst1', name: 'Mine', createdBy: 'u_alice' });
  await t.db.doc('paperTemplates/tplother').set({ institutionId: 'inst2', name: 'Theirs', createdBy: 'u_bob' });
  const attempt = async (templateId) => (await create(t, { title: 'x', design: { templateId } })).status;
  assert.equal(await attempt('board'), 403, 'a locked preset');
  assert.equal(await attempt('omr-mcq'), 403, 'a Starter layout of the new catalog');
  assert.equal(await attempt('bloom-blueprint'), 403, 'a Professional layout of the new catalog');
  assert.equal(await attempt('enterprise-configurable'), 403, 'an Enterprise layout of the new catalog');
  assert.equal(await attempt('does-not-exist'), 422, 'an id nobody defined');
  assert.equal(await attempt('tplother'), 422, "another institution's saved layout");
  assert.equal(await attempt('tplmine'), 201, "the institution's own saved layout");
  assert.equal(countOf(t, 'questionPapers'), 1);
  const unknown = await errorOf(await create(t, { title: 'x', design: { templateId: 'tplother' } }));
  assert.deepEqual(
    [unknown.code, unknown.details.map((d) => [d.path, d.code])],
    ['validation_failed', [['design.templateId', 'unknown_template']]],
  );
});

test('the plan decides which catalog layouts open: Starter opens Starter ones, Professional the next tier, and so on up', async () => {
  const t = setup({ permissive: true });
  const plans = ['free', 'starter', 'professional', 'institution', 'enterprise'];
  const layouts = {
    'omr-mcq': 1,
    'bloom-blueprint': 2,
    'qr-barcode-verified': 3,
    'enterprise-configurable': 4,
    board: 1,
  };
  for (const plan of plans) await seedTenant(t, { id: `inst-${plan}`, plan, members: { u_alice: 'teacher' } });
  for (const [rank, plan] of plans.entries()) {
    for (const [templateId, minRank] of Object.entries(layouts)) {
      const res = await create(t, { title: 'x', design: { templateId } }, { institutionId: `inst-${plan}` });
      assert.equal(res.status, rank >= minRank ? 201 : 403, `${plan} / ${templateId}`);
    }
  }
});

test('roles: those who may write papers can; viewers, print operators, reviewers and exam controllers cannot; strangers see "not found"', async () => {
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
  for (const uid of [...Object.keys(roles), 'u_stranger']) outcome[uid] = (await create(t, appPaper(), { uid })).status;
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
  assert.equal(countOf(t, 'questionPapers'), 4);
  assert.equal(await counter(t), 4);
  const denied = await errorOf(await create(t, appPaper(), { uid: 'u_viewer' }));
  assert.deepEqual([denied.code, denied.details], ['forbidden', { permission: 'papers.create' }]);
});

test('another institution: being a member of one does not give access to another, and nothing is written there', async () => {
  const t = setup();
  await seedTenant(t, { id: 'inst1', members: { u_alice: 'teacher' } });
  await seedTenant(t, {
    id: 'inst2',
    members: { u_bob: 'institution_admin' },
    usage: { members: 1, papers: 2, questions: 0 },
  });
  const res = await create(t, appPaper(), { institutionId: 'inst2' });
  assert.equal(res.status, 404);
  assert.equal(await counter(t, 'inst2'), 2);
  assert.equal(countOf(t, 'questionPapers'), 0);
});

test("the free plan allows 5 papers: the sixth is refused with the tenant's own numbers, and the counter stays 5", async () => {
  const t = setup({ permissive: true });
  await seedTenant(t, { usage: { members: 1, papers: 4, questions: 0 }, real: 4 });
  assert.equal((await create(t, appPaper())).status, 201);
  const refused = await create(t, appPaper());
  assert.equal(refused.status, 403);
  const e = await errorOf(refused);
  assert.deepEqual([e.code, e.details], ['plan_limit_exceeded', { key: 'papers', limit: 5, used: 5, remaining: 0 }]);
  assert.equal(countOf(t, 'questionPapers'), 5);
  assert.equal(await counter(t), 5);
});

test('scripted attempt "past the limit": 12 creations on the free plan, exactly 5 succeed and exactly 5 papers exist', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t);
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await create(t, appPaper('classic', `Paper ${i}`))).status);
  assert.equal(statuses.filter((s) => s === 201).length, 5);
  assert.equal(statuses.filter((s) => s === 403).length, 7);
  assert.equal(countOf(t, 'questionPapers'), 5);
  assert.equal(await counter(t), 5);
});

test('ten requests at once on the free plan: exactly five fit, the counter matches, and the race really happened', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t);
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => create(t, appPaper('classic', `Race ${i}`))));
  assert.equal(results.filter((r) => r.status === 201).length, 5);
  assert.equal(results.filter((r) => r.status === 403).length, 5);
  assert.equal(countOf(t, 'questionPapers'), 5);
  assert.equal(await counter(t), 5);
  assert.ok(t.db.stats.retries > 0);
});

test('a plan with no limit (-1) takes more than the free plan does', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t, { plan: 'enterprise' });
  for (let i = 0; i < 8; i++) assert.equal((await create(t, appPaper('classic', `P${i}`))).status, 201);
  assert.equal(await counter(t), 8);
});

test('an institution made by the old app has no counters yet: the first server write counts what is there and keeps the count', async () => {
  const t = setup();
  await seedTenant(t, { real: 3 });
  assert.equal((await t.db.doc('usage/inst1').get()).exists, false);
  assert.equal((await create(t, appPaper())).status, 201);
  assert.equal(await counter(t), 4);
  assert.equal((await t.db.doc('usage/inst1').get()).data().counters.members, 1);
});

test('an old institution already at the limit: the request is refused, and the first count is still kept', async () => {
  const t = setup();
  await seedTenant(t, { real: 5 });
  const res = await create(t, appPaper());
  assert.equal(res.status, 403);
  assert.equal(countOf(t, 'questionPapers'), 5);
  assert.equal(await counter(t), 5, 'counted once, stored even though the request was refused');
});

test('counters that are too high (papers deleted by the old client) are corrected before anyone is refused', async () => {
  const t = setup();
  await seedTenant(t, { usage: { members: 1, papers: 5, questions: 0 }, real: 2 });
  assert.equal((await create(t, appPaper())).status, 201, 'only two papers exist, so there is room');
  assert.equal(await counter(t), 3);
});

test('malformed papers are refused with 422 and nothing is written: title, sizes, structure, logo, layout id, extra fields', async () => {
  const t = setup({ permissive: true });
  await seedTenant(t, { usage: { members: 1, papers: 1, questions: 0 }, real: 1 });
  const deep = (n) => (n === 0 ? { leaf: 1 } : { child: deep(n - 1) });
  const valid = appPaper();
  const cases = {
    'empty title': { title: '' },
    'blank title': { title: '   ' },
    'title too long': { title: 'x'.repeat(201) },
    'control character in the title': { title: 'a\u0000b' },
    'owner in the body': { createdBy: 'u_evil' },
    'status in the body': { status: 'published' },
    'plan in the body': { plan: 'enterprise' },
    'a name Firestore reserves, in info': { info: { __name__: 'x' } },
    'a name Firestore reserves, deep in design': { design: { header: { __x__: 1 } } },
    'info too large': { info: { note: 'x'.repeat(20_001) } },
    'design too large': { design: { templateId: 'classic', note: 'x'.repeat(30_001) } },
    'nesting too deep': { design: deep(12) },
    'too many sections': { sections: Array.from({ length: 41 }, () => ({})) },
    'a section that is not an object': { sections: ['x'] },
    'logo is a script': { info: { logoUrl: 'javascript:alert(1)' } },
    'logo is a data URL': { info: { logoUrl: 'data:image/png;base64,AAAA' } },
    'layout id with a path': { design: { templateId: '../board' } },
    'layout id is a number': { design: { templateId: 5 } },
    'layout id too long': { design: { templateId: 'a'.repeat(65) } },
    'info is a list': { info: [] },
    'empty institution id': { institutionId: '' },
    'institution id with a slash': { institutionId: 'inst1/x' },
  };
  for (const [name, patch] of Object.entries(cases)) {
    const res = await create(t, null, { body: { institutionId: 'inst1', ...valid, ...patch } });
    assert.equal(res.status, 422, name);
    assert.equal((await errorOf(res)).code, 'validation_failed', name);
  }
  const noInstitution = await create(t, null, { body: { title: 'x' } });
  assert.equal(noInstitution.status, 422);
  assert.equal(countOf(t, 'questionPapers'), 1, 'only the seeded paper exists');
  assert.equal(await counter(t), 1);
});

test('a body over 128 KB is refused (413) before it is parsed; no cookie is 401; a foreign page is 403', async () => {
  const t = setup();
  await seedTenant(t);
  const huge = await create(t, null, { body: { institutionId: 'inst1', title: 'x', padding: 'x'.repeat(200_000) } });
  assert.equal(huge.status, 413);
  const anonymous = await t.routes.POST(
    req('/api/papers', { method: 'POST', body: { institutionId: 'inst1', ...appPaper() } }),
  );
  assert.equal(anonymous.status, 401);
  const foreign = await create(t, appPaper(), { headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(countOf(t, 'questionPapers'), 0);
});

test('all or nothing: if the audit entry cannot be written, no paper and no counter change is stored', async () => {
  const t = setup();
  await seedTenant(t, { usage: { members: 1, papers: 2, questions: 0 }, real: 2 });
  t.db.failWrites = /^auditLogs\//;
  const res = await create(t, appPaper());
  assert.equal(res.status, 500);
  assert.equal(countOf(t, 'questionPapers'), 2);
  assert.equal(await counter(t), 2);
});

test('one audit entry per request, naming the action, the paper, the institution and the layout, never the title or the content', async () => {
  const t = setup();
  await seedTenant(t);
  const { id } = await (await create(t, appPaper('modern', 'গোপন শিরোনাম'))).json();
  const entries = t.db.list('auditLogs');
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.deepEqual(
    [entry.action, entry.actor.uid, entry.target, entry.meta],
    ['paper.create', 'u_alice', { type: 'paper', id, institutionId: 'inst1' }, { templateId: 'modern' }],
  );
  assert.ok(!JSON.stringify(entry).includes('গোপন'));
});

test('the Next route file exposes POST only, on the Node runtime, never cached', async () => {
  const mod = await import('../../src/app/api/papers/route.js');
  assert.equal(typeof mod.POST, 'function');
  assert.deepEqual([mod.runtime, mod.dynamic], ['nodejs', 'force-dynamic']);
  for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal(mod[m], undefined, m);
});

test('defence in depth: even if a body with server-owned fields reached the handler, owner, status, version, totals and layout rules hold', async () => {
  const t = setup();
  await seedTenant(t);
  const ctx = {
    body: {
      institutionId: 'inst1',
      ...appPaper('classic'),
      createdBy: 'u_evil',
      status: 'published',
      version: 9,
      totals: { marks: 999, questions: 99 },
      plan: 'enterprise',
      createdAt: 0,
    },
    user: { uid: 'u_alice', email: 'alice@example.test', name: 'Alice', picture: null },
    runtime: t.runtime,
    env: t.env,
    requestId: 'request-0001',
    ip: '203.0.113.9',
    request: new Request('https://exam.test/api/papers', { method: 'POST' }),
    now: () => T0,
  };
  const { id } = await (await createPaper(ctx)).json();
  const stored = (await t.db.doc(`questionPapers/${id}`).get()).data();
  assert.deepEqual(Object.keys(stored).sort(), [
    'createdAt',
    'createdBy',
    'design',
    'info',
    'institutionId',
    'sections',
    'status',
    'title',
    'totals',
    'updatedAt',
    'version',
  ]);
  assert.deepEqual(
    [stored.createdBy, stored.status, stored.version, stored.totals],
    ['u_alice', 'draft', 1, { marks: 0, questions: 0 }],
  );
  assert.notEqual(stored.createdAt, 0);
  // the layout rule is in the handler, not only in the schema: a locked id handed straight to it is still refused
  const locked = await createPaper({ ...ctx, body: { institutionId: 'inst1', ...appPaper('board') } }).catch((e) => e);
  assert.equal(locked.status, 403);
  assert.equal(countOf(t, 'questionPapers'), 1);
});
