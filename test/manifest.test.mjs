// The helper's first stage lives on YouTube's cookieless embed domain; the scripts must reach it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const HOSTS = ['https://www.youtube.com/*', 'https://www.youtube-nocookie.com/*'];

test('both YouTube hosts are permitted and get every content script', () => {
  for (const host of HOSTS) {
    assert.ok(manifest.host_permissions.includes(host), host + ' in host_permissions');
    for (const cs of manifest.content_scripts) assert.ok(cs.matches.includes(host), host + ' in ' + cs.js.join(','));
  }
  assert.equal(manifest.name, 'YouTube Vocal Remover');
});

// The session for the video being left ends the moment a navigation begins: within the same
// second YouTube may start the next video in the same element, and a session still attached would
// take its clock from the new video and play the old one's audio over it.
test('the controller ends the session as soon as a navigation starts', () => {
  assert.match(content, /addEventListener\('yt-navigate-start'[^\n]*stopSession\(\)/);
  assert.match(content, /const mainVideo = \(\) => document\.querySelector\('#movie_player video\.html5-main-video'\)/, 'the marked main element is preferred, not document order');
});

// When every kind of helper has failed, wanting one still restarted the ladder on the next
// heartbeat, opening and closing a background tab every couple of minutes.
test('the controller stops asking for a helper once every kind has failed, and retries much later', () => {
  const fail = content.slice(content.indexOf('function failHelper('), content.indexOf('function removeHelper('));
  assert.match(fail, /S\.helperWanted = false; S\.helperRetryAt = Date\.now\(\) \+ HELPER_RETRY_MS;/);
  assert.match(content, /HELPER_RETRY_MS = 5 \* 60 \* 1000/);
  assert.match(content, /Date\.now\(\) >= S\.helperRetryAt[^\n]*wantHelper\(\)/, 'and the heartbeat retries once the wait is over');
});

test('connecting to the engine cannot hang forever', () => {
  const fn = content.slice(content.indexOf('async function connectEngine('), content.indexOf('// Timer-free task scheduling'));
  assert.match(fn, /Promise\.race\(/);
  assert.match(fn, /CONNECT_TIMEOUT_MS/);
});

test('the watched page guards its quality preference against the helper and repairs an old 144p one', () => {
  assert.match(content, /window\.addEventListener\('storage'/, 'watches same-origin writes to the preference');
  assert.match(content, /QUALITY_KEY = 'yt-player-quality'/);
  assert.match(content, /async function repairQualityPreference\(\)/);
  assert.match(content, /repairQualityPreference\(\);/, 'and runs the one-time repair at start');
  // the detector matches the stored shape, which is JSON inside JSON (escaped quotes)
  const re = /quality\\?":\s*\\?"?144\b/;
  assert.ok(re.test('{"data":"{\\"quality\\":144,\\"previousQuality\\":1080}","expiration":1}'), 'escaped form');
  assert.ok(re.test('{"quality":144}'), 'plain form');
  assert.ok(!re.test('{"data":"{\\"quality\\":1440}"}'), 'not 1440p');
  assert.ok(!re.test('{"data":"{\\"quality\\":1080,\\"previousQuality\\":144}"}'), 'not a previous quality of 144');
});

// Delegating the page's autoplay permission let the hidden helper -- and any frame nested in it,
// such as an ad's -- play with sound. Without it, muted playback still works and an attempt to
// unmute is paused by Chrome instead of heard.
test('the helper iframe is not given the page\'s permission to autoplay with sound', () => {
  const start = content.slice(content.indexOf('function startHelper('), content.indexOf('async function startHelperTab('));
  assert.doesNotMatch(start.replace(/\/\/[^\n]*/g, ''), /\.allow\s*=/);
});

test('the heartbeat reports a play state the events missed', () => {
  const hb = content.slice(content.indexOf('function heartbeat()'), content.indexOf('function detachVideo()'));
  assert.match(hb, /if \(playing !== S\.lastSentPlaying\) sendSync\('state'\);/);
  assert.match(content, /S\.lastSentPlaying = isPlaying\(v\) && !S\.adShowing;/);
});

test('the helper tries the cookieless embed before anything signed in', () => {
  assert.match(content, /HELPER_STAGES = \['embed-nocookie', 'embed-iframe', 'watch-iframe', 'watch-tab'\]/);
  assert.match(content, /www\.youtube-nocookie\.com/);
});

// ---------------------------------------------------------------- 0.1.5: what the page asks of the engine, and how
const background = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');
const stripComments = (src) => src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

// "Clear cache" over the session's port needed a running session and reached the disk only.
test('Clear cache goes through the service worker, and the page starts its session over', () => {
  const code = stripComments(content);
  assert.match(code, /chrome\.runtime\.sendMessage\(\{ type: 'clear-cache' \}\)/);
  assert.doesNotMatch(code, /sendToEngine\(\{ type: 'clear-cache' \}\)/, 'not over the port');
  assert.match(code, /case 'cache-cleared':\s*(?:say\([^\n]*\);\s*)?if \(S\.sessionActive\) restartSession\(/, 'a page told so by the engine starts over, every time it is told');
  // A second clear moments after the first drops the session the first one's restart had just
  // made. A "restarted a moment ago" guard ignored the engine saying so, and the tab was left on
  // a session that no longer existed.
  assert.doesNotMatch(code, /lastRestartAt/);
  assert.match(code, /const portAtClick = S\.port;/);
  assert.match(code, /if \(S\.sessionActive && S\.port === portAtClick\) restartSession\(/, 'and by itself only if it is still on the connection it had at the click');
  assert.match(code, /port\.onMessage\.addListener\(\(m\) => \{ if \(S\.port === port\) handleEngineMessage\(m\); \}\);/, 'what an abandoned connection still delivers is ignored');
  assert.match(background, /msg\.type === 'clear-cache'/);
  assert.match(background, /engine-clear-cache/);
});

test('every position report says whether the page is silenced for the engine', () => {
  const sync = content.slice(content.indexOf('function sendSync('), content.indexOf('function attachVideo('));
  assert.match(sync, /takeover: pageSilenced\(\)/);
  assert.match(content, /const pageSilenced = \(\) => S\.takeover && S\.pageTakeover;/, 'silent for the engine only when asked for and confirmed');
  assert.match(content, /if \(m\.t === 'vol'\) \{\s*if \(!freshReport\(m\)\) return;[\s\S]{0,300}?S\.pageTakeover = !!m\.takeover;/, "taken from the page-world hook's report, each once");
  assert.match(content, /document\.addEventListener\('vrx-hook-report'/, 'which also arrives as a DOM event, inside the task that silenced the page');
  assert.match(content, /cmdHookNow\(\{ t: 'takeover', on \}\)/, 'and the command goes the same way');
});

// The engine repeats its request when the page is not in the state it was told. Dropped in the
// page as "already asked for", the repeat never reached the hook, and the engine waited for a
// confirmation that could not come.
test('a repeated takeover request reaches the hook unless it is already in effect', () => {
  const fn = content.slice(content.indexOf('  function setTakeover(on) {'), content.indexOf('// ---------------------------------------------------------------- hidden helper player'));
  assert.match(fn, /if \(S\.takeover === on && S\.pageTakeover === on\) return;/);
  assert.doesNotMatch(stripComments(fn), /if \(S\.takeover === on\) return;/);
});

test('a page displaced by another tab on the same video says so and offers Retry', () => {
  assert.match(stripComments(content), /case 'displaced':\s*(?:say\([^\n]*\);\s*)?failSession\(/);
});

// The wait for eight seconds of buffer let the original play on after every reload of a track
// the engine already held; the panel's mount point could add seconds more.
test('a finished track the engine already holds does not wait for the player to buffer, nor for the panel', () => {
  const start = content.slice(content.indexOf('async function startSession()'), content.indexOf('function teardownSession()'));
  assert.match(start, /const held = await trackHeld\(videoId\);/);
  assert.match(start, /held === 'memory' \? ENGINE_MIN_BUFFER_HELD_SECONDS/);
  assert.match(content, /ENGINE_MIN_BUFFER_HELD_SECONDS = 0\.5;/);
  assert.doesNotMatch(stripComments(content), /await mountUI\(\)/, 'the session does not wait for the panel to mount');
  assert.match(background, /msg\.type === 'track-status'/);
});

test('a navigation that ends where it began starts the session again', () => {
  assert.match(content, /addEventListener\('yt-navigate-start'[^\n]*S\.navStoppedAt = Date\.now\(\)/);
  assert.match(content, /if \(S\.navStoppedAt && S\.settings\.enabled && !S\.sessionActive && currentVideoId\(\) && \(navigationFinished \|\| Date\.now\(\) - S\.navStoppedAt > 5000\)\) \{ say\([^\n]*\); startSession\(\); \}/);
});

test("the helper's events travel in the same queue as its audio, so 'ended' cannot overtake the last segments", () => {
  const helper = content.slice(content.indexOf('if (isOurEmbed) {'), content.indexOf('// ================================================================ controller role'));
  assert.match(helper, /m\.t === 'embed'\) \{ const \{ t, buf, \.\.\.rest \} = m; relayQueue\.control\(\{ type: 'embed', \.\.\.rest \}\); \}/);
});

test('the scripts the page script depends on are loaded before it', () => {
  const iso = manifest.content_scripts.find((cs) => cs.js.includes('src/content/content.js'));
  for (const dep of ['src/shared/ranges.js', 'src/shared/gate.js', 'src/shared/echo.js', 'src/shared/log.js', 'src/shared/base64.js', 'src/content/ui.js']) {
    assert.ok(iso.js.includes(dep), dep + ' is listed');
    assert.ok(iso.js.indexOf(dep) < iso.js.indexOf('src/content/content.js'), dep + ' comes first');
  }
  assert.match(content, /globalThis\.VRX\.echo\.createEchoFilter\(\)/);
});

test('the debug log is loaded wherever it is used, and the popup can hand it over', () => {
  const offscreen = readFileSync(new URL('../offscreen.html', import.meta.url), 'utf8');
  const popup = readFileSync(new URL('../popup.html', import.meta.url), 'utf8');
  assert.ok(offscreen.indexOf('src/shared/log.js') > 0 && offscreen.indexOf('src/shared/log.js') < offscreen.indexOf('src/offscreen/offscreen.js'), 'the engine page loads it before the engine');
  assert.ok(popup.indexOf('src/shared/log.js') > 0 && popup.indexOf('src/shared/log.js') < popup.indexOf('"popup.js"'), 'the popup loads it before its script');
  assert.match(popup, /id="copy-log"/);
  assert.match(popup, /id="save-log"/);
  const popupJs = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
  assert.match(popupJs, /type: 'engine-debug-log'/, 'the popup asks the engine');
  assert.match(popupJs, /type: 'page-debug-log'/, 'and the tab it is opened on');
  // the page passes its lines to the engine, and answers the popup itself
  assert.match(content, /port\.postMessage\(\{ type: 'log', entries: batch \}\)/);
  assert.match(content, /msg\.type !== 'page-debug-log'/);
  // no new permission was needed for any of it
  assert.deepEqual(manifest.permissions, ['offscreen', 'storage']);
});

test('the background fetch starts with the way that works, and a pause does not restart its wait', () => {
  const code = stripComments(content);
  assert.match(code, /S\.helperLadder = globalThis\.VRX\.gate\.helperOrder\(HELPER_STAGES, \{ videoId: globalThis\.VRX\.gate\.helperVideoTag\(S\.videoId\), worked: S\.helperWorked, hint: S\.helperHint \}\)/);
  assert.doesNotMatch(code, /helperHintAfter\([^)]*videoId: S\.videoId/, 'what is kept across page loads names the video by a tag, not by its id');
  assert.match(code, /const kind = S\.helperLadder\[stage\];/);
  assert.match(code, /globalThis\.VRX\.gate\.helperHintAfter\(HELPER_STAGES, S\.helperHint,/);
  assert.match(code, /chrome\.storage\.local\.get\(\['settings', 'helperHint'\]\)/, 'what was learnt is read back with the settings');
  const check = code.slice(code.indexOf('function checkHelper()'), code.indexOf('function helperDelivers()'));
  assert.match(check, /if \(S\.helperThrottled\) return;/, 'paused at our request: that time is not counted');
  assert.doesNotMatch(check, /h\.started = now/, 'and the wait is not started over');
  assert.match(check, /globalThis\.VRX\.gate\.helperVerdict\(h\)/);
  // the engine says when the helper's audio (not merely a sign of life) arrives; that is what is remembered
  assert.match(code, /case 'embed-progress':[^\n]*if \(m\.audio\) helperDelivers\(\);/);
});
