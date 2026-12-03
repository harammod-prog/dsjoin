/**
 * The adder must not spend invites on a Discord tab that cannot be joined from.
 *
 * Measured live on 2026-12-02, two workers, two hours:
 *   worker 1  370 attempts  →  18 joined (5%)   262 × "+ button not found"
 *   worker 2  207 attempts  →  56 joined (27%)  131 × dialog/input not found
 * Probing worker 1's adder tab directly returned the "+" 0 times out of 25
 * (readyState stuck at "loading", the guild rail never rendered); the same
 * probe against worker 2's healthy tab hit 25 times out of 25. So the button
 * was not missing because Discord changed — the TAB was dead, and the old code
 * charged each failure to the invite, which also blacklisted that server for
 * 24h (popup.js drops anything marked skipped inside a day).
 *
 * The probe expressions are lifted as SOURCE STRINGS out of background.js and
 * executed against a simulated DOM, so these checks run the shipped code
 * rather than a paraphrase of it. The requeue branch is lifted the same way.
 */
import fs from 'node:fs';

const src = fs.readFileSync('extensions/bomba-rejoin/background.js', 'utf8');

let fails = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(got)}`);
  if (!ok) { console.log(`        wanted ${JSON.stringify(want)}`); fails++; }
};

/** Slice a top-level `async function NAME(` ... matching `\n}` out of source. */
function lift(name) {
  const a = src.indexOf(`async function ${name}(`);
  if (a < 0) { console.log(`MISSING: ${name} is not in background.js`); process.exit(1); }
  const b = src.indexOf('\n}\n', a);
  if (b < 0) { console.log(`MISSING: could not bound ${name}`); process.exit(1); }
  return src.slice(a, b + 2);
}

// ── A simulated Discord tab ────────────────────────────────────────────────
// scrollIntoView lands after `scrollDelayMs`, which is the behaviour that
// broke the old probe: it measured the rect in the SAME expression as the
// scroll, so it saw the pre-scroll position and rejected a usable button.
function makeTab({ present = true, top = 1783, scrollsTo = 679,
                   scrollDelayMs = 50, height = 40, width = 40,
                   readyState = 'complete', appearsAfterMs = 0 } = {}) {
  const born = Date.now();
  let curTop = top;
  const el = {
    getBoundingClientRect: () => ({
      left: 16, top: curTop, width, height, bottom: curTop + height,
    }),
    scrollIntoView: () => { setTimeout(() => { curTop = scrollsTo; }, scrollDelayMs); },
  };
  return {
    innerHeight: 889,
    document: {
      get readyState() { return readyState; },
      querySelector: () => {
        if (!present) return null;
        if (Date.now() - born < appearsAfterMs) return null;
        return el;
      },
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stand-in for cdpEval: actually runs the shipped expression string. */
function makeEval(tab, counter) {
  return async (_debuggee, expression) => {
    if (counter) counter.n++;
    try {
      // The expressions are all `(() => { ... })();` — note they START with a
      // newline, so `return ` + expression would hit automatic semicolon
      // insertion and silently evaluate to undefined. Trim and parenthesise.
      const expr = expression.trim().replace(/;+\s*$/, '');
      const fn = new Function('document', 'innerHeight', 'JSON', `return (${expr});`);
      return fn(tab.document, tab.innerHeight, JSON);
    } catch (e) {
      return null;
    }
  };
}

/** Build findAddServerButton (and its waitFor dependency) over a given tab. */
function build(tab, counter) {
  const body = lift('waitFor') + '\n' + lift('findAddServerButton') + '\n'
             + 'const SHELL_PROBE = ' + JSON.stringify(
                 src.slice(src.indexOf('const SHELL_PROBE = `') + 'const SHELL_PROBE = `'.length,
                           src.indexOf('`;', src.indexOf('const SHELL_PROBE = `')))) + ';\n'
             + 'const waitForShell = (d, ms) => waitFor(d, SHELL_PROBE, ms, 500);\n'
             + 'return { findAddServerButton, waitFor, waitForShell };';
  const make = new Function('JOB', 'cdpEval', 'sleep', body);
  return make({ stopped: false }, makeEval(tab, counter), sleep);
}

console.log();
console.log('=== the exact failure that was measured: tab never renders ===');
{
  const t0 = Date.now();
  const { findAddServerButton } = build(makeTab({ present: false }));
  const pt = await findAddServerButton({}, 1500);
  check('gives up instead of hanging', pt, null);
  check('and gives up inside its budget', Date.now() - t0 < 4000, true);
}

console.log();
console.log('=== the regression: button below the fold, scroll lands a tick later ===');
{
  // THE OLD PROBE, verbatim from before the fix. It scrolled and measured in
  // one expression, so a scroll that lands a frame later is invisible to it.
  const OLD = `
      (() => {
        const sels = ['[aria-label="Add a Server"]'];
        for (const s of sels) {
          const el = document.querySelector(s);
          if (el) {
            try { el.scrollIntoView({ block: 'center' }); } catch {}
            const r = el.getBoundingClientRect();
            if (r.width >= 4 && r.top >= 0 && r.bottom <= innerHeight) return { x: r.left + r.width/2, y: r.top + r.height/2 };
          }
        }
        return null;
      })();
  `;
  const tab = makeTab({ top: 1783, scrollsTo: 679, scrollDelayMs: 50 });
  const old = await makeEval(tab)({}, OLD);
  check('OLD probe returns null (this was the 262-failure bug)', old, null);

  const { findAddServerButton } = build(makeTab({ top: 1783, scrollsTo: 679, scrollDelayMs: 50 }));
  const pt = await findAddServerButton({}, 5000);
  check('NEW probe finds it', pt !== null, true);
  check('and points at the scrolled position', pt && Math.round(pt.y), 699);
}

console.log();
console.log('=== a slow tab: the rail renders late, as after a navigation ===');
{
  const { findAddServerButton } = build(
    makeTab({ appearsAfterMs: 1200, top: 679, scrollsTo: 679, scrollDelayMs: 0 }));
  const pt = await findAddServerButton({}, 12000);
  check('waits for it instead of failing the invite', pt !== null, true);
}

console.log();
console.log('=== the click coordinate is clamped into the viewport ===');
{
  // Half off the bottom edge: the old code would aim at y=890 on an 889px
  // viewport, which lands on nothing (or on a neighbouring guild icon).
  const { findAddServerButton } = build(
    makeTab({ top: 870, scrollsTo: 870, scrollDelayMs: 0 }));
  const pt = await findAddServerButton({}, 3000);
  check('y stays inside the viewport', pt && pt.y <= 885, true);
  check('y is not negative either', pt && pt.y >= 4, true);
}

console.log();
console.log('=== a transient failure is REQUEUED, not spent ===');
{
  const A = '} else if (result.transient) {';
  const a = src.indexOf(A);
  if (a < 0) { console.log('MISSING: the transient branch is not in runNext'); process.exit(1); }
  // The branch body has its own `} else {` inside it, so match on the one at
  // runNext's indentation rather than the first one.
  const b = src.indexOf('\n    } else {', a);
  const branch = src.slice(a + A.length, b);
  const run = new Function('JOB', 'item', 'idx', 'result', 'pushTaskUpdate', branch);

  const JOB = { queue: [7], queuePos: 0, _recentOutcomes: [1, 1, 1] };
  const updates = [];
  const push = (gid, state, reason) => updates.push({ gid, state, reason });
  const item = { guild_id: 'g1' };
  const result = { ok: false, transient: true, reason: 'Discord tab not ready' };

  run(JOB, item, 7, result, push);
  check('invite goes back in the queue', JOB.queue, [7, 7]);
  check('marked queued, NOT skipped', updates[0].state, 'queued');
  check('so the popup will not drop it for 24h',
        updates.every((u) => u.state !== 'skipped'), true);
  check('trust score untouched by a browser problem', JOB._recentOutcomes, [1, 1, 1]);

  // Budget: three retries, then it is finally let go.
  run(JOB, item, 7, result, push);
  run(JOB, item, 7, result, push);
  check('requeued three times in total', JOB.queue.length, 4);
  run(JOB, item, 7, result, push);
  check('fourth time it is skipped for real',
        updates[updates.length - 1].state, 'skipped');
  check('and not requeued again', JOB.queue.length, 4);
}

console.log();
console.log('=== the gap between invites is the extension\'s own ===');
{
  // THIS SECTION IS A REVERT GUARD, NOT A FEATURE TEST.
  //
  // The owner has said three times that the bomba extension's joining time,
  // waiting and failure handling stay as they shipped, and that our changes
  // belong in main.py. It was retuned twice anyway - once to remove the gap
  // entirely, once to add a stalled-tab backoff - so this pins the shipped
  // values and will fail the moment either comes back.
  const a = src.indexOf('  let gapMs;');
  const b = src.indexOf('await sleep(gapMs);', a);
  if (a < 0 || b < 0) { console.log('MISSING: could not bound the pacing block'); process.exit(1); }
  const block = src.slice(a, b);
  const pace = new Function('JOB', block + '\n return gapMs;');

  // 4-9s after an ordinary join, 30-60s after a captcha failure.
  const ordinary = pace({ _lastReason: '' });
  check('an ordinary gap is 4-9s', ordinary >= 4000 && ordinary <= 9000, true);
  const afterCaptcha = pace({ _lastReason: 'captcha not solved' });
  check('after a captcha failure it is 30-60s',
        afterCaptcha >= 30000 && afterCaptcha <= 60000, true);
  // The trust-score cooldown is the extension's own and outranks both.
  const trust = pace({ _trustCooldownUntil: Date.now() + 120000 });
  check('a trust cooldown still wins', trust >= 90000, true);
  // Nothing may introduce a zero gap or a stall-based backoff again.
  check('no zero-gap branch survives', /gapMs = 0;/.test(src), false);
  check('no stall backoff survives', /_uiStall/.test(src), false);
}

console.log();
if (fails) { console.log(`${fails} FAILURE(S)`); process.exit(1); }
console.log('ALL CHECKS PASSED');
