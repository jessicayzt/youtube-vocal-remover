// Offscreen document entry: routes port connections from YouTube tabs to Sessions, owns the
// single Player (speakers), the separation worker client and the IndexedDB cache.
import { Session, CACHE_VERSION } from './session.js';
import { Player } from './player.js';
import { TrackCache } from './cache.js';
import { SeparatorClient } from './separator-client.js';

const MAX_SESSIONS_IN_MEMORY = 3;
// An AudioContext that is merely slow to start must not hold a session's messages hostage: after
// this long the session goes ahead without playback and binds the player once it is ready.
const PLAYER_START_TIMEOUT_MS = 15000;
export class Engine {
  constructor(registry) {
    this.registry = registry;
    this.sessions = new Map(); // videoId -> Session
    this.player = new Player();
    this.cache = new TrackCache();
    this.separator = new SeparatorClient(this);
    this.active = null;
    this.player.onReady = () => { if (this.active) this.player.bind(this.active); };
    this.player.onLevel = (info, session) => { if (session && session.onLevel) session.onLevel(info); };
    this.player.onReset = () => { for (const s of this.sessions.values()) s.onPlayerRestart(); };
  }

  session(videoId, hello) {
    let s = this.sessions.get(videoId);
    if (s && hello && Math.abs(s.duration - hello.duration) > 0.5) {
      // Another length under the same id: the stores do not fit. A page still attached to the
      // old session (the same video open in another tab) is told that it no longer drives it,
      // or its panel would freeze where it was with nothing to say why.
      const page = s.controller;
      this.dropSession(s);
      if (page) { try { page.postMessage({ type: 'displaced' }); } catch (e) { /* that page has gone */ } }
      s = null;
    }
    if (!s && hello) {
      s = new Session(this, { videoId, duration: hello.duration, title: hello.title });
      this.sessions.set(videoId, s);
      this.evictSessions(s);
    }
    return s || null;
  }

  /**
   * Lets a session go for good: it stops playing, no job is started for it again, and nothing
   * it is still sent is acted on. (Taken out of the map only, a session that was being processed
   * went straight back into the queue when its job was cancelled, and was processed to the end
   * for nobody.)
   */
  dropSession(s) {
    if (this.active === s) { this.player.unbind(s); this.active = null; }
    s.drop();
    this.separator.cancel(s);
    if (this.sessions.get(s.videoId) === s) this.sessions.delete(s.videoId);
  }

  /**
   * `keep` is the session being created. It has no page attached yet, which made it the only
   * candidate when the other three all had one, and it was evicted the moment it was made: its
   * helper then found no session to deliver the audio to.
   */
  evictSessions(keep = null) {
    while (this.sessions.size > MAX_SESSIONS_IN_MEMORY) {
      let victim = null;
      for (const s of this.sessions.values()) {
        if (s === keep || s === this.active || s.controller) continue;
        if (!victim || s.lastUsed < victim.lastUsed) victim = s;
      }
      if (!victim) break;
      victim.persist().finally(() => {});
      this.dropSession(victim);
    }
  }

  /**
   * "Clear cache". Everything held for every video is let go: what is in memory as well as what
   * is on disk. Emptying the disk alone left the audio in the engine's memory, where the next
   * page load found it again -- so the button changed nothing a person could see, and anything
   * still being processed was written straight back when it finished. Each page with a video
   * open is then told, and starts over.
   */
  clearCache() {
    if (this.clearing) return this.clearing;
    this.clearing = (async () => {
      const sessions = [...this.sessions.values()];
      const pages = sessions.map((s) => s.controller).filter(Boolean);
      for (const s of sessions) this.dropSession(s);
      // Saves whose transactions already exist run before the clear and are wiped by it; any
      // made after this call are refused (see TrackCache.epoch).
      const cleared = this.cache.clear();
      // The pages are told now, not when the database has answered: behind a slow save that is
      // seconds later, and they would sit on a session that no longer exists that long. What
      // their new sessions read from the cache is queued behind the clear.
      for (const port of pages) { try { port.postMessage({ type: 'cache-cleared' }); } catch (e) { /* that page has gone */ } }
      const ok = await cleared;
      return { ok, videos: sessions.length };
    })().finally(() => { this.clearing = null; });
    return this.clearing;
  }

  /**
   * Is this video's finished instrumental at hand for these settings? A page asks before it
   * connects: for a track the engine already holds there is nothing to load or compute, so no
   * reason to wait for the player to settle first (see the start gate in content.js).
   */
  async trackStatus({ videoId, modelId, quality }) {
    const s = this.sessions.get(videoId);
    if (s && s.complete && !s.switching && s.outputFor && s.outputFor.modelId === modelId && s.outputFor.quality === quality) return { ready: true, where: 'memory' };
    const saved = await this.cache.hasComplete(`${CACHE_VERSION}|${videoId}|${modelId}|${quality}`);
    return { ready: saved, where: saved ? 'disk' : null };
  }

  setActive(session) {
    if (this.active === session) return;
    const prev = this.active;
    this.active = session;
    if (prev) prev.onDeactivated();
    if (this.player.ready) this.player.bind(session);
    this.separator.setActive(session);
    // its panel may still say that another tab has the audio engine
    if (session && typeof session.broadcastState === 'function') session.broadcastState(true);
  }

  onSessionIdle(session) {
    if (this.active !== session) return;
    // Its page has gone. Another video that has a page open takes its place: left as it was, that
    // tab stayed "queued behind another tab" that no longer existed until play was pressed in it,
    // and the departed tab's job went on ahead of its own. With no such tab the engine stays
    // bound to this session (cheap), and the next page to attach takes over.
    let next = null;
    for (const s of this.sessions.values()) {
      if (s === session || !s.controller || s.dropped) continue;
      if (!next || s.lastUsed > next.lastUsed) next = s;
    }
    if (next) this.setActive(next);
  }

  /** Resolves with an error message when audio output failed for good, null otherwise. */
  async startPlayer() {
    const outcome = await Promise.race([
      this.player.init().then(() => 'ok', () => 'failed'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), PLAYER_START_TIMEOUT_MS)),
    ]);
    if (outcome === 'failed') return 'Audio output could not be started: ' + (this.player.error || 'unknown error');
    if (outcome === 'timeout') console.warn('[VocalRemover] audio output is slow to start; the session goes ahead without it for now');
    return null;
  }

  /**
   * The feature's on/off switch is global. A session whose controller has already gone (the tab
   * that switched it off tears its port down at once) would otherwise keep separating -- and
   * keep playing -- in the background with the switch off.
   */
  applyGlobalSettings(settings) {
    if (!settings || typeof settings !== 'object' || settings.enabled !== false) return;
    for (const s of this.sessions.values()) if (s.settings.enabled) s.applySettings({ enabled: false });
  }
}

async function main() {
  const registry = await (await fetch(chrome.runtime.getURL('models/models.json'))).json();
  const engine = new Engine(registry);
  engine.player.init().catch(() => {});
  engine.cache.purgeOtherVersions(CACHE_VERSION + '|').catch(() => {});
  return engine;
}

// The controller connects the moment the service worker reports this document as created, which
// can be before main() has finished. The listeners therefore go up synchronously, and every
// message waits for the engine; a shared promise keeps the order of messages intact.
export const enginePromise = main();
enginePromise.catch((e) => console.error('[VocalRemover] offscreen init failed', e));

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'vrx-controller' && port.name !== 'vrx-capture') return;
  let session = null;
  let attaching = null;      // promise while the hello handshake is in flight
  let closed = false;        // the page has gone: nothing of it is attached or replayed any more
  const pending = [];        // messages that arrived during the handshake
  const reply = (msg) => { try { port.postMessage(msg); } catch (e) { /* port gone */ } };
  const dispatch = (m) => {
    if (!session || closed) return;
    if (port.name === 'vrx-controller') session.onControllerMessage(m, port); // the session listens to its current page only
    else session.onCaptureMessage(port, m);
  };
  const handle = (engine, m) => {
    if (m.type === 'hello') {
      if (port.name === 'vrx-controller') {
        if (!Number.isFinite(m.duration) || m.duration <= 0) { reply({ type: 'error', message: 'Unknown video duration.' }); return; }
        try { session = engine.session(m.videoId, m); } catch (e) {
          // the track's stores did not fit in memory: say so, rather than leave the page starting for good
          const mb = Math.round((Math.round(m.duration * 44100) * 8) / 1e6);
          reply({ type: 'error', message: `Not enough memory to hold this video's audio (about ${mb} MB).`, detail: 'Close other tabs or apps, or try a shorter video. (' + String(e && e.message || e) + ')' });
          return;
        }
        attaching = (async () => {
          const playerError = await engine.startPlayer();
          // The audio output can take seconds to start. A page that left meanwhile was attached
          // all the same: the session then had a dead port for a controller (never evicted, its
          // timers running), and the "playing" reports queued behind the handshake were replayed
          // to it -- the track played on with no tab open.
          if (closed) return;
          await session.attachController(port, m, playerError);
        })().catch((e) => console.error('[VocalRemover] attach failed', e)).finally(() => {
          attaching = null;
          const queued = pending.splice(0);
          if (!closed) for (const q of queued) dispatch(q);
        });
      } else {
        // The helper's session is created by the controller's hello. Until it exists the helper
        // holds what it captured and asks again, so the stream's headers are not sent into the void.
        session = engine.session(m.videoId, null);
        if (!session) { console.warn('[VocalRemover] capture for unknown session', m.videoId); reply({ type: 'no-session' }); return; }
        session.attachCapture(port, m);
        reply({ type: 'attached' });
      }
      return;
    }
    if (attaching) { pending.push(m); return; }
    dispatch(m);
  };
  port.onMessage.addListener((m) => {
    if (!m || typeof m !== 'object') return;
    enginePromise.then(
      (engine) => { try { handle(engine, m); } catch (e) { console.error('[VocalRemover] message failed', e); } },
      // an engine that never came up would otherwise swallow every message and leave the page on
      // "Starting the audio engine…" for good
      (e) => { if (m.type === 'hello') reply({ type: 'error', message: 'The audio engine could not start: ' + String(e && e.message || e), detail: 'Reload the extension (chrome://extensions) and the page to try again.' }); },
    );
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    pending.length = 0;
    enginePromise.then(() => {
      if (!session) return;
      if (port.name === 'vrx-controller') session.detachController(port);
      else session.detachCapture(port);
    }).catch(() => {});
  });
});

// Settings changes reach this document through the service worker (see background.js), and so
// do the requests that must work without a session's port: emptying the cache (the panel's button
// works with the feature off) and the question a page asks before it connects.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'global-settings') {
    enginePromise.then((engine) => engine.applyGlobalSettings(msg.settings)).catch(() => {});
    return undefined;
  }
  if (msg.type === 'engine-clear-cache') {
    enginePromise.then((engine) => engine.clearCache()).then(
      (r) => sendResponse({ ok: !!(r && r.ok), videos: r ? r.videos : 0 }),
      (e) => sendResponse({ ok: false, error: String(e && e.message || e) }),
    );
    return true; // answered once the clear is done
  }
  if (msg.type === 'engine-track-status') {
    enginePromise.then((engine) => engine.trackStatus(msg)).then((r) => sendResponse(r), () => sendResponse({ ready: false, where: null }));
    return true;
  }
  return undefined;
});
