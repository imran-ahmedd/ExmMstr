// A small interpreter for the part of the Firestore Security Rules language that firestore.rules uses.
//
// WHY IT EXISTS. The authoritative test of the rules is the Firestore emulator (tests/rules/*.rules.mjs), but the emulator cannot be
// downloaded in every environment (it was blocked where this file was written). The interpreter lets the offline test suite decide
// every case of the case table against the rules text itself, so that a mistake in a rule, a fixture or an expectation is found
// before the first emulator run. It is NOT a replacement for the emulator: it is written from the documented language semantics,
// by the same people who wrote the rules. Two safeguards keep it honest:
//   1. it must reproduce all ~700 expectations of the CURRENT rules, which were derived independently from the permission matrix;
//   2. the semantics that the documentation leaves open (error handling in && / ||, lazy or eager `let` and arguments) are
//      implemented BOTH ways, and the offline tests require both to give the same answer for every case.
// Anything it does not know (an unknown function, method, type name or syntax) throws RulesUnsupported instead of guessing, so a
// rules edit that uses a new construct fails loudly here until the interpreter learns it.
//
// Pure: no Firebase imports.

/** An evaluation error in the rules language (missing field, null access, a get() of a missing document...). It means "deny". */
export class RulesError extends Error {}
/** The interpreter does not implement something the rules use. A test failure, never a "deny". */
export class RulesUnsupported extends Error {}
export class RulesSyntaxError extends Error {}

// ------------------------------------------------------------------------------------------------------------------- values
export class Ts {
  constructor(ms) {
    this.ms = ms;
  }
}
export class PathVal {
  constructor(segs) {
    this.segs = segs;
  }
}
export class RSet {
  constructor(items) {
    this.items = [...items];
  }
}
export class MapDiff {
  constructor(a, b) {
    this.a = a;
    this.b = b;
  }
}

const isMap = (v) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

export function deepEqual(a, b) {
  if (a instanceof Ts) return b instanceof Ts && a.ms === b.ms;
  if (a instanceof RSet || b instanceof RSet) {
    return (
      a instanceof RSet &&
      b instanceof RSet &&
      a.items.every((x) => b.items.some((y) => deepEqual(x, y))) &&
      b.items.every((x) => a.items.some((y) => deepEqual(x, y)))
    );
  }
  if (a instanceof PathVal) return b instanceof PathVal && a.segs.join('/') === b.segs.join('/');
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isMap(a)) {
    if (!isMap(b)) return false;
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return a === b;
}

function deepClone(v) {
  if (v instanceof Ts) return new Ts(v.ms);
  if (Array.isArray(v)) return v.map(deepClone);
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepClone(x)]));
  return v;
}

const typeOf = (v) => {
  if (v === null) return 'null';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (v instanceof Ts) return 'timestamp';
  if (v instanceof PathVal) return 'path';
  if (v instanceof RSet) return 'set';
  if (Array.isArray(v)) return 'list';
  if (isMap(v)) return 'map';
  return 'unknown';
};

// ----------------------------------------------------------------------------------------------------------------- lexer
const OPERATORS = [
  '||',
  '&&',
  '==',
  '!=',
  '<=',
  '>=',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ',',
  ';',
  ':',
  '.',
  '?',
  '!',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '=',
  '$',
];

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new RulesSyntaxError('unterminated comment');
      i = end + 2;
    } else if (ch === "'" || ch === '"') {
      let value = '';
      let j = i + 1;
      while (j < text.length && text[j] !== ch) {
        if (text[j] === '\\') {
          j++;
          value += { n: '\n', t: '\t' }[text[j]] ?? text[j];
        } else value += text[j];
        j++;
      }
      if (j >= text.length) throw new RulesSyntaxError('unterminated string');
      tokens.push({ type: 'str', value, pos: i });
      i = j + 1;
    } else if (/[0-9]/.test(ch)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(text.slice(i));
      tokens.push({ type: 'num', value: Number(m[0]), pos: i });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
      tokens.push({ type: 'id', value: m[0], pos: i });
      i += m[0].length;
    } else {
      const op = OPERATORS.find((o) => text.startsWith(o, i));
      if (!op) throw new RulesSyntaxError(`unexpected character "${ch}" at ${i}`);
      tokens.push({ type: 'op', value: op, pos: i });
      i += op.length;
    }
  }
  tokens.push({ type: 'eof', value: '<end>', pos: text.length });
  return tokens;
}

// ---------------------------------------------------------------------------------------------------------------- parser
class Parser {
  constructor(text) {
    this.text = text;
    this.tokens = tokenize(text);
    this.at = 0;
  }
  get tok() {
    return this.tokens[this.at];
  }
  fail(message) {
    const line = this.text.slice(0, this.tok.pos).split('\n').length;
    throw new RulesSyntaxError(`${message} (line ${line}, near "${this.tok.value}")`);
  }
  isOp(v) {
    return this.tok.type === 'op' && this.tok.value === v;
  }
  isId(v) {
    return this.tok.type === 'id' && (v === undefined || this.tok.value === v);
  }
  take() {
    return this.tokens[this.at++];
  }
  expectOp(v) {
    if (!this.isOp(v)) this.fail(`expected "${v}"`);
    return this.take();
  }
  expectId(v) {
    if (!this.isId(v)) this.fail(`expected ${v ? `"${v}"` : 'a name'}`);
    return this.take().value;
  }

  // ---- file structure
  parseFile() {
    this.expectId('rules_version');
    this.expectOp('=');
    if (this.tok.type !== 'str') this.fail('expected the rules version');
    this.take();
    this.expectOp(';');
    this.expectId('service');
    this.expectId('cloud');
    this.expectOp('.');
    this.expectId('firestore');
    this.expectOp('{');
    const body = this.parseBlockBody();
    this.expectOp('}');
    if (this.tok.type !== 'eof') this.fail('unexpected text after the service block');
    if (body.allows.length || body.functions.length)
      this.fail('only `match` blocks may appear directly in the service');
    return body.matches;
  }

  parseBlockBody() {
    const body = { functions: [], matches: [], allows: [] };
    while (!this.isOp('}') && this.tok.type !== 'eof') {
      if (this.isId('function')) body.functions.push(this.parseFunction());
      else if (this.isId('match')) body.matches.push(this.parseMatch());
      else if (this.isId('allow')) body.allows.push(this.parseAllow());
      else this.fail('expected `function`, `match` or `allow`');
    }
    return body;
  }

  parseMatch() {
    this.expectId('match');
    const pattern = [];
    while (this.isOp('/')) {
      this.take();
      if (this.isOp('{')) {
        this.take();
        const name = this.expectId();
        if (this.isOp('=')) this.fail('recursive wildcards are not supported by this interpreter');
        this.expectOp('}');
        pattern.push({ variable: name });
      } else pattern.push({ literal: this.expectPathName() });
    }
    if (!pattern.length) this.fail('a match needs a path');
    this.expectOp('{');
    const body = this.parseBlockBody();
    this.expectOp('}');
    return { pattern, ...body };
  }

  expectPathName() {
    if (this.tok.type === 'id') return this.take().value;
    this.fail('expected a path segment');
  }

  parseFunction() {
    this.expectId('function');
    const name = this.expectId();
    this.expectOp('(');
    const params = [];
    while (!this.isOp(')')) {
      params.push(this.expectId());
      if (!this.isOp(')')) this.expectOp(',');
    }
    this.expectOp(')');
    this.expectOp('{');
    const lets = [];
    while (this.isId('let')) {
      this.take();
      const variable = this.expectId();
      this.expectOp('=');
      lets.push({ name: variable, expr: this.parseExpr() });
      this.expectOp(';');
    }
    this.expectId('return');
    const result = this.parseExpr();
    this.expectOp(';');
    this.expectOp('}');
    return { name, params, lets, result };
  }

  parseAllow() {
    this.expectId('allow');
    const methods = [];
    do {
      const m = this.expectId();
      if (!['read', 'write', 'get', 'list', 'create', 'update', 'delete'].includes(m))
        this.fail(`unknown method "${m}"`);
      methods.push(m);
    } while (this.isOp(',') && this.take());
    let condition = { t: 'lit', v: false };
    if (this.isOp(':')) {
      this.take();
      this.expectId('if');
      condition = this.parseExpr();
    }
    this.expectOp(';');
    return { methods, condition };
  }

  // ---- expressions. Precedence, high to low: postfix, unary, * / %, + -, < <= > >= in is, == !=, &&, ||, ?:
  parseExpr() {
    const cond = this.parseOr();
    if (this.isOp('?')) {
      this.take();
      const a = this.parseExpr();
      this.expectOp(':');
      const b = this.parseExpr();
      return { t: 'cond', c: cond, a, b };
    }
    return cond;
  }
  parseOr() {
    const from = this.tok.pos;
    let left = this.parseAnd();
    while (this.isOp('||')) {
      this.take();
      left = { t: 'or', l: left, r: this.parseAnd() };
      left.src = this.sourceSince(from);
    }
    return left;
  }
  parseAnd() {
    const from = this.tok.pos;
    let left = this.operand();
    while (this.isOp('&&')) {
      this.take();
      left = { t: 'and', l: left, r: this.operand() };
      left.src = this.sourceSince(from);
    }
    return left;
  }
  /** The text of what was parsed since `from`, on one line and without comments. */
  sourceSince(from) {
    return this.text
      .slice(from, this.tok.pos)
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  /**
   * An operand of && together with the text it was written as (`src`), so that a test can say which condition it means. The nodes that
   * join operands (`&&` chains, `||` chains) carry their text too: the mutation analysis names what it removes.
   */
  operand() {
    const from = this.tok.pos;
    const node = this.parseEq();
    node.src = this.sourceSince(from);
    return node;
  }
  parseEq() {
    let left = this.parseRel();
    while (this.isOp('==') || this.isOp('!=')) {
      const op = this.take().value;
      left = { t: 'bin', op, l: left, r: this.parseRel() };
    }
    return left;
  }
  parseRel() {
    let left = this.parseAdd();
    for (;;) {
      if (this.isOp('<') || this.isOp('<=') || this.isOp('>') || this.isOp('>=')) {
        const op = this.take().value;
        left = { t: 'bin', op, l: left, r: this.parseAdd() };
      } else if (this.isId('in')) {
        this.take();
        left = { t: 'bin', op: 'in', l: left, r: this.parseAdd() };
      } else if (this.isId('is')) {
        this.take();
        left = { t: 'is', e: left, type: this.expectId() };
      } else return left;
    }
  }
  parseAdd() {
    let left = this.parseMul();
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.take().value;
      left = { t: 'bin', op, l: left, r: this.parseMul() };
    }
    return left;
  }
  parseMul() {
    let left = this.parseUnary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const op = this.take().value;
      left = { t: 'bin', op, l: left, r: this.parseUnary() };
    }
    return left;
  }
  parseUnary() {
    if (this.isOp('!') || this.isOp('-')) {
      const op = this.take().value;
      return { t: 'un', op, e: this.parseUnary() };
    }
    return this.parsePostfix();
  }
  parsePostfix() {
    let node = this.parsePrimary();
    for (;;) {
      if (this.isOp('.')) {
        this.take();
        node = { t: 'member', obj: node, name: this.expectId() };
      } else if (this.isOp('[')) {
        this.take();
        const idx = this.parseExpr();
        this.expectOp(']');
        node = { t: 'index', obj: node, idx };
      } else if (this.isOp('(')) {
        this.take();
        const args = [];
        while (!this.isOp(')')) {
          args.push(this.parseExpr());
          if (!this.isOp(')')) this.expectOp(',');
        }
        this.expectOp(')');
        node = { t: 'call', callee: node, args };
      } else return node;
    }
  }
  parsePrimary() {
    const tok = this.tok;
    if (tok.type === 'num' || tok.type === 'str') {
      this.take();
      return { t: 'lit', v: tok.value };
    }
    if (tok.type === 'id') {
      this.take();
      if (tok.value === 'true') return { t: 'lit', v: true };
      if (tok.value === 'false') return { t: 'lit', v: false };
      if (tok.value === 'null') return { t: 'lit', v: null };
      return { t: 'id', name: tok.value };
    }
    if (this.isOp('(')) {
      this.take();
      const inner = this.parseExpr();
      this.expectOp(')');
      return inner;
    }
    if (this.isOp('[')) {
      this.take();
      const items = [];
      while (!this.isOp(']')) {
        items.push(this.parseExpr());
        if (!this.isOp(']')) this.expectOp(',');
      }
      this.expectOp(']');
      return { t: 'list', items };
    }
    if (this.isOp('/')) return this.parsePathLiteral();
    return this.fail('expected an expression');
  }
  parsePathLiteral() {
    const segs = [];
    while (this.isOp('/')) {
      this.take();
      if (this.isOp('$')) {
        this.take();
        this.expectOp('(');
        segs.push(this.parseExpr());
        this.expectOp(')');
      } else segs.push({ t: 'lit', v: this.expectPathName() });
    }
    return { t: 'path', segs };
  }
}

/**
 * Parses the rules. Every `allow` statement gets an `id`: the match path from the root plus its position, e.g.
 * `/questionPapers/{pid}/items/{iid} #2`, so that tests can say which statement decided what.
 */
export function parseRules(text) {
  const matches = new Parser(text).parseFile();
  const label = (part) => (part.literal !== undefined ? part.literal : `{${part.variable}}`);
  const annotate = (blocks, prefix) => {
    for (const block of blocks) {
      const path = `${prefix}/${block.pattern.map(label).join('/')}`;
      block.path = path;
      const shown = path.replace('/databases/{database}/documents', '') || '/';
      block.allows.forEach((allow, i) => {
        allow.id = `${shown} #${i + 1}`;
      });
      annotate(block.matches, path);
    }
  };
  annotate(matches, '');
  return matches;
}

const AST_NOISE = new Set(['src', 'id', 'path']); // text and labels that are not part of the meaning

/** Structural equality of two syntax trees (or lists of them), ignoring source text and labels. */
export function astEqual(a, b) {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => astEqual(x, b[i]));
  if (a && typeof a === 'object') {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
    const keys = Object.keys(a).filter((k) => !AST_NOISE.has(k));
    const other = Object.keys(b).filter((k) => !AST_NOISE.has(k));
    return keys.length === other.length && keys.every((k) => k in b && astEqual(a[k], b[k]));
  }
  return a === b;
}

/** Calls `visit` for every expression node below (and including) `node`. */
export function walkExpressions(node, visit) {
  if (Array.isArray(node)) {
    node.forEach((n) => walkExpressions(n, visit));
  } else if (node && typeof node === 'object') {
    if (node.t) visit(node);
    for (const [key, value] of Object.entries(node)) if (!AST_NOISE.has(key)) walkExpressions(value, visit);
  }
}

/** The operands of a chain of `&&` (a condition with no top-level `&&` is its own single operand). */
export const conjuncts = (node) => (node.t === 'and' ? [...conjuncts(node.l), ...conjuncts(node.r)] : [node]);

// ------------------------------------------------------------------------------------------------------------ evaluation
class Env {
  constructor(parent = null) {
    this.parent = parent;
    this.vars = new Map();
    this.funcs = new Map();
  }
  lookup(name) {
    for (let e = this; e; e = e.parent) if (e.vars.has(name)) return e.vars.get(name);
    return undefined;
  }
  lookupFunc(name) {
    for (let e = this; e; e = e.parent) if (e.funcs.has(name)) return e.funcs.get(name);
    return undefined;
  }
}

class Thunk {
  constructor(node, env) {
    this.node = node;
    this.env = env;
    this.done = false;
  }
}

const DEFAULT_DATABASE = '(default)';
const docKey = (pathVal) => {
  const [a, db, c, ...rest] = pathVal.segs;
  if (a !== 'databases' || db !== DEFAULT_DATABASE || c !== 'documents' || !rest.length)
    throw new RulesError(`not a document path: /${pathVal.segs.join('/')}`);
  return rest.join('/');
};

const RELATIONAL = {
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
};

/**
 * @param {string | object[]} text the rules, or their syntax tree (parseRules)
 * @param {{ absorbErrors?: boolean, lazy?: boolean }} [options]
 *   absorbErrors: (default) `true || error` and `error || true` are true, `false && error` and `error && false` are false, i.e. the
 *                 two operands are commutative with respect to errors, as in CEL, the language the rules language resembles. The
 *                 invitation flow of the live app depends on it (an invitee who is not a member makes `isAdminOf()` fail, and
 *                 the other side of the `||` decides), and so do list queries, whose unknown fields behave like errors. With
 *                 `false` the left operand is evaluated first and its error wins; every case of the table that differs between
 *                 the two (12 of 1504 for today's rules) is a "the emulator must confirm this" case.
 *   lazy:         `let` values and function arguments are evaluated when first used; otherwise when bound. No case differs.
 */
export function createRules(text, { absorbErrors = true, lazy = false } = {}) {
  const matches = typeof text === 'string' ? parseRules(text) : text; // a syntax tree from parseRules(), possibly mutated by a test

  // ---- one decision. With `probe`, every evaluated allow statement also reports the value of each of its top-level `&&` operands
  // on its own (true / false / 'error'): that is what shows which condition refused a request. The operands are evaluated a second
  // time, so the document access counts of a probed decision are inflated: do not use them.
  function decide(request, { probe = false } = {}) {
    const { db, auth = null, op, segments, data = null, time, after = null, query = null, limit = 10 } = request;
    const calls = [];
    const state = { db, after: after ?? db };

    const existing = op === 'list' ? null : (db.get(segments.join('/')) ?? null);
    const resource =
      op === 'list'
        ? { data: { [query.field]: query.value, ...query.also }, id: segments.at(-1) }
        : existing
          ? { data: deepClone(existing), id: segments.at(-1) }
          : null;
    const newResource = data === null || op === 'delete' ? null : { data, id: segments.at(-1) };
    const root = new Env();
    root.vars.set('request', {
      auth: auth ? { uid: auth.uid, token: { ...auth.token } } : null,
      time: new Ts(time),
      method: op,
      path: new PathVal(['databases', DEFAULT_DATABASE, 'documents', ...segments]),
      resource: newResource,
    });
    root.vars.set('resource', resource);

    const trace = [];
    const wanted = op === 'get' || op === 'list' ? ['read', op] : ['write', op];
    let allowed = false;
    let absorbed = 0; // how many times an error on one side of && / || was overruled by the other side

    // ---- evaluation of one expression
    function evalNode(node, env) {
      switch (node.t) {
        case 'lit':
          return node.v;
        case 'list':
          return node.items.map((item) => evalNode(item, env));
        case 'id': {
          const found = env.lookup(node.name);
          if (found === undefined) throw new RulesUnsupported(`unknown variable "${node.name}"`);
          return found instanceof Thunk ? force(found) : found;
        }
        case 'path':
          return new PathVal(
            node.segs.map((seg) => {
              const v = evalNode(seg, env);
              if (typeof v !== 'string') throw new RulesError('a path segment must be a string');
              return v;
            }),
          );
        case 'member': {
          const obj = evalNode(node.obj, env);
          if (!isMap(obj)) throw new RulesError(`cannot read .${node.name} of ${typeOf(obj)}`);
          if (!(node.name in obj)) throw new RulesError(`no field "${node.name}"`);
          return obj[node.name];
        }
        case 'index': {
          const obj = evalNode(node.obj, env);
          const idx = evalNode(node.idx, env);
          if (isMap(obj) && typeof idx === 'string') {
            if (!(idx in obj)) throw new RulesError(`no field "${idx}"`);
            return obj[idx];
          }
          if (Array.isArray(obj) && Number.isInteger(idx) && idx >= 0 && idx < obj.length) return obj[idx];
          throw new RulesError('bad index');
        }
        case 'un': {
          const v = evalNode(node.e, env);
          if (node.op === '!') {
            if (typeof v !== 'boolean') throw new RulesError('! needs a boolean');
            return !v;
          }
          if (typeof v !== 'number') throw new RulesError('- needs a number');
          return -v;
        }
        case 'and':
        case 'or':
          return evalLogic(node, env);
        case 'cond': {
          const c = evalNode(node.c, env);
          if (typeof c !== 'boolean') throw new RulesError('?: needs a boolean');
          return evalNode(c ? node.a : node.b, env);
        }
        case 'is': {
          const v = evalNode(node.e, env);
          const t = typeOf(v);
          switch (node.type) {
            case 'number':
              return t === 'int' || t === 'float';
            case 'bool':
            case 'int':
            case 'float':
            case 'string':
            case 'list':
            case 'map':
            case 'timestamp':
            case 'path':
            case 'null':
            case 'set':
              return t === node.type;
            default:
              throw new RulesUnsupported(`type check "is ${node.type}"`);
          }
        }
        case 'bin':
          return evalBinary(node, env);
        case 'call':
          return evalCall(node, env);
        default:
          throw new RulesUnsupported(`expression ${node.t}`);
      }
    }

    function force(thunk) {
      if (!thunk.done) {
        try {
          thunk.value = evalNode(thunk.node, thunk.env);
        } catch (error) {
          thunk.error = error;
        }
        thunk.done = true;
      }
      if (thunk.error) throw thunk.error;
      return thunk.value;
    }

    const bool = (v, what) => {
      if (typeof v !== 'boolean') throw new RulesError(`${what} needs a boolean, got ${typeOf(v)}`);
      return v;
    };

    function evalLogic(node, env) {
      const decisive = node.t === 'or'; // the value of an operand that settles the whole expression
      let left;
      let leftError = null;
      try {
        left = bool(evalNode(node.l, env), node.t === 'or' ? '||' : '&&');
      } catch (error) {
        if (!(error instanceof RulesError)) throw error;
        leftError = error;
      }
      if (!leftError && left === decisive) return decisive;
      if (leftError && !absorbErrors) throw leftError;
      let right;
      try {
        right = bool(evalNode(node.r, env), node.t === 'or' ? '||' : '&&');
      } catch (error) {
        if (!(error instanceof RulesError)) throw error;
        throw leftError ?? error;
      }
      if (leftError) {
        if (right === decisive) {
          absorbed++;
          return decisive;
        }
        throw leftError;
      }
      return right;
    }

    function evalBinary(node, env) {
      const a = evalNode(node.l, env);
      const b = evalNode(node.r, env);
      switch (node.op) {
        case '==':
          return deepEqual(a, b);
        case '!=':
          return !deepEqual(a, b);
        case 'in':
          if (Array.isArray(b)) return b.some((x) => deepEqual(x, a));
          if (b instanceof RSet) return b.items.some((x) => deepEqual(x, a));
          if (isMap(b)) {
            if (typeof a !== 'string') throw new RulesError('map keys are strings');
            return a in b;
          }
          throw new RulesError(`"in" needs a list, set or map, got ${typeOf(b)}`);
        case '<':
        case '<=':
        case '>':
        case '>=': {
          const x = a instanceof Ts ? a.ms : a;
          const y = b instanceof Ts ? b.ms : b;
          if (typeof x !== typeof y || !['number', 'string'].includes(typeof x))
            throw new RulesError(`cannot compare ${typeOf(a)} with ${typeOf(b)}`);
          return RELATIONAL[node.op](x, y);
        }
        case '+':
          if (typeof a === 'string' && typeof b === 'string') return a + b;
          if (typeof a === 'number' && typeof b === 'number') return a + b;
          if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
          throw new RulesError(`cannot add ${typeOf(a)} and ${typeOf(b)}`);
        case '-':
        case '*':
        case '/':
        case '%': {
          if (typeof a !== 'number' || typeof b !== 'number') throw new RulesError(`"${node.op}" needs numbers`);
          if ((node.op === '/' || node.op === '%') && b === 0) throw new RulesError('division by zero');
          return { '-': a - b, '*': a * b, '/': a / b, '%': a % b }[node.op];
        }
        default:
          throw new RulesUnsupported(`operator ${node.op}`);
      }
    }

    function document(pathVal, source) {
      const key = docKey(pathVal);
      calls.push(key);
      const doc = source.get(key);
      return { key, doc };
    }

    function evalCall(node, env) {
      const { callee } = node;
      // ---- methods: obj.name(args)
      if (callee.t === 'member') {
        const target = evalNode(callee.obj, env);
        const args = node.args.map((a) => evalNode(a, env));
        return callMethod(target, callee.name, args);
      }
      if (callee.t !== 'id') throw new RulesUnsupported('calling a computed value');
      const name = callee.name;
      // ---- user functions
      const fn = env.lookupFunc(name);
      if (fn) {
        if (fn.params.length !== node.args.length)
          throw new RulesUnsupported(`${name}() takes ${fn.params.length} arguments`);
        const local = new Env(fn.env);
        fn.params.forEach((param, i) => {
          local.vars.set(param, lazy ? new Thunk(node.args[i], env) : evalNode(node.args[i], env));
        });
        for (const l of fn.lets) local.vars.set(l.name, lazy ? new Thunk(l.expr, local) : evalNode(l.expr, local));
        return evalNode(fn.result, local);
      }
      // ---- built-ins
      const args = node.args.map((a) => evalNode(a, env));
      switch (name) {
        case 'get':
        case 'getAfter': {
          const { key, doc } = document(args[0], name === 'get' ? state.db : state.after);
          if (!doc) throw new RulesError(`${name}(): no document ${key}`);
          return { data: deepClone(doc), id: key.split('/').at(-1) };
        }
        case 'exists':
        case 'existsAfter':
          return !!document(args[0], name === 'exists' ? state.db : state.after).doc;
        case 'path':
          return new PathVal(String(args[0]).split('/').filter(Boolean));
        default:
          throw new RulesUnsupported(`function ${name}()`);
      }
    }

    const asSet = (v) => {
      if (v instanceof RSet) return v.items;
      if (Array.isArray(v)) return v;
      throw new RulesError(`expected a list or set, got ${typeOf(v)}`);
    };
    const contains = (items, x) => items.some((y) => deepEqual(x, y));

    // A method that exists for some other type is a type error at run time (deny); one that exists nowhere is something this
    // interpreter does not implement (a loud failure, never a silent deny).
    const METHODS = new Set([
      'get',
      'keys',
      'size',
      'diff',
      'affectedKeys',
      'addedKeys',
      'removedKeys',
      'changedKeys',
      'unchangedKeys',
      'hasOnly',
      'hasAll',
      'hasAny',
      'lower',
      'upper',
      'trim',
      'matches',
    ]);
    function unknownMethod(target, name) {
      if (METHODS.has(name)) throw new RulesError(`${name}() cannot be called on a ${typeOf(target)}`);
      throw new RulesUnsupported(`${typeOf(target)}.${name}()`);
    }

    function callMethod(target, name, args) {
      const arity = (n) => {
        if (args.length !== n) throw new RulesUnsupported(`${name}() takes ${n} arguments`);
      };
      if (isMap(target)) {
        switch (name) {
          case 'get':
            arity(2);
            if (typeof args[0] !== 'string') throw new RulesError('map keys are strings');
            return args[0] in target ? target[args[0]] : args[1];
          case 'keys':
            arity(0);
            return new RSet(Object.keys(target));
          case 'size':
            arity(0);
            return Object.keys(target).length;
          case 'diff':
            arity(1);
            if (!isMap(args[0])) throw new RulesError('diff() needs a map');
            return new MapDiff(target, args[0]);
          default:
            unknownMethod(target, name);
        }
      }
      if (target instanceof MapDiff) {
        const keys = new Set([...Object.keys(target.a), ...Object.keys(target.b)]);
        const kind = (k) =>
          !(k in target.b)
            ? 'added'
            : !(k in target.a)
              ? 'removed'
              : deepEqual(target.a[k], target.b[k])
                ? 'same'
                : 'changed';
        const pick = (pred) => new RSet([...keys].filter((k) => pred(kind(k))));
        switch (name) {
          case 'affectedKeys':
            return pick((x) => x !== 'same');
          case 'addedKeys':
            return pick((x) => x === 'added');
          case 'removedKeys':
            return pick((x) => x === 'removed');
          case 'changedKeys':
            return pick((x) => x === 'changed');
          case 'unchangedKeys':
            return pick((x) => x === 'same');
          default:
            unknownMethod(target, name);
        }
      }
      if (target instanceof RSet || Array.isArray(target)) {
        const items = target instanceof RSet ? target.items : target;
        switch (name) {
          case 'hasOnly':
            arity(1);
            return items.every((x) => contains(asSet(args[0]), x));
          case 'hasAll':
            arity(1);
            return asSet(args[0]).every((x) => contains(items, x));
          case 'hasAny':
            arity(1);
            return asSet(args[0]).some((x) => contains(items, x));
          case 'size':
            arity(0);
            return items.length;
          default:
            unknownMethod(target, name);
        }
      }
      if (typeof target === 'string') {
        switch (name) {
          case 'size':
            arity(0);
            return [...target].length;
          case 'lower':
            return target.toLowerCase();
          case 'upper':
            return target.toUpperCase();
          case 'trim':
            return target.trim();
          case 'matches':
            arity(1);
            return new RegExp(`^(?:${args[0]})$`).test(target);
          default:
            unknownMethod(target, name);
        }
      }
      if (target === null) throw new RulesError(`${name}() called on null`);
      unknownMethod(target, name);
    }

    // ---- walk the match blocks that apply to this path
    function visit(block, remaining, parentEnv) {
      const env = new Env(parentEnv);
      const rest = [...remaining];
      for (const part of block.pattern) {
        if (!rest.length) return;
        const seg = rest.shift();
        if (part.literal !== undefined) {
          if (part.literal !== seg) return;
        } else env.vars.set(part.variable, seg);
      }
      for (const fn of block.functions) env.funcs.set(fn.name, { ...fn, env });
      if (!rest.length) {
        for (const allow of block.allows) {
          if (!allow.methods.some((m) => wanted.includes(m))) continue;
          let outcome;
          try {
            outcome = bool(evalNode(allow.condition, env), 'allow');
          } catch (error) {
            if (!(error instanceof RulesError)) throw error;
            outcome = `error: ${error.message}`;
          }
          const entry = { id: allow.id, methods: allow.methods.join(','), outcome };
          if (probe)
            entry.conjuncts = conjuncts(allow.condition).map((operand) => {
              try {
                return bool(evalNode(operand, env), 'condition');
              } catch (error) {
                if (!(error instanceof RulesError)) throw error;
                return 'error';
              }
            });
          trace.push(entry);
          if (outcome === true) allowed = true;
        }
      }
      for (const inner of block.matches) visit(inner, rest, env);
    }

    // the first level is `match /databases/{database}/documents`
    for (const top of matches) visit(top, ['databases', DEFAULT_DATABASE, 'documents', ...segments], root);

    const distinct = new Set(calls).size;
    const overLimit = calls.length > limit;
    return {
      allowed: allowed && !overLimit,
      overLimit,
      calls: calls.length,
      distinctDocuments: distinct,
      absorbed,
      trace,
    };
  }

  return { decide, matches };
}

/** Applies an SDK `update()` payload (dotted field paths allowed) to a stored document. */
export function applyUpdate(existing, patch) {
  const next = deepClone(existing);
  for (const [key, value] of Object.entries(patch)) {
    const path = key.split('.');
    let node = next;
    for (const part of path.slice(0, -1)) {
      if (!isMap(node[part])) node[part] = {};
      node = node[part];
    }
    node[path.at(-1)] = deepClone(value);
  }
  return next;
}

export { deepClone };
