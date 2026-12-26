(async () => {
  const el = document.getElementById('status');
  try {
    const { settings } = await chrome.storage.local.get('settings');
    const s = settings || {};
    el.textContent = `Currently ${s.enabled ? 'ON' : 'off'} · vocals ${Math.round((s.vocalLevel ?? 0) * 100)}% · transpose ${s.semitones > 0 ? '+' : ''}${s.semitones ?? 0} · model ${s.modelId || 'default'} · quality ${s.quality || 'high'}`;
  } catch (e) { el.textContent = ''; }
})();

// "Copy debug log" / "Save debug log": what the extension did lately, as text, for troubleshooting
// (see src/shared/log.js). The engine holds the log -- pages pass their lines on to it -- and the
// tab this popup is opened on is asked for its own too, which covers a page that never connected
// to the engine (the feature switched off). Nothing is sent anywhere: the text goes to the
// clipboard or to a file, and the person decides what to do with it.
(() => {
  const LOG = globalThis.VRX.log;
  const status = (text) => { document.getElementById('log-status').textContent = text; };
  const soon = (promise, ms) => Promise.race([Promise.resolve(promise).catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

  async function collect() {
    const engine = await soon(chrome.runtime.sendMessage({ type: 'engine-debug-log' }), 4000);
    let page = null;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id != null) page = await soon(chrome.tabs.sendMessage(tab.id, { type: 'page-debug-log' }, { frameId: 0 }), 2000);
    } catch (e) { /* not a page of ours */ }
    let settings = null;
    try { settings = (await chrome.storage.local.get('settings')).settings || null; } catch (e) { /* ignore */ }
    return LOG.report({ engine: engine && engine.ok ? engine : null, page: page && page.ok ? page : null, settings, version: chrome.runtime.getManifest().version, now: Date.now(), browser: navigator.userAgent });
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* try the older way */ }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch (e) { return false; }
  }

  const two = (n) => String(n).padStart(2, '0');
  const fileStamp = (d) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;

  document.getElementById('copy-log').addEventListener('click', async () => {
    status('Collecting…');
    try {
      const r = await collect();
      status((await copy(r.text)) ? `Copied ${r.lines} lines to the clipboard.` : 'Could not copy to the clipboard. Use "Save debug log" instead.');
    } catch (e) { status('Could not collect the log: ' + String(e && e.message || e)); }
  });

  document.getElementById('save-log').addEventListener('click', async () => {
    status('Collecting…');
    try {
      const r = await collect();
      const url = URL.createObjectURL(new Blob([r.text], { type: 'text/plain' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'youtube-vocal-remover-log-' + fileStamp(new Date()) + '.txt';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      status(`Saved ${r.lines} lines to your downloads folder.`);
    } catch (e) { status('Could not save the log: ' + String(e && e.message || e)); }
  });
})();
