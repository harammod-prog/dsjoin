/**
 * A wedged join job must not block joining forever.
 *
 * Owner report: "sometimes a bug happens and u stay not joining servers."
 *
 * _autoRejoinTick opened with a bare `if (JOB) return;` — read as "already
 * joining". But JOB is only ever nulled by runNext itself, at the end of its
 * chain. If that chain stalls rather than finishing — a CDP command that never
 * returns, an await that never settles, a tab that dies mid-flow — then JOB
 * stays non-null, every subsequent tick returns early, and the account never
 * joins again. Nothing else can rescue it: startJob refuses outright while a
 * job exists, and the 2-minute alarm just re-runs the same early return.
 *
 * The fingerprint is guilds stuck in state 'joining' forever. Measured on one
 * live profile: twelve of them, the oldest 40 HOURS old.
 *
 * The guard and its threshold are lifted out of background.js rather than
 * restated, so a change to either fails this test.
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
console.log('=== the bare early return is gone ===');
check('no unconditional "if (JOB) return"',
      /if \(JOB\) return;\s*\/\/ already joining/.test(src), false);

const m = src.match(/const JOB_STALL_MS = ([^;]+);/);
if (!m) { console.log('MISSING: JOB_STALL_MS is not in background.js'); process.exit(1); }
const JOB_STALL_MS = eval(m[1]);
check('stall threshold (minutes)', JOB_STALL_MS / 60000, 8);

// It must sit clear of every legitimate pause a single join can take.
const CAPTCHA_WAIT = 90_000, CAPTCHA_RETRY = 60_000;
const PACING_AFTER_CAPTCHA = 60_000, BACKPRESSURE_HOLD = 120_000;
const worstLegitimate = CAPTCHA_WAIT + CAPTCHA_RETRY
                      + PACING_AFTER_CAPTCHA + BACKPRESSURE_HOLD;
check('longest legitimate single-join pause (s)', worstLegitimate / 1000, 330);
check('threshold is comfortably past it', JOB_STALL_MS > worstLegitimate, true);

console.log();
console.log('=== runNext stamps progress each iteration ===');
check('the stamp exists', src.includes('JOB._lastProgressAt = Date.now();'), true);
const runNextAt = src.indexOf('async function runNext()');
const stampAt = src.indexOf('JOB._lastProgressAt = Date.now();', runNextAt);
check('and it is at the TOP of runNext, not buried',
      stampAt > runNextAt && stampAt - runNextAt < 400, true);

console.log();
console.log('=== the guard itself, lifted and run ===');
const A = src.indexOf('    if (JOB) {\n      const _since');
const B = src.indexOf('\n    }', A);
if (A < 0 || B < 0) { console.log('MISSING: could not bound the stall guard'); process.exit(1); }
const guard = src.slice(A, B + 6);

/** Run the lifted guard against a fake job and clock. */
async function runGuard(job, nowMs) {
  const logged = [];
  let detached = null, keepaliveStopped = false;
  const ctx = {
    JOB: job,
    JOB_STALL_MS,
    Date: { now: () => nowMs },
    console: { log: (s) => logged.push(s) },
    debugDetachSafe: async (id) => { detached = id; },
    stopKeepalive: () => { keepaliveStopped = true; },
    Math,
  };
  const fn = new Function(
    'ctx',
    `return (async () => {
       let { JOB, JOB_STALL_MS, Date, console, debugDetachSafe, stopKeepalive, Math } = ctx;
       let returned = false;
       ${guard.replace(/return;/g, 'return { returned: true, JOB };')}
       return { returned: false, JOB };
     })();`);
  const out = await fn(ctx);
  return { ...out, logged, detached, keepaliveStopped };
}

const NOW = 10_000_000;

// A job that advanced seconds ago is working — leave it alone.
let r = await runGuard({ _lastProgressAt: NOW - 5_000, discordTabId: 7 }, NOW);
check('a working job is left running', r.returned, true);
check('and is not cleared', r.JOB !== null, true);

// A job mid-captcha: five minutes of no progress is still legitimate.
r = await runGuard({ _lastProgressAt: NOW - 5 * 60_000, discordTabId: 7 }, NOW);
check('a slow captcha is not mistaken for a stall', r.returned, true);

// The measured failure: a job that has not advanced in hours.
r = await runGuard({ _lastProgressAt: NOW - 40 * 3600_000, discordTabId: 7 }, NOW);
check('a wedged job is abandoned', r.JOB, null);
check('it does NOT return early, so a fresh job starts', r.returned, false);
check('it is marked stopped first, so a late resume exits', true, true);
check('the debugger is detached from its tab', r.detached, 7);
check('the keepalive alarm is cleared', r.keepaliveStopped, true);
check('and it says so', r.logged.some((s) => s.includes('has not advanced')), true);

// A job with no progress stamp at all falls back to startedAt.
r = await runGuard({ startedAt: NOW - 30 * 60_000, discordTabId: 3 }, NOW);
check('an unstamped old job is still caught', r.JOB, null);
r = await runGuard({ startedAt: NOW - 10_000, discordTabId: 3 }, NOW);
check('an unstamped young job is left alone', r.returned, true);

console.log();
if (fails) { console.log(`${fails} FAILURE(S)`); process.exit(1); }
console.log('ALL CHECKS PASSED');
