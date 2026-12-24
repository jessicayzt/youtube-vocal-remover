// The separation scheduler against a fake worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SeparatorClient } from '../src/offscreen/separator-client.js';

function setup() {
  const workers = [];
  const createWorker = () => { const w = { posted: [], postMessage(m) { this.posted.push(m); }, terminate() { this.dead = true; } }; workers.push(w); return w; };
  const engine = { active: null, registry: {} };
  const client = new SeparatorClient(engine, { createWorker, watchdog: false });
  const session = { needsProcessing: true, processedChunks: 0, events: [], jobParams: () => ({}), onWorkerEvent(m) { this.events.push(m.type); }, broadcastState() {} };
  engine.active = session;
  const starts = () => workers.flatMap((w) => w.posted.filter((m) => m.type === 'start'));
  const last = () => workers[workers.length - 1];
  return { client, session, workers, starts, last };
}

// A job that finishes with blocks still missing (marked for redoing after it read the bitmap) has
// to go back in the queue: nothing else would ever schedule those blocks.
test('a job that finishes with blocks still missing is scheduled again, a few times at most', () => {
  const { client, session, starts } = setup();
  client.request(session);
  assert.equal(starts().length, 1);
  for (let i = 0; i < 3; i++) client.onMessage({ type: 'done', jobId: client.current.jobId });
  assert.equal(starts().length, 4, 'incomplete: run again');
  client.onMessage({ type: 'done', jobId: client.current.jobId });
  assert.equal(starts().length, 4, 'finishing early again and again without progress: no spinning');
  assert.equal(client.current, null);
});

test('progress lets an unfinished job be scheduled again later', () => {
  const { client, session, starts } = setup();
  client.request(session);
  for (let i = 0; i < 3; i++) client.onMessage({ type: 'done', jobId: client.current.jobId });
  client.onMessage({ type: 'progress', jobId: client.current.jobId, processedChunks: 4 }); // a job's first report: where it starts from
  client.onMessage({ type: 'progress', jobId: client.current.jobId, processedChunks: 5 }); // and this is progress
  client.onMessage({ type: 'done', jobId: client.current.jobId });
  assert.equal(starts().length, 5);
});

// Every 'done' used to count, so jobs that had finished properly used up the three tries, and a
// later one that ended with holes (blocks sent back while it ran) was never scheduled again.
test('jobs that finished properly do not use up the tries of one that later ends with holes', () => {
  const { client, session, starts } = setup();
  for (let i = 0; i < 4; i++) { // four rounds of "something to redo, done completely"
    session.needsProcessing = true;
    client.request(session);
    session.needsProcessing = false; // the job fills every hole
    client.onMessage({ type: 'done', jobId: client.current.jobId });
  }
  assert.equal(starts().length, 4);
  session.needsProcessing = true;
  client.request(session);
  client.onMessage({ type: 'done', jobId: client.current.jobId }); // this one ends with blocks still missing
  assert.equal(starts().length, 6, 'it is scheduled again');
});

// A job that has caught up with the fetched audio waits; when it carries on, it says so. Without
// that the session still counted as waiting, which the watchdog does not watch: an inference
// that hung after the first wait left the engine stuck for every video.
test('a job that waited for audio and then hangs is noticed', () => {
  const { client, workers } = setup();
  const state = { needsProcessing: true, processedChunks: 0, jobParams: () => ({}), broadcastState() {},
    onWorkerEvent(m) { if (m.type === 'backend' || m.type === 'running') this.jobState = 'running'; else if (m.type === 'waiting') this.jobState = 'waiting'; else if (m.type === 'cancelled') this.jobState = 'idle'; } };
  client.engine.active = state;
  client.request(state);
  const id = client.current.jobId;
  client.onMessage({ type: 'backend', jobId: id, backend: 'webgpu' });
  client.onMessage({ type: 'progress', jobId: id, processedChunks: 0 });
  client.onMessage({ type: 'progress', jobId: id, processedChunks: 3 });
  client.onMessage({ type: 'waiting', jobId: id });
  client.lastEventAt = Date.now() - 10 * 60 * 1000;
  client.watchdog();
  assert.equal(workers.length, 1, 'waiting for audio is not a stall, however long it takes');
  client.onMessage({ type: 'running', jobId: id }); // audio arrived: an inference starts ... and never returns
  client.lastEventAt = Date.now() - 3 * 60 * 1000;
  client.watchdog();
  assert.equal(workers.length, 2, 'the wedged worker is replaced');
  assert.ok(workers[0].dead);
});

// A video left half-processed kept its job running flat out under whatever was watched next:
// the pacing only ever looked at the job's own video.
test('a job for a video in the background gives way while another video is being listened to', () => {
  const { client, session, last, starts } = setup();
  const watched = { needsProcessing: false, playingLive: true };
  client.engine.active = watched; // a finished video is playing
  client.request(session);        // while this one still has work to do
  assert.equal(starts().pop().yield, true, 'started in the background');
  watched.playingLive = false;    // the person pauses
  client.listening();
  assert.deepEqual(last().posted.pop(), { type: 'yield', jobId: client.current.jobId, on: false }, 'full speed while nothing plays');
  watched.playingLive = true;
  client.listening();
  assert.equal(last().posted.pop().on, true);
  client.engine.active = session; // its own video comes to the front: its own pacing applies
  client.listening();
  assert.equal(last().posted.pop().on, false);
});

test('a failed job is retried, then on WebAssembly, and only then reported', () => {
  const { client, session, workers, starts } = setup();
  client.request(session);
  client.onMessage({ type: 'error', jobId: client.current.jobId, message: 'the model returned no audio (webgpu)' });
  assert.equal(workers.length, 2, 'a fresh worker');
  assert.ok(workers[0].dead);
  assert.equal(client.forceWasm, false);
  client.onMessage({ type: 'error', jobId: client.current.jobId, message: 'again' });
  assert.equal(client.forceWasm, true, 'twice: WebAssembly from here on');
  assert.equal(workers[2].posted[0].forceWasm, true, 'and the new worker is told so');
  assert.equal(starts().length, 3);
  client.onMessage({ type: 'error', jobId: client.current.jobId, message: 'out of memory' });
  assert.ok(session.events.includes('error'), 'the third failure is shown');
  assert.equal(starts().length, 3, 'and not retried');
});

test('an error long ago does not count towards giving up once processing works again', () => {
  const { client, session } = setup();
  client.request(session);
  client.onMessage({ type: 'error', jobId: client.current.jobId, message: 'blip' });
  assert.equal(session.jobErrors, 1);
  client.onMessage({ type: 'progress', jobId: client.current.jobId, processedChunks: 3 });
  assert.equal(session.jobErrors, 0);
});

// The backend's self-check is its first inference: it compiles the GPU pipelines and can take
// minutes. It ran under the model load's three-minute limit, so a machine that was merely slow
// was restarted in the middle of it, twice, and then sent to WebAssembly for good.
test("the backend's self-check gets the first chunk's time, and the panel still says it is loading", () => {
  const { client, session, workers } = setup();
  session.onWorkerEvent = function (m) { this.events.push(m.type); if (m.type === 'loading') this.jobState = 'loading'; };
  client.request(session);
  const id = client.current.jobId;
  client.onMessage({ type: 'loading', jobId: id });
  client.onMessage({ type: 'probing', jobId: id });
  assert.ok(!session.events.includes('probing'), 'the session is not told: for it the model is still loading');
  client.lastEventAt = Date.now() - 4 * 60 * 1000; // four minutes into the self-check
  client.watchdog();
  assert.equal(workers.length, 1, 'still within its allowance');
  client.lastEventAt = Date.now() - 6 * 60 * 1000;
  client.watchdog();
  assert.equal(workers.length, 2, 'six minutes is a stall');
});

// Found in review: with the stall only counted while the model loads, a GPU that wedged on its
// first inference was restarted every five minutes for ever and never tried on WebAssembly.
test('a backend that cannot get through its first inference twice is given up for WebAssembly', () => {
  const { client, session, workers } = setup();
  session.onWorkerEvent = function (m) { if (m.type === 'loading') this.jobState = 'loading'; else if (m.type === 'backend') this.jobState = 'running'; else if (m.type === 'cancelled') this.jobState = 'idle'; };
  client.request(session);
  for (const round of [1, 2]) {
    const id = client.current.jobId;
    client.onMessage({ type: 'loading', jobId: id });
    client.onMessage({ type: 'probing', jobId: id }); // the self-check starts ... and never returns
    client.lastEventAt = Date.now() - 6 * 60 * 1000;
    client.watchdog();
    assert.equal(workers.length, round + 1, 'the wedged worker is replaced');
  }
  assert.equal(client.forceWasm, true, 'twice: WebAssembly from here on');
  assert.equal(workers[2].posted[0].forceWasm, true);
});

test('a hang on the first chunk after the self-check passed counts the same way', () => {
  const { client, session, workers } = setup();
  session.onWorkerEvent = function (m) { if (m.type === 'loading') this.jobState = 'loading'; else if (m.type === 'backend') this.jobState = 'running'; else if (m.type === 'cancelled') this.jobState = 'idle'; };
  client.request(session);
  for (const round of [1, 2]) {
    const id = client.current.jobId;
    client.onMessage({ type: 'loading', jobId: id });
    client.onMessage({ type: 'backend', jobId: id, backend: 'webgpu' });
    client.onMessage({ type: 'progress', jobId: id, processedChunks: 0 });
    client.lastEventAt = Date.now() - 6 * 60 * 1000;
    client.watchdog();
    assert.equal(workers.length, round + 1);
  }
  assert.equal(client.forceWasm, true);
});
