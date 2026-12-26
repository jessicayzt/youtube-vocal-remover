// The engine as the offscreen document runs it: the real offscreen.js, Session, TrackCache,
// Player and SeparatorClient, with stand-ins for the browser (ports, IndexedDB, the audio output,
// the separation worker). Covers what crosses the modules: "Clear cache", pages coming and going,
// which sessions are kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { FakeIDBFactory } from './helpers/fake-idb.mjs';

for (const f of ['ranges', 'base64', 'gate', 'log']) vm.runInThisContext(readFileSync(new URL(`../src/shared/${f}.js`, import.meta.url), 'utf8'));
console.debug = () => {}; // the engine's debug log prints each line there; not wanted in the test output
const idb = new FakeIDBFactory();
globalThis.indexedDB = idb;
globalThis.OfflineAudioContext = class { async decodeAudioData() { throw new Error('no decoding here'); } };
const listeners = { connect: [], message: [] };
globalThis.chrome = { runtime: {
  getURL: (p) => 'chrome-extension://test/' + p,
  onConnect: { addListener: (f) => listeners.connect.push(f) },
  onMessage: { addListener: (f) => listeners.message.push(f) },
} };
globalThis.fetch = async () => ({ json: async () => ({ default: 'inst_hq_5', models: { inst_hq_5: {}, inst_hq_3: {} } }) });
globalThis.AudioContext = class {
  constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; this.baseLatency = 0; this.outputLatency = 0; this.audioWorklet = { addModule: async () => {} }; }
  resume() { return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
};
globalThis.AudioWorkletNode = class {
  constructor() { this.posted = []; const node = this; this.port = { postMessage(m) { node.posted.push(m); }, set onmessage(f) { setTimeout(() => f({ data: { type: 'ready' } }), 0); } }; }
  connect() {}
};
const workers = [];
// answers a cancel the way the real worker does, so the scheduler is not left waiting for it
globalThis.Worker = class {
  constructor() { this.posted = []; workers.push(this); }
  postMessage(m) { this.posted.push(m); if (m.type === 'cancel') setImmediate(() => { if (!this.dead && this.onmessage) this.onmessage({ data: { type: 'cancelled', jobId: m.jobId } }); }); }
  terminate() { this.dead = true; }
};

const { enginePromise } = await import('../src/offscreen/offscreen.js');
const engine = await enginePromise;
await engine.player.readyPromise;

const SETTINGS = { enabled: true, semitones: 3, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' };
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn, what) { for (let i = 0; i < 400; i++) { if (fn()) return; await tick(); } assert.fail('timed out waiting for ' + what); }
function connect(name = 'vrx-controller') {
  const port = {
    name, sent: [], open: true, _msg: [], _disc: [],
    postMessage(m) { if (!this.open) throw new Error('port closed'); this.sent.push(m); },
    onMessage: { addListener: (f) => port._msg.push(f) }, onDisconnect: { addListener: (f) => port._disc.push(f) },
    emit(m) { for (const f of this._msg) f(m); },
    close() { this.open = false; for (const f of this._disc) f(this); },
    has(type) { return this.sent.some((m) => m.type === type); },
    last(type) { return this.sent.filter((m) => m.type === type).pop(); },
  };
  for (const f of listeners.connect) f(port);
  return port;
}
async function open(videoId, duration = 20, settings = SETTINGS) {
  const port = connect();
  port.emit({ type: 'hello', role: 'controller', videoId, duration, title: videoId, settings });
  await until(() => port.has('plan'), 'the plan for ' + videoId);
  return port;
}
/** Make the session's track complete, as if fetched and processed. */
function finish(s) {
  const b = s.buffers;
  for (let i = 0; i < b.totalSamples; i++) { const v = ((i * 37) % 2001) - 1000; b.mixL[i] = b.mixR[i] = v; b.instL[i] = b.instR[i] = v >> 1; }
  b.mixReady.fill(1); b.instReady.fill(1);
  s.decoder.decodedSamples = [[0, b.totalSamples]]; s.decoder.captureComplete = true;
  s.dirtyMix = true; s.dirtyInst = true;
}
const runtimeMessage = (msg) => new Promise((resolve) => { for (const f of listeners.message) if (f(msg, {}, resolve) === true) return; resolve(undefined); });
const diskKeys = () => idb.keys('vrx-cache', 'tracks');
async function reset() { await runtimeMessage({ type: 'engine-clear-cache' }); await idb.idle(); }

// The report: "Clicking Clear cache didn't seem to do anything despite hard refreshing". It emptied
// IndexedDB and nothing else; the engine kept the audio in memory, and the reloaded page attached
// to that same session and found everything ready.
test('Clear cache forgets what the engine holds in memory as well as on disk, and the page starts over', async () => {
  const p1 = await open('vidA');
  const s1 = engine.sessions.get('vidA');
  finish(s1);
  await s1.persist();
  assert.deepEqual(diskKeys(), ['v8|vidA|inst_hq_5|high', 'v8|vidA|mix']);
  p1.emit({ type: 'sync', mediaTime: 1, wall: Date.now(), rate: 1, playing: true });
  await until(() => p1.has('takeover'), 'the hand-over');

  const res = await runtimeMessage({ type: 'engine-clear-cache' });
  assert.deepEqual(res, { ok: true, videos: 1 });
  assert.deepEqual(diskKeys(), [], 'the disk is empty');
  assert.equal(engine.sessions.size, 0, 'and so is the memory');
  assert.equal(p1.last('takeover').on, false, 'the page has its own audio back');
  assert.ok(p1.has('cache-cleared'), 'and is told to start over');

  // the page does: a new connection, as after Retry
  p1.close();
  const p2 = await open('vidA');
  const s2 = engine.sessions.get('vidA');
  assert.ok(s2 !== s1, 'a new session');
  assert.equal(p2.last('plan').needCapture, true, 'whose audio has to be fetched again');
  assert.equal(s2.complete, false);
  assert.equal(s2.fromCache, false);
  await until(() => p2.has('state'), 'a state');
  assert.notEqual(p2.last('state').state.phase, 'ready');

  // whatever the old session still tries to write is not written
  s1.dirtyMix = true; s1.dirtyInst = true;
  await s1.persist();
  await idb.idle();
  assert.deepEqual(diskKeys(), [], 'nothing of the cleared audio comes back');
  p2.close();
  await reset();
});

test('Clear cache during processing: the track is not written back when it finishes', async () => {
  const p = await open('vidB');
  const s = engine.sessions.get('vidB');
  s.buffers.mixReady.fill(1, 0, 100); s.buffers.instReady.fill(1, 0, 100); s.dirtyMix = true; s.dirtyInst = true;
  const saving = s.persist(); // a save is under way when the button is pressed
  const res = await runtimeMessage({ type: 'engine-clear-cache' });
  assert.equal(res.ok, true);
  await saving;
  s.onWorkerEvent({ type: 'done' }); // the job's last event straggles in
  await tick(); await idb.idle();
  assert.deepEqual(diskKeys(), []);
  assert.equal(s.needsProcessing, false, 'and no job is started for the old session again');
  p.close();
  await reset();
});

test('Clear cache covers every video, attached or not', async () => {
  const pa = await open('vidC');
  finish(engine.sessions.get('vidC'));
  await engine.sessions.get('vidC').persist();
  pa.close(); // that tab is closed; the engine keeps the session
  await tick();
  const pb = await open('vidD');
  finish(engine.sessions.get('vidD'));
  await engine.sessions.get('vidD').persist();
  assert.equal(diskKeys().length, 4);
  const res = await runtimeMessage({ type: 'engine-clear-cache' });
  assert.deepEqual(res, { ok: true, videos: 2 });
  assert.deepEqual(diskKeys(), []);
  assert.equal(engine.sessions.size, 0);
  pb.close();
  await reset();
});

// The audio output can take seconds to start. A page that left meanwhile was attached anyway.
test('a page that leaves while the audio output is still starting is not attached, and nothing it queued is replayed', async () => {
  const realStart = engine.startPlayer;
  let release;
  engine.startPlayer = () => new Promise((r) => { release = () => r(null); });
  const port = connect();
  port.emit({ type: 'hello', role: 'controller', videoId: 'vidE', duration: 20, title: 'e', settings: SETTINGS });
  await until(() => engine.sessions.has('vidE') && release, 'the session');
  const s = engine.sessions.get('vidE');
  finish(s);
  port.emit({ type: 'sync', mediaTime: 3, wall: Date.now(), rate: 1, playing: true }); // queued behind the handshake
  port.close(); // the tab is closed
  release();
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(s.controller, null, 'no dead port for a controller');
  assert.equal(s.lastSync, null, 'the queued "playing" report was not replayed to an empty room');
  assert.equal(s.takeover, false);
  assert.equal(s.stateTimer, null, 'and no timers left running');
  engine.startPlayer = realStart;
  await reset();
});

test('the session being created is not the one evicted to make room for it', async () => {
  const ports = [];
  for (const id of ['vidF', 'vidG', 'vidH']) ports.push(await open(id));
  assert.equal(engine.sessions.size, 3);
  const fourth = await open('vidI'); // a fourth tab: the other three all have a page attached
  assert.ok(engine.sessions.has('vidI'), 'the new video has its session');
  const helper = connect('vrx-capture');
  helper.emit({ type: 'hello', role: 'capture', source: 'embed', videoId: 'vidI' });
  await until(() => helper.sent.length > 0, 'the answer to the helper');
  assert.equal(helper.sent[0].type, 'attached', 'so its helper has somewhere to deliver the audio');
  for (const p of [...ports, fourth, helper]) p.close();
  await reset();
});

test('a session the engine lets go is not put back in the processing queue', async () => {
  const p = await open('vidJ');
  const s = engine.sessions.get('vidJ');
  s.buffers.mixReady.fill(1); // audio to work on
  s.ensureProcessing();
  assert.ok(engine.separator.current === s, 'its job is running');
  p.close();
  await tick();
  engine.dropSession(s); // evicted, say
  await until(() => engine.separator.current === null, 'the worker to confirm the cancel');
  assert.ok(!engine.separator.queue.includes(s), 'not queued again');
  assert.equal(s.needsProcessing, false);
  await reset();
});

test('the engine says whether a finished track is at hand, in memory or on disk', async () => {
  const p = await open('vidK');
  const s = engine.sessions.get('vidK');
  assert.deepEqual(await engine.trackStatus({ videoId: 'vidK', modelId: 'inst_hq_5', quality: 'high' }), { ready: false, where: null });
  finish(s);
  assert.deepEqual(await engine.trackStatus({ videoId: 'vidK', modelId: 'inst_hq_5', quality: 'high' }), { ready: true, where: 'memory' });
  assert.deepEqual(await engine.trackStatus({ videoId: 'vidK', modelId: 'inst_hq_3', quality: 'high' }), { ready: false, where: null }, 'another model: not this track');
  await s.persist();
  p.close();
  await tick();
  engine.dropSession(s); // no longer in memory
  const viaMessage = await runtimeMessage({ type: 'engine-track-status', videoId: 'vidK', modelId: 'inst_hq_5', quality: 'high' });
  assert.deepEqual(viaMessage, { ready: true, where: 'disk' });
  await reset();
});

test('a page reloading onto a finished video in memory finds it ready, reads nothing from disk, and is told to hand its audio over', async () => {
  const p1 = await open('vidL');
  const s = engine.sessions.get('vidL');
  finish(s);
  p1.emit({ type: 'sync', mediaTime: 5, wall: Date.now(), rate: 1, playing: true });
  await until(() => p1.has('takeover'), 'the first hand-over');
  p1.close(); // reload
  await tick();
  const mark = idb.log.length;
  const p2 = await open('vidL');
  assert.ok(engine.sessions.get('vidL') === s, 'the same session');
  assert.equal(p2.last('plan').needCapture, false);
  assert.equal(idb.opsSince(mark, (e) => e.op === 'get').length, 0, 'nothing is read from disk');
  p2.emit({ type: 'sync', mediaTime: 0.4, wall: Date.now(), rate: 1, playing: true, takeover: false });
  await until(() => p2.has('takeover'), 'the hand-over on the new page');
  assert.equal(p2.last('takeover').on, true);
  const gainOf = () => engine.player.node.posted.filter((m) => m.type === 'params').pop().params.gain;
  assert.equal(gainOf(), 0, 'silent until the page has silenced itself');
  p2.emit({ type: 'vol', volume: 0.7, muted: false, takeover: true });
  await until(() => gainOf() === 0.7, 'the gain to open');
  p2.close();
  await reset();
});

test('a page whose session is let go between its hello and the plan is told to start over, not left waiting', async () => {
  const realStart = engine.startPlayer;
  let release;
  engine.startPlayer = () => new Promise((r) => { release = () => r(null); });
  const port = connect();
  port.emit({ type: 'hello', role: 'controller', videoId: 'vidM', duration: 20, title: 'm', settings: SETTINGS });
  await until(() => engine.sessions.has('vidM') && release, 'the session');
  const res = await runtimeMessage({ type: 'engine-clear-cache' }); // "Clear cache" pressed in another tab meanwhile
  assert.equal(res.ok, true);
  release();
  await until(() => port.has('cache-cleared'), 'the word to start over');
  assert.ok(!port.has('plan'), 'no plan for a session that no longer exists');
  engine.startPlayer = realStart;
  port.close();
  await reset();
});

// Found in review: the pages were told only once IndexedDB had answered. Behind a slow save that
// is seconds later, and until then they sat on a session that no longer existed.
test('pages are told the cache was cleared at once, not when the database has got round to it', async () => {
  const p = await open('vidN');
  finish(engine.sessions.get('vidN'));
  idb.latency = (op) => (op === 'clear' ? 300 : 0); // the database is slow to clear
  const t0 = Date.now();
  const answered = runtimeMessage({ type: 'engine-clear-cache' });
  await until(() => p.has('cache-cleared'), 'the word to the page');
  const toldAfter = Date.now() - t0;
  const res = await answered;
  idb.latency = () => 0;
  assert.ok(toldAfter < 200, `told after ${toldAfter} ms, while the clear itself took ${Date.now() - t0} ms`);
  assert.equal(res.ok, true);
  p.close();
  await reset();
});

// Found in review: a tab that attached while another was playing was (rightly) not given the
// audio output; when that other tab then closed, it stayed "queued behind another tab".
test('when the tab that holds the audio output goes, a video with a page open takes its place', async () => {
  const pa = await open('vidO');
  const a = engine.sessions.get('vidO');
  finish(a);
  pa.emit({ type: 'sync', mediaTime: 2, wall: Date.now(), rate: 1, playing: true });
  await until(() => engine.active === a, 'A to hold the output');
  const pb = await open('vidP'); // a second tab finishes loading; A is playing
  const b = engine.sessions.get('vidP');
  assert.ok(engine.active === a, 'B does not take the output from a playing tab');
  pa.close(); // A's tab is closed
  await until(() => engine.active === b, 'B to take over');
  await until(() => pb.has('state'), 'a state for B');
  for (let i = 0; i < 10; i++) await tick();
  assert.doesNotMatch(String(pb.last('state').state.detail), /Another tab/);
  pb.close();
  await reset();
});

test('with no other page open, the engine stays with the session whose page left', async () => {
  const pa = await open('vidQ');
  const a = engine.sessions.get('vidQ');
  pa.close();
  for (let i = 0; i < 10; i++) await tick();
  assert.ok(engine.active === a);
  await reset();
});

// ------------------------------------------------------------------ the debug log
const dlog = globalThis.VRX.dlog;

test("a page's own lines, passed over its connection, are kept in the engine's log whatever state its session is in", async () => {
  await reset();
  const port = connect();
  // before any hello: there is no session yet, and the lines are kept all the same
  port.emit({ type: 'log', entries: [{ t: Date.now(), o: 'ptest', n: 1, s: 'page', m: 'session starting', v: 'vidLOG' }, 'not an entry'] });
  assert.ok(dlog.entries().some((e) => e.o === 'ptest' && e.s === 'page' && e.m === 'session starting' && e.v === 'vidLOG'));
  port.close();
});

test("the service worker's lines are kept in the engine's log too", async () => {
  await runtimeMessage({ type: 'engine-log', entries: [{ t: Date.now(), o: 'wtest', n: 1, s: 'worker', m: 'Clear cache: passed to the engine' }] });
  assert.ok(dlog.entries().some((e) => e.o === 'wtest' && e.m === 'Clear cache: passed to the engine'));
});

test('the popup gets the whole log and the state of the engine', async () => {
  await reset();
  const port = await open('vidDBG');
  const res = await runtimeMessage({ type: 'engine-debug-log' });
  assert.equal(res.ok, true);
  const said = res.entries.filter((e) => e.v === 'vidDBG').map((e) => e.s + ': ' + e.m);
  assert.ok(said.includes('engine: a page says hello'), said.join(' | '));
  assert.ok(said.includes('engine: session created'));
  assert.ok(said.includes('session: page attached'));
  assert.ok(said.includes('engine: the audio output goes to this video'));
  const s = res.info.sessions.find((x) => x.videoId === 'vidDBG');
  assert.ok(s && s.pageAttached === true && s.complete === false && s.hasOutput === true);
  assert.equal(s.settings.semitones, 3);
  assert.equal(res.info.audio.ready, true);
  assert.equal(res.info.active, 'vidDBG');
  assert.doesNotThrow(() => JSON.stringify(res), 'it crosses to the popup as a message');
  port.close();
});

test('Clear cache leaves its trail in the log: what was let go, and that it finished', async () => {
  await reset();
  const port = await open('vidTRAIL');
  const mark = dlog.size;
  await runtimeMessage({ type: 'engine-clear-cache' });
  await idb.idle();
  const after = dlog.entries().slice(mark);
  const begun = after.find((e) => e.m.startsWith('clear cache: letting go'));
  assert.ok(begun && begun.d.videos === 'vidTRAIL' && begun.d.pagesTold === 1);
  assert.ok(after.some((e) => e.s === 'session' && e.v === 'vidTRAIL' && e.m.startsWith('session let go')));
  assert.ok(after.some((e) => e.s === 'cache' && e.m === 'emptied'));
  const done = after.find((e) => e.m === 'clear cache: finished');
  assert.ok(done && done.d.ok === true && done.d.sessionsNow === 0);
  port.close();
});

test('what the playback thread reports is logged at the time of day it happened', async () => {
  await reset();
  const port = await open('vidWK');
  const s = engine.sessions.get('vidWK');
  const now = Date.now();
  // the thread says when on its own clock: here, half a second before the report arrived
  engine.player.onEvents([{ e: 'start', t: 10, at: 3, transpose: 3, pitchShifter: true }, { e: 'pitch shifter emptied and primed', t: 10, transpose: 3 }, 'junk'], s, 10.5);
  const [start, reset1] = dlog.entries().filter((e) => e.s === 'worklet' && e.v === 'vidWK').slice(-2);
  assert.equal(start.m, 'start');
  assert.deepEqual(start.d, { at: 3, transpose: 3, pitchShifter: true });
  assert.ok(Math.abs(start.t - (now - 500)) < 100, 'placed half a second back');
  assert.equal(reset1.m, 'pitch shifter emptied and primed');
  port.close();
});
