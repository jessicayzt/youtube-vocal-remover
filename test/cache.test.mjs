// The IndexedDB cache against an in-memory stand-in with honest transaction ordering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeIDBFactory } from './helpers/fake-idb.mjs';
import { TrackCache, videoOfKey } from '../src/offscreen/cache.js';

function fresh(limitBytes) {
  const idb = new FakeIDBFactory();
  globalThis.indexedDB = idb;
  return { idb, cache: new TrackCache(limitBytes ? { limitBytes } : undefined) };
}
const pcm = (n, v) => new Int16Array(n).fill(v).buffer;
const mixRec = (video, bytes = 100) => ({ key: `v7|${video}|mix`, videoId: video, kind: 'mix', totalSamples: 4, mixL: pcm(4, 11), mixR: pcm(4, -11), mixReady: new Uint8Array([1]).buffer, bytes });
const instRec = (video, bytes = 100, complete = true) => ({ key: `v7|${video}|inst_hq_5|high`, videoId: video, kind: 'inst', totalSamples: 4, instL: pcm(4, 7), instR: pcm(4, -7), instReady: new Uint8Array([1]).buffer, complete, bytes });
const keys = (idb) => idb.keys('vrx-cache', 'tracks');

test('a saved record comes back byte for byte, and a key that is not there is null', async () => {
  const { cache } = fresh();
  assert.equal(await cache.save(mixRec('a')), true);
  const back = await cache.load('v7|a|mix');
  assert.equal(back.totalSamples, 4);
  assert.deepEqual([...new Int16Array(back.mixL)], [11, 11, 11, 11]);
  assert.deepEqual([...new Int16Array(back.mixR)], [-11, -11, -11, -11]);
  assert.equal(await cache.load('v7|nothing|mix'), null, 'not a request object, not undefined: null');
});

// Going by record, the cache took a video's mixture before its instrumental every time: the
// mixture is always saved first, so it is always the older of the two.
test('room is made by whole videos, least recently used first, never by half of one', async () => {
  const { idb, cache } = fresh(250);
  await cache.save(mixRec('a')); await cache.save(instRec('a'));
  await new Promise((r) => setTimeout(r, 3));
  await cache.save(mixRec('b'));
  assert.deepEqual(keys(idb), ['v7|b|mix'], 'video a went as a whole, instrumental included');
  await cache.save(instRec('b'));
  assert.deepEqual(keys(idb), ['v7|b|inst_hq_5|high', 'v7|b|mix']);
  assert.deepEqual(idb.keys('vrx-cache', 'meta'), keys(idb), 'and the small store agrees');
});

test('a video loaded again counts as used: it outlives one saved before that', async () => {
  const { idb, cache } = fresh(450);
  await cache.save(mixRec('a')); await cache.save(instRec('a'));
  await new Promise((r) => setTimeout(r, 3));
  await cache.save(mixRec('b')); await cache.save(instRec('b'));
  await new Promise((r) => setTimeout(r, 3));
  await cache.touch('v7|a|mix'); await cache.touch('v7|a|inst_hq_5|high'); // video a is opened again
  await new Promise((r) => setTimeout(r, 3));
  await cache.save(mixRec('c'));
  assert.deepEqual(keys(idb), ['v7|a|inst_hq_5|high', 'v7|a|mix', 'v7|c|mix'], 'b was the least recently used');
});

test('the video just saved is kept even when it alone is over the limit', async () => {
  const { idb, cache } = fresh(150);
  await cache.save(mixRec('a')); await cache.save(instRec('a'));
  assert.deepEqual(keys(idb), ['v7|a|inst_hq_5|high', 'v7|a|mix']);
});

// "Clear cache" while a video is still being written out: the engine session holding the audio
// went on saving, and the cache filled up again behind the click.
test('what was cleared stays cleared: a save made for the cache as it was is refused', async () => {
  const { idb, cache } = fresh();
  const epoch = cache.epoch;
  await cache.save(mixRec('a'), epoch);
  assert.equal(await cache.clear(), true);
  assert.deepEqual(keys(idb), []);
  assert.equal(await cache.save(instRec('a'), epoch), false, 'refused: it belongs to the cache from before the clear');
  assert.deepEqual(keys(idb), []);
  assert.equal(await cache.save(instRec('b')), true, 'a save made for the cache as it is now is fine');
});

test('a save and a clear issued together leave nothing behind, whichever gets there first', async () => {
  for (const delay of [0, 1, 2]) {
    const { idb, cache } = fresh();
    await cache.open();
    const epoch = cache.epoch;
    const saving = cache.save(mixRec('a'), epoch);
    for (let i = 0; i < delay; i++) await new Promise((r) => setImmediate(r)); // the save's transaction may or may not exist yet
    const clearing = cache.clear();
    await Promise.all([saving, clearing]);
    await idb.idle();
    assert.deepEqual(keys(idb), [], `nothing left (clear issued ${delay} ticks after the save)`);
    assert.deepEqual(idb.keys('vrx-cache', 'meta'), []);
  }
});

test('whether a finished instrumental is saved can be asked without reading the audio', async () => {
  const { idb, cache } = fresh();
  await cache.save(mixRec('a')); await cache.save(instRec('a')); await cache.save(instRec('b', 100, false));
  const mark = idb.log.length;
  assert.equal(await cache.hasComplete('v7|a|inst_hq_5|high'), true);
  assert.equal(await cache.hasComplete('v7|b|inst_hq_5|high'), false, 'saved, but not finished');
  assert.equal(await cache.hasComplete('v7|a|mix'), false);
  assert.equal(await cache.hasComplete('v7|z|inst_hq_5|high'), false);
  assert.ok(idb.opsSince(mark).every((e) => e.store === 'meta'), 'only the small store is read');
});

test('a cache key names its video', () => {
  assert.equal(videoOfKey('v7|dQw4w9WgXcQ|mix'), 'dQw4w9WgXcQ');
  assert.equal(videoOfKey('v7|dQw4w9WgXcQ|inst_hq_5|high'), 'dQw4w9WgXcQ');
});
