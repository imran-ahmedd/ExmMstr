// "Who is this user inside this institution, and what does the institution's plan allow?" Read inside the caller's transaction, so the
// answer is the one the write is based on (a member removed a millisecond ago cannot slip a write through).
//
// Identity comes from the verified session cookie, never from the request body. A caller who is not a member gets the SAME answer
// whether the institution exists or not, so the API cannot be used to find out which institution ids are real.
import { TENANT_ROLES, roleCan } from '../../shared/permissions/index.js';
import { resolveEntitlements } from '../../shared/plans/index.js';
import { httpError } from '../http/errors.js';

export const membershipId = (uid, institutionId) => `${uid}_${institutionId}`;

/**
 * What the institution's plan allows today. `institutions.plan` names the plan and nothing expires yet: that is exactly what the
 * legacy app does (planService.limitOf), so moving the check to the server does not change any limit. An unknown plan name falls back
 * to the free plan (fail safe). The subscription engine with expiry and grace arrives in Phase 4 and plugs in here.
 */
export function entitlementsOf(institution, now = Date.now()) {
  const planId = typeof institution?.plan === 'string' ? institution.plan : 'free';
  const subscription = planId === 'free' ? null : { planId, status: 'active' };
  return resolveEntitlements({ subscription, now });
}

const notFound = () => httpError.notFound('institution_not_found', 'Institution not found.');

/**
 * Loads the caller's membership and the institution (two reads) and checks one permission (or a list: all are needed) from the
 * tenant matrix.
 * @returns {{ role: string, institution: object, entitlements: object }}
 */
export async function loadAccess(tx, db, { uid, institutionId, permission, now }) {
  const [member, institution] = await Promise.all([
    tx.get(db.collection('memberships').doc(membershipId(uid, institutionId))),
    tx.get(db.collection('institutions').doc(institutionId)),
  ]);
  const m = member.exists ? member.data() : null;
  // The document id already ties the membership to (uid, institution); checking the fields too refuses a hand-edited record.
  if (!institution.exists || !m || m.uid !== uid || m.institutionId !== institutionId || !TENANT_ROLES.includes(m.role))
    throw notFound();
  for (const needed of [permission].flat().filter(Boolean))
    if (!roleCan(m.role, needed))
      throw httpError.forbidden('forbidden', 'Your role does not allow this.', { details: { permission: needed } });
  const data = institution.data();
  return { role: m.role, institution: { id: institutionId, ...data }, entitlements: entitlementsOf(data, now) };
}
