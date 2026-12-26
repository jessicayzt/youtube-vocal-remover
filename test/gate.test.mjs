// The rule that keeps the extension from disturbing the page's player while it is starting up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/shared/gate.js', import.meta.url), 'utf8'), ctx);
const settled = (state, minBuffer = 8) => vm.runInContext('VRX.gate.playerSettled', ctx)(state, minBuffer);
const isSilent = (info, takeover = true) => vm.runInContext('VRX.gate.outputIsSilent', ctx)(info, takeover);
const cause = (info) => vm.runInContext('VRX.gate.silenceCause', ctx)(info);
const storeSilence = (peaks) => vm.runInContext('VRX.gate.storeSilence', ctx)(peaks);

// The regression. At page load the player is paused because it has not started yet, and a gate
// that treated "paused" as safe opened immediately -- launching the engine straight into the
// player's cold start, which is exactly when YouTube complains about interruptions.
test('a player that has not started yet is never settled', () => {
  assert.equal(settled({ readyState: 0, paused: true, bufferedAhead: 0 }), false);
  assert.equal(settled({ readyState: 1, paused: true, bufferedAhead: 0 }), false, 'metadata known, still starting');
  assert.equal(settled({ readyState: 2, paused: true, bufferedAhead: 3 }), false);
  assert.equal(settled({ readyState: 1, paused: false, bufferedAhead: 30 }), false, 'readyState rules, whatever the buffer says');
});

test('a playing player needs a real buffer ahead of it', () => {
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: 0 }), false);
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: 7.9 }), false);
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: 8 }), true);
  assert.equal(settled({ readyState: 3, paused: false, bufferedAhead: 40 }), true);
});

test('a loaded but never started player is not a steady state either', () => {
  // whoever presses play is about to make the player fetch hard
  assert.equal(settled({ readyState: 4, paused: true, bufferedAhead: 60 }), false);
  assert.equal(settled({ readyState: 4, paused: true, bufferedAhead: 60, hasPlayed: false }), false);
});

test('a player paused mid-watch needs less runway', () => {
  assert.equal(settled({ readyState: 4, paused: true, hasPlayed: true, bufferedAhead: 3.9 }), false);
  assert.equal(settled({ readyState: 4, paused: true, hasPlayed: true, bufferedAhead: 4 }), true, 'half of the playing threshold');
});

test('an ad is never a good time to start', () => {
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: 60, adShowing: true }), false);
});

test('missing or nonsense state is treated as not settled', () => {
  assert.equal(settled(null), false);
  assert.equal(settled({}), false);
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: NaN }), false);
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: undefined }), false);
});

test('the threshold is honoured', () => {
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: 10 }, 12), false);
  assert.equal(settled({ readyState: 4, paused: false, bufferedAhead: 10 }, 4), true);
});

// Silence is always worse than the untouched original, so the engine watches its own output and
// hands the audio back when it produces nothing.
test('holding the audio while emitting nothing counts as silent', () => {
  const quiet = { playing: true, hasBuffers: true, outPeak: 0, srcPeak: 0.5 };
  assert.equal(isSilent(quiet, true), true);
  assert.equal(isSilent(quiet, false), false, 'not our problem when the page still has its audio');
  assert.equal(isSilent({ ...quiet, playing: false }, true), false, 'paused is meant to be silent');
  assert.equal(isSilent({ ...quiet, hasBuffers: false }, true), false, 'nothing loaded yet');
  assert.equal(isSilent({ ...quiet, outPeak: 0.2 }, true), false, 'audible');
  assert.equal(isSilent(null, true), false);
});

// Silence read from the stores is three different things, and only one of them should let the
// page's audio -- vocals and all -- through under a green bar.
test('silence from the stores is told apart by what the stores hold', () => {
  assert.equal(storeSilence({ mixPeak: 0, instPeak: 0 }), 'mix-silent', 'nothing to separate: a gap or true silence');
  assert.equal(storeSilence({ mixPeak: 0.5, instPeak: 0 }), 'inst-zero', 'audio in, exactly nothing out: a failed inference');
  assert.equal(storeSilence({ mixPeak: 0.5, instPeak: 0.00005 }), 'inst-quiet', 'a trace of output: a quiet instrumental, which is right');
  assert.equal(storeSilence(null), 'mix-silent');
});

test('with per-block counts, an empty instrumental is found even next to a few good blocks', () => {
  assert.equal(storeSilence({ mixPeak: 0.5, instPeak: 0.2, green: 60, zeroSuspect: 50 }), 'inst-zero', 'mostly empty: a failure');
  assert.equal(storeSilence({ mixPeak: 0.5, instPeak: 0.0001, green: 60, zeroSuspect: 0 }), 'inst-quiet');
  assert.equal(storeSilence({ mixPeak: 0, instPeak: 0, green: 60, zeroSuspect: 60 }), 'inst-zero', 'empty with no mixture to compare: distrusted');
  assert.equal(storeSilence({ mixPeak: 0, instPeak: 0, green: 60, zeroSuspect: 0 }), 'mix-silent');
  assert.equal(storeSilence({ mixPeak: 0, instPeak: 0, green: 0, zeroSuspect: 0 }), 'mix-silent', 'nothing green: not the instrumental');
});

test('the two peaks say which side went quiet', () => {
  assert.equal(cause({ srcPeak: 0.5, outPeak: 0 }), 'after-mix', 'read audio but emitted none');
  assert.equal(cause({ srcPeak: 0, outPeak: 0 }), 'source', 'the decoded audio is itself silent');
});

// A soft passage with the player's volume low, or the player muted, is quiet because the person
// made it so. Taken for a silenced output, it handed the audio to the page for ten seconds: at
// the same low volume with the vocals back, or, unmuted within them, the plain original.
test('silence that the volume explains is not a fault; silence that it does not explain is', () => {
  assert.equal(cause({ srcPeak: 0.0014, outPeak: 0.00007, gain: 0.05, envelope: 1 }), 'by-volume');
  assert.equal(cause({ srcPeak: 0.3, outPeak: 0, gain: 0, envelope: 1 }), 'by-volume', 'muted');
  assert.equal(cause({ srcPeak: 0.3, outPeak: 0, gain: 0.8, envelope: 1 }), 'after-mix');
  assert.equal(cause({ srcPeak: 0.3, outPeak: 0, gain: 0.8, envelope: 0 }), 'after-mix', 'an envelope that never opened is a fault, whatever the volume');
  assert.equal(cause({ srcPeak: 0.3, outPeak: 0 }), 'after-mix', 'no gain reported: taken as full');
  assert.equal(cause({ srcPeak: 0, outPeak: 0, gain: 0.8 }), 'source');
});

// ------------------------------------------------------------------ the background fetch
// From a debug log of a real run: the two embedded players never started for that video, half a
// minute each (more with every seek), and only the hidden watch page delivered. After "Clear
// cache" the same walk began again, with the panel on "waiting for more audio" all the while.
// (the module runs in its own context here: what it returns is copied so it compares as plain data)
const plain = (v) => (v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)));
const helperOrder = (...a) => plain(vm.runInContext('VRX.gate.helperOrder', ctx)(...a));
const helperHintAfter = (...a) => plain(vm.runInContext('VRX.gate.helperHintAfter', ctx)(...a));
const helperVerdict = (h) => vm.runInContext('VRX.gate.helperVerdict', ctx)(h);
const STAGES = ['embed-nocookie', 'embed-iframe', 'watch-iframe', 'watch-tab'];
const DAY = 24 * 60 * 60 * 1000;

test('with nothing remembered, the ways of fetching are tried in their usual order', () => {
  assert.deepEqual(helperOrder(STAGES, { videoId: 'A' }), STAGES);
  assert.deepEqual(helperOrder(STAGES, { videoId: 'A', worked: { videoId: 'B', kind: 'watch-iframe' } }), STAGES, 'what worked for another video in this tab says little');
  assert.notEqual(helperOrder(STAGES, { videoId: 'A' }), STAGES, 'a copy: the caller may keep it');
});

test('the way that delivered for this video goes first when its session starts over', () => {
  const order = helperOrder(STAGES, { videoId: 'A', worked: { videoId: 'A', kind: 'watch-iframe' } });
  assert.deepEqual(order, ['watch-iframe', 'embed-nocookie', 'embed-iframe', 'watch-tab'], 'and the others follow in their usual order');
  // ... and after a reload of the page, from what was remembered across page loads
  assert.deepEqual(helperOrder(STAGES, { videoId: 'A', hint: { kind: 'watch-iframe', videoId: 'A', count: 1, at: 0 } })[0], 'watch-iframe', 'however long ago');
  assert.deepEqual(helperOrder(STAGES, { videoId: 'A', worked: { videoId: 'A', kind: 'embed-nocookie' } }), STAGES, 'the first way working is the usual order');
  assert.deepEqual(helperOrder(STAGES, { videoId: 'A', worked: { videoId: 'A', kind: 'no-such-way' } }), STAGES);
});

test('one video needing a later way does not change the order for the next video; several in a row do, for a few days', () => {
  const now = 100 * DAY;
  const once = { kind: 'watch-iframe', videoId: 'A', count: 1, at: now };
  assert.deepEqual(helperOrder(STAGES, { videoId: 'B', hint: once, now }), STAGES, 'that video may simply not allow embedding');
  const twice = { kind: 'watch-iframe', videoId: 'B', count: 2, at: now };
  assert.equal(helperOrder(STAGES, { videoId: 'C', hint: twice, now: now + DAY })[0], 'watch-iframe');
  assert.deepEqual(helperOrder(STAGES, { videoId: 'C', hint: twice, now: now + 4 * DAY }), STAGES, 'after a while the usual order is tried again');
});

test('what is remembered: nothing when the first way works, otherwise the way and how many videos in a row needed it', () => {
  const now = 5000;
  assert.equal(helperHintAfter(STAGES, null, { kind: 'embed-nocookie', videoId: 'A', fromTheTop: true, now }), null);
  assert.equal(helperHintAfter(STAGES, { kind: 'watch-iframe', videoId: 'A', count: 3, at: 1 }, { kind: 'embed-nocookie', videoId: 'B', fromTheTop: true, now }), null, 'the first way works again: forgotten');
  const a = helperHintAfter(STAGES, null, { kind: 'watch-iframe', videoId: 'A', fromTheTop: true, now });
  assert.deepEqual(a, { kind: 'watch-iframe', videoId: 'A', count: 1, at: now });
  assert.deepEqual(helperHintAfter(STAGES, a, { kind: 'watch-iframe', videoId: 'A', fromTheTop: true, now: now + 1 }), { kind: 'watch-iframe', videoId: 'A', count: 1, at: now + 1 }, 'the same video again is not another video');
  const b = helperHintAfter(STAGES, a, { kind: 'watch-iframe', videoId: 'B', fromTheTop: true, now: now + 2 });
  assert.deepEqual(b, { kind: 'watch-iframe', videoId: 'B', count: 2, at: now + 2 });
  assert.deepEqual(helperHintAfter(STAGES, b, { kind: 'watch-tab', videoId: 'C', fromTheTop: true, now: now + 3 }), { kind: 'watch-tab', videoId: 'C', count: 1, at: now + 3 }, 'another way: counted afresh');
  // Started with the remembered way, the ways before it were not tried: nothing new is known
  // about them, so the age of the hint stays what it was (and it runs out in the end).
  assert.deepEqual(helperHintAfter(STAGES, b, { kind: 'watch-iframe', videoId: 'D', fromTheTop: false, now: now + 9 }), { kind: 'watch-iframe', videoId: 'D', count: 2, at: now + 2 });
});

test('a full walk: two videos that need the hidden watch page, and the third starts with it', () => {
  let hint = null, now = 0;
  for (const video of ['A', 'B']) {
    assert.equal(helperOrder(STAGES, { videoId: video, hint, now })[0], 'embed-nocookie', video + ' starts at the top');
    hint = helperHintAfter(STAGES, hint, { kind: 'watch-iframe', videoId: video, fromTheTop: true, now });
    assert.equal(helperOrder(STAGES, { videoId: video, hint, now })[0], 'watch-iframe', video + ' itself, started over, goes straight there');
    now += 60000;
  }
  assert.equal(helperOrder(STAGES, { videoId: 'C', hint, now })[0], 'watch-iframe');
});

test('a helper is given up on by the time it has had to work, not by the clock', () => {
  assert.equal(helperVerdict({ alive: false, progress: false, activeMs: 14000, quietMs: 14000 }), null);
  assert.equal(helperVerdict({ alive: false, progress: false, activeMs: 16000, quietMs: 16000 }), 'the helper player page never loaded');
  assert.equal(helperVerdict({ alive: true, progress: false, activeMs: 29000, quietMs: 29000 }), null);
  assert.equal(helperVerdict({ alive: true, progress: false, activeMs: 31000, quietMs: 31000 }), 'the helper player did not start');
  assert.equal(helperVerdict({ alive: true, progress: true, activeMs: 500000, quietMs: 44000 }), null, 'delivering: only a long silence counts');
  assert.equal(helperVerdict({ alive: true, progress: true, activeMs: 500000, quietMs: 46000 }), 'the helper player stopped delivering audio');
  assert.equal(helperVerdict({ alive: true, progress: true, ended: true, activeMs: 500000, quietMs: 500000 }), null, 'it has fetched everything');
  assert.equal(helperVerdict(null), null);
});

test('a video is remembered by a short tag, not by its id', () => {
  const tag = (id) => vm.runInContext('VRX.gate.helperVideoTag', ctx)(id);
  assert.equal(tag('dQw4w9WgXcQ'), tag('dQw4w9WgXcQ'), 'the same video gives the same tag');
  assert.notEqual(tag('dQw4w9WgXcQ'), tag('dQw4w9WgXcR'));
  assert.ok(!tag('dQw4w9WgXcQ').includes('dQw4w') && tag('dQw4w9WgXcQ').length <= 7);
});

// From the debug logs: on every video tried, the two embedded players loaded their page, knew
// which video they were for, were asked to play twenty times in ten seconds, and never so much
// as picked a source -- and each was then waited for until its half minute was up.
const helperInert = (report) => vm.runInContext('VRX.gate.helperInert', ctx)(report);
test('a hidden player that has been asked to play as often as it will be, and has loaded nothing, is not waited for', () => {
  const dead = { kicks: 20, readyState: 0, networkState: 0, source: 'none', sourceBuffers: 0, ad: false };
  assert.equal(helperInert(dead), true);
  assert.equal(helperInert({ ...dead, kicks: 11 }), false, 'still being asked');
  assert.equal(helperInert({ ...dead, networkState: 2 }), false, 'loading, however slowly');
  assert.equal(helperInert({ ...dead, source: 'blob' }), false, 'it has a source');
  assert.equal(helperInert({ ...dead, sourceBuffers: 2 }), false);
  assert.equal(helperInert({ ...dead, readyState: 1 }), false);
  assert.equal(helperInert({ ...dead, ad: true }), false, 'an ad is running its course');
  assert.equal(helperInert(null), false);
  assert.equal(helperVerdict({ alive: true, progress: false, inert: true, activeMs: 11000, quietMs: 11000 }), null, 'a moment longer, in case its report was early');
  assert.equal(helperVerdict({ alive: true, progress: false, inert: true, activeMs: 12500, quietMs: 12500 }), 'the helper player did not start');
  assert.equal(helperVerdict({ alive: true, progress: false, inert: false, activeMs: 25000, quietMs: 25000 }), null, 'one that may yet start keeps its half minute');
  assert.equal(helperVerdict({ alive: true, progress: true, inert: true, activeMs: 20000, quietMs: 1000 }), null, 'it delivered after all');
});

// From a debug log: 232 for a video of 232.161 s right after autoplay had moved on to it, and 267
// for one of 266.941 s after Back.
const videoLength = (element, player) => vm.runInContext('VRX.gate.videoLength', ctx)(element, player);
test('of the element\'s and the player\'s length for a video, the exact one is used', () => {
  assert.equal(videoLength(232, 232.161), 232.161, 'the element rounds, the player does not');
  assert.equal(videoLength(267, 266.941), 266.941);
  assert.equal(videoLength(232.161, 232), 232.161, 'the element is exact: it stands');
  assert.equal(videoLength(232.161, 232.161), 232.161);
  assert.equal(videoLength(232, 232), 232, 'both whole: so be it');
  assert.equal(videoLength(232, NaN), 232);
  assert.equal(videoLength(232, 233.2), 232, 'more than a rounding apart: the element\'s own');
  assert.equal(videoLength(NaN, 232.161), 232.161);
  assert.ok(Number.isNaN(videoLength(NaN, NaN)));
  assert.ok(Number.isNaN(videoLength(0, -1)));
});
