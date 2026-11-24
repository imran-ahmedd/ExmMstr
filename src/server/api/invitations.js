// POST /api/invitations/accept: the invited person joins an institution. It replaces the old client's acceptInvitation(), which wrote the
// membership and marked the invitation accepted in one browser batch, and which the rules allowed with no check on how many members the
// plan has room for. That gap is finding S-03 again, through the side door: a free institution could invite without end and every invitee
// could join. Now the server decides.
//
// What decides, in this order: the session (who, and that the e-mail address is verified), the stored invitation (it exists, it is for THIS
// address, it is still pending, its role is a real role), the institution (it exists), the person is not a member already, the plan's
// `users` limit. The request names only the invitation: the institution, the role and the address are read from the stored document, so
// a modified browser cannot join another institution or pick a better role. One transaction writes the membership, marks the invitation
// accepted, moves the member counter and records the audit entry, or does nothing.
//
// The person asking is not a member yet, so what they are told stays small: somebody else's invitation and a missing one get the same
// answer, and a refusal over the plan limit says no more than "no room" (no numbers: those belong to the institution's members).
//
// Same documents as before (field for field): memberships/{uid}_{institutionId} and the invitation's status/acceptedBy/respondedAt.
// Declining an invitation stays a plain update of the invitation by its invitee (it consumes nothing, so there is nothing to enforce).
import { TENANT_ROLES } from '../../shared/permissions/index.js';
import { idSchema } from '../../shared/schemas/primitives.js';
import { invitationAcceptInput } from '../../shared/schemas/server.js';
import { auditWho } from '../audit/context.js';
import { assertServerEnv } from '../env.js';
import { httpError } from '../http/errors.js';
import { defineRoute } from '../http/route.js';
import { json } from '../http/respond.js';
import { entitlementsOf, membershipId } from '../data/tenant.js';
import { runTransaction } from '../data/transaction.js';
import { checkAndCount, limitError, stageUsage } from '../data/usage.js';

const PER_USER = { limit: 20, windowMs: 60_000 };

const notFound = () => httpError.notFound('invitation_not_found', 'This invitation was not found.');
// Invitations store the address in lower case, and Firebase gives the same address back in the token; comparing both normalised is safe
// because two accounts cannot differ only by case.
const normalizeEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

// The plan refused another member. The caller is an outsider, so the numbers (limit, used) stay out of the answer.
function noRoom(verdict) {
  const refusal = limitError(verdict);
  if (refusal.status !== 403) return refusal; // a plan that is not configured is our problem to fix, and says nothing about the institution
  return httpError.forbidden(
    refusal.code,
    'This institution cannot add another member on its current plan. Ask an institution admin.',
  );
}

export async function acceptInvitation(ctx) {
  const { body, user, runtime, env, requestId } = ctx;
  assertServerEnv(env);
  const email = normalizeEmail(user.email);
  // Session creation already refuses unverified addresses; checking again keeps this endpoint safe on its own (the rule it replaces did).
  if (!user.emailVerified || !email)
    throw httpError.forbidden('email_not_verified', 'Verify your email address before accepting an invitation.');
  const db = runtime.db();
  const nowMs = ctx.now();

  const outcome = await runTransaction(db, async (tx) => {
    // ---- reads (a Firestore transaction may not read after it wrote)
    const invitationRef = db.collection('invitations').doc(body.invitationId);
    const invitationSnap = await tx.get(invitationRef);
    const invitation = invitationSnap.exists ? invitationSnap.data() : null;
    if (!invitation || normalizeEmail(invitation.email) !== email) throw notFound();
    if (invitation.status !== 'pending')
      throw httpError.conflict('invitation_not_pending', 'This invitation has already been answered.');
    const { institutionId, role } = invitation;
    if (!idSchema.safeParse(institutionId).success || !TENANT_ROLES.includes(role))
      throw httpError.conflict(
        'invitation_invalid',
        'This invitation is not valid any more. Ask an institution admin to send a new one.',
      );

    const memberRef = db.collection('memberships').doc(membershipId(user.uid, institutionId));
    const [institutionSnap, memberSnap] = await Promise.all([
      tx.get(db.collection('institutions').doc(institutionId)),
      tx.get(memberRef),
    ]);
    if (!institutionSnap.exists) throw notFound();
    if (memberSnap.exists) throw httpError.conflict('already_member', 'You are already a member of this institution.');

    const entitlements = entitlementsOf(institutionSnap.data(), nowMs);
    const { loaded, verdict } = await checkAndCount(tx, db, {
      institutionId,
      entitlements,
      key: 'users',
      delta: 1,
      now: nowMs,
    });
    const stage = (changes) =>
      stageUsage(tx, loaded, institutionId, changes, { now: nowMs, serverTimestamp: runtime.serverTimestamp });
    if (!verdict.ok) {
      if (loaded.dirty) stage([]); // keep the recounted numbers even though this request is refused
      return { refused: noRoom(verdict) };
    }

    // ---- writes: the two documents the old client wrote (institutionService.acceptInvitation), field for field
    const at = runtime.serverTimestamp();
    tx.create(memberRef, {
      uid: user.uid,
      institutionId,
      role,
      invitationId: invitationRef.id,
      displayName: user.name || '',
      email,
      photoURL: user.picture || '',
      createdAt: at,
    });
    tx.update(invitationRef, { status: 'accepted', acceptedBy: user.uid, respondedAt: at });
    stage([{ key: 'users', delta: 1 }]);
    const audit = runtime.audit.prepare({
      actor: { type: 'user', uid: user.uid },
      action: 'member.join',
      target: { type: 'member', id: user.uid, institutionId },
      meta: { role, invitationId: invitationRef.id },
      ...auditWho(ctx),
    });
    tx.create(audit.ref, audit.data);
    return { institutionId, role };
  });

  if (outcome.refused) throw outcome.refused;
  return json({ ok: true, institutionId: outcome.institutionId, role: outcome.role }, { status: 201, requestId });
}

export const invitationRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'invitation.accept',
      auth: 'required',
      userLimit: PER_USER,
      body: invitationAcceptInput,
      handler: acceptInvitation,
    },
    runtime,
  ),
});
