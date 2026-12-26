// One Session per YouTube video: owns the shared PCM stores, capture ingestion, incremental
// decoding, the separation job, playback sync/takeover decisions, cache persistence and the
// status broadcast to the controller content script.
import { TrackBuffers, SAMPLE_RATE, BLOCK_SIZE, INT16_SCALE } from './buffers.js';
import { SegmentStore, IncrementalDecoder } from './decoder.js';
import { dlog } from './dlog.js';

const R = globalThis.VRX.ranges;
const b64 = globalThis.VRX.b64;
/**
 * Bumped whenever the decode or separation pipeline changes in a way that makes older cached
 * audio untrustworthy; entries from other versions are ignored and evicted on startup.
 *
 * v3: earlier versions filled regions the browser could not decode with silence and then stored
 * that as if it were decoded audio. A cached mixture like that is restored and trusted, so it is
 * never re-fetched, and the separation of silence is silence -- whole tracks came back mute.
 * v4: ad audio reached the mixture (a flagged append was let through when its MediaSource reported
 * the video's own length) and was cached as if it were the video's own.
 * v5: the first release replayed the previous playlist video's stream start into the next video,
 * so a cached track may begin with another video's audio ("stale audio leaking through").
 * v6: instrumentals were saved with the ready bitmap copied after the samples, so blocks finished
 * during the copy were saved ready and empty; and a backend failing without an error had its
 * empty or recycled output stored as finished. Either plays as silence under a green bar.
 * v7: the decoder could leave one sample at the end of a decode run unwritten, and the last
 * second of a track silent, both marked decoded; the instrumental made from such a mixture
 * carries the tick or the cut for good.
 * v8: three flaws in where decoded audio was put, each found in a debug log of a real run. The
 * first window of a stream ended 8 ms before the next began (silence, 20 s in); the last one sat
 * a few milliseconds late; and a run that began mid-video kept the notch of its cold start. The
 * mixture is stored as decoded, and the instrumental made from it carries all three.
 */
export const CACHE_VERSION = 'v8';
const STATE_INTERVAL_MS = 250;
const PERSIST_INTERVAL_MS = 180000; // a persist copies the whole track: for an hour of audio, well over a gigabyte
const QUALITY = {
  balanced: { overlap: 0.25, denoise: false },
  high: { overlap: 0.5, denoise: true },
};

/** Resolves with the promise's value, or undefined after `ms`; the timer never outlives the wait. */
function withTimeout(promise, ms) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms); if (timer && typeof timer.unref === 'function') timer.unref(); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const OUTPUT_STALL_MS = 1500;          // playing, holding the page audio, no report from the playback thread for this long: it is not rendering
const CLOCK_TOLERANCE_S = 1.5;         // the playback thread reads ahead of the video by its output latency, never by this much
const FAILED_MIN_AUDIBLE_BLOCKS = 22;  // about 0.5 s of exactly-zero instrumental under an audible mixture
const AUDIBLE_MIX_PEAK = 22;           // about -60 dBFS in the Int16 stores
const SILENT_LOOKAHEAD_S = 0.75;       // sound this close ahead ends a hand-back made because the track is silent
const TAKEOVER_RESEND_MS = 1000;       // a page that is not in the state it was told is told again, this often at most
const SYNC_JUMP_S = 1;                 // a position this far from where the last report put it is a seek (or a loop)
const BLOB_SLICE = 1 << 20;            // samples copied at a time when a store is saved
const SAME_LENGTH_S = 0.5;             // a saved track this close in length is this video's (see fitSamples)

/**
 * YouTube's player gives a video's length to the millisecond most of the time, and rounded to a
 * whole second for a while after it has moved on to another video without a page load (autoplay,
 * a playlist, Back). A debug log of a real run has 232 for a video of 232.161 s, and 267 for one
 * of 266.941 s. A track saved under the one length was "there, for another length: not used"
 * under the other, and fetched and processed all over again. The same video within half a second
 * is the same track: what was saved is cut, or carried on with silence, to this session's length.
 * (All that can differ is the last half second, and nothing is there to be fetched for it.)
 */
function fitSamples(saved, total) {
  if (saved.length === total) return saved;
  const out = new Int16Array(total);
  out.set(saved.subarray(0, Math.min(saved.length, total)));
  return out;
}
/** The same for a bitmap of finished blocks: what lies past the saved track's end is as finished as its last block was. */
function fitBitmap(saved, numBlocks) {
  if (saved.length === numBlocks) return saved;
  const out = new Uint8Array(numBlocks);
  out.set(saved.subarray(0, Math.min(saved.length, numBlocks)));
  if (saved.length && saved.length < numBlocks) out.fill(saved[saved.length - 1], saved.length);
  return out;
}

/** A copy of a ready bitmap read with atomic loads: every block it shows ready has its samples in place. */
function snapshotBitmap(bitmap) {
  const out = new Uint8Array(bitmap.length);
  for (let i = 0; i < bitmap.length; i++) out[i] = Atomics.load(bitmap, i);
  return out;
}

/**
 * A store as a Blob, copied a slice at a time. A whole-track copy doubled the engine's memory for
 * the length of a save -- for an hour of audio, over a gigabyte -- which on a machine short of
 * memory is what gets the engine's process killed.
 */
function blobOf(view) {
  const parts = [];
  for (let o = 0; o < view.length; o += BLOB_SLICE) parts.push(new Blob([view.slice(o, Math.min(view.length, o + BLOB_SLICE))]));
  return new Blob(parts);
}

function blockPeak(L, R, blk, total) {
  const s = blk * BLOCK_SIZE, e = Math.min(total, s + BLOCK_SIZE);
  let p = 0;
  for (let x = s; x < e; x++) { const l = L[x] < 0 ? -L[x] : L[x], r = R[x] < 0 ? -R[x] : R[x]; if (l > p) p = l; if (r > p) p = r; }
  return p;
}

function blockIsZero(L, R, blk, total) {
  const s = blk * BLOCK_SIZE, e = Math.min(total, s + BLOCK_SIZE);
  for (let x = s; x < e; x++) if (L[x] !== 0 || R[x] !== 0) return false;
  return true;
}

function describeHelper(kind) {
  return kind === 'embed-nocookie' ? 'cookieless embed' : kind === 'embed-iframe' ? 'embed' : kind === 'watch-iframe' ? 'hidden watch page' : kind === 'watch-tab' ? 'background tab' : 'helper player';
}

export class Session {
  constructor(engine, { videoId, duration, title }) {
    this.engine = engine;
    this.videoId = videoId;
    this.duration = duration;
    this.title = title || '';
    this.totalSamples = Math.round(duration * SAMPLE_RATE);
    this.buffers = new TrackBuffers(this.totalSamples);
    this.store = new SegmentStore();
    this.decoder = new IncrementalDecoder(this.store, this.buffers, (p) => this.onDecodeProgress(p));
    this.store.videoId = videoId; this.decoder.videoId = videoId; // for their lines in the debug log
    this.settings = { enabled: true, vocalLevel: 0, semitones: 0, modelId: engine.registry.default, quality: 'high' };
    this.controller = null;
    this.capturePorts = new Map(); // port -> { id }
    this.embed = { active: false, failed: false, ended: false, reason: null };
    this.jobId = null; this.jobState = 'idle'; this.backend = null; this.speed = null; this.processedChunks = 0; this.numChunks = 0;
    this.error = null; this.fromCache = false;
    this.lastSync = null; this.takeover = false; this.volume = 1; this.muted = false;
    this.lastUsed = Date.now();
    this.dirtyMix = false; this.dirtyInst = false;
    this.stateTimer = null; this.persistTimer = null;
    this.lastPriorityBlock = null; this.lastPriorityAt = 0;
    this.output = null; this.silentSince = 0; this.silenceUntil = 0; this.silentReason = null;
    this.pushMode = false; this.blindReports = 0; this.pushedMix = null; this.pushedInst = null;
    this.cacheLoaded = null;
    this.lastJobEventAt = 0; this.lastPacePlaying = null;
    this.mainAd = false; this.switching = false;
    this.takeoverSince = 0; this.playingSince = 0; this.stallSeenAt = 0; this.clockMisses = 0; this.reprocessCount = 0;
    this.outputFor = null; // { modelId, quality } of the instrumental in the stores, once known
    // What the page says it has done about its own audio: true once it has silenced itself for us.
    // The worklet is audible only then, so the two are never heard together while a message is on
    // its way or the page is busy.
    this.pageTakeover = false; this.takeoverSentAt = 0;
    this.silentHold = false;   // handed back because the track itself is silent here; ends when sound comes up
    this.handBackKind = null;  // 'content' (about this place in the track) or 'output' (about the audio path)
    this.zeroState = null;     // per block: 1 = exact silence sent back to be processed again, 2 = it came back the same
    this.instGen = 0;          // bumps when the instrumental stores are emptied: a cache load from before is discarded
    this.dropped = false;      // the engine has let this session go: no jobs, no messages, nothing more of it is played
    this.cacheEpoch = engine.cache ? engine.cache.epoch : undefined; // saves made for a cache since cleared are refused
    this.lastSnaps = null; this.snapTimes = [];
  }

  get instKey() { return `${CACHE_VERSION}|${this.videoId}|${this.settings.modelId}|${this.settings.quality}`; }
  get mixKey() { return `${CACHE_VERSION}|${this.videoId}|mix`; }
  /** The cache key of what the instrumental stores actually hold (they lag the settings during a switch). */
  get outputKey() { const o = this.outputFor || this.settings; return `${CACHE_VERSION}|${this.videoId}|${o.modelId}|${o.quality}`; }
  get complete() { return this.buffers.countReady(this.buffers.instReady) === this.buffers.numBlocks; }
  get needsProcessing() { return !this.dropped && this.settings.enabled && !this.complete && !this.error && !this.switching; }
  /** Is a page attached and playing this video right now? Such a session keeps the audio output. */
  get playingLive() { return !this.dropped && !!this.controller && !!this.lastSync && !!this.lastSync.playing; }

  send(msg) { if (this.controller) { try { this.controller.postMessage(msg); } catch (e) { /* port gone */ } } }

  /** A line in the debug log about this video (see dlog.js). */
  log(msg, data) { dlog('session', msg, data, this.videoId); }

  forwardToCapture(msg) { for (const port of this.capturePorts.keys()) { try { port.postMessage(msg); } catch (e) { /* port gone */ } } }

  /**
   * What the worklet plays with. The gain is zero whenever this session does not hold the page's
   * audio: the page is then audible on its own, and anything we emitted on top of it (an ad
   * break, a silence hand-back, the moment the player moves to another element) was two copies
   * of the same audio a few milliseconds apart, which the ear hears as detuned.
   */
  playbackParams() {
    // ... and only once the page has confirmed that it is silent: the request takes a moment to
    // reach it (longer while it is busy loading), and until then both would be heard.
    const audible = this.takeover && this.pageTakeover && !this.muted;
    return { vocalLevel: this.settings.vocalLevel, semitones: this.settings.semitones, gain: audible ? this.volume : 0 };
  }

  // ------------------------------------------------------------------ controller lifecycle
  async attachController(port, hello, playerError = null) {
    // Let go (the cache was cleared) between this page's hello and now: it starts over with a
    // new session, as the pages that were attached at that moment were told to. Left to attach
    // here, it would wait for a plan that never comes.
    if (this.dropped) { this.log('a page reached a session already let go: it is told to start over'); try { port.postMessage({ type: 'cache-cleared' }); } catch (e) { /* that page is gone */ } return; }
    const displaced = this.controller && this.controller !== port ? this.controller : null;
    const firstAttach = !this.cacheLoaded;
    this.controller = port;
    if (displaced) this.log('another page took this video over; the earlier one is told');
    // One page drives a video. A second tab on the same video takes it over, and the first is told
    // so, instead of both steering one playback clock (and the first one's panel freezing).
    if (displaced) { try { displaced.postMessage({ type: 'displaced' }); } catch (e) { /* that page is gone */ } }
    this.lastUsed = Date.now();
    // A page that has just attached plays its own audio and has reported nothing yet. Whatever
    // this session held for the page before it -- that it had the audio, where the video was, a
    // hand-back still running -- is not true of this one. Kept, "we have the audio" was never
    // sent again, and the new page played the original on top of ours.
    this.takeover = false; this.pageTakeover = false; this.takeoverSince = 0;
    this.lastSync = null;
    this.silentSince = 0; this.silenceUntil = 0; this.silentHold = false; this.silentReason = null; this.handBackKind = null;
    const prevSettings = this.settings;
    if (hello.settings) this.settings = { ...this.settings, ...hello.settings };
    if (hello.title) this.title = hello.title;
    this.error = null; // a fresh attach (Retry) clears an earlier processing error
    // Audio output that would not start no longer stops processing: separating needs no speakers,
    // and the output is retried while the video plays. Until then the original plays, and the
    // panel says why.
    this.outputError = playerError;
    if (!this.cacheLoaded) {
      // The stores are empty, so they hold "the output of these settings" from this moment, not
      // from when the cache has answered: a model changed while a slow cache was still loading
      // went unnoticed, and the running job's output was filed under the new model's name.
      this.outputFor = { modelId: this.settings.modelId, quality: this.settings.quality };
      this.cacheLoaded = this.loadFromCache();
    }
    // a cache that does not answer must not hold the session hostage: go ahead without it
    await withTimeout(this.cacheLoaded, 20000);
    if (this.controller !== port) { this.log('the page that was attaching is no longer the one driving this video'); return; }
    if (this.dropped) { this.log('let go while a page was attaching: it is told to start over'); try { port.postMessage({ type: 'cache-cleared' }); } catch (e) { /* that page is gone */ } return; }
    // The settings the page brings are a settings change like any other. This session may have
    // lived on in the engine since its last controller (the engine keeps a few), with the transpose
    // or model changed from elsewhere meanwhile: merged silently, the worklet kept transposing by
    // the old amount while the panel said 0, and a changed model would have had the old model's
    // output saved under its name.
    this.settingsChanged(prevSettings);
    // whatever goes wrong below, the controller must hear 'plan' (it holds captured audio until it
    // does) and the status timer must run (or the panel stays on "Starting…" with no way to tell)
    // The audio output goes to this session unless another tab is playing through it right now:
    // a tab that merely opened (or sat paused past its start-up wait) took the output away from
    // the one being listened to.
    try { const cur = this.engine.active; if (!cur || cur === this || !cur.playingLive) this.engine.setActive(this); } catch (e) { console.error('[VocalRemover] could not activate the session', e); }
    const needCapture = !this.decoder.isComplete();
    this.log('page attached', {
      heldFrom: firstAttach ? (this.fromCache ? 'the disk cache' : 'nothing (new)') : 'memory',
      needsFetching: needCapture, complete: this.complete,
      fetchedBlocks: this.buffers.countReady(this.buffers.mixReady), processedBlocks: this.buffers.countReady(this.buffers.instReady), blocks: this.buffers.numBlocks,
      transpose: this.settings.semitones, vocals: this.settings.vocalLevel, model: this.settings.modelId, quality: this.settings.quality,
      hasOutput: this.engine.active === this, outputError: playerError || undefined,
    });
    this.send({ type: 'plan', needCapture });
    try {
      if (needCapture) this.decoder.pump();
      this.ensureProcessing();
    } catch (e) { console.error('[VocalRemover] could not start decoding or processing', e); }
    this.startTimers();
    this.broadcastState(true);
  }

  detachController(port) {
    if (port && this.controller !== port) return;
    this.log('page detached', { heldAudio: this.takeover, complete: this.complete, processedBlocks: this.buffers.countReady(this.buffers.instReady), blocks: this.buffers.numBlocks });
    this.controller = null;
    this.setTakeover(false, 'the page detached');
    this.pageTakeover = false;
    this.stopPlayback();
    this.stopTimers();
    this.sendPriority(false); // nobody is listening: no need to go easy on the GPU
    this.persist();
    this.engine.onSessionIdle(this);
  }

  /**
   * Freeze the playback clock. Without this the worklet keeps following the last sync it was
   * given -- playing on after the switch was turned off or the tab moved to another page, on top
   * of the page's own audio that the controller has just handed back.
   */
  stopPlayback() {
    if (!this.lastSync || !this.lastSync.playing) return;
    const stopped = { ...this.lastSync, mediaTime: this.currentPosition(), wall: Date.now(), playing: false, reason: 'stop' };
    this.lastSync = stopped;
    if (this.engine.active === this) this.engine.player.sync(this, stopped);
  }

  attachCapture(port, hello) {
    this.capturePorts.set(port, { id: hello.source + ':' + (this.capturePorts.size + 1) + ':' + Math.random().toString(36).slice(2, 7) });
    this.embed.active = true;
    this.embed.lastProgress = Date.now();
  }

  detachCapture(port) {
    this.capturePorts.delete(port);
    if (this.capturePorts.size === 0) this.embed.active = false;
  }

  startTimers() {
    const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t; }; // Node (tests): never keep the process alive
    if (!this.stateTimer) this.stateTimer = unref(setInterval(() => this.broadcastState(false), STATE_INTERVAL_MS));
    if (!this.persistTimer) this.persistTimer = unref(setInterval(() => this.persist(), PERSIST_INTERVAL_MS));
  }
  stopTimers() {
    if (this.stateTimer) { clearInterval(this.stateTimer); this.stateTimer = null; }
    if (this.persistTimer) { clearInterval(this.persistTimer); this.persistTimer = null; }
  }

  // ------------------------------------------------------------------ messages
  /**
   * `port` is the port the message came in on. Only the page that currently drives this video
   * is listened to: a tab that connected earlier (the same video open twice, a page being left)
   * went on steering the playback clock, and its goodbye detached the tab that had taken over.
   */
  onControllerMessage(m, port) {
    if (this.dropped || (port && port !== this.controller)) return;
    this.lastUsed = Date.now();
    switch (m.type) {
      case 'settings': this.applySettings(m.settings); break;
      case 'sync': this.onSync(m); break;
      case 'vol': {
        const volume = Number.isFinite(m.volume) ? m.volume : 1, muted = !!m.muted, now = Date.now();
        // (debug log) a mute always; a dragged volume slider at most once a second
        if (muted !== this.muted || (volume !== this.volume && now - (this.volLoggedAt || 0) > 1000)) { this.volLoggedAt = now; this.log('player volume', { volume, muted }); }
        this.volume = volume; this.muted = muted;
        if (typeof m.takeover === 'boolean' && m.takeover !== this.pageTakeover) this.notePageTakeover(m.takeover, 'volume report'); // sent the moment the page has silenced (or released) itself
        this.pushParams();
        break;
      }
      case 'seg': this.ingestSegment('main:' + m.key, 'main', m); break;
      case 'sb-reset': case 'discontinuity': this.store.reset('main:' + m.key); break;
      case 'embed-started':
        this.embed.active = true; this.embed.failed = false; this.embed.kind = m.kind || 'iframe'; this.embed.lastProgress = Date.now();
        // a new attempt: what the one before it said about itself is not true of this one
        this.embed.progress = null; this.embed.delivered = false; this.embed.attempt = m.attempt || 1; this.embed.of = m.of || null;
        this.embed.stateLogged = null; this.embed.stateLoggedAt = 0;
        this.log('background fetch started', { kind: this.embed.kind, attempt: this.embed.attempt, of: this.embed.of || undefined });
        this.broadcastState(true);
        break;
      case 'embed-failed': this.embed.active = false; this.embed.failed = true; this.embed.reason = m.reason || null; this.log('background fetch unavailable', { reason: this.embed.reason }); this.broadcastState(true); break;
      case 'throttle': this.forwardToCapture({ type: 'throttle', on: !!m.on }); break;
      case 'clear-cache': if (typeof this.engine.clearCache === 'function') this.engine.clearCache(); else this.engine.cache.clear(); break;
      case 'bye': this.log('the page said goodbye'); this.detachController(port || this.controller); break;
      default: break;
    }
  }

  onCaptureMessage(port, m) {
    if (this.dropped) return;
    const info = this.capturePorts.get(port);
    const prefix = info ? info.id : 'embed';
    switch (m.type) {
      case 'seg': this.ingestSegment(prefix + ':' + m.key, 'embed', m); break;
      case 'sb-reset': case 'discontinuity': this.store.reset(prefix + ':' + m.key); break;
      case 'embed':
        this.embed.lastProgress = Date.now();
        if (info && (m.event === 'progress' || m.event === 'ended')) {
          if (m.ad && !info.ad) this.store.onAdStart(prefix + ':'); // the helper's own ad began
          info.ad = !!m.ad;
        }
        // a running player is not progress; captured audio is (ingestSegment reports that). An ad
        // running its course counts too, so the wait for it is not mistaken for a stall.
        if (m.event === 'progress' || m.event === 'ended') this.noteHelperState(m);
        if (m.event === 'progress') { this.embed.progress = m; this.send(m.ad ? { type: 'embed-progress' } : { type: 'embed-keepalive', inert: globalThis.VRX.gate.helperInert(m) || undefined }); }
        else if (m.event === 'ended') { this.embed.ended = true; this.decoder.finish(); this.send({ type: 'embed-ended' }); }
        else if (m.event === 'alive') { this.send({ type: 'embed-alive', info: (m.stage || 'page') + ' ' + (m.top ? '(top-level tab)' : '(iframe)') }); }
        else if (m.event === 'dom') { this.embed.dom = m; this.send({ type: 'embed-dom', info: { hasPlayer: m.hasPlayer, hasVideo: m.hasVideo, title: m.title, error: m.error, text: m.text, readyState: m.readyState, size: m.size } }); }
        else if (m.event === 'error') { this.send({ type: 'embed-error', message: m.message || 'helper player error' }); }
        break;
      default: break;
    }
  }

  ingestSegment(key, source, m) {
    if (this.dropped || this.decoder.isComplete()) return;
    let bytes;
    try { bytes = b64.decode(m.b64); } catch (e) { return; }
    const accepted = this.store.ingest({ key, source, mime: m.mime, bytes, tsOffset: m.tsOffset || 0, ad: !!m.ad, expectedDuration: this.duration, msDuration: m.msDuration });
    if (accepted) {
      this.dirtyMix = true;
      this.decoder.pump();
      if (source === 'embed' && !this.embed.delivered) {
        this.embed.delivered = true;
        this.lastEmbedSegmentPing = 0; // the page hears of the first audio at once
        this.log('the background fetch is delivering audio', { kind: this.embed.kind, attempt: this.embed.attempt });
      }
      // `audio`: this is captured audio arriving, as opposed to an ad running its course
      if (source === 'embed' && Date.now() - (this.lastEmbedSegmentPing || 0) > 1000) { this.lastEmbedSegmentPing = Date.now(); this.send({ type: 'embed-progress', audio: true }); }
    }
  }

  /**
   * (debug log) What the hidden player of the background fetch says about itself, each time that
   * changes: is it playing, has it loaded anything, how far has it buffered, has this frame seen
   * any audio being appended. A helper that is alive and delivers nothing shows why here.
   */
  noteHelperState(m) {
    const e = this.embed, now = Date.now();
    // (its attempts to start, and what its page shows once it has failed to, are part of the state:
    // left out, a player that never started was described once, before either was known)
    const shape = [m.event, !!m.paused, m.readyState, m.networkState, !!m.ad, m.state, m.source, Math.floor((m.fetchedTo || 0) / 30), m.audioAppends > 0,
      !m.kicks ? 'no attempts' : m.kicks >= 20 ? 'all attempts' : 'some attempts', m.text ? 'text' : ''].join('|');
    if (shape === e.stateLogged || now - (e.stateLoggedAt || 0) < 1500) return;
    e.stateLogged = shape; e.stateLoggedAt = now;
    this.log('background fetch player: ' + (m.event === 'ended' ? 'has everything' : m.ad ? 'an ad is playing' : m.paused ? 'paused' : 'playing'), {
      kind: e.kind, at: m.currentTime, bufferedTo: m.fetchedTo, ranges: Array.isArray(m.buffered) ? m.buffered.length : undefined, duration: m.duration,
      readyState: m.readyState, networkState: m.networkState, playerState: m.state, mediaFrom: m.source,
      audioAppends: m.audioAppends, appends: m.appends, sourceBuffers: m.sourceBuffers, playAttempts: m.kicks, autoplayAllowed: m.autoplay,
      deliveredToEngine: !!e.delivered, pageSays: m.text || undefined,
      playButton: m.playButton, pageVisible: m.pageVisible, frame: m.frame, playerKnowsVideo: m.playerKnowsVideo,
    });
  }

  onDecodeProgress(p) {
    this.dirtyMix = true;
    if (p.rewrote && p.rewrote.length) {
      // Audio that was first decoded without its lead-in (capture began mid-video) has now been
      // decoded properly. Whatever was processed from the first version holds its flaw, a few
      // milliseconds of silence: those blocks are processed again from the audio as it is now.
      const b = this.buffers;
      const runs = p.rewrote.map(([from, to]) => [Math.max(0, Math.floor(from / BLOCK_SIZE)), Math.min(b.numBlocks - 1, Math.floor((to - 1) / BLOCK_SIZE))]);
      const redone = this.clearInstrumental(runs);
      this.log('audio first decoded without its lead-in was decoded again: what was processed from it is redone', { at: p.rewrote.map(([from]) => (from / SAMPLE_RATE).toFixed(3)).join(','), processedBlocksRedone: redone });
      if (redone) this.engine.separator.reprocess(this);
    }
    this.engine.separator.mixProgress(this);
    if (p.complete) {
      this.log('the whole audio is fetched and decoded');
      this.send({ type: 'capture-complete' });
      this.forwardToCapture({ type: 'done' });
      this.embed.active = false;
      // An instrumental restored without its mixture could not be judged until now: with the
      // mixture in, exact silence under audible audio shows, and is processed again.
      const cleared = this.clearInstrumental(this.findFailedRuns());
      if (cleared) { console.warn('[VocalRemover] with the audio fetched,', cleared, 'processed blocks turn out to be empty; they are processed again'); this.engine.separator.reprocess(this); }
    }
    if (this.lastSync) this.updateTakeover();
    this.ensureProcessing();
  }

  applySettings(next) {
    const prev = this.settings;
    this.settings = { ...prev, ...next };
    const changed = {};
    for (const k of Object.keys(this.settings)) if (this.settings[k] !== prev[k]) changed[k] = this.settings[k];
    if (Object.keys(changed).length) this.log('settings changed', changed);
    this.settingsChanged(prev);
    this.broadcastState(true);
  }

  /** Everything that has to follow a change of this.settings from `prev`. */
  settingsChanged() {
    // Compared with what the stores hold, not with the previous settings: on a session's first
    // attach the previous settings are the engine's built-in defaults, and a page using another
    // model or quality had the instrumental it had just loaded from the cache wiped and loaded
    // again -- and anything unsaved filed under the default model's name.
    const out = this.outputFor;
    if (out && !this.switching && (out.modelId !== this.settings.modelId || out.quality !== this.settings.quality)) this.switchOutput(out);
    if (!this.settings.enabled) { this.setTakeover(false, 'switched off'); this.stopPlayback(); this.engine.separator.cancel(this); }
    else this.ensureProcessing();
    this.pushParams();
  }

  pushParams() {
    const params = this.playbackParams();
    const active = this.engine.active === this;
    const audible = active && params.gain > 0;
    if (audible !== !!this.audibleLogged) {
      this.audibleLogged = audible;
      this.log(audible ? 'engine audible' : 'engine silent', { gain: params.gain, holdsAudio: this.takeover, pageSilent: this.pageTakeover, muted: this.muted, transpose: params.semitones, vocals: params.vocalLevel, hasOutput: active });
    }
    if (active) this.engine.player.setParams(params);
  }

  /** The page's word on its own audio: silent for us, or audible (see playbackParams). */
  notePageTakeover(on, via) {
    this.pageTakeover = !!on;
    this.log(on ? 'the page confirms its own audio is silent' : 'the page says its own audio is audible', { via, msAfterAsking: this.takeoverSentAt ? Date.now() - this.takeoverSentAt : undefined, engineWantsAudio: this.takeover });
  }

  onSync(m) {
    const prev = this.lastSync;
    this.lastSync = m;
    const now = Date.now();
    if (m.playing && !(prev && prev.playing)) this.playingSince = now;
    if (m.ad && !this.mainAd) this.store.onAdStart('main:'); // an ad began: take back what it may have appended unflagged
    if (!!m.ad !== this.mainAd) this.log(m.ad ? 'an ad began' : 'the ad ended');
    this.mainAd = !!m.ad;
    if (!Number.isFinite(m.mediaTime)) return;
    // what the page says its own audio is doing right now (see playbackParams)
    const pageSays = typeof m.takeover === 'boolean' ? m.takeover : null;
    // (debug log) what the player did -- play, pause, seek, stall, speed -- but not its periodic
    // position reports; a burst (scrubbing) is cut short
    if (m.reason && m.reason !== 'timeupdate' && m.reason !== 'tick') {
      const w = this.syncLog || (this.syncLog = { since: 0, n: 0, skipped: 0 });
      if (now - w.since > 2000) { if (w.skipped) this.log(`(${w.skipped} more player events in that burst not shown)`); w.since = now; w.n = 0; w.skipped = 0; }
      if (w.n++ < 16) this.log('player: ' + m.reason, { at: m.mediaTime, playing: !!m.playing, rate: m.rate !== 1 ? m.rate : undefined, ad: m.ad ? true : undefined, pageSilent: pageSays === null ? undefined : pageSays, reportAgeMs: now - m.wall });
      else w.skipped++;
    }
    if (pageSays !== null && pageSays !== this.pageTakeover) { this.notePageTakeover(pageSays, 'position report'); this.pushParams(); }
    // The video is not where the last report put it (a seek, a loop, a replay): what was decided
    // about that place in the track does not hold for this one.
    if (prev && Number.isFinite(prev.mediaTime)) {
      const expected = prev.playing ? prev.mediaTime + Math.max(0, (m.wall - prev.wall) / 1000) * (prev.rate || 1) : prev.mediaTime;
      if (Math.abs(m.mediaTime - expected) > SYNC_JUMP_S) { this.log('the video jumped', { from: expected, to: m.mediaTime }); this.onPositionJump(); }
    }
    if (m.playing && this.settings.enabled) {
      // What starts playing takes the audio output. What merely carries on playing does not take
      // it back from a tab that started later: two tabs playing took it from each other on every
      // position report, many times a second.
      const cur = this.engine.active;
      if (cur !== this && (!(prev && prev.playing) || !cur || !cur.playingLive)) this.engine.setActive(this);
      // a context Chrome suspended (output device change, idle policy) comes back on resume()
      if (!this.engine.player.running) this.engine.player.ensureRunning();
    }
    // The first report to say the video is playing again is the player starting, whatever made the
    // page send it. After a seek that is a periodic report, which comes just before 'seeked' does:
    // a debug log had the playback thread start on it as on any reading of a running player, and
    // put right a moment later by the event ("clock moved ... -44 ms" at every seek, unheard).
    const started = !!m.playing && !!prev && !prev.playing;
    if (this.engine.active === this) this.engine.player.sync(this, started ? { ...m, started: true } : m);
    const block = Math.floor((m.mediaTime * SAMPLE_RATE) / BLOCK_SIZE);
    const playing = !!m.playing && !m.ad;
    if (this.lastPriorityBlock === null || Math.abs(block - this.lastPriorityBlock) > 200 || now - this.lastPriorityAt > 2000 || playing !== this.lastPacePlaying) {
      this.lastPriorityBlock = block; this.lastPriorityAt = now;
      this.sendPriority(playing);
    }
    this.updateTakeover();
    // A page that is not in the state it was last told -- a message lost on the way, the player
    // moved to another element and released the old one -- is told again.
    if (pageSays !== null && pageSays !== this.takeover && now - this.takeoverSentAt > TAKEOVER_RESEND_MS) {
      this.log('the page is not in the state it was told: telling it again', { wantPageSilent: this.takeover, pageSilent: pageSays, msSinceLastTold: now - this.takeoverSentAt });
      this.takeoverSentAt = now;
      this.send({ type: 'takeover', on: this.takeover });
    }
  }

  onPositionJump() {
    this.silentSince = 0;
    this.silentHold = false;
    if (this.handBackKind === 'content') { this.silenceUntil = 0; this.silentReason = null; this.handBackKind = null; }
  }

  /** Where the listener is, and whether the video is playing (then the separator paces itself once it is well ahead). */
  sendPriority(playing) {
    this.lastPacePlaying = playing;
    this.engine.separator.priority(this, this.lastPriorityBlock, playing);
    // a job running for another video goes easy while this one is being listened to
    if (this.engine.active === this && typeof this.engine.separator.listening === 'function') this.engine.separator.listening();
  }

  currentPosition() {
    const m = this.lastSync;
    if (!m) return 0;
    if (!m.playing) return m.mediaTime;
    const elapsed = (Date.now() - m.wall) / 1000; // Date.now(): see heardCtxTime in player.js
    return m.mediaTime + Math.max(0, elapsed) * (m.rate || 1);
  }

  updateTakeover() {
    const m = this.lastSync;
    let want = false;
    const now = Date.now();
    // Nobody to hold the audio for. This is reached from progress events too, which arrive
    // whether a page is attached or not: decided without one, "we hold the audio" was recorded
    // with no page to tell, the next page was never told, and it played on top of us.
    if (!this.controller || this.dropped) { this.setTakeover(false, 'no page attached'); return; }
    if (now < this.silenceUntil) { this.setTakeover(false, 'holding off after a hand-back'); return; }
    if (this.silentHold) {
      // the track is silent here and the page has its (silent) audio back, until sound comes up
      if (m && !this.audibleAhead()) { this.setTakeover(false, 'the track is silent here'); return; }
      this.silentHold = false;
      this.log('sound is coming up: the silent stretch is over', { at: this.currentPosition() });
    }
    if (this.takeover && this.outputStalled(now)) {
      this.stallSeenAt = 0;
      const dead = !this.engine.player.rendering;
      this.handBack(now, dead ? 'the audio output stopped; it is being restarted' : 'the playback thread stopped playing; it has been given the audio again', null, 'output');
      if (dead) this.engine.player.restart('the render thread stopped');
      else { this.engine.player.rebind(this); this.resync(); }
      return;
    }
    if (m && this.settings.enabled && !m.ad && this.engine.active === this && this.engine.player.running) {
      const s = Math.round(this.currentPosition() * SAMPLE_RATE);
      if (this.takeover) want = s >= this.totalSamples || this.buffers.isPlayable(Math.max(0, s), Math.max(0, s) + 1);
      else want = this.buffers.isPlayable(Math.max(0, s - SAMPLE_RATE * 0.2), Math.min(this.totalSamples, s + SAMPLE_RATE * 1.5));
    }
    if (want !== this.takeover) this.setTakeover(want, want ? 'audio is at hand at the playhead' : this.whyNoTakeover(m));
  }

  /** (debug log) Why this session does not want the page's audio right now. */
  whyNoTakeover(m) {
    if (!m) return 'no position reported yet';
    if (!this.settings.enabled) return 'switched off';
    if (m.ad) return 'an ad is playing';
    if (this.engine.active !== this) return 'another video has the audio output';
    if (!this.engine.player.running) return 'the audio output is not running';
    return this.takeover ? 'playback reached audio that is not fetched yet' : 'the audio around the playhead is not fetched yet';
  }

  setTakeover(on, why) {
    if (this.takeover === on) return;
    this.log(on ? 'asking the page for its audio' : 'giving the page its audio back', { why, at: this.lastSync ? this.currentPosition() : undefined, pageAttached: !!this.controller });
    this.takeover = on;
    this.takeoverSentAt = Date.now();
    if (on) this.takeoverSince = this.takeoverSentAt;
    this.stallSeenAt = 0;
    this.send({ type: 'takeover', on });
    this.pushParams(); // the worklet is audible only while we hold the page's audio
  }

  /** Is there sound in the stores within the next moments of the video? (Nothing known there counts as yes: nothing to wait for.) */
  audibleAhead() {
    const b = this.buffers, pos = this.currentPosition();
    const b0 = Math.max(0, Math.floor((pos * SAMPLE_RATE) / BLOCK_SIZE));
    const b1 = Math.min(b.numBlocks - 1, Math.floor(((pos + SILENT_LOOKAHEAD_S) * SAMPLE_RATE) / BLOCK_SIZE));
    const floor = globalThis.VRX.gate.SILENT_PEAK * INT16_SCALE;
    let known = false;
    for (let blk = b0; blk <= b1; blk++) {
      const inst = b.instReady[blk] === 1, mix = b.mixReady[blk] === 1;
      if (!inst && !mix) continue;
      known = true;
      if (inst && blockPeak(b.instL, b.instR, blk, b.totalSamples) >= floor) return true;
      if (mix && blockPeak(b.mixL, b.mixR, blk, b.totalSamples) >= floor) return true;
    }
    return !known;
  }

  onDeactivated() { this.setTakeover(false, 'another video took the audio output'); }

  /** The playback thread was rebuilt or given the stores again: whatever was copied to it is gone. */
  onPlayerRestart() {
    if (this.pushedMix) this.pushedMix.fill(0);
    if (this.pushedInst) this.pushedInst.fill(0);
    this.blindReports = 0; this.clockMisses = 0;
    this.setTakeover(false, 'the playback thread was rebuilt or given the stores again');
  }

  /**
   * The playback worklet reports the peak it read from the stores and the peak it actually
   * emitted, four times a second. If we have taken the page's audio over and are emitting
   * nothing, the listener is sitting in silence, which is always worse than the original: hand
   * the audio back and say which side went quiet. We retry a little later rather than giving up.
   */
  /**
   * The stores are SharedArrayBuffers, so the playback thread is supposed to see the separator's
   * writes as they happen. The level report says how many blocks that thread can actually see;
   * if it sees none of what we have, the sharing is not reaching it and the audio has to be
   * copied over instead. Costs memory, so it only ever turns on when the counts disagree.
   */
  checkBufferVisibility(info) {
    if (!info.hasBuffers) return;
    const mine = { mix: this.buffers.countReady(this.buffers.mixReady), inst: this.buffers.countReady(this.buffers.instReady) };
    if (!this.pushMode) {
      const blind = (mine.mix > 0 && info.mixSeen === 0) || (mine.inst > 0 && info.instSeen === 0);
      this.blindReports = blind ? this.blindReports + 1 : 0;
      if (this.blindReports < 4) return; // a full second of disagreement before believing it
      this.pushMode = true;
      this.pushedMix = new Uint8Array(this.buffers.numBlocks);
      this.pushedInst = new Uint8Array(this.buffers.numBlocks);
      console.warn('[VocalRemover] the playback thread cannot see the shared audio stores (it sees',
        info.mixSeen, 'mixture and', info.instSeen, 'processed blocks of', mine.mix, '/', mine.inst, '); copying to it instead');
    }
    this.pushBlocks('mix');
    this.pushBlocks('inst');
  }

  /** Send one contiguous run of ready-but-unsent blocks, nearest the listener first. */
  pushBlocks(kind) {
    const b = this.buffers, nb = b.numBlocks;
    const ready = kind === 'inst' ? b.instReady : b.mixReady;
    const pushed = kind === 'inst' ? this.pushedInst : this.pushedMix;
    const srcL = kind === 'inst' ? b.instL : b.mixL;
    const srcR = kind === 'inst' ? b.instR : b.mixR;
    const here = Math.max(0, Math.min(nb - 1, Math.floor((this.currentPosition() * SAMPLE_RATE) / BLOCK_SIZE)));
    let start = -1;
    for (let i = here; i < nb && start < 0; i++) if (ready[i] && !pushed[i]) start = i;
    for (let i = 0; i < here && start < 0; i++) if (ready[i] && !pushed[i]) start = i;
    if (start < 0) return;
    let count = 0;
    while (count < 256 && start + count < nb && ready[start + count] && !pushed[start + count]) count++;
    const at = start * BLOCK_SIZE;
    const len = Math.min(count * BLOCK_SIZE, b.totalSamples - at);
    if (len <= 0) return;
    const L = new Int16Array(len), R = new Int16Array(len);
    L.set(srcL.subarray(at, at + len)); R.set(srcR.subarray(at, at + len));
    for (let i = 0; i < count; i++) pushed[start + i] = 1;
    this.engine.player.pushBlocks({ kind, start, count }, L.buffer, R.buffer);
  }

  onLevel(info) {
    this.output = info;
    this.stallSeenAt = 0;
    this.noteSnaps(info);
    // (debug log) audio that is fetched but not processed yet is played as it is, vocals and all
    if (info.rawMs > 0 && info.gain > 0) {
      if (!this.rawSince) { this.rawSince = Date.now(); this.rawHeardMs = 0; this.log('playing audio that is not processed yet (the original mix, through the engine)', { at: info.mediaTime }); }
      this.rawHeardMs += info.rawMs;
    } else if (this.rawSince) {
      this.log('back on processed audio', { unprocessedHeardMs: Math.round(this.rawHeardMs), at: info.mediaTime });
      this.rawSince = 0;
    }
    // The playback thread reports only while it plays. A report while the video is paused means a
    // pause that never reached it: it was playing on past the pause point into whatever was
    // decoded there -- snippets and fragments under a paused video. Tell it again.
    if (info.playing && this.lastSync && !this.lastSync.playing && this.engine.active === this) {
      console.warn('[VocalRemover] the playback thread was still playing with the video paused; pausing it');
      this.engine.player.sync(this, { ...this.lastSync, mediaTime: this.currentPosition(), wall: Date.now(), playing: false, reason: 'stop' });
      this.silentSince = 0;
      return;
    }
    this.checkBufferVisibility(info);
    this.checkClock(info);
    const gate = globalThis.VRX.gate;
    // Silence counts only while we are the ones being heard: until the page has confirmed that
    // it is silent, our gain is zero on purpose.
    if (!gate.outputIsSilent(info, this.takeover && this.pageTakeover)) {
      if (info.outPeak >= gate.SILENT_PEAK) this.silentReason = null;
      this.silentSince = 0;
      return;
    }
    // A soft passage with the player's volume low is quiet because the person made it so. Taken
    // for a fault, it gave them ten seconds of the original, vocals and all, at the same volume.
    const cause = gate.silenceCause(info);
    if (cause === 'by-volume') { this.silentSince = 0; return; }
    const now = Date.now();
    if (!this.silentSince) { this.silentSince = now; return; }
    if (now - this.silentSince < 1500) return; // a real quiet passage is allowed
    this.silentSince = 0;
    if (cause === 'after-mix') {
      this.handBack(now, `output was silenced after mixing (gain ${info.gain.toFixed(2)}, envelope ${info.envelope.toFixed(2)})`, info, 'output');
      return;
    }
    // The playback thread read silence. First: did it read where the video is? A thread reading
    // somewhere else sits in silence while the stores at the video's position look fine, which
    // was taken for a quiet instrumental and left alone.
    const pos = this.currentPosition();
    const at = Number.isFinite(info.mediaTime) ? info.mediaTime : pos;
    if (Math.abs(at - pos) > CLOCK_TOLERANCE_S) {
      this.resync();
      this.handBack(now, `the playback clock was ${Math.abs(at - pos).toFixed(1)} s off the video; it has been re-synchronised`, info, 'output');
      return;
    }
    // Then: what do the stores hold over the stretch that was silent?
    const stats = this.storeStats(at - 1.5, at + 0.2);
    const kind = gate.storeSilence(stats);
    if (kind === 'inst-quiet') { this.silentReason = null; return; } // vocals alone here: silence is the karaoke-correct output
    if (kind === 'inst-zero') {
      // an empty instrumental stored as finished (a failed inference, or a cache saved mid-write):
      // the original plays meanwhile, and every such stretch of the track is processed again
      this.repairInstrumental('the processed audio was empty', stats.blocks);
      this.handBack(now, 'the processed audio for this part was empty; it is being processed again', info, 'content');
      return;
    }
    // The track itself is silent here, and silence is what it should sound like. The page gets
    // its audio back all the same: if the decoded audio were wrong about the silence, the
    // original would be heard, which is what this check is for. But only for as long as the
    // silence lasts. Held back for a fixed ten seconds, the page went on playing the original,
    // vocals and all, long after the music had started again (a silent intro did this on every
    // replay of a finished video).
    this.silentHold = true;
    this.silentReason = null;
    this.log('the track itself is silent here: the page has its audio back until sound comes up', { at, fetchedPeak: stats.mixPeak, processedPeak: stats.instPeak });
    this.setTakeover(false, 'the track is silent here');
    this.broadcastState(true);
  }

  /** The playback thread counts how often it had to move its clock while playing. Often means the page's clock is unsteady. */
  noteSnaps(info) {
    if (!Number.isFinite(info.snaps)) return;
    const now = Date.now();
    if (this.lastSnaps !== null && info.snaps > this.lastSnaps) {
      for (let i = 0; i < Math.min(20, info.snaps - this.lastSnaps); i++) this.snapTimes.push(now);
    }
    this.lastSnaps = info.snaps;
    while (this.snapTimes.length && now - this.snapTimes[0] > 60000) this.snapTimes.shift();
    if (this.snapTimes.length >= 8 && now - (this.snapWarnedAt || 0) > 60000) {
      this.snapWarnedAt = now;
      console.warn('[VocalRemover] the playback clock was re-aligned with the video', this.snapTimes.length, 'times in the last minute');
    }
  }

  /** The playback thread reports where it reads; persistently off the video, it is put back. */
  checkClock(info) {
    const m = this.lastSync;
    if (!m || !m.playing || m.ad || !info.playing || !Number.isFinite(info.mediaTime)) { this.clockMisses = 0; return; }
    const off = info.mediaTime - this.currentPosition();
    if (Math.abs(off) <= CLOCK_TOLERANCE_S) { this.clockMisses = 0; return; }
    if (++this.clockMisses < 2) return;
    this.clockMisses = 0;
    console.warn('[VocalRemover] the playback thread was', off.toFixed(2), 's off the video; re-synchronising');
    this.resync();
  }

  resync() {
    const m = this.lastSync;
    if (!m || this.engine.active !== this) return;
    this.engine.player.sync(this, { ...m, mediaTime: this.currentPosition(), wall: Date.now(), reason: 'resync' });
  }

  /** kind: 'content' when the reason is about this place in the track (dropped again on a seek), 'output' when it is about the audio path. */
  handBack(now, reason, info, kind = 'output') {
    this.silenceUntil = now + 10000;
    this.silentReason = reason;
    this.handBackKind = kind;
    console.warn('[VocalRemover] handing audio back to the page:', reason, info ? { srcPeak: info.srcPeak, outPeak: info.outPeak, gain: info.gain, envelope: info.envelope, at: info.mediaTime } : '');
    this.setTakeover(false, 'hand-back (' + kind + '): ' + reason);
    this.broadcastState(true);
  }

  /**
   * Holding the page's audio while the playback thread renders nothing is silence the level
   * reports cannot reveal: they come from that very thread. Confirmed by two checks half a second
   * apart, so a main thread that was merely busy (its reports then arrive late, all at once) is
   * not mistaken for it.
   */
  outputStalled(now) {
    const m = this.lastSync, p = this.engine.player;
    const quietFor = now - Math.max(this.takeoverSince || 0, this.playingSince || 0, p.lastLevelAt || 0);
    if (!m || !m.playing || m.ad || p.bound !== this || !p.running || quietFor <= OUTPUT_STALL_MS) { this.stallSeenAt = 0; return false; }
    if (!this.stallSeenAt) { this.stallSeenAt = now; return false; }
    return now - this.stallSeenAt >= 500;
  }

  /** What the stores hold over [fromSec, toSec], counted over the processed (green) blocks only. */
  storeStats(fromSec, toSec) {
    const b = this.buffers;
    const b0 = Math.max(0, Math.floor((fromSec * SAMPLE_RATE) / BLOCK_SIZE));
    const b1 = Math.max(b0, Math.min(b.numBlocks - 1, Math.floor((toSec * SAMPLE_RATE) / BLOCK_SIZE)));
    let mixPeak = 0, instPeak = 0, green = 0, zeroSuspect = 0;
    for (let blk = b0; blk <= b1; blk++) {
      if (!b.instReady[blk]) continue;
      green++;
      const mp = b.mixReady[blk] ? blockPeak(b.mixL, b.mixR, blk, b.totalSamples) : 0;
      const ip = blockPeak(b.instL, b.instR, blk, b.totalSamples);
      if (mp > mixPeak) mixPeak = mp;
      if (ip > instPeak) instPeak = ip;
      // exactly nothing where the mixture is audible
      if (ip === 0 && this.suspectZero(blk)) zeroSuspect++;
    }
    return { mixPeak: mixPeak / INT16_SCALE, instPeak: instPeak / INT16_SCALE, green, zeroSuspect, blocks: [b0, b1] };
  }

  /**
   * Is this processed block's exact silence something that cannot be right? Only where there is
   * a mixture to compare it with, and that mixture is audible. Without one (an instrumental
   * restored from the cache whose mixture has gone) a silent passage of the track looks the
   * same as a failed inference, and taking it for one un-greened real silence, handed the audio
   * back, and on the second such passage switched the whole engine to WebAssembly. It is judged
   * once the mixture has been fetched again (see onDecodeProgress).
   *
   * And only once: silence that comes back the same from a second pass is what the model makes
   * of this passage, not a failure. It is not sent back again.
   */
  suspectZero(blk) {
    const b = this.buffers;
    if (b.instReady[blk] !== 1) return false; // not processed (or being processed again)
    const state = this.zeroState ? this.zeroState[blk] : 0;
    if (!blockIsZero(b.instL, b.instR, blk, b.totalSamples)) { if (state) this.zeroState[blk] = 0; return false; }
    if (state === 1) this.zeroState[blk] = 2;
    if (state) return false;
    return b.mixReady[blk] === 1 && blockPeak(b.mixL, b.mixR, blk, b.totalSamples) >= AUDIBLE_MIX_PEAK;
  }

  /** Runs of suspect blocks (see suspectZero) within [b0, b1], at least `min` blocks long. */
  suspectRuns(b0, b1, min) {
    const runs = [];
    let start = -1;
    for (let blk = b0; blk <= b1 + 1; blk++) {
      if (blk <= b1 && this.suspectZero(blk)) { if (start < 0) start = blk; continue; }
      if (start >= 0 && blk - start >= min) runs.push([start, blk - 1]);
      start = -1;
    }
    return runs;
  }

  /**
   * Green blocks whose instrumental is exactly nothing under an audible mixture, for half a
   * second or more. That is what a failed inference stored as finished looks like, and a cache
   * saved mid-write.
   */
  findFailedRuns() { return this.suspectRuns(0, this.buffers.numBlocks - 1, FAILED_MIN_AUDIBLE_BLOCKS); }

  /** Un-green these block runs: they are processed again (and fetched again where no mixture is held). */
  clearInstrumental(runs) {
    const b = this.buffers;
    let n = 0;
    for (const [b0, b1] of runs) {
      for (let blk = b0; blk <= b1; blk++) {
        if (Atomics.load(b.instReady, blk)) {
          Atomics.store(b.instReady, blk, 0); n++;
          // remembered: if it comes back the same, it is believed (see suspectZero)
          if (!this.zeroState) this.zeroState = new Uint8Array(b.numBlocks);
          this.zeroState[blk] = 1;
        }
        if (this.pushedInst) this.pushedInst[blk] = 0;
      }
      if (this.pushMode) this.engine.player.dropBlocks({ kind: 'inst', start: b0, count: b1 - b0 + 1 });
    }
    if (n) { this.dirtyInst = true; this.fromCache = false; }
    return n;
  }

  /**
   * Every stretch of empty instrumental in the track is processed again, not only the moment just
   * heard: a failing backend leaves whole runs of them, and redoing a second and a half at a time
   * left the rest playing silence, then the original, for minutes.
   */
  repairInstrumental(reason, window) {
    const now = Date.now();
    if (now - (this.lastReprocessAt || 0) < 5000) return 0;
    this.lastReprocessAt = now;
    let runs = this.findFailedRuns();
    if (!runs.length && window) runs = this.suspectRuns(window[0], window[1], 1); // too short to show up as a run: at least what was just heard
    const n = this.clearInstrumental(runs);
    if (!n) return 0;
    this.reprocessCount = (this.reprocessCount || 0) + 1;
    console.warn('[VocalRemover] processing', n, 'blocks again:', reason);
    // twice is a pattern: the backend is not to be trusted on this machine
    if (this.reprocessCount >= 2) this.engine.separator.suspectBackend(reason);
    this.engine.separator.reprocess(this);
    this.broadcastState(true);
    return n;
  }

  // ------------------------------------------------------------------ processing
  ensureProcessing() {
    if (!this.needsProcessing) { if (this.complete && this.jobState !== 'done') { this.jobState = 'done'; } return; }
    this.engine.separator.request(this);
  }

  jobParams() {
    const q = QUALITY[this.settings.quality] || QUALITY.high;
    return { modelId: this.settings.modelId, overlap: q.overlap, denoise: q.denoise, totalSamples: this.totalSamples, blockSize: BLOCK_SIZE, priorityBlock: this.lastPriorityBlock, playing: !!this.lastPacePlaying, ...this.buffers.shareable() };
  }

  onWorkerEvent(m) {
    this.lastJobEventAt = Date.now();
    // (debug log) the job's life, and its progress every tenth of the way
    if (m.type === 'progress') {
      const tenth = m.numChunks ? Math.floor((10 * m.processedChunks) / m.numChunks) : 0;
      if (this.progressLogged !== m.jobId + ':' + tenth) {
        this.progressLogged = m.jobId + ':' + tenth;
        this.log('job progress', { chunks: m.processedChunks + '/' + m.numChunks, speed: m.speed || undefined, job: m.jobId });
      }
    } else if (m.type === 'backend') this.log('job: the model runs on ' + (m.backend === 'webgpu' ? 'WebGPU' : 'WebAssembly'), { threads: m.threads, job: m.jobId });
    else if (m.type === 'error') this.log('job failed', { message: m.message, job: m.jobId });
    else if (m.type !== 'log' && m.type !== this.jobEventLogged) this.log('job: ' + m.type, { job: m.jobId, processedBlocks: this.buffers.countReady(this.buffers.instReady), blocks: this.buffers.numBlocks });
    if (m.type !== 'progress' && m.type !== 'log') this.jobEventLogged = m.type;
    switch (m.type) {
      case 'loading': this.jobState = 'loading'; break;
      case 'backend': this.backend = m.backend === 'webgpu' ? 'WebGPU' : `WebAssembly · ${m.threads} thread${m.threads === 1 ? '' : 's'}`; this.jobState = 'running'; break;
      case 'progress': this.processedChunks = m.processedChunks; this.numChunks = m.numChunks; if (m.speed) this.speed = m.speed; this.dirtyInst = true; if (this.lastSync) this.updateTakeover(); break;
      case 'waiting': this.jobState = 'waiting'; break;
      case 'running': this.jobState = 'running'; break; // at work again after waiting for audio
      case 'done': this.jobState = 'done'; this.dirtyInst = true; this.persist(); break;
      case 'cancelled': this.jobState = 'idle'; break;
      case 'error': this.jobState = 'error'; this.error = m.message; break;
      case 'log': console.info('[VocalRemover worker]', m.message); break;
      default: break;
    }
    this.broadcastState(true);
  }

  /** Model or quality changed: park the current instrumental in the cache and start over. */
  async switchOutput(prevSettings) {
    // Keeps the scheduler off this session until the stores are consistent again: a new job that
    // started before the clear below took the old model's blocks for done, and the old job's chunk
    // still in flight landed in the cleared store as if it were the new model's.
    if (this.dropped) return;
    this.log('model or quality changed: the processed audio is put away and started over', { from: prevSettings.modelId + '/' + prevSettings.quality, to: this.settings.modelId + '/' + this.settings.quality });
    this.switching = true;
    try {
      await this.engine.separator.cancelAndWait(this);
      // Let go meanwhile (the cache was cleared while the old job's last chunk was awaited):
      // nothing is saved, loaded or started for it any more. Carried on, the load below came back
      // without saying what the stores hold, the check after it saw the old settings still, and
      // the switch began again -- for ever, zero-filling the track each round.
      if (this.dropped) return;
      if (this.dirtyInst) await this.persistInst(`${CACHE_VERSION}|${this.videoId}|${prevSettings.modelId}|${prevSettings.quality}`);
      this.instGen++; // a cache load still under way was for the output being cleared here
      if (this.zeroState) this.zeroState.fill(0);
      this.buffers.instReady.fill(0);
      this.buffers.instL.fill(0); this.buffers.instR.fill(0);
      if (this.pushedInst) this.pushedInst.fill(0);
      if (this.pushMode) this.engine.player.dropBlocks({ kind: 'inst', start: 0, count: this.buffers.numBlocks }); // the old model's copies too
      this.dirtyInst = false; this.jobState = 'idle'; this.processedChunks = 0; this.speed = null; this.error = null;
      await this.loadInstFromCache();
    } finally { this.switching = false; }
    if (this.dropped) return;
    // the settings moved on again while this switch ran: follow them (only if the load above did
    // say what the stores hold now; one that was discarded leaves that to whoever discarded it)
    const out = this.outputFor;
    if (out && out !== prevSettings && (out.modelId !== this.settings.modelId || out.quality !== this.settings.quality)) return this.switchOutput(out);
    this.ensureProcessing();
    this.broadcastState(true);
  }

  // ------------------------------------------------------------------ cache
  /** Is this saved record this video's track? Its length may differ by a rounding (see fitSamples). */
  sameLength(rec) {
    return !!rec && Number.isFinite(rec.totalSamples) && Math.abs(rec.totalSamples - this.totalSamples) <= SAME_LENGTH_S * SAMPLE_RATE;
  }

  async loadFromCache() {
    const cache = this.engine.cache;
    const gen = this.instGen;
    try {
      const mix = await cache.load(this.mixKey);
      if (this.dropped) return;
      // a load that arrives late (the attach went ahead without it) must not overwrite what the
      // decoder has produced in the meantime
      const fits = this.sameLength(mix);
      this.log('cache: fetched audio ' + (!mix ? 'not there' : !fits ? 'there, for another length: not used' : this.decoder.decodedSamples.length ? 'there, but decoding has begun: not used' : 'restored'),
        mix && mix.totalSamples !== this.totalSamples ? { savedAsSeconds: mix.totalSamples / SAMPLE_RATE, hereSeconds: this.totalSamples / SAMPLE_RATE } : undefined);
      if (fits && this.decoder.decodedSamples.length === 0) {
        this.buffers.mixL.set(fitSamples(new Int16Array(mix.mixL), this.totalSamples)); this.buffers.mixR.set(fitSamples(new Int16Array(mix.mixR), this.totalSamples));
        this.buffers.mixReady.set(fitBitmap(new Uint8Array(mix.mixReady), this.buffers.numBlocks));
        const ranges = R.fromBitmap(this.buffers.mixReady, BLOCK_SIZE, 1, this.totalSamples).map(([a, b]) => [Math.round(a), Math.round(b)]);
        this.decoder.decodedSamples = R.normalize(ranges);
        if (this.decoder.isComplete()) this.decoder.captureComplete = true;
        cache.touch(this.mixKey);
      }
    } catch (e) { console.warn('[VocalRemover] mix cache load failed', e); }
    // a model or quality switch made while the mixture was loading has loaded its own instrumental
    if (gen === this.instGen) await this.loadInstFromCache();
  }

  async loadInstFromCache() {
    const want = { modelId: this.settings.modelId, quality: this.settings.quality };
    const key = this.instKey;
    const gen = this.instGen;
    try {
      const inst = await this.engine.cache.load(key);
      // the stores were emptied for other settings, or the session was let go, while this was
      // loading: what arrived is not theirs
      if (gen !== this.instGen || this.dropped) { this.log('cache: processed audio arrived for a session that had moved on: not used'); return; }
      const fits = this.sameLength(inst);
      if (!fits) this.log('cache: processed audio ' + (inst ? 'there, for another length: not used' : 'not there'), { model: want.modelId, quality: want.quality, savedAsSeconds: inst ? inst.totalSamples / SAMPLE_RATE : undefined });
      if (fits) {
        // Merged block by block into what is not ready yet: a load that arrives late (the attach
        // went ahead without waiting for it) must not overwrite what a job has produced meanwhile.
        const b = this.buffers, L = fitSamples(new Int16Array(inst.instL), b.totalSamples), Rr = fitSamples(new Int16Array(inst.instR), b.totalSamples), ready = fitBitmap(new Uint8Array(inst.instReady), b.numBlocks);
        let merged = 0;
        for (let blk = 0; blk < b.numBlocks; blk++) {
          if (!ready[blk] || Atomics.load(b.instReady, blk)) continue;
          const s0 = blk * BLOCK_SIZE, e0 = Math.min(b.totalSamples, s0 + BLOCK_SIZE);
          b.instL.set(L.subarray(s0, e0), s0); b.instR.set(Rr.subarray(s0, e0), s0);
          Atomics.store(b.instReady, blk, 1);
          merged++;
        }
        // an entry saved by an earlier version (or by a backend that failed without a word) can
        // hold empty stretches marked finished: those are processed again rather than trusted
        const cleared = this.clearInstrumental(this.findFailedRuns());
        if (cleared) console.warn('[VocalRemover] the cached instrumental had', cleared, 'blocks of empty output; they are processed again');
        this.fromCache = this.complete;
        this.log('cache: processed audio restored', { blocksRestored: merged, emptyBlocksToRedo: cleared, complete: this.complete, blocks: b.numBlocks, model: want.modelId, quality: want.quality, savedAsSeconds: inst.totalSamples !== b.totalSamples ? inst.totalSamples / SAMPLE_RATE : undefined });
        this.engine.cache.touch(key);
        if (this.engine.active === this) this.engine.player.bind(this);
        // A job that started before this arrived (the attach did not wait for a slow cache) read
        // the bitmap as it was then, and would process all that the cache has just supplied over
        // again. It is ended; a new one, if anything is left to do, reads the bitmap as it is now.
        if (merged && this.engine.separator.current === this) this.engine.separator.reprocess(this);
      } else this.fromCache = false;
    } catch (e) { console.warn('[VocalRemover] inst cache load failed', e); }
    this.outputFor = want;
  }

  /** One persist at a time; a request made meanwhile runs once the current one is done. */
  persist() {
    if (this.persisting) { this.persistAgain = true; return this.persisting; }
    this.persisting = this._persistNow().catch((e) => console.warn('[VocalRemover] persist failed', e)).finally(() => {
      this.persisting = null;
      if (this.persistAgain) { this.persistAgain = false; this.persist(); }
    });
    return this.persisting;
  }

  async _persistNow() {
    const b = this.buffers;
    // The cache has been cleared since this session was made: nothing of it is to be saved. (The
    // cache would refuse it anyway, but only after the whole track had been copied for it.)
    if (this.engine.cache && this.engine.cache.epoch !== this.cacheEpoch) {
      if (!this.staleSaveLogged) { this.staleSaveLogged = true; this.log('not saved: the cache was cleared after this session began'); }
      return;
    }
    if (this.dirtyMix && b.countReady(b.mixReady) > 0) {
      this.dirtyMix = false;
      const mixReady = snapshotBitmap(b.mixReady); // before the samples, as in persistInst
      const mixL = blobOf(b.mixL), mixR = blobOf(b.mixR);
      const ok = await this.engine.cache.save({ key: this.mixKey, videoId: this.videoId, kind: 'mix', title: this.title, duration: this.duration, totalSamples: this.totalSamples, sampleRate: SAMPLE_RATE, mixL, mixR, mixReady: blobOf(mixReady), bytes: this.totalSamples * 4 + b.numBlocks }, this.cacheEpoch);
      if (!ok) this.dirtyMix = true; // try again next time rather than forgetting the change
      this.log(ok ? 'cache: fetched audio saved' : 'cache: fetched audio could not be saved', { blocks: b.countReady(b.mixReady) + '/' + b.numBlocks });
    }
    // never mid-switch (switchOutput files the old output itself), and under the key of what the
    // stores hold: saved under the new settings' key, the old model's output would pass for the new one's
    if (this.dirtyInst && !this.switching && b.countReady(b.instReady) > 0) {
      this.dirtyInst = false;
      const ok = await this.persistInst(this.outputKey);
      if (!ok) this.dirtyInst = true;
      this.log(ok ? 'cache: processed audio saved' : 'cache: processed audio could not be saved', { blocks: b.countReady(b.instReady) + '/' + b.numBlocks, as: this.outputKey.split('|').slice(2).join('/') });
    }
  }

  async persistInst(key) {
    const b = this.buffers;
    // The ready bitmap is read before the samples. The separator writes a block's samples and only
    // then marks it ready, so every block ready in this snapshot has its samples in the copy that
    // follows. Copied the other way round, a block finished during the copy was saved as ready
    // with the samples from before it was written: a green stretch of silence the next time the
    // cache loaded, and the original the moment the engine noticed.
    const instReady = snapshotBitmap(b.instReady);
    const instL = blobOf(b.instL), instR = blobOf(b.instR);
    let ready = 0;
    for (let i = 0; i < instReady.length; i++) ready += instReady[i];
    return this.engine.cache.save({ key, videoId: this.videoId, kind: 'inst', title: this.title, duration: this.duration, totalSamples: this.totalSamples, sampleRate: SAMPLE_RATE, instL, instR, instReady: blobOf(instReady), complete: ready === b.numBlocks, bytes: this.totalSamples * 4 + b.numBlocks }, this.cacheEpoch);
  }

  /**
   * The engine lets this session go (the cache was cleared, it was evicted, the video turned out
   * to have another length): it stops playing and listening, and no job is started for it again.
   * Saves it still makes are refused by the cache if the cache has been cleared since.
   */
  drop() {
    if (this.dropped) return;
    this.log('session let go: nothing more of it is played, processed or saved', { complete: this.complete, pageAttached: !!this.controller });
    this.setTakeover(false, 'the session was let go'); // the page, if one is attached, takes its audio back
    this.stopPlayback();
    this.stopTimers();
    this.dropped = true;
  }

  // ------------------------------------------------------------------ status
  snapshot() {
    const captured = this.store.coverage();
    const decoded = this.decoder.decodedRanges();
    const processed = R.fromBitmap(this.buffers.instReady, BLOCK_SIZE, SAMPLE_RATE, this.totalSamples);
    const pct = (ranges) => Math.max(0, Math.min(100, Math.round((100 * R.total(ranges)) / this.duration)));
    const capturedPct = Math.max(pct(captured), pct(decoded));
    const processedPct = pct(processed);
    const active = this.engine.active === this;
    let phase, message, detail = null;
    if (this.error) {
      phase = 'error'; message = 'Processing failed.'; detail = this.error;
      if (/memory|allocat|\boom\b/i.test(this.error)) detail = `This device ran out of memory for the separation model (${this.error}). Close other tabs or apps, then press Retry.`;
    }
    else if (!this.settings.enabled) { phase = 'off'; message = 'Off'; }
    else if (this.complete) {
      phase = 'ready';
      message = this.fromCache ? 'Vocals removed (restored from cache).' : 'Vocals removed for the whole video.';
    } else if (this.jobState === 'loading') { phase = 'processing'; message = 'Loading the separation model…'; }
    else if (processedPct > 0 || this.jobState === 'running') {
      phase = 'processing';
      message = `Removing vocals… ${processedPct}%` + (capturedPct < 100 ? ` · audio fetched ${capturedPct}%` : '');
    } else if (capturedPct > 0 || this.embed.active) {
      phase = capturedPct > 0 && R.total(decoded) > 0 ? 'decoding' : 'capturing';
      message = `Fetching audio… ${capturedPct}%`;
    } else { phase = 'starting'; message = 'Waiting for audio…'; }
    if (!this.error && !this.complete && this.settings.enabled) {
      if (this.silentReason) detail = `Playing the original audio: ${this.silentReason}.`;
      const streams = [...this.store.streams.values()];
      if (this.silentReason) { /* already explained above */ }
      else if (capturedPct === 0 && streams.length > 0 && !streams.some((s) => s.initBytes)) {
        detail = 'Waiting for the start of the audio stream; skip back to the beginning if this does not clear.';
      } else if (capturedPct === 0 && this.store.droppedForeign > 0) {
        detail = 'The audio arriving so far belongs to a different item (an ad, or a video of another length); waiting for this video\'s own audio.';
      } else if (this.embed.failed && !this.decoder.isComplete()) detail = 'Background fetch unavailable' + (this.embed.reason ? ' (' + this.embed.reason + ')' : '') + '; processing follows playback instead.';
      else if (this.embed.active && this.embed.kind === 'watch-tab' && !this.decoder.isComplete()) detail = 'Fetching the audio in a temporary background tab (it closes by itself).';
      // until its audio arrives (a sign of life from its player is not that): which attempt this is,
      // so a wait for a way that turns out not to work here does not read as being stuck
      else if (this.embed.active && !this.embed.delivered && !this.decoder.isComplete()) {
        detail = this.embed.attempt > 1 && this.embed.of
          ? `Fetching the rest of the audio in the background: attempt ${this.embed.attempt} of ${this.embed.of} (${describeHelper(this.embed.kind)})…`
          : `Starting the background fetch (${describeHelper(this.embed.kind)})…`;
      }
      else if (this.decoder.exhaustedFailedSeconds() > 0 && this.jobState === 'waiting') detail = `${Math.round(this.decoder.exhaustedFailedSeconds())} s could not be decoded by the browser even after retries; YouTube's own audio plays there and processing stops short of it.`;
      else if (this.decoder.failedRanges.length) detail = `${Math.round(R.total(this.decoder.failedRangesSeconds()))} s could not be decoded by the browser and stay unprocessed; they are retried a few times.`;
      else if (this.decoder.error) detail = 'Decoding hit an error and is being retried: ' + String(this.decoder.error && this.decoder.error.message || this.decoder.error);
      else if (this.jobState === 'waiting') detail = 'Waiting for more audio to be fetched…';
      else if (this.jobState === 'running' && Date.now() - this.lastJobEventAt > 20000) detail = `The separation model has not reported progress for ${Math.round((Date.now() - this.lastJobEventAt) / 1000)} s; it is restarted if this continues.`;
      else if (!active) detail = 'Another tab is using the audio engine; processing is queued.';
      else if (!this.takeover && this.lastSync && R.total(processed) > 0) detail = 'Playing the original audio until the processed part is reached.';
    }
    // Also once the whole track is done: the original playing under a green bar needs saying most of all.
    if (!this.error && this.settings.enabled && !detail) {
      const p = this.engine.player;
      if (this.lastSync && this.lastSync.playing && this.engine.active === this && !p.running) {
        const why = p.error || this.outputError || (p.ctx ? 'it is ' + p.ctx.state : 'it has not started');
        detail = `Audio output is not working (${why}); trying to restart it. The original audio plays meanwhile.`;
      } else if (this.silentReason && Date.now() < this.silenceUntil) detail = `Playing the original audio: ${this.silentReason}.`;
      else if (this.takeover && this.snapTimes.length >= 8) detail = `The video's clock is unsteady: the audio was re-aligned with it ${this.snapTimes.length} times in the last minute.`;
    }
    return { phase, message, detail, backend: this.backend, speed: this.speed, duration: this.duration, captured, decoded, processed, fromCache: this.fromCache, capturedPct, processedPct };
  }

  broadcastState(force) {
    if (!this.controller) return;
    const now = Date.now();
    if (!force && now - (this.lastStateSent || 0) < STATE_INTERVAL_MS - 20) return;
    this.lastStateSent = now;
    const state = this.snapshot();
    // (debug log) what the panel says, each time it says something else (the figures aside)
    const shown = state.phase + '|' + (state.phase === 'ready' || state.phase === 'error' ? state.message : '') + '|' + String(state.detail || '').replace(/\d+/g, '#');
    if (shown !== this.panelLogged) {
      this.panelLogged = shown;
      this.log('panel: ' + state.message, { detail: state.detail || undefined, phase: state.phase, fetched: state.capturedPct, processed: state.processedPct });
    }
    this.send({ type: 'state', state });
  }

  /** This session in a few fields, for the head of the debug log. */
  debugInfo() {
    const b = this.buffers, m = this.lastSync;
    return {
      videoId: this.videoId, duration: this.duration, settings: this.settings,
      pageAttached: !!this.controller, hasOutput: this.engine.active === this, dropped: this.dropped,
      complete: this.complete, fromCache: this.fromCache,
      fetchedBlocks: b.countReady(b.mixReady), processedBlocks: b.countReady(b.instReady), blocks: b.numBlocks,
      job: this.jobState, backend: this.backend, speed: this.speed, error: this.error || null,
      holdsAudio: this.takeover, pageSilent: this.pageTakeover, volume: this.volume, muted: this.muted,
      playing: !!(m && m.playing), position: m ? Math.round(this.currentPosition() * 100) / 100 : null,
      silentHold: this.silentHold, handBack: this.silentReason || null,
      copiesToPlaybackThread: this.pushMode, clockMovesLastMinute: this.snapTimes.length,
    };
  }
}
