"""Hitting Discord's server cap must go to Bomba, not round the loop again.

Owner report, twice: "ive noticed even after u get this, u kept trying to join
the servers instead of doing what u should do by going to bomba the full
workflow that we have made in the code", and "that issue of reaching max 100
servers and still showing 95 servers".

Both come from the same gap. Two components can see Discord's refusal:

  the EXTENSION  — it pastes the invite and reads "You must leave a server
                   first to join." as it arrives, then writes a durable
                   _joinPaused record (background.js);
  the BOT        — it polls tab 1's DOM for that text every 8 seconds, and
                   usually misses it, because the extension has already closed
                   the modal and moved to the next invite.

Only the bot's path ran the handover, and nothing read the extension's record.
So the account kept being fed invites it could never accept.

This checks the bridge that closes it — _bomba_cap_pause — and the four places
in the keepalive that now depend on it. The "95 servers" half is the same bug
seen from the panel: the census is a snapshot, so a cap confirmation now forces
a re-count instead of leaving a stale number on screen for up to five minutes.
"""
import ast
import asyncio
import sys

src = open('main.py', encoding='utf-8').read()
tree = ast.parse(src)

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


def grab(name):
    for n in ast.walk(tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(src, n)
    print('MISSING from main.py: ' + name)
    sys.exit(1)


class _Log:
    def debug(self, *a, **k):
        pass

    def info(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass


# ── Run the real _bomba_cap_pause against a fake extension service worker ────
ns = {'logger': _Log()}
exec('import asyncio\n' + grab('_bomba_cap_pause'), ns)


class _SW:
    """Stands in for the extension's service worker. Returns whatever record
    chrome.storage.local is holding, exactly as sw.evaluate() would."""

    def __init__(self, rec):
        self.rec = rec

    async def evaluate(self, _js):
        return self.rec


class Bot:
    _bomba_cap_pause = ns['_bomba_cap_pause']

    def __init__(self, rec, sw=True):
        self._rec = rec
        self._has_sw = sw

    def _bomba_sw(self, _ctx):
        return _SW(self._rec) if self._has_sw else None


def read(rec, since=0, sw=True):
    return asyncio.run(Bot(rec, sw)._bomba_cap_pause(object(), since))


CAP = {'reason': "Discord's server cap reached - nothing more can be joined "
                 'on this account', 'at': 2000}

print()
print('=== it reports a real cap from the extension ===')
check('the extension cap record is returned', read(CAP, since=1000), CAP)
check('an `at` exactly at the keepalive start still counts',
      read(dict(CAP, at=1000), since=1000)['at'], 1000)
check('a record with no `at` is trusted (nothing says it is old)',
      bool(read({'reason': 'server cap reached'}, since=1000)), True)

print()
print('=== and nothing else ===')
# The bot writes _joinPaused too, with reason "at Discord server cap". Reading
# its own write back as fresh evidence would let one confirmation justify the
# next for ever, so the writer stamps by:'bot' and this drops it.
check('the bot\'s OWN pause is ignored',
      read({'reason': 'at Discord server cap', 'email': 'a@x', 'by': 'bot',
            'at': 2000}, since=1000), {})
# _joinPaused is per PROFILE, i.e. per worker SLOT. A pause left by the account
# that used this slot before must never hand over the account running now.
check('a pause from BEFORE this account started is ignored',
      read(dict(CAP, at=500), since=1000), {})
check('a pause for some other reason is ignored',
      read({'reason': 'rate limited', 'at': 2000}, since=1000), {})
check('no pause at all', read(None, since=1000), {})
check('a non-dict record', read('capped', since=1000), {})
check('no service worker (extension not loaded)', read(CAP, 1000, sw=False), {})

# ── The keepalive wiring ─────────────────────────────────────────────────────
# Lifting the whole loop out and running it is not practical (it drives a live
# browser), so these assert the shape of the code that uses the bridge.
ka = None
for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
        seg = ast.get_source_segment(src, n) or ''
        if '_cap_confirmed' in seg and 'CENSUS_EVERY' in seg:
            ka = seg
            break
if ka is None:
    print('MISSING: the strategy-6 keepalive')
    sys.exit(1)

print()
print('=== the keepalive acts on the extension\'s report ===')
# Two call sites: the pickup, and the guard on the re-validation below.
check('it reads the bridge', ka.count('_bomba_cap_pause('), 2)
check('a report marks the account capped',
      '_ext_cap' in ka and '_capped.add(account.email)' in ka, True)
# The handover is reached through `if account.email in _capped`, which must run
# AFTER the pickup in the same tick — otherwise the report waits 8s for nothing.
pickup = ka.index('_ext_cap = await self._bomba_cap_pause')
branch = ka.index('if account.email in _capped:', pickup)
handover = ka.index('_handover_at_server_cap', branch)
check('the handover branch comes after the pickup, in the same tick',
      pickup < branch < handover, True)
# The DOM poll is the fallback now, so it must sit on the `elif`.
check('the DOM poll is the fallback, not the primary',
      ka.index('_at_server_cap(page') > branch, True)

print()
print('=== a cap forces a fresh count, so the panel stops showing 95 ===')
check('the census condition honours the force flag',
      'if _force_census or time.time() - _last_census > CENSUS_EVERY:' in ka, True)
check('the flag is cleared inside the block (no hot loop on failure)',
      ka.index('_force_census = False', ka.index('if _force_census or')) > 0, True)
# Three writers: the extension report, the DOM poll, and the re-validation
# that refused to trust a low count.
check('every cap verdict forces it', ka.count('_force_census = True'), 3)
check('it is initialised before the loop', '_force_census = False\n' in ka, True)

print()
print('=== a stale census cannot un-cap an account Discord is still refusing ===')
# The re-validation reads the census, which is exactly the number that lags.
# Believing it while the extension is still being refused would un-pause
# joining straight into the wall.
check('the low-count branch asks the extension first',
      ka.index('_ext_still = await self._bomba_cap_pause')
      < ka.index('_capped.discard(account.email)'), True)
check('still refused -> keep the cap and re-count',
      '_ext_still:' in ka and ka.count('_force_census = True') >= 3, True)
# Four arming sites: the re-validation itself, the extension report, the DOM
# poll, and the count-only hard-cap trigger. Each must start the clock so the
# first re-validation reads the FORCED census and not the stale one.
check('the recheck clock is armed at every cap verdict',
      ka.count('_cap_rechecked = time.monotonic()'), 4)

print()
print('=== the cap survives a restart ===')
# _cap_confirmed is in-memory. On a restart it came back empty, so the first
# tick decided the account was not capped, lifted the extension's join pause,
# and spent a real invite rediscovering the wall. Seen in the log minutes
# apart: '04:55 [Server cap] confirmed ... joining paused' then, after a
# restart, '05:00 [Join pause] cleared - ... is not at the cap'.
import time as _t


class _Store:
    def __init__(self):
        self.kv = {}

    def set_config(self, k, v):
        self.kv[k] = v

    def get_config(self, k, default=None):
        return self.kv.get(k, default)


_ns2 = {'time': _t, 'logger': _Log()}
exec(grab('_remember_server_cap'), _ns2)
exec(grab('_forget_server_cap'), _ns2)


class CapBot:
    _remember_server_cap = _ns2['_remember_server_cap']
    _forget_server_cap = _ns2['_forget_server_cap']

    def __init__(self):
        self.db = _Store()


cb = CapBot()
check('nothing recorded to begin with',
      bool(cb.db.get_config('server_cap:a@x', '')), False)
cb._remember_server_cap('a@x')
check('a confirmed cap is written down',
      bool(cb.db.get_config('server_cap:a@x', '')), True)
cb._forget_server_cap('a@x')
check('and dropped when the account is back under the limit',
      bool(cb.db.get_config('server_cap:a@x', '')), False)

check('the keepalive seeds itself from that key',
      "self.db.get_config(f'server_cap:{account.email}', '')" in ka, True)
# Every verdict persists, or a restart would forget the ones that did not.
check('all three cap verdicts record it',
      ka.count('self._remember_server_cap(account.email)'), 3)
check('and the re-validation clears it',
      ka.count('self._forget_server_cap(account.email)'), 1)
# The seeding must happen BEFORE the entry-time resume, or the pause the
# extension is holding gets lifted anyway.
check('seeded before the loop that could lift the pause',
      ka.index("get_config(f'server_cap:") < ka.index('_bomba_join_resume'), True)

print()
print('=== the bot stamps its own pause so it cannot be read back ===')
check('_bomba_join_pause writes by=bot', "'by': 'bot'" in grab('_bomba_join_pause'), True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
