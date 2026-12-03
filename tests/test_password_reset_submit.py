"""The reset must actually happen before we save the password.

Owner screenshot: Discord's "Change Your Password" page, the New Password field
full, the Change Password button unpressed, nothing moving. The log for that
same minute claimed the opposite:

    05:06:38  ✅ Filled new password (single field)
    05:06:38  ✅ Submitted new password
    05:06:41  ⏳ Waiting for Discord to confirm reset and log in...
    05:07:42  ✅ Password reset complete (final URL: https://discord.com/reset#token=…)
    05:07:42  ✅ Updated accounts.json with new password for <account>

TWO FAULTS, AND THE SECOND IS THE DANGEROUS ONE.

1. "Submitted" meant "btn.click() did not raise". Playwright reports success
   for a click that lands on a button React has not wired up yet, so the form
   was never submitted and nothing noticed.

2. After waiting 60s for a redirect, the fallback was

       if 'discord.com' in reset_page.url: return True

   and discord.com is in the RESET page's own URL. So a reset that plainly did
   not happen reported success — and the caller then wrote that password into
   accounts.json and tried to log in with it. The file ends up holding a
   password Discord was never told about, which locks the account out of the
   one credential we had. A bare `return True` underneath did the same for
   every other case.

This checks that a submit is confirmed by the page reacting, and that a page
still sitting on /reset is reported as the failure it is.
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


reset = None
for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
        seg = ast.get_source_segment(src, n) or ''
        if 'Waiting for Discord to confirm reset' in seg:
            reset = seg
            break
if reset is None:
    print('MISSING: the Discord reset-page handler')
    sys.exit(1)

print()
print('=== a stuck reset page is a failure ===')
# Match it as CODE (line start + indentation). The comment above the new
# fallback quotes the old line verbatim to explain the bug, and that mention
# must not read as the bug still being there.
check('the discord.com-in-the-url fallback is gone as code',
      any(ln.strip() == "if 'discord.com' in reset_page.url:"
          for ln in reset.splitlines()), False)
check('still on /reset is reported as failed',
      bool(re.search(r"if '/reset' in _final or 'token=' in _final:[\s\S]{0,420}?return False",
                     reset)), True)
check('the unconfirmed case says so and fails',
      'treating it as failed' in reset, True)
check('and the handler no longer ends on a bare success',
      reset.rstrip().endswith('return False')
      or bool(re.search(r'treating it as failed[\s\S]{0,160}?return False', reset)), True)
# The three REAL successes must survive.
check('the app loading is still a success',
      "'channels/@me' in current_url" in reset, True)
check('being asked to sign in again is still a success',
      "Discord is asking for a fresh sign-in" in reset, True)
check('a disabled account is still terminal',
      "'account has been disabled' in text_lower" in reset, True)

print()
print('=== the submit is confirmed, not assumed ===')
check('the form state is read back', 'async def _reset_form_state()' in reset, True)
check('the button must be enabled before it is pressed',
      "_st.get('hasBtn') and not _st.get('busy')" in reset, True)
check('the press is retried when nothing moves',
      bool(re.search(r"for _attempt in range\(3\)", reset)), True)
check('a form that never submits fails loudly',
      bool(re.search(r"would not submit[\s\S]{0,180}?return False", reset)), True)
check('Enter is tried as a second route',
      "keyboard.press('Enter')" in reset, True)

print()
print('=== the "did anything move?" rule ===')
# Lifted from the shipped condition so the test cannot drift from it.


def moved(before, after):
    return bool(
        not after
        or after.get('url') != before.get('url')
        or after.get('busy')
        or not after.get('hasForm')
        or after.get('error'))


FORM = {'url': 'https://discord.com/reset#token=abc', 'hasForm': True,
        'hasBtn': True, 'busy': False, 'error': False}

check('nothing changed -> the click did not take', moved(FORM, dict(FORM)), False)
check('the button went busy -> it took',
      moved(FORM, dict(FORM, busy=True)), True)
check('the form went away -> it took',
      moved(FORM, dict(FORM, hasForm=False)), True)
check('the url moved -> it took',
      moved(FORM, dict(FORM, url='https://discord.com/login')), True)
# An error IS a reaction: Discord answered. The caller's own checks then decide
# what it means, and retrying the click would only re-trigger it.
check('Discord printing an error -> it took',
      moved(FORM, dict(FORM, error=True)), True)
check('an unreadable page -> assume it took, do not hammer it',
      moved(FORM, {}), True)

print()
print('=== the exact failure from the log ===')
# Field filled, button unpressed, url unchanged for the whole wait. That must
# now end in False, so accounts.json is never written.
stuck = dict(FORM)
check('the owner\'s case is not a success', moved(FORM, stuck), False)
check('and its url still looks like the reset page',
      '/reset' in stuck['url'] or 'token=' in stuck['url'], True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
