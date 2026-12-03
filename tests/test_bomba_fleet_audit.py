"""The fleet audit must never turn "I could not read the panel" into "absent".

Owner report: the startup audit said `0 present, 4 absent (of 4)` while accounts
were sitting on the panel, and bot.log held nothing but that one line — no way to
tell a correct verdict from a broken check without opening a browser.

Two facts about the live panel (bombanything.com, read on 2026-12-03) drive this:

  * The fleet list renders an account's EMAIL ADDRESS only on the single card the
    search box has narrowed to. Filtering by '@', by 'a', by 'e' or by '.' — each
    matching all 16 registered accounts — leaves exactly ONE address in the whole
    DOM, and an unfiltered list is the same. So an audit that fails to apply the
    filter sees no address for anybody and reports EVERY account absent.
  * The filtered card mounts asynchronously. The old step typed the address, slept
    a flat 900ms and took whatever was on screen as final, so a render landing at
    1.0s read as "not on the panel".

Both failures point the same way — a false ABSENCE — and absence is the direction
the caller acts on by letting an account run a session the panel already runs.

Also covered: the "FOLLOW UP REQUIRED" toast whose ✕ could not be clicked (its
close control carries no text, no aria-label, no title and no class — it is an
icon-only <button> holding a lucide <svg>, per the site's own
FollowUpBanner--Usgx40m.js), and the caller that now logs the per-email steps.
"""
import ast
import asyncio
import re
import sys

panel_src = open('bomba_panel.py', encoding='utf-8').read()
panel_tree = ast.parse(panel_src)
main_src = open('main.py', encoding='utf-8').read()

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


def grab(name):
    for n in ast.walk(panel_tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(panel_src, n)
    print('MISSING from bomba_panel.py: ' + name)
    sys.exit(1)


def grab_assign(name, required=True):
    for n in panel_tree.body:
        if isinstance(n, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == name for t in n.targets):
            return ast.get_source_segment(panel_src, n)
    if not required:
        return None
    print('MISSING from bomba_panel.py: ' + name)
    sys.exit(1)


def grab_opt(name):
    """The helpers this fix introduces. Missing is not fatal: without them the OLD
    audit body runs over the same fakes and the checks below fail on behaviour,
    which is the point of the test."""
    for n in ast.walk(panel_tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(panel_src, n)
    return None


class _Log:
    def debug(self, *a, **k):
        pass

    def info(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass


# ── A fake panel that behaves the way the real one was measured to behave ─────
class Clock:
    """Virtual time. _settle advances it; nothing actually sleeps."""

    def __init__(self):
        self.t = 100.0


class Box:
    """The fleet modal's "Search N accounts…" input.

    `swallow=True` models the failure this test exists for: the control is there
    and takes a click, every call returns cleanly, and yet nothing lands in it.
    """

    def __init__(self, page, swallow=False):
        self.page = page
        self.swallow = swallow

    @property
    def first(self):
        return self

    async def count(self):
        return 1

    async def is_visible(self):
        return True

    async def click(self, timeout=None):
        return None

    async def fill(self, value):
        if not self.swallow:
            self.page.set_filter(value)

    async def type(self, value, delay=0):
        if not self.swallow:
            self.page.set_filter(value)

    async def input_value(self):
        return self.page.filter_value


class Missing:
    """A locator that matches nothing — i.e. no search box in the modal."""

    @property
    def first(self):
        return self

    async def count(self):
        return 0

    async def is_visible(self):
        return False


class Page:
    def __init__(self, registered, clock, *, box='ok', render_lag_ms=0):
        self.registered = {e.lower() for e in registered}
        self.clock = clock
        self.box = box
        self.render_lag = render_lag_ms / 1000.0
        self.filter_value = ''
        self.filter_at = -1e9

    def set_filter(self, value):
        self.filter_value = value
        self.filter_at = self.clock.t

    async def goto(self, url, timeout=None):
        return None

    def locator(self, _sel):
        if self.box == 'none':
            return Missing()
        return Box(self, swallow=(self.box == 'swallow'))

    async def evaluate(self, _js, arg=None):
        # Stands in for _CARD_HAS_EMAIL_JS. A card renders this address only once
        # the list has been filtered down to it AND the re-render has landed.
        target = (arg or '').strip().lower()
        if not target or self.filter_value.strip().lower() != target:
            return False
        if target not in self.registered:
            return False
        return self.clock.t >= self.filter_at + self.render_lag


def build(page, clock):
    """Exec the real audit (and the real filter/wait/card helpers) over fakes."""
    ns = {'asyncio': asyncio, 're': re, 'logger': _Log(), '_PLAYWRIGHT_OK': True,
          'BOMBA_URL': 'https://example.invalid', 'os': __import__('os')}

    class _Time:
        @staticmethod
        def monotonic():
            return clock.t

    ns['time'] = _Time

    async def _settle(_page, ms=450):
        clock.t += ms / 1000.0
        await asyncio.sleep(0)

    async def _login(_page, _code, steps):
        steps.append('login: ok')
        return True

    async def _dismiss_intro(_page, steps):
        steps.append('intro: none shown (already on console)')

    async def _open_fleet(_page, steps):
        steps.append('fleet: modal opened')
        return True

    async def _gate_or_console(_page):
        return True          # the panel rendered; the navigation wait is not under test

    ns.update(_settle=_settle, _login=_login, _dismiss_intro=_dismiss_intro,
              _open_fleet=_open_fleet, _gate_or_console=_gate_or_console)
    poll = grab_assign('_POLL_MS', required=False)
    if poll:
        exec(poll, ns)
    wait_for = grab_opt('_wait_for')
    if wait_for:
        exec(wait_for, ns)
    exec(grab_assign('_CARD_HAS_EMAIL_JS'), ns)
    wait = grab_assign('_FLEET_CARD_WAIT_MS', required=False)
    if wait:
        exec(wait, ns)
    for fn in ('_email_in_fleet_cards', '_fleet_search_box'):
        exec(grab(fn), ns)
    for fn in ('_apply_fleet_filter', '_wait_for_fleet_card'):
        seg = grab_opt(fn)
        if seg:
            exec(seg, ns)
    exec(grab('audit_fleet_membership'), ns)
    return ns['audit_fleet_membership']


REG = ['one@panel.test', 'two@panel.test']
ALL = ['one@panel.test', 'two@panel.test', 'three@panel.test', 'four@panel.test']


def run(*, box='ok', render_lag_ms=0, emails=None, registered=REG):
    clock = Clock()
    page = Page(registered, clock, box=box, render_lag_ms=render_lag_ms)
    audit = build(page, clock)
    return asyncio.run(audit(page, list(emails if emails is not None else ALL),
                             access_code='123456'))


print()
print('=== the happy path still reads the panel correctly ===')
r = run()
check('the two registered accounts come back present', r['present'], REG)
check('the rest are absent', r['absent'], ALL[2:])
check('ok', r['ok'], True)
check('every account was checked', r['checked'], 4)

print()
print('=== a card that mounts late is still found (the flat 900ms sleep) ===')
# The old step slept 900ms once and read the DOM. A filtered list that re-renders
# at 1.8s was "not on the panel" — and that verdict is final for the whole run.
r = run(render_lag_ms=1800)
check('a 1.8s render is waited out, not called absent', r['present'], REG)
check('and a render slower than the whole budget is honestly absent',
      run(render_lag_ms=9000)['present'], [])

print()
print('=== a filter that cannot be applied FAILS the audit, it does not report absence ===')
# An unfiltered fleet list renders nobody's address, so "no card" here means
# "unreadable", not "unregistered". Reporting absence would be a confident lie.
r = run(box='none')
check('no search box -> ok=False', r['ok'], False)
check('no search box -> nothing is claimed present', r['present'], [])
check('no search box -> every account is handed back as unknown', r['absent'], ALL)
check('no search box -> the detail names the cause',
      'search box' in r['detail'], True)

r = run(box='swallow')
check('a search box that drops what is typed -> ok=False', r['ok'], False)
check('a search box that drops what is typed -> nothing claimed present',
      r['present'], [])
check('a search box that drops what is typed -> the detail names the filter',
      'filter' in r['detail'], True)

print()
print('=== the safety invariant holds on every failure path ===')
for label, res in (('no search box', run(box='none')),
                   ('input swallowed', run(box='swallow')),
                   ('nothing to audit', run(emails=[]))):
    check('%s: ok=False never carries a present list' % label,
          bool(res['present']) and not res['ok'], False)

print()
print('=== bot.log can be read afterwards without a browser ===')
steps = run()['steps']
# One VERDICT line per account, plus the summary line the post-reload re-check
# writes when any account read as absent. The re-check exists because the panel
# serves its fleet from a cached payload, so a miss on a cached list is not
# evidence of absence — see _hard_reload.
_verdicts = [s for s in steps if s.startswith('audit: ')
             and ('PRESENT' in s or 'not on the panel' in s)]
check('one verdict line per account', len(_verdicts), 4)
check('and the reload re-check announces itself',
      any('reloading' in s for s in steps), True)
check('a present verdict says what was seen',
      any('PRESENT (a fleet account card renders it)' in s for s in steps), True)
check('an absent verdict says what was tried, not just "absent"',
      any('search box accepted the address' in s for s in steps), True)
check('an aborted audit says why, per account',
      any('aborting instead of calling it absent' in s
          for s in run(box='swallow')['steps']), True)

print()
print('=== the caller logs those steps instead of only the headline counts ===')
start = main_src.index('BOMBA FLEET AUDIT')
block = main_src[start:start + 4000]
check('the steps are read from the result', "_audit.get('steps')" in block, True)
check('and written to the log one line at a time',
      '[Bomba audit] {_astep}' in block, True)
check('INFO when nothing came back present, DEBUG otherwise',
      'logger.debug if (_audit.get(\'present\') or []) else logger.info' in block, True)

print()
print('=== the FOLLOW UP REQUIRED toast can actually be closed ===')
# Its close control, from the panel's own FollowUpBanner--Usgx40m.js:
#   e.jsx("button",{onClick:p,style:{...borderRadius:"999px",width:"22px",
#       height:"22px"...},children:e.jsx(k,{style:{width:12,height:12}})})  // lucide X
# No text, no aria-label, no title, no class — the old matcher wanted one of the
# first two and so never matched anything.
toast_js = grab_assign('_TOAST_CLOSE_JS')
check('an icon-only button (no text, an <svg> inside) is accepted',
      "b.querySelector('svg')" in toast_js, True)
check('and it is picked by position when there are several',
      'getBoundingClientRect' in toast_js, True)
check('the chosen control is tagged so a real mouse press can follow',
      'data-bomba-toast-close' in toast_js, True)
closer = grab('_close_followup_toasts')
check('the result is verified against the toast count, not the click count',
      '_toast_count(page)' in closer, True)
check('the Playwright fallback presses that same tagged control',
      "[data-bomba-toast-close]" in closer, True)
check('the dead class-based fallback is gone',
      '[class*="toast"] button' in closer, False)

print()
print('=== a leftover toast is not a stuck intro ===')
# The toast portal is fixed at top:64px+safe-area, left:50%, pointer-events:none
# on the container — it is centred BELOW the top bar and cannot cover the FLEET
# chip that lives in it. Calling that "stuck" wrote a screenshot every run (29
# bomba_intro_stuck_*.png on 2026-12-03 alone) and stalled ~5s each time.
shots = []


def intro_ns(visible):
    ns = {'asyncio': asyncio, 're': re, 'logger': _Log()}
    exec(grab_assign('_INTRO_ANY_RE'), ns)
    exec(grab_assign('_TOAST_RE'), ns)
    exec(grab_assign('_BRIEFING_RE'), ns)

    async def _settle(_p, ms=450):
        await asyncio.sleep(0)

    async def _text_present(_p, text, timeout=1500):
        pat = text if isinstance(text, re.Pattern) else re.compile(re.escape(text), re.I)
        return any(pat.search(v) for v in visible)

    async def _briefing_present(_p):
        return await _text_present(_p, ns['_BRIEFING_RE'])

    async def _intro_overlay_present(_p):
        return (await _text_present(_p, ns['_INTRO_ANY_RE'])
                or await _text_present(_p, ns['_TOAST_RE']))

    async def _close_followup_toasts(_p):
        return 0                      # the toast refuses to go, worst case

    async def _click_by_text(*a, **k):
        return False                  # nothing is clickable

    async def _save_shot(_p, tag, steps=None):
        shots.append(tag)
        return 'x.png'

    ns.update(_settle=_settle, _text_present=_text_present,
              _briefing_present=_briefing_present,
              _intro_overlay_present=_intro_overlay_present,
              _close_followup_toasts=_close_followup_toasts,
              _click_by_text=_click_by_text, _save_shot=_save_shot)
    exec(grab('_dismiss_intro'), ns)
    return ns['_dismiss_intro']


steps = []
del shots[:]
asyncio.run(intro_ns(['FOLLOW UP REQUIRED'])(object(), steps))
check('a toast alone writes no failure screenshot', shots, [])
check('and is reported as harmless',
      any('does not cover the FLEET chip' in s for s in steps), True)

steps = []
del shots[:]
asyncio.run(intro_ns(['OPERATIONS BRIEFING', 'SKIP INTRO'])(object(), steps))
check('a real intro overlay that will not clear still screenshots',
      shots, ['intro_stuck'])

steps = []
del shots[:]
asyncio.run(intro_ns([])(object(), steps))
check('a clean console is still silent', shots, [])
check('and says so', any('none shown' in s for s in steps), True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
