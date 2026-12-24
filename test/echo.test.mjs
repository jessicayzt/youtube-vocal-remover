// Telling a tab's own settings writes from changes made elsewhere (src/shared/echo.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({});
vm.runInContext(readFileSync(new URL('../src/shared/echo.js', import.meta.url), 'utf8'), ctx);
const make = () => vm.runInContext('VRX.echo.createEchoFilter()', ctx);
const S = (semitones, extra = {}) => ({ enabled: true, vocalLevel: 0, semitones, modelId: 'inst_hq_5', quality: 'high', ...extra });

// Four quick clicks on "+" ended at +3: the echo of the first write arrived after the second
// click, was taken for a change from elsewhere, and put the panel back to +1.
test("a tab's own writes coming back are recognised, in order, however late", () => {
  const f = make();
  f.wrote(S(1)); f.wrote(S(2));
  assert.equal(f.isEcho(S(1)), true, 'the first write comes back after the second was made');
  f.wrote(S(3));
  assert.equal(f.isEcho(S(2)), true);
  assert.equal(f.isEcho(S(3)), true);
  assert.equal(f.size, 0);
});

test('a change made elsewhere is not an echo, and it stands', () => {
  const f = make();
  f.wrote(S(1));
  assert.equal(f.isEcho(S(1)), true);
  assert.equal(f.isEcho(S(5)), false, 'another tab set +5');
  f.wrote(S(2));
  assert.equal(f.isEcho(S(0, { enabled: false })), false, 'the popup switched it off before our write came back');
  assert.equal(f.size, 0, 'what we had pending is moot');
});

test('the order of the keys does not matter, and writes merged into one event are skipped over', () => {
  const f = make();
  f.wrote({ semitones: 1, enabled: true });
  assert.equal(f.isEcho({ enabled: true, semitones: 1 }), true, 'storage hands the keys back sorted');
  f.wrote(S(1)); f.wrote(S(2)); f.wrote(S(3));
  assert.equal(f.isEcho(S(3)), true, 'only the last of three arrives');
  assert.equal(f.size, 0, 'the two before it are forgotten with it');
});
