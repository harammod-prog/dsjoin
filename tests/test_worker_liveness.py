"""A busy worker must not be reported as a stalled one.

Observed on the WORKERS panel: worker 1 showed

    verifying Flow (2 in queue)
    NO ACTIVITY FOR 2M          UPDATED 2m 03s ago

while the bot log showed that worker had been inside one AI verification the
whole time — "10 keys: 0 live, 10 cooling (29s)" and then an NVIDIA fallback
for the captcha read. It was working hard; it just had no way to say so.

The cause: _heartbeat() was called from the keepalive TICK, the join loop and
the gate-rounds loop — but the tick is itself blocked awaiting the verification,
and a single verification can run for minutes inside one model call. So
worker_status.updated_at froze and the renderer, which flags anything older than
STALE_AFTER_SEC, called a working worker dead.

The fix beats at the places the time is actually spent: every vision call
(_ai_vision_json, _ai_vision_ocr) and every vision-agent step. This checks both
that those beats exist and that their cadence is actually fast enough to beat
the renderer's threshold.
"""
import ast
import re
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


def body_of(name):
    for n in ast.walk(tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(src, n)
    print('MISSING from main.py: ' + name)
    sys.exit(1)


# The renderer owns the threshold; read it from there so the two cannot drift.
app_js = open('desktop/renderer/app.js', encoding='utf-8').read()
m = re.search(r'const STALE_AFTER_SEC = (\d+)', app_js)
if not m:
    print('MISSING: STALE_AFTER_SEC is not in desktop/renderer/app.js')
    sys.exit(1)
STALE_AFTER_SEC = int(m.group(1))

m = re.search(r'_HEARTBEAT_EVERY = ([\d.]+)', src)
HEARTBEAT_EVERY = float(m.group(1))

print()
print('=== the beat is faster than the stale threshold ===')
check('renderer flags staleness after (s)', STALE_AFTER_SEC, 120)
check('heartbeat rate limit (s)', HEARTBEAT_EVERY, 20.0)
check('a beating worker can never look stale',
      HEARTBEAT_EVERY * 2 < STALE_AFTER_SEC, True)


print()
print('=== the slow paths now beat ===')
for fn in ('_ai_vision_json', '_ai_vision_ocr', '_vision_agent_verify',
           '_nvidia_ocr_fallback'):
    check('%s beats' % fn, 'self._heartbeat()' in body_of(fn), True)

# ENTRY IS NOT ENOUGH. _ai_vision_ocr is not one request — it is a whole
# rotation, collecting agreeing readings across keys and models, each possibly
# waiting out a cooling key. Measured live on "Terminal (Formerly Padre)":
#   23:54:02  Wick text captcha — reading it (attempt 1/8)...
#   23:56:17  Wick captcha OCR -> "gqnth"
# 134 seconds inside ONE call, which is exactly the "NO ACTIVITY FOR 2M" that
# an entry-only beat could never have prevented. So the beat must be inside
# the per-reading loop.
_ocr = body_of('_ai_vision_ocr')
_rot = _ocr.find('for _k, _m in seq:')
check('the OCR rotation loop exists', _rot > 0, True)
check('and it beats INSIDE the loop, not just on entry',
      'self._heartbeat()' in _ocr[_rot:_rot + 600], True)
# And the ones that already did, so a refactor cannot quietly drop them.
for fn in ('_ai_verify_in_server_inner',):
    check('%s still beats' % fn, 'self._heartbeat()' in body_of(fn), True)


print()
print('=== _heartbeat itself: rate-limited, and never raises ===')


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def monotonic(self):
        return self.t


class FakeDb:
    def __init__(self, boom=False):
        self.writes = 0
        self.boom = boom

    def touch_worker(self, idx):
        if self.boom:
            raise RuntimeError('database is locked')
        self.writes += 1


class Cfg:
    chrome_port = 9222


ns = {'time': FakeClock()}
exec(body_of('_heartbeat'), ns)


class Bot:
    _HEARTBEAT_EVERY = HEARTBEAT_EVERY
    _heartbeat = ns['_heartbeat']

    def __init__(self, db):
        self.db = db
        self.config = Cfg()
        self._last_heartbeat = 0.0


clock = ns['time']
db = FakeDb()
bot = Bot(db)

clock.t = 1000.0
bot._heartbeat()
check('first beat writes', db.writes, 1)
clock.t = 1005.0
bot._heartbeat()
check('5s later: still one write (rate-limited)', db.writes, 1)
clock.t = 1025.0
bot._heartbeat()
check('25s later: writes again', db.writes, 2)

boom = Bot(FakeDb(boom=True))
boom._heartbeat()      # must not raise — liveness can never fail the run
check('a failing db never raises', True, True)


print()
print('=== the measured failure: one long verification ===')
# Six model calls of 30s each = a 3-minute verification. That is the shape of
# the run that produced "NO ACTIVITY FOR 2M".
db2 = FakeDb()
bot2 = Bot(db2)
clock.t = 2000.0
bot2._last_heartbeat = 0.0

last_write_at = None
worst_gap_with = 0.0
for i in range(6):
    before = db2.writes
    bot2._heartbeat()                    # the beat now inside every model call
    if db2.writes > before:
        if last_write_at is not None:
            worst_gap_with = max(worst_gap_with, clock.t - last_write_at)
        last_write_at = clock.t
    clock.t += 30.0                      # the model call itself

check('with beats, the longest silence (s)', worst_gap_with, 30.0)
check('which stays under the stale threshold',
      worst_gap_with < STALE_AFTER_SEC, True)
# The old behaviour: no beat at all for the whole verification.
check('without beats it was silent for (s)', 6 * 30.0, 180.0)
check('which the panel correctly called stale',
      6 * 30.0 > STALE_AFTER_SEC, True)

print()
print('=== the 134s captcha read, beat per reading ===')
# Nine readings over 134s is the shape of the Terminal (Formerly Padre) read.
db3 = FakeDb()
bot3 = Bot(db3)
clock.t = 3000.0
bot3._last_heartbeat = 0.0
start = clock.t
last = None
worst = 0.0
for i in range(9):
    before = db3.writes
    bot3._heartbeat()                    # the beat now inside the rotation
    if db3.writes > before:
        if last is not None:
            worst = max(worst, clock.t - last)
        last = clock.t
    clock.t += 134.0 / 9                 # one reading
check('entry-only would have been silent for (s)', round(clock.t - start), 134)
check('beating per reading, worst silence (s)', round(worst), 30)
check('so the worker never reads as stalled', worst < STALE_AFTER_SEC, True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
