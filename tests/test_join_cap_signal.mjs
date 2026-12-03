/**
 * A capped account must stop joining, not get the next invite.
 *
 * Discord validates an invite the moment it is pasted. When the account is at
 * the ~100-guild limit it renders
 *
 *     "You must leave a server first to join."
 *
 * IN PLACE OF a usable Join Server button. joinOneServer looked for that button,
 * did not find it, and returned early with 'Join Server button not found' —
 * never reaching the cap branch, which is the only thing that pauses joining and
 * starts the Bomba handover. _autoRejoinTick then took the next invite and did it
 * all again, for ever. That is what the owner watched: the refusal on screen and
 * the extension still grinding through invites.
 *
 * The fix is two-part and both parts are checked here: the failure handling moved
 * into handleJoinFailure so there is one of it, and the no-button path asks
 * detectJoinError before giving up. The cap branch itself must still set the
 * DURABLE _joinPaused flag — JOB.stopped alone is undone by the next tick.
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
console.log('=== one failure handler, reached from both paths ===');
check('handleJoinFailure exists',
      /async function handleJoinFailure\(debuggee, err\)/.test(src), true);
// TWO call sites. The late-refusal path that briefly made it three was part
// of a retune of the extension's own wait, which the owner asked be reverted.
//   post-click  - the original check, 1.5s after Join is pressed;
//   no-button   - a capped account gets the refusal INSTEAD of the button,
//                 and this path used to return before the cap branch.
const calls = (src.match(/await handleJoinFailure\(debuggee, \w+\)/g) || []).length;
check('reached from the post-click AND no-button paths', calls, 2);
check('the no-button path asks detectJoinError first',
      /const preErr = await detectJoinError\(debuggee\);\s*\n\s*if \(preErr\) return await handleJoinFailure/
        .test(src), true);
// Order matters: asking AFTER the early return would change nothing.
const noBtn = src.indexOf("if (!joinBtn) {");
const earlyReturn = src.indexOf("return { ok: false, reason: 'Join Server button not found", noBtn);
const preErr = src.indexOf('const preErr = await detectJoinError', noBtn);
check('and it asks BEFORE returning', preErr > noBtn && preErr < earlyReturn, true);

console.log();
console.log('=== the cap branch still does the durable things ===');
const body = src.slice(src.indexOf('async function handleJoinFailure'),
                       src.indexOf('async function joinOneServer'));
check('it is the cap it keys off',
      /if \(\/account at server cap\/\.test\(err\)\)/.test(body), true);
check('stops the running job', /JOB\.stopped = true/.test(body), true);
// JOB.stopped alone is not enough: _autoRejoinTick sees no JOB two minutes
// later and starts a fresh one. _joinPaused is the flag nothing in this file
// clears, so the tick stays quiet until the bot lifts it.
check('AND sets the durable _joinPaused flag',
      /chrome\.storage\.local\.set\(\{\s*\n?\s*_joinPaused:/.test(body), true);
check('with a reason naming the cap, which is what the bot matches on',
      /_joinPaused: \{[\s\S]{0,200}?reason:[\s\S]{0,120}?cap/i.test(body), true);
check('and a timestamp, which is how the bot tells it from an older account\'s',
      /_joinPaused: \{[\s\S]{0,300}?at: Date\.now\(\)/.test(body), true);
check('it still reports the reason to the caller',
      /return \{ ok: false, reason: err \};/.test(body), true);

console.log();
console.log('=== detectJoinError recognises the refusal at all ===');
check('the cap phrase maps to the reason string the branch tests for',
      /you must leave a \(server\|guild\) first to join[\s\S]{0,160}?return 'account at server cap'/
        .test(src), true);

// ── Run the real cap branch ────────────────────────────────────────────────
console.log();
console.log('=== executed, with a fake chrome.storage ===');
const fn = body.slice(body.indexOf('async function handleJoinFailure'));
const stored = {};
const globals = {
  banner: () => ({ catch() {} }),
  sendAlert: async () => {},
  JOB: { stopped: false },
  chrome: { storage: { local: { set: async (v) => Object.assign(stored, v) } } },
  console: { log() {} },
};
const make = new Function(...Object.keys(globals), fn + '; return handleJoinFailure;');
const handleJoinFailure = make(...Object.values(globals));

const res = await handleJoinFailure(null, 'account at server cap');
check('the job is stopped', globals.JOB.stopped, true);
check('_joinPaused was written', !!stored._joinPaused, true);
check('its reason names the cap, so _bomba_cap_pause matches it',
      /cap/i.test(stored._joinPaused?.reason || ''), true);
check('it carries a timestamp', typeof stored._joinPaused?.at, 'number');
check('it does NOT claim to come from the bot (that record is ignored)',
      stored._joinPaused?.by, undefined);
check('the caller still gets the reason', res, { ok: false, reason: 'account at server cap' });

// An ordinary failure must leave joining alone — pausing on a bad invite would
// stop a perfectly healthy account.
delete stored._joinPaused;
globals.JOB.stopped = false;
const res2 = await handleJoinFailure(null, 'invite expired or invalid');
check('an ordinary failure does not pause joining', !!stored._joinPaused, false);
check('and does not stop the job', globals.JOB.stopped, false);
check('it is still reported', res2.reason, 'invite expired or invalid');

console.log();
if (fails) { console.log(`${fails} FAILURE(S)`); process.exit(1); }
console.log('ALL CHECKS PASSED');
