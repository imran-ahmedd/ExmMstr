// POST /api/questions: adds questions (and their answer keys) to an institution's bank. One request is one transaction: either every
// question of it is stored and counted, or none is. Used for a single new question and for imports (the client sends batches of up to 50).
//
// What decides, in this order: the session (who), the membership and its role (may they), the plan limit on `questions` (is there room),
// the schema (is each question well-formed, sizes bounded). The owner, status, version, ids and timestamps are set here and cannot be
// sent. The documents are the ones the old client wrote (questionService.createQuestion / createQuestionsBulk), field for field.
import { questionsCreateInput } from '../../shared/schemas/server.js';
import { auditWho } from '../audit/context.js';
import { assertServerEnv } from '../env.js';
import { defineRoute } from '../http/route.js';
import { json } from '../http/respond.js';
import { loadAccess } from '../data/tenant.js';
import { runTransaction } from '../data/transaction.js';
import { checkAndCount, limitError, stageUsage } from '../data/usage.js';

const PER_USER = { limit: 60, windowMs: 60_000 };
const MAX_BODY = 512 * 1024;

export async function createQuestions(ctx) {
  const { body, user, runtime, env, requestId } = ctx;
  assertServerEnv(env);
  const db = runtime.db();
  const nowMs = ctx.now();
  const { institutionId, questions } = body;
  const withKeys = questions.some((q) => q.key !== undefined);

  const outcome = await runTransaction(db, async (tx) => {
    // reads: who is this, what does the plan allow, how much is used
    const access = await loadAccess(tx, db, {
      uid: user.uid,
      institutionId,
      permission: ['questions.create', ...(withKeys ? ['answerKeys.edit'] : [])],
      now: nowMs,
    });
    const { loaded, verdict } = await checkAndCount(tx, db, {
      institutionId,
      entitlements: access.entitlements,
      key: 'questions',
      delta: questions.length,
      now: nowMs,
    });
    const stage = (changes) =>
      stageUsage(tx, loaded, institutionId, changes, { now: nowMs, serverTimestamp: runtime.serverTimestamp });
    if (!verdict.ok) {
      if (loaded.dirty) stage([]); // keep the recounted numbers even though this request is refused
      return { refused: limitError(verdict) };
    }

    // writes
    const at = runtime.serverTimestamp();
    const ids = [];
    for (const q of questions) {
      const ref = db.collection('questionBank').doc();
      ids.push(ref.id);
      tx.create(ref, {
        institutionId,
        type: q.type,
        marks: q.marks,
        difficulty: q.difficulty,
        tags: q.tags,
        searchText: q.searchText,
        fingerprint: q.fingerprint,
        data: q.data,
        className: q.className,
        group: q.group,
        department: q.department,
        subject: q.subject,
        chapter: q.chapter,
        topic: q.topic,
        createdBy: user.uid,
        status: 'active',
        favoritedBy: [],
        version: 1,
        createdAt: at,
        updatedAt: at,
      });
      if (q.key !== undefined)
        tx.create(db.collection('answerKeys').doc(`b_${ref.id}`), {
          institutionId,
          scope: 'bank',
          paperId: null,
          questionId: ref.id,
          data: JSON.stringify(q.key),
          createdBy: user.uid,
          updatedAt: at,
        });
    }
    stage([{ key: 'questions', delta: questions.length }]);
    const audit = runtime.audit.prepare({
      actor: { type: 'user', uid: user.uid },
      action: 'question.create',
      target: { type: 'institution', id: institutionId, institutionId },
      meta: { count: questions.length, withKeys },
      ...auditWho(ctx),
    });
    tx.create(audit.ref, audit.data);
    return { ids };
  });

  if (outcome.refused) throw outcome.refused;
  return json({ ok: true, ids: outcome.ids }, { status: 201, requestId });
}

export const questionRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'question.create',
      auth: 'required',
      userLimit: PER_USER,
      body: questionsCreateInput,
      maxBodyBytes: MAX_BODY,
      handler: createQuestions,
    },
    runtime,
  ),
});
