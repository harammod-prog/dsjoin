"""The join tab must be the one in front, and must get it back when it loses it.

Owner, three times over:

    "u should click on the first tab instead of second tab so the joining
     servers begins do u understand???"
    "when the looking on first tab gets changed after a while to another tab
     ... it should be auto recovered to the first tab after a while so it keeps
     joining and doesnt stop ... this only happens if we are already loggedin,
     and the account is already joining servers and verifying servers"

WHY IT MATTERS. The window holds two Discord tabs: tab 1, which the bomba
extension joins on, and the bot's verification tab. Only one can be selected,
and Chrome only lays out and scrolls the selected one promptly. A join flow
running in a background tab hunts for the + button, the invite dialog and the
Join button in a UI that has stopped keeping itself current — which is the
"Create Your Server dialog did not open" / "invite input not found" family of
failures. Clicking the tab by hand made joining start again, which is exactly
the owner's report.

THREE PARTS, and the first two were fighting each other:

  1. the extension selects its own tab before each join;
  2. the bot used to take it straight back from two COSMETIC places — after
     closing a captcha image ("keeps the window tidy") and after a gate ("make
     sure Discord is the tab in front again"). The bot runs those far more
     often than a join happens, so the verify tab won essentially always;
  3. between joins nothing re-asserted it at all, so any other tab that took
     the front kept it indefinitely.

Nothing is lost by the bot letting go: bring_to_front() changes which tab a
HUMAN sees, and Playwright drives a page over CDP whether or not it is
selected, so verification is unaffected.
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
print('=== the keepalive restores the join tab ===')
check('it brings tab 1 to the front', 'await page.bring_to_front()' in ka, True)
# `page` in the keepalive IS the extension's join tab; the verify tabs are
# separate Page objects, so this must not be a verify tab.
check('and it is the JOIN tab, not a verify tab',
      bool(re.search(r'await page\.bring_to_front\(\)', ka))
      and 'await _cp.bring_to_front()' not in ka, True)

print()
print('=== but not while the account cannot join anyway ===')
# Stealing the front for an account at Discord's cap would take the window away
# from whatever IS working, for no gain.
_front = ka.index('await page.bring_to_front()')
_guard = ka[max(0, _front - 400):_front]
check('it is guarded on the cap set', '_cap_confirmed' in _guard, True)
check('and on the tab still being open', 'page.is_closed()' in _guard, True)

print()
print('=== and the bot no longer fights it ===')
# The two cosmetic calls that used to undo the extension's own selection.
check('the captcha-image cleanup does not grab the front',
      '_VERIFY_TAB_FRONT_NOTE' in src, True)
# Match the CALL. The comment left in its place says "NO bring_to_front HERE
# EITHER", which names it without doing it.
check('no bring_to_front CALL after closing leftover verify tabs',
      bool(re.search(r'closed \{closed\} leftover[\s\S]{0,260}?await page\.bring_to_front\(\)',
                     src)), False)
check('and the comment explains why it is gone',
      'NO bring_to_front HERE EITHER' in src, True)
# The reset flow keeps its one: a page the operator may need to look at, and no
# join is in flight during a reset.
check('the password-reset page keeps its own',
      'await reset_page.bring_to_front()' in src, True)

print()
print('=== the extension selects its tab too ===')
ext = open('extensions/bomba-rejoin/background.js', encoding='utf-8').read()
check('before the debugger drives it',
      ext.index('chrome.tabs.update(tabId, { active: true })')
      < ext.index("chrome.debugger.attach(debuggee, '1.3')",
                  ext.index('chrome.tabs.update(tabId, { active: true })') - 3000), True)
check('and it never focuses the WINDOW (that would steal the desktop)',
      bool(re.search(r'chrome\.windows\.update\([^)]*focused', ext)), False)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
