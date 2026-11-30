// A small in-memory Firestore for server tests: the part of the Admin SDK this code uses, plus the rules of the real service that decide
// whether the code is CORRECT, not just whether it runs:
//
//   * a transaction must do all its reads before its first write (the real SDK throws otherwise);
//   * a transaction is atomic, and it is RETRIED when something it read was changed by a concurrent commit (the real service does the
//     same through locking and aborts), so "two requests race for the last free slot" can be tested for real;
//   * `undefined` is not a Firestore value (admin.js keeps the SDK default of refusing it);
//   * create() fails when the document exists, update() when it does not;
//   * at most 500 writes per transaction or batch, and documents under 1 MiB;
//   * count() aggregations, and queries with ==, range, in and array-contains filters, orderBy and limit.
//
// It is a model, not the real thing, and nothing has compared it with the real engine yet: no test of this folder has run on the
// Firestore emulator or on a real project (docs/HANDOFF.md, "First actions", step 3, plans that suite). Nothing here touches the network.
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

const MAX_WRITES = 500;
const MAX_DOC_BYTES = 1_048_576;
const tick = () => new Promise((resolve) => setImmediate(resolve)); // lets concurrent transactions interleave, as they do for real

const isPlain = (v) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

function isServerTimestamp(value) {
  try {
    return value.isEqual(FieldValue.serverTimestamp());
  } catch {
    return false;
  }
}

/** Deep copy that rejects what Firestore rejects. FieldValue.serverTimestamp() becomes a Timestamp at write time. */
function cloneValue(value, path, now) {
  if (value === undefined)
    throw new Error(
      `Cannot use "undefined" as a Firestore value (found in field "${path}"). The server keeps this check on.`,
    );
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (value instanceof Timestamp) return value;
  if (value instanceof Date) return Timestamp.fromDate(value);
  if (value instanceof FieldValue) {
    if (isServerTimestamp(value)) return Timestamp.fromMillis(now());
    throw new Error(`This fake supports only FieldValue.serverTimestamp() (found in field "${path}").`);
  }
  if (Array.isArray(value)) {
    if (value.some(Array.isArray)) throw new Error(`Nested arrays are not supported (field "${path}").`);
    return value.map((v, i) => cloneValue(v, `${path}[${i}]`, now));
  }
  if (isPlain(value))
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, cloneValue(v, path ? `${path}.${k}` : k, now)]),
    );
  throw new Error(`Unsupported value in field "${path}": ${value?.constructor?.name ?? typeof value}`);
}

const sizeOf = (data) =>
  Buffer.byteLength(JSON.stringify(data, (_k, v) => (v instanceof Timestamp ? v.toMillis() : v)));

function getField(data, field) {
  let cur = data;
  for (const part of String(field).split('.')) {
    if (cur === null || typeof cur !== 'object' || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setField(data, field, value) {
  const parts = String(field).split('.');
  let cur = data;
  for (const part of parts.slice(0, -1)) {
    if (!isPlain(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  cur[parts.at(-1)] = value;
}

// Firestore compares values only within the same type. Anything else never matches a range filter.
const kind = (v) =>
  v instanceof Timestamp ? 'time' : typeof v === 'number' ? 'number' : typeof v === 'string' ? 'string' : null;
const scalar = (v) => (v instanceof Timestamp ? v.toMillis() : v);
const same = (a, b) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
const normalize = (v) =>
  v instanceof Timestamp
    ? { __t: v.toMillis() }
    : Array.isArray(v)
      ? v.map(normalize)
      : isPlain(v)
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x)]))
        : v;

function passes(data, { field, op, value }) {
  const actual = getField(data, field);
  if (actual === undefined) return false;
  switch (op) {
    case '==':
      return same(actual, value);
    case '!=':
      return !same(actual, value);
    case 'in':
      return value.some((v) => same(actual, v));
    case 'not-in':
      return !value.some((v) => same(actual, v));
    case 'array-contains':
      return Array.isArray(actual) && actual.some((v) => same(v, value));
    case 'array-contains-any':
      return Array.isArray(actual) && actual.some((v) => value.some((w) => same(v, w)));
    case '<':
    case '<=':
    case '>':
    case '>=': {
      if (kind(actual) === null || kind(actual) !== kind(value)) return false;
      const [a, b] = [scalar(actual), scalar(value)];
      return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
    }
    default:
      throw new Error(`Unsupported filter operator: ${op}`);
  }
}

class Snapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data;
  }
  data() {
    return this._data === undefined ? undefined : cloneValue(this._data, '', () => 0);
  }
}

class QuerySnapshot {
  constructor(docs) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
  forEach(fn) {
    this.docs.forEach(fn);
  }
}

export class FakeQuery {
  constructor(store, path, filters = [], orders = [], max = null) {
    Object.assign(this, { store, path, filters, orders, max });
  }
  where(field, op, value) {
    return new FakeQuery(this.store, this.path, [...this.filters, { field, op, value }], this.orders, this.max);
  }
  orderBy(field, direction = 'asc') {
    return new FakeQuery(this.store, this.path, this.filters, [...this.orders, { field, direction }], this.max);
  }
  limit(n) {
    return new FakeQuery(this.store, this.path, this.filters, this.orders, n);
  }
  /** Synchronous evaluation: the matching documents as [path, data] pairs, ordered and limited. */
  run() {
    const depth = this.path.split('/').length + 1;
    let hits = [...this.store.docs].filter(
      ([p, data]) =>
        p.startsWith(`${this.path}/`) &&
        p.split('/').length === depth &&
        this.filters.every((f) => passes(data, f)) &&
        this.orders.every((o) => getField(data, o.field) !== undefined),
    );
    for (const { field, direction } of [...this.orders].reverse()) {
      hits.sort(([, a], [, b]) => {
        const [x, y] = [scalar(getField(a, field)), scalar(getField(b, field))];
        return (x < y ? -1 : x > y ? 1 : 0) * (direction === 'desc' ? -1 : 1);
      });
    }
    if (this.max !== null) hits = hits.slice(0, this.max);
    return new QuerySnapshot(hits.map(([p, data]) => new Snapshot(new FakeDoc(this.store, p), data)));
  }
  async get() {
    return this.run();
  }
  count() {
    return new FakeAggregate(this);
  }
}

class FakeAggregate {
  constructor(query) {
    this.query = query;
  }
  run() {
    const { size } = this.query.run();
    return { data: () => ({ count: size }) };
  }
  async get() {
    return this.run();
  }
}

export class FakeCollection extends FakeQuery {
  constructor(store, path) {
    super(store, path);
  }
  get id() {
    return this.path.split('/').at(-1);
  }
  doc(id) {
    return new FakeDoc(this.store, `${this.path}/${id ?? this.store.autoId()}`);
  }
  async add(data) {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }
}

export class FakeDoc {
  constructor(store, path) {
    this.store = store;
    this.path = path;
    this.id = path.split('/').at(-1);
    if (path.split('/').length % 2 !== 0) throw new Error(`Not a document path: ${path}`);
  }
  get parent() {
    return new FakeCollection(this.store, this.path.split('/').slice(0, -1).join('/'));
  }
  collection(name) {
    return new FakeCollection(this.store, `${this.path}/${name}`);
  }
  read() {
    return new Snapshot(this, this.store.docs.get(this.path));
  }
  async get() {
    return this.read();
  }
  set(data, options) {
    return this.store.apply([{ op: 'set', path: this.path, data, options }]);
  }
  create(data) {
    return this.store.apply([{ op: 'create', path: this.path, data }]);
  }
  update(data) {
    return this.store.apply([{ op: 'update', path: this.path, data }]);
  }
  delete() {
    return this.store.apply([{ op: 'delete', path: this.path }]);
  }
}

class Writer {
  constructor(store) {
    this.store = store;
    this.writes = [];
  }
  #stage(write) {
    if (this.writes.length >= MAX_WRITES)
      throw new Error(`At most ${MAX_WRITES} writes are allowed in one transaction or batch.`);
    this.writes.push(write);
    return this;
  }
  set(ref, data, options) {
    this.store.validate(data);
    return this.#stage({ op: 'set', path: ref.path, data, options });
  }
  create(ref, data) {
    this.store.validate(data);
    return this.#stage({ op: 'create', path: ref.path, data });
  }
  update(ref, data) {
    this.store.validate(data);
    return this.#stage({ op: 'update', path: ref.path, data });
  }
  delete(ref) {
    return this.#stage({ op: 'delete', path: ref.path });
  }
}

class FakeBatch extends Writer {
  async commit() {
    await this.store.apply(this.writes);
    this.writes = [];
  }
}

class FakeTransaction extends Writer {
  constructor(store) {
    super(store);
    this.docReads = new Map(); // path -> version seen
    this.queryReads = []; // { query, signature }
  }
  async get(target) {
    if (this.writes.length)
      throw new Error('Firestore transactions require all reads to be executed before all writes.');
    await tick();
    if (target instanceof FakeDoc) {
      this.docReads.set(target.path, this.store.version(target.path));
      return target.read();
    }
    const query = target instanceof FakeAggregate ? target.query : target;
    if (!(query instanceof FakeQuery)) throw new Error('Unsupported transaction read.');
    if (this.store.protectQueryRanges) this.queryReads.push({ query, signature: this.store.signature(query) });
    return target.run();
  }
  async getAll(...refs) {
    return Promise.all(refs.map((ref) => this.get(ref)));
  }
  /** True when something this transaction read was changed by a commit that happened meanwhile. */
  conflicted() {
    for (const [path, version] of this.docReads) if (this.store.version(path) !== version) return true;
    return this.queryReads.some(({ query, signature }) => this.store.signature(query) !== signature);
  }
}

export class FakeFirestore {
  // protectQueryRanges: is a transaction that READ a query invalidated when a document that would join its result is inserted meanwhile
  // (a "phantom")? Google documents serializable isolation for Firestore transactions, which implies yes, and that is the default here.
  // Nobody has checked it against a real project, so code that depends on it must carry a second protection on a document, and a test
  // runs that code with this switched off: then only the DOCUMENTS a transaction read are protected (the weakest reading of the docs).
  constructor({ now = () => Date.now(), protectQueryRanges = true } = {}) {
    this.docs = new Map(); // path -> data (plain values and Timestamps). Tests may read and seed it directly.
    this.versions = new Map(); // path -> number, bumped by every write
    this.now = now;
    this.protectQueryRanges = protectQueryRanges;
    this.failWrites = false;
    this.seq = 0;
    this.stats = { transactions: 0, retries: 0, commits: 0 };
  }
  autoId() {
    return `auto${String((this.seq += 1)).padStart(16, '0')}`;
  }
  collection(name) {
    return new FakeCollection(this, name);
  }
  doc(path) {
    return new FakeDoc(this, path);
  }
  batch() {
    return new FakeBatch(this);
  }
  version(path) {
    return this.versions.get(path) ?? 0;
  }
  signature(query) {
    return JSON.stringify(query.run().docs.map((d) => [d.ref.path, this.version(d.ref.path)]));
  }
  validate(data) {
    const copy = cloneValue(data, '', this.now);
    if (sizeOf(copy) > MAX_DOC_BYTES) throw new Error('A Firestore document must be smaller than 1 MiB.');
  }
  async apply(writes) {
    await tick();
    this.applySync(writes);
  }
  /** Applies a list of writes atomically (all of them or none) with no await in it, so nothing can interleave. */
  applySync(writes) {
    // failWrites: true refuses every write; a RegExp refuses only commits that touch a matching path (e.g. /^auditLogs\//).
    const refused =
      this.failWrites instanceof RegExp ? writes.some((w) => this.failWrites.test(w.path)) : Boolean(this.failWrites);
    if (refused) throw new Error('write refused (test)');
    if (writes.length > MAX_WRITES)
      throw new Error(`At most ${MAX_WRITES} writes are allowed in one transaction or batch.`);
    const next = new Map();
    const view = (path) => (next.has(path) ? next.get(path) : this.docs.get(path));
    for (const { op, path, data, options } of writes) {
      const current = view(path);
      if (op === 'create') {
        if (current !== undefined)
          throw Object.assign(new Error(`6 ALREADY_EXISTS: Document already exists: ${path}`), { code: 6 });
        next.set(path, cloneValue(data, '', this.now));
      } else if (op === 'update') {
        if (current === undefined)
          throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${path}`), { code: 5 });
        const merged = structuredCloneKeepingTimestamps(current);
        for (const [field, value] of Object.entries(data)) setField(merged, field, cloneValue(value, field, this.now));
        next.set(path, merged);
      } else if (op === 'set') {
        const fresh = cloneValue(data, '', this.now);
        next.set(path, options?.merge && current !== undefined ? { ...current, ...fresh } : fresh);
      } else if (op === 'delete') next.set(path, undefined);
      else throw new Error(`Unknown write: ${op}`);
    }
    for (const [path, value] of next) {
      if (value === undefined) this.docs.delete(path);
      else {
        if (sizeOf(value) > MAX_DOC_BYTES) throw new Error('A Firestore document must be smaller than 1 MiB.');
        this.docs.set(path, value);
      }
      this.versions.set(path, this.version(path) + 1);
    }
    this.stats.commits += 1;
  }
  async runTransaction(update, { maxAttempts = 5 } = {}) {
    this.stats.transactions += 1;
    for (let attempt = 1; ; attempt += 1) {
      const tx = new FakeTransaction(this);
      const result = await update(tx); // an error thrown here aborts the transaction: nothing is written and nothing is retried
      await tick();
      if (!tx.conflicted()) {
        this.applySync(tx.writes); // no await between the conflict check and the commit
        return result;
      }
      if (attempt >= maxAttempts)
        throw Object.assign(new Error('10 ABORTED: Too much contention on these documents.'), { code: 10 });
      this.stats.retries += 1;
    }
  }
  /** Compatibility with the first, smaller fake: every document of a collection as { path, ...data }. */
  list(collection) {
    return [...this.docs].filter(([p]) => p.startsWith(`${collection}/`)).map(([path, data]) => ({ path, ...data }));
  }
}

function structuredCloneKeepingTimestamps(value) {
  return cloneValue(value, '', () => 0);
}
