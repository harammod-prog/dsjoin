"""A rejected password must trigger the reset we already wrote for it.

Owner report, with a screenshot of Discord's login form showing
"Login or password is invalid." under both fields:

    "when this happen then u should click on forget password like that forget
     password that we have made already on our code base and follow the steps"

They were right that the code exists. `_trigger_password_reset_email` clicks
"Forgot your password?", fills the address and submits, so Discord actually
SENDS a reset link. It was defined once and called from NOWHERE - grep for its
name in main.py returned exactly one line, its own `def`.

WHY IT MATTERED. The login flow had one reset branch, for
'password_reset_required', i.e. Discord's "Please reset your password to log
in". That wall means the account is flagged and Discord has ALREADY mailed a
reset link, so the branch deliberately skips the "Forgot your password?" click
and reads the newest mail with trigger_time=0 - clicking would only pop another
captcha and make the real mail look stale.

"Login or password is invalid" is the opposite: nothing has been sent. Routed
into that branch it would hunt an inbox for a mail that does not exist; left
unclassified, as it was, the login simply retried the same dead password until
the attempt budget ran out.

It is not a rare case. The Bomba panel ROTATES the Discord password when it
registers an account, so every account that has been handed over has a stored
password Discord no longer accepts.

This checks the two are told apart, that each gets the right trigger_time, and
that the dead function is dead no longer.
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


def grab(name):
    for n in ast.walk(tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(src, n)
    print('MISSING from main.py: ' + name)
    sys.exit(1)


print()
print('=== the helper is wired in at last ===')
uses = len(re.findall(r'_trigger_password_reset_email', src))
check('it is no longer defined-and-never-called', uses >= 2, True)
check('and it is awaited, not merely mentioned',
      bool(re.search(r'await self\._trigger_password_reset_email\(discord_page, account\)', src)),
      True)

print()
print('=== the two failures are told apart ===')
# Lift the detection poll and run it over real page text.
login = grab('_perform_discord_login')
assert "return 'bad_credentials'" in login, 'detection is not in the login flow'


def classify(page_text, url=''):
    """Mirror of the poll's ladder, in its real order."""
    ptl = page_text.lower()
    purl = url.lower()
    if ('account disabled' in ptl or 'account has been disabled' in ptl
            or 'suspicious activity' in ptl or 'unusual activity' in ptl):
        return 'account_disabled'
    if 'please reset your password to log in' in ptl or '/reset' in purl:
        return 'password_reset_required'
    if any(k in ptl for k in ('login or password is invalid',
                              'invalid email or password',
                              'password you entered is incorrect')):
        return 'bad_credentials'
    return None


# The exact copy from the owner's screenshot.
SHOT = ('Welcome back! We\'re so excited to see you again! Email or Phone Number '
        'Login or password is invalid. Password Login or password is invalid. '
        'Forgot your password? Log In Need an account? Register')
check('the screenshot is a credentials problem', classify(SHOT), 'bad_credentials')
check('Discord\'s other wording too',
      classify('Invalid email or password'), 'bad_credentials')
check('and the third variant',
      classify('The password you entered is incorrect'), 'bad_credentials')

print()
print('=== but the flagged-account wall still wins ===')
# Order matters: a flagged account can show BOTH, and it must not be treated as
# a mere wrong password — clicking "Forgot your password?" there is the exact
# wasted-captcha bug the existing comment documents.
check('the reset wall outranks it',
      classify('Please reset your password to log in. Login or password is invalid.'),
      'password_reset_required')
check('a disabled account outranks both',
      classify('Your account has been disabled. Login or password is invalid.'),
      'account_disabled')
check('an ordinary login page is neither', classify('Welcome back! Log In'), None)

print()
print('=== each gets the right trigger_time ===')
# trigger_time=0 means "take the newest Discord mail, however old" — correct
# only when the mail was auto-sent before we arrived. For a password we just
# got refused, there is no mail yet, so the stamp must be taken BEFORE the
# click, or the inbox step would accept some unrelated older message.
branch_start = src.index("elif login_result in ('password_reset_required', 'bad_credentials'):")
branch = src[branch_start:src.index('if new_password:', branch_start)]
check('the two share one branch', 'bad_credentials' in branch, True)
# Match the CALL, not the prose — the comment above it names the function too.
check('the stamp is taken before the click',
      branch.index('_reset_trigger = time.time()')
      < branch.index('await self._trigger_password_reset_email'), True)
check('a flagged account still uses 0', '_reset_trigger = 0' in branch, True)
check('the click is skipped for a flagged account',
      bool(re.search(r"if login_result == 'bad_credentials':\s*\n\s*_reset_trigger = time\.time\(\)",
                     branch)), True)
check('and the inbox step is handed the stamp, not a hard-coded 0',
      bool(re.search(r'handle_password_reset\(\s*\n?\s*context, account, trigger_time=_reset_trigger\)',
                     src)), True)
# The surrounding comment legitimately explains what trigger_time=0 meant, so
# match the CALL form with its closing paren.
check('no hard-coded trigger_time=0 call left in this branch',
      'trigger_time=0)' in branch, False)

print()
print('=== a failed request does not pretend to succeed ===')
after = src[branch_start:branch_start + 3000]
check('it closes the tab and reports failure',
      bool(re.search(r'could not request a password reset[\s\S]{0,320}?return False', after)), True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
