// IndexedDB cache for decoded mixtures and processed instrumentals, so revisiting a video
// (or reloading the page) does not repeat capture or separation. Values are Int16 PCM.
//
// Two object stores: `tracks` holds the audio records (hundreds of megabytes each), `meta` holds
// one small { key, bytes, updatedAt, ... } per track. Eviction and stats read `meta` only; reading
// the audio records just to sum their sizes pulled the whole cache into memory after every save.
//
// The PCM arrays are stored as Blobs. Chrome refuses to serialize an IndexedDB value above about
// 127 MB, which the mixture of any video longer than some twelve minutes exceeds, so those saves
// failed -- quietly, after copying the whole track -- every time. Blobs are stored by reference.
//
// Keys are `<version>|<videoId>|mix` and `<version>|<videoId>|<modelId>|<quality>`: a video has
// one mixture and one instrumental per model and quality. Eviction goes by video, never by
// record (see evict()).
const DB_NAME = 'vrx-cache';
const DB_VERSION = 2;
const STORE = 'tracks';
const META = 'meta';

import { dlog } from './dlog.js';

/** (debug log) a key without its version prefix: "videoId|mix", "videoId|model|quality" */
const shortKey = (key) => (typeof key === 'string' ? key.split('|').slice(1).join('|') : String(key));

/** The video a cache key belongs to. */
export function videoOfKey(key) { return typeof key === 'string' ? key.split('|')[1] || key : String(key); }

export class TrackCache {
  constructor({ limitBytes = 2 * 1024 * 1024 * 1024 } = {}) {
    this.limitBytes = limitBytes;
    this.dbPromise = null;
    // Bumped by clear(). A save carries the epoch of the cache it was made for and is refused
    // once that is no longer the current one: what was cleared stays cleared, even though the
    // engine session that held the audio was still half-way through writing it out.
    this.epoch = 0;
  }

  open() {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'key' });
          store.createIndex('updatedAt', 'updatedAt');
        }
        if (!db.objectStoreNames.contains(META)) {
          const meta = db.createObjectStore(META, { keyPath: 'key' });
          meta.createIndex('updatedAt', 'updatedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('cache database is open elsewhere'));
    });
    this.dbPromise.catch(() => { this.dbPromise = null; }); // a failed open is retried next time
    return this.dbPromise;
  }

  /**
   * Runs fn(tx) in one transaction over `stores`; resolves once the transaction completes, with
   * the result of the request fn returned (undefined when the key was not there), or with fn's
   * own return value when that is not a request. `guard`, when given, is asked just before the
   * transaction is created -- after the wait for the database -- and a false answer aborts.
   */
  async _tx(mode, stores, fn, guard) {
    const db = await this.open();
    if (guard && !guard()) throw Object.assign(new Error('the cache was cleared meanwhile'), { cleared: true });
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result;
      try { result = fn(tx); } catch (e) { reject(e); return; }
      // a request's result, also when that is undefined: handing back the request object itself
      // for a missing key made "not cached" look like a record to anything that only tested for one
      const isRequest = !!result && typeof result === 'object' && 'result' in result;
      tx.oncomplete = () => resolve(isRequest ? result.result : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
    });
  }

  async load(key) {
    const t0 = Date.now();
    try {
      const record = await this._tx('readonly', [STORE], (tx) => tx.objectStore(STORE).get(key));
      if (!record) { dlog('cache', 'read: nothing saved', { key: shortKey(key), ms: Date.now() - t0 }, videoOfKey(key)); return null; }
      for (const [k, v] of Object.entries(record)) if (v instanceof Blob) record[k] = await v.arrayBuffer();
      dlog('cache', 'read: found', { key: shortKey(key), ms: Date.now() - t0, megabytes: Math.round((record.bytes || 0) / 1e6), complete: record.complete }, videoOfKey(key));
      return record;
    } catch (e) { console.warn('[VocalRemover] cache load failed', e); return null; }
  }

  async touch(key) {
    try {
      await this._tx('readwrite', [META], (tx) => {
        const meta = tx.objectStore(META);
        const r = meta.get(key);
        r.onsuccess = () => { if (r.result) { r.result.updatedAt = Date.now(); meta.put(r.result); } };
      });
    } catch (e) { /* ignore */ }
  }

  /**
   * record: plain object with ArrayBuffer or Blob fields; `bytes` must be set by the caller.
   * epoch: the cache epoch the record was made for (see the constructor); omitted means now.
   */
  async save(record, epoch = this.epoch) {
    if (epoch !== this.epoch) { dlog('cache', 'write refused: the cache was cleared after this audio was made', { key: shortKey(record.key) }, record.videoId); return false; }
    record.updatedAt = Date.now();
    try {
      const stored = {};
      for (const [k, v] of Object.entries(record)) stored[k] = v instanceof ArrayBuffer ? new Blob([v]) : v;
      await this._tx('readwrite', [STORE, META], (tx) => {
        tx.objectStore(STORE).put(stored);
        tx.objectStore(META).put({ key: record.key, bytes: record.bytes || 0, updatedAt: record.updatedAt, videoId: record.videoId, kind: record.kind, complete: !!record.complete });
      }, () => epoch === this.epoch);
      await this.evict(this.limitBytes, record.videoId || videoOfKey(record.key));
      dlog('cache', 'written', { key: shortKey(record.key), ms: Date.now() - record.updatedAt, megabytes: Math.round((record.bytes || 0) / 1e6), complete: record.complete }, record.videoId);
      return true;
    } catch (e) {
      if (e && e.cleared) dlog('cache', 'write refused: the cache was cleared meanwhile', { key: shortKey(record.key) }, record.videoId);
      else console.warn('[VocalRemover] cache save failed', e);
      return false;
    }
  }

  /**
   * Makes room by dropping whole videos, least recently used first. Going by record instead took
   * a video's mixture before its instrumental every time (the mixture is always the older of the
   * two by a moment). What was left said "from cache" while the whole audio was fetched again,
   * and had nothing to compare its silent passages with.
   */
  async evict(limitBytes = this.limitBytes, keepVideo = null) {
    const metas = (await this._tx('readonly', [META], (tx) => tx.objectStore(META).getAll())) || [];
    let total = 0;
    const videos = new Map(); // videoId -> { id, keys, bytes, updatedAt (its most recent record) }
    for (const m of metas) {
      total += m.bytes || 0;
      const id = m.videoId || videoOfKey(m.key);
      let v = videos.get(id);
      if (!v) { v = { id, keys: [], bytes: 0, updatedAt: 0 }; videos.set(id, v); }
      v.keys.push(m.key); v.bytes += m.bytes || 0; v.updatedAt = Math.max(v.updatedAt, m.updatedAt || 0);
    }
    if (total <= limitBytes) return;
    const oldestFirst = [...videos.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const v of oldestFirst) {
      if (total <= limitBytes) break;
      if (v.id === keepVideo) continue; // the video just saved stays, even if it alone is over the limit
      dlog('cache', 'over the size limit: the least recently used video is dropped', { megabytes: Math.round(v.bytes / 1e6), records: v.keys.length, totalMegabytes: Math.round(total / 1e6) }, v.id);
      await this._deleteAll(v.keys);
      total -= v.bytes;
    }
  }

  _delete(key) { return this._deleteAll([key]); }

  _deleteAll(keys) {
    return this._tx('readwrite', [STORE, META], (tx) => { for (const key of keys) { tx.objectStore(STORE).delete(key); tx.objectStore(META).delete(key); } });
  }

  /** Delete every record whose key does not start with the current version prefix. */
  async purgeOtherVersions(prefix) {
    try {
      const all = await this._tx('readonly', [STORE], (tx) => tx.objectStore(STORE).getAllKeys());
      const stale = (all || []).filter((k) => typeof k === 'string' && !k.startsWith(prefix));
      for (const k of stale) await this._delete(k);
      if (stale.length) console.info('[VocalRemover] dropped', stale.length, 'cached tracks from an older version');
    } catch (e) { /* ignore */ }
  }

  /**
   * Empties the cache. Saves made for the cache as it was are refused from this moment on; one
   * whose transaction already exists runs first and is wiped by this one.
   */
  async clear() {
    this.epoch++;
    const t0 = Date.now();
    try {
      await this._tx('readwrite', [STORE, META], (tx) => { tx.objectStore(STORE).clear(); tx.objectStore(META).clear(); });
      dlog('cache', 'emptied', { ms: Date.now() - t0, generation: this.epoch });
      return true;
    } catch (e) { console.warn('[VocalRemover] cache clear failed', e); return false; }
  }

  /** Is a finished instrumental saved under this key? Read from the small `meta` store only. */
  async hasComplete(key) {
    try {
      const m = await this._tx('readonly', [META], (tx) => tx.objectStore(META).get(key));
      return !!(m && m.complete);
    } catch (e) { return false; }
  }

  async stats() {
    try {
      const metas = (await this._tx('readonly', [META], (tx) => tx.objectStore(META).getAll())) || [];
      let bytes = 0; for (const m of metas) bytes += m.bytes || 0;
      return { count: metas.length, bytes };
    } catch (e) { return { count: 0, bytes: 0 }; }
  }
}
