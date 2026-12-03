/**
 * Joining must not stop when the Discord tab is not the one on screen.
 *
 * Owner report: "when im not seeing the tab where the extension joins the
 * servers, it doesnt join".
 *
 * The extension already sent two CDP commands for this —
 * Emulation.setFocusEmulationEnabled and Page.setWebLifecycleState — and they
 * are both necessary: the first makes document.hasFocus() true, the second
 * stops Chrome freezing the page outright. But NEITHER touches
 * document.visibilityState, which Chrome pins to 'hidden' for any tab that is
 * not on screen, and that is the value Discord actually reads. A hidden tab
 * gets deferred renders and fewer DOM updates, so the join flow hunts for the
 * + button, the invite dialog and the Join button in a UI that has stopped
 * keeping itself current.
 *
 * There is no CDP command to override visibility, so it is patched in the
 * page. This checks the patch is installed on BOTH the live document and on
 * every future one, and — by running the shipped patch source against a fake
 * document — that it actually reports visible and silences the event.
 */
import fs from 'node:fs';

const src = fs.readFileSync('extensions/bomba-rejoin/background.js', 'utf8');

let fails = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(got)}`);
  if (!ok) { console.log(`        wanted ${JSON.stringify(want)}`); fails++; }
};

console.log();
console.log('=== the helper exists and is used on every CDP-driven tab ===');
check('keepTabAwake is defined',
      /async function keepTabAwake\(debuggee\)/.test(src), true);
const uses = (src.match(/await keepTabAwake\(debuggee\);/g) || []).length;
check('called from the join path AND the verifier path', uses, 2);
// Count CALLS, not mentions — the explanatory comment above the helper names
// both commands and must not be mistaken for a second call site.
const focusCalls = (src.match(/sendCommand\([^)]*'Emulation\.setFocusEmulationEnabled'/g) || []).length;
const lifeCalls = (src.match(/sendCommand\([^)]*'Page\.setWebLifecycleState'/g) || []).length;
check('focus emulation is sent from exactly one place', focusCalls, 1);
check('lifecycle state likewise', lifeCalls, 1);

const helper = src.slice(src.indexOf('async function keepTabAwake'),
                         src.indexOf('/** Poll `expression`'));
console.log();
console.log('=== the helper does all four things ===');
check('keeps focus', helper.includes('setFocusEmulationEnabled'), true);
check('keeps the page unfrozen', helper.includes('setWebLifecycleState'), true);
check('patches FUTURE documents (survives navigation)',
      helper.includes('Page.addScriptToEvaluateOnNewDocument'), true);
check('patches the CURRENT document too',
      helper.includes("'Runtime.evaluate'"), true);

// ── Run the shipped patch against a fake document ──────────────────────────
console.log();
console.log('=== the patch itself, executed ===');
const m = src.match(/const KEEP_VISIBLE_JS = `([\s\S]*?)`;/);
if (!m) { console.log('MISSING: KEEP_VISIBLE_JS'); process.exit(1); }

function makeDoc(realState) {
  const listeners = [];
  return {
    visibilityState: realState,
    hidden: realState === 'hidden',
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
    _listeners: listeners,
  };
}

const doc = makeDoc('hidden');
const win = { addEventListener() {} };
check('a background tab really does report hidden', doc.visibilityState, 'hidden');

new Function('document', 'window', m[1])(doc, win);

check('after the patch it reports visible', doc.visibilityState, 'visible');
check('and document.hidden is false', doc.hidden, false);
check('webkit aliases too', doc.webkitVisibilityState, 'visible');

// The event must be swallowed in the CAPTURE phase, before Discord sees it.
const vc = doc._listeners.find((l) => l.type === 'visibilitychange');
check('a visibilitychange listener was installed', !!vc, true);
check('and it listens in the capture phase', vc && vc.capture, true);
let propagated = true;
vc.fn({ stopImmediatePropagation: () => { propagated = false; } });
check('it stops the event reaching the page', propagated, false);

// Idempotent: the helper runs on every join, and re-defining a non-configurable
// property would throw and take the whole join down with it.
let threw = false;
try { new Function('document', 'window', m[1])(doc, win); }
catch { threw = true; }
check('running it twice does not throw', threw, false);
check('and it did not stack a second listener',
      doc._listeners.filter((l) => l.type === 'visibilitychange').length, 1);

console.log();
console.log('=== and the join tab is actually brought to the front ===');
// keepTabAwake makes the PAGE believe it is visible. It does not make Chrome
// schedule the renderer like a foreground tab, which is why the owner found
// that clicking the first tab by hand was what made joining start:
//   "u should click on the first tab instead of second tab so the joining
//    servers begins"
// The window holds two Discord tabs and the bot's verification tab is the one
// that ends up on screen, so the join tab must select itself.
check('the join tab selects itself',
      /chrome\.tabs\.update\(tabId, \{ active: true \}\)/.test(src), true);
const sel = src.indexOf('chrome.tabs.update(tabId, { active: true })');
const attach = src.indexOf("chrome.debugger.attach(debuggee, '1.3')", sel - 2000);
check('before the debugger drives it', sel < attach, true);
// Focusing the WINDOW would steal the desktop from whoever is using it.
check('it never focuses the window',
      /chrome\.windows\.update\([^)]*focused/.test(src), false);

console.log();
if (fails) { console.log(`${fails} FAILURE(S)`); process.exit(1); }
console.log('ALL CHECKS PASSED');
