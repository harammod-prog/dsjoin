"""The per-account watchdog must time a STALL, not the clock.

What was observed live on 2026-12-02 at 22:25, after the run had been up ~40
minutes and was working normally:

    22:25:07 ERROR  account-a: attempt 1 hit the 40-min watchdog - recovering
    22:25:20 INFO   Attempt 2/3 for account-b...
    22:25:20 ERROR  BrowserContext.new_page: Target page, context or browser has been closed
    22:25:27 ERROR  Attempt 3/3 ... same
    22:25:27 ERROR  All attempts failed
    22:25:35 INFO   All workers complete!

Two separate bugs, both reproduced here:

  1. The watchdog was `asyncio.wait_for(..., timeout=2400)` - a flat ceiling on
     an attempt whose whole job is the keepalive loop, which is MEANT to run
     until the account reaches its server goal. So a perfectly healthy run was
     killed every 40 minutes. The accounts were holding 70 and 43 servers
     against a ~100 cap with hundreds of invites left.

  2. The recovery closed every discord.com page in the context. The worker uses
     a PERSISTENT context, where closing the last page shuts Chrome down - so
     the recovery killed the browser and attempts 2 and 3 failed instantly,
     spending the retry budget in twelve seconds and ending the run.

The watchdog loop and the recovery block are lifted out of main.py by source
slicing and run against fakes, so this exercises the shipped code.
"""
import asyncio
import re
import sys
import time

src = open('main.py', encoding='utf-8').read()

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


def slice_between(start, end, what):
    a = src.find(start)
    if a < 0:
        print('MISSING from main.py: ' + what)
        sys.exit(1)
    b = src.find(end, a)
    if b < 0:
        print('MISSING: could not bound ' + what)
        sys.exit(1)
    return src[a:b]


# ── 1. The flat ceiling must be gone ───────────────────────────────────────
print()
print('=== the 40-minute stopwatch is gone ===')
# Comments still describe the old ceiling on purpose, so judge CODE only.
code_only = '\n'.join(l for l in src.splitlines()
                      if not l.lstrip().startswith('#'))
check('no live wait_for(timeout=2400) left',
      'timeout=2400' in code_only, False)
check('a stall threshold exists instead',
      bool(re.search(r'ACCOUNT_STALL_SEC\s*=\s*max\(', src)), True)

m = re.search(r'(ACCOUNT_STALL_SEC = max\((?:.|\n)*?\))\nexcept', src)
if not m:
    print('MISSING: could not bound the ACCOUNT_STALL_SEC assignment')
    sys.exit(1)
ns = {'os': __import__('os')}
exec(m.group(1).strip(), ns)
STALL = ns['ACCOUNT_STALL_SEC']
check('default is 20 minutes of silence', STALL, 1200.0)


# ── 2. The watchdog loop itself ────────────────────────────────────────────
WATCH = slice_between('            _task = asyncio.ensure_future(',
                      '            if _stalled:',
                      'the watchdog wait loop')
# Strip the 12-space indent so it can run as a plain function body.
WATCH = '\n'.join(l[12:] if l.startswith(' ' * 12) else l
                  for l in WATCH.splitlines())


class FakeSelf:
    def __init__(self):
        self._last_heartbeat = time.monotonic()


async def run_watchdog(work, heartbeats, stall_sec, clock):
    """Run the lifted loop against a fake task + fake clock."""
    ns = {
        'asyncio': asyncio,
        'self': FakeSelf(),
        'time': clock,
        'ACCOUNT_STALL_SEC': stall_sec,
        'context': None,
        'account': None,
        '_work': work,
        '_beats': heartbeats,
    }
    body = WATCH.replace(
        '_task = asyncio.ensure_future(\n    self._process_account_login(context, account))',
        '_task = asyncio.ensure_future(_work())')
    src_fn = ('async def _run():\n'
              + '\n'.join('    ' + l if l.strip() else l for l in body.splitlines())
              + '\n    return _stalled, _task\n')
    exec(src_fn, ns)
    # Heartbeats are delivered by the work coroutine itself via this hook.
    ns['self']._beat = lambda: setattr(ns['self'], '_last_heartbeat', clock.monotonic())
    FakeSelf.current = ns['self']
    return await ns['_run']()


class FakeClock:
    """Monotonic time we control, so a 20-minute stall takes no real time."""

    def __init__(self):
        self.t = 1000.0

    def monotonic(self):
        return self.t


print()
print('=== a worker that keeps reporting is NEVER killed ===')


async def t_healthy():
    clock = FakeClock()
    fake_self = FakeSelf()
    fake_self._last_heartbeat = clock.t
    done_evt = asyncio.Event()

    async def work():
        # The keepalive loop: runs until the account is finished, which is far
        # past where the old 40-minute ceiling would have killed it.
        await done_evt.wait()
        return True

    # Drive simulated time from the poll, so a simulated hour costs no real
    # time and the work task stays genuinely pending across polls.
    real_wait = asyncio.wait
    polls = {'n': 0}

    async def fast_wait(tasks, timeout=None):
        polls['n'] += 1
        clock.t += 30                            # 30 simulated seconds a poll
        fake_self._last_heartbeat = clock.t      # ...and the worker reports
        if polls['n'] >= 120:                    # 60 simulated minutes in
            done_evt.set()
        return await real_wait(tasks, timeout=0.01)

    asyncio.wait = fast_wait
    try:
        stalled, task = await _drive(work, fake_self, clock, STALL)
    finally:
        asyncio.wait = real_wait
    check('ran a simulated hour without being killed', stalled, False)
    check('well past the old 40-minute ceiling',
          (clock.t - 1000.0) / 60 >= 55, True)
    check('and its result came back intact', task.result(), True)


async def _drive(work, fake_self, clock, stall_sec):
    """Execute the lifted watchdog body with our fakes bound in."""
    ns = {'asyncio': asyncio, 'self': fake_self, 'time': clock,
          'ACCOUNT_STALL_SEC': stall_sec, '_work': work}
    body = WATCH.replace(
        '_task = asyncio.ensure_future(\n    self._process_account_login(context, account))',
        '_task = asyncio.ensure_future(_work())')
    fn = ('async def _run():\n'
          + '\n'.join('    ' + l if l.strip() else l for l in body.splitlines())
          + '\n    return _stalled, _task\n')
    exec(fn, ns)
    return await ns['_run']()


asyncio.run(t_healthy())

print()
print('=== a worker that goes silent IS killed ===')


async def t_stalled():
    clock = FakeClock()
    fake_self = FakeSelf()
    fake_self._last_heartbeat = clock.t

    async def work():
        # Wedged: it never finishes and it never reports anything.
        await asyncio.Event().wait()
        return True

    real_wait = asyncio.wait

    async def fast_wait(tasks, timeout=None):
        clock.t += 30                # time passes; the heartbeat does NOT move
        return await real_wait(tasks, timeout=0.01)

    asyncio.wait = fast_wait
    try:
        stalled, task = await _drive(work, fake_self, clock, STALL)
    finally:
        asyncio.wait = real_wait
    check('wedged worker is cancelled', stalled, True)
    check('cancelled before 25 simulated minutes',
          (clock.t - 1000.0) / 60 <= 25, True)
    check('the task really was cancelled', task.cancelled(), True)


asyncio.run(t_stalled())


# ── 3. The recovery must not shut Chrome down ──────────────────────────────
print()
print('=== recovery keeps the persistent context alive ===')

RECOV = slice_between('                _keeper = None',
                      '            else:',
                      'the recovery block')
RECOV = '\n'.join(l[16:] if l.startswith(' ' * 16) else l
                  for l in RECOV.splitlines())


class FakePage:
    def __init__(self, ctx, url):
        self.url = url
        self._ctx = ctx

    async def close(self):
        if self in self._ctx.pages:
            self._ctx.pages.remove(self)
        # A persistent context dies with its last page. This is the whole bug.
        if not self._ctx.pages:
            self._ctx.alive = False


class FakeContext:
    def __init__(self, urls):
        self.alive = True
        self.pages = []
        for u in urls:
            self.pages.append(FakePage(self, u))

    async def new_page(self):
        if not self.alive:
            raise Exception('Target page, context or browser has been closed')
        p = FakePage(self, 'about:blank')
        self.pages.append(p)
        return p


async def t_recovery():
    ctx = FakeContext(['https://discord.com/channels/@me',
                       'https://discord.com/channels/111/222',
                       'https://newassets.hcaptcha.com/captcha'])
    ns = {'context': ctx}
    fn = ('async def _run():\n'
          + '\n'.join('    ' + l if l.strip() else l for l in RECOV.splitlines())
          + '\n')
    exec(fn, ns)
    await ns['_run']()
    check('every discord/captcha tab was closed',
          [p.url for p in ctx.pages if 'discord.com' in p.url
           or 'hcaptcha' in p.url], [])
    check('Chrome is STILL ALIVE (this is the fix)', ctx.alive, True)
    check('a keeper tab remains', len(ctx.pages), 1)
    # And the thing that actually failed in production now works:
    try:
        await ctx.new_page()
        reopened = True
    except Exception:
        reopened = False
    check('the next attempt can open a page', reopened, True)


asyncio.run(t_recovery())

print()
print('=== the OLD recovery, for contrast ===')


async def t_old_recovery():
    ctx = FakeContext(['https://discord.com/channels/@me',
                       'https://newassets.hcaptcha.com/captcha'])
    for p in list(ctx.pages):                 # what main.py used to do
        if 'discord.com' in p.url or 'hcaptcha' in p.url:
            await p.close()
    check('old recovery killed the browser', ctx.alive, False)
    try:
        await ctx.new_page()
        reopened = True
    except Exception:
        reopened = False
    check('so attempts 2 and 3 could not run', reopened, False)


asyncio.run(t_old_recovery())

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
