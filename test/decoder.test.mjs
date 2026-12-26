// Glue test for SegmentStore + IncrementalDecoder using the WPT WebM fixture and a fake
// OfflineAudioContext whose decodeAudioData synthesises PCM from the file's own timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ByteStreamParser } from '../src/media/segments.js';

// classic shared scripts expose globalThis.VRX
vm.runInThisContext(readFileSync(new URL('../src/shared/ranges.js', import.meta.url), 'utf8'));
vm.runInThisContext(readFileSync(new URL('../src/shared/base64.js', import.meta.url), 'utf8'));

const SR = 44100;
const PRESKIP = 312;
const decodeCalls = [];
// A decoder that returns sin(2*pi*440*t) for the absolute times covered by the file and, like a real
// Opus decoder handling a mid-stream file, drops the first PRESKIP samples when the file does not start at 0.
class FakeOfflineAudioContext {
  constructor(channels, length, sampleRate) { this.sampleRate = sampleRate; }
  async decodeAudioData(ab) {
    const p = new ByteStreamParser();
    const units = p.push(new Uint8Array(ab)).concat(p.flush());
    const media = units.filter((u) => u.kind === 'media');
    if (!media.length) throw new Error('no media');
    const bad = globalThis.__failIfStartIn; // [a, b] seconds: any file containing a cluster starting in this range is rejected
    if (bad && media.some((u) => u.info.start >= bad[0] && u.info.start <= bad[1])) throw new Error('EncodingError: unable to decode');
    const start = media[0].info.start, end = media[media.length - 1].info.end;
    let n = Math.round((end - start) * SR);
    let t0 = start;
    if (start > 0.001) { n -= PRESKIP; t0 = start + PRESKIP / SR; }
    // What Chrome was seen to do (a debug log of a real run): the file at the start of the
    // stream comes back short as well, by a little more than a mid-stream one.
    else if (globalThis.__startLoses) { n -= globalThis.__startLoses; t0 = start + globalThis.__startLoses / SR; }
    // ... and the one that holds the stream's last packet is short at its end too.
    if (globalThis.__endTrim && end >= globalThis.__endTrim.streamEnd - 0.001) n -= globalThis.__endTrim.samples;
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) { const t = t0 + i / SR; L[i] = Math.sin(2 * Math.PI * 440 * t); R[i] = -L[i]; }
    decodeCalls.push({ start, end, n });
    return { length: n, numberOfChannels: 2, getChannelData: (c) => (c === 0 ? L : R) };
  }
}
globalThis.OfflineAudioContext = FakeOfflineAudioContext;

const { TrackBuffers, INT16_SCALE } = await import('../src/offscreen/buffers.js');
const R = globalThis.VRX.ranges;
const { SegmentStore, IncrementalDecoder } = await import('../src/offscreen/decoder.js');

const fixture = new Uint8Array(readFileSync(new URL('./fixtures/test-a-128k-44100Hz-1ch.webm', import.meta.url)));
function fixtureUnits() {
  const p = new ByteStreamParser();
  return p.push(fixture).concat(p.flush());
}
const units = fixtureUnits();
const DURATION = units.filter((u) => u.kind === 'media').at(-1).info.end;

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(decoder) { for (let i = 0; i < 50 && decoder.running; i++) await sleep(5); }

function checkSamples(buffers, ranges) {
  let maxErr = 0, checked = 0;
  for (const [a, b] of ranges) {
    for (let x = a; x < b; x += 97) {
      const expected = Math.sin(2 * Math.PI * 440 * (x / SR));
      const got = buffers.mixL[x] / INT16_SCALE;
      maxErr = Math.max(maxErr, Math.abs(got - expected));
      checked++;
    }
  }
  return { maxErr, checked };
}

test('store ingests appends in arbitrary pieces, dedupes, drops ads and foreign media', () => {
  const store = new SegmentStore({ quarantineMs: 0 });
  const r = rng(5);
  let pos = 0;
  while (pos < fixture.length) { const n = 1 + Math.floor(r() * 3000); store.ingest({ key: 'a', source: 'embed', mime: 'audio/webm', bytes: fixture.subarray(pos, Math.min(fixture.length, pos + n)), expectedDuration: DURATION }); pos += n; }
  const s = store.streams.get('a');
  assert.equal(s.segments.length, units.filter((u) => u.kind === 'media').length);
  // duplicates from a second source are ignored
  store.ingest({ key: 'b', source: 'main', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
  assert.equal(store.coverage().length, 1);
  assert.ok(Math.abs(store.coverage()[0][1] - DURATION) < 1e-9);
  // ad-flagged and foreign-duration appends are dropped
  const before = store.version;
  store.ingest({ key: 'c', source: 'main', mime: 'audio/webm', bytes: fixture, ad: true, expectedDuration: DURATION });
  store.ingest({ key: 'd', source: 'main', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION, msDuration: 30 });
  assert.equal(store.version, before);
});

test('decoder fills the whole track from a complete stream and aligns samples', async () => {
  decodeCalls.length = 0;
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const progress = [];
  const decoder = new IncrementalDecoder(store, buffers, (p) => progress.push(p));
  store.ingest({ key: 'a', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
  decoder.pump();
  await settle(decoder);
  assert.ok(decoder.isComplete(), 'decoded ranges cover the track: ' + JSON.stringify(decoder.decodedSamples));
  assert.equal(buffers.countReady(buffers.mixReady), buffers.numBlocks);
  assert.ok(progress.some((p) => p.complete));
  const { maxErr, checked } = checkSamples(buffers, decoder.decodedSamples);
  assert.ok(checked > 500);
  assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
});

test('decoder handles out-of-order arrival and merges two sources with identical inits', async () => {
  decodeCalls.length = 0;
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  // stream A: init + clusters 0..2 ; stream B (other source, same format): init + clusters 3..7 in reverse order
  store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, 3)) store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  store.ingest({ key: 'B', source: 'embed', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  // nothing is settled yet and the run does not reach the end: the decoder must wait
  decoder.pump(); await settle(decoder);
  assert.equal(buffers.countReady(buffers.mixReady), 0);
  for (const u of media.slice(3).reverse()) store.ingest({ key: 'B', source: 'embed', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
  // the two streams were merged into one run and decoded as a single window from 0 (no pre-skip loss)
  assert.equal(decodeCalls.length, 1);
  assert.ok(decodeCalls[0].start < 0.001);
  const { maxErr } = checkSamples(buffers, decoder.decodedSamples);
  assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
});

test('decoder uses a margin segment so mid-stream windows stay sample-aligned', async () => {
  decodeCalls.length = 0;
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {}, { windowSeconds: 0.6, minWindowSeconds: 0.5 });
  store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
  assert.ok(decodeCalls.length >= 3, 'several windows: ' + decodeCalls.length);
  assert.ok(decodeCalls.some((c) => c.start > 0.5), 'decoded mid-stream windows');
  const { maxErr } = checkSamples(buffers, decoder.decodedSamples);
  assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
});

test('decoder tolerates a boundary between incompatible formats (pre-roll lost only at the seam)', async () => {
  decodeCalls.length = 0;
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  // stream B gets a different init (an extra EBML Void element), so the streams cannot be merged
  const initB = new Uint8Array(init.bytes.length + 3); initB.set(init.bytes); initB.set([0xec, 0x81, 0x00], init.bytes.length);
  store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, 3)) store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  store.ingest({ key: 'B', source: 'embed', mime: 'audio/webm', bytes: initB, expectedDuration: DURATION });
  for (const u of media.slice(3)) store.ingest({ key: 'B', source: 'embed', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  store.streams.get('A').lastAppendAt = Date.now() - 5000;
  decoder.pump(); await settle(decoder);
  assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
  assert.equal(decodeCalls.length, 2);
  const seam = Math.round(media[3].info.start * SR);
  const before = checkSamples(buffers, [[0, seam]]);
  const after = checkSamples(buffers, [[seam + 400, buffers.totalSamples]]);
  assert.ok(before.maxErr < 0.02 && after.maxErr < 0.02, `aligned outside the seam: ${before.maxErr} ${after.maxErr}`);
});

test('decoder decodes a settled partial stream and silences a short tail on finish()', async () => {
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, 5)) store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  assert.equal(buffers.countReady(buffers.mixReady), 0, 'waits while data may still arrive');
  store.streams.get('A').lastAppendAt = Date.now() - 5000; // simulate a settled stream
  decoder.pump(); await settle(decoder);
  const readyAfterSettle = buffers.countReady(buffers.mixReady);
  assert.ok(readyAfterSettle > 0 && readyAfterSettle < buffers.numBlocks, `partial decode: ${readyAfterSettle}/${buffers.numBlocks}`);
  const { maxErr } = checkSamples(buffers, decoder.decodedSamples);
  assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
  // the remaining ~0.75 s never arrives: finish() silences the tail so the track completes
  decoder.finish(); await settle(decoder);
  assert.ok(decoder.isComplete(), 'complete after finish: ' + JSON.stringify(decoder.decodedSamples));
});

test('decoder skips a segment the browser cannot decode instead of silencing it', async () => {
  decodeCalls.length = 0;
  const media = units.filter((u) => u.kind === 'media');
  const badStart = media[3].info.start;
  globalThis.__failIfStartIn = [badStart - 0.001, badStart + 0.001];
  try {
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(Math.round(DURATION * SR));
    const events = [];
    const decoder = new IncrementalDecoder(store, buffers, (p) => events.push(p), { windowSeconds: 0.6, minWindowSeconds: 0.5 });
    store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
    decoder.pump(); await settle(decoder);
    assert.ok(decoder.captureComplete, 'loop terminates');
    assert.ok(events.some((e) => e.complete && e.failed), 'reports completion with failures');
    assert.equal(decoder.failedRanges.length, 1, 'exactly one skipped region: ' + JSON.stringify(decoder.failedRanges));
    const [fa, fb] = decoder.failedRanges[0];
    assert.ok(Math.abs(fa / SR - badStart) < 0.02 && Math.abs(fb / SR - media[3].info.end) < 0.02, 'skipped exactly the bad cluster');
    // the skipped region is not marked ready (so it never turns green / silent), everything else is
    const badBlockA = Math.ceil(fa / 1024), badBlockB = Math.floor(fb / 1024);
    for (let b = badBlockA; b < badBlockB; b++) assert.equal(buffers.mixReady[b], 0, 'block ' + b + ' must stay unready');
    assert.ok(buffers.countReady(buffers.mixReady) >= buffers.numBlocks - (badBlockB - badBlockA) - 2, 'rest decoded');
    assert.ok(!decoder.isComplete());
    // aligned everywhere except the codec pre-roll (~7 ms) right after the skipped segment
    const { maxErr } = checkSamples(buffers, [[0, fa], [fb + 400, buffers.totalSamples]]);
    assert.ok(maxErr < 0.02, `aligned elsewhere ${maxErr}`);
    // finish() retries once; still failing, it terminates again with the region skipped
    decoder.finish(); await settle(decoder);
    assert.ok(decoder.captureComplete && decoder.failedRanges.length === 1);
    // and when the decoder starts working (new data), the retry on finish fills it
    globalThis.__failIfStartIn = null;
    decoder.finish(); await settle(decoder);
    assert.ok(decoder.isComplete(), 'fully decoded after a successful retry: ' + JSON.stringify(decoder.failedRanges));
  } finally { globalThis.__failIfStartIn = null; }
});

// The regression behind "fetched but never processed": nothing pumped the decoder again after the
// last append, so the final window of a run that had merely not settled yet stayed undecoded, and
// the chunks over it could never be separated.
test('decoder comes back on its own once a growing stream has settled', async () => {
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, 5)) store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  assert.equal(buffers.countReady(buffers.mixReady), 0, 'waits while data may still arrive');
  // no further append ever comes, and nobody pumps again
  await sleep(2100); await settle(decoder);
  assert.ok(buffers.countReady(buffers.mixReady) > 0, 'the settle timer decoded what was there');
});

// The regression that put ad audio into the mixture: an ad's MediaSource can report the video's own
// length, so a flagged append that was let through on the strength of that length was an ad.
test('an ad-flagged append is dropped whatever length its MediaSource reports', () => {
  const store = new SegmentStore({ quarantineMs: 0 });
  assert.equal(store.ingest({ key: 'a', source: 'main', mime: 'audio/webm', bytes: fixture, ad: true, expectedDuration: DURATION, msDuration: DURATION }), 0, 'the video\'s own length does not vouch for it');
  assert.equal(store.ingest({ key: 'a', source: 'main', mime: 'audio/webm', bytes: fixture, ad: true, expectedDuration: DURATION }), 0, 'nor does an unknown one');
  assert.equal(store.droppedAd, 2);
  assert.equal(store.coverage().length, 0);
});

// Ad media can be appended a moment before the player flags the ad. Fresh segments are therefore
// quarantined briefly, and an ad's start takes back what its player's streams received just before,
// and everything from a stream that only appeared just before the ad (the ad's own MediaSource).
test('an ad that has just begun takes back the segments appended right before it', async () => {
  const store = new SegmentStore({ quarantineMs: 300 });
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  // an old content stream (seen long before the ad) with settled segments
  store.ingest({ key: 'main:1:0', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, 3)) store.ingest({ key: 'main:1:0', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  store.streams.get('main:1:0').firstSeenAt = Date.now() - 60000;
  assert.equal(store.coverage().length, 0, 'fresh segments are not used yet');
  await sleep(350);
  assert.equal(store.coverage().length, 1, 'and become usable once the quarantine has passed');
  // the ad's own stream appears, its first cluster unflagged, then the old stream gets one more
  store.ingest({ key: 'main:2:0', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  store.ingest({ key: 'main:2:0', source: 'main', mime: 'audio/webm', bytes: media[0].bytes, expectedDuration: DURATION });
  store.ingest({ key: 'main:1:0', source: 'main', mime: 'audio/webm', bytes: media[3].bytes, expectedDuration: DURATION });
  const dropped = store.onAdStart('main:');
  assert.equal(dropped, 2, 'the young stream entirely, and the old stream\'s fresh segment');
  assert.equal(store.streams.get('main:2:0').segments.length, 0);
  assert.equal(store.streams.get('main:1:0').segments.length, 3, 'settled content stays');
  assert.ok(store.streams.get('main:1:0').initBytes, 'and so do its headers');
  // another player's streams are none of this ad's business
  store.ingest({ key: 'embed:1:x:0', source: 'embed', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  store.ingest({ key: 'embed:1:x:0', source: 'embed', mime: 'audio/webm', bytes: media[0].bytes, expectedDuration: DURATION });
  assert.equal(store.onAdStart('main:'), 0);
  assert.equal(store.streams.get('embed:1:x:0').segments.length, 1);
});

// The quarantine must not strand the last segment: finish() pumps at once, sees nothing usable yet,
// and nothing else would ever pump again.
test('a segment that arrives right before finish() is decoded once its quarantine has passed', async () => {
  const store = new SegmentStore({ quarantineMs: 300 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
  decoder.finish(); await settle(decoder);
  assert.equal(buffers.countReady(buffers.mixReady), 0, 'everything is still held back');
  await sleep(2100); await settle(decoder);
  assert.ok(decoder.isComplete(), 'decoded on its own once released: ' + JSON.stringify(decoder.decodedSamples));
});

// A window the browser rejected is not final: another source may deliver the same stretch later, so
// it is tried again after a while, a bounded number of times, without anyone having to pump.
test('a window the browser could not decode is retried on its own later', async () => {
  decodeCalls.length = 0;
  const media = units.filter((u) => u.kind === 'media');
  const badStart = media[3].info.start;
  globalThis.__failIfStartIn = [badStart - 0.001, badStart + 0.001];
  try {
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(Math.round(DURATION * SR));
    const decoder = new IncrementalDecoder(store, buffers, () => {}, { windowSeconds: 0.6, minWindowSeconds: 0.5, failedRetryMs: 400 });
    store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
    decoder.pump(); await settle(decoder);
    assert.equal(decoder.failedRanges.length, 1, 'one region failed');
    assert.ok(!decoder.isComplete());
    globalThis.__failIfStartIn = null; // the browser would decode it now
    await sleep(700); await settle(decoder);
    assert.ok(decoder.isComplete(), 'retried and completed without a pump: ' + JSON.stringify(decoder.failedRanges));
    assert.equal(decoder.failed.length, 0, 'the failure is forgotten once the region is decoded');
  } finally { globalThis.__failIfStartIn = null; }
});

// The helper finished (or died) with its run's last window lacking a trailing margin, while the
// main player keeps appending somewhere else in the video in the same format. Settledness judged on
// the whole group never came, and that last window stayed undecoded until the listener got there.
test('a run settles when the stream that delivered its tail goes quiet, whatever other streams do', async () => {
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  // helper: init + clusters 0..3, then nothing more (its tail has no margin segment after it)
  store.ingest({ key: 'embed:1', source: 'embed', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, 4)) store.ingest({ key: 'embed:1', source: 'embed', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  // main player: same format, appending far ahead, and keeping on appending
  store.ingest({ key: 'main:1', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  store.ingest({ key: 'main:1', source: 'main', mime: 'audio/webm', bytes: media[media.length - 1].bytes, expectedDuration: DURATION });
  store.streams.get('embed:1').lastAppendAt = Date.now() - 5000; // the helper's stream has been quiet
  const keepAppending = setInterval(() => { store.streams.get('main:1').lastAppendAt = Date.now(); }, 100);
  try {
    decoder.pump(); await settle(decoder);
    const tailEnd = Math.round(media[3].info.end * SR);
    assert.ok(R.covers(decoder.decodedSamples, 0, tailEnd - 2000), "the helper's whole run, tail included, is decoded although the main stream is busy: " + JSON.stringify(decoder.decodedSamples));
  } finally { clearInterval(keepAppending); }
});

test('a stream whose duration is merely close is still this video', () => {
  const store = new SegmentStore({ quarantineMs: 0 });
  // a few seconds of disagreement between MediaSource.duration and the video element is normal
  const n = store.ingest({ key: 'a', source: 'main', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION, msDuration: DURATION + 2 });
  assert.ok(n > 0, 'accepted');
  // an ad carries its own, wildly different duration
  const store2 = new SegmentStore({ quarantineMs: 0 });
  assert.equal(store2.ingest({ key: 'a', source: 'main', mime: 'audio/webm', bytes: fixture, expectedDuration: 349, msDuration: 15 }), 0, 'rejected');
});

// A stream pauses wherever the helper's player stops to seek ahead, and wherever processing has
// caught up with playback. The gap then sat at the rounded end of the last segment, which that
// segment still "contained" by a fraction of a sample: it was decoded again for nothing, the one
// sample was marked decoded unwritten, and the next window began a sample late.
test('a stream that pauses and carries on leaves no sample unwritten', async () => {
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  for (const pauseAfter of [3, 5, 7]) {
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(Math.round(DURATION * SR));
    const decoder = new IncrementalDecoder(store, buffers, () => {});
    const ingest = (u) => store.ingest({ key: 'A', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
    ingest(init);
    for (const u of media.slice(0, pauseAfter)) ingest(u);
    store.streams.get('A').lastAppendAt = Date.now() - 5000; // the stream has gone quiet
    decoder.pump(); await settle(decoder);
    const calls = decodeCalls.length;
    decoder.pump(); await settle(decoder);
    assert.equal(decodeCalls.length, calls, 'nothing is decoded a second time while waiting for more');
    for (const u of media.slice(pauseAfter)) ingest(u);
    store.streams.get('A').lastAppendAt = Date.now() - 5000;
    decoder.finish(); await settle(decoder);
    assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
    const audioEnd = Math.round(media.at(-1).info.end * SR);
    const bad = [];
    for (let x = 0; x < audioEnd; x++) if (Math.abs(buffers.mixL[x] / INT16_SCALE - Math.sin(2 * Math.PI * 440 * (x / SR))) > 0.02) bad.push(x);
    assert.deepEqual(bad, [], `no sample is missing or misplaced (pause after cluster ${pauseAfter})`);
  }
});

// The helper says it has ended within moments of its last append, while that append is still held
// back by the quarantine. The tail was then "missing", and a missing tail of under a second and a
// half is silenced: delivered audio stored as silence, and the track declared complete.
test('the last segment, delivered just before the helper says it has ended, is decoded and not silenced', async () => {
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  const store = new SegmentStore({ quarantineMs: 300 });
  const buffers = new TrackBuffers(Math.round(DURATION * SR));
  const decoder = new IncrementalDecoder(store, buffers, () => {});
  const ingest = (u) => store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  ingest(init);
  for (const u of media.slice(0, -1)) ingest(u);
  await sleep(350); // those are out of quarantine
  decoder.pump(); await settle(decoder);
  ingest(media.at(-1)); // the tail arrives ...
  decoder.finish(); await settle(decoder); // ... and "ended" right behind it
  assert.ok(!decoder.isComplete(), 'not declared complete with the tail still held back');
  await sleep(2100); await settle(decoder);
  assert.ok(decoder.isComplete(), 'complete once it is released: ' + JSON.stringify(decoder.decodedSamples));
  const from = Math.round(media.at(-1).info.start * SR) + 400, to = Math.round(media.at(-1).info.end * SR) - 10;
  const { maxErr, checked } = checkSamples(buffers, [[from, to]]);
  assert.ok(checked > 50 && maxErr < 0.02, `the tail holds its audio, not silence (error ${maxErr} over ${checked} samples)`);
});

// ------------------------------------------------------------------ what Chrome really returns
// Measured in a real run (the extension's debug log): the first window of an Opus stream came
// back 353 samples short, every later one 287 short, and the last one 432 short.
function zeroRuns(buffers, from, to, min = 16) {
  const runs = [];
  let start = -1;
  for (let x = from; x <= to; x++) {
    const zero = x < to && buffers.mixL[x] === 0;
    if (zero && start < 0) start = x;
    if (!zero && start >= 0) { if (x - start >= min) runs.push([start, x]); start = -1; }
  }
  return runs;
}

test('the window at the start of the stream is placed like the others: no gap of silence where it meets the next', async () => {
  decodeCalls.length = 0;
  globalThis.__startLoses = 353;
  try {
    const total = Math.round(DURATION * SR);
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(total);
    const decoder = new IncrementalDecoder(store, buffers, () => {}, { windowSeconds: 0.6, minWindowSeconds: 0.5 });
    store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
    decoder.pump(); await settle(decoder);
    assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
    assert.ok(decodeCalls.length >= 3 && decodeCalls[0].start < 0.001, 'several windows, the first from the start');
    // the audio is where its time says, from the first sample the browser returned onwards
    const { maxErr, checked } = checkSamples(buffers, [[353, total]]);
    assert.ok(checked > 500);
    assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
    // and nowhere after the start is there a stretch of silence (there used to be 353 samples of
    // it where the first window ended)
    assert.deepEqual(zeroRuns(buffers, 353, total), []);
    // what the browser dropped at the very start is silence, counted as decoded
    assert.deepEqual(zeroRuns(buffers, 0, 400), [[0, 353]]);
  } finally { globalThis.__startLoses = 0; }
});

test("the stream's last window is not moved by what was trimmed off its end", async () => {
  decodeCalls.length = 0;
  const TRIM = 145;
  globalThis.__endTrim = { streamEnd: DURATION, samples: TRIM };
  try {
    const total = Math.round(DURATION * SR);
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(total);
    const decoder = new IncrementalDecoder(store, buffers, () => {}, { windowSeconds: 0.6, minWindowSeconds: 0.5 });
    store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
    decoder.pump(); await settle(decoder);
    decoder.finish(); await settle(decoder);
    assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
    const last = decodeCalls[decodeCalls.length - 1];
    assert.ok(last.start > 0.5 && last.end >= DURATION - 0.001, 'the last window is a mid-stream one that reaches the end');
    // every sample up to where the trimmed stream ends is where its time says (it used to sit
    // 145 samples late in the last window)
    const { maxErr } = checkSamples(buffers, [[0, total - TRIM - 1]]);
    assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
    assert.deepEqual(zeroRuns(buffers, 0, total - TRIM - 1), [], 'and nothing is missing before it');
  } finally { globalThis.__endTrim = null; }
});

// From a debug log: "Clear cache" was pressed while the video played, capture started over at the
// player's buffer edge (1:40), and that run was decoded with nothing in front of it. The background
// fetch brought the audio before it a minute later -- and the few milliseconds of silence at 1:40
// stayed, because the window that had decoded that spot properly stopped writing just short of it.
test('a run that began mid-video is written again at its start once the audio before it has arrived', async () => {
  decodeCalls.length = 0;
  const total = Math.round(DURATION * SR);
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(total);
  const progress = [];
  const decoder = new IncrementalDecoder(store, buffers, (p) => progress.push(p), { windowSeconds: 0.6, minWindowSeconds: 0.5 });
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  const K = 3; // capture starts with this cluster
  store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(K)) store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  const S = Math.round(media[K].info.start * SR);
  assert.deepEqual(zeroRuns(buffers, S, S + 2000), [[S, S + PRESKIP]], 'decoded cold: what the browser dropped at its start is silence');
  assert.deepEqual(decoder.coldStarts, [S], 'and the decoder knows it');
  assert.equal(progress.flatMap((p) => p.rewrote || []).length, 0);
  // the audio before it arrives (the background fetch, from the start of the video)
  store.ingest({ key: 'helper', source: 'embed', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(0, K)) store.ingest({ key: 'helper', source: 'embed', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
  assert.deepEqual(zeroRuns(buffers, 0, total), [], 'no silence is left where the run began');
  const { maxErr } = checkSamples(buffers, [[0, total]]);
  assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
  // whoever processed the first version is told which samples changed
  const rewrote = progress.flatMap((p) => p.rewrote || []);
  assert.equal(rewrote.length, 1);
  assert.equal(rewrote[0][0], S);
  assert.ok(rewrote[0][1] - S >= 3528, 'the dropped pre-roll and the stretch the decoder needs to settle');
  assert.deepEqual(decoder.coldStarts, [], 'done with');
});

test('a run that begins mid-video and never gets the audio before it stays as it was decoded', async () => {
  const total = Math.round(DURATION * SR);
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(total);
  const progress = [];
  const decoder = new IncrementalDecoder(store, buffers, (p) => progress.push(p), { windowSeconds: 0.6, minWindowSeconds: 0.5 });
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(3)) store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  const S = Math.round(media[3].info.start * SR);
  const { maxErr } = checkSamples(buffers, [[S + PRESKIP, total]]);
  assert.ok(maxErr < 0.02, 'the later windows of the run (which have a lead-in) are not taken for cold starts: ' + maxErr);
  assert.deepEqual(decoder.coldStarts, [S], 'only the first');
  assert.equal(progress.flatMap((p) => p.rewrote || []).length, 0, 'nothing is rewritten without better audio to write');
});

test('a cold start is also written again when no gap is left to bring a window to it', async () => {
  // The watched player's run begins mid-video; the background fetch, in a format that cannot be
  // decoded together with it, first delivers everything before that spot (decoded right up to
  // it, with nothing of its own beyond) and only then the audio that follows.
  decodeCalls.length = 0;
  const total = Math.round(DURATION * SR);
  const store = new SegmentStore({ quarantineMs: 0 });
  const buffers = new TrackBuffers(total);
  const progress = [];
  const decoder = new IncrementalDecoder(store, buffers, (p) => progress.push(p), { windowSeconds: 0.6, minWindowSeconds: 0.5 });
  const init = units.find((u) => u.kind === 'init');
  const media = units.filter((u) => u.kind === 'media');
  const initB = new Uint8Array(init.bytes.length + 3); initB.set(init.bytes); initB.set([0xec, 0x81, 0x00], init.bytes.length); // another format
  const K = 3;
  const S = Math.round(media[K].info.start * SR);
  store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
  for (const u of media.slice(K)) store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  decoder.pump(); await settle(decoder);
  store.ingest({ key: 'helper', source: 'embed', mime: 'audio/webm', bytes: initB, expectedDuration: DURATION });
  for (const u of media.slice(0, K)) store.ingest({ key: 'helper', source: 'embed', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
  store.streams.get('helper').lastAppendAt = Date.now() - 5000; // it has gone quiet for now: what it brought is decoded
  decoder.pump(); await settle(decoder);
  assert.ok(decoder.isComplete(), 'every sample is accounted for');
  assert.deepEqual(zeroRuns(buffers, 0, total), [[S, S + PRESKIP]], 'but the run still begins with the silence of its cold start');
  // the background fetch carries on past that spot
  store.ingest({ key: 'helper', source: 'embed', mime: 'audio/webm', bytes: media[K].bytes, expectedDuration: DURATION });
  store.streams.get('helper').lastAppendAt = Date.now() - 5000;
  decoder.pump(); await settle(decoder);
  assert.deepEqual(zeroRuns(buffers, 0, total), [], 'now it is written again from audio that has its lead-in');
  const { maxErr } = checkSamples(buffers, [[0, total]]);
  assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
  const rewrote = progress.flatMap((p) => p.rewrote || []);
  assert.deepEqual(rewrote.map(([a]) => a), [S]);
  assert.ok(rewrote[0][1] <= S + 4410, 'only that stretch is touched');
  assert.deepEqual(decoder.coldStarts, []);
});

// From a debug log: "Clear cache" at 2:19 of a 4:27 video. Capture started over at the player's
// buffer edge, which that late in a video is its last segment: the first window this decoder saw
// was the stream's last one, 662 samples short (287 of pre-roll, 375 trimmed off the end). All
// of it was taken for pre-roll, and the end of the track was placed, and processed, 8.5 ms late.
test("the stream's last window is placed by the pre-roll its header declares, also when it is the first one decoded", async () => {
  decodeCalls.length = 0;
  const TRIM = 375;
  globalThis.__endTrim = { streamEnd: DURATION, samples: TRIM };
  try {
    const total = Math.round(DURATION * SR);
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(total);
    const decoder = new IncrementalDecoder(store, buffers, () => {});
    const init = units.find((u) => u.kind === 'init');
    const media = units.filter((u) => u.kind === 'media');
    store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: init.bytes, expectedDuration: DURATION });
    const tail = media.slice(-2);
    for (const u of tail) store.ingest({ key: 'main', source: 'main', mime: 'audio/webm', bytes: u.bytes, expectedDuration: DURATION });
    // the stream's header says how much the browser drops at the start of a file (the fixture's own
    // codec has no such delay; the stand-in decoder above drops PRESKIP samples, as for Opus)
    store.streams.get('main').init.codecDelaySeconds = PRESKIP / SR;
    decoder.finish(); await settle(decoder);
    assert.equal(decodeCalls.length >= 1 && decodeCalls[0].start > 0.5, true, 'one mid-stream window, and it reaches the end');
    const S = Math.round(tail[0].info.start * SR);
    const { maxErr, checked } = checkSamples(buffers, [[S + PRESKIP, total - TRIM - 1]]);
    assert.ok(checked > 50);
    assert.ok(maxErr < 0.02, `the audio is where its time says: ${maxErr}`);
  } finally { globalThis.__endTrim = null; }
});

// The header is only a guide for that one case. What a browser drops at the start of a file need
// not be, to the sample, what the stream declares; where the two differ, what was seen decides.
// (Taking the header's word for every window put each of them a millisecond out.)
for (const [label, off] of [['less', -40], ['more', 40]]) {
  test(`windows are placed by what the browser is seen to drop when the header declares ${label}`, async () => {
    decodeCalls.length = 0;
    const total = Math.round(DURATION * SR);
    const store = new SegmentStore({ quarantineMs: 0 });
    const buffers = new TrackBuffers(total);
    const decoder = new IncrementalDecoder(store, buffers, () => {}, { windowSeconds: 0.6, minWindowSeconds: 0.5 });
    store.ingest({ key: 'A', source: 'embed', mime: 'audio/webm', bytes: fixture, expectedDuration: DURATION });
    store.streams.get('A').init.codecDelaySeconds = (PRESKIP + off) / SR;
    decoder.pump(); await settle(decoder);
    assert.ok(decoder.isComplete(), 'complete: ' + JSON.stringify(decoder.decodedSamples));
    assert.ok(decodeCalls.filter((c) => c.start > 0.5).length >= 2, 'several mid-stream windows');
    const { maxErr, checked } = checkSamples(buffers, [[0, total]]);
    assert.ok(checked > 500);
    assert.ok(maxErr < 0.02, `sample alignment error ${maxErr}`);
    assert.deepEqual(zeroRuns(buffers, 0, total), []);
  });
}
