// Decides when the extension may start competing with the page's own video player for
// bandwidth, CPU and GPU. Kept separate from the DOM so it can be tested directly.
(function (root) {
  /**
   * @param {object} state  { readyState, paused, hasPlayed, bufferedAhead (seconds), adShowing }
   * @param {number} minBuffer  seconds of runway the player should have before we start
   *
   * A player is settled once it is past its cold start AND has a real buffer ahead of the
   * playhead. `paused` on its own is NOT enough: a player that has not started yet is also
   * paused, and that is the single worst moment to load a model or open a second stream --
   * it is what makes YouTube offer its "Experiencing interruptions?" prompt.
   */
  function playerSettled(state, minBuffer) {
    if (!state || state.adShowing) return false;
    // HAVE_FUTURE_DATA. Below this the player is still starting up.
    if (!(state.readyState >= 3)) return false;
    const ahead = Number.isFinite(state.bufferedAhead) ? state.bufferedAhead : 0;
    if (state.paused) {
      // Loaded but never started: whoever presses play is about to make the player fetch hard,
      // so this is not a steady state either. The caller's timeout covers a page left alone.
      if (!state.hasPlayed) return false;
      // Paused mid-watch: the player is not racing to fill a buffer, so less runway is enough.
      return ahead >= minBuffer / 2;
    }
    return ahead >= minBuffer;
  }
  const SILENT_PEAK = 1e-4;

  /**
   * True when the engine holds the page's audio but is emitting nothing, so the listener is
   * sitting in silence. Silence is always worse than the untouched original, so this is the
   * cue to hand the audio back.
   * @param {object} info  a level report from the playback worklet
   * @param {boolean} takeover  whether we currently hold the page's audio
   */
  function outputIsSilent(info, takeover) {
    if (!info || !takeover) return false;
    if (!info.playing || !info.hasBuffers) return false;
    return info.outPeak < SILENT_PEAK;
  }

  /**
   * Which side went quiet. The worklet reports the peak it read and the peak it emitted, with
   * the gain it was asked for, so these can be told apart:
   *   source     the audio read from the stores is itself silent
   *   by-volume  it is not, and the gain the person set is what makes the output this quiet: a
   *              soft passage with the player's volume low, or the player muted. Nothing is
   *              wrong. The page's own audio would be just as quiet, and handed the audio it
   *              went on playing for ten seconds: unmuted within them, the person got the
   *              original, vocals and all.
   *   after-mix  it is not, and the gain does not explain it: the output is being silenced
   *              somewhere it should not be (a start/stop envelope that never opened counts).
   * This is only asked while the engine holds the audio and the page has confirmed it, when the
   * gain is the person's own volume (see Session.playbackParams).
   */
  function silenceCause(info) {
    if (!info || !(info.srcPeak >= SILENT_PEAK)) return 'source';
    const gain = Number.isFinite(info.gain) ? info.gain : 1;
    if (info.srcPeak * gain < SILENT_PEAK) return 'by-volume';
    return 'after-mix';
  }

  /**
   * What silence read from the stores means. `mixPeak` and `instPeak` are the peak levels (0..1)
   * over the processed blocks around the listener.
   *   mix-silent  the mixture itself is silent there: true silence, or a gap that had to be filled
   *   inst-zero   the mixture has audio and the instrumental is exactly nothing: a failed inference
   *               stored as if finished (a GPU short of memory can fail without a word)
   *   inst-quiet  the instrumental is merely quiet: a real passage of vocals alone, for which
   *               silence is the right output and the page's audio would be the wrong one
   */
  function storeSilence(peaks) {
    if (!peaks) return 'mix-silent';
    // with per-block counts (green blocks, and those whose instrumental is exactly nothing where it
    // cannot be): an empty instrumental is told apart even when a few blocks around it are fine
    if (Number.isFinite(peaks.green) && Number.isFinite(peaks.zeroSuspect)) {
      if (peaks.green > 0 && peaks.zeroSuspect * 2 >= peaks.green) return 'inst-zero';
      return peaks.mixPeak >= SILENT_PEAK ? 'inst-quiet' : 'mix-silent';
    }
    if (!(peaks.mixPeak >= SILENT_PEAK)) return 'mix-silent';
    if (peaks.instPeak === 0) return 'inst-zero';
    return 'inst-quiet';
  }

  // ------------------------------------------------------------------ the background fetch
  // A hidden second player fetches the whole track ahead of playback. There are several ways of
  // running one (see HELPER_STAGES in content.js), tried in order; which of them work depends on
  // the video and on the machine.
  const HELPER_HINT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

  /**
   * The order to try them in for `videoId`.
   *   stages: every way, in the default order (the first carries none of the account's cookies)
   *   worked: { videoId, kind } what delivered audio in this tab, or null
   *   hint:   { kind, videoId, count, at } what is remembered across page loads, or null
   * The way that delivered for this very video goes first: starting over (Clear cache, a
   * reload, Retry) used to walk through the ways that had already failed, half a minute each,
   * while the panel sat on "waiting for more audio". So does a way that several videos in a row
   * have needed -- for a few days, after which the default order is tried again.
   */
  function helperOrder(stages, { videoId = null, worked = null, hint = null, now = Date.now(), maxAgeMs = HELPER_HINT_MAX_AGE_MS } = {}) {
    let first = null;
    if (worked && worked.videoId === videoId && stages.includes(worked.kind)) first = worked.kind;
    else if (hint && stages.includes(hint.kind)) {
      if (hint.videoId === videoId) first = hint.kind;
      else if (hint.count >= 2 && now - hint.at < maxAgeMs) first = hint.kind;
    }
    if (!first || first === stages[0]) return stages.slice();
    return [first, ...stages.filter((kind) => kind !== first)];
  }

  /**
   * What to remember once the way `kind` has delivered audio for `videoId`: the new hint, or
   * null when there is nothing to remember (the first way works).
   *   fromTheTop: the default order was followed, so every way before `kind` was tried and failed
   * `count` is the number of videos in a row that needed this way; `at` is when the ways before
   * it were last seen to fail, which is what the hint's age is counted from.
   */
  function helperHintAfter(stages, hint, { kind, videoId, fromTheTop, now = Date.now() }) {
    if (kind === stages[0]) return null;
    const same = !!hint && hint.kind === kind;
    if (!fromTheTop) return same ? { ...hint, videoId } : { kind, videoId, count: 1, at: now };
    const count = same ? (hint.videoId === videoId ? hint.count : hint.count + 1) : 1;
    return { kind, videoId, count: Math.min(count, 9), at: now };
  }

  /**
   * A short tag standing for a video in what is remembered across page loads: enough to know
   * the same video again, without writing the video's id into the extension's storage.
   */
  function helperVideoTag(videoId) {
    let h = 0x811c9dc5;
    const s = String(videoId);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36);
  }

  /**
   * Has this helper failed? Returns the reason, or null.
   *   h: { alive, progress, ended, activeMs, quietMs }
   * activeMs is the time it has had to work in -- time it spent paused at our request (the
   * watched video was rebuffering) does not count -- and quietMs the part of that since it last
   * delivered anything. Counted from the clock instead, every pause started the wait over: each
   * seek in the watched video gave a helper that would never start another half minute.
   */
  function helperVerdict(h) {
    if (!h || h.ended) return null;
    if (!h.alive && h.activeMs > 15000) return 'the helper player page never loaded';
    // `inert`: every attempt to start it has been made and it has not so much as picked a source
    // (see helperInert). Waiting out the half minute changed nothing in any debug log there is,
    // and with two such ways tried first it kept a new video a minute from its background fetch.
    if (h.alive && !h.progress && h.inert && h.activeMs > HELPER_INERT_MS) return 'the helper player did not start';
    if (h.alive && !h.progress && h.activeMs > 30000) return 'the helper player did not start';
    if (h.progress && h.quietMs > 45000) return 'the helper player stopped delivering audio';
    return null;
  }

  const HELPER_INERT_MS = 12000;
  const HELPER_PLAY_ATTEMPTS = 20; // what the hidden player's driver makes before it stops trying (hook.js)

  /**
   * What a hidden player reports about itself (hook.js): has it been asked to play as often as
   * it is going to be, and still has no source at all -- not loading, not stalled, nothing chosen?
   * That is a player that will not start, as opposed to one that is slow.
   */
  function helperInert(report) {
    if (!report || report.ad) return false;
    return report.kicks >= HELPER_PLAY_ATTEMPTS && report.readyState === 0 && report.networkState === 0 && report.source === 'none' && !(report.sourceBuffers > 0);
  }

  /**
   * The length to go by when the element and the player both give one. YouTube's element reports
   * a length rounded to the second for a while after the player has moved on to another video
   * without a page load (a debug log has 232 for 232.161 s, and 267 for 266.941 s). Where the
   * player's own figure is the exact one, that is used.
   */
  function videoLength(element, player) {
    const ok = (x) => Number.isFinite(x) && x > 0;
    const whole = (x) => Math.abs(x - Math.round(x)) < 1e-6;
    if (!ok(element)) return ok(player) ? player : NaN;
    if (whole(element) && ok(player) && !whole(player) && Math.abs(player - element) <= 0.5) return player;
    return element;
  }

  root.VRX = root.VRX || {};
  root.VRX.gate = { playerSettled, outputIsSilent, silenceCause, storeSilence, SILENT_PEAK, helperOrder, helperHintAfter, helperVerdict, helperInert, helperVideoTag, videoLength, HELPER_HINT_MAX_AGE_MS, HELPER_INERT_MS };
})(typeof globalThis !== 'undefined' ? globalThis : self);
