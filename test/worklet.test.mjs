// Runs the playback AudioWorkletProcessor under Node with stubs for the audio-thread globals,
// including the real Signalsmith Stretch WASM. Covers the mixing rules (which store is audible
// when), the video-clock mapping, and the transpose/rate path.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const SR = 44100, BS = 1024, SCALE = 21845;
globalThis.sampleRate = SR;
globalThis.currentTime = 0;
let Registered = null;
globalThis.registerProcessor = (name, cls) => { if (name === 'vrx-player') Registered = cls; };
const sent = [];
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { onmessage: null, postMessage: (m) => sent.push(m) }; } };
await import('../src/offscreen/player-worklet.js');

const total = SR * 2, nb = Math.ceil(total / BS);
const sab = (n) => new SharedArrayBuffer(n);
const mixL = new Int16Array(sab(total * 2)), mixR = new Int16Array(sab(total * 2));
const instL = new Int16Array(sab(total * 2)), instR = new Int16Array(sab(total * 2));
const mixReady = new Uint8Array(sab(nb)), instReady = new Uint8Array(sab(nb));
for (let i = 0; i < total; i++) {
  const t = i / SR;
  mixL[i] = mixR[i] = Math.round(SCALE * 0.5 * Math.sin(2 * Math.PI * 440 * t));   // "mixture"
  instL[i] = instR[i] = Math.round(SCALE * 0.25 * Math.sin(2 * Math.PI * 220 * t)); // "instrumental"
}

const bufferMessage = () => ({
  type: 'buffers', totalSamples: total, blockSize: BS, scale: SCALE,
  mixL: mixL.buffer, mixR: mixR.buffer, instL: instL.buffer, instR: instR.buffer,
  mixReady: mixReady.buffer, instReady: instReady.buffer,
});

let proc;
before(async () => {
  assert.ok(Registered, 'processor registered');
  proc = new Registered();
  for (let i = 0; i < 400 && !proc.wasmReady; i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(proc.wasmReady, 'stretch WASM loaded');
  proc.onMessage(bufferMessage());
});

function render(ctxTime) {
  globalThis.currentTime = ctxTime;
  const L = new Float32Array(128), R = new Float32Array(128);
  proc.process([], [[L, R]]);
  return L;
}
/** Play from `mediaTime` and return the block after the start fade has opened. */
function playBlock(mediaTime, ctxBase) {
  proc.onMessage({ type: 'sync', mediaTime, ctxTime: ctxBase, rate: 1, playing: true });
  for (let i = 0; i < 4; i++) render(ctxBase + i * 128 / SR);
  return { out: render(ctxBase + 4 * 128 / SR), at: Math.round((mediaTime + 4 * 128 / SR) * SR) };
}
/**
 * Like playBlock, but first lets the smoothed gain, the start envelope and the stretch crossfade
 * converge, so the sampled block reflects the mix alone rather than whatever the previous test
 * left those at. Then it re-anchors the clock so the sampled block sits at a known position.
 */
function playSettled(mediaTime, ctxBase, tail = 10) {
  proc.onMessage({ type: 'sync', mediaTime, ctxTime: ctxBase, rate: 1, playing: true });
  for (let i = 0; i < 140; i++) render(ctxBase + i * 128 / SR);
  const ctx2 = ctxBase + 200 * 128 / SR;
  proc.onMessage({ type: 'sync', mediaTime, ctxTime: ctx2, rate: 1, playing: true });
  for (let i = 0; i < tail; i++) render(ctx2 + i * 128 / SR);
  return { out: render(ctx2 + tail * 128 / SR), at: Math.round((mediaTime + tail * 128 / SR) * SR) };
}
const maxDiff = (out, ref, at) => { let m = 0; for (let i = 0; i < out.length; i++) m = Math.max(m, Math.abs(out[i] - ref[at + i] / SCALE)); return m; };
const rms = (out) => { let s = 0; for (const v of out) s += v * v; return Math.sqrt(s / out.length); };
const setReady = (mix, inst) => { mixReady.fill(0); instReady.fill(0); if (mix) mixReady.fill(1, mix[0], mix[1]); if (inst) instReady.fill(1, inst[0], inst[1]); };

test('a processed block plays the instrumental when vocals are removed', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  const { out, at } = playBlock(0.5, 10);
  assert.ok(maxDiff(out, instL, at) < 1e-6, 'output is the instrumental');
});

test('vocals at 100% plays the untouched mixture', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 1 } });
  const { out, at } = playBlock(0.6, 20);
  assert.ok(maxDiff(out, mixL, at) < 1e-6, 'output is the mixture');
});

test('an unprocessed block plays the mixture even with vocals removed', () => {
  setReady([0, nb], [0, 4]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0 } });
  const { out, at } = playBlock(1.6, 30);
  assert.ok(maxDiff(out, mixL, at) < 1e-6, 'output is the mixture');
});

// This is the "green but silent" regression: a block whose instrumental is known (restored from
// cache, or separated before its mixture window was re-decoded) must still be audible.
test('a processed block with no decoded mixture plays the instrumental, not silence', () => {
  setReady(null, [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0 } });
  const { out, at } = playBlock(0.5, 40);
  assert.ok(rms(out) > 0.05, `audible (rms ${rms(out)})`);
  assert.ok(maxDiff(out, instL, at) < 1e-6, 'output is the instrumental');
});

test('a block neither decoded nor processed is silent so the page audio can play', () => {
  setReady([0, 4], [0, 4]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0 } });
  const { out } = playBlock(1.7, 50);
  assert.ok(out.every((v) => Math.abs(v) < 1e-9), 'silent');
});

test('the video clock is followed: jitter is absorbed, a seek re-anchors', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'sync', mediaTime: 1.0, ctxTime: 60, rate: 1, playing: true });
  render(60);
  proc.onMessage({ type: 'sync', mediaTime: 1.0 + 128 / SR + 0.005, ctxTime: 60 + 128 / SR, rate: 1, playing: true });
  assert.equal(proc.timeline.ctx, 60, '5 ms of jitter does not move the anchor');
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 60 + 256 / SR, rate: 1, playing: true });
  assert.equal(proc.timeline.media, 0.2, 'a seek moves the anchor');
  assert.ok(proc.snapFrom, 'and is crossfaded');
  render(60 + 256 / SR);
});

test('transpose shifts pitch and playback rate does not', () => {
  setReady([0, nb], [0, nb]);
  const freqOf = (blocks) => {
    const tail = blocks.slice(60).flatMap((b) => Array.from(b));
    let zc = 0;
    for (let i = 1; i < tail.length; i++) if ((tail[i - 1] < 0) !== (tail[i] < 0)) zc++;
    return zc / 2 / (tail.length / SR);
  };
  proc.onMessage({ type: 'params', params: { vocalLevel: 1, semitones: 3 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.3, ctxTime: 80, rate: 1, playing: true });
  const a = []; for (let i = 0; i < 120; i++) a.push(render(80 + i * 128 / SR));
  const f3 = freqOf(a);
  assert.ok(Math.abs(f3 - 440 * Math.pow(2, 3 / 12)) < 25, `+3 semitones ≈ 523 Hz, got ${f3.toFixed(1)}`);
  proc.onMessage({ type: 'params', params: { semitones: 0 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.3, ctxTime: 100, rate: 1.5, playing: true });
  const b = []; for (let i = 0; i < 120; i++) b.push(render(100 + i * 128 / SR));
  const f1 = freqOf(b);
  assert.ok(Math.abs(f1 - 440) < 25, `1.5x keeps 440 Hz, got ${f1.toFixed(1)}`);
});

// The regression report: transposed audio heard with the setting back at 0. Once the crossfade
// out of the stretch path is over, the output has to be the untouched samples, bit for bit.
test('transpose back to 0 returns to bit-exact passthrough', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 1, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.3, ctxTime: 110, rate: 1, playing: true });
  for (let i = 0; i < 40; i++) render(110 + i * 128 / SR); // well into the stretch path
  assert.ok(proc.stretchMix === 1, 'stretching');
  proc.onMessage({ type: 'params', params: { semitones: 0 } });
  const ctx2 = 110 + 40 * 128 / SR;
  proc.onMessage({ type: 'sync', mediaTime: 0.3, ctxTime: ctx2, rate: 1, playing: true }); // re-anchor so the sampled block is known
  for (let i = 0; i < 20; i++) render(ctx2 + i * 128 / SR); // the 1024-sample crossfade is 8 blocks; leave margin
  assert.equal(proc.stretchMix, 0, 'the stretch path is fully out');
  const out = render(ctx2 + 20 * 128 / SR);
  const at = Math.round((0.3 + 20 * 128 / SR) * SR);
  assert.ok(maxDiff(out, mixL, at) < 1e-6, 'nothing of the stretcher remains in the output');
});

test('pausing fades out to silence', () => {
  proc.onMessage({ type: 'sync', mediaTime: 0.6, ctxTime: 120, rate: 1, playing: false });
  for (let i = 0; i < 6; i++) render(120 + i * 128 / SR);
  assert.ok(render(120 + 6 * 128 / SR).every((v) => v === 0), 'silent');
});

// The engine measures its own output so it can tell that it has gone silent, and say whether the
// audio it read was silent or something after the mix silenced it.
test('the worklet reports what it read and what it emitted', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  sent.length = 0;
  proc.onMessage({ type: 'sync', mediaTime: 0.5, ctxTime: 200, rate: 1, playing: true });
  for (let i = 0; i < 120; i++) render(200 + i * 128 / SR); // past the quarter-second report interval
  const levels = sent.filter((m) => m.type === 'level');
  assert.ok(levels.length >= 1, 'a level report was sent');
  const last = levels[levels.length - 1];
  assert.ok(last.srcPeak > 0.05, `read real audio (${last.srcPeak})`);
  assert.ok(last.outPeak > 0.05, `emitted real audio (${last.outPeak})`);
  assert.equal(last.hasBuffers, true);
  assert.equal(last.playing, true);
});

test('a silenced output is distinguishable from silent source audio', () => {
  setReady([0, nb], [0, nb]);
  // gain 0 is the failure that left processed sections inaudible: the source is fine, the
  // output is not, and the two peaks say so
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, gain: 0 } });
  sent.length = 0;
  proc.onMessage({ type: 'sync', mediaTime: 0.5, ctxTime: 300, rate: 1, playing: true });
  for (let i = 0; i < 400; i++) render(300 + i * 128 / SR); // let the gain smoother settle
  const last = sent.filter((m) => m.type === 'level').pop();
  assert.ok(last.srcPeak > 0.05, 'the audio read from the stores is fine');
  assert.ok(last.outPeak < 1e-4, `nothing came out (${last.outPeak})`);
  proc.onMessage({ type: 'params', params: { gain: 1 } });
});

// An exception out of process() makes the browser drop the processor for good: the extension
// then produces silence forever, whatever else is fixed. Losing the stores mid-fade did exactly
// that, because the fade-out path still read from them.
test('losing the stores mid-playback neither throws nor kills the thread', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, gain: 1 } });
  playBlock(0.5, 400); // playing, envelope open
  proc.onMessage({ type: 'clear' }); // the engine dropped the session
  let out;
  assert.doesNotThrow(() => { for (let i = 0; i < 12; i++) out = render(400 + (5 + i) * 128 / SR); });
  assert.ok(out.every((v) => v === 0), 'silent, not crashed');
  proc.onMessage(bufferMessage());
  const again = playSettled(0.5, 500);
  assert.ok(maxDiff(again.out, instL, again.at) < 1e-6, 'and plays again afterwards');
});

// Fallback for a playback thread that cannot see the shared stores: the engine copies the audio
// in, and what arrives that way takes precedence.
test('audio copied into the playback thread is used when the shared stores show nothing', () => {
  proc.onMessage(bufferMessage()); // resets any previous copies
  setReady(null, null); // the shared stores offer nothing at all
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, gain: 1 } });
  const start = 20, count = 4, at = start * BS, len = count * BS;
  const L = new Int16Array(instL.subarray(at, at + len));
  const R = new Int16Array(instR.subarray(at, at + len));
  proc.onMessage({ type: 'blocks', kind: 'inst', start, count, a: L.buffer, b: R.buffer });
  const { out, at: sampleAt } = playSettled((at + 512) / SR, 600);
  assert.ok(maxDiff(out, instL, sampleAt) < 1e-6, 'plays the copied instrumental');
  sent.length = 0;
  for (let i = 0; i < 120; i++) render(700 + i * 128 / SR);
  const last = sent.filter((m) => m.type === 'level').pop();
  assert.equal(last.pushed, true, 'the report says it is running on copied audio');
  assert.equal(last.instSeen, count, 'and counts only what it can actually see');
});

// ------------------------------------------------------------------ starting, stopping, following the clock
const peakOf = (out) => { let p = 0; for (const v of out) { const a = v < 0 ? -v : v; if (a > p) p = a; } return p; };
const renderMany = (ctx0, count) => { const all = new Float32Array(count * 128); for (let i = 0; i < count; i++) all.set(render(ctx0 + i * 128 / SR), i * 128); return all; };
/** Stop at `ctx` and render until the fade-out is over and the processor idles. */
function stopAndIdle(mediaTime, ctx) {
  proc.onMessage({ type: 'sync', mediaTime, ctxTime: ctx, rate: 1, playing: false });
  for (let i = 0; i < 6; i++) render(ctx + i * 128 / SR);
}

// The report: a fully processed video, transposed, reloaded. The pitch shifter overlaps each
// block with the ones before it and kept them while nothing played, so the first tenth of a
// second after every restart was the audio from wherever playback had last stopped.
test('with the pitch shifter in use, a restart plays nothing of where playback last was', () => {
  setReady([0, 40], [0, 40]); // audio up to 0.93 s, nothing after it
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1000, rate: 1, playing: true });
  assert.ok(peakOf(renderMany(1000, 100)) > 0.1, 'the tone was playing');
  stopAndIdle(0.2 + 100 * 128 / SR, 1000 + 100 * 128 / SR);
  // ... the page reloads, or the person seeks: playback starts where the track holds nothing
  proc.onMessage({ type: 'sync', mediaTime: 1.4, ctxTime: 1010, rate: 1, playing: true });
  const after = peakOf(renderMany(1010, 60));
  assert.ok(after < 1e-4, `nothing of the old position is heard (peak ${after})`);
});

const largestStep = (out) => { let m = 0; for (let i = 1; i < out.length; i++) m = Math.max(m, Math.abs(out[i] - out[i - 1])); return m; };
const NATURAL_STEP = 2 * Math.PI * 220 * Math.pow(2, 3 / 12) / SR * 0.25; // the instrumental (220 Hz at 0.25) transposed by +3, per sample

test('a seek while playing, with the pitch shifter in use, does not blend the old place into the new one', () => {
  setReady([0, 40], [0, 40]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1100, rate: 1, playing: true });
  const before = renderMany(1100, 100);
  proc.onMessage({ type: 'sync', mediaTime: 1.4, ctxTime: 1100 + 100 * 128 / SR, rate: 1, playing: true });
  const after = renderMany(1100 + 100 * 128 / SR, 60);
  // what was playing fades out over two blocks (a cut would click) ...
  const joined = new Float32Array(128 + 3 * 128); joined.set(before.subarray(99 * 128)); joined.set(after.subarray(0, 3 * 128), 128);
  assert.ok(largestStep(joined) < NATURAL_STEP * 2.5, `no click where the old place ends (largest step ${largestStep(joined).toFixed(4)}, natural ${NATURAL_STEP.toFixed(4)})`);
  assert.ok(peakOf(after.subarray(0, 128)) > 0.05, 'the old place is still fading in the first block');
  // ... and then nothing of it is left: the new place holds no audio
  const rest = peakOf(after.subarray(3 * 128));
  assert.ok(rest < 1e-4, `nothing of the old position is heard after the fade (peak ${rest})`);
});

test('a jump to another place while the pitch shifter plays is a short fade and a fresh start, not a click', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1150, rate: 1, playing: true });
  const before = renderMany(1150, 100);
  proc.onMessage({ type: 'sync', mediaTime: 1.3127, ctxTime: 1150 + 100 * 128 / SR, rate: 1, playing: true }); // a second further on, at another phase of the tone
  const after = renderMany(1150 + 100 * 128 / SR, 40);
  const joined = new Float32Array(128 + after.length); joined.set(before.subarray(99 * 128)); joined.set(after, 128);
  assert.ok(largestStep(joined) < NATURAL_STEP * 2.5, `no click anywhere across the jump (largest step ${largestStep(joined).toFixed(4)}, natural ${NATURAL_STEP.toFixed(4)})`);
  assert.equal(proc.timeline.playing, true);
  assert.ok(Math.abs(proc.mediaAt(proc.timeline, 1150 + 140 * 128 / SR) - (1.3127 + 40 * 128 / SR)) < 1e-6, 'and playback is at the new place');
  assert.ok(rms(after.subarray(20 * 128)) > 0.1, 'at full level again');
});

test('a resume somewhere else before the fade-out has finished lets it finish first', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1180, rate: 1, playing: true });
  const before = renderMany(1180, 100);
  const t = 1180 + 100 * 128 / SR;
  // a seek, as the page reports it: "not playing, going to 1.3 s", and before the 5 ms fade is over, "playing at 1.3 s"
  proc.onMessage({ type: 'sync', mediaTime: 1.3127, ctxTime: t, rate: 1, playing: false });
  const first = render(t);
  proc.onMessage({ type: 'sync', mediaTime: 1.3127, ctxTime: t + 128 / SR, rate: 1, playing: true });
  const after = renderMany(t + 128 / SR, 40);
  const joined = new Float32Array(128 + 128 + after.length); joined.set(before.subarray(99 * 128)); joined.set(first, 128); joined.set(after, 256);
  assert.ok(largestStep(joined) < NATURAL_STEP * 2.5, `no click (largest step ${largestStep(joined).toFixed(4)}, natural ${NATURAL_STEP.toFixed(4)})`);
  assert.equal(proc.timeline.playing, true, 'and it does start at the new place');
  assert.ok(rms(after.subarray(20 * 128)) > 0.1);
  // a pause that follows is still a pause
  stopAndIdle(1.5, t + 60 * 128 / SR);
  assert.equal(proc.timeline.playing, false);
});

test('a new track does not begin with the last one: what was playing fades out, and the new stores start from nothing', () => {
  for (const semitones of [3, 0]) {
    setReady([0, nb], [0, nb]);
    proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones, gain: 1 } });
    proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1200, rate: 1, playing: true });
    const before = renderMany(1200, 100);
    proc.onMessage(bufferMessage()); // the engine binds another session (another tab takes the output)
    const t = 1200 + 100 * 128 / SR;
    const fade = renderMany(t, 3);
    const joined = new Float32Array(128 + fade.length); joined.set(before.subarray(99 * 128)); joined.set(fade, 128);
    assert.ok(largestStep(joined) < NATURAL_STEP * 2.5, `no click where the old track ends (transpose ${semitones}: largest step ${largestStep(joined).toFixed(4)})`);
    assert.ok(fade.subarray(2 * 128).every((v) => v === 0), 'silent two blocks later');
    // the new session's first report arrives; its stores hold nothing where the video is
    setReady([0, 40], [0, 40]);
    proc.onMessage({ type: 'sync', mediaTime: 1.4, ctxTime: 1210, rate: 1, playing: true });
    const after = peakOf(renderMany(1210, 60));
    assert.ok(after < 1e-4, `nothing of the previous track is heard (transpose ${semitones}: peak ${after})`);
    stopAndIdle(1.6, 1220);
  }
});

test('a report for the new stores that arrives while the old ones are still fading out is kept for them', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1230, rate: 1, playing: true });
  renderMany(1230, 100);
  const t = 1230 + 100 * 128 / SR;
  proc.onMessage(bufferMessage());
  proc.onMessage({ type: 'sync', mediaTime: 1.0, ctxTime: t, rate: 1, playing: true }); // in the same breath, before the fade has run
  const out = renderMany(t, 30);
  assert.equal(proc.timeline.playing, true, 'playing, on the new stores');
  assert.ok(Math.abs(proc.mediaAt(proc.timeline, t) - 1.0) < 1e-9, 'from where that report said');
  assert.ok(rms(out.subarray(20 * 128)) > 0.1, 'and audible');
  stopAndIdle(1.2, t + 40 * 128 / SR);
});

test('the stores taken away while playing end in a fade, not a click', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1260, rate: 1, playing: true });
  const before = renderMany(1260, 100);
  proc.onMessage({ type: 'clear' }); // the session was let go (the cache cleared while its video played)
  const t = 1260 + 100 * 128 / SR;
  const fade = renderMany(t, 4);
  const joined = new Float32Array(128 + fade.length); joined.set(before.subarray(99 * 128)); joined.set(fade, 128);
  assert.ok(largestStep(joined) < NATURAL_STEP * 2.5, `largest step ${largestStep(joined).toFixed(4)}`);
  assert.ok(fade.subarray(2 * 128).every((v) => v === 0));
  assert.equal(proc.buffers, null, 'and the stores are gone');
  proc.onMessage(bufferMessage());
});

test('a transposed start is at full level and in the new key from its first blocks', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 1, semitones: 3, gain: 1 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 1300, rate: 1, playing: true });
  const steady = rms(renderMany(1300, 200).subarray(100 * 128));
  stopAndIdle(0.2 + 200 * 128 / SR, 1300 + 200 * 128 / SR);
  proc.onMessage({ type: 'sync', mediaTime: 0.3, ctxTime: 1310, rate: 1, playing: true });
  const start = renderMany(1310, 24);
  assert.equal(proc.stretchMix, 1, 'no crossfade in from the untransposed path');
  const early = rms(start.subarray(2 * 128, 10 * 128)); // 6 to 29 ms in: the 5 ms start fade is over
  assert.ok(early > steady * 0.8 && early < steady * 1.25, `level ${early.toFixed(3)} against ${steady.toFixed(3)} once settled`);
  let zc = 0; const tone = start.subarray(2 * 128);
  for (let i = 1; i < tone.length; i++) if ((tone[i - 1] < 0) !== (tone[i] < 0)) zc++;
  const f = zc / 2 / (tone.length / SR);
  assert.ok(Math.abs(f - 440 * Math.pow(2, 3 / 12)) < 40, `523 Hz from the start, got ${f.toFixed(0)}`);
});

test('a start begins at its own gain: nothing left over from the last time, no overshoot', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  playSettled(0.5, 1400);
  stopAndIdle(0.9, 1410);
  proc.onMessage({ type: 'params', params: { gain: 0 } }); // the page has its own audio back
  proc.onMessage({ type: 'sync', mediaTime: 0.5, ctxTime: 1420, rate: 1, playing: true });
  assert.equal(peakOf(renderMany(1420, 20)), 0, 'nothing leaks over the page audio');
  stopAndIdle(0.9, 1430);
  proc.onMessage({ type: 'params', params: { gain: 0.2 } });
  proc.onMessage({ type: 'sync', mediaTime: 0.5, ctxTime: 1440, rate: 1, playing: true });
  const quiet = peakOf(renderMany(1440, 30));
  assert.ok(quiet <= 0.25 * 0.2 * 1.01, `never louder than the gain asked for (peak ${quiet})`);
  assert.ok(quiet > 0.25 * 0.2 * 0.9, 'and at that gain');
  proc.onMessage({ type: 'params', params: { gain: 1 } });
});

test('a fade-out finishes what was playing, not the place the video jumped to', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  const tail = 10, ctx2 = 1500 + 200 * 128 / SR;
  const { at } = playSettled(0.5, 1500, tail);
  // 'seeking': the video already reports where it is going, and that it is not playing
  proc.onMessage({ type: 'sync', mediaTime: 1.5, ctxTime: ctx2 + (tail + 1) * 128 / SR, rate: 1, playing: false });
  const out = render(ctx2 + (tail + 1) * 128 / SR);
  let worst = 0;
  for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - (instL[at + 128 + i] / SCALE) * (1 - (i + 1) / 220)));
  assert.ok(worst < 1e-6, `the fading block continues the old position (off by ${worst})`);
  for (let i = 0; i < 6; i++) render(ctx2 + (tail + 2 + i) * 128 / SR);
});

test('one late position report does not move the clock; a lasting offset moves it once', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  const t0 = 1600;
  proc.onMessage({ type: 'sync', mediaTime: 0.1, ctxTime: t0, rate: 1, playing: true });
  render(t0);
  const before = proc.snaps;
  const soft = (dt, off) => proc.onMessage({ type: 'sync', mediaTime: 0.1 + dt + off, ctxTime: t0 + dt, rate: 1, playing: true, soft: true });
  soft(0.2, 0.002); soft(0.4, -0.045); soft(0.6, 0.001); soft(0.8, 0.003); soft(1.0, -0.002); soft(1.2, 0.001);
  assert.equal(proc.snaps, before, 'a single reading 45 ms out is not followed');
  assert.equal(proc.timeline.media, 0.1);
  for (let k = 0; k < 6; k++) soft(1.4 + 0.2 * k, 0.050 + (k % 2 ? 0.004 : -0.004)); // the video really is 50 ms further on
  assert.equal(proc.snaps, before + 1, 'a lasting offset is followed, once');
  const off = proc.mediaAt(proc.timeline, t0 + 3) - (0.1 + 3);
  assert.ok(Math.abs(off - 0.05) < 0.006, `by about the offset (${(off * 1000).toFixed(1)} ms)`);
  // the player saying it moved is followed at once, as before
  proc.onMessage({ type: 'sync', mediaTime: 1.0, ctxTime: t0 + 3, rate: 1, playing: true });
  assert.equal(proc.snaps, before + 2);
  assert.equal(proc.timeline.media, 1.0);
  // and so is a periodic report that is far off: that is a move the events did not announce
  soft(3.2, -0.6);
  assert.equal(proc.snaps, before + 3);
});

test('noisy position reports do not make the audio jump again and again', () => {
  setReady([0, nb], [0, nb]);
  const t0 = 1700;
  let seed = 12345;
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
  const jitter = () => (rnd() * 2 - 1) * 0.040; // each reading up to 40 ms early or late
  proc.onMessage({ type: 'sync', mediaTime: 0.1 + 0.040, ctxTime: t0, rate: 1, playing: true }); // the first reading is the worst one
  render(t0);
  const before = proc.snaps;
  for (let k = 1; k <= 600; k++) { // 100 s of reports, six a second
    const dt = k / 6;
    proc.onMessage({ type: 'sync', mediaTime: 0.1 + dt + jitter(), ctxTime: t0 + dt, rate: 1, playing: true, soft: true });
  }
  const moved = proc.snaps - before;
  assert.ok(moved <= 3, `the clock settles instead of chasing every reading (moved ${moved} times in 100 s)`);
  const off = proc.mediaAt(proc.timeline, t0 + 100) - (0.1 + 100);
  assert.ok(Math.abs(off) < 0.03, `and ends close to the true position (${(off * 1000).toFixed(1)} ms)`);
  sent.length = 0;
  renderMany(t0 + 100, 120);
  const last = sent.filter((m) => m.type === 'level').pop();
  assert.equal(last.snaps, proc.snaps, 'the count is reported, so an unsteady page clock can be seen');
});

// Found in review: the old-speed timeline kept for the crossfade outlived a speed change that was
// undone within it, and was played from, much later, when the transpose was switched on.
test('a speed change undone at once leaves nothing behind for a later change of transpose', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  playSettled(0.3, 1750);
  const ctx = 1750 + 211 * 128 / SR;
  proc.onMessage({ type: 'sync', mediaTime: 0.3 + 11 * 128 / SR, ctxTime: ctx, rate: 1.25, playing: true });
  render(ctx);
  proc.onMessage({ type: 'sync', mediaTime: 0.3 + 12 * 128 / SR, ctxTime: ctx + 128 / SR, rate: 1, playing: true }); // set back before the crossfade was over
  renderMany(ctx + 128 / SR, 60);
  assert.equal(proc.bypassTl, null, 'the old-speed timeline is let go');
  // seconds later, at a different place, the transpose is switched on
  proc.onMessage({ type: 'sync', mediaTime: 1.1, ctxTime: ctx + 70 * 128 / SR, rate: 1, playing: true });
  const settled = renderMany(ctx + 70 * 128 / SR, 20);
  proc.onMessage({ type: 'params', params: { semitones: 3 } });
  const out = renderMany(ctx + 90 * 128 / SR, 20);
  const joined = new Float32Array(128 + out.length); joined.set(settled.subarray(19 * 128)); joined.set(out, 128);
  assert.ok(largestStep(joined) < 0.05, `no click when the transpose comes in (largest step ${largestStep(joined).toFixed(3)})`);
  proc.onMessage({ type: 'params', params: { semitones: 0 } });
  stopAndIdle(1.5, ctx + 120 * 128 / SR);
});

test('a change of speed crossfades without the untouched path stuttering through it', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  playSettled(0.3, 1800);
  const ctx = 1800 + 200 * 128 / SR + 11 * 128 / SR;
  proc.onMessage({ type: 'sync', mediaTime: 0.3 + 11 * 128 / SR, ctxTime: ctx, rate: 1.25, playing: true });
  const out = renderMany(ctx, 12); // the 1024-sample crossfade and a little more
  let step = 0;
  for (let i = 1; i < out.length; i++) step = Math.max(step, Math.abs(out[i] - out[i - 1]));
  assert.ok(step < 0.05, `no jumps between blocks (largest step ${step.toFixed(3)}; a 220 Hz tone at 0.25 moves 0.008 a sample)`);
  assert.equal(proc.stretchMix, 1);
  stopAndIdle(0.9, 1900);
});

test('a speed change undone before its crossfade is over comes back to the untouched path without a jump', () => {
  setReady([0, nb], [0, nb]);
  proc.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  playSettled(0.3, 2100);
  const ctx = 2100 + 211 * 128 / SR;
  proc.onMessage({ type: 'sync', mediaTime: 0.3 + 11 * 128 / SR, ctxTime: ctx, rate: 1.25, playing: true });
  const a = renderMany(ctx, 3); // 9 ms at the new speed, crossfading towards the shifter
  proc.onMessage({ type: 'sync', mediaTime: 0.3 + 11 * 128 / SR + 3 * 128 / SR * 1.25, ctxTime: ctx + 3 * 128 / SR, rate: 1, playing: true });
  const b = renderMany(ctx + 3 * 128 / SR, 20);
  const joined = new Float32Array(a.length + b.length); joined.set(a); joined.set(b, a.length);
  assert.ok(largestStep(joined) < 0.05, `no jump at the change or at its undoing (largest step ${largestStep(joined).toFixed(3)}; a 220 Hz tone at 0.25 moves 0.008 a sample)`);
  assert.equal(proc.stretchMix, 0, 'back on the untouched path');
  stopAndIdle(1.5, ctx + 40 * 128 / SR);
});

// ------------------------------------------------------------------ what the thread reports for the debug log
async function freshProc() {
  const p = new Registered();
  for (let i = 0; i < 400 && !p.wasmReady; i++) await new Promise((r) => setTimeout(r, 25));
  p.onMessage(bufferMessage());
  return p;
}
const Q = 128 / SR;
function run(p, ctxTime, quanta) {
  for (let k = 0; k < quanta; k++) { globalThis.currentTime = ctxTime + k * Q; p.process([], [[new Float32Array(128), new Float32Array(128)]]); }
  return ctxTime + quanta * Q;
}
const eventsSince = (mark) => sent.slice(mark).flatMap((m) => ((m.type === 'events' || m.type === 'level') && m.events ? m.events : []));
const levelsSince = (mark) => sent.slice(mark).filter((m) => m.type === 'level');

test('the thread reports each start, and that the pitch shifter was emptied for it', async () => {
  mixReady.fill(1); instReady.fill(1);
  const p = await freshProc();
  const mark = sent.length;
  p.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 3, gain: 1 } });
  globalThis.currentTime = 5;
  p.onMessage({ type: 'sync', mediaTime: 0.5, ctxTime: 5, rate: 1, playing: true });
  run(p, 5, 100); // a little over a quarter of a second: one level report
  const ev = eventsSince(mark);
  const start = ev.find((e) => e.e === 'start');
  assert.ok(start && start.pitchShifter === true && start.transpose === 3 && Math.abs(start.at - 0.5) < 0.01, JSON.stringify(ev));
  assert.ok(Math.abs(start.t - 5) < 0.01, 'stamped with the audio clock');
  assert.equal(ev.filter((e) => e.e === 'pitch shifter emptied and primed').length, 1);
  const level = levelsSince(mark).pop();
  assert.equal(level.starts, 1);
  assert.equal(level.resets, 1);
  assert.equal(level.rawMs, 0, 'everything under the playhead is processed');
});

test('a stop is reported once the thread has gone quiet, with no level report to carry it', async () => {
  mixReady.fill(1); instReady.fill(1);
  const p = await freshProc();
  p.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  p.onMessage({ type: 'sync', mediaTime: 0.5, ctxTime: 5, rate: 1, playing: true });
  let t = run(p, 5, 100);
  const mark = sent.length;
  globalThis.currentTime = t;
  p.onMessage({ type: 'sync', mediaTime: 0.5 + (t - 5), ctxTime: t, rate: 1, playing: false });
  run(p, t, 10); // the fade-out, then idle
  const idle = sent.slice(mark).filter((m) => m.type === 'events');
  assert.equal(idle.length, 1, 'sent once, by itself');
  const stop = idle[0].events.find((e) => e.e === 'stop');
  assert.ok(stop && Math.abs(stop.at - (0.5 + (t - 5))) < 0.01);
  run(p, t + 10 * Q, 20);
  assert.equal(sent.slice(mark).filter((m) => m.type === 'events').length, 1, 'and not again while idle');
});

test('the periodic position reports are summed up: how far they were from the thread clock', async () => {
  mixReady.fill(1); instReady.fill(1);
  const p = await freshProc();
  p.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  p.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 5, rate: 1, playing: true });
  const mark = sent.length;
  let t = 5;
  for (let i = 0; i < 40; i++) {
    t = run(p, t, 4);
    const off = (i % 2 ? 0.005 : -0.005); // readings scattered five milliseconds either way
    p.onMessage({ type: 'sync', mediaTime: 0.2 + (t - 5) + off, ctxTime: t, rate: 1, playing: true, soft: true });
  }
  run(p, t, 100);
  const ev = eventsSince(mark);
  const sum = ev.find((e) => e.e === 'position reports against our clock');
  assert.ok(sum, JSON.stringify(ev));
  assert.equal(sum.reports, 40);
  assert.ok(Math.abs(sum.minMs + 5) < 0.5 && Math.abs(sum.maxMs - 5) < 0.5 && Math.abs(sum.meanMs) < 0.5, JSON.stringify(sum));
  assert.equal(ev.filter((e) => e.e.startsWith('clock moved')).length, 0, 'and nothing was moved for them');
});

test('audio heard with nothing processed under the playhead is counted', async () => {
  mixReady.fill(1); instReady.fill(0);
  const p = await freshProc();
  p.onMessage({ type: 'params', params: { vocalLevel: 0, semitones: 0, gain: 1 } });
  p.onMessage({ type: 'sync', mediaTime: 0.2, ctxTime: 5, rate: 1, playing: true });
  const mark = sent.length;
  let t = run(p, 5, 100);
  const raw = levelsSince(mark).pop();
  assert.ok(raw.rawMs > 200, 'a quarter of a second of the untouched mixture: ' + raw.rawMs);
  instReady.fill(1);
  const mark2 = sent.length;
  t = run(p, t, 200); // two reports: the first still covers the end of the stretch above
  assert.equal(levelsSince(mark2).pop().rawMs, 0);
  // with the engine's gain closed nothing is heard, so nothing is counted
  instReady.fill(0);
  p.onMessage({ type: 'params', params: { gain: 0 } });
  const mark3 = sent.length;
  run(p, t, 200);
  assert.equal(levelsSince(mark3).pop().rawMs, 0);
  instReady.fill(1);
});

// ------------------------------------------------------------------ a clock that has to be moved
// From a debug log of a real run: the clock was moved after every play and every seek (by 43 to
// 44 ms, a second later) and after most reloads (by 30 to 56 ms). On the pitch shifter such a
// move made one beat come 50 ms early or 145 ms late; on the untouched path it was a splice.
const CLICK_EVERY = 0.1;
const clickTrack = (() => {
  const n = SR * 12, blocks = Math.ceil(n / BS);
  const L = new Int16Array(sab(n * 2)), R = new Int16Array(sab(n * 2));
  for (let i = 0; i < n; i++) {
    const ph = (i / SR) % CLICK_EVERY;
    L[i] = R[i] = ph < 0.003 ? Math.round(SCALE * 0.6 * Math.sin(2 * Math.PI * 1500 * ph) * Math.sin(Math.PI * ph / 0.003)) : 0;
  }
  const ready = new Uint8Array(sab(blocks)).fill(1);
  return { n, L, message: { type: 'buffers', totalSamples: n, blockSize: BS, scale: SCALE, mixL: L.buffer, mixR: R.buffer, instL: L.buffer, instR: R.buffer, mixReady: ready.buffer, instReady: ready.buffer } };
})();
async function clickProc(semitones) {
  const p = new Registered();
  for (let i = 0; i < 400 && !p.wasmReady; i++) await new Promise((r) => setTimeout(r, 25));
  p.onMessage(clickTrack.message);
  p.onMessage({ type: 'params', params: { vocalLevel: 0, semitones, gain: 1 } });
  return p;
}
function collect(p, ctxTime, quanta, into) {
  for (let k = 0; k < quanta; k++) {
    globalThis.currentTime = ctxTime + k * Q;
    const L = new Float32Array(128);
    p.process([], [[L, new Float32Array(128)]]);
    into.push(L);
  }
  return ctxTime + quanta * Q;
}
/** When the clicks are heard, in milliseconds from the start of `blocks` (pre-echoes of one click count as that click). */
function beatsIn(blocks) {
  const out = new Float32Array(blocks.length * 128); blocks.forEach((b, i) => out.set(b, i * 128));
  const hop = Math.round(0.005 * SR), env = [];
  for (let i = 0; i + hop <= out.length; i += hop) { let e = 0; for (let j = 0; j < hop; j++) e += out[i + j] * out[i + j]; env.push(e); }
  const usual = env.slice().sort((a, b) => b - a)[Math.floor(env.length * 0.02)];
  const beats = [];
  for (let i = 1; i < env.length - 1; i++) {
    if (!(env[i] > usual * 0.2 && env[i] >= env[i - 1] && env[i] > env[i + 1])) continue;
    if (beats.length && i * 5 - beats[beats.length - 1].t < 30) { if (env[i] > beats[beats.length - 1].e) beats[beats.length - 1] = { t: i * 5, e: env[i] }; } else beats.push({ t: i * 5, e: env[i] });
  }
  return beats.map((b) => b.t);
}

for (const semitones of [3, 0]) {
  for (const offset of [0.0477, -0.044]) {
    test(`a clock moved by ${Math.round(offset * 1000)} ms is not heard as a skipped or a late beat (transpose ${semitones})`, async () => {
      const p = await clickProc(semitones);
      const mark = sent.length, t0 = 3000, blocks = [];
      p.onMessage({ type: 'sync', mediaTime: 1.0, ctxTime: t0, rate: 1, playing: true });
      let t = collect(p, t0, Math.round(2 / Q), blocks);
      const snaps = p.snaps;
      // the position reports agree that the video is somewhere else by `offset`
      for (let k = 0; k < 6; k++) {
        p.onMessage({ type: 'sync', mediaTime: 1.0 + (t - t0) + offset, ctxTime: t, rate: 1, playing: true, soft: true });
        t = collect(p, t, Math.round(0.17 / Q), blocks);
      }
      assert.equal(p.snaps, snaps + 1, 'the clock is moved, once');
      assert.ok(Math.abs(p.mediaAt(p.timeline, t) - (1.0 + (t - t0) + offset)) < 0.003, 'and at once: it is where the reports say');
      t = collect(p, t, Math.round(3.5 / Q), blocks);
      const beats = beatsIn(blocks);
      const gaps = beats.slice(1).map((b, i) => b - beats[i]);
      assert.ok(beats.length > 60, `the clicks are heard (${beats.length})`);
      assert.ok(gaps.every((g) => g >= 88 && g <= 112), `every beat follows the last by about a tenth of a second (gaps, ms: ${gaps.filter((g) => g < 88 || g > 112).join(' ') || 'all fine'})`);
      const moved = eventsSince(mark).filter((e) => e.e.startsWith('clock moved'));
      assert.equal(moved.length, 1);
      assert.equal(moved[0].gradually, true, 'the debug log says it was taken up gradually');
      assert.equal(p.easeLeft, 0, 'and it has been taken up in full');
      if (semitones === 0) {
        // the shifter was only borrowed: the untouched path is back, bit for bit, at the moved clock
        assert.equal(p.stretchMix, 0, 'the pitch shifter has left the path again');
        const at = Math.round(p.mediaAt(p.timeline, t) * SR);
        globalThis.currentTime = t;
        const L = new Float32Array(128); p.process([], [[L, new Float32Array(128)]]);
        let worst = 0; for (let i = 0; i < 128; i++) worst = Math.max(worst, Math.abs(L[i] - clickTrack.L[at + i] / SCALE));
        assert.ok(worst < 1e-6, `the samples as they are stored, where the clock says (off by ${worst})`);
      }
    });
  }
}

test('another place altogether is still not eased into: on the untouched path it is there within a block', async () => {
  const p = await clickProc(0);
  const blocks = [];
  p.onMessage({ type: 'sync', mediaTime: 1.0, ctxTime: 3100, rate: 1, playing: true });
  let t = collect(p, 3100, 200, blocks);
  p.onMessage({ type: 'sync', mediaTime: 5.0, ctxTime: t, rate: 1, playing: true }); // the player says it is four seconds on
  assert.equal(p.easeStart, 0);
  assert.ok(p.snapFrom && p.snapLen === 0, 'a fade over a single block');
  t = collect(p, t, 2, blocks);
  assert.equal(p.snapFrom, null);
  const at = Math.round(p.mediaAt(p.timeline, t) * SR);
  globalThis.currentTime = t;
  const L = new Float32Array(128); p.process([], [[L, new Float32Array(128)]]);
  let worst = 0; for (let i = 0; i < 128; i++) worst = Math.max(worst, Math.abs(L[i] - clickTrack.L[at + i] / SCALE));
  assert.ok(worst < 1e-6, 'nothing of the old place lingers');
});

// The same log: after every play and every seek the page's clock ran 43 to 44 ms behind where the
// event had put it (its own audio output has to start first). Each start is now placed that much
// earlier, by what the starts before it were seen to need.
test('after a play or a seek the page clock starts late: that is allowed for, and learnt from the reports that follow', async () => {
  const p = await clickProc(0);
  const mark = sent.length;
  const LAG = 0.0437; // what this machine's page really does
  assert.equal(p.startLag, 0.04, 'until it has been measured, forty milliseconds are assumed');
  // a reading taken of a player that is already running is not such a start
  p.onMessage({ type: 'sync', mediaTime: 2.0, ctxTime: 4000, rate: 1, playing: true });
  assert.equal(p.timeline.media, 2.0);
  p.onMessage({ type: 'sync', mediaTime: 2.1, ctxTime: 4000.1, rate: 1, playing: false });
  run(p, 4000.1, 12);
  // the player itself starts: play, then 'playing' a few milliseconds later
  let t0 = 4001;
  p.onMessage({ type: 'sync', mediaTime: 3.0, ctxTime: t0, rate: 1, playing: true, fresh: true });
  assert.ok(Math.abs(p.timeline.media - (3.0 - 0.04)) < 1e-9, 'placed where the clock will be, not where the event said');
  p.onMessage({ type: 'sync', mediaTime: 3.004, ctxTime: t0 + 0.004, rate: 1, playing: true, fresh: true });
  assert.ok(Math.abs(p.timeline.media - (3.0 - 0.04)) < 1e-9, 'the second event of the same start does not undo that');
  const snaps = p.snaps;
  // its clock really runs LAG behind the event; the first reading is taken while it is still getting going
  const report = (dt, extra = 0) => p.onMessage({ type: 'sync', mediaTime: 3.0 + dt - LAG + extra, ctxTime: t0 + dt, rate: 1, playing: true, soft: true });
  report(0.05, 0.03); for (let k = 1; k <= 5; k++) report(0.05 + k * 0.17, (k % 2 ? 1 : -1) * 0.001);
  assert.ok(Math.abs(p.startLag - LAG) < 0.0015, `learnt from the reports that agree with one another (${(p.startLag * 1000).toFixed(1)} ms)`);
  assert.equal(p.snaps, snaps, 'and four milliseconds are not worth moving the clock for');
  for (let k = 6; k <= 14; k++) report(0.05 + k * 0.17);
  assert.ok(Math.abs(p.startLag - LAG) < 0.0015, 'later reports of the same start teach nothing more');
  // the next start is right from its first sample: a seek, at another speed
  p.onMessage({ type: 'sync', mediaTime: 4.0, ctxTime: t0 + 3, rate: 1, playing: false });
  run(p, t0 + 3, 12);
  t0 += 4;
  p.onMessage({ type: 'sync', mediaTime: 5.0, ctxTime: t0, rate: 1.25, playing: true, fresh: true });
  assert.ok(Math.abs(p.timeline.media - (5.0 - p.startLag * 1.25)) < 1e-9, 'in the video\'s own time: at 1.25x it runs a quarter further in the same delay');
  for (let k = 1; k <= 6; k++) p.onMessage({ type: 'sync', mediaTime: 5.0 + (k * 0.17 - LAG) * 1.25, ctxTime: t0 + k * 0.17, rate: 1.25, playing: true, soft: true });
  assert.equal(p.snaps, snaps, 'no move of the clock after it');
  assert.equal(eventsSince(mark).filter((e) => e.e.startsWith('clock moved')).length, 0);
  // a pause that is not followed by a start teaches nothing, and a paused seek is not a start
  p.onMessage({ type: 'sync', mediaTime: 6.0, ctxTime: t0 + 2, rate: 1, playing: false, fresh: true });
  assert.equal(p.timeline.media, 6.0);
  run(p, t0 + 2, 12);
});

test('a start lag that is far from the assumed one costs one move of the clock, the first time only', async () => {
  const p = await clickProc(3);
  const LAG = 0.12; // headphones on a radio link, say
  const start = (media, t0) => {
    p.onMessage({ type: 'sync', mediaTime: media, ctxTime: t0, rate: 1, playing: true, fresh: true });
    let t = run(p, t0, 4);
    for (let k = 1; k <= 6; k++) { p.onMessage({ type: 'sync', mediaTime: media + (t - t0) - LAG, ctxTime: t, rate: 1, playing: true, soft: true }); t = run(p, t, Math.round(0.17 / Q)); }
    p.onMessage({ type: 'sync', mediaTime: media + (t - t0) - LAG, ctxTime: t, rate: 1, playing: false });
    run(p, t, 12);
  };
  const before = p.snaps;
  start(1.0, 5000);
  assert.equal(p.snaps, before + 1, 'eighty milliseconds out: the clock is moved');
  assert.ok(Math.abs(p.startLag - LAG) < 0.002, `and the lag is known from then on (${(p.startLag * 1000).toFixed(1)} ms)`);
  start(3.0, 5010); start(5.0, 5020);
  assert.equal(p.snaps, before + 1, 'the starts after it need no move');
});

test('two reports of the same start, a moment apart, are one start: the later one places it, and no move of the clock is counted', async () => {
  const p = await clickProc(3);
  const mark = sent.length;
  // paused, then a seek: a report taken as of a running player arrives first, the event right after it
  p.onMessage({ type: 'sync', mediaTime: 2.0, ctxTime: 6000, rate: 1, playing: false });
  run(p, 6000, 12);
  const snaps = p.snaps;
  p.onMessage({ type: 'sync', mediaTime: 60.0, ctxTime: 6001, rate: 1, playing: true });              // not marked: placed where it says
  assert.equal(p.timeline.media, 60.0);
  p.onMessage({ type: 'sync', mediaTime: 60.001, ctxTime: 6001.001, rate: 1, playing: true, fresh: true }); // the player's own word, before anything was heard
  assert.ok(Math.abs(p.timeline.media - (60.001 - p.startLag)) < 1e-9, 'placed anew, the start lag allowed for');
  assert.equal(p.snaps, snaps, 'not a move of the clock');
  assert.equal(p.snapFrom, null);
  assert.ok(p.lagProbe, 'and how late it really started is still read off the reports that follow');
  run(p, 6001.001, 40);
  assert.equal(eventsSince(mark).filter((e) => e.e.startsWith('clock moved')).length, 0, 'nothing about it in the debug log');
  // once it is being heard, a report that far off is a move like any other
  p.onMessage({ type: 'sync', mediaTime: 60.001 + 40 * Q + 0.05, ctxTime: 6001.001 + 40 * Q, rate: 1, playing: true });
  assert.equal(p.snaps, snaps + 1);
  p.onMessage({ type: 'sync', mediaTime: 61, ctxTime: 6002, rate: 1, playing: false });
  run(p, 6002, 12);
});
