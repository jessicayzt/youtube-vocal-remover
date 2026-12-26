// The engine's side of the debug log (src/shared/log.js). The engine's document creates the log
// (see offscreen.js); the modules here only write to it. Where there is none -- the Node tests
// load these modules without it -- every call does nothing.

/** src: the part speaking; msg: what happened; data: small details; video: the video's id. */
export function dlog(src, msg, data, video) {
  try { const log = globalThis.VRX && globalThis.VRX.dlog; if (log) log.add(src, msg, data, video); } catch (e) { /* a log line never breaks its caller */ }
}

/** Like dlog, for something that happened at wall-clock time `t` (an event reported later by the playback thread). */
export function dlogAt(t, src, msg, data, video) {
  try { const log = globalThis.VRX && globalThis.VRX.dlog; if (log) log.addAt(t, src, msg, data, video); } catch (e) { /* as above */ }
}
