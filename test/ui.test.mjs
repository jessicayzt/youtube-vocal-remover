// The panel (src/content/ui.js) in a stand-in DOM: what the Clear cache button shows for a click.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const UI = readFileSync(new URL('../src/content/ui.js', import.meta.url), 'utf8');

function world() {
  const all = [];
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null; this.attrs = {}; this.listeners = {};
      this.style = {}; this.className = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.value = ''; this.title = '';
      const el = this;
      this.classList = { toggle(c, on) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); if (on) set.add(c); else set.delete(c); el.className = [...set].join(' '); }, contains: (c) => el.className.split(/\s+/).includes(c) };
      all.push(this);
    }
    get isConnected() { return !!this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
    append(...cs) { for (const c of cs) this.appendChild(c); }
    insertBefore(c, ref) { c.parentNode = this; const i = this.children.indexOf(ref); if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
    click() { for (const f of this.listeners.click || []) f({ target: this }); }
  }
  const timers = [];
  const ctx = vm.createContext({
    document: { createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t) },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout() {}, console, Promise,
  });
  vm.runInContext(UI, ctx);
  const runTimers = () => { for (const t of timers.splice(0)) t.f(); };
  const byClass = (c) => all.find((e) => e.className.split(/\s+/).includes(c));
  return { ui: ctx.VRX_UI, El, byClass, runTimers, timers };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

// The report: "Clicking Clear cache didn't seem to do anything". Nothing on screen changed for a
// click that worked, a click that was dropped, or a click that failed.
test('the Clear cache button says what the click did', async () => {
  const w = world();
  let finish;
  const calls = [];
  w.ui.createPanel({ mount: new w.El('div'), models: [{ id: 'inst_hq_5', label: 'm' }], settings: { enabled: true }, on: { clearCache: () => { calls.push('clear'); return new Promise((r) => { finish = r; }); } } });
  const button = w.byClass('vrx-clear-cache');
  assert.equal(button.textContent, 'Clear cache');
  assert.match(button.title, /in memory and on disk/, 'the tooltip says what is forgotten');
  button.click();
  assert.equal(button.textContent, 'Clearing…');
  assert.equal(button.disabled, true);
  button.click(); // an impatient second click
  assert.deepEqual(calls, ['clear'], 'is not a second request');
  finish(true);
  await settle();
  assert.equal(button.textContent, 'Cache cleared');
  w.runTimers();
  assert.equal(button.textContent, 'Clear cache', 'and after a moment it is a button again');
  assert.equal(button.disabled, false);
});

test('a clear that failed is not shown as done', async () => {
  for (const outcome of [() => Promise.resolve(false), () => Promise.reject(new Error('no answer')), () => { throw new Error('boom'); }]) {
    const w = world();
    w.ui.createPanel({ mount: new w.El('div'), models: [], settings: { enabled: false }, on: { clearCache: outcome } });
    const button = w.byClass('vrx-clear-cache');
    button.click();
    await settle();
    assert.equal(button.textContent, 'Could not clear the cache');
    w.runTimers();
    assert.equal(button.textContent, 'Clear cache');
  }
});
