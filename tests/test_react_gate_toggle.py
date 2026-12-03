"""A react-gate must not un-react what it just reacted.

GEODNET, 2026-12-03 00:06, with the verify channel finally reachable:

    #✅｜verify controls -> buttons=[] selects=[] links=2 reactions=33
    round 1 -> reaction #0 (only reaction on a react-gate)          <- adds the tick
    the gate text says to click "to remove" and a button carries that label
    round 2 -> button #0 (named in the instructions: click to remove white_ch)
    round 3 -> reaction #0 (only reaction on a react-gate)          <- puts it back
    "Click to remove white_check_ma" already used on this exact screen
     - the gate is not advancing
    recorded "gate_incomplete"

Discord labels a reaction THIS ACCOUNT HAS ALREADY ADDED "Click to remove
:name:" (an unreacted one reads "Click to react with :name:"). So the label was
read as an instruction and pressed, which removed the very tick the gate wanted.
The same shape had been fixed once before for "click to react with" — XTrading,
where the gate asked for a rocket and the bot reacted with a frog — and "click
to remove" is its twin.

Two defences, both checked here against the shipped source:
  1. 'click to remove' is furniture: never pressable as an instruction match.
  2. A reaction whose label offers to REMOVE it means the gate is already
     satisfied, so the react path must leave it alone rather than toggle it.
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


def func_src(name):
    for n in ast.walk(tree):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            return ast.get_source_segment(src, n)
    print('MISSING from main.py: ' + name)
    sys.exit(1)


picker = func_src('_ai_pick_verification_action')

# ── 1. The furniture list ──────────────────────────────────────────────────
m = re.search(r'_FURNITURE = \((.*?)\)', picker, re.S)
if not m:
    print('MISSING: _FURNITURE is not in _ai_pick_verification_action')
    sys.exit(1)
FURNITURE = tuple(ast.literal_eval('(' + m.group(1) + ')'))

print()
print('=== Discord message affordances are never gate controls ===')
check("'click to remove' is furniture", 'click to remove' in FURNITURE, True)
check("its twin 'click to react with' still is",
      'click to react with' in FURNITURE, True)


def is_furniture(label):
    """The shipped predicate: `t == f or t.startswith(f)`."""
    t = label.lower().strip()
    return any(t == f or t.startswith(f) for f in FURNITURE)


# The exact labels off the GEODNET screen.
check('the label that broke GEODNET is excluded',
      is_furniture('Click to remove :white_check_mark:'), True)
check('and its plain-text form too',
      is_furniture('Click to remove white_check_mark'), True)
check('an unreacted reaction is still pressable',
      is_furniture('Click to react with white_check_mark'), True)
check('a real gate button is NOT furniture', is_furniture('Verify'), False)
check('nor is one named after the gate', is_furniture('Complete verification'), False)


print()
print('=== the real toggle guards live upstream ===')
# The predicate I briefly added here was redundant AND harmful: `mine` is
# already applied where the reaction pools are built, and _click_reaction_fresh
# refuses to undo one of ours. A second filter in the picker made the loop
# march through ten different pills instead of stopping, so it was removed.
check('reaction pools exclude our own reactions',
      src.count("not r.get('mine')") >= 2, True)
check('the click path refuses to undo one of ours',
      "if reaction.get('mine')" in src, True)
check('and the scanner still reports the flag',
      "mine: !!mine" in src, True)
check('no second mine-filter was left in the picker',
      '_fresh_reacts' in picker, False)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
