"""Prefer Discord's one-click login link over resetting the password.

Owner, with the GMX message open:

    "check again the mail message of password reset that u get in the gmx mail
     of that account, so we can login directly without changing the password...
     u can click directly on log in to discord button instead of reseting"

The email reads "Click the link below to log in to your Discord account. This
link is valid for 10 minutes." and carries a **Log In to Discord** button. It
signs the account in without touching the password, which is better than a
reset in three concrete ways:

  * nothing new to store, so accounts.json cannot end up holding a password
    Discord was never told about (the exact corruption found earlier today);
  * no exposure to Discord's password-reset rate limit - and
    "DISCORD RATE-LIMITED THE PASSWORD RESET" is the error the Bomba panel has
    been reporting on every handover;
  * it cannot stall on the "Change Your Password" form, which is where the
    owner caught it frozen with the field filled and the button unpressed.

The reset link stays as the fallback. What this checks is that the login link
is taken FIRST when the inbox has one, that it is recognised at all (the task's
subject filter used to exclude the email outright, so the body was never even
opened), and that taking it does not rewrite the password.
"""
import ast
import re
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

src = open('main.py', encoding='utf-8').read()
tree = ast.parse(src)

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


def grab_attr(name):
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign):
            for t in n.targets:
                if isinstance(t, ast.Name) and t.id == name:
                    return ast.literal_eval(n.value)
    print('MISSING from main.py: ' + name)
    sys.exit(1)


print()
print('=== the email is selectable at all ===')
# It used to be filtered out before the body was ever opened: the 'reset' task
# matched only reset/disabled subjects, so a mailbox holding ONLY a login link
# looked empty and the whole flow failed.
SUBJ = grab_attr('_TASK_SUBJECT_RE')
reset_re = re.compile(SUBJ['reset'], re.I)
check('"Log in to Discord" matches the reset task',
      bool(reset_re.search('Log in to Discord')), True)
check('and the capitalisation Discord actually sends',
      bool(reset_re.search('Log In to Discord')), True)
check('the reset subjects still match',
      bool(reset_re.search('Reset your Discord password')), True)
check('so does the disabled-account one',
      bool(reset_re.search('Your account has been disabled for suspicious activity')), True)
# It must not swallow unrelated Discord mail, or the reset flow would open the
# wrong message and sit there.
check('a verify-email is NOT claimed by the reset task',
      bool(reset_re.search('Verify Email Address for Discord')), False)
check('nor a new-location notice',
      bool(reset_re.search('New login location detected')), False)

print()
print('=== the login link is tried before the reset link ===')
body = None
for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
        seg = ast.get_source_segment(src, n) or ''
        if 'Reset Password button not found in the email body' in seg:
            body = seg
            break
if body is None:
    print('MISSING: the email-body button handler')
    sys.exit(1)

check('the login link is looked for', '_login_js' in body, True)
# Compare the two CODE blocks: "Reset Password" also appears in the function's
# own prose, which would make this pass for the wrong reason.
check('and it comes first',
      body.index('_login_js') < body.index("js_click = '''"), True)
check('taking it is recorded', "self._login_link_used = True" in body, True)
check('the flag starts false each time', "self._login_link_used = False" in body, True)
check('the reset link is still there as the fallback',
      'reset\\s*password' in body or 'reset\\\\s*password' in body, True)

print()
print('=== the JS matches what Discord sends ===')
m = re.search(r"_login_js = r'''(.*?)'''", src, re.S)
if not m:
    print('MISSING: _login_js')
    sys.exit(1)
js = m.group(1)
# The button text, and the href shapes a login link uses.
check('it matches the button label', bool(re.search(r'log\\\\s\*in to discord', js)) or
      'log\\s*in to discord' in js, True)
check('and falls back to the link shape', '/login?token=' in js.replace('\\', ''), True)
check('it clicks what it finds', 'hit.click()' in js, True)

print()
print('=== taking it must not rewrite the password ===')
h = None
for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == 'handle_password_reset':
        h = ast.get_source_segment(src, n)
if h is None:
    print('MISSING: handle_password_reset')
    sys.exit(1)
check('the flag is cleared per call', 'self._login_link_used = False' in h, True)
check('and checked before anything is written',
      h.index('_login_link_used') < h.index('_rewrite_account_password'), True)
check('the existing password is returned unchanged',
      'return account.discord_password' in h, True)
check('accounts.json is only rewritten on a REAL reset',
      h.count('_rewrite_account_password'), 1)

print()
print('=== and the caller is not left hunting for a reset form ===')
# The login link lands on the app, not on /reset. Looking for a password field
# there would spin until the 20s timeout and then report failure on a session
# that is actually signed in.
page_fn = None
for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
        seg = ast.get_source_segment(src, n) or ''
        if 'Found Discord reset page' in seg:
            page_fn = seg
            break
check('a signed-in page short-circuits',
      bool(re.search(r"_login_link_used.*False\) or 'channels/' in", page_fn or '')), True)
check('before the reset form is looked for',
      (page_fn or '').index('_login_link_used')
      < (page_fn or '').index('Found Discord reset page'), True)

print()
print('=== and the one-time-login interstitial is clicked through ===')
# The link lands on /login/one-time?token=… and Discord asks for the DESKTOP
# app first: "We couldn't find the Discord app on your device, but you can log
# in using the web version" + a single Continue in Browser button. Without that
# click the page waits there for ever and no session is established — the owner
# caught it sitting on exactly that screen.
fn = page_fn or ''
check('it looks for the interstitial', 'continue in browser' in fn.lower(), True)
check('and the other wordings Discord uses',
      'open in browser' in fn.lower() and 'use the web' in fn.lower(), True)
check('it clicks, rather than just detecting', 'b.click();' in fn, True)
check('it polls instead of sleeping a flat guess',
      '_one_time_deadline' in fn, True)
check('a session already in the app skips it',
      "if 'channels/' in _u:" in fn and 'break' in fn, True)
check('and it waits for the app after clicking',
      "wait_for_url('**/channels/**'" in fn, True)

print()
print('=== the interstitial is swept for globally, not just in one flow ===')
# It was first handled inside the password-reset flow, and the owner hit it
# again immediately on a tab that flow never touches. The page can be opened by
# the GMX branch, by the Bomba handover's recovery, or by Discord itself, so
# the only reliable scope is every tab, every keepalive tick.
sweep = None
for n in ast.walk(tree):
    if isinstance(n, ast.AsyncFunctionDef) and n.name == '_clear_login_interstitials':
        sweep = ast.get_source_segment(src, n)
check('there is a context-wide sweep', sweep is not None, True)
check('it walks every tab', 'for p in context.pages' in (sweep or '')
      or 'list(context.pages)' in (sweep or ''), True)
check('and only touches the DOM on that page',
      "'/login/one-time' not in _u" in (sweep or ''), True)
check('it clicks', 'b.click();' in (sweep or ''), True)
# TWO call sites, and the second is the one that matters. The keepalive covers
# an account that is joining; an account stuck in LOGIN or in the password
# reset never reaches the keepalive, and that is exactly where it gets stuck —
# measured on the owner's run, two workers parked on unanswered one-time-login
# pages while the two that were joining sat correctly on their first tab. So a
# background sweeper runs on its own clock for the life of the context.
check('the keepalive runs it, and so does the sweeper',
      src.count('await self._clear_login_interstitials(context)'), 2)
check('the sweeper is started before the login wait',
      src.index('self._start_interstitial_sweeper(page.context)')
      < src.index('Wait for login form / authorize-ip'), True)
check('it is idempotent',
      "getattr(context, '_interstitial_task', None) is not None" in src, True)
for _i, _c in enumerate(
        [m.start() for m in re.finditer(r'await self\._clear_login_interstitials\(context\)', src)]):
    check('call site %d cannot raise into its caller' % (_i + 1),
          'except Exception:' in src[_c:_c + 160], True)

print()
print('=== the one-time page is accepted as the destination ===')
# The login link lands on /login/one-time (then /channels/), never on /reset.
# The tab finder only matched /reset, so it ran its full 45s, declared the page
# missing, and the caller restarted the whole GMX flow — requesting ANOTHER
# login link each time. Four successful sign-ins in two minutes were thrown
# away that way on 2026-12-03 06:13-06:15, spending the same rate limit the
# password reset draws on.
finder = None
for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
        seg = ast.get_source_segment(src, n) or ''
        if 'Discord reset page not found in open tabs' in seg:
            finder = seg
            break
check('the tab finder exists', finder is not None, True)
check('it accepts /login/one-time', "'/login/one-time' in url" in (finder or ''), True)
check('and the app it redirects to', "'/channels/' in url" in (finder or ''), True)
check('only when the login link was actually taken',
      "_login_link_used" in (finder or ''), True)
# The /reset match must still win for a genuine reset.
check('the reset tab is still matched first',
      (finder or '').index("'/reset' in url")
      < (finder or '').index("'/login/one-time' in url"), True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
