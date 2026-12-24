// The service worker (src/background.js) against a stand-in for the chrome APIs it uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');

/** One browser session: what survives a restart of the worker lives here. */
function browser() {
  return { offscreen: false, session: {}, toEngine: [], engineAnswers: {}, removedTabs: [], deletedDatabases: [], nextTabId: 100 };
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
      sendMessage: async (m) => { b.toEngine.push(m); return b.engineAnswers[m.type]; },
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
  const indexedDB = { deleteDatabase(name) { const req = {}; setTimeout(() => { b.deletedDatabases.push(name); if (req.onsuccess) req.onsuccess(); }, 0); return req; } };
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

test('whether a finished track is at hand is asked of a running engine only', async () => {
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
