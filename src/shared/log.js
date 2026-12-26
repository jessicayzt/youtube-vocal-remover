// The extension's debug log: a short in-memory record of what each part did and when, kept for
// troubleshooting. Loaded as a classic script wherever it is used (page scripts, the engine's
// document, the popup). Nothing recorded here leaves the browser by itself: the popup's "Copy
// debug log" and "Save debug log" hand it to the person, who decides what to do with it. It
// holds no audio: event names, timings, counts, settings, video ids and the status texts the
// panel shows.
(function () {
  const root = typeof globalThis !== 'undefined' ? globalThis : self;
  const VRX = root.VRX = root.VRX || {};

  const MAX_ENTRIES = 4000;
  const MAX_TEXT = 400;

  const clip = (s, n) => { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  /** A small, flat, JSON-safe copy of an entry's details. */
  function tidy(d) {
    if (d == null) return undefined;
    if (typeof d !== 'object') return { value: typeof d === 'string' ? clip(d, MAX_TEXT) : d };
    const out = {};
    let n = 0;
    for (const k of Object.keys(d)) {
      let v = d[k];
      if (v === undefined || typeof v === 'function') continue;
      if (n++ >= 24) break;
      if (typeof v === 'number') v = Number.isFinite(v) ? Math.round(v * 1000) / 1000 : String(v);
      else if (typeof v === 'string') v = clip(v, MAX_TEXT);
      else if (v instanceof Error) v = clip(v.message || String(v), MAX_TEXT);
      else if (v && typeof v === 'object') { try { v = clip(JSON.stringify(v), MAX_TEXT); } catch (e) { v = '[object]'; } }
      out[k] = v;
    }
    return n ? out : undefined;
  }

  /**
   * origin: a short tag unique to the context that records (the engine, one page, one run of
   *         the service worker); with the entry's number it identifies the entry everywhere.
   * mirror: called with each new entry (the context's own console).
   * sink:   called with each new entry (a page passes its entries on to the engine, whose log
   *         outlives the page's reloads).
   */
  function createLog({ origin = 'x', max = MAX_ENTRIES, mirror = null, sink = null } = {}) {
    const entries = [];
    let seq = 0;
    const push = (e) => { entries.push(e); if (entries.length > max) entries.splice(0, entries.length - max); };
    const log = {
      origin,
      /** src: the part speaking ('page', 'session', 'worklet', ...); msg: what happened; data: small details; video: its id. */
      add(src, msg, data, video) { return log.addAt(Date.now(), src, msg, data, video); },
      addAt(t, src, msg, data, video) {
        let e = null;
        try {
          e = { t: Number.isFinite(t) ? Math.round(t) : Date.now(), o: origin, n: ++seq, s: clip(src, 16), m: clip(msg, MAX_TEXT) };
          const d = tidy(data);
          if (d) e.d = d;
          if (video) e.v = clip(video, 16);
          push(e);
          if (mirror) mirror(e);
          if (sink) sink(e);
        } catch (err) { /* a log line must never break what it describes */ }
        return e;
      },
      /** Entries recorded in another context, kept alongside this log's own. */
      ingest(list) {
        if (!Array.isArray(list)) return 0;
        let n = 0;
        for (const e of list) {
          if (!e || typeof e !== 'object' || !Number.isFinite(e.t) || typeof e.m !== 'string') continue;
          const copy = { t: Math.round(e.t), o: clip(e.o == null ? '?' : e.o, 12), n: Number(e.n) || 0, s: clip(e.s == null ? '?' : e.s, 16), m: clip(e.m, MAX_TEXT) };
          const d = e.d && typeof e.d === 'object' ? tidy(e.d) : undefined;
          if (d) copy.d = d;
          if (e.v) copy.v = clip(e.v, 16);
          push(copy);
          n++;
        }
        return n;
      },
      entries() { return entries.slice(); },
      get size() { return entries.length; },
      clear() { entries.length = 0; },
    };
    return log;
  }

  /** Several lists as one, in time order, each entry once (a page's entries also sit in the engine's log). */
  function merge(...lists) {
    const seen = new Set(), out = [];
    for (const list of lists) {
      for (const e of list || []) {
        if (!e || !Number.isFinite(e.t)) continue;
        const id = e.o + '#' + e.n;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(e);
      }
    }
    return out.sort((a, b) => a.t - b.t || (a.o === b.o ? a.n - b.n : 0));
  }

  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const clock = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`; };
  const stamp = (t) => {
    const d = new Date(t), off = -d.getTimezoneOffset(), a = Math.abs(off);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} (UTC${off < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)})`;
  };
  const formatData = (d) => Object.keys(d).map((k) => `${k}=${typeof d[k] === 'string' && (d[k] === '' || /[\s=]/.test(d[k])) ? JSON.stringify(d[k]) : d[k]}`).join(' ');

  /** "12:34:56.789 session  [videoId] what happened  key=value key=value" */
  function formatEntry(e) {
    return `${clock(e.t)} ${String(e.s).padEnd(8)} ${e.v ? '[' + e.v + '] ' : ''}${e.m}${e.d ? '  ' + formatData(e.d) : ''}`;
  }

  /** The whole log as text: `header` lines first (each marked with #), then one line per entry. */
  function format(entries, header = []) {
    const lines = header.map((h) => '# ' + h);
    for (const e of entries) lines.push(formatEntry(e));
    return lines.join('\n') + '\n';
  }

  /**
   * The text the popup hands over: a header saying what state everything is in, then every line.
   *   engine: the engine's answer ({ entries, info }), or null when no engine is running
   *   page:   the answer of the tab the popup is opened on ({ entries, info }), or null
   */
  function report({ engine = null, page = null, settings = null, version = '?', now = Date.now(), browser = null } = {}) {
    const kv = (o) => (o && typeof o === 'object' ? formatData(tidy(o) || {}) : String(o));
    const head = ['YouTube Vocal Remover debug log', 'saved: ' + stamp(now), 'extension: ' + version];
    if (browser) head.push('browser: ' + browser);
    if (settings) head.push('settings: ' + kv(settings));
    const info = engine && engine.info;
    if (!engine) head.push('engine: not running (nothing has used it since the browser or the extension last started)');
    else if (info && info.failed) head.push('engine: failed to start: ' + info.failed);
    else if (info) {
      head.push('engine: running' + (info.version && info.version !== version ? ' (version ' + info.version + ')' : ''));
      head.push('machine: ' + kv({ threads: info.threads, webgpu: info.webgpu }));
      if (info.audio) head.push('audio output: ' + kv(info.audio));
      if (info.separator) head.push('separation: ' + kv(info.separator));
      head.push('videos held in memory: ' + (info.sessions || []).length + (info.active ? ' (the audio output is with ' + info.active + ')' : ''));
      for (const s of info.sessions || []) {
        const { videoId, settings: st, ...rest } = s;
        head.push('video ' + videoId + ': ' + kv(rest));
        if (st) head.push('video ' + videoId + ' settings: ' + kv(st));
      }
    }
    if (page && page.info) {
      const { panel, video, ...rest } = page.info;
      head.push('this tab: ' + kv(rest));
      if (panel) head.push('this tab, panel: ' + kv(panel));
      if (video) head.push('this tab, video: ' + kv(video));
    } else head.push('this tab: no answer from a YouTube page script (not a YouTube tab, or it was loaded before the extension was)');
    const entries = merge(engine && engine.entries, page && page.entries);
    head.push('lines: ' + entries.length + (entries.length ? ', from ' + clock(entries[0].t) + ' to ' + clock(entries[entries.length - 1].t) : ''));
    return { text: format(entries, head), lines: entries.length };
  }

  VRX.log = { createLog, merge, format, formatEntry, formatData, stamp, report, MAX_ENTRIES };
})();
