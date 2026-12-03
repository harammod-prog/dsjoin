"""The panel's recovery dialog must survive the Discord half of the manual reset.

Owner report, 2026-12-03 04:44-04:46: the server-cap handover reached the recovery
dialog, spent 34 seconds on it and came back with `recover_required — recovery dialog
appeared; manual reset could not be completed`, with nothing in bot.log to say which
of the four manual steps had not landed.

Two facts settle it, both read out of the panel's own bundles and confirmed live:

  * The dialog is plain React state with NO server restore. DashboardHome-*.js keeps
    the "DO THIS FIRST" variant in `const [rr,Be]=useState(null)` — opened only by a
    button on the account's own card, cleared by CANCEL or a backdrop click — and
    EmailAccountWizard-*.js keeps the "DISCORD RATE-LIMITED THE PASSWORD RESET"
    variant inline behind `const [je,k]=useState(null)`, in a portal that resets every
    field it owns when it reopens.
  * _handle_do_this_first drove discord.com/login and back on the PANEL's own tab.
    That is a full reload: measured live, a fleet modal open before the round trip
    read closed immediately after and was still closed 2.5s later, while the same trip
    taken in a SECOND TAB left it open.

So the dialog the bot returned to click was always gone. Not flaky — the recovery
path has never once completed in the logs (the 2026-12-01 05:17 handover that
succeeded never raised a recovery dialog at all).

Two further things this pins down:
  * the action press is VERIFIED now. Both variants stop offering the button once it
    lands (DONE, RECOVER swaps the body for a spinner; TRY AGAIN unmounts the panel),
    and the dialog body spells its own label out in a <strong> — "…then tap DONE,
    RECOVER", "…then tap TRY AGAIN below" — which a text-first click happily presses
    while reporting success. Against a replica of the real markup with the button
    disabled (its real `disabled:E.isPending` state) the old helper clicked that
    <strong> and returned True.
  * every branch reports. The old function was silent on every Discord-side failure
    and on the give-up, and main.py logged only `steps[:12]` — the handover is already
    12 lines long before recovery starts, so the cut landed exactly where the failure
    began.
"""
import ast
import asyncio
import inspect
import re
import sys

src = open('bomba_panel.py', encoding='utf-8').read()
tree = ast.parse(src)
main_src = open('main.py', encoding='utf-8').read()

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
    print('MISSING from bomba_panel.py: ' + name)
    sys.exit(1)


def grab_opt(name):
    for n in ast.walk(tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(src, n)
    return None


def grab_assign(name, required=True):
    for n in tree.body:
        if isinstance(n, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == name for t in n.targets):
            return ast.get_source_segment(src, n)
    if not required:
        return None
    print('MISSING from bomba_panel.py: ' + name)
    sys.exit(1)


class _Log:
    def debug(self, *a, **k):
        pass

    def info(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass


FORGOT = re.compile(r'forgot your password', re.I)
EMAIL = 'account@fake.invalid'


class Clock:
    def __init__(self):
        self.t = 100.0


# ── fakes shaped like the real panel ─────────────────────────────────────────
class Btn:
    """The dialog's action button."""

    def __init__(self, panel, enabled=True):
        self.panel = panel
        self.enabled = enabled

    @property
    def first(self):
        return self

    def filter(self, **kw):
        return self

    async def count(self):
        return 1 if self.enabled else 0

    async def scroll_into_view_if_needed(self, timeout=None):
        return None

    async def hover(self, timeout=None):
        return None

    async def click(self, timeout=None):
        self.panel.clicks.append('action')
        if self.panel.press_works:
            # Both variants stop offering the button once the press lands.
            self.panel.dialog = dict(self.panel.dialog or {}, action=None)


class NoBtn:
    @property
    def first(self):
        return self

    def filter(self, **kw):
        return self

    async def count(self):
        return 0

    async def click(self, timeout=None):
        raise AssertionError('clicked a locator that matches nothing')


class DiscordTab:
    """discord.com/login. `state` picks which half of the page is missing."""

    def __init__(self, state='ok'):
        self.state = state
        self.url = ''
        self.closed = False
        self.typed = ''

    async def goto(self, url, timeout=None):
        self.url = 'https://discord.com/channels/@me' if self.state == 'redirect' else url

    def locator(self, sel):
        if 'password' in sel:
            return Field(self, kind='password')
        if self.state == 'nofield':
            return NoBtn()
        return Field(self, kind='email')

    async def close(self):
        self.closed = True

    async def screenshot(self, path=None):
        return None


class Field:
    def __init__(self, tab, kind):
        self.tab = tab
        self.kind = kind

    @property
    def first(self):
        return self

    async def count(self):
        return 1

    async def is_visible(self):
        return True

    async def click(self, timeout=None):
        return None

    async def fill(self, v):
        if self.kind == 'email':
            self.tab.typed = v

    async def type(self, v, delay=0):
        if self.kind == 'email':
            self.tab.typed = v

    async def input_value(self):
        return self.tab.typed if self.kind == 'email' else ''


class Ctx:
    def __init__(self, panel, discord_state='ok', allow=True):
        self.panel = panel
        self.discord_state = discord_state
        self.allow = allow

    async def new_page(self):
        if not self.allow:
            raise RuntimeError('no new tab')
        tab = DiscordTab(self.discord_state)
        self.panel.tabs.append(tab)
        return tab


class Panel:
    """The panel tab. A goto() wipes the dialog — that is the whole bug: both
    variants are useState with no server restore, so a reload drops them."""

    def __init__(self, dialog=None, discord_state='ok', second_tab=True,
                 press_works=True, action_enabled=True):
        self.dialog = dialog
        self.url = 'https://bombanything.com/'
        self.gotos = []
        self.tabs = []
        self.clicks = []
        self.press_works = press_works
        self.action_enabled = action_enabled
        self.context = Ctx(self, discord_state, allow=second_tab)

    async def goto(self, url, timeout=None):
        self.gotos.append(url)
        self.url = url
        self.dialog = None          # a reload destroys the React state

    async def bring_to_front(self):
        return None

    async def evaluate(self, _js, arg=None):
        return dict(self.dialog) if self.dialog else {'present': False}

    def get_by_role(self, role, name=None):
        d = self.dialog or {}
        if d.get('action') and self.action_enabled:
            return Btn(self)
        return NoBtn()

    def locator(self, sel):
        # After the no-second-tab fallback navigates this tab to Discord, it IS the
        # Discord login page, so the form selectors have to resolve there.
        if self.url.startswith('https://discord.com'):
            return Field(self.tabs[0] if self.tabs else DiscordTab(),
                         kind='password' if 'password' in sel else 'email')
        return self.get_by_role('button')

    async def screenshot(self, path=None):
        return None


def build():
    ns = {'asyncio': asyncio, 're': re, 'logger': _Log(),
          'BOMBA_URL': 'https://bombanything.com',
          'DISCORD_LOGIN_URL': 'https://discord.com/login'}
    clock = Clock()

    class _Time:
        @staticmethod
        def monotonic():
            return clock.t

    ns['time'] = _Time
    shots = []

    async def _settle(_p, ms=450):
        clock.t += ms / 1000.0
        await asyncio.sleep(0)

    async def _click_by_text(page, text, **kw):
        pat = text if isinstance(text, re.Pattern) else re.compile(re.escape(str(text)), re.I)
        if pat.pattern == FORGOT.pattern:
            return getattr(page, 'state', 'ok') not in ('nolink', 'nofield')
        return False

    async def _save_shot(_p, tag, steps=None):
        shots.append(tag)
        if steps is not None:
            steps.append(f'shot: {tag} -> x.png')
        return 'x.png'

    async def _text_present(_p, _t, timeout=1500):
        return False          # only reached by the Discord-form probe below

    ns.update(_settle=_settle, _click_by_text=_click_by_text, _save_shot=_save_shot,
              _text_present=_text_present)
    poll = grab_assign('_POLL_MS', required=False)
    if poll:
        exec(poll, ns)
    for fn in ('_wait_for', '_gate_or_console', '_discord_login_ready',
               '_inbox_before_action'):
        seg = grab_opt(fn)
        if seg:
            exec(seg, ns)
    exec(grab_assign('_RECOVERY_DIALOG_JS'), ns)
    exec(grab_assign('_RECOVERY_ACTION_ORDER'), ns)
    exec(grab_assign('_RECOVERY_ACTION_PATS'), ns)
    exec(grab('_detect_recovery_dialog'), ns)
    for fn in ('_press_dialog_button', '_recovery_action_took'):
        seg = grab_opt(fn)
        if seg:
            exec(seg, ns)
    exec(grab('_click_recovery_action'), ns)
    exec(grab('_handle_do_this_first'), ns)
    return ns, shots


DLG_A = {'present': True, 'title': 'DO THIS FIRST', 'action': 'DONE, RECOVER',
         'hasEmail': True}
DLG_B = {'present': True, 'title': 'RATE-LIMITED THE PASSWORD RESET',
         'action': 'TRY AGAIN', 'hasEmail': True}


def run(panel, inbox=None):
    """Returns ((triggered, trigger_time, inbox_result), steps, shots).

    `inbox` is the caller's GMX branch. It records WHEN it was called relative to the
    action press, which is the whole point of the ordering fix."""
    ns, shots = build()
    steps = []
    fn = ns['_handle_do_this_first']
    args = [panel, EMAIL, None, steps]
    kw = {}
    # Pre-fix the parameter does not exist at all; call without it so the ordering
    # checks below fail on behaviour rather than on a TypeError.
    if inbox is not None and 'inbox_first' in inspect.signature(fn).parameters:
        kw['inbox_first'] = inbox
    out = asyncio.run(ns['_handle_do_this_first'](*args, **kw))
    if not isinstance(out, tuple) or len(out) < 3:   # pre-fix 2-tuple
        out = tuple(out) + (None,)
    return out, steps, shots


class Inbox:
    """Stands in for _gmx_branch. Notes the panel's click count at the moment it is
    asked to run, so "before" and "after" the press are distinguishable."""

    def __init__(self, panel, new_password='pw', resolved=True):
        self.panel = panel
        self.calls = []
        self.result = {'new_password': new_password, 'resolved': resolved}

    async def __call__(self, trigger_time):
        self.calls.append({'clicks_so_far': len(self.panel.clicks),
                           'trigger_time': trigger_time})
        return dict(self.result)


print()
print('=== the panel tab is never navigated, so the dialog is still there ===')
p = Panel(dialog=dict(DLG_A))
(triggered, tt, inbox_res), steps, shots = run(p)
check('the panel tab is left where it was', p.gotos, [])
check('a second tab was opened for Discord', len(p.tabs), 1)
check('and closed again', p.tabs[0].closed if p.tabs else None, True)
check('the dialog survived', bool(p.dialog), True)
check('the recovery action was pressed', p.clicks, ['action'])
check('triggered', triggered, True)
check('a reset-trigger timestamp was captured', tt > 0, True)
check('no failure screenshot on the happy path', shots, [])

print()
print('=== the RATE-LIMITED variant goes the same way ===')
p = Panel(dialog=dict(DLG_B))
(triggered, _, inbox_res), steps, shots = run(p)
check('triggered', triggered, True)
check('the step line names the variant and its button',
      any('RATE-LIMITED' in s and 'TRY AGAIN' in s for s in steps), True)

print()
print('=== a press that does not take is reported, never claimed ===')
p = Panel(dialog=dict(DLG_A), press_works=False)
(triggered, _, inbox_res), steps, shots = run(p)
check('not triggered', triggered, False)
check('it says the dialog did not move on',
      any('did not move on' in s for s in steps), True)
check('and it gives up with a screenshot', shots, ['recover_no_action'])

print()
print('=== a dialog with no enabled action is already working, and is NOT clicked ===')
# disabled:E.isPending on the TRY AGAIN button. A text-first click lands on the
# instructions' own <strong>TRY AGAIN</strong> and reports a success that never was.
p = Panel(dialog=dict(DLG_B, action=None))
(triggered, _, inbox_res), steps, shots = run(p)
check('treated as under way', triggered, True)
check('nothing was clicked', p.clicks, [])
check('and it says why',
      any('already in its working state' in s for s in steps), True)

print()
print('=== every branch leaves a recover: line in the steps ===')
p = Panel(dialog=dict(DLG_A))
_, steps, _ = run(p)
rec = [s for s in steps if s.startswith('recover:')]
check('the logout branch reports', any('logout' in s for s in rec), True)
check('the second tab reports', any('second tab' in s for s in rec), True)
check('opening discord.com/login reports',
      any('discord.com/login' in s for s in rec), True)
check('the email+empty-password step reports',
      any('password left EMPTY' in s for s in rec), True)
check('the Forgot-your-password click reports',
      any('Forgot your password' in s for s in rec), True)
check('the dialog state is reported before the click',
      any('recovery dialog still up' in s for s in rec), True)

print()
print('=== each way the Discord half can fail is named, and screenshotted ===')
p = Panel(dialog=dict(DLG_A), discord_state='nofield')
(triggered, _, inbox_res), steps, shots = run(p)
check('a missing email field is named, not guessed at',
      any('no Discord email field' in s for s in steps), True)
check('and it is screenshotted distinctly from the panel half',
      'recover_discord_stuck' in shots, True)

p = Panel(dialog=dict(DLG_A), discord_state='redirect')
_, steps, shots = run(p)
check('a redirect away from /login is named (the logout did not take)',
      any('did not stay on the login page' in s for s in steps), True)

print()
print('=== without a second tab it still works, and says what it cost ===')
p = Panel(dialog=dict(DLG_A), second_tab=False)
(triggered, _, inbox_res), steps, shots = run(p)
check('it falls back to the panel tab', len(p.gotos) >= 1, True)
check('warns that the fallback drops the dialog',
      any('drops the dialog' in s for s in steps), True)
check('the dialog is indeed gone afterwards',
      any('is GONE from the panel tab' in s for s in steps), True)
check('not triggered, and screenshotted', (triggered, shots),
      (False, ['recover_no_action']))

print()
print('=== the inbox step runs BEFORE the press on the variant that needs it ===')
# "Check your inbox, set a new password, then tap TRY AGAIN below" — and TRY AGAIN's
# handler is k(null), Ie(...) i.e. it RE-SUBMITS the connect, so the panel re-tests
# credentials that must already be the new ones. Pressing first is what the
# 2026-12-03 05:13 run did: the press landed and the handover still timed out.
p = Panel(dialog=dict(DLG_B))
inbox = Inbox(p)
(triggered, tt, inbox_res), steps, shots = run(p, inbox=inbox)
check('triggered', triggered, True)
check('the inbox step ran exactly once', len(inbox.calls), 1)
check('and it ran BEFORE the button was pressed',
      inbox.calls[0]['clicks_so_far'] if inbox.calls else None, 0)
check('the button was pressed after it', p.clicks, ['action'])
check('its result is handed back so the caller does not run it twice',
      (inbox_res or {}).get('new_password'), 'pw')
check('the step line says why the order changed',
      any('inbox step runs FIRST' in s for s in steps), True)
check('the reset-trigger stamp is what the inbox was given',
      inbox.calls[0]['trigger_time'] == tt if inbox.calls else None, True)

print()
print('=== DO THIS FIRST is untouched: press first, inbox after ===')
# That dialog says "(no need to check your inbox)" and recovers server-side itself.
p = Panel(dialog=dict(DLG_A))
inbox = Inbox(p)
(triggered, _, inbox_res), steps, shots = run(p, inbox=inbox)
check('triggered', triggered, True)
check('the inbox step was NOT run before the press', inbox.calls, [])
check('so the caller still runs it afterwards', inbox_res, None)
check('the button was pressed', p.clicks, ['action'])

print()
print('=== the ordering is decided from the dialog, not hard-coded ===')
ns, _ = build()
decide = ns.get('_inbox_before_action')
if decide is None:
    check('_inbox_before_action exists', False, True)
else:
    check('TRY AGAIN -> inbox first', decide(DLG_B), True)
    check('DONE, RECOVER -> press first', decide(DLG_A), False)
    check('a dialog that is not there decides nothing', decide({'present': False}), False)
    check('the RATE-LIMITED title alone is enough',
          decide({'present': True, 'title': 'DISCORD RATE-LIMITED THE PASSWORD RESET',
                  'action': None}), True)

print()
print('=== waits end when the thing appears, they are not cooldowns ===')
# "there should be no cooldown or only time waiting for appearing that item"
ns, _ = build()
wait_for = ns.get('_wait_for')
if wait_for is None:
    check('_wait_for exists', False, True)
else:
    clock = [0.0]

    class _T:
        @staticmethod
        def monotonic():
            return clock[0]

    async def _tick(_p, ms=450):
        clock[0] += ms / 1000.0
        await asyncio.sleep(0)

    ns['time'] = _T
    ns['_settle'] = _tick       # the lifted _wait_for reads both from this namespace

    class P:
        pass

    ticks = {'n': 0}

    async def ready_on_third():
        ticks['n'] += 1
        return ticks['n'] >= 3

    t0 = clock[0]
    ok = asyncio.run(wait_for(P(), ready_on_third, 5000))
    check('it returns as soon as the condition is true', ok, True)
    check('and does not serve the rest of the budget', clock[0] - t0 < 1.0, True)

    clock[0] = 0.0

    async def never():
        return False

    t0 = clock[0]
    asyncio.run(wait_for(P(), never, 800))
    check('a condition that never comes still honours the old flat value as a ceiling',
          0.79 <= clock[0] - t0 <= 1.1, True)

print()
print('=== the flat pauses in the add path are gone ===')
add_wait = grab('_wait_until_added')
check('no flat 2.5s after pressing the final ADD ACCOUNT',
      'asyncio.sleep(2.5)' in add_wait, False)
check('it waits for the press to show instead',
      '_add_step_moved_on' in add_wait, True)
check('the poll tick is no longer 2s', '_settle(page, 2000)' in add_wait, False)
dup = grab('_email_already_present')
check('the duplicate check polls for the card instead of pausing 900ms',
      ('_settle(page, 900)' in dup, '_wait_for_fleet_card' in dup), (False, True))
clicker = grab('_click_by_text')
check('a verified click polls the predicate rather than asking once',
      '_wait_for(page, verify' in clicker, True)
handover = grab('handover_account_to_panel')
check('the panel navigation waits for the gate or the console',
      '_gate_or_console' in handover, True)
check('and the handover records per-phase timings',
      ("_phase(ph, steps, 'open+login')" in handover
       and "_phase(ph, steps, 'wait-for-connect')" in handover), True)

print()
print('=== main.py logs the whole handover, not the first 12 lines ===')
check('the [:12] truncation is gone',
      "(result.get('steps') or [])[:12]" in main_src, False)
check('every step is logged',
      "for step in (result.get('steps') or []):" in main_src, True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
