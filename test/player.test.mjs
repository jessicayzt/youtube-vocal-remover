// How the engine maps the page's position onto its audio clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { heardCtxTime, Player } from '../src/offscreen/player.js';

test('no output timestamp yet (zeros) falls back to the render clock minus the latency', () => {
  const t = heardCtxTime({ ts: { contextTime: 0, performanceTime: 0 }, perfNow: 50000, currentTime: 12, latency: 0.05, ageMs: 20 });
  assert.ok(Math.abs(t - (12 - 0.05 - 0.02)) < 1e-9, String(t));
});

test('a consistent timestamp is used', () => {
  // heard clock 11.95 at perf 49990 ms; now perf 50000: heard now 11.96; the position is 20 ms old
  const t = heardCtxTime({ ts: { contextTime: 11.95, performanceTime: 49990 }, perfNow: 50000, currentTime: 12, latency: 0.05, ageMs: 20 });
  assert.ok(Math.abs(t - 11.94) < 1e-9, String(t));
});

test('a stale or absurd timestamp is not trusted', () => {
  const t = heardCtxTime({ ts: { contextTime: 3, performanceTime: 1000 }, perfNow: 50000, currentTime: 12, latency: 0.05, ageMs: 0 });
  assert.ok(Math.abs(t - 11.95) < 1e-9, 'fallback: ' + t);
});

test('the latency is subtracted: what is rendered now is heard later', () => {
  const t = heardCtxTime({ ts: null, perfNow: 0, currentTime: 10, latency: 0.2, ageMs: 0 });
  assert.ok(t < 10, String(t));
});

// The regression: performance.timeOrigin + performance.now() stops while the computer sleeps, per
// document, so the engine's long-lived document and a page loaded after a sleep disagreed by the
// length of the sleep, and the playback thread read the track that far away: green and silent.
test('positions cross from the page to the engine on Date.now()', () => {
  const strip = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const content = strip(readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8'));
  assert.match(content, /const wall = \(\) => Date\.now\(\);/);
  for (const f of ['session.js', 'player.js']) {
    const src = strip(readFileSync(new URL('../src/offscreen/' + f, import.meta.url), 'utf8'));
    assert.doesNotMatch(src, /timeOrigin/, f + ' must not compare per-document clocks with the page');
  }
});

test('the separation worker checks both passes and the audio before storing a chunk, and publishes blocks atomically', () => {
  const w = readFileSync(new URL('../src/offscreen/separator-worker.js', import.meta.url), 'utf8');
  assert.match(w, /checker\.output\(in1, outData, audible\)/);
  assert.match(w, /checker\.output\(in2, d2, audible\)/);
  assert.match(w, /checker\.audio\(cl, cr, oL, oR\);\s*\n\s*acc\.addChunkOutput\(k, oL, oR\);/);
  assert.match(w, /Atomics\.store\(instReady, b, 1\)/);
});

test('the separation worker says when it is at work again after waiting, and announces the backend before its first inference', () => {
  const w = readFileSync(new URL('../src/offscreen/separator-worker.js', import.meta.url), 'utf8');
  // waiting -> running: the stall watchdog only watches a job that says it is running
  assert.match(w, /if \(waiting\) \{ waiting = false; post\(\{ type: 'running', jobId: j\.id \}\); \}/);
  // the self-check is the backend's first inference: it says so before it starts (the scheduler then allows it the
  // first chunk's time), and the backend is announced only once it has passed
  assert.match(w, /if \(!entry\.probed\) \{ post\(\{ type: 'probing', jobId: j\.id \}\); await probeBackend\(entry, grid, stft\); entry\.probed = true; \}/);
  assert.ok(w.indexOf('await probeBackend(entry, grid, stft)') < w.indexOf("post({ type: 'backend'"), 'backend announced after the self-check');
  // a job for a video in the background gives way after every chunk
  assert.match(w, /j\.yield \|\| \(j\.playing && aheadSeconds\(\) >= PACE_AHEAD_SECONDS\)/);
});

// An audio output whose start-up never settles (a resume() or module load hanging on a machine
// short of memory) left the original playing under a green bar for good: nothing retried it.
test('a start-up that hangs is replaced, and the abandoned one cannot take over when it finally finishes', async () => {
  const contexts = [];
  let releaseFirst;
  globalThis.chrome = { runtime: { getURL: (p) => p } };
  globalThis.AudioContext = class {
    constructor() {
      this.state = 'running'; this.currentTime = 0; this.destination = {};
      const idx = contexts.push(this) - 1;
      this.audioWorklet = { addModule: () => (idx === 0 ? new Promise((r) => { releaseFirst = r; }) : Promise.resolve()) };
    }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
  };
  globalThis.AudioWorkletNode = class {
    constructor() { this.port = { postMessage() {}, set onmessage(f) { setTimeout(() => f({ data: { type: 'ready' } }), 0); } }; }
    connect() {}
  };
  const p = new Player();
  p.init();
  p.initStartedAt = Date.now() - 21000; // hanging for 21 s
  p.ensureRunning();
  await p.restarting;
  assert.equal(p.ready, true, 'the replacement started');
  assert.equal(p.ctx, contexts[1]);
  assert.equal(contexts[0].state, 'closed', 'the hung one was closed');
  releaseFirst();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p.ctx, contexts[1], 'and the abandoned start-up did not take over');
  delete globalThis.AudioContext; delete globalThis.AudioWorkletNode; delete globalThis.chrome;
});

// From a debug log: after every play and every seek the page's clock started 43 to 44 ms late, and
// the playback thread moved its own a second later. It has to be told which reports are the
// player itself starting (it then allows for that), and which are readings of a player that runs.
test('the playback thread is told which position reports are the player starting or carrying on', () => {
  const p = new Player();
  const session = {};
  const posted = [];
  p.ready = true; p.bound = session;
  p.ctx = { currentTime: 10, baseLatency: 0.02, outputLatency: 0.06, getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }) };
  p.node = { port: { postMessage: (m) => posted.push(m) } };
  const send = (reason, playing = true) => { p.sync(session, { mediaTime: 12.5, wall: Date.now(), rate: 1, playing, reason }); return posted[posted.length - 1]; };
  for (const reason of ['play', 'playing', 'seeked']) {
    const m = send(reason);
    assert.equal(m.fresh, true, reason);
    assert.equal(m.soft, false, reason);
    assert.equal(m.mediaTime, 12.5, 'the position goes over as the page gave it');
  }
  for (const reason of ['start', 'state', 'element', 'resync', 'ratechange', 'pause', 'seeking', 'waiting', 'stop']) assert.equal(send(reason).fresh, false, reason);
  for (const reason of ['timeupdate', 'tick']) { const m = send(reason); assert.equal(m.soft, true, reason); assert.equal(m.fresh, false, reason); }
  // A later log: after a seek a periodic report reaches the engine just before 'seeked' does, and
  // is the first to find the video playing. That report is the player starting too -- it was
  // taken for a reading of a running player, and the event then moved the clock by the start lag.
  const first = (reason, playing = true) => { p.sync(session, { mediaTime: 12.5, wall: Date.now(), rate: 1, playing, reason, started: true }); return posted[posted.length - 1]; };
  let m = first('timeupdate');
  assert.equal(m.fresh, true, 'the first report to find it playing again');
  assert.equal(m.soft, false, 'is not weighed with the periodic ones: it starts playback');
  assert.equal(first('stalled').fresh, true, 'whatever made the page send it');
  for (const reason of ['start', 'state', 'element', 'resync', 'tick']) assert.equal(first(reason).fresh, false, reason + ': a reading taken at a moment of our own choosing, of a player that may have been running a while');
  assert.equal(first('tick').soft, true);
  assert.equal(first('pause', false).fresh, false, 'nothing starts on a report that it is not playing');
});
