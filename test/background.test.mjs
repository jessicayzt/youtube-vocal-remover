// The service worker (src/background.js) against a stand-in for the chrome APIs it uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');

/** One browser session: what survives a restart of the worker lives here. */
function browser() {
  // disk: what the cache's index holds (key -> record), or null when the cache database does not exist
  return { offscreen: false, session: {}, toEngine: [], logged: [], engineAnswers: {}, removedTabs: [], deletedDatabases: [], nextTabId: 100, disk: null, dbOpens: 0, dbOpen: 0 };
}
/** Start (or restart) the worker in that browser. */
function startWorker(b) {
  const listeners = { message: [], tabRemoved: [] };
  const chrome = {
    runtime: {
      getURL: (p) => 'chrome-extension://test/' + p,
      getContexts: async () => (b.offscreen ? [{}] : []),
      onMessage: { addListener: (f) => listeners.message.push(f) },
      onInstalled: { addListener() {} },
      // the worker's own debug-log lines go to the engine too; kept apart from what it asks of it
      sendMessage: async (m) => { if (m && m.type === 'engine-log') { b.logged.push(...m.entries); return undefined; } b.toEngine.push(m); return b.engineAnswers[m.type]; },
    },
    offscreen: { createDocument: async () => { b.offscreen = true; }, closeDocument: async () => { b.offscreen = false; } },
    tabs: {
      create: async () => ({ id: b.nextTabId++ }), update: async () => {},
      remove: async (id) => { b.removedTabs.push(id); },
      onRemoved: { addListener: (f) => listeners.tabRemoved.push(f) },
    },
    storage: {
      session: { get: async (k) => ({ [k]: b.session[k] === undefined ? undefined : structuredClone(b.session[k]) }), set: async (o) => { for (const k of Object.keys(o)) b.session[k] = structuredClone(o[k]); } },
      local: { get: async () => ({ settings: {} }), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };
  const indexedDB = {
    deleteDatabase(name) { const req = {}; setTimeout(() => { b.deletedDatabases.push(name); if (req.onsuccess) req.onsuccess(); }, 0); return req; },
    // the cache database as the engine leaves it: an index store `meta`, read here without an engine
    databases: async () => (b.disk ? [{ name: 'vrx-cache', version: 2 }] : []),
    open(name) {
      b.dbOpens++;
      const req = {};
      setTimeout(() => {
        if (!b.disk) { // opening a database that does not exist would create it: the worker has to back out
          let aborted = false;
          req.transaction = { abort() { aborted = true; } };
          if (req.onupgradeneeded) req.onupgradeneeded();
          if (aborted) { if (req.onerror) req.onerror(); return; }
          b.disk = {}; // (it did not back out: an empty database now exists)
        }
        b.dbOpen++;
        req.result = {
          objectStoreNames: { contains: (s) => s === 'meta' },
          close() { b.dbOpen--; },
          transaction: () => ({ objectStore: () => ({ get(key) { const g = {}; setTimeout(() => { g.result = b.disk[key]; if (g.onsuccess) g.onsuccess(); }, 0); return g; } }) }),
        };
        if (req.onsuccess) req.onsuccess();
      }, 0);
      return req;
    },
  };
  vm.runInContext(SRC, vm.createContext({ chrome, indexedDB, console, setTimeout, Promise, structuredClone, Object, Number, String }));
  // answers are made in the worker's own realm: copied, so they compare as plain objects here
  const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const send = (msg, sender = {}) => new Promise((resolve) => { const done = (v) => resolve(plain(v)); for (const f of listeners.message) if (f(msg, sender, done) === true) return; resolve(undefined); });
  const closeTab = async (id) => { for (const f of listeners.tabRemoved) f(id); await new Promise((r) => setTimeout(r, 5)); };
  return { send, closeTab };
}

// The button used to reach the engine over the page's session port, where it emptied the disk
// and nothing else, and reached nothing at all without a running session.
test('Clear cache asks a running engine to let go of everything it holds', async () => {
  const b = browser();
  b.offscreen = true;
  b.engineAnswers['engine-clear-cache'] = { ok: true, videos: 2 };
  const w = startWorker(b);
  assert.deepEqual(await w.send({ type: 'clear-cache' }), { ok: true, videos: 2 });
  assert.deepEqual(b.toEngine.map((m) => m.type), ['engine-clear-cache']);
  assert.deepEqual(b.deletedDatabases, [], 'the engine empties its own database');
});

test('with no engine running, Clear cache deletes the database itself and starts no engine for it', async () => {
  const b = browser();
  const w = startWorker(b);
  assert.deepEqual(await w.send({ type: 'clear-cache' }), { ok: true, videos: 0 });
  assert.deepEqual(b.deletedDatabases, ['vrx-cache']);
  assert.deepEqual(b.toEngine, []);
  assert.equal(b.offscreen, false);
});

test('an engine that does not answer is reported, not taken for success', async () => {
  const b = browser();
  b.offscreen = true; // exists, but says nothing
  const w = startWorker(b);
  const res = await w.send({ type: 'clear-cache' });
  assert.equal(res.ok, false);
});

test('whether a finished track is at hand is asked of a running engine, and no engine is started for it', async () => {
  const b = browser();
  const w = startWorker(b);
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'v', modelId: 'inst_hq_5', quality: 'high' }), { ready: false, where: null });
  assert.equal(b.offscreen, false, 'no engine is started just to answer');
  b.offscreen = true;
  b.engineAnswers['engine-track-status'] = { ready: true, where: 'memory' };
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'v', modelId: 'inst_hq_5', quality: 'high' }), { ready: true, where: 'memory' });
  assert.deepEqual(JSON.parse(JSON.stringify(b.toEngine.pop())), { type: 'engine-track-status', videoId: 'v', modelId: 'inst_hq_5', quality: 'high' });
});

// The worker is shut down after half a minute of idleness. What it remembered in a variable was
// gone when it came back, and the helper tab of a YouTube tab closed later stayed open.
test('a helper tab is closed with the tab that opened it, also after the worker has been restarted', async () => {
  const b = browser();
  let w = startWorker(b);
  const res = await w.send({ type: 'open-helper', url: 'https://www.youtube.com/watch?v=x#vrx-helper' }, { tab: { id: 7, index: 2, windowId: 1 } });
  assert.deepEqual(res, { ok: true, tabId: 100 });
  w = startWorker(b); // idle for a while: a new worker, with no memory of its own
  await w.closeTab(7);
  assert.deepEqual(b.removedTabs, [100], 'the helper went with its opener');
  assert.deepEqual(JSON.parse(JSON.stringify(b.session.helperTabs)), {}, 'and is forgotten');
});

test('a helper that closes itself is forgotten, and closing its opener later closes nothing', async () => {
  const b = browser();
  const w = startWorker(b);
  await w.send({ type: 'open-helper', url: 'u' }, { tab: { id: 7, index: 0, windowId: 1 } });
  await w.closeTab(100); // the helper finished and closed
  await w.closeTab(7);
  assert.deepEqual(b.removedTabs, []);
  await w.send({ type: 'open-helper', url: 'u' }, { tab: { id: 8, index: 0, windowId: 1 } });
  assert.deepEqual(await w.send({ type: 'close-helper', tabId: 101 }), { ok: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(JSON.parse(JSON.stringify(b.session.helperTabs)), {});
});

test('what the worker does about Clear cache is noted for the debug log, which the engine keeps', async () => {
  const b = browser();
  b.offscreen = true;
  b.engineAnswers['engine-clear-cache'] = { ok: true, videos: 1 };
  const w = startWorker(b);
  await w.send({ type: 'clear-cache' });
  const said = b.logged.map((e) => e.m);
  assert.deepEqual(said, ['Clear cache: passed to the engine', 'Clear cache: the engine answered']);
  assert.ok(b.logged.every((e) => e.s === 'worker' && Number.isFinite(e.t) && /^w/.test(e.o)));
  assert.deepEqual(b.logged.map((e) => e.n), [1, 2], 'numbered within this run of the worker');
  assert.deepEqual(JSON.parse(JSON.stringify(b.logged[1].d)), { ok: true, videos: 1 });
});

// From a debug log: after the extension was reloaded, a video whose finished track was on disk
// was told "not at hand" (no engine was running to ask), and waited for eight seconds of buffered
// video like one that had to be fetched and processed from scratch.
test('with no engine running, a finished track on disk is found in the cache index', async () => {
  const b = browser();
  b.disk = {
    'v8|vidDONE|inst_hq_5|high': { key: 'v8|vidDONE|inst_hq_5|high', complete: true },
    'v8|vidHALF|inst_hq_5|high': { key: 'v8|vidHALF|inst_hq_5|high', complete: false },
  };
  const w = startWorker(b);
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'vidDONE', modelId: 'inst_hq_5', quality: 'high' }), { ready: true, where: 'disk' });
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'vidHALF', modelId: 'inst_hq_5', quality: 'high' }), { ready: false, where: null }, 'half a track still has to be fetched and processed');
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'vidDONE', modelId: 'inst_hq_3', quality: 'high' }), { ready: false, where: null }, 'another model is another track');
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'vidNONE', modelId: 'inst_hq_5', quality: 'high' }), { ready: false, where: null });
  assert.equal(b.offscreen, false, 'and still no engine was started');
  assert.equal(b.dbOpen, 0, 'the database is not left open: that would hold up a later Clear cache');
});

test('looking for a track never creates the cache database', async () => {
  const b = browser(); // nothing was ever saved: there is no database
  const w = startWorker(b);
  assert.deepEqual(await w.send({ type: 'track-status', videoId: 'v', modelId: 'inst_hq_5', quality: 'high' }), { ready: false, where: null });
  assert.equal(b.dbOpens, 0, 'it is not even opened when the browser says it does not exist');
  assert.equal(b.disk, null);
});

test('the worker and the engine agree on the version of the cache they read', () => {
  const session = readFileSync(new URL('../src/offscreen/session.js', import.meta.url), 'utf8');
  const ofEngine = /export const CACHE_VERSION = '([^']+)'/.exec(session)[1];
  const ofWorker = /const CACHE_VERSION = '([^']+)'/.exec(SRC)[1];
  assert.equal(ofWorker, ofEngine);
});
