// The browser's side of the server writes: src/legacy/services/serverApi.js and the three create functions of the app (institution,
// question, paper), run against the REAL server routes in the same process (fake Firestore and Admin SDK, real everything else).
// A small browser stand-in keeps the session cookie between calls, like a real browser does.
//
// This proves the two sides agree on request shapes, messages and the cookie dance. It does not prove anything about real Firebase:
// that part needs the staging project (docs/phase-2/03-SERVER-FOUNDATION.md, "What is not verified").
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { env } from '../src/legacy/env.js';
import bn from '../src/legacy/i18n/bn.js';
import { INSTITUTION_TYPES } from '../src/legacy/constants/options.js';
import { buildSamplePaper } from '../src/legacy/constants/samplePaper.js';
import { BUILTIN_TEMPLATES, resolveDesign } from '../src/legacy/constants/templates.js';
import { infoFromInstitution, newSection } from '../src/legacy/utils/paper.js';
import { newId } from '../src/legacy/utils/id.js';
import {
  ServerApiError,
  configureServerApi,
  endServerSession,
  serverWritesOn,
  startServerSession,
} from '../src/legacy/services/serverApi.js';
import { acceptInvitation, createInstitution } from '../src/legacy/services/institutionService.js';
import { createQuestion, createQuestionsBulk } from '../src/legacy/services/questionService.js';
import { createPaper } from '../src/legacy/services/paperService.js';
import { logout } from '../src/legacy/services/authService.js';
import { INSTITUTION_TYPE_IDS, QUESTIONS_PER_REQUEST } from '../src/shared/schemas/server.js';
import { institutionRoutes } from '../src/server/api/institutions.js';
import { invitationRoutes } from '../src/server/api/invitations.js';
import { paperRoutes } from '../src/server/api/papers.js';
import { questionRoutes } from '../src/server/api/questions.js';
import { sessionRoutes } from '../src/server/api/session.js';
import { ORIGIN, idToken, makeRuntime } from './server/helpers/runtime.mjs';

const open = { check: () => ({ allowed: true }) };
const SESSION_ENDED = 'Your secure session has ended. Sign out and sign in again to continue.';

// ---- a browser in a box: same-origin fetch that talks to the real route handlers and keeps cookies
function browser() {
  const t = makeRuntime({ limiter: () => open });
  const routes = {
    '/session': sessionRoutes(t.runtime),
    '/institutions': institutionRoutes(t.runtime),
    '/invitations/accept': invitationRoutes(t.runtime),
    '/questions': questionRoutes(t.runtime),
    '/papers': paperRoutes(t.runtime),
  };
  const jar = new Map();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const prefix = `${env.BASE_PATH}/api`; // the site may live under a base path (GitHub Pages style)
    if (!String(url).startsWith(`${prefix}/`)) return new Response('Not Found', { status: 404 });
    const route = String(url).slice(prefix.length);
    calls.push({
      url: String(url),
      method,
      path: route,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      credentials: init.credentials,
      headers: { ...init.headers },
    });
    const handler = routes[route]?.[method];
    if (!handler) return new Response('Not Found', { status: 404 });
    const headers = new Headers({ ...init.headers, origin: ORIGIN, 'x-forwarded-for': '203.0.113.9' });
    if (jar.size) headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
    const res = await handler(new Request(`${ORIGIN}${url}`, { method, headers, body: init.body }));
    for (const raw of res.headers.getSetCookie()) {
      const [pair, ...attributes] = raw.split(';');
      const at = pair.indexOf('=');
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || attributes.some((a) => /^\s*max-age=0\s*$/i.test(a))) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  return { t, fetchImpl, jar, calls };
}

// Runs fn with the app's switch set and fetch replaced, then puts both back. With the switch on it first forgets any session state
// the previous test left in the module (signing out is the public way to do that).
async function run(b, fn, { flag = 'true' } = {}) {
  const saved = [env.USE_SERVER_WRITES, globalThis.fetch];
  env.USE_SERVER_WRITES = flag;
  globalThis.fetch = b.fetchImpl;
  try {
    if (flag === 'true') {
      await endServerSession();
      b.calls.length = 0;
    }
    return await fn();
  } finally {
    [env.USE_SERVER_WRITES, globalThis.fetch] = saved;
    configureServerApi({ currentUser: () => null });
  }
}

const firebaseUser = (t, claims = {}, uid = 'u_alice') => ({
  uid,
  email: 'Alice@Example.test',
  displayName: 'Alice',
  photoURL: 'https://example.test/alice.png',
  getIdToken: async () => idToken(t.clock, claims),
});

async function seedTenant(t, { id = 'inst1', plan = 'free', members = { u_alice: 'teacher' }, papers = 0 } = {}) {
  await t.db.doc(`institutions/${id}`).set({ name: 'School', plan, createdBy: 'u_owner' });
  for (const [uid, role] of Object.entries(members))
    await t.db.doc(`memberships/${uid}_${id}`).set({ uid, institutionId: id, role });
  for (let i = 0; i < papers; i++) await t.db.doc(`questionPapers/${id}-seed${i}`).set({ institutionId: id });
}

// What the Onboarding page holds for an invitation: the stored document plus its id (institutionService.listMyInvitations).
const storedInvitation = (over = {}) => ({
  institutionId: 'inst1',
  institutionName: 'School',
  email: 'u_bob@example.test',
  role: 'teacher',
  status: 'pending',
  invitedBy: 'u_owner',
  createdAt: 0,
  ...over,
});
async function seedInvitation(t, id = 'inv1', over = {}) {
  await t.db.doc(`invitations/${id}`).set(storedInvitation(over));
  return { id, ...storedInvitation(over) };
}
const bob = (t) => ({
  ...firebaseUser(t, { sub: 'u_bob', email: 'u_bob@example.test', name: 'Bob' }, 'u_bob'),
  email: 'U_Bob@Example.test',
  displayName: 'Bob',
});

// what PaperLibrary.create() hands to createPaper()
const paperArgs = (institutionId, templateId = 'classic', title = 'Half yearly') => {
  const tpl = BUILTIN_TEMPLATES.find((x) => x.id === templateId);
  return {
    institutionId,
    uid: 'u_alice',
    title,
    info: { ...infoFromInstitution({ name: 'School', address: 'Dhaka', logoUrl: '' }), examName: title },
    design: { ...resolveDesign(tpl ? tpl.design : {}), templateId: tpl ? tpl.id : 'custom' },
    sections: [newSection({ title: '' })],
  };
};
// real questions of the app (the demo paper the Design Studio shows)
const sampleItems = () => Object.values(buildSamplePaper().items);
const refusal = async (promise) =>
  promise.then(
    () => assert.fail('expected a refusal'),
    (error) => error,
  );

// ---------------------------------------------------------------------------------------------------------------------------------
test('the switch is strict and off by default: only the exact text "true" turns server writes on', () => {
  const saved = env.USE_SERVER_WRITES;
  try {
    for (const [value, expected] of [
      ['true', true],
      ['', false],
      ['false', false],
      ['TRUE', false],
      ['1', false],
      ['yes', false],
      [undefined, false],
    ]) {
      env.USE_SERVER_WRITES = value;
      assert.equal(serverWritesOn(), expected, String(value));
    }
  } finally {
    env.USE_SERVER_WRITES = saved;
  }
  assert.equal(saved, '', 'nothing in the test environment turns it on');
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(example, /^NEXT_PUBLIC_USE_SERVER_WRITES=false$/m, 'the documented default is off');
});

test('switch off: the creates never call the server (they take the old Firestore path), and sign-in/out helpers do nothing', async () => {
  const b = browser();
  await run(
    b,
    async () => {
      const [q] = sampleItems();
      await refusal(createPaper(paperArgs('inst1')));
      await refusal(createQuestion('inst1', 'u_alice', q, null));
      await refusal(createQuestionsBulk('inst1', 'u_alice', [{ question: q, key: null }]));
      await refusal(createInstitution(firebaseUser(b.t), { name: 'School', type: 'school' }));
      await refusal(acceptInvitation({ id: 'inv1', ...storedInvitation() }, bob(b.t)));
      assert.equal(await startServerSession(firebaseUser(b.t)), false);
      await endServerSession();
      await refusal(logout()); // signs out of Firebase (not configured here, so it fails) after doing nothing on the server
      assert.deepEqual(b.calls, []);
    },
    { flag: '' },
  );
});

test('sign-in: the session is created from the Firebase user, reused while valid, and a failure never throws', async () => {
  const b = browser();
  await run(b, async () => {
    const alice = firebaseUser(b.t);
    assert.equal(await startServerSession(alice), true);
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['GET /session', 'POST /session'],
    );
    assert.deepEqual(Object.keys(b.calls[1].body), ['idToken'], 'only the token is sent');
    for (const call of b.calls) {
      assert.equal(call.credentials, 'same-origin', 'the cookie must travel with the request');
      assert.equal(call.headers['x-em-csrf'], '1', 'the marker the server demands on state changes');
      assert.equal(call.headers['content-type'], 'application/json');
    }
    assert.equal(b.jar.size, 1, 'the server set its session cookie');

    b.calls.length = 0;
    assert.equal(await startServerSession(alice), true);
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['GET /session'],
      'a valid session is reused',
    );

    b.calls.length = 0;
    await startServerSession(firebaseUser(b.t, {}, 'u_someone_else'));
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['GET /session', 'POST /session'],
      'a session for another account is replaced',
    );

    b.t.auth.outage = true;
    b.jar.clear();
    assert.equal(await startServerSession(alice), false, 'the server cannot reach Firebase: reported, not thrown');
  });
});

test('end to end: the same create calls the app makes today work through the server, and store what the old code stored', async () => {
  const b = browser();
  await run(b, async () => {
    const alice = firebaseUser(b.t);
    await startServerSession(alice);

    // institution: same fields as the old batch (institutionService.createInstitution) wrote
    const form = {
      name: 'Dhaka Model School',
      type: 'school',
      address: 'Dhaka',
      phone: '01700000000',
      email: 'info@dms.example',
      website: 'https://dms.example',
      info: 'Since 1990',
      logoUrl: '',
    };
    const institutionId = await createInstitution(alice, form);
    assert.equal(typeof institutionId, 'string');
    const institution = (await b.t.db.doc(`institutions/${institutionId}`).get()).data();
    assert.deepEqual(Object.keys(institution).sort(), [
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
    assert.deepEqual(
      [institution.createdBy, institution.plan, institution.aiUsed, institution.name],
      ['u_alice', 'free', 0, 'Dhaka Model School'],
    );
    for (const field of ['name', 'type', 'address', 'phone', 'email', 'website', 'info', 'logoUrl'])
      assert.equal(institution[field], form[field], `institution.${field} must arrive unchanged`);
    const membership = (await b.t.db.doc(`memberships/u_alice_${institutionId}`).get()).data();
    assert.deepEqual(Object.keys(membership).sort(), [
      'createdAt',
      'displayName',
      'email',
      'institutionId',
      'photoURL',
      'role',
      'uid',
    ]);
    assert.deepEqual([membership.role, membership.email], ['institution_admin', 'alice@example.test']);

    // paper
    const sent = paperArgs(institutionId, 'modern', 'Model test');
    const paperId = await createPaper(sent);
    const paper = (await b.t.db.doc(`questionPapers/${paperId}`).get()).data();
    assert.deepEqual(
      [paper.info, paper.design, paper.sections],
      [sent.info, sent.design, sent.sections],
      'heading, layout and sections arrive unchanged',
    );
    assert.deepEqual(
      [paper.title, paper.createdBy, paper.status, paper.design.templateId],
      ['Model test', 'u_alice', 'draft', 'modern'],
    );

    // one question with its answer key, then several
    const [first, ...others] = sampleItems();
    const key = { correct: ['b'], explanation: { type: 'doc', content: [] } };
    const questionId = await createQuestion(institutionId, 'u_alice', first, key);
    assert.equal(typeof questionId, 'string', 'one id, as the old function returned');
    const stored = (await b.t.db.doc(`questionBank/${questionId}`).get()).data();
    assert.deepEqual(
      [stored.type, stored.data, stored.createdBy, stored.status],
      [first.type, JSON.stringify(first.body), 'u_alice', 'active'],
    );
    assert.equal((await b.t.db.doc(`answerKeys/b_${questionId}`).get()).data().data, JSON.stringify(key));
    const ids = await createQuestionsBulk(
      institutionId,
      'u_alice',
      others.map((question) => ({ question, key: null })),
    );
    assert.equal(ids.length, others.length);
    assert.equal(new Set(ids).size, others.length);
    assert.equal(b.t.db.list('questionBank').length, 1 + others.length);
  });
});

test('a long import is sent in order in requests of at most the server limit, and every question arrives', async () => {
  const b = browser();
  await run(b, async () => {
    const alice = firebaseUser(b.t);
    await seedTenant(b.t, { plan: 'enterprise' });
    await startServerSession(alice);
    b.calls.length = 0;
    const items = sampleItems();
    const list = Array.from({ length: 120 }, (_, i) => ({
      question: { ...items[i % items.length], id: newId(10) },
      key: i % 7 === 0 ? { correct: ['a'] } : null,
    }));
    const ids = await createQuestionsBulk('inst1', 'u_alice', list);
    assert.deepEqual(
      b.calls.map((c) => c.body.questions.length),
      [QUESTIONS_PER_REQUEST, QUESTIONS_PER_REQUEST, 120 - 2 * QUESTIONS_PER_REQUEST],
    );
    assert.equal(ids.length, 120);
    assert.equal(new Set(ids).size, 120);
    assert.equal(b.t.db.list('questionBank').length, 120);
    assert.equal(b.t.db.list('answerKeys').length, list.filter((x) => x.key).length);
    assert.equal((await b.t.db.doc('usage/inst1').get()).data().counters.questions, 120);
  });
});

test("the server's refusals reach the app as ServerApiError in the server's own words, and the static ones have a Bengali text", async () => {
  const b = browser();
  await run(b, async () => {
    const alice = firebaseUser(b.t);
    await seedTenant(b.t, { papers: 5, members: { u_alice: 'teacher', u_view: 'viewer' } });
    await startServerSession(alice);
    configureServerApi({ currentUser: () => alice }); // a repair is possible here, so only the rule "401 only" keeps it from happening

    b.calls.length = 0;
    const full = await refusal(createPaper(paperArgs('inst1')));
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['POST /papers'],
      'a refusal is final: no session repair, no second try',
    );
    assert.ok(full instanceof ServerApiError);
    assert.deepEqual(
      [full.status, full.code, full.message],
      [403, 'plan_limit_exceeded', 'Your plan allows 5 papers. Upgrade the plan to continue.'],
    );
    assert.deepEqual(full.details, { key: 'papers', limit: 5, used: 5, remaining: 0 });

    await b.t.db.doc('questionPapers/inst1-seed0').delete();
    const locked = await refusal(createPaper(paperArgs('inst1', 'board')));
    assert.deepEqual(
      [locked.status, locked.code, locked.message],
      [403, 'template_locked', 'This template needs a paid plan.'],
    );
    assert.ok(bn[locked.message], 'translated: the old client used this same text');

    const unknown = await refusal(createPaper({ ...paperArgs('inst1'), design: { templateId: 'nobody-made-this' } }));
    assert.deepEqual(
      [unknown.status, unknown.code, unknown.message],
      [422, 'validation_failed', 'Some fields are not valid: design.'],
    );

    const stranger = await refusal(createPaper(paperArgs('inst-not-mine')));
    assert.deepEqual(
      [stranger.status, stranger.code, stranger.message],
      [404, 'institution_not_found', 'Institution not found.'],
    );
    assert.ok(bn[stranger.message]);
  });
});

test('a role without the permission is refused by the server, whatever the app showed', async () => {
  const b = browser();
  await run(b, async () => {
    await seedTenant(b.t, { members: { u_view: 'viewer' } });
    const viewer = firebaseUser(b.t, { sub: 'u_view' }, 'u_view');
    await startServerSession(viewer);
    const denied = await refusal(createPaper(paperArgs('inst1')));
    assert.deepEqual(
      [denied.status, denied.code, denied.message],
      [403, 'forbidden', 'Your role does not allow this.'],
    );
    assert.ok(bn[denied.message]);
    const deniedQuestion = await refusal(createQuestion('inst1', 'u_view', sampleItems()[0], null));
    assert.equal(deniedQuestion.code, 'forbidden');
    assert.equal(b.t.db.list('questionPapers').length + b.t.db.list('questionBank').length, 0);
  });
});

test('accepting an invitation: the app names only the invitation; the server creates the membership and marks the invitation accepted', async () => {
  const b = browser();
  await run(b, async () => {
    await seedTenant(b.t, { members: { u_owner: 'institution_admin' } });
    const invitation = await seedInvitation(b.t);
    const me = bob(b.t);
    await startServerSession(me);
    b.calls.length = 0;
    const result = await acceptInvitation(invitation, me);
    assert.equal(result, undefined, 'the old function returned nothing');
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['POST /invitations/accept'],
    );
    assert.deepEqual(
      b.calls[0].body,
      { invitationId: 'inv1' },
      'no institution, role, address or user is sent: the server reads those from the invitation and the session',
    );
    const { createdAt, ...member } = (await b.t.db.doc('memberships/u_bob_inst1').get()).data();
    assert.ok(createdAt);
    assert.deepEqual(member, {
      uid: 'u_bob',
      institutionId: 'inst1',
      role: 'teacher',
      invitationId: 'inv1',
      displayName: 'Bob',
      email: 'u_bob@example.test',
      photoURL: '',
    });
    const stored = (await b.t.db.doc('invitations/inv1').get()).data();
    assert.deepEqual([stored.status, stored.acceptedBy], ['accepted', 'u_bob']);
    assert.equal((await b.t.db.doc('usage/inst1').get()).data().counters.members, 2);
  });
});

test("an invitation the server refuses reaches the app in the server's own words, and each of those words has a Bengali text", async () => {
  const b = browser();
  await run(b, async () => {
    await seedTenant(b.t, { members: { u_owner: 'institution_admin', u_a: 'teacher', u_b: 'teacher' } }); // free plan: full at three
    const invitation = await seedInvitation(b.t);
    const me = bob(b.t);
    await startServerSession(me);
    configureServerApi({ currentUser: () => me });
    b.calls.length = 0;

    const full = await refusal(acceptInvitation(invitation, me));
    assert.ok(full instanceof ServerApiError);
    assert.deepEqual(
      [full.status, full.code, full.message],
      [
        403,
        'plan_limit_exceeded',
        'This institution cannot add another member on its current plan. Ask an institution admin.',
      ],
    );
    assert.equal(full.details, undefined, "an outsider is not shown the institution's numbers");
    assert.deepEqual(
      b.calls.map((c) => c.path),
      ['/invitations/accept'],
      'a refusal is final: no session repair, no second try',
    );
    assert.equal((await b.t.db.doc('memberships/u_bob_inst1').get()).exists, false);

    const missing = await refusal(acceptInvitation({ ...invitation, id: 'nobody' }, me));
    assert.deepEqual(
      [missing.status, missing.code, missing.message],
      [404, 'invitation_not_found', 'This invitation was not found.'],
    );

    await b.t.db.doc('invitations/inv1').set(storedInvitation({ status: 'declined' }));
    const answered = await refusal(acceptInvitation(invitation, me));
    assert.deepEqual(
      [answered.status, answered.code, answered.message],
      [409, 'invitation_not_pending', 'This invitation has already been answered.'],
    );

    await b.t.db.doc('invitations/inv1').set(storedInvitation({ role: 'owner' }));
    const invalid = await refusal(acceptInvitation(invitation, me));
    assert.deepEqual([invalid.status, invalid.code], [409, 'invitation_invalid']);

    await b.t.db.doc('invitations/inv1').set(storedInvitation());
    await b.t.db.doc('memberships/u_bob_inst1').set({ uid: 'u_bob', institutionId: 'inst1', role: 'viewer' });
    const already = await refusal(acceptInvitation(invitation, me));
    assert.deepEqual(
      [already.status, already.code, already.message],
      [409, 'already_member', 'You are already a member of this institution.'],
    );

    // every text the endpoint can show a person is one the app can translate; the list is checked against the endpoint's source
    const source = readFileSync(new URL('../src/server/api/invitations.js', import.meta.url), 'utf8');
    for (const message of [
      full.message,
      missing.message,
      answered.message,
      invalid.message,
      already.message,
      'Verify your email address before accepting an invitation.',
    ]) {
      assert.ok(bn[message], `no Bengali text for: ${message}`);
      assert.ok(source.includes(message), `the endpoint no longer says: ${message}`);
    }
  });
});

test('the per-account institution cap comes back as a clear refusal', async () => {
  const b = browser();
  await run(b, async () => {
    const alice = firebaseUser(b.t);
    await startServerSession(alice);
    for (let i = 0; i < 3; i++) await createInstitution(alice, { name: `School ${i}`, type: 'school' });
    const fourth = await refusal(createInstitution(alice, { name: 'School 4', type: 'school' }));
    assert.deepEqual([fourth.status, fourth.code], [403, 'institution_limit_reached']);
    assert.match(fourth.message, /3 institutions/);
    assert.equal(b.t.db.list('institutions').length, 3);
  });
});

test('a missing session is repaired once and the write repeats; a stale sign-in ends with a clear message and no retry loop', async () => {
  const b = browser();
  await run(b, async () => {
    await seedTenant(b.t);
    const fresh = firebaseUser(b.t);
    configureServerApi({ currentUser: () => fresh });
    const id = await createPaper(paperArgs('inst1')); // no startServerSession(): the cookie does not exist yet
    assert.equal(typeof id, 'string');
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['POST /papers', 'POST /session', 'POST /papers'],
    );
  });
  await run(b, async () => {
    b.jar.clear();
    const nowSec = Math.floor(b.t.clock.now() / 1000);
    const stale = firebaseUser(b.t, { auth_time: nowSec - 3600 }); // signed in an hour ago: the server will not mint a session from that
    configureServerApi({ currentUser: () => stale });
    const error = await refusal(createPaper(paperArgs('inst1')));
    assert.deepEqual([error.status, error.message], [401, SESSION_ENDED]);
    assert.ok(bn[SESSION_ENDED]);
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['POST /papers', 'POST /session'],
      'one repair attempt, no second write',
    );
  });
  await run(b, async () => {
    b.jar.clear();
    configureServerApi({ currentUser: () => null });
    const error = await refusal(createPaper(paperArgs('inst1')));
    assert.deepEqual([error.status, error.message], [401, SESSION_ENDED]);
    assert.deepEqual(
      b.calls.map((c) => c.path),
      ['/papers'],
    );
  });
});

test('problems on the way are reported in words the app already knows', async () => {
  const b = browser();
  // each call gets a FRESH response (a body can be read only once), whatever the app asks for first
  const asked = (make) => run({ ...b, fetchImpl: async () => make() }, () => refusal(createPaper(paperArgs('inst1'))));
  const failing = (message) => () => Promise.reject(new TypeError(message));

  const offline = await asked(failing('fetch failed'));
  assert.deepEqual(
    [offline.status, offline.code, offline.message],
    [0, 'network', 'Network error. Check your connection.'],
  );
  assert.ok(bn[offline.message]);

  const proxyPage = await asked(() => new Response('<html>Bad gateway</html>', { status: 502 }));
  assert.deepEqual([proxyPage.status, proxyPage.message], [502, 'Something went wrong. Try again.']);
  assert.ok(bn[proxyPage.message]);

  const throttled = await asked(() =>
    Response.json({ error: { code: 'rate_limited', message: 'Slow down.' } }, { status: 429 }),
  );
  assert.equal(throttled.message, 'Too many requests. Try again in a moment.');
  assert.ok(bn[throttled.message]);

  const busy = await asked(() =>
    Response.json(
      { error: { code: 'busy', message: 'Too many changes at once. Try again in a moment.' } },
      { status: 503 },
    ),
  );
  assert.deepEqual([busy.code, busy.message], ['busy', 'Too many changes at once. Try again in a moment.']);
  assert.ok(bn[busy.message]);

  const details = [
    { path: 'title', message: 'x' },
    { path: 'info.logoUrl', message: 'y' },
    { path: 'info.note', message: 'z' },
  ];
  const invalid = await asked(() =>
    Response.json({ error: { code: 'validation_failed', message: 'Invalid.', details } }, { status: 422 }),
  );
  assert.equal(invalid.message, 'Some fields are not valid: title, info.', 'each field once');

  const emptyError = await asked(() => Response.json({}, { status: 500 }));
  assert.equal(emptyError.message, 'Something went wrong. Try again.');

  const unauthorised = await asked(() =>
    Response.json({ error: { code: 'unauthenticated', message: 'Sign in.' } }, { status: 401 }),
  );
  assert.equal(unauthorised.message, SESSION_ENDED, 'a 401 is always the session message, not the raw server text');
});

test('sign-out removes the server session, and still succeeds when the server cannot be reached', async () => {
  const b = browser();
  await run(b, async () => {
    const alice = firebaseUser(b.t);
    await startServerSession(alice);
    assert.equal(b.jar.size, 1);
    b.calls.length = 0;
    await endServerSession();
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['DELETE /session'],
    );
    assert.equal(b.jar.size, 0, 'the cookie is gone');
    const after = await (await b.fetchImpl('/api/session', { method: 'GET' })).json();
    assert.equal(after.authenticated, false);

    globalThis.fetch = async () => {
      throw new TypeError('offline');
    };
    await endServerSession(); // must not throw
  });
});

test('logout() ends the server session first, and the app starts one at sign-in (wiring only a browser can exercise)', async () => {
  const b = browser();
  await run(b, async () => {
    await startServerSession(firebaseUser(b.t));
    b.calls.length = 0;
    await refusal(logout()); // Firebase is not configured here, so signing out of Firebase fails AFTER the server session is gone
    assert.deepEqual(
      b.calls.map((c) => `${c.method} ${c.path}`),
      ['DELETE /session'],
    );
    assert.equal(b.jar.size, 0);
  });
  const store = readFileSync(new URL('../src/legacy/store/authStore.js', import.meta.url), 'utf8');
  assert.match(store, /import \{ startServerSession \} from '..\/services\/serverApi.js';/);
  assert.match(
    store,
    /onAuthStateChanged\([\s\S]*?startServerSession\(user\);[\s\S]*?hydrate\(user\)/,
    'called when a user signs in, before hydrating',
  );
});

test('under a base path the requests go to <base>/api/..., never to the bare /api', async () => {
  const b = browser();
  const saved = env.BASE_PATH;
  env.BASE_PATH = '/exam-master';
  try {
    await run(b, async () => {
      assert.equal(await startServerSession(firebaseUser(b.t)), true);
      assert.deepEqual(
        b.calls.map((c) => c.url),
        ['/exam-master/api/session', '/exam-master/api/session'],
      );
    });
  } finally {
    env.BASE_PATH = saved;
  }
  const b2 = browser();
  await run(b2, async () => {
    await startServerSession(firebaseUser(b2.t));
    assert.ok(
      b2.calls.every((c) => c.url.startsWith('/api/session')),
      'without a base path: /api/...',
    );
  });
});

test('the app and the server agree on the shared lists: institution types and the question batch size', async () => {
  for (const [value] of INSTITUTION_TYPES)
    assert.ok(INSTITUTION_TYPE_IDS.includes(value), `type "${value}" of the sign-up form is unknown to the server`);
  assert.equal(QUESTIONS_PER_REQUEST, 50, 'SERVER_BATCH in questionService.js must match');
  const source = readFileSync(new URL('../src/legacy/services/questionService.js', import.meta.url), 'utf8');
  assert.match(source, /const SERVER_BATCH = 50;/);
});
