/**
 * The adder's queue-backpressure hold must be BOUNDED.
 *
 * The bug: the hold looped until the verify queue drained, with no time limit.
 * That assumes the verifier is always making progress. It is not - when every
 * unverified server has been tried recently the bot sits out a 30-minute retry
 * cooldown, during which the queue cannot shrink at all. The adder then waited
 * for a drain that could not happen and the account stopped joining entirely,
 * far below the guild cap, with hundreds of invites left.
 *
 * The hold logic is lifted out of background.js by source slicing and run
 * against a fake clock and a scripted queue, so this exercises the shipped
 * code rather than a restatement of it.
 */
import fs from 'node:fs';

const src = fs.readFileSync('extensions/bomba-rejoin/background.js', 'utf8');

const START = 'const HOLD_MAX_MS';
const a = src.indexOf(START);
if (a < 0) { console.log('MISSING: the bounded hold is not in background.js'); process.exit(1); }
// The hold lives inside `try { ... } catch {}`; take exactly the try body.
const b = src.indexOf('} catch {}', a);
if (b < 0) { console.log('MISSING: could not bound the hold block'); process.exit(1); }
const body = src.slice(a, b);

let fails = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(got)}`);
  if (!ok) { console.log(`        wanted ${JSON.stringify(want)}`); fails++; }
};

/** Run the lifted hold against a scripted queue and a fake clock. */
async function runHold(queueLengths) {
  let now = 0;
  let i = 0;
  let slept = 0;
  const banners = [];
  const JOB = { role: 'adder', stopped: false, discordTabId: 1 };
  const chrome = {
    storage: {
      local: {
        get: async () => {
          const n = queueLengths[Math.min(i, queueLengths.length - 1)];
          i++;
          return { _verifyQueue: new Array(n).fill(0) };
        },
      },
    },
  };
  const sleep = async (ms) => { now += ms; slept += ms; };
  const banner = async (_t, msg) => { banners.push(msg); };
  const Date_ = { now: () => now };

  const fn = new Function(
    'JOB', 'chrome', 'sleep', 'banner', 'Date',
    `return (async () => { ${body} })();`
  );
  await fn(JOB, chrome, sleep, banner, Date_);
  return { slept, banners, reads: i };
}

console.log();
console.log('=== the stall that was observed: queue never drains ===');
// 15 entries forever - a verifier sitting out its 30-minute cooldown.
const stuck = await runHold(new Array(500).fill(15));
check('gives up instead of waiting forever', stuck.slept <= 120000, true);
check('says why it carried on',
      stuck.banners.some((m) => m.includes('joining anyway')), true);

console.log();
console.log('=== backpressure still applies while the verifier IS draining ===');
// 15, 15, 12, 9, 7 -> should break as soon as it is under 8, not time out.
const draining = await runHold([15, 15, 12, 9, 7, 7, 7]);
check('waited, then resumed on the drain', draining.slept > 0 && draining.slept < 120000, true);
check('no give-up banner needed',
      draining.banners.some((m) => m.includes('joining anyway')), false);
check('reported progress while holding',
      draining.banners.some((m) => m.includes('catching up')), true);

console.log();
console.log('=== below the trigger: no hold at all ===');
const low = await runHold([7]);
check('never slept', low.slept, 0);

console.log();
if (fails) { console.log(`${fails} FAILURE(S)`); process.exit(1); }
console.log('ALL CHECKS PASSED');
