"""One press cap, one list — the copies had drifted and it span.

From the owner's AXIUM log, 2026-12-03:

    03:46:54,292  the gate text says to click "enter captcha" ... pressing it
    03:46:54,292  "Enter Captcha" already pressed 1x — retiring it
    03:46:54,326  (the same pair again)
    03:46:54,361  ... 03:46:54,393 ... 03:46:54,424

Five rounds in 132 milliseconds. Two pieces of code decided which controls are
ONE-SHOTS, each with its own copy of the word list:

  the PRESS path   capped "enter captcha" at 1 press (its list had 'captcha')
  the PICKER's
  exclusion set    used 3 (its list did not)

So the press path retired the control at one press and wrote 2 into the tally;
the exclusion set asked `2 >= 3`, said no, and handed the same control back;
the press path retired it again. Nothing advanced and the round budget was
spent before the captcha could be read.

The fix is that there is now ONE list and ONE function, `_press_cap`. This
test holds the two together: it checks the shared rule directly, and then
replays the AXIUM loop to show the retirement is visible to the picker on the
very next round.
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


class Caps:
    _ONE_SHOT_LABELS = grab_attr('_ONE_SHOT_LABELS')
    _PRESS_CAP_ONE_SHOT = grab_attr('_PRESS_CAP_ONE_SHOT')
    _PRESS_CAP_DEFAULT = grab_attr('_PRESS_CAP_DEFAULT')

    @classmethod
    def _press_cap(cls, label):
        lab = (label or '').lower()
        return (cls._PRESS_CAP_ONE_SHOT if any(w in lab for w in cls._ONE_SHOT_LABELS)
                else cls._PRESS_CAP_DEFAULT)


# Confirm the helper lifted above is what main.py actually ships, rather than a
# re-implementation that could agree with a bug.
body = None
for n in ast.walk(tree):
    if isinstance(n, ast.FunctionDef) and n.name == '_press_cap':
        body = ast.get_source_segment(src, n)
if body is None:
    print('MISSING from main.py: _press_cap')
    sys.exit(1)

print()
print('=== the shipped rule ===')
check('_press_cap reads the shared list',
      '_ONE_SHOT_LABELS' in body, True)
check('and the shared caps',
      '_PRESS_CAP_ONE_SHOT' in body and '_PRESS_CAP_DEFAULT' in body, True)

print()
print('=== one-shot controls get exactly one press ===')
for label in ('Verify', 'Enter Captcha', 'Open Captcha', 'I am human',
              'Unlock', 'Get Access', 'Start Verification', 'VERIFICATION'):
    check('%-20r -> 1' % label, Caps._press_cap(label), 1)

print()
print('=== ordinary controls keep the generous cap ===')
for label in ('Continue', 'Next', 'Agree', 'Submit', 'Done', ''):
    check('%-20r -> 3' % label, Caps._press_cap(label), 3)

print()
print('=== the AXIUM loop, replayed ===')
# This is the whole bug in six lines: press, retire, then ask the question the
# PICKER asks. Before the fix the second answer was False and the loop span.
label = 'Enter Captcha'
key = ('button', label.lower().strip()[:40])
presses = {}

cap = Caps._press_cap(label)
check('the press path caps it at', cap, 1)
presses[key] = presses.get(key, 0) + 1          # round 4: pressed once
check('after one press it is at its cap', presses[key] >= cap, True)

# The retire branch bumps the tally past the cap to keep it excluded.
presses[key] = cap + 1
# ...and THIS is what the picker is given.
excluded = {k for k, n in presses.items() if n >= Caps._press_cap(k[1])}
check('the picker now sees it as retired', key in excluded, True)

# The old code built that set with a hard-coded 3 and no 'captcha'.
old_excluded = {k for k, n in presses.items()
                if n >= (1 if any(w in k[1] for w in
                                  ('verify', 'verification', 'i am human', 'unlock',
                                   'get access', 'gain access', 'start')) else 3)}
check('the OLD rule did not — which is the spin', key in old_excluded, False)

print()
print('=== and the drift cannot come back ===')
# The invariant is not "this word list appears once" — main.py has other,
# legitimately different lists of verification-ish words (the deterministic
# button fallback matches 'accept' and 'continue' and must NOT match 'start' or
# 'captcha'). The invariant is that NOTHING decides a press cap except
# _press_cap, so the press path and the picker's exclusion set cannot disagree
# again, whatever words either list holds.
check('nothing computes a cap inline any more',
      bool(re.search(r"n >= \(1 if any\(", src)), False)
callers = len(re.findall(r"self\._press_cap\(", src))
check('both the press path and the exclusion set go through it', callers, 2)
check('the exclusion set is built from it',
      bool(re.search(r"_capped = \{k for k, n in _label_presses\.items\(\)\s*\n"
                     r"\s*if n >= self\._press_cap\(k\[1\]\)\}", src)), True)
check('and the press path too',
      bool(re.search(r"_cap = self\._press_cap\(_label\)", src)), True)
check("'captcha' is in the shared list — the word the old copy was missing",
      'captcha' in Caps._ONE_SHOT_LABELS, True)

print()
print('=== a retired pick cannot spin the round loop for free ===')
check('there is a consecutive-spin guard', '_retired_spins' in src, True)
check('it is reset by real progress',
      bool(re.search(r"_retired_spins = 0\n\s*_screen_used\.add", src)), True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
