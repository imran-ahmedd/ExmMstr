// Usage counters: one server-only document per institution, `usage/{institutionId}`:
//   { schemaVersion, institutionId, counters: { members, papers, questions }, months: { 'YYYY-MM': { exports, aiCredits } }, updatedAt }
// Clients can never read or write it (firestore.rules has no rule for `usage`, and unknown collections are denied).
//
// Every quota-consuming write happens in ONE transaction: read the counters, check the plan limit, write the documents AND the new
// counters AND the audit entry. Two requests racing for the last free slot cannot both succeed: Firestore retries the loser, which then
// sees the updated counter and is refused.
//
// Institutions created by the old app have no usage document. The first server-side write COUNTS what is really there (count
// aggregations: one read per thousand documents) and stores it with that write. This is the additive migration of data (M4): nothing
// is rewritten, nothing needs a big-bang script, and a script (not run against any real project) can seed them early if wanted.
import { applyUsage, checkLimit, emptyUsage, monthBounds, monthKey } from '../../shared/plans/index.js';
import { httpError } from '../http/errors.js';
import { Timestamp } from '../firebase/admin.js';

export const USAGE_COLLECTION = 'usage';
export const usageRef = (db, institutionId) => db.collection(USAGE_COLLECTION).doc(institutionId);

const KEEP_MONTHS = 13; // the current month plus a year of history is plenty; older months are dropped when the document is written

async function countOf(tx, query) {
  return (await tx.get(query.count())).data().count;
}

/** Counts the real documents of an institution. Used for the first server-side write, and by the (future) nightly reconciliation. */
export async function countRealUsage(tx, db, institutionId, now) {
  const of = (name) => db.collection(name).where('institutionId', '==', institutionId);
  const [start, end] = monthBounds(now);
  const [members, papers, questions, exports] = await Promise.all([
    countOf(tx, of('memberships')),
    countOf(tx, of('questionPapers')),
    countOf(tx, of('questionBank')),
    countOf(
      tx,
      of('exports')
        .where('createdAt', '>=', Timestamp.fromMillis(start))
        .where('createdAt', '<', Timestamp.fromMillis(end)),
    ),
  ]);
  return { counters: { members, papers, questions }, months: { [monthKey(now)]: { exports } } };
}

/** Reads the counters inside the caller's transaction. All reads must happen before the caller's first write. */
export async function readUsage(tx, db, institutionId, now) {
  const ref = usageRef(db, institutionId);
  const snap = await tx.get(ref);
  if (snap.exists) {
    const d = snap.data();
    return { ref, existed: true, usage: { counters: { ...d.counters }, months: { ...d.months } } };
  }
  return { ref, existed: false, usage: await countRealUsage(tx, db, institutionId, now) };
}

// Limit keys whose stored value is a plain counter that can be recounted from real documents.
const RECOUNTABLE = new Set(['users', 'papers', 'questions']);

/**
 * Reads the counters and checks one limit. When the check would REFUSE, the real documents are counted once before the refusal stands:
 * the old client still deletes documents without telling the counters, so a stored counter can be too high, and a customer must never
 * be refused for room they actually have. (Deletes stay in the browser under today's rules and under R3 alike: R3 stops direct CREATES,
 * which is what keeps a counter from being too LOW. A server-side delete is future work; until then this recount keeps the counters honest.)
 * All of this is reads; the caller stages the writes afterwards. `loaded.dirty` says the counters in `loaded.usage` differ from what is
 * stored and should be written even when the request itself is refused.
 */
export async function checkAndCount(tx, db, { institutionId, entitlements, key, delta, now }) {
  const loaded = await readUsage(tx, db, institutionId, now);
  loaded.dirty = !loaded.existed; // a first-time count is worth keeping
  let verdict = checkLimit(entitlements, loaded.usage, key, delta, now);
  if (!verdict.ok && verdict.code === 'LIMIT_EXCEEDED' && RECOUNTABLE.has(key) && loaded.existed) {
    const real = await countRealUsage(tx, db, institutionId, now);
    const stored = JSON.stringify(loaded.usage.counters);
    loaded.usage = { counters: { ...loaded.usage.counters, ...real.counters }, months: loaded.usage.months };
    loaded.dirty = loaded.dirty || JSON.stringify(loaded.usage.counters) !== stored;
    verdict = checkLimit(entitlements, loaded.usage, key, delta, now);
  }
  return { loaded, verdict };
}

/** Applies `changes` ([{ key, delta }]) to the counters read by readUsage() and stages the write in `tx`. */
export function stageUsage(tx, loaded, institutionId, changes, { now, serverTimestamp }) {
  let usage = loaded.usage ?? emptyUsage();
  for (const { key, delta } of changes) usage = applyUsage(usage, key, delta, now);
  const months = Object.fromEntries(Object.entries(usage.months).sort().slice(-KEEP_MONTHS));
  tx.set(loaded.ref, {
    schemaVersion: 1,
    institutionId,
    counters: usage.counters,
    months,
    updatedAt: serverTimestamp(),
  });
  return usage;
}

const LABELS = {
  users: 'members',
  papers: 'papers',
  questions: 'questions',
  exportsPerMonth: 'exports per month',
  aiCredits: 'AI credits',
};

/** The HTTP error for a refused checkLimit() verdict. The numbers are safe to show: they are the tenant's own plan and usage. */
export function limitError(verdict) {
  if (verdict.code === 'SUBSCRIPTION_EXPIRED')
    return httpError.forbidden('subscription_expired', 'Your plan has ended. Renew it to add more.', {
      details: { key: verdict.key, limit: verdict.limit, used: verdict.used },
    });
  if (verdict.code === 'LIMIT_EXCEEDED')
    return httpError.forbidden(
      'plan_limit_exceeded',
      `Your plan allows ${verdict.limit} ${LABELS[verdict.key] ?? verdict.key}. Upgrade the plan to continue.`,
      { details: { key: verdict.key, limit: verdict.limit, used: verdict.used, remaining: verdict.remaining } },
    );
  // UNKNOWN_LIMIT / LIMIT_NOT_CONFIGURED: a bug or a half-configured plan. Refuse (fail closed) but say it is our side.
  return httpError.unavailable('limits_not_configured', 'Plan limits are not configured. Try again later.');
}
