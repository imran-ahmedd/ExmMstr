// POST /api/papers: creates the paper document (the "shell": title, heading, layout, sections; no questions yet). It replaces the old
// client's createPaper(), which is also what duplicating a paper and saving a question set start with. The questions of a paper are
// separate documents and keep being saved by the editor as today; only the paper itself counts against the plan's `papers` limit.
//
// What decides, in this order: the session (who), the membership and its role (papers.create), the layout (a preset this plan may use,
// or one of THIS institution's own saved layouts), the plan limit on `papers`, the schema. The owner, status, version, totals, ids and
// timestamps are set here and cannot be sent. One transaction stores the paper, the counter and the audit entry, or nothing.
//
// The layout rule keeps today's behaviour (decision D4 is still open): the five presets the app locks behind a paid plan are refused on
// the free plan, and a modified browser cannot get them by sending their id.
import { paperCreateInput } from '../../shared/schemas/server.js';
import { canUseTemplateToday, isKnownTemplateId } from '../../shared/templates/catalog.js';
import { auditWho } from '../audit/context.js';
import { assertServerEnv } from '../env.js';
import { httpError } from '../http/errors.js';
import { defineRoute } from '../http/route.js';
import { json } from '../http/respond.js';
import { loadAccess } from '../data/tenant.js';
import { runTransaction } from '../data/transaction.js';
import { checkAndCount, limitError, stageUsage } from '../data/usage.js';

const PER_USER = { limit: 30, windowMs: 60_000 };
const MAX_BODY = 128 * 1024;
const DEFAULT_TEMPLATE = 'classic'; // the app's default layout (DEFAULT_DESIGN.templateId)

export async function createPaper(ctx) {
  const { body, user, runtime, env, requestId } = ctx;
  assertServerEnv(env);
  const db = runtime.db();
  const nowMs = ctx.now();
  const { institutionId, title, info, sections } = body;
  const templateId = body.design.templateId ?? DEFAULT_TEMPLATE;

  const outcome = await runTransaction(db, async (tx) => {
    // reads: who is this, what does the plan allow, which layout, how much is used
    const access = await loadAccess(tx, db, { uid: user.uid, institutionId, permission: 'papers.create', now: nowMs });
    if (isKnownTemplateId(templateId)) {
      if (!canUseTemplateToday(templateId, access.entitlements.templateAccess.maxRank))
        throw httpError.forbidden('template_locked', 'This template needs a paid plan.', { details: { templateId } });
    } else {
      // not a preset: it must be a layout saved by this institution (an id from another institution is not usable)
      const own = await tx.get(db.collection('paperTemplates').doc(templateId));
      if (!own.exists || own.data().institutionId !== institutionId)
        throw httpError.unprocessable([
          { path: 'design.templateId', code: 'unknown_template', message: 'This template does not exist.' },
        ]);
    }
    const { loaded, verdict } = await checkAndCount(tx, db, {
      institutionId,
      entitlements: access.entitlements,
      key: 'papers',
      delta: 1,
      now: nowMs,
    });
    const stage = (changes) =>
      stageUsage(tx, loaded, institutionId, changes, { now: nowMs, serverTimestamp: runtime.serverTimestamp });
    if (!verdict.ok) {
      if (loaded.dirty) stage([]); // keep the recounted numbers even though this request is refused
      return { refused: limitError(verdict) };
    }

    // writes: the document the old client wrote (paperService.createPaper), field for field
    const at = runtime.serverTimestamp();
    const ref = db.collection('questionPapers').doc();
    tx.create(ref, {
      institutionId,
      createdBy: user.uid,
      title,
      status: 'draft',
      version: 1,
      info,
      design: { ...body.design, templateId },
      sections,
      totals: { marks: 0, questions: 0 },
      createdAt: at,
      updatedAt: at,
    });
    stage([{ key: 'papers', delta: 1 }]);
    const audit = runtime.audit.prepare({
      actor: { type: 'user', uid: user.uid },
      action: 'paper.create',
      target: { type: 'paper', id: ref.id, institutionId },
      meta: { templateId },
      ...auditWho(ctx),
    });
    tx.create(audit.ref, audit.data);
    return { id: ref.id };
  });

  if (outcome.refused) throw outcome.refused;
  return json({ ok: true, id: outcome.id }, { status: 201, requestId });
}

export const paperRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'paper.create',
      auth: 'required',
      userLimit: PER_USER,
      body: paperCreateInput,
      maxBodyBytes: MAX_BODY,
      handler: createPaper,
    },
    runtime,
  ),
});
