// Writes audit entries (finding S-08) to the server-only `auditLogs` collection with the Admin SDK. Clients can never read or write it:
// firestore.rules has no rule for it, and unknown collections are denied.
//
// Two ways to use it:
//   write(event)    best effort, never throws. For events that have no database effect of their own (sign-in, sign-out, a refusal).
//   prepare(event)  returns { ref, data } so the caller commits the entry in the SAME batch or transaction as the change it records.
//                   Use this for every action that changes data: either both happen or neither does.
//
// The client address is stored only as a keyed hash plus a /24 (or /48) prefix, and only when AUDIT_IP_PEPPER is configured:
// an unkeyed hash of an IPv4 address can be reversed by trying all four billion addresses.
import { buildAuditEntry } from './entry.js';

export const AUDIT_COLLECTION = 'auditLogs';

export function createAuditWriter({ db, serverTimestamp, env, now = () => Date.now(), log = () => {} }) {
  function prepare(event) {
    const pepper = env().audit.ipPepper;
    const entry = buildAuditEntry({
      ...event,
      ip: pepper ? event.ip : undefined,
      pepper: pepper ? pepper.reveal() : undefined,
      now: now(),
    });
    return { ref: db().collection(AUDIT_COLLECTION).doc(), data: { ...entry, at: serverTimestamp() } };
  }

  async function write(event) {
    try {
      const { ref, data } = prepare(event);
      await ref.set(data);
      return true;
    } catch (error) {
      log('audit.write_failed', { level: 'error', action: event?.action, error: String(error?.message ?? error) });
      return false;
    }
  }

  return { write, prepare };
}
