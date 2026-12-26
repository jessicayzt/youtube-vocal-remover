// The Session against a stubbed engine: how settings reach the playback worklet. The regression
// behind "transposed audio while the panel says 0": a session the engine kept from an earlier
// controller merged the page's settings silently on re-attach, and the worklet went on with the
// old semitone value. Also pins the rule that the worklet is audible only while we hold the audio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

for (const f of ['ranges', 'base64', 'gate']) vm.runInThisContext(readFileSync(new URL(`../src/shared/${f}.js`, import.meta.url), 'utf8'));
globalThis.OfflineAudioContext = class { async decodeAudioData() { throw new Error('no decoding here'); } };
const { Session } = await import('../src/offscreen/session.js');

function makeEngine({ cache } = {}) {
  const engine = {
    registry: { default: 'inst_hq_5' },
    active: null,
    player: {
      ready: true, bound: null, running: true, rendering: true, params: [], syncs: [], restarts: 0, rebinds: 0, lastLevelAt: 0,
      bind(s) { if (this.bound !== s) this.bound = s; this.setParams(s.playbackParams()); },
      unbind() { this.bound = null; }, sync(s, m) { this.syncs.push(m); }, ensureRunning() {},
      setParams(p) { this.params.push(p); }, dropBlocks() {},
      restart() { this.restarts++; return Promise.resolve(); }, rebind(s) { this.rebinds++; this.bound = s; },
    },
    separator: {
      requests: [], cancels: 0,
      request(s) { this.requests.push(s); }, setActive() {}, cancel() { this.cancels++; },
      cancelAndWait() { this.cancels++; return Promise.resolve(); }, priority() {}, mixProgress() {},
      reprocess(s) { this.cancels++; this.requests.push(s); }, suspected: 0, suspectBackend() { this.suspected++; },
    },
    cache: cache || { load: async () => null, save: async () => true, touch() {}, clear() {} },
    setActive(s) { if (this.active === s) return; this.active = s; this.player.bind(s); },
    onSessionIdle() {},
  };
  return engine;
}
const makePort = () => ({ sent: [], postMessage(m) { this.sent.push(m); } });
const lastParams = (engine) => engine.player.params[engine.player.params.length - 1];
const tick = () => new Promise((r) => setTimeout(r, 0));

test('settings brought by a re-attaching controller reach the worklet', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'v1', duration: 10, title: 't' });
  const p1 = makePort();
  await s.attachController(p1, { settings: { enabled: true, semitones: 3, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  assert.equal(lastParams(engine).semitones, 3, 'first attach: transposed as asked');
  s.onControllerMessage({ type: 'bye' }); // the tab navigates away; the engine keeps the session, still active and bound
  // ... meanwhile the transpose is set back to 0 elsewhere, and the person comes back to this video
  const p2 = makePort();
  await s.attachController(p2, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  assert.equal(engine.active, s, 'the same session is reused');
  assert.equal(lastParams(engine).semitones, 0, 'and the worklet is told the new value');
  s.detachController(p2);
});

test('a model changed while the session had no controller starts the instrumental over on re-attach', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'v2', duration: 10, title: 't' });
  const p1 = makePort();
  await s.attachController(p1, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  s.buffers.instReady[0] = 1; s.buffers.instL[0] = 1234; // some output of model 5
  s.onControllerMessage({ type: 'bye' });
  const cancelsBefore = engine.separator.cancels;
  const p2 = makePort();
  await s.attachController(p2, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_3', quality: 'high' } });
  for (let i = 0; i < 5 && s.switching; i++) await tick();
  assert.ok(engine.separator.cancels > cancelsBefore, 'the running job was stopped for the switch');
  assert.equal(s.buffers.instReady[0], 0, "model 5's blocks are not passed off as model 3's");
  assert.equal(s.buffers.instL[0], 0);
  assert.match(s.instKey, /inst_hq_3/);
  s.detachController(p2);
});

test('the worklet is audible only while the session holds the page audio', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'v3', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  s.onControllerMessage({ type: 'vol', volume: 0.8, muted: false });
  assert.equal(lastParams(engine).gain, 0, 'not holding the audio: silent, the page plays');
  s.setTakeover(true);
  assert.equal(lastParams(engine).gain, 0, 'asked for, but the page has not silenced itself yet: both would be heard');
  s.onControllerMessage({ type: 'vol', volume: 0.8, muted: false, takeover: true }); // the page reports it has
  assert.equal(lastParams(engine).gain, 0.8, 'holding it: the user volume');
  s.setTakeover(false);
  assert.equal(lastParams(engine).gain, 0, 'handed back: silent again, no second copy under the page audio');
  s.detachController(p);
});

// The 0.1.0 report: a green stretch playing the original, vocals and all, on a machine short of
// memory. A failed inference stored exactly nothing as a finished instrumental; the worklet
// played the silence, and the silence guard handed the audio back to the page.
function silentReport(mediaTime = 0.5) { return { playing: true, hasBuffers: true, outPeak: 0, srcPeak: 0, gain: 1, envelope: 1, mixSeen: 50, instSeen: 50, mediaTime }; }
async function sessionAt(engine, fillInst) {
  const s = new Session(engine, { videoId: 'v4', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  const SR = 44100, BS = 1024;
  for (let x = 0; x < SR * 3; x++) { const v = Math.round(10000 * Math.sin(2 * Math.PI * 440 * x / SR)); s.buffers.mixL[x] = v; s.buffers.mixR[x] = v; fillInst(x, s.buffers); }
  s.buffers.mixReady.fill(1, 0, Math.ceil(SR * 3 / BS)); s.buffers.instReady.fill(1, 0, Math.ceil(SR * 3 / BS));
  // playing: the playback thread reports only while the video plays
  s.lastSync = { mediaTime: 0.5, playing: true, wall: Date.now(), rate: 1 };
  s.setTakeover(true);
  s.pageTakeover = true; // and the page has silenced itself: we are what is heard
  s.silentSince = Date.now() - 2000; // the guard's 1.5 s of patience has passed
  return { s, p };
}

test('an empty instrumental under a green bar is redone, not played as the original for good', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, () => {}); // instrumental: exactly zero everywhere
  const cancels = engine.separator.cancels;
  s.onLevel(silentReport());
  assert.equal(s.takeover, false, 'the original plays meanwhile');
  assert.match(s.silentReason, /being processed again/);
  // the whole empty stretch, not only the second and a half just heard
  for (let b = 0; b < 129; b++) assert.equal(s.buffers.instReady[b], 0, 'block ' + b + ' is no longer green');
  assert.ok(engine.separator.cancels > cancels, 'and the job is restarted to redo it');
  s.detachController(p);
});

test('a quiet but real instrumental is left alone: silence is the right output there', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, (x, b) => { b.instL[x] = 3; b.instR[x] = -3; }); // a trace of output, as a passage of vocals alone leaves
  s.onLevel(silentReport());
  assert.equal(s.takeover, true, 'we keep the audio');
  assert.equal(s.silentReason, null);
  assert.equal(s.buffers.instReady[20], 1, 'nothing is marked for redoing');
  s.detachController(p);
});

// A silent intro did this on every replay of a finished video: the engine took the audio at once,
// played the silence, and the guard then gave the page ten fixed seconds of the original, vocals
// and all, of which the music had long started again for most.
test('a silent stretch of the track gives the page its audio back only for as long as the silence lasts', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, () => {});
  const tone440 = (x) => Math.round(10000 * Math.sin(2 * Math.PI * 440 * x / SR));
  const quietTo = Math.round(1.5 * SR); // the track is silent up to 1.5 s, the video is at 0.5 s
  s.buffers.mixL.fill(0, 0, quietTo); s.buffers.mixR.fill(0, 0, quietTo);
  for (let x = quietTo; x < 3 * SR; x++) { s.buffers.instL[x] = s.buffers.instR[x] = Math.round(tone440(x) / 2); }
  const cancels = engine.separator.cancels;
  s.onLevel(silentReport());
  assert.equal(s.takeover, false, 'the page has its (silent) audio');
  assert.equal(engine.separator.cancels, cancels, 'no reprocessing of silence');
  assert.equal(s.silenceUntil, 0, 'and no fixed wait');
  s.updateTakeover();
  assert.equal(s.takeover, false, 'still silent ahead: the page keeps it');
  // the video comes up to the music
  s.lastSync = { mediaTime: 1.0, playing: true, wall: Date.now(), rate: 1 };
  s.updateTakeover();
  assert.equal(s.takeover, true, 'sound within the next moments: ours again, before the music starts');
  s.detachController(p);
});

test('a soft passage with the player volume low is not taken for a silenced output', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, (x, b) => { b.instL[x] = 30; b.instR[x] = -30; });
  // the instrumental here peaks at 0.0014 (-57 dBFS); at a volume of 5% that leaves the node at 0.00007
  s.onLevel({ ...silentReport(), srcPeak: 0.0014, outPeak: 0.00007, gain: 0.05 });
  assert.equal(s.takeover, true, 'we keep the audio');
  assert.equal(s.silenceUntil, 0, 'no ten seconds of the original at that same low volume');
  // the player muted: silence is what was asked for, however long it lasts
  s.silentSince = Date.now() - 60000;
  s.onLevel({ ...silentReport(), srcPeak: 0.3, outPeak: 0, gain: 0 });
  assert.equal(s.takeover, true, 'muted is not a fault: unmuting must not find the original playing');
  assert.equal(s.silenceUntil, 0);
  // a gain that does not explain the silence is still a fault
  s.silentSince = Date.now() - 2000;
  s.onLevel({ ...silentReport(), srcPeak: 0.3, outPeak: 0, gain: 0.8 });
  assert.equal(s.takeover, false);
  assert.match(s.silentReason, /silenced after mixing/);
  s.detachController(p);
});

test('empty output twice, in different places, makes the engine distrust the backend', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, () => {});
  s.onLevel(silentReport());
  assert.equal(engine.separator.suspected, 0, 'once could be anything');
  // the first stretch is processed again and comes back with audio; a later one then turns out empty too
  const b = s.buffers;
  for (let x = 0; x < 3 * SR; x++) { b.instL[x] = 3; b.instR[x] = -3; }
  for (let x = 3 * SR; x < 6 * SR; x++) { b.mixL[x] = b.mixR[x] = Math.round(10000 * Math.sin(2 * Math.PI * 440 * x / SR)); }
  b.mixReady.fill(1, 0, Math.ceil(6 * SR / BS)); b.instReady.fill(1, 0, Math.ceil(6 * SR / BS));
  s.lastReprocessAt = 0; s.silenceUntil = 0; s.lastSync = { mediaTime: 4.5, playing: true, wall: Date.now(), rate: 1 };
  s.setTakeover(true); s.pageTakeover = true; s.silentSince = Date.now() - 2000;
  s.onLevel(silentReport(4.5));
  assert.equal(engine.separator.suspected, 1, 'twice is a pattern');
  s.detachController(p);
});

// Silence the model really makes of a passage came back the same from every pass, was sent back
// again each time, handed the audio to the page each time, and on the second round switched the
// whole engine to WebAssembly.
test('silence that comes back the same from a second pass is believed', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, () => {});
  s.onLevel(silentReport());
  assert.equal(s.buffers.instReady[20], 0, 'sent back once');
  // processed again: exactly nothing, again
  s.buffers.instReady.fill(1, 0, 130);
  s.lastReprocessAt = 0; s.silenceUntil = 0; s.lastSync = { mediaTime: 0.5, playing: true, wall: Date.now(), rate: 1 };
  s.setTakeover(true); s.pageTakeover = true; s.silentSince = Date.now() - 2000;
  const cancels = engine.separator.cancels;
  s.onLevel(silentReport());
  assert.equal(s.takeover, true, 'it is what this passage sounds like without the vocals: we keep playing it');
  assert.equal(s.buffers.instReady[20], 1, 'not sent back a second time');
  assert.equal(engine.separator.cancels, cancels);
  assert.equal(engine.separator.suspected, 0, 'and the backend is not blamed');
  assert.deepEqual(s.findFailedRuns(), [], 'nor is it found again by a scan of the whole track');
  s.detachController(p);
});

// ---------------------------------------------------------------- the low-memory report, round two
// "The green part was silent; after a reload it played the original." Each test below is one of
// the ways that happens, and what the engine does about it now.
const SR = 44100, BS = 1024;
const v10 = { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' };
function stores(seconds, fill) {
  const n = Math.round(seconds * SR), nb = Math.ceil(n / BS);
  const mixL = new Int16Array(n), mixR = new Int16Array(n), instL = new Int16Array(n), instR = new Int16Array(n);
  for (let x = 0; x < n; x++) fill(x, Math.floor(x / BS), { mixL, mixR, instL, instR });
  return { n, nb, mixL, mixR, instL, instR };
}
const tone = (x) => Math.round(8000 * Math.sin(2 * Math.PI * 330 * x / SR));

test('a cached instrumental with empty stretches under an audible mixture is processed again, not trusted', async () => {
  const st = stores(10, (x, blk, a) => {
    a.mixL[x] = a.mixR[x] = tone(x);
    if (blk < 100 || blk >= 200) { a.instL[x] = 3; a.instR[x] = -3; } // quiet but real everywhere else
  });
  const mix = { totalSamples: st.n, mixL: st.mixL.buffer, mixR: st.mixR.buffer, mixReady: new Uint8Array(st.nb).fill(1).buffer };
  const inst = { totalSamples: st.n, instL: st.instL.buffer, instR: st.instR.buffer, instReady: new Uint8Array(st.nb).fill(1).buffer };
  const engine = makeEngine({ cache: { load: async (k) => (k.endsWith('|mix') ? mix : inst), save: async () => true, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'c1', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  for (let b = 100; b < 200; b++) assert.equal(s.buffers.instReady[b], 0, `empty block ${b} is not green`);
  assert.equal(s.buffers.instReady[50], 1, 'a quiet but real instrumental is kept');
  assert.equal(s.buffers.instReady[300], 1);
  assert.equal(s.fromCache, false, 'not presented as complete from cache');
  assert.ok(engine.separator.requests.includes(s), 'and processing is requested for the cleared part');
  s.detachController(p);
});

// An instrumental whose mixture has gone from the cache (evicted first, or cleared mid-save) has
// nothing to be compared with. A silent passage of the track then looks exactly like a failed
// inference; taken for one, real silence was un-greened, the audio handed back, and the second
// such passage switched the engine to WebAssembly. It is judged when the mixture is back.
test('without a cached mixture an empty stretch is left alone until the audio has been fetched again', async () => {
  const st = stores(10, (x, blk, a) => { if (!(blk < 150 || (blk >= 200 && blk < 210))) { a.instL[x] = 50; a.instR[x] = 50; } });
  const inst = { totalSamples: st.n, instL: st.instL.buffer, instR: st.instR.buffer, instReady: new Uint8Array(st.nb).fill(1).buffer };
  const engine = makeEngine({ cache: { load: async (k) => (k.endsWith('|mix') ? null : inst), save: async () => true, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'c2', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  assert.equal(s.buffers.instReady[10], 1, 'nothing to compare it with: it may be the silence it looks like');
  assert.equal(s.fromCache, true);
  // played through: the track is silent here as far as anyone can tell, so nothing is redone
  s.lastSync = { mediaTime: 1.0, playing: true, wall: Date.now(), rate: 1 };
  s.setTakeover(true); s.pageTakeover = true; s.silentSince = Date.now() - 2000;
  s.onLevel(silentReport(1.0));
  assert.equal(s.buffers.instReady[10], 1, 'not un-greened');
  assert.equal(engine.separator.suspected, 0);
  // the audio is fetched again, and there was sound under blocks 0-149 after all
  for (let x = 0; x < st.n; x++) { s.buffers.mixL[x] = s.buffers.mixR[x] = tone(x); }
  s.buffers.mixReady.fill(1);
  const requests = engine.separator.requests.length;
  s.onDecodeProgress({ complete: true });
  assert.equal(s.buffers.instReady[10], 0, 'empty under audible audio: processed again');
  assert.equal(s.buffers.instReady[205], 1, 'a gap shorter than half a second is kept');
  assert.equal(s.buffers.instReady[300], 1);
  assert.ok(engine.separator.requests.length > requests, 'and a job is asked for');
  s.detachController(p);
});

test('a block finished while the instrumental is being saved is not saved as ready', async () => {
  const saved = [];
  const engine = makeEngine({ cache: { load: async () => null, save: async (r) => { saved.push(r); return true; }, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'c3', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  s.buffers.instReady.fill(1, 0, 5);
  for (let x = 0; x < 5 * BS; x++) { s.buffers.instL[x] = 100; s.buffers.instR[x] = 100; }
  // the separator finishes block 5 the moment the first sample slice is copied
  const RealBlob = globalThis.Blob;
  let raced = false;
  globalThis.Blob = class extends RealBlob {
    constructor(parts, opts) {
      if (!raced) { raced = true; for (let x = 5 * BS; x < 6 * BS; x++) { s.buffers.instL[x] = 100; s.buffers.instR[x] = 100; } Atomics.store(s.buffers.instReady, 5, 1); }
      super(parts, opts);
    }
  };
  try { await s.persistInst('k'); } finally { globalThis.Blob = RealBlob; }
  const rec = saved.pop();
  const ready = new Uint8Array(await rec.instReady.arrayBuffer());
  const instL = new Int16Array(await rec.instL.arrayBuffer());
  assert.ok(raced, 'the race happened');
  assert.equal(ready[4], 1, 'blocks finished before the save are saved ready');
  assert.equal(ready[5], 0, 'the block finished during the save is not saved ready');
  for (let b = 0; b < 6; b++) if (ready[b]) assert.equal(instL[b * BS], 100, `ready block ${b} has its samples`);
  s.detachController(p);
});

test('playing, holding the page audio, and nothing coming from the playback thread: the audio goes back, the output is rebuilt', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'w1', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  s.buffers.mixReady.fill(1);
  const ago = Date.now() - 3000;
  s.onSync({ type: 'sync', mediaTime: 2, wall: Date.now(), rate: 1, playing: true });
  assert.equal(s.takeover, true, 'we hold the audio');
  s.takeoverSince = ago; s.playingSince = ago; engine.player.lastLevelAt = ago; engine.player.rendering = false;
  s.updateTakeover();
  assert.equal(s.takeover, true, 'one quiet check could be a busy main thread');
  s.stallSeenAt = Date.now() - 600;
  s.updateTakeover();
  assert.equal(s.takeover, false, 'confirmed: the page plays its own audio');
  assert.match(s.silentReason, /audio output stopped/);
  assert.equal(engine.player.restarts, 1, 'and the dead output is rebuilt');
  s.detachController(p);
});

test('a playback thread that renders but lost its stores is given them again, not rebuilt', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'w2', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  s.buffers.mixReady.fill(1);
  s.onSync({ type: 'sync', mediaTime: 2, wall: Date.now(), rate: 1, playing: true });
  const ago = Date.now() - 3000;
  s.takeoverSince = ago; s.playingSince = ago; engine.player.lastLevelAt = ago; engine.player.rendering = true;
  s.stallSeenAt = Date.now() - 600;
  s.updateTakeover();
  assert.equal(s.takeover, false);
  assert.equal(engine.player.rebinds, 1);
  assert.equal(engine.player.restarts, 0);
  s.detachController(p);
});

test('silence from a playback thread reading far from the video is a clock fault, not a quiet instrumental', async () => {
  const engine = makeEngine();
  const { s, p } = await sessionAt(engine, (x, b) => { b.instL[x] = 3; b.instR[x] = -3; }); // fine, quiet stores
  s.lastSync = { mediaTime: 0.5, playing: true, wall: Date.now(), rate: 1 };
  const syncs = engine.player.syncs.length;
  s.onLevel(silentReport(40)); // it is reading 40 s away
  assert.equal(s.takeover, false, 'the original plays rather than silence');
  assert.match(s.silentReason, /clock/);
  assert.ok(engine.player.syncs.length > syncs, 'and the playback thread is re-synchronised');
  assert.equal(s.buffers.instReady[10], 1, 'nothing is marked for redoing');
  s.detachController(p);
});

test('audio output that will not start does not stop processing, and the panel says why', async () => {
  const engine = makeEngine();
  engine.player.running = false; engine.player.error = 'NotAllowedError';
  const s = new Session(engine, { videoId: 'o1', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 }, 'Audio output could not be started: NotAllowedError');
  assert.equal(s.error, null, 'not a processing error');
  assert.equal(s.needsProcessing, true, 'separating needs no speakers');
  s.lastSync = { mediaTime: 1, playing: true, wall: Date.now(), rate: 1 };
  assert.match(s.snapshot().detail, /Audio output is not working \(NotAllowedError\)/);
  s.detachController(p);
});

// Inst HQ 3 and Balanced are both not the engine's built-in defaults. On a session's first attach
// those defaults were taken for the previous settings: the instrumental just loaded from the cache
// was wiped and loaded again, and anything unsaved was filed under the default model's name.
test("a first attach with another model and quality keeps the cached instrumental and files nothing under another model's key", async () => {
  const st = stores(10, (x, blk, a) => { a.mixL[x] = a.mixR[x] = tone(x); a.instL[x] = a.instR[x] = Math.round(tone(x) / 2); });
  const mix = { totalSamples: st.n, mixL: st.mixL.buffer, mixR: st.mixR.buffer, mixReady: new Uint8Array(st.nb).fill(1).buffer };
  const inst = { totalSamples: st.n, instL: st.instL.buffer, instR: st.instR.buffer, instReady: new Uint8Array(st.nb).fill(1).buffer };
  const loads = [], saves = [];
  const engine = makeEngine({ cache: { load: async (k) => { loads.push(k); return k.endsWith('|mix') ? mix : k.includes('inst_hq_3|balanced') ? inst : null; }, save: async (r) => { saves.push(r.key); return true; }, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'f1', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: { ...v10, modelId: 'inst_hq_3', quality: 'balanced' } });
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(s.switching, false, 'no model switch on a first attach');
  assert.equal(loads.filter((k) => k.includes('inst_hq')).length, 1, 'the instrumental is loaded once');
  assert.equal(s.buffers.instReady[100], 1, 'and stays loaded');
  assert.equal(s.fromCache, true);
  await s.persist();
  assert.ok(!saves.some((k) => k.includes('inst_hq_5')), "nothing is saved under the default model's key: " + saves.join(', '));
  s.detachController(p);
});

test('an attach that left before its settings applied still switches when the next one brings others', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'f2', duration: 10, title: 't' });
  const p1 = makePort();
  await s.attachController(p1, { settings: v10 }); // Inst HQ 5 / High loaded (nothing cached)
  s.buffers.instReady[0] = 1; s.buffers.instL[0] = 777;
  s.onControllerMessage({ type: 'bye' });
  const p2 = makePort();
  await s.attachController(p2, { settings: { ...v10, modelId: 'inst_hq_3', quality: 'balanced' } });
  for (let i = 0; i < 5 && s.switching; i++) await tick();
  assert.equal(s.buffers.instReady[0], 0, "Inst HQ 5's output is not played as Inst HQ 3's");
  assert.equal(s.outputKey, s.instKey, 'the stores now hold what the settings ask for');
  s.detachController(p2);
});

// The report: paused while processing lagged, snippets kept playing until the scrubber moved.
// The playback thread reports only while it plays, so a report under a paused video is a pause
// that never reached it.
test('a playback thread still playing under a paused video is paused again', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'p1', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  s.onSync({ type: 'sync', mediaTime: 3, wall: Date.now(), rate: 1, playing: false }); // the video is paused
  const before = engine.player.syncs.length;
  s.onLevel({ playing: true, hasBuffers: true, outPeak: 0.3, srcPeak: 0.3, gain: 1, envelope: 1, mixSeen: 1, instSeen: 1, mediaTime: 4.2 });
  const sent = engine.player.syncs.slice(before);
  assert.equal(sent.length, 1, 'one pause sent');
  assert.equal(sent[0].playing, false);
  assert.equal(sent[0].mediaTime, 3, 'at the position the video paused at');
  s.onLevel({ playing: false, hasBuffers: true, outPeak: 0, srcPeak: 0, gain: 1, envelope: 0, mixSeen: 1, instSeen: 1, mediaTime: 3 });
  assert.equal(engine.player.syncs.length, before + 1, 'nothing more once it has stopped');
  s.detachController(p);
});


// ---------------------------------------------------------------- who holds the audio, and who is listened to
const takeovers = (port) => port.sent.filter((m) => m.type === 'takeover').map((m) => m.on);
const playAt = (s, t, extra = {}) => s.onControllerMessage({ type: 'sync', mediaTime: t, wall: Date.now(), rate: 1, playing: true, ad: false, ...extra });

// The report behind this: a video reloaded (or its tab closed) while it was still being processed
// played the original and the transposed instrumental together when it was opened again. Progress
// events arrive whether a page is attached or not; the one after the page had gone recorded "we
// hold the audio" with nobody to tell, and the next page, finding it already so, was never told.
test('a page that left while the video was still processing is told to hand its audio over when it comes back', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 't1', duration: 30, title: 't' });
  const b = s.buffers, part = Math.floor(b.numBlocks * 2 / 3);
  b.mixReady.fill(1, 0, part); b.instReady.fill(1, 0, part);
  const p1 = makePort();
  await s.attachController(p1, { settings: v10 });
  playAt(s, 2);
  assert.deepEqual(takeovers(p1), [true]);
  s.detachController(p1); // reloaded while the bar is still moving
  s.onWorkerEvent({ type: 'progress', processedChunks: 5, numChunks: 9 }); // the job carries on without a page
  assert.equal(s.takeover, false, 'nobody attached: nothing is held');
  b.mixReady.fill(1); b.instReady.fill(1);
  s.onWorkerEvent({ type: 'done' });
  const p2 = makePort();
  await s.attachController(p2, { settings: v10 });
  playAt(s, 1);
  assert.deepEqual(takeovers(p2), [true], 'the new page is told');
  assert.equal(lastParams(engine).gain, 0, 'and we stay silent until it says it has silenced itself');
  s.onControllerMessage({ type: 'vol', volume: 0.6, muted: false, takeover: true });
  assert.equal(lastParams(engine).gain, 0.6);
  s.detachController(p2);
});

test('a session kept from an earlier page starts the next page from scratch: nothing held, no position, no hand-back running', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 't2', duration: 30, title: 't' });
  s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1);
  const p1 = makePort();
  await s.attachController(p1, { settings: v10 });
  playAt(s, 28);
  s.handBack(Date.now(), 'something about the end of the track', null, 'content');
  s.detachController(p1);
  const p2 = makePort();
  await s.attachController(p2, { settings: v10 });
  assert.equal(s.lastSync, null, "the old page's position is not this page's");
  assert.equal(s.silenceUntil, 0);
  playAt(s, 0.5);
  assert.deepEqual(takeovers(p2), [true], 'taken at once: the wait belonged to the page before');
  s.detachController(p2);
});

test('a page that is not in the state it was told is told again', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 't3', duration: 30, title: 't' });
  s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1);
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  playAt(s, 1, { takeover: false });
  assert.deepEqual(takeovers(p), [true]);
  playAt(s, 1.2, { takeover: false });
  assert.deepEqual(takeovers(p), [true], 'the message is still on its way: not repeated at once');
  s.takeoverSentAt = Date.now() - 1500; // ... but a second later the page still plays its own audio (the player moved to another element, say)
  playAt(s, 2.7, { takeover: false });
  assert.deepEqual(takeovers(p), [true, true], 'told again');
  assert.equal(lastParams(engine).gain, 0, 'and silent meanwhile');
  playAt(s, 2.9, { takeover: true });
  assert.equal(lastParams(engine).gain, 1, 'audible once the page says it is silent');
  s.takeoverSentAt = Date.now() - 1500;
  playAt(s, 4.4, { takeover: true });
  assert.deepEqual(takeovers(p), [true, true], 'in step: nothing more to say');
  s.detachController(p);
});

test('only the page that drives the video is listened to, and it is told when another takes over', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 't4', duration: 30, title: 't' });
  s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1);
  const p1 = makePort(), p2 = makePort();
  await s.attachController(p1, { settings: v10 });
  s.onControllerMessage({ type: 'sync', mediaTime: 5, wall: Date.now(), rate: 1, playing: true }, p1);
  await s.attachController(p2, { settings: v10 }); // the same video in a second tab
  assert.ok(p1.sent.some((m) => m.type === 'displaced'), 'the first tab is told');
  s.onControllerMessage({ type: 'sync', mediaTime: 20, wall: Date.now(), rate: 1, playing: true }, p2);
  s.onControllerMessage({ type: 'sync', mediaTime: 5.3, wall: Date.now(), rate: 1, playing: true }, p1);
  assert.equal(s.lastSync.mediaTime, 20, "the first tab's position reports no longer steer the clock");
  s.onControllerMessage({ type: 'settings', settings: { ...v10, semitones: 5 } }, p1);
  assert.equal(s.settings.semitones, 0);
  s.onControllerMessage({ type: 'bye' }, p1); // the first tab navigates away
  assert.ok(s.controller === p2, 'its goodbye does not detach the tab that took over');
  s.onControllerMessage({ type: 'bye' }, p2);
  assert.equal(s.controller, null);
});

test('a tab that opens, or carries on playing, does not take the audio output from the one being listened to', async () => {
  const engine = makeEngine();
  const a = new Session(engine, { videoId: 'ta', duration: 30, title: 'a' });
  const b = new Session(engine, { videoId: 'tb', duration: 30, title: 'b' });
  for (const s of [a, b]) { s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1); }
  const pa = makePort(), pb = makePort();
  await a.attachController(pa, { settings: v10 });
  playAt(a, 3);
  assert.ok(engine.active === a);
  await b.attachController(pb, { settings: v10 }); // a second watch tab finishes loading in the background
  assert.ok(engine.active === a, 'attaching does not take the output from a playing tab');
  b.onControllerMessage({ type: 'sync', mediaTime: 0, wall: Date.now(), rate: 1, playing: false });
  assert.ok(engine.active === a);
  playAt(b, 0.2); // ... until the person starts it
  assert.ok(engine.active === b, 'what starts playing takes the output');
  playAt(a, 3.5); playAt(a, 3.8);
  assert.ok(engine.active === b, 'what merely carries on does not take it back, report after report');
  b.onControllerMessage({ type: 'sync', mediaTime: 1, wall: Date.now(), rate: 1, playing: false });
  playAt(a, 4.1);
  assert.ok(engine.active === a, 'once the other has stopped, it does');
  a.detachController(pa); b.detachController(pb);
});

test('a seek ends a hand-back that was about the old place, not one about the audio path', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 't5', duration: 30, title: 't' });
  s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1);
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  playAt(s, 5);
  s.handBack(Date.now(), 'the processed audio for this part was empty; it is being processed again', null, 'content');
  assert.equal(s.takeover, false);
  playAt(s, 5.2);
  assert.equal(s.takeover, false, 'still the same place');
  playAt(s, 20); // the person skips ahead
  assert.equal(s.takeover, true, 'another place: taken again');
  s.handBack(Date.now(), 'the audio output stopped; it is being restarted', null, 'output');
  playAt(s, 2);
  assert.equal(s.takeover, false, 'a broken output is no better elsewhere in the track');
  s.detachController(p);
});

test('a session the engine has let go does nothing more', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 't6', duration: 30, title: 't' });
  s.buffers.mixReady.fill(1, 0, 300); s.buffers.instReady.fill(1, 0, 300); // the first seven seconds are done
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  playAt(s, 1);
  assert.equal(s.needsProcessing, true);
  s.drop();
  assert.deepEqual(takeovers(p), [true, false], 'the page takes its audio back');
  assert.equal(s.needsProcessing, false, 'no job is started for it again');
  const before = s.lastSync;
  playAt(s, 9);
  assert.ok(s.lastSync === before, 'and it no longer follows the page');
  assert.equal(s.stateTimer, null);
});

test('a cache load that arrives after the stores were emptied for another model is discarded', async () => {
  let release;
  const st = stores(10, (x, blk, a) => { a.instL[x] = a.instR[x] = 1234; });
  const inst = { totalSamples: st.n, instL: st.instL.buffer, instR: st.instR.buffer, instReady: new Uint8Array(st.nb).fill(1).buffer };
  const engine = makeEngine({ cache: { load: () => new Promise((r) => { release = () => r(inst); }), save: async () => true, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'g1', duration: 10, title: 't' });
  s.settings = { ...v10 };
  const loading = s.loadInstFromCache(); // Inst HQ 5's output, slow to arrive
  s.instGen++; // meanwhile the model was changed and the stores emptied (see switchOutput)
  s.outputFor = { modelId: 'inst_hq_3', quality: 'high' };
  release();
  await loading;
  assert.equal(s.buffers.instReady[10], 0, "the old model's blocks are not merged into the new model's stores");
  assert.equal(s.outputFor.modelId, 'inst_hq_3', 'and what the stores hold is not relabelled');
});

test('a cache load that arrives under a running job ends it, so the track is not processed all over again', async () => {
  let release;
  const st = stores(10, (x, blk, a) => { a.instL[x] = a.instR[x] = 1234; });
  const inst = { totalSamples: st.n, instL: st.instL.buffer, instR: st.instR.buffer, instReady: new Uint8Array(st.nb).fill(1).buffer };
  const engine = makeEngine({ cache: { load: () => new Promise((r) => { release = () => r(inst); }), save: async () => true, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'g2', duration: 10, title: 't' });
  s.settings = { ...v10 };
  const loading = s.loadInstFromCache();
  engine.separator.current = s; // the attach did not wait, and a job was started on the empty stores
  const cancels = engine.separator.cancels;
  release();
  await loading;
  assert.equal(s.complete, true, 'the cache supplied the whole track');
  assert.ok(engine.separator.cancels > cancels, 'the job that read the empty bitmap is ended');
});

test('what a session saves is marked with the cache it was made for', async () => {
  const saved = [];
  const engine = makeEngine({ cache: { epoch: 7, load: async () => null, save: async (r, epoch) => { saved.push([r.key, epoch]); return true; }, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'g3', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  s.buffers.mixReady.fill(1, 0, 5); s.buffers.instReady.fill(1, 0, 5); s.dirtyMix = true; s.dirtyInst = true;
  await s.persist();
  assert.equal(saved.length, 2);
  for (const [key, epoch] of saved) assert.equal(epoch, 7, key + ' carries the epoch of the cache it was made for');
  engine.cache.epoch = 8; // the cache is cleared
  s.dirtyMix = true; s.dirtyInst = true;
  await s.persist();
  assert.equal(saved.length, 2, 'nothing of a session from before the clear is written back');
  s.detachController(p);
});

// A job that has caught up with the fetched audio waits; the worker says so, and says when it is
// at work again. The session used to stay "waiting" for the rest of the job: the panel said
// "Waiting for more audio…" while it was processing, and the stall watchdog looked away.
test('a job that waited for audio and carries on counts as running again', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'j1', duration: 30, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  s.onWorkerEvent({ type: 'backend', backend: 'webgpu' });
  assert.equal(s.jobState, 'running');
  s.onWorkerEvent({ type: 'waiting' });
  assert.equal(s.jobState, 'waiting');
  assert.match(s.snapshot().detail, /Waiting for more audio/);
  s.onWorkerEvent({ type: 'running' });
  assert.equal(s.jobState, 'running');
  assert.doesNotMatch(String(s.snapshot().detail), /Waiting for more audio/);
  s.detachController(p);
});

// Found in review of the change that introduced drop(): the model was changed, and the cache
// cleared before the switch had finished. The switch's cache load came back without saying what
// the stores hold, the check after it still saw the old settings, and the switch began again --
// for ever, zero-filling the whole track on every round.
test('a model switch on a session that is let go meanwhile ends there', async () => {
  let release, loads = 0;
  const engine = makeEngine({ cache: { load: (k) => { loads++; return k.endsWith('|mix') ? Promise.resolve(null) : new Promise((r) => { release = () => r(null); }); }, save: async () => true, touch() {}, clear() {} } });
  const s = new Session(engine, { videoId: 'sw1', duration: 10, title: 't' });
  const p = makePort();
  const attached = s.attachController(p, { settings: v10 });
  for (let i = 0; i < 5 && !release; i++) await tick();
  release(); await attached; // nothing cached
  const before = loads;
  s.onControllerMessage({ type: 'settings', settings: { ...v10, modelId: 'inst_hq_3' } }); // the switch begins and waits for the cache
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(s.switching, true);
  s.drop(); // "Clear cache"
  release();
  for (let i = 0; i < 50; i++) await tick();
  assert.equal(s.switching, false, 'the switch has ended');
  assert.ok(loads - before <= 1, `and did not start over (${loads - before} cache reads)`);
});

// ------------------------------------------------------------------ the debug log
test('the takeover leaves its steps in the debug log, in order: asked, confirmed, audible', async () => {
  vm.runInThisContext(readFileSync(new URL('../src/shared/log.js', import.meta.url), 'utf8'));
  const log = globalThis.VRX.dlog = globalThis.VRX.log.createLog({ origin: 'e' });
  try {
    const engine = makeEngine();
    const s = new Session(engine, { videoId: 'vlog', duration: 10, title: 't' });
    const port = makePort();
    await s.attachController(port, { settings: { enabled: true, semitones: 3, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
    s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1);
    const said = () => log.entries().filter((e) => e.s === 'session' && e.v === 'vlog').map((e) => e.m);
    s.onControllerMessage({ type: 'sync', reason: 'playing', mediaTime: 1, wall: Date.now(), rate: 1, playing: true, takeover: false });
    assert.ok(said().includes('player: playing'), said().join(' | '));
    assert.ok(said().includes('asking the page for its audio'));
    assert.ok(!said().includes('engine audible'), 'not audible before the page has confirmed');
    s.onControllerMessage({ type: 'vol', volume: 0.8, muted: false, takeover: true });
    const lines = said();
    const asked = lines.indexOf('asking the page for its audio'), confirmed = lines.indexOf('the page confirms its own audio is silent'), audible = lines.indexOf('engine audible');
    assert.ok(asked >= 0 && confirmed > asked && audible > confirmed, lines.join(' | '));
    const why = log.entries().find((e) => e.m === 'asking the page for its audio');
    assert.equal(why.d.why, 'audio is at hand at the playhead');
    // and the way back: the page detaches
    s.detachController(port);
    const after = said();
    assert.ok(after.indexOf('giving the page its audio back') > audible);
    assert.ok(after.indexOf('engine silent') > audible);
    assert.ok(after.includes('page detached'));
  } finally { delete globalThis.VRX.dlog; }
});

test('a session writes nothing, and breaks nothing, where there is no debug log', async () => {
  assert.equal(globalThis.VRX.dlog, undefined);
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'vnolog', duration: 10, title: 't' });
  const port = makePort();
  await s.attachController(port, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  s.onControllerMessage({ type: 'sync', reason: 'playing', mediaTime: 1, wall: Date.now(), rate: 1, playing: true, takeover: false });
  assert.equal(typeof s.debugInfo().videoId, 'string');
  s.detachController(port);
});

// ------------------------------------------------------------------ the background fetch, as the panel tells it
// From a real run: after "Clear cache" the first two ways of fetching in the background never
// started, the panel said "Waiting for more audio to be fetched…" for two minutes, and it read
// as stuck. A sign of life from the helper's player used to be enough to drop the "starting"
// line; now only its audio is, and a later attempt says which attempt it is.
test('until a background fetch attempt delivers audio, the panel says that it is being tried, and which attempt it is', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'vhelp', duration: 60, title: 't' });
  const port = makePort();
  await s.attachController(port, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  s.jobState = 'waiting';
  assert.equal(s.snapshot().detail, 'Waiting for more audio to be fetched…');
  const helper = makePort();
  s.onControllerMessage({ type: 'embed-started', kind: 'embed-nocookie', attempt: 1, of: 4 });
  s.attachCapture(helper, { source: 'embed' });
  assert.equal(s.snapshot().detail, 'Starting the background fetch (cookieless embed)…');
  // its player is alive and says so, but nothing has been fetched through it
  s.onCaptureMessage(helper, { type: 'embed', event: 'progress', paused: true, readyState: 0, currentTime: 0, buffered: [], fetchedTo: 0, duration: 60 });
  assert.equal(s.snapshot().detail, 'Starting the background fetch (cookieless embed)…', 'a sign of life is not audio');
  assert.equal(port.sent.filter((m) => m.type === 'embed-progress').length, 0, 'and the page is not told that it is delivering');
  // that way is given up on; the next one starts
  s.detachCapture(helper);
  const helper2 = makePort();
  s.onControllerMessage({ type: 'embed-started', kind: 'watch-iframe', attempt: 3, of: 4 });
  s.attachCapture(helper2, { source: 'embed' });
  assert.equal(s.snapshot().detail, 'Fetching the rest of the audio in the background: attempt 3 of 4 (hidden watch page)…');
  // its audio arrives
  s.store.ingest = () => 1; s.decoder.pump = () => {};
  s.onCaptureMessage(helper2, { type: 'seg', key: 'k', mime: 'audio/webm', b64: 'AAAA' });
  const told = port.sent.filter((m) => m.type === 'embed-progress');
  assert.equal(told.length, 1);
  assert.equal(told[0].audio, true, 'the page hears that audio is arriving, which is what it remembers this way of fetching by');
  assert.equal(s.snapshot().detail, 'Waiting for more audio to be fetched…', 'the attempt line has done its job');
  s.detachController(port);
});

test('what the background fetch player says about itself is logged when it changes, not on every report', async () => {
  vm.runInThisContext(readFileSync(new URL('../src/shared/log.js', import.meta.url), 'utf8'));
  const log = globalThis.VRX.dlog = globalThis.VRX.log.createLog({ origin: 'e' });
  try {
    const engine = makeEngine();
    const s = new Session(engine, { videoId: 'vdiag', duration: 60, title: 't' });
    const port = makePort(), helper = makePort();
    await s.attachController(port, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
    s.onControllerMessage({ type: 'embed-started', kind: 'embed-iframe', attempt: 2, of: 4 });
    s.attachCapture(helper, { source: 'embed' });
    const report = { type: 'embed', event: 'progress', paused: true, readyState: 0, networkState: 0, currentTime: 0, buffered: [], fetchedTo: 0, duration: 60, state: -1, source: 'none', appends: 0, audioAppends: 0, sourceBuffers: 0, kicks: 3, autoplay: false, text: 'Video unavailable' };
    for (let i = 0; i < 5; i++) s.onCaptureMessage(helper, report);
    const lines = () => log.entries().filter((e) => e.m.startsWith('background fetch player'));
    assert.equal(lines().length, 1, 'the same state five times is one line');
    const d = lines()[0].d;
    assert.equal(lines()[0].m, 'background fetch player: paused');
    assert.deepEqual({ kind: d.kind, readyState: d.readyState, playerState: d.playerState, mediaFrom: d.mediaFrom, audioAppends: d.audioAppends, playAttempts: d.playAttempts, autoplayAllowed: d.autoplayAllowed, deliveredToEngine: d.deliveredToEngine, pageSays: d.pageSays },
      { kind: 'embed-iframe', readyState: 0, playerState: -1, mediaFrom: 'none', audioAppends: 0, playAttempts: 3, autoplayAllowed: false, deliveredToEngine: false, pageSays: 'Video unavailable' });
    s.detachController(port);
  } finally { delete globalThis.VRX.dlog; }
});

test('what was processed from audio decoded without its lead-in is processed again once it has been decoded properly', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'vcold', duration: 60, title: 't' });
  const port = makePort();
  await s.attachController(port, { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  s.buffers.mixReady.fill(1); s.buffers.instReady.fill(1);
  const asked = engine.separator.requests.length;
  const from = 44100 * 10, to = from + 4410; // 100 ms rewritten at 0:10
  s.onDecodeProgress({ decoded: [[0, 60]], rewrote: [[from, to]] });
  const b0 = Math.floor(from / 1024), b1 = Math.floor((to - 1) / 1024);
  for (let blk = b0; blk <= b1; blk++) assert.equal(s.buffers.instReady[blk], 0, 'block ' + blk + ' is to be processed again');
  assert.equal(s.buffers.instReady[b0 - 1], 1, 'and nothing before it');
  assert.equal(s.buffers.instReady[b1 + 1], 1, 'or after it');
  assert.ok(engine.separator.requests.length > asked, 'the job is told there is work again');
  assert.equal(s.complete, false);
  // nothing processed there yet: nothing to redo, and the job is left alone
  const s2 = new Session(makeEngine(), { videoId: 'vcold2', duration: 60, title: 't' });
  await s2.attachController(makePort(), { settings: { enabled: true, semitones: 0, vocalLevel: 0, modelId: 'inst_hq_5', quality: 'high' } });
  s2.buffers.mixReady.fill(1);
  const cancels = s2.engine.separator.cancels;
  s2.onDecodeProgress({ decoded: [[0, 60]], rewrote: [[from, to]] });
  assert.equal(s2.engine.separator.cancels, cancels, 'no job is interrupted for it');
  s.detachController(port);
});

// From a debug log: YouTube's player gave a video's length as 232 s right after autoplay had moved
// on to it, and as 232.161 s after a page load (and 267 against 266.941 for another). The track
// saved under the one was "there, for another length: not used" under the other.
test('a track saved when the video was reported a fraction of a second longer or shorter is this video\'s track', async () => {
  const saved = stores(232.161, (x, blk, a) => { a.mixL[x] = a.mixR[x] = tone(x); a.instL[x] = a.instR[x] = 7 + (x % 5); });
  const record = (st) => ({
    mix: { totalSamples: st.n, mixL: st.mixL.buffer, mixR: st.mixR.buffer, mixReady: new Uint8Array(st.nb).fill(1).buffer },
    inst: { totalSamples: st.n, instL: st.instL.buffer, instR: st.instR.buffer, instReady: new Uint8Array(st.nb).fill(1).buffer, complete: true },
  });
  const cacheOf = (rec) => ({ load: async (k) => (k.endsWith('|mix') ? rec.mix : rec.inst), save: async () => true, touch() {}, clear() {} });
  const open = async (rec, duration) => {
    const engine = makeEngine({ cache: cacheOf(rec) });
    const s = new Session(engine, { videoId: 'len', duration, title: 't' });
    const p = makePort();
    await s.attachController(p, { settings: v10 });
    return { s, p, engine };
  };
  // saved at 232.161 s, opened as 232 s: the last 0.161 s is left off
  let { s, p, engine } = await open(record(saved), 232);
  assert.equal(s.totalSamples, 232 * SR);
  assert.equal(s.complete, true, 'the whole track is there');
  assert.equal(s.fromCache, true);
  assert.equal(s.decoder.isComplete(), true, 'nothing is left to fetch');
  assert.equal(engine.separator.requests.length, 0, 'and nothing to process');
  for (const x of [0, 12345, s.totalSamples - 1]) { assert.equal(s.buffers.mixL[x], saved.mixL[x]); assert.equal(s.buffers.instL[x], saved.instL[x]); }
  s.detachController(p);
  // saved at 232 s, opened as 232.161 s: it ends in silence, and counts as finished all the same
  const shorter = stores(232, (x, blk, a) => { a.mixL[x] = a.mixR[x] = tone(x); a.instL[x] = a.instR[x] = 7 + (x % 5); });
  ({ s, p, engine } = await open(record(shorter), 232.161));
  assert.equal(s.totalSamples, Math.round(232.161 * SR));
  assert.equal(s.complete, true);
  assert.equal(s.decoder.isComplete(), true);
  assert.equal(engine.separator.requests.length, 0);
  assert.equal(s.buffers.instL[shorter.n - 1], shorter.instL[shorter.n - 1]);
  assert.equal(s.buffers.mixL[shorter.n + 100], 0, 'past the saved end: silence');
  assert.equal(s.buffers.instL[s.totalSamples - 1], 0);
  s.detachController(p);
  // a record that is not finished stays unfinished past its end
  const half = record(shorter);
  half.inst.instReady = new Uint8Array(shorter.nb).fill(1).fill(0, shorter.nb - 40).buffer; half.inst.complete = false;
  ({ s, p, engine } = await open(half, 232.161));
  assert.equal(s.complete, false);
  assert.equal(s.buffers.instReady[s.buffers.numBlocks - 1], 0, 'what lies past its end is as unfinished as its last block');
  assert.ok(engine.separator.requests.includes(s), 'the rest is processed');
  s.detachController(p);
  // another video's length altogether is still not used
  ({ s, p, engine } = await open(record(saved), 233));
  assert.equal(s.complete, false);
  assert.equal(s.buffers.countReady(s.buffers.mixReady), 0);
  s.detachController(p);
});

// From the debug logs: an embedded player that never started was waited for until its half
// minute was up, twenty play attempts and twenty seconds after it had become plain that it would not.
test('the page is told when the background fetch player has been asked to play as often as it will be and has loaded nothing', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'inert', duration: 10, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  const helper = makePort();
  s.capturePorts.set(helper, { id: 'h1' });
  s.onControllerMessage({ type: 'embed-started', kind: 'embed-nocookie', attempt: 1, of: 4 });
  const report = (extra) => s.onCaptureMessage(helper, { type: 'embed', event: 'progress', paused: true, readyState: 0, networkState: 0, state: -1, source: 'none', sourceBuffers: 0, appends: 0, audioAppends: 0, ...extra });
  const keepalives = () => p.sent.filter((m) => m.type === 'embed-keepalive');
  report({ kicks: 5 });
  assert.equal(keepalives().pop().inert, undefined, 'still being asked to play');
  report({ kicks: 20 });
  assert.equal(keepalives().pop().inert, true);
  report({ kicks: 20, networkState: 2, source: 'blob' });
  assert.equal(keepalives().pop().inert, undefined, 'it has started loading after all');
  s.detachController(p);
});

// From a later debug log: after every seek the clock was "moved" by the start lag at the moment of
// the start, because the periodic report that came just before 'seeked' had started playback.
test('the engine is told which report is the first to find the video playing again', async () => {
  const engine = makeEngine();
  const s = new Session(engine, { videoId: 'first', duration: 100, title: 't' });
  const p = makePort();
  await s.attachController(p, { settings: v10 });
  const sync = (reason, mediaTime, playing) => { s.onControllerMessage({ type: 'sync', reason, mediaTime, wall: Date.now(), rate: 1, playing, takeover: false }); return engine.player.syncs[engine.player.syncs.length - 1]; };
  assert.equal(sync('start', 1.0, true).started, undefined, 'the reading taken on attaching: nothing came before it');
  assert.equal(sync('timeupdate', 1.2, true).started, undefined, 'carrying on');
  assert.equal(sync('pause', 1.3, false).started, undefined);
  assert.equal(sync('seeking', 60, false).started, undefined);
  assert.equal(sync('timeupdate', 60, true).started, true, 'the periodic report that comes before seeked is the first to find it playing');
  assert.equal(sync('seeked', 60, true).started, undefined, 'the event after it is the same start: its reason says so already');
  assert.equal(sync('playing', 60.002, true).started, undefined);
  assert.equal(sync('pause', 61, false).started, undefined);
  assert.equal(sync('play', 61.05, true).started, true);
  assert.equal(s.lastSync.started, undefined, 'the mark is for the audio output only: the session keeps the report as the page sent it');
  s.detachController(p);
});
