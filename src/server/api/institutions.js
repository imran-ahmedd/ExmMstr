// POST /api/institutions: creates an institution for the signed-in user.
//
// This is the server half of finding S-03: with the old app a modified browser could create any number of institutions, each one
// starting on its own free plan, which is unlimited free capacity. The server counts how many the account created and refuses past
// MAX_INSTITUTIONS_PER_USER (default 3). Existing institutions are never touched; the cap only refuses NEW ones.
//
// One transaction writes everything or nothing: the institution, the creator's membership as institution_admin, the usage counters and
// the audit entry. The creator is the SESSION's user: no field of the request body can name another one, set a plan or an id (the schema
// rejects unknown keys). Until firestore.rules stop clients from creating institutions directly (migration step R3) the old path still
// exists; that is why this endpoint ships behind the USE_SERVER_WRITES switch of the legacy services first.
import { institutionCreateInput } from '../../shared/schemas/server.js';
import { auditWho } from '../audit/context.js';
import { assertServerEnv } from '../env.js';
import { httpError } from '../http/errors.js';
import { defineRoute } from '../http/route.js';
import { json } from '../http/respond.js';
import { membershipId } from '../data/tenant.js';
import { runTransaction } from '../data/transaction.js';
import { usageRef } from '../data/usage.js';

const PER_USER = { limit: 20, windowMs: 60_000 };

export async function createInstitution(ctx) {
  const { body, user, runtime, env, requestId } = ctx;
  assertServerEnv(env);
  const db = runtime.db();
  const cap = env.limits.maxInstitutionsPerUser;

  const id = await runTransaction(db, async (tx) => {
    // reads first (a Firestore transaction may not read after it wrote)
    const owned = (await tx.get(db.collection('institutions').where('createdBy', '==', user.uid).count())).data().count;
    if (owned >= cap)
      throw httpError.forbidden(
        'institution_limit_reached',
        `You can create up to ${cap} institutions with one account.`,
        { details: { limit: cap, owned } },
      );

    const institutionRef = db.collection('institutions').doc();
    const institutionId = institutionRef.id;
    const at = runtime.serverTimestamp();
    // Same document the old client wrote (institutionService.createInstitution), so every screen keeps working. The fields are listed one
    // by one instead of spreading the body: even if a schema ever let an unknown key through, it could not reach the database.
    tx.create(institutionRef, {
      name: body.name,
      type: body.type,
      address: body.address,
      phone: body.phone,
      email: body.email,
      website: body.website,
      logoUrl: body.logoUrl,
      info: body.info,
      plan: 'free',
      aiUsed: 0,
      createdBy: user.uid,
      createdAt: at,
      updatedAt: at,
    });
    tx.create(db.collection('memberships').doc(membershipId(user.uid, institutionId)), {
      uid: user.uid,
      institutionId,
      role: 'institution_admin',
      displayName: user.name || '',
      email: (user.email || '').toLowerCase(),
      photoURL: user.picture || '',
      createdAt: at,
    });
    tx.create(usageRef(db, institutionId), {
      schemaVersion: 1,
      institutionId,
      counters: { members: 1, papers: 0, questions: 0 },
      months: {},
      updatedAt: at,
    });
    const audit = runtime.audit.prepare({
      actor: { type: 'user', uid: user.uid },
      action: 'institution.create',
      target: { type: 'institution', id: institutionId, institutionId },
      meta: { type: body.type },
      ...auditWho(ctx),
    });
    tx.create(audit.ref, audit.data);
    return institutionId;
  });

  return json({ ok: true, id }, { status: 201, requestId });
}

export const institutionRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'institution.create',
      auth: 'required',
      userLimit: PER_USER,
      body: institutionCreateInput,
      handler: createInstitution,
    },
    runtime,
  ),
});
