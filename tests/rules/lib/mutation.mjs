// Mutation analysis of a rules file against a case table: does the table notice when a condition is weakened?
//
// A rules file is only as well tested as its table is sharp. For every place where a condition could be made weaker (an operand of
// `&&` removed, an alternative of `||` removed, a `!` dropped, `==` turned into `!=`, a bound relaxed, a role removed from a list, a
// type check skipped) this builds the changed rules and runs the table against them. A mutant that every case still agrees with is a
// SURVIVOR: either the condition does not matter (an equivalent mutant: it is listed with its reason in equivalent-mutants.mjs) or the
// table is missing a case that would show the difference.
//
// The mutants are decided by the same interpreter as the real rules (rules-eval.mjs), so the whole analysis of one suite takes seconds.
import { createRules } from './rules-eval.mjs';
import { decideCase } from './offline.mjs';

const COMPARISON_TWIN = { '<=': '<', '>=': '>', '<': '<=', '>': '>=' };

const clip = (text, n = 90) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const srcOf = (node) => (node?.src ? clip(node.src) : `<${node?.t ?? 'expression'}>`);

const isSignedInGuard = (node) =>
  node.t === 'call' && node.callee?.t === 'id' && node.callee.name === 'signedIn' && (node.args?.length ?? 0) === 0;

/**
 * Every place in the rules where a condition can be weakened, addressed by a trail of keys from the top-level blocks.
 * @param {object[]} blocks the result of parseRules()
 * @returns {{trail: Array<string|number>, where: string, op: string, item?: number, label: string}[]}
 */
export function mutationSites(blocks) {
  const out = [];
  const visit = (node, trail, where) => {
    if (Array.isArray(node)) {
      node.forEach((n, i) => visit(n, [...trail, i], where));
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.t === 'and' || node.t === 'or') {
      out.push({
        trail,
        where,
        op: 'left',
        label: `${node.t}: keep only the left (drop \`${srcOf(node.r)}\`)`,
      });
      // `signedIn() && x`: with no sign-in the guard's absence makes `x` fail on its own (request.auth is null), so the mutant is
      // equivalent by construction and would only add noise
      if (!(node.t === 'and' && isSignedInGuard(node.l)))
        out.push({
          trail,
          where,
          op: 'right',
          label: `${node.t}: keep only the right (drop \`${srcOf(node.l)}\`)`,
        });
    }
    if (node.t === 'un' && node.op === '!') out.push({ trail, where, op: 'unnot', label: 'drop !' });
    if (node.t === 'bin' && (node.op === '==' || node.op === '!='))
      out.push({
        trail,
        where,
        op: 'flip',
        label: `${node.op} -> ${node.op === '==' ? '!=' : '=='}: \`${srcOf(node)}\``,
      });
    if (node.t === 'bin' && ['<=', '>=', '<', '>'].includes(node.op))
      out.push({ trail, where, op: 'cmp', label: `${node.op} -> ${COMPARISON_TWIN[node.op]}: \`${srcOf(node)}\`` });
    if (node.t === 'bin' && node.op === 'in' && node.r.t === 'list' && node.r.items.length > 1)
      node.r.items.forEach((item, i) =>
        out.push({ trail, where, op: 'dropitem', item: i, label: `drop list item ${JSON.stringify(item.v)}` }),
      );
    if (node.t === 'is') out.push({ trail, where, op: 'istrue', label: `skip the type check \`${srcOf(node)}\`` });
    for (const [key, value] of Object.entries(node)) {
      if (key === 'src' || key === 'id' || key === 'path') continue;
      visit(value, [...trail, key], where);
    }
  };
  const walk = (list) =>
    list.forEach((block) => {
      block.functions.forEach((f, fi) => {
        f.lets.forEach((l, li) => visit(l.expr, ['fn', block.path, fi, 'lets', li, 'expr'], `function ${f.name}`));
        visit(f.result, ['fn', block.path, fi, 'result'], `function ${f.name}`);
      });
      block.allows.forEach((a, ai) => visit(a.condition, ['allow', block.path, ai, 'condition'], a.id));
      walk(block.matches);
    });
  walk(blocks);
  return out;
}

function locate(blocks, trail) {
  const [kind, blockPath, index, ...rest] = trail;
  const find = (list) => {
    for (const block of list) {
      if (block.path === blockPath) return block;
      const inner = find(block.matches);
      if (inner) return inner;
    }
    return undefined;
  };
  const block = find(blocks);
  let node = kind === 'allow' ? block.allows[index] : block.functions[index];
  let container = null;
  let key = null;
  for (const step of rest) {
    container = node;
    key = step;
    node = node[step];
  }
  return { container, key, node };
}

/** A copy of the rules with the site's weakening applied. */
export function mutate(blocks, site) {
  const copy = structuredClone(blocks);
  const { container, key, node } = locate(copy, site.trail);
  switch (site.op) {
    case 'left':
      container[key] = node.l;
      break;
    case 'right':
      container[key] = node.r;
      break;
    case 'unnot':
      container[key] = node.e;
      break;
    case 'flip':
      container[key] = { ...node, op: node.op === '==' ? '!=' : '==' };
      break;
    case 'cmp':
      container[key] = { ...node, op: COMPARISON_TWIN[node.op] };
      break;
    case 'dropitem':
      container[key] = { ...node, r: { ...node.r, items: node.r.items.filter((_, i) => i !== site.item) } };
      break;
    case 'istrue':
      container[key] = { t: 'lit', v: true };
      break;
    default:
      throw new Error(`unknown mutation ${site.op}`);
  }
  return copy;
}

/** The decision of a case, or null when the interpreter cannot decide it (which never equals an expectation). */
function decideOrNull(rules, c, world) {
  try {
    return decideCase(rules, c, world).allowed;
  } catch {
    return null;
  }
}

/**
 * Runs the table against every mutant of the rules.
 * The real rules must agree with the table first (otherwise a case that is simply wrong would "kill" every mutant and the numbers
 * would mean nothing): a disagreement throws. A mutant is killed by the first case whose decision differs from what the table expects.
 * The cases that kill are tried first for the next mutants (most mutants die on the first or second case), so the analysis stays
 * fast on tables of thousands of cases.
 * @param {object[]} blocks the result of parseRules()
 * @param {object[]} cases from buildCases() / buildR3Cases()
 * @param {{seed: object, actors: object}} world
 * @returns {{ total: number, killed: number, crashed: number, survivors: object[] }}
 *   crashed: how many of the killed mutants died because the interpreter could not decide a case at all (a rule construct that the
 *   weakening exposed), not because a decision differed
 */
export function analyse(blocks, cases, world) {
  const real = createRules(blocks);
  const disagree = cases.filter((c) => decideOrNull(real, c, world) !== c.expect);
  if (disagree.length)
    throw new Error(
      `the real rules disagree with the table on ${disagree.length} of ${cases.length} cases (for example ` +
        `${disagree
          .slice(0, 3)
          .map((c) => c.id)
          .join('; ')}): fix the table or the rules before mutating them`,
    );
  const sites = mutationSites(blocks);
  const order = cases.map((_, i) => i);
  const survivors = [];
  let killed = 0;
  let crashed = 0;
  for (const site of sites) {
    const rules = createRules(mutate(blocks, site));
    let dead = false;
    for (let position = 0; position < order.length && !dead; position++) {
      const c = cases[order[position]];
      const allowed = decideOrNull(rules, c, world);
      if (allowed !== c.expect) {
        dead = true;
        if (allowed === null) crashed++;
        // move the case to the front: it is the best candidate to kill the next mutant as well
        const [index] = order.splice(position, 1);
        order.unshift(index);
      }
    }
    if (dead) killed++;
    else survivors.push(site);
  }
  return { total: sites.length, killed, crashed, survivors };
}

/** The line that names a survivor in reports and in the list of equivalent mutants. */
export const describeSite = (site) => `${site.where}: ${site.label}`;

/**
 * Compares the survivors with the list of mutants that are known to change nothing.
 *   unexpected  survivors the list does not explain: the table is missing a case (or the list a reason)
 *   stale       list entries that no survivor matches (or matches fewer times than `count`): a case now kills the mutant, or the
 *               rules changed. The list has to stay exact, otherwise it would slowly turn into a place to hide gaps.
 */
export function compareWithEquivalents(survivors, equivalents, suite) {
  const mine = equivalents.filter((e) => e.suites.includes(suite));
  const remaining = survivors.map((s) => ({ site: s, key: describeSite(s) }));
  const stale = [];
  for (const entry of mine) {
    const key = `${entry.where}: ${entry.label}`;
    const wanted = entry.count ?? 1;
    let found = 0;
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (remaining[i].key === key && found < wanted) {
        remaining.splice(i, 1);
        found++;
      }
    }
    if (found !== wanted) stale.push(`${key} (expected ${wanted} survivor(s), found ${found})`);
  }
  return { unexpected: remaining.map((r) => r.key), stale };
}
