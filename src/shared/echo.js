// Telling a tab's own settings writes, as they come back through chrome.storage.onChanged, from
// changes made elsewhere (another tab, the popup). Kept separate from the DOM so it can be tested.
(function (root) {
  /** A value as text with its keys in a fixed order, so two equal objects give equal text. */
  function canonical(value) {
    if (!value || typeof value !== 'object') return JSON.stringify(value);
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = value[k];
    return JSON.stringify(out);
  }

  /**
   * A write to storage comes back to the tab that made it as a change event, later, one event
   * per write, in order. Taken for someone else's change, the echo of one click that arrived
   * after the next click put the panel back by a step, and the click after that started from
   * there: clicks were lost.
   *   wrote(value)   call for every value this tab writes
   *   isEcho(value)  call for every change event; true when it is this tab's own write coming
   *                  back (and forgets it, with any earlier ones whose events were merged away)
   */
  function createEchoFilter(limit = 32) {
    const pending = [];
    return {
      wrote(value) { pending.push(canonical(value)); if (pending.length > limit) pending.shift(); },
      isEcho(value) {
        const i = pending.indexOf(canonical(value));
        if (i < 0) { pending.length = 0; return false; } // somebody else's change: it stands, and ours before it are moot
        pending.splice(0, i + 1);
        return true;
      },
      get size() { return pending.length; },
    };
  }

  root.VRX = root.VRX || {};
  root.VRX.echo = { createEchoFilter, canonical };
})(typeof globalThis !== 'undefined' ? globalThis : self);
