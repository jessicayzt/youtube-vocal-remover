// Service worker: owns the offscreen document that hosts the audio engine.
// Everything else (capture, decoding, separation, playback) happens in the
// offscreen document or in the YouTube tab's content scripts.

const OFFSCREEN_URL = 'offscreen.html';
const CACHE_DB = 'vrx-cache'; // the engine's IndexedDB (see src/offscreen/cache.js)
let creating = null;

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      // WORKERS/BLOBS keep the document alive indefinitely (AUDIO_PLAYBACK alone would be
      // closed after 30 s of silence, which would drop the in-memory session cache).
      reasons: ['WORKERS', 'BLOBS'],
      justification: 'Runs the on-device vocal separation model and plays the processed audio in sync with the video.',
    }).catch((e) => {
      // Another caller may have created it in the meantime.
      if (!String(e).includes('Only a single offscreen document')) throw e;
    }).finally(() => { creating = null; });
  }
  await creating;
}

/**
 * "Clear cache" from a page's panel. It comes here rather than over the page's session port so
 * that it works whatever state that page is in (feature off, still starting, an error), and so
 * that the engine is asked to let go of what it holds in memory -- emptying the disk alone left
 * every processed video in the engine, where the next page load found it again. With no engine
 * running there is nothing in memory, and the database is simply deleted.
 */
async function clearCache() {
  if (await hasOffscreenDocument()) {
    const res = await chrome.runtime.sendMessage({ type: 'engine-clear-cache' });
    return res || { ok: false, error: 'the audio engine did not answer' };
  }
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(CACHE_DB);
    req.onsuccess = () => resolve({ ok: true, videos: 0 });
    req.onerror = () => resolve({ ok: false, error: String(req.error && req.error.message || req.error) });
    req.onblocked = () => resolve({ ok: false, error: 'the cache is in use' });
  });
}

/**
 * Does the engine already have this video's finished track? A page asks before it connects (see
 * the start gate in content.js). Only a running engine is asked: starting one to find out is the
 * very thing the page is trying to put off.
 */
async function trackStatus(msg) {
  if (!(await hasOffscreenDocument())) return { ready: false, where: null };
  const res = await chrome.runtime.sendMessage({ type: 'engine-track-status', videoId: msg.videoId, modelId: msg.modelId, quality: msg.quality });
  return res || { ready: false, where: null };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ensure-offscreen') {
    ensureOffscreenDocument().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
    return true; // async response
  }
  if (msg.type === 'close-offscreen') {
    chrome.offscreen.closeDocument().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'clear-cache') {
    clearCache().then((r) => sendResponse(r), (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
  if (msg.type === 'track-status') {
    trackStatus(msg).then((r) => sendResponse(r), () => sendResponse({ ready: false, where: null }));
    return true;
  }
});

// Helper tabs (fallback when the hidden iframe cannot play): opened muted in the background,
// tracked per opener tab so they never outlive the YouTube tab that asked for them. The record
// is kept in session storage, not in a variable: this worker is shut down after half a minute
// of idleness and started again on the next event, and a variable did not survive that -- the
// helper tab of a YouTube tab closed later was then left open.
const HELPERS_KEY = 'helperTabs'; // { [helperTabId]: openerTabId | null }
async function readHelpers() {
  try { const got = await chrome.storage.session.get(HELPERS_KEY); return got[HELPERS_KEY] || {}; } catch (e) { return {}; }
}
async function writeHelpers(map) {
  try { await chrome.storage.session.set({ [HELPERS_KEY]: map }); } catch (e) { /* ignore */ }
}
// one change at a time: two tabs closing together must not each write back a stale copy
let helperQueue = Promise.resolve();
function updateHelpers(fn) {
  const run = helperQueue.then(async () => { const map = await readHelpers(); const out = await fn(map); await writeHelpers(map); return out; });
  helperQueue = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'open-helper') {
    const opener = sender.tab;
    chrome.tabs.create({ url: msg.url, active: false, index: opener ? opener.index + 1 : undefined, windowId: opener ? opener.windowId : undefined })
      .then(async (tab) => {
        await updateHelpers((map) => { map[tab.id] = opener ? opener.id : null; });
        try { await chrome.tabs.update(tab.id, { muted: true }); } catch (e) { /* ignore */ }
        sendResponse({ ok: true, tabId: tab.id });
      }, (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'close-helper') {
    updateHelpers((map) => { delete map[msg.tabId]; }).catch(() => {});
    chrome.tabs.remove(msg.tabId).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  updateHelpers((map) => {
    if (tabId in map) { delete map[tabId]; return; } // a helper itself went away
    for (const [helperId, openerId] of Object.entries(map)) {
      if (openerId === tabId) { delete map[helperId]; chrome.tabs.remove(Number(helperId)).catch(() => {}); }
    }
  }).catch(() => {});
});

// The offscreen document has no chrome.storage of its own. Hand settings changes over so a
// session whose controller is already gone still hears that the feature was switched off.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  chrome.runtime.sendMessage({ type: 'global-settings', settings: changes.settings.newValue || {} }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get('settings').then(({ settings }) => {
    if (!settings) {
      chrome.storage.local.set({ settings: { enabled: false, vocalLevel: 0, semitones: 0, modelId: 'inst_hq_5', quality: 'high' } });
    }
  });
});
