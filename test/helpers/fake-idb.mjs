// An in-memory stand-in for the part of IndexedDB that src/offscreen/cache.js uses, with honest
// transaction semantics:
//   - a transaction's requests run asynchronously, in order;
//   - requests can only be placed while the transaction is active: in the task that created it
//     (microtask continuations included) and inside a request's success/error callback;
//   - it commits by itself once it has no pending request and its callbacks have returned;
//   - readwrite transactions with overlapping scope run one at a time, in creation order; a
//     readonly transaction waits for every earlier overlapping readwrite one, and a readwrite one
//     waits for every earlier overlapping transaction of either mode;
//   - writes are private to the transaction until it commits; an aborted one leaves nothing;
//   - values are structured-cloned on put and on get (Blobs survive as Blobs, like in Chrome);
//   - a missing key reads as `undefined` (request.result === undefined), as in the real thing.
// Not modelled: indexes (cache.js creates one and never reads it), cursors, key ranges, durability.

const tick = () => new Promise((r) => setImmediate(r));
const wait = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : tick());

function domError(name, message) { const e = new Error(message || name); e.name = name; return e; }

class FakeRequest {
  constructor(tx) { this.transaction = tx || null; this.result = undefined; this.error = null; this.readyState = 'pending'; this.onsuccess = null; this.onerror = null; }
}

class FakeStoreHandle {
  constructor(tx, name) { this.tx = tx; this.name = name; }
  get(key) { return this.tx._place('get', this.name, key); }
  getAll() { return this.tx._place('getAll', this.name); }
  getAllKeys() { return this.tx._place('getAllKeys', this.name); }
  put(value) {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    const store = this.tx.db.stores.get(this.name);
    const clone = structuredClone(value); // cloned at the time of the call, like the real put()
    const key = clone[store.keyPath];
    if (key === undefined) throw domError('DataError', 'no key at keyPath ' + store.keyPath);
    return this.tx._place('put', this.name, { key, value: clone });
  }
  delete(key) { if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError'); return this.tx._place('delete', this.name, key); }
  clear() { if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError'); return this.tx._place('clear', this.name); }
  createIndex() { return {}; }
}

class FakeTransaction {
  constructor(factory, db, scope, mode) {
    this.factory = factory; this.db = db; this.scope = scope; this.mode = mode;
    this.id = ++factory.txCounter;
    this.queue = []; this.active = true; this.started = false; this.finished = false;
    this.oncomplete = null; this.onerror = null; this.onabort = null; this.error = null;
    this.work = null;
    factory._log({ ev: 'tx-created', tx: this.id, mode, scope: scope.join('+') });
    // the task that created it ends: no more requests from there, and it may be scheduled
    setImmediate(() => { this.active = false; this.db._schedule(); });
  }
  objectStore(name) {
    if (!this.scope.includes(name)) throw domError('NotFoundError', 'store not in scope: ' + name);
    return new FakeStoreHandle(this, name);
  }
  _place(op, storeName, arg) {
    if (this.finished) throw domError('TransactionInactiveError', 'transaction finished');
    if (!this.active) throw domError('TransactionInactiveError', 'transaction not active');
    const req = new FakeRequest(this);
    this.queue.push({ req, op, storeName, arg });
    return req;
  }
  _data(storeName) { return this.mode === 'readwrite' ? this.work.get(storeName) : this.db.stores.get(storeName).data; }
  _exec(item) {
    const data = this._data(item.storeName);
    switch (item.op) {
      case 'get': { const v = data.get(item.arg); return v === undefined ? undefined : structuredClone(v); }
      case 'getAll': return [...data.keys()].sort().map((k) => structuredClone(data.get(k)));
      case 'getAllKeys': return [...data.keys()].sort();
      case 'put': data.set(item.arg.key, item.arg.value); return item.arg.key;
      case 'delete': data.delete(item.arg); return undefined;
      case 'clear': data.clear(); return undefined;
      default: throw new Error('unknown op ' + item.op);
    }
  }
  async _run() {
    this.started = true;
    if (this.mode === 'readwrite') {
      this.work = new Map();
      for (const n of this.scope) this.work.set(n, new Map(this.db.stores.get(n).data));
    }
    this.factory._log({ ev: 'tx-start', tx: this.id });
    while (this.queue.length) {
      const item = this.queue.shift();
      await wait(this.factory.latency(item.op, item.storeName, item.arg, this));
      if (this.finished) return; // aborted or the database "crashed" meanwhile
      const key = item.op === 'put' ? item.arg.key : (item.op === 'get' || item.op === 'delete') ? item.arg : undefined;
      const failure = this.factory.failRequest(item.op, item.storeName, item.arg, this);
      if (failure) {
        item.req.error = failure; item.req.readyState = 'done';
        this.factory._log({ ev: 'req-error', tx: this.id, op: item.op, store: item.storeName, key, error: failure.name });
        let prevented = false;
        this.active = true;
        try { if (item.req.onerror) item.req.onerror({ target: item.req, preventDefault() { prevented = true; } }); } finally { this.active = false; }
        if (!prevented) { this._abort(failure); return; }
        continue;
      }
      item.req.result = this._exec(item); item.req.readyState = 'done';
      this.factory._log({ ev: 'req', tx: this.id, op: item.op, store: item.storeName, key });
      this.active = true;
      try { if (item.req.onsuccess) item.req.onsuccess({ target: item.req }); } catch (e) { this.active = false; this._abort(e); return; }
      this.active = false;
    }
    this._commit();
  }
  _commit() {
    if (this.finished) return;
    if (this.mode === 'readwrite') for (const n of this.scope) this.db.stores.get(n).data = this.work.get(n);
    this.finished = true;
    this.db.txs.splice(this.db.txs.indexOf(this), 1);
    this.factory._log({ ev: 'tx-commit', tx: this.id });
    try { if (this.oncomplete) this.oncomplete({ target: this }); } finally { this.db._schedule(); }
  }
  _abort(error) {
    if (this.finished) return;
    this.finished = true; this.error = error || null;
    this.db.txs.splice(this.db.txs.indexOf(this), 1);
    this.factory._log({ ev: 'tx-abort', tx: this.id, error: error && error.name });
    try { if (this.onerror && error) this.onerror({ target: this }); if (this.onabort) this.onabort({ target: this }); } finally { this.db._schedule(); }
  }
  abort() { this._abort(domError('AbortError')); }
}

class FakeDatabase {
  constructor(name) { this.name = name; this.version = 0; this.stores = new Map(); this.connections = new Set(); this.txs = []; }
  _schedule() {
    for (let i = 0; i < this.txs.length; i++) {
      const tx = this.txs[i];
      if (tx.started || tx.active) continue; // running, or its creating task has not ended yet
      let blocked = false;
      for (let j = 0; j < i && !blocked; j++) {
        const earlier = this.txs[j];
        const overlap = earlier.scope.some((n) => tx.scope.includes(n));
        if (overlap && (tx.mode === 'readwrite' || earlier.mode === 'readwrite')) blocked = true;
      }
      if (!blocked) tx._run();
    }
  }
}

class FakeConnection {
  constructor(factory, db) { this.factory = factory; this.db = db; this.closed = false; this.upgrading = false; this.onversionchange = null; this.onclose = null; db.connections.add(this); }
  get name() { return this.db.name; }
  get version() { return this.db.version; }
  get objectStoreNames() { const db = this.db; return { contains: (n) => db.stores.has(n), get length() { return db.stores.size; } }; }
  createObjectStore(name, { keyPath } = {}) {
    if (!this.upgrading) throw domError('InvalidStateError', 'not in an upgrade');
    this.db.stores.set(name, { keyPath, data: new Map() });
    return { createIndex() { return {}; } };
  }
  transaction(storeNames, mode = 'readonly') {
    if (this.closed) throw domError('InvalidStateError', 'the database connection is closing');
    const scope = Array.isArray(storeNames) ? storeNames.slice() : [storeNames];
    for (const n of scope) if (!this.db.stores.has(n)) throw domError('NotFoundError', 'no object store ' + n);
    const tx = new FakeTransaction(this.factory, this.db, scope, mode);
    this.db.txs.push(tx);
    return tx;
  }
  close() { this.closed = true; this.db.connections.delete(this); }
}

export class FakeIDBFactory {
  constructor() {
    this.databases = new Map();
    this.txCounter = 0;
    this.latency = () => 0;        // (op, storeName, arg, tx) => milliseconds the request takes
    this.failRequest = () => null; // (op, storeName, arg, tx) => Error to fail the request with, or null
    this.log = [];
    this.t0 = Date.now();
    this.logging = true;
  }
  _log(e) { if (this.logging) this.log.push({ at: Date.now() - this.t0, ...e }); }

  open(name, version) {
    const req = new FakeRequest(null);
    req.onupgradeneeded = null; req.onblocked = null;
    setImmediate(async () => {
      let db = this.databases.get(name);
      if (!db) { db = new FakeDatabase(name); this.databases.set(name, db); }
      const want = version === undefined ? (db.version || 1) : version;
      if (want < db.version) { req.error = domError('VersionError'); if (req.onerror) req.onerror({ target: req }); return; }
      const conn = new FakeConnection(this, db);
      if (want > db.version) {
        const others = [...db.connections].filter((c) => c !== conn);
        for (const c of others) if (c.onversionchange) c.onversionchange({ oldVersion: db.version, newVersion: want });
        if ([...db.connections].some((c) => c !== conn)) {
          if (req.onblocked) req.onblocked({ oldVersion: db.version, newVersion: want });
          while ([...db.connections].some((c) => c !== conn)) await wait(5); // stays pending until they close, like the real one
        }
        const oldVersion = db.version;
        conn.upgrading = true; req.result = conn;
        if (req.onupgradeneeded) req.onupgradeneeded({ oldVersion, newVersion: want, target: req });
        conn.upgrading = false; db.version = want;
      }
      req.result = conn; req.readyState = 'done';
      if (req.onsuccess) req.onsuccess({ target: req });
    });
    return req;
  }

  // ---- inspection helpers for the experiments (not part of the IndexedDB surface) ----
  keys(dbName, storeName) { const db = this.databases.get(dbName); const s = db && db.stores.get(storeName); return s ? [...s.data.keys()].sort() : []; }
  peek(dbName, storeName, key) { const db = this.databases.get(dbName); const s = db && db.stores.get(storeName); return s ? s.data.get(key) : undefined; }
  pending(dbName) { const db = this.databases.get(dbName); return db ? db.txs.length : 0; }
  /** Wait until no transaction is pending or running. */
  async idle(dbName = 'vrx-cache') { for (let i = 0; i < 2000; i++) { await wait(2); if (this.pending(dbName) === 0) { await tick(); if (this.pending(dbName) === 0) return; } } throw new Error('fake IndexedDB did not go idle'); }
  /** The process dies: whatever has not committed is lost, without a callback. */
  crash(dbName = 'vrx-cache') { const db = this.databases.get(dbName); if (!db) return; for (const tx of db.txs.splice(0)) tx.finished = true; for (const c of [...db.connections]) c.close(); }
  opsSince(mark, filter = () => true) { return this.log.slice(mark).filter((e) => e.ev === 'req' && filter(e)); }
}
