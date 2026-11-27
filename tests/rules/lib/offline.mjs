// Decides a case of the case table (tests/rules/lib/cases.mjs, r3.mjs) with the rules interpreter instead of the emulator.
//
// The SDK calls that tests/rules/*.rules.mjs make are mirrored exactly, because the SDK call decides which rule the emulator applies:
//   get      doc.get()                  list    collection.where(field, '==', value) [.where(f, '==', v) for each of `also`] .get()
//   create   doc.set(data)              a CREATE when the document is absent; when it is present the same call is an UPDATE
//                                       whose new document is `data` (that is why create cases must target absent documents)
//   update   doc.update(patch)          the patch is merged into the stored document; a missing document is NOT_FOUND (never allowed)
//   delete   doc.delete()
//   batch    batch.set(doc, data) x n   all or nothing; get()/exists() see the state BEFORE the batch, getAfter() the state after it
import { Ts, applyUpdate, conjuncts, createRules, deepClone } from './rules-eval.mjs';
import { resolveSentinels } from './sentinels.mjs';
import { tokenFor } from './fixtures.mjs';

export const REQUEST_TIME_MS = Date.UTC(2026, 10, 25, 12, 0, 0);
const SDK = { serverTimestamp: () => new Ts(REQUEST_TIME_MS), timestampFromMillis: (ms) => new Ts(ms) };

// Firestore allows 10 get()/exists()/getAfter() calls per single-document request and 20 per batched write
export const ACCESS_CALL_LIMIT = { single: 10, batch: 20 };

export const seedDb = (seed) => new Map(Object.entries(seed).map(([p, d]) => [p, deepClone(d)]));

/**
 * @param {{ decide: Function }} rules from createRules()
 * @param {object} c a case from buildCases()
 * @param {{ seed: object, actors: object }} world
 * @param {{ probe?: boolean }} [options] probe: see createRules().decide (the access counts are then inflated)
 * @returns {{ allowed: boolean, notFound?: boolean, calls: number, detail: object[] }}
 */
export function decideCase(rules, c, { seed, actors }, options = {}) {
  const actor = actors[c.actor];
  const auth = actor.uid ? { uid: actor.uid, token: tokenFor(actor) } : null;
  const db = seedDb(seed);
  const resolve = (v) => (v === undefined ? v : resolveSentinels(v, SDK));
  const segmentsOf = (p) => p.split('/');
  const base = { db, auth, time: REQUEST_TIME_MS };

  const withWrite = (path, data) => {
    const next = new Map(db);
    if (data === null) next.delete(path);
    else next.set(path, data);
    return next;
  };
  const decide = (request) => rules.decide({ ...base, ...request }, options);
  const single = (d) => ({ allowed: d.allowed, calls: d.calls, detail: [d] });

  switch (c.op) {
    case 'get':
      return single(decide({ op: 'get', segments: segmentsOf(c.path) }));
    case 'list':
      return single(decide({ op: 'list', segments: [c.collection, '__query__'], query: c.query }));
    case 'delete':
      return single(decide({ op: 'delete', segments: segmentsOf(c.path), after: withWrite(c.path, null) }));
    case 'create':
    case 'update': {
      const exists = db.has(c.path);
      if (c.op === 'update' && !exists) return { allowed: false, notFound: true, calls: 0, detail: [] };
      const payload = resolve(c.data);
      const document = c.op === 'update' ? applyUpdate(db.get(c.path), payload) : payload; // set() replaces
      return single(
        decide({
          op: exists ? 'update' : 'create',
          segments: segmentsOf(c.path),
          data: document,
          after: withWrite(c.path, document),
        }),
      );
    }
    case 'batch': {
      let after = new Map(db);
      const prepared = c.writes.map(([path, data]) => {
        const document = resolve(data);
        after = new Map(after).set(path, document);
        return { path, document, op: db.has(path) ? 'update' : 'create' };
      });
      const detail = prepared.map((w) =>
        decide({ op: w.op, segments: segmentsOf(w.path), data: w.document, after, limit: ACCESS_CALL_LIMIT.batch }),
      );
      const calls = detail.reduce((sum, d) => sum + d.calls, 0);
      return { allowed: detail.every((d) => d.allowed) && calls <= ACCESS_CALL_LIMIT.batch, calls, detail };
    }
    default:
      throw new Error(`unknown op ${c.op}`);
  }
}

/**
 * What a list of cases exercises in a rule set: for every `allow` statement, how often it was evaluated, allowed and refused, and for
 * each top-level `&&` operand of its condition how often that operand was the one that refused (the first operand that was not true).
 * An operand that never refuses is a condition no case depends on: removing it from the rules would go unnoticed.
 */
export function coverage(rulesText, cases, world) {
  const rules = createRules(rulesText);
  const statements = new Map();
  const walk = (blocks) =>
    blocks.forEach((block) => {
      for (const allow of block.allows) {
        const operands = conjuncts(allow.condition);
        statements.set(allow.id, {
          id: allow.id,
          methods: allow.methods,
          denyAll: allow.condition.t === 'lit' && allow.condition.v === false,
          operands: operands.map((o) => o.src ?? '(false)'),
          evaluated: 0,
          allowed: 0,
          refused: 0,
          decisive: operands.map(() => 0),
        });
      }
      walk(block.matches);
    });
  walk(rules.matches);
  for (const c of cases) {
    for (const d of decideCase(rules, c, world, { probe: true }).detail) {
      for (const e of d.trace) {
        const s = statements.get(e.id);
        s.evaluated++;
        if (e.outcome === true) s.allowed++;
        else s.refused++;
        const firstNotTrue = e.conjuncts.findIndex((v) => v !== true);
        if (firstNotTrue >= 0) s.decisive[firstNotTrue]++;
      }
    }
  }
  return statements;
}
