// The debug log (src/shared/log.js): what each part of the extension notes down for
// troubleshooting, and the text the popup hands over. A log line must never break the code that
// writes it, must stay small, and must read the same wherever it was recorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

vm.runInThisContext(readFileSync(new URL('../src/shared/log.js', import.meta.url), 'utf8'));
const LOG = globalThis.VRX.log;

test('an entry carries its time, where it was recorded, its number, who speaks and what happened', () => {
  const log = LOG.createLog({ origin: 'e' });
  const before = Date.now();
  const e = log.add('session', 'asking the page for its audio', { why: 'audio is at hand', at: 12.3456789 }, 'vid00000001');
  assert.ok(e.t >= before && e.t <= Date.now());
  assert.deepEqual({ o: e.o, n: e.n, s: e.s, m: e.m, v: e.v }, { o: 'e', n: 1, s: 'session', m: 'asking the page for its audio', v: 'vid00000001' });
  assert.deepEqual(e.d, { why: 'audio is at hand', at: 12.346 }, 'numbers are kept to three decimals');
  assert.equal(log.add('session', 'next').n, 2);
  assert.equal(log.size, 2);
});

test('details are kept small and plain', () => {
  const log = LOG.createLog({ origin: 'e' });
  const loop = {}; loop.self = loop;
  const e = log.add('page', 'x'.repeat(1000), { long: 'y'.repeat(1000), fn() {}, gone: undefined, nested: { a: 1 }, loop, err: new Error('boom'), nan: NaN, yes: true });
  assert.equal(e.m.length, 400, 'a long message is cut');
  assert.equal(e.d.long.length, 400, 'and so is a long value');
  assert.ok(!('fn' in e.d) && !('gone' in e.d), 'functions and missing values are left out');
  assert.equal(e.d.nested, '{"a":1}');
  assert.equal(e.d.loop, '[object]', 'what cannot be written down is named, not thrown');
  assert.equal(e.d.err, 'boom');
  assert.equal(e.d.nan, 'NaN');
  assert.equal(e.d.yes, true);
  assert.doesNotThrow(() => JSON.stringify(log.entries()), 'every entry can cross a message boundary');
});

test('a log line never breaks the code that writes it', () => {
  const log = LOG.createLog({ origin: 'e', mirror: () => { throw new Error('console gone'); }, sink: () => { throw new Error('port gone'); } });
  const bad = { get boom() { throw new Error('getter'); } };
  assert.doesNotThrow(() => log.add('page', 'with a failing console and connection'));
  assert.doesNotThrow(() => log.add('page', 'with details that throw', bad));
  assert.doesNotThrow(() => log.add(null, null, 'just a string'));
});

test('only the newest entries are kept', () => {
  const log = LOG.createLog({ origin: 'e', max: 5 });
  for (let i = 1; i <= 12; i++) log.add('x', 'line ' + i);
  assert.deepEqual(log.entries().map((e) => e.m), ['line 8', 'line 9', 'line 10', 'line 11', 'line 12']);
});

test('each new entry goes to the console and to whoever passes it on', () => {
  const shown = [], passed = [];
  const log = LOG.createLog({ origin: 'pabc', mirror: (e) => shown.push(e.m), sink: (e) => passed.push(e.o + '#' + e.n) });
  log.add('page', 'one'); log.add('hook', 'two');
  assert.deepEqual(shown, ['one', 'two']);
  assert.deepEqual(passed, ['pabc#1', 'pabc#2']);
});

test("another context's entries are taken in as they are, and anything else is refused", () => {
  const engine = LOG.createLog({ origin: 'e' });
  const page = LOG.createLog({ origin: 'pabc' });
  page.add('page', 'session starting', { transpose: 3 }, 'vid00000001');
  const n = engine.ingest([...page.entries(), null, 'text', { m: 'no time' }, { t: 5, m: 7 }, { t: Date.now(), m: 'bare' }]);
  assert.equal(n, 2);
  const [a, b] = engine.entries();
  assert.deepEqual({ o: a.o, n: a.n, s: a.s, m: a.m, d: a.d, v: a.v }, { o: 'pabc', n: 1, s: 'page', m: 'session starting', d: { transpose: 3 }, v: 'vid00000001' });
  assert.deepEqual({ o: b.o, s: b.s, m: b.m }, { o: '?', s: '?', m: 'bare' });
  assert.equal(engine.ingest('nonsense'), 0);
});

test('logs are merged in time order, each entry once', () => {
  const engine = LOG.createLog({ origin: 'e' }), page = LOG.createLog({ origin: 'p1' });
  page.addAt(1000, 'page', 'A');
  engine.addAt(1500, 'session', 'B');
  page.addAt(2000, 'page', 'C');
  page.addAt(2000, 'page', 'D'); // the same millisecond: kept in the order they were written
  engine.ingest(page.entries()); // the page passed its lines on, and is asked for them again by the popup
  const merged = LOG.merge(engine.entries(), page.entries());
  assert.deepEqual(merged.map((e) => e.m), ['A', 'B', 'C', 'D']);
});

test('a line reads: time, who, the video, what happened, the details', () => {
  const log = LOG.createLog({ origin: 'e' });
  const t = new Date(2026, 11, 25, 9, 5, 7, 42).getTime();
  const line = LOG.formatEntry(log.addAt(t, 'worklet', 'pitch shifter emptied and primed', { transpose: 3, rate: 1, note: 'two words' }, 'vid00000001'));
  assert.equal(line, '09:05:07.042 worklet  [vid00000001] pitch shifter emptied and primed  transpose=3 rate=1 note="two words"');
  assert.equal(LOG.formatEntry(log.addAt(t, 'page', 'plain')), '09:05:07.042 page     plain');
});

test('the report says what state everything is in, then lists every line', () => {
  const engine = LOG.createLog({ origin: 'e' }), page = LOG.createLog({ origin: 'p1' });
  engine.addAt(1000, 'engine', 'engine started');
  page.addAt(2000, 'page', 'Clear cache pressed');
  const { text, lines } = LOG.report({
    engine: {
      ok: true, entries: engine.entries(),
      info: {
        version: '0.1.5', threads: 8, webgpu: true, active: 'vid00000001',
        audio: { ready: true, state: 'running', sampleRate: 44100 }, separator: { forceWasm: false, current: null, queue: [] },
        sessions: [{ videoId: 'vid00000001', complete: true, fromCache: false, holdsAudio: true, pageSilent: true, settings: { semitones: 3, quality: 'high' } }],
      },
    },
    page: { ok: true, entries: page.entries(), info: { videoId: 'vid00000001', sessionActive: true, panel: { phase: 'ready', message: 'Vocals removed for the whole video.' }, video: { at: 12.5, paused: false } } },
    settings: { enabled: true, semitones: 3 }, version: '0.1.5', now: new Date(2026, 11, 25, 9, 0, 0).getTime(), browser: 'TestBrowser/1.0',
  });
  assert.equal(lines, 2);
  const head = text.split('\n').filter((l) => l.startsWith('# '));
  assert.equal(head[0], '# YouTube Vocal Remover debug log');
  assert.match(head[1], /^# saved: 2026-12-25 09:00:00 \(UTC[+-]\d\d:\d\d\)$/);
  assert.ok(head.includes('# extension: 0.1.5'));
  assert.ok(head.includes('# engine: running'));
  assert.ok(head.includes('# settings: enabled=true semitones=3'));
  assert.ok(head.some((l) => l.startsWith('# audio output: ready=true state=running sampleRate=44100')));
  assert.ok(head.some((l) => l === '# video vid00000001: complete=true fromCache=false holdsAudio=true pageSilent=true'));
  assert.ok(head.some((l) => l === '# video vid00000001 settings: semitones=3 quality=high'));
  assert.ok(head.some((l) => l.startsWith('# this tab, panel: phase=ready message="Vocals removed for the whole video."')));
  assert.ok(head.some((l) => /^# lines: 2, from \d\d:\d\d:\d\d\.\d{3} to \d\d:\d\d:\d\d\.\d{3}$/.test(l)));
  const body = text.split('\n').filter((l) => l && !l.startsWith('# '));
  assert.equal(body.length, 2);
  assert.match(body[0], /engine {3}engine started$/);
  assert.match(body[1], /page {5}Clear cache pressed$/);
});

test('with no engine running and no page answering, the report says so and is still a report', () => {
  const { text, lines } = LOG.report({ version: '0.1.5', now: Date.now() });
  assert.equal(lines, 0);
  assert.match(text, /# engine: not running/);
  assert.match(text, /# this tab: no answer from a YouTube page script/);
  assert.match(text, /# lines: 0\n$/);
});
