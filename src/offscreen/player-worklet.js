// AudioWorkletProcessor that plays the shared PCM stores in sync with the YouTube video.
//  - Mixes mixture and instrumental per sample: out = mix - (1 - vocalLevel) * w * (mix - inst),
//    where w fades in/out over one block at the edges of processed regions.
//  - Follows a timeline mapping (media time <-> AudioContext time) sent by the main thread. A
//    move reported by the player (play, seek, speed) is followed at once; the periodic position
//    reports in between are looked at several together, so one late or early reading does not
//    make the audio jump.
//  - Pitch shift / speed change go through the Signalsmith Stretch WASM engine using the same
//    "constantly seeking" scheme as the library's own worklet. When no shift is needed and the
//    rate is 1 the samples are passed through untouched (bit-exact path).
//  - The pitch shifter keeps the tail of whatever it last played. It is emptied and warmed up
//    again, unheard, every time playback starts, so nothing of the previous position is heard.
//  - A clock that has to be moved a little is moved without a jump where that is possible: the
//    pitch shifter plays a few percent faster or slower until it has caught up, and the untouched
//    path fades from the old place to the new. And the one move that used to follow every play
//    and every seek is no longer needed: see startLag.
import { StretchModuleFactory } from '../../vendor/signalsmith/SignalsmithStretch.mjs';

const SNAP_THRESHOLD = 0.03;   // seconds of timing error that moves the clock
const HARD_JUMP = 0.25;        // a disagreement this large is a move, not a measurement: followed at once
const SOFT_WINDOW = 18;        // periodic position reports kept (about three seconds of them)
const SOFT_TRIM = 3;           // of those, the highest and lowest this many are left out of the average
const SOFT_QUICK = 5;          // this many in a row that agree with each other are believed sooner
const SOFT_QUICK_SPREAD = 0.015; // ... when they lie within this many seconds of one another
const FADE_SAMPLES = 220;      // ~5 ms envelope for start/stop
const XFADE_SAMPLES = 1024;    // bypass <-> stretch crossfade
const SNAP_XFADE_SAMPLES = 1024; // a moved clock on the untouched path: the old place fades into the new over this many samples
const EASE_SHARE = 0.03;       // a moved clock with the pitch shifter alone in the path: taken up as this share of the speed
const START_LAG_FIRST = 0.04;  // seconds the page's clock is taken to start late after a play or a seek, until that has been measured
const START_LAG_MAX = 0.3;
const START_LAG_KEPT = 5;      // measurements of it kept; their median is used
const START_LAG_REPORTS = 12;  // position reports after such a start within which they have to agree for it to be measured
const PRIME_INTERVALS = 5;     // analysis intervals run through the pitch shifter, unheard, when it starts

class VrxPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffers = null;
    this.timeline = { media: 0, ctx: 0, rate: 1, playing: false };
    this.params = { vocalLevel: 0, semitones: 0, gain: 1 };
    this.gainSmooth = 1;
    this.envelope = 0;
    this.stretchMix = 0; // 0 = bypass, 1 = stretch
    this.snapFrom = null; // previous timeline for crossfade
    this.snapPos = 0;     // samples of that crossfade already played
    this.snapLen = 0;     // ... and how many it runs over (0: a single block)
    this.easeLeft = 0;    // seconds of media by which what the pitch shifter plays is behind (+) or ahead (-) of the clock, being taken up
    this.easeStart = 0;   // the same, for a shifter that is being brought in to take it up and has not played yet
    // After a play or a seek the page's clock does not run from where the event said it was: it
    // starts late, by about the delay of the page's own audio output. A debug log of a real run
    // had the same 43 to 44 ms in it after every one of them (fourteen in a row), each put right
    // by a move of the clock a second later -- eight such moves in a minute of seeking and pausing
    // set off the "unsteady clock" warning. It is measured (see applySync) and allowed for.
    this.startLag = START_LAG_FIRST;
    this.lagSeen = [];    // what it was measured to be, the last few times
    this.lagProbe = null; // { applied, n }: a start of that kind whose position reports are still to say how late it was
    this.tailTl = null;   // the timeline a fade-out finishes on (what was playing when playback stopped)
    this.pendingTl = null; // where playback starts over once the fade-out under way has run out
    this.pendingBuffers = null; // { buffers }: the stores to switch to once what is playing has faded out
    this.bypassTl = null; // the normal-speed timeline the untouched path keeps while it fades out into a speed change
    this.softDiffs = [];  // what the last periodic position reports said the clock is off by, in seconds
    this.snaps = 0;       // times the clock was moved while playing (reported, so an unsteady page clock shows)
    this.stretchLive = false; // the pitch shifter's state belongs to the audio now being played
    // For the debug log: what this thread did, in a few words each, and how the page's position
    // reports compared with its own clock. Sent along with the level report, or once it is idle.
    this.events = [];
    this.starts = 0;      // times audio started from silence
    this.resets = 0;      // times the pitch shifter was emptied and primed (once per start with it in the path)
    this.raw = 0;         // render quanta, since the last report, heard with no processed audio under the playhead
    this.soft = { n: 0, sum: 0, min: 0, max: 0 }; // periodic position reports since the last summary: their offsets, in seconds
    this.wasm = null;
    this.wasmReady = false;
    // Peak of the audio read from the stores vs. peak of what actually leaves the node. The two
    // disagreeing is the signature of the output being silenced somewhere after the mix.
    this.srcPeak = 0; this.outPeak = 0; this.levelFrames = 0;
    this.local = null;
    this.tmpL = new Float32Array(128); this.tmpR = new Float32Array(128);
    this.tmp2L = new Float32Array(128); this.tmp2R = new Float32Array(128);
    this.tmp3L = new Float32Array(128); this.tmp3R = new Float32Array(128);
    this.port.onmessage = (e) => this.onMessage(e.data);
    StretchModuleFactory().then((wasm) => {
      this.wasm = wasm;
      wasm._main();
      wasm._presetDefault(2, sampleRate);
      this.inLat = wasm._inputLatency();
      this.outLat = wasm._outputLatency();
      this.interval = wasm._intervalSamples();
      // The engine reads one block plus one interval of history at every seek. Given less (the
      // two latencies add up to one block), it took the missing interval for silence, which put
      // the low notes a few cents sharp.
      this.histLen = Math.max(this.inLat + this.outLat, wasm._blockSamples() + this.interval);
      const ptr = wasm._setBuffers(2, this.histLen);
      const bytes = this.histLen * 4;
      this.bufIn = [ptr, ptr + bytes];
      this.bufOut = [ptr + bytes * 2, ptr + bytes * 3];
      this.histL = new Float32Array(this.histLen); this.histR = new Float32Array(this.histLen);
      this.wasmReady = true;
      this.port.postMessage({ type: 'ready', inputLatency: this.inLat / sampleRate, outputLatency: this.outLat / sampleRate });
    }).catch((e) => this.port.postMessage({ type: 'error', message: 'stretch engine failed: ' + e }));
  }

  onMessage(m) {
    switch (m.type) {
      case 'blocks': {
        // The engine pushes PCM here when it detects that our view of the shared stores is not
        // actually shared (see the counts in the level report). Whatever arrives this way wins.
        if (this.pendingBuffers) this.finishSwap(); // these copies are for the new stores
        const loc = this.ensureLocal();
        if (!loc) break;
        const at = m.start * this.buffers.blockSize;
        const L = new Int16Array(m.a), R = new Int16Array(m.b);
        if (m.kind === 'inst') { loc.instL.set(L, at); loc.instR.set(R, at); loc.instReady.fill(1, m.start, m.start + m.count); }
        else { loc.mixL.set(L, at); loc.mixR.set(R, at); loc.mixReady.fill(1, m.start, m.start + m.count); }
        break;
      }
      case 'drop': {
        // blocks the engine no longer trusts (an empty instrumental being redone, a model switch):
        // the copies pushed here must stop playing too
        if (this.pendingBuffers) this.finishSwap();
        if (this.local) (m.kind === 'inst' ? this.local.instReady : this.local.mixReady).fill(0, m.start, m.start + m.count);
        break;
      }
      case 'buffers': {
        // a new track starts stopped; its own sync follows. The previous track's clock must not
        // play the new stores from wherever it happened to be, not even for the length of a fade.
        this.swapBuffers(!m.mixL ? null : {
          total: m.totalSamples, blockSize: m.blockSize, numBlocks: Math.ceil(m.totalSamples / m.blockSize), inv: 1 / m.scale,
          mixL: new Int16Array(m.mixL), mixR: new Int16Array(m.mixR), instL: new Int16Array(m.instL), instR: new Int16Array(m.instR),
          mixReady: new Uint8Array(m.mixReady), instReady: new Uint8Array(m.instReady),
        });
        break;
      }
      case 'sync': this.applySync(m); break;
      case 'params': Object.assign(this.params, m.params); break;
      case 'clear': this.swapBuffers(null); break;
      default: break;
    }
  }

  /** Records something for the debug log (see onEvents in offscreen.js). Bounded: a storm of events cannot grow it. */
  note(e, data) {
    if (this.events.length >= 40) return;
    this.events.push(Object.assign({ e, t: currentTime }, data));
  }

  /** How far the periodic position reports were from this clock since the last summary, in milliseconds. */
  noteSoft() {
    const st = this.soft;
    if (!st.n) return;
    this.note('position reports against our clock', { reports: st.n, meanMs: (st.sum / st.n) * 1000, minMs: st.min * 1000, maxMs: st.max * 1000 });
    st.n = 0; st.sum = 0; st.min = 0; st.max = 0;
  }

  flushEvents() {
    if (this.events.length) this.port.postMessage({ type: 'events', events: this.events.splice(0) });
  }

  /**
   * Other stores, or none. While something is still being heard it is faded out on the stores
   * it comes from first -- two blocks -- and render() makes the switch once the output is
   * silent: cut over at once, what was playing ended in a click (another tab taking the audio
   * output, the cache being cleared while a video plays).
   */
  swapBuffers(next) {
    this.note(next ? 'stores set' : 'stores cleared', { whileAudible: !!(this.buffers && this.envelope > 0) });
    if (this.buffers && this.envelope > 0) {
      if (this.timeline.playing) { this.tailTl = { ...this.timeline }; this.timeline = { ...this.timeline, playing: false }; }
      this.pendingTl = null;
      this.softDiffs.length = 0;
      this.pendingBuffers = { buffers: next };
      return;
    }
    this.pendingBuffers = { buffers: next };
    this.finishSwap();
  }

  finishSwap() {
    this.buffers = this.pendingBuffers.buffers;
    this.pendingBuffers = null;
    this.local = null;
    const then = this.pendingTl; // a sync that came for the new stores while the old ones faded out
    this.stop();
    this.pendingTl = then;
  }

  /** Silent at once, with nothing left over to be heard at the next start. */
  stop() {
    this.timeline.playing = false;
    this.pendingTl = null;
    this.envelope = 0;
    this.idle();
  }

  /** Nothing is being heard: whatever carried over from the audio last played is let go. */
  idle() {
    this.stretchLive = false;
    this.gainSmooth = this.params.gain; // the next start begins at its own gain, not at the last one's
    this.tailTl = null; this.bypassTl = null; this.snapFrom = null; this.snapPos = 0; this.easeLeft = 0; this.easeStart = 0;
  }

  ensureLocal() {
    if (this.local || !this.buffers) return this.local;
    const total = this.buffers.total, nb = this.buffers.numBlocks;
    this.local = {
      mixL: new Int16Array(total), mixR: new Int16Array(total),
      instL: new Int16Array(total), instR: new Int16Array(total),
      mixReady: new Uint8Array(nb), instReady: new Uint8Array(nb),
    };
    return this.local;
  }

  mediaAt(tl, ctxTime) { return tl.media + (ctxTime - tl.ctx) * tl.rate; }

  /**
   * How far the periodic position reports say the clock is off, or 0 while they do not agree
   * on it. Readings that lie close together are believed after five; otherwise it takes the
   * whole window, averaged without its extremes, so that neither one wild reading nor readings
   * scattered tens of milliseconds either way move anything.
   */
  softOffset() {
    const d = this.softDiffs, n = d.length;
    if (n >= SOFT_QUICK) {
      const q = d.slice(n - SOFT_QUICK).sort((a, b) => a - b);
      const median = q[SOFT_QUICK >> 1];
      if (q[SOFT_QUICK - 1] - q[0] <= SOFT_QUICK_SPREAD && Math.abs(median) >= SNAP_THRESHOLD) return median;
    }
    if (n >= SOFT_WINDOW) {
      const s = d.slice().sort((a, b) => a - b);
      let sum = 0;
      for (let i = SOFT_TRIM; i < n - SOFT_TRIM; i++) sum += s[i];
      const mean = sum / (n - 2 * SOFT_TRIM);
      if (Math.abs(mean) >= SNAP_THRESHOLD) return mean;
    }
    return 0;
  }

  /**
   * m.soft marks a periodic position report (as opposed to the player saying it moved: play,
   * seek, speed). Each such reading carries the timing noise of two clocks read in two
   * processes. Acted on one at a time, a single late reading moved the audio there and the next
   * one moved it back -- two audible jumps for nothing -- and a noisy clock made it jump many
   * times a minute. They are weighed together (see softOffset), and the clock moves once.
   */
  applySync(m) {
    const rate = m.rate || 1;
    // m.fresh: the player itself has just started or carried on (play, seek). Its clock then
    // starts late (see startLag), so the place it names is that much ahead of where it will be.
    const fresh = !!m.fresh && !!m.playing;
    const next = { media: m.mediaTime - (fresh ? this.startLag * rate : 0), ctx: m.ctxTime, rate, playing: !!m.playing };
    const cur = this.timeline;
    // how late this start really was is read off the position reports that follow it
    const probe = fresh ? { applied: this.startLag, n: 0 } : null;
    // what was playing is still fading out on the stores it came from: this is for the new ones
    if (this.pendingBuffers) { this.softDiffs.length = 0; this.pendingTl = next; this.lagProbe = probe; return; }
    if (this.pendingTl) {
      // a fade-out before a restart is under way (see restartAt): only where it restarts changes
      this.softDiffs.length = 0;
      if (next.playing) { this.pendingTl = next; this.lagProbe = probe; return; }
      this.pendingTl = null; // stopped after all: the fade simply runs out
    }
    if (cur.playing && next.playing && Math.abs(next.rate - cur.rate) >= 1e-9) this.note('speed changed', { from: cur.rate, to: next.rate });
    if (cur.playing && next.playing && Math.abs(next.rate - cur.rate) < 1e-9) {
      const diff = next.media - this.mediaAt(cur, next.ctx);
      if (m.soft && Math.abs(diff) < HARD_JUMP) {
        // (debug log) what the page's clock looks like from here: summed up every forty reports
        const st = this.soft;
        if (!st.n) { st.min = diff; st.max = diff; } else if (diff < st.min) st.min = diff; else if (diff > st.max) st.max = diff;
        st.n++; st.sum += diff;
        if (st.n >= 40) this.noteSoft();
        const d = this.softDiffs;
        d.push(diff);
        if (d.length > SOFT_WINDOW) d.shift();
        this.readStartLag(cur);
        const offset = this.softOffset();
        if (!offset) return;
        d.length = 0;
        this.snaps++;
        this.moveClock(cur, offset, 'the position reports agreed it was off');
        this.timeline = { media: cur.media + offset, ctx: cur.ctx, rate: cur.rate, playing: true };
        return;
      }
      if (Math.abs(diff) < SNAP_THRESHOLD) return; // jitter: keep the current mapping
      // Nothing has been heard of this start yet (two reports of the same start, a moment apart):
      // it is placed where the later one says. Not a move of the clock, and not counted as one.
      if (this.envelope <= 0 && !this.snapFrom && !this.bypassTl) { this.softDiffs.length = 0; this.lagProbe = probe; this.timeline = next; return; }
      this.snaps++;
      // Another place altogether, with the pitch shifter in the path. It cannot crossfade two
      // places, and left to seek there it blended a tenth of a second of the old one into the
      // new: what is playing is faded out and it starts over there.
      if (Math.abs(diff) >= HARD_JUMP && this.stretchMix > 0) { this.note('jump while playing: fading out, starting over there', { ms: diff * 1000, to: next.media }); this.lagProbe = probe; this.restartAt(cur, next); return; }
      this.moveClock(cur, diff, 'the player reported another position', next.media);
    } else if (cur.playing && !next.playing) {
      // stopping: the fade-out finishes what was playing. The video may already report where it
      // is going (a seek), and a few milliseconds of that place must not be heard.
      this.tailTl = { ...cur };
      this.noteSoft();
      this.note('stop', { at: this.mediaAt(cur, next.ctx) });
    } else if (!cur.playing && next.playing) {
      // resumed before the fade-out was over, somewhere else: the fade runs out first
      if (this.envelope > 0 && (!this.tailTl || Math.abs(next.media - this.mediaAt(this.tailTl, next.ctx)) >= HARD_JUMP)) {
        this.softDiffs.length = 0;
        this.pendingTl = next;
        this.note('play elsewhere before the fade-out ended: it runs out first', { at: next.media });
        return;
      }
      if (this.envelope > 0) this.note('play again before the fade-out ended: carrying on', { at: next.media });
      this.tailTl = null;
    } else if (cur.playing && next.playing && Math.abs(cur.rate - 1) < 1e-9) {
      // the speed changed: the untouched path cannot play at another speed, so while it fades
      // out it carries on at the old one
      this.bypassTl = { ...cur };
    }
    this.softDiffs.length = 0;
    this.lagProbe = probe;
    this.timeline = next;
  }

  /**
   * The clock is `offset` seconds of media off and is being put right (the caller sets the new
   * timeline). What is heard must not jump with it: measured on a click every tenth of a
   * second, a move of 48 ms made one beat come 50 ms early, and one of -44 ms made it 145 ms
   * late -- a skip and a stutter. So nothing that is heard is moved at all. The pitch shifter
   * plays a few percent faster or slower until it is where the clock says; when only the
   * untouched path is playing, which cannot change speed, the shifter is brought in for as long
   * as that takes (the untouched path fades out where it was, and comes back once the two agree).
   * Only where that is not possible -- another place altogether, or a change already under way
   * -- does the old place fade into the new: over a few blocks when the two are close, over one
   * when nothing of the old one should linger.
   */
  moveClock(cur, offset, why, to) {
    const small = Math.abs(offset) < HARD_JUMP;
    let eased = false;
    if (small && this.wasmReady && Math.abs(this.easeLeft + this.easeStart + offset) < HARD_JUMP) {
      const plain = this.params.semitones === 0 && Math.abs(cur.rate - 1) < 1e-6;
      if (this.stretchLive && (!plain || this.easeLeft !== 0)) {
        // the shifter is playing, or coming in: it takes this up as well
        this.easeLeft += offset;
        if (this.stretchMix < 1 && !this.bypassTl) this.bypassTl = { ...cur }; // what is left of the untouched path fades out where it was
        eased = true;
      } else if (plain && !this.stretchLive && this.stretchMix <= 0 && !this.snapFrom) {
        if (!this.bypassTl) this.bypassTl = { ...cur };
        this.easeStart += offset;
        eased = true;
      }
    }
    if (!eased) { this.snapFrom = { ...cur }; this.snapPos = 0; this.snapLen = small ? SNAP_XFADE_SAMPLES : 0; this.easeLeft = 0; this.easeStart = 0; }
    this.note('clock moved: ' + why, { ms: offset * 1000, to, gradually: eased || undefined });
  }

  /**
   * After a start the player itself made (see applySync), the first position reports that agree
   * with one another say how late its clock really started: what was allowed for, less what
   * they still show. The median of the last few such measurements is what the next start allows.
   */
  readStartLag(cur) {
    const p = this.lagProbe;
    if (!p) return;
    const d = this.softDiffs, n = d.length;
    p.n++;
    if (n >= SOFT_QUICK) {
      const q = d.slice(n - SOFT_QUICK).sort((a, b) => a - b);
      if (q[SOFT_QUICK - 1] - q[0] <= SOFT_QUICK_SPREAD) {
        this.lagProbe = null;
        const seen = this.lagSeen;
        seen.push(Math.min(START_LAG_MAX, Math.max(0, p.applied - q[SOFT_QUICK >> 1] / (cur.rate || 1))));
        if (seen.length > START_LAG_KEPT) seen.shift();
        const lag = seen.slice().sort((a, b) => a - b)[seen.length >> 1];
        if (Math.abs(lag - this.startLag) >= 0.002) this.note('the page clock starts late after a play or a seek: allowing for it from now on', { ms: lag * 1000, was: this.startLag * 1000, measurements: seen.length });
        this.startLag = lag;
        return;
      }
    }
    if (p.n >= START_LAG_REPORTS) this.lagProbe = null; // they never agreed: nothing is learnt from this start
  }

  /**
   * Fade out what is playing on `cur`, then start over on `next`: render() picks `next` up once
   * the output is silent, which is two blocks later. Cutting straight over is a click.
   */
  restartAt(cur, next) {
    this.softDiffs.length = 0;
    this.snapFrom = null;
    this.tailTl = { ...cur };
    this.timeline = { ...cur, playing: false };
    this.pendingTl = next;
  }

  // Read the mixed signal for absolute sample positions [start, start+n) into outL/outR.
  // A block is audible when either store holds it: the instrumental alone is enough (that is what
  // a cached result is), the mixture alone is the untouched audio, and with both we blend them.
  readMixed(start, n, outL, outR) {
    const b = this.buffers;
    if (!b) { outL.fill(0); outR.fill(0); return; }
    const vocal = this.params.vocalLevel;
    const inv = b.inv, bs = b.blockSize, nb = b.numBlocks, total = b.total;
    const mixReady = b.mixReady, instReady = b.instReady;
    const loc = this.local;
    for (let i = 0; i < n; i++) {
      const x = start + i;
      if (x < 0 || x >= total) { outL[i] = 0; outR[i] = 0; continue; }
      const blk = (x / bs) | 0;
      const locInst = loc && loc.instReady[blk] === 1;
      const locMix = loc && loc.mixReady[blk] === 1;
      const hasInst = locInst || instReady[blk] === 1;
      const hasMix = locMix || mixReady[blk] === 1;
      if (!hasInst) {
        // nothing processed here: the untouched mixture, or nothing at all
        if (!hasMix) { outL[i] = 0; outR[i] = 0; continue; }
        outL[i] = (locMix ? loc.mixL[x] : b.mixL[x]) * inv; outR[i] = (locMix ? loc.mixR[x] : b.mixR[x]) * inv;
        continue;
      }
      const il = (locInst ? loc.instL[x] : b.instL[x]) * inv, ir = (locInst ? loc.instR[x] : b.instR[x]) * inv;
      if (!hasMix) { outL[i] = il; outR[i] = ir; continue; } // instrumental on its own
      const ml = (locMix ? loc.mixL[x] : b.mixL[x]) * inv, mr = (locMix ? loc.mixR[x] : b.mixR[x]) * inv;
      // fade the processed signal in and out across a block at the edges of a processed region
      let w = 1;
      const off = x - blk * bs;
      if (blk > 0 && !(instReady[blk - 1] === 1 || (loc && loc.instReady[blk - 1] === 1))) w = Math.min(w, (off + 1) / bs);
      if (blk + 1 < nb && !(instReady[blk + 1] === 1 || (loc && loc.instReady[blk + 1] === 1))) w = Math.min(w, (bs - off) / bs);
      const k = (1 - vocal) * w;
      outL[i] = ml - k * (ml - il);
      outR[i] = mr - k * (mr - ir);
    }
  }

  renderBypass(tl, blockStartCtx, outL, outR) {
    const start = Math.round(this.mediaAt(tl, blockStartCtx) * sampleRate);
    this.readMixed(start, outL.length, outL, outR);
  }

  heap() { const wasm = this.wasm; return wasm.exports ? wasm.exports.memory.buffer : wasm.HEAP8.buffer; }

  /** Hand the pitch shifter the audio that ends at sample `end` as its history, and point it there. */
  seekStretch(end, rate) {
    this.readMixed(end - this.histLen, this.histLen, this.histL, this.histR);
    const mem = this.heap();
    new Float32Array(mem, this.bufIn[0], this.histLen).set(this.histL);
    new Float32Array(mem, this.bufIn[1], this.histLen).set(this.histR);
    this.wasm._seek(this.histLen, rate);
  }

  renderStretch(tl, blockStartCtx, outL, outR) {
    const wasm = this.wasm;
    const outputTime = blockStartCtx + this.outLat / sampleRate;
    // starting: it is behind or ahead of nothing, unless it was brought in to take up a moved clock
    if (!this.stretchLive) { this.easeLeft = this.easeStart; this.easeStart = 0; }
    // A clock that was moved (see moveClock): this block starts where the last one ended, and is
    // played a little faster or slower, until what is heard is where the clock says.
    const behind = this.easeLeft;
    let rate = tl.rate;
    if (behind) {
      const dt = outL.length / sampleRate;
      const step = Math.sign(behind) * Math.min(Math.abs(behind), EASE_SHARE * tl.rate * dt);
      rate = tl.rate + step / dt;
      this.easeLeft = behind - step;
    }
    const inputTime = this.mediaAt(tl, outputTime) - behind + this.inLat / sampleRate;
    const end = Math.round(inputTime * sampleRate);
    wasm._setTransposeSemitones(this.params.semitones, 8000 / sampleRate);
    wasm._setFormantSemitones(0, false);
    wasm._setFormantBase(0);
    if (!this.stretchLive) {
      // The shifter overlaps each block with the ones before it, and it keeps them while nothing
      // is played: started as it was, the first tenth of a second was the audio from wherever
      // playback had last stopped (before a reload, a seek, the previous video). It is emptied,
      // and the stretch leading up to this moment is run through it unheard, so that the first
      // block heard already overlaps its own predecessors.
      wasm._reset();
      this.resets++;
      this.note('pitch shifter emptied and primed', { transpose: this.params.semitones, rate: tl.rate });
      for (let b = PRIME_INTERVALS; b >= 1; b--) {
        this.seekStretch(Math.round(end - b * this.interval * tl.rate), tl.rate);
        wasm._process(0, this.interval);
      }
      this.stretchLive = true;
    }
    this.seekStretch(end, rate);
    wasm._process(0, outL.length);
    const mem = this.heap(); // fetched after processing in case the memory grew
    outL.set(new Float32Array(mem, this.bufOut[0], outL.length));
    outR.set(new Float32Array(mem, this.bufOut[1], outR.length));
  }

  /**
   * Nothing thrown here may escape: an exception out of process() makes the browser drop this
   * processor for good, which silences the extension until the whole audio graph is rebuilt.
   */
  process(inputs, outputs) {
    try {
      return this.render(outputs);
    } catch (e) {
      if (!this.reportedError) {
        this.reportedError = true;
        this.port.postMessage({ type: 'runtime-error', message: String((e && e.message) || e) });
      }
      const out = outputs[0];
      if (out) for (const ch of out) ch.fill(0);
      this.envelope = 0;
      this.stretchLive = false;
      return true; // stay alive
    }
  }

  render(outputs) {
    const out = outputs[0];
    if (!out || out.length < 1) return true;
    const L = out[0], R = out.length > 1 ? out[1] : out[0];
    const n = L.length;
    if (this.pendingBuffers && this.envelope <= 0) this.finishSwap();
    if (this.pendingTl && this.envelope <= 0) {
      // the fade-out before a restart has run out: start at the new place, nothing carried over
      this.idle();
      this.timeline = this.pendingTl;
      this.pendingTl = null;
    }
    const tl = this.timeline;
    const active = !!this.buffers && tl.playing;
    // envelope for start/stop
    const envTarget = active ? 1 : 0;
    if (!active && this.envelope <= 0) { this.idle(); this.flushEvents(); L.fill(0); R.fill(0); return true; }
    if (!this.buffers) {
      // the stores were taken away mid-fade: ride the envelope down in silence rather than
      // reading from nothing
      for (let i = 0; i < n; i++) {
        if (this.envelope > 0) { this.envelope -= 1 / FADE_SAMPLES; if (this.envelope < 0) this.envelope = 0; }
        L[i] = 0; R[i] = 0;
      }
      this.stretchLive = false;
      return true;
    }
    const blockStartCtx = currentTime;
    // a fade-out plays on from where it was, whatever the stopped clock now points at
    const rtl = !tl.playing && this.tailTl ? this.tailTl : tl;
    if (this.envelope <= 0) { this.easeLeft = 0; this.easeStart = 0; } // starting from silence: nothing to take up
    // the last: a moved clock is being taken up by the shifter (see moveClock), whatever the settings
    const wantStretch = this.wasmReady && (this.params.semitones !== 0 || Math.abs(rtl.rate - 1) > 1e-6 || this.easeLeft !== 0 || this.easeStart !== 0);
    const mixTarget = wantStretch ? 1 : 0;
    if (this.envelope <= 0) {
      // Starting from silence: there is nothing to crossfade from and no gain to glide from.
      // Crossfading in from the untouched path made every first start begin untransposed, and a
      // gain left over from the last time something played made it begin too loud.
      this.stretchMix = mixTarget; this.gainSmooth = this.params.gain; this.bypassTl = null; this.snapFrom = null; this.snapPos = 0;
      this.starts++;
      this.note('start', { at: this.mediaAt(rtl, blockStartCtx), transpose: this.params.semitones, rate: rtl.rate, pitchShifter: mixTarget === 1, gain: this.params.gain });
    }
    // (debug log) heard with nothing processed under the playhead: that is the untouched mixture
    if (this.params.gain > 0) {
      const bf = this.buffers, blk = Math.floor((this.mediaAt(rtl, blockStartCtx) * sampleRate) / bf.blockSize);
      if (blk >= 0 && blk < bf.numBlocks && !(bf.instReady[blk] === 1 || (this.local && this.local.instReady[blk] === 1))) this.raw++;
    }
    // Only meaningful while the untouched path fades out into a speed change. When the change is
    // undone before that fade is over, the untouched path comes back, and on the clock as it is
    // now: crossfaded there from the old one (as for a resync), not jumped. Kept instead, it was
    // played from much later, the next time the transpose was switched on.
    if (mixTarget === 0 && this.bypassTl) { this.snapFrom = this.bypassTl; this.snapPos = 0; this.snapLen = 0; this.bypassTl = null; }
    const needBypass = this.stretchMix < 1 || mixTarget === 0;
    const needStretch = this.wasmReady && (this.stretchMix > 0 || mixTarget === 1);
    const bL = this.tmpL, bR = this.tmpR, sL = this.tmp2L, sR = this.tmp2R;
    if (needBypass) {
      this.renderBypass(this.bypassTl && mixTarget === 1 ? this.bypassTl : rtl, blockStartCtx, bL, bR);
      if (this.snapFrom) {
        // the clock was moved: the old place fades into the new (see moveClock for how long)
        const oL = n === this.tmp3L.length ? this.tmp3L : new Float32Array(n), oR = n === this.tmp3R.length ? this.tmp3R : new Float32Array(n);
        this.renderBypass(this.snapFrom, blockStartCtx, oL, oR);
        const done = this.snapPos, len = this.snapLen || n;
        for (let i = 0; i < n; i++) { const t = Math.min(1, (done + i + 1) / len); bL[i] = oL[i] * (1 - t) + bL[i] * t; bR[i] = oR[i] * (1 - t) + bR[i] * t; }
        this.snapPos = done + n;
        if (this.snapPos >= len) { this.snapFrom = null; this.snapPos = 0; }
      }
    } else { this.snapFrom = null; this.snapPos = 0; this.bypassTl = null; }
    if (needStretch) this.renderStretch(rtl, blockStartCtx, sL, sR);
    else { this.stretchLive = false; this.easeLeft = 0; this.easeStart = 0; } // not run this time: what it holds is from an earlier moment
    const gainTarget = this.params.gain;
    for (let i = 0; i < n; i++) {
      // stretch/bypass crossfade
      if (this.stretchMix !== mixTarget) {
        this.stretchMix += (mixTarget ? 1 : -1) / XFADE_SAMPLES;
        if (this.stretchMix < 0) this.stretchMix = 0; else if (this.stretchMix > 1) this.stretchMix = 1;
      }
      const m = this.stretchMix;
      let l = needStretch && needBypass ? bL[i] * (1 - m) + sL[i] * m : (needStretch ? sL[i] : bL[i]);
      let r = needStretch && needBypass ? bR[i] * (1 - m) + sR[i] * m : (needStretch ? sR[i] : bR[i]);
      // envelope + volume
      if (this.envelope !== envTarget) {
        this.envelope += (envTarget ? 1 : -1) / FADE_SAMPLES;
        if (this.envelope < 0) this.envelope = 0; else if (this.envelope > 1) this.envelope = 1;
      }
      this.gainSmooth += (gainTarget - this.gainSmooth) * 0.002;
      const g = this.envelope * this.gainSmooth;
      L[i] = l * g; R[i] = r * g;
      const sa = l < 0 ? -l : l; if (sa > this.srcPeak) this.srcPeak = sa;
      const oa = L[i] < 0 ? -L[i] : L[i]; if (oa > this.outPeak) this.outPeak = oa;
    }
    this.levelFrames += n;
    if (this.levelFrames >= sampleRate * 0.25) {
      let mixSeen = 0, instSeen = 0;
      if (this.buffers) {
        const mr = this.buffers.mixReady, ir = this.buffers.instReady, loc = this.local;
        for (let k = 0; k < mr.length; k++) {
          if (mr[k] || (loc && loc.mixReady[k])) mixSeen++;
          if (ir[k] || (loc && loc.instReady[k])) instSeen++;
        }
      }
      const report = {
        type: 'level', srcPeak: this.srcPeak, outPeak: this.outPeak,
        hasBuffers: !!this.buffers, playing: tl.playing, gain: this.params.gain,
        envelope: this.envelope, mediaTime: this.mediaAt(tl, blockStartCtx),
        // how many blocks this thread can actually see, which is how the engine detects that
        // the "shared" stores are not reaching it
        mixSeen, instSeen, pushed: !!this.local, vocalLevel: this.params.vocalLevel,
        // how often the clock has been moved while playing: an unsteady page clock shows here
        snaps: this.snaps,
        // for the debug log: starts from silence, pitch-shifter resets, and how long unprocessed
        // audio was heard through this thread since the last report
        starts: this.starts, resets: this.resets, rawMs: (this.raw * n * 1000) / sampleRate,
      };
      if (this.events.length) report.events = this.events.splice(0);
      this.port.postMessage(report);
      this.srcPeak = 0; this.outPeak = 0; this.levelFrames = 0; this.raw = 0;
    }
    return true;
  }
}

registerProcessor('vrx-player', VrxPlayerProcessor);
