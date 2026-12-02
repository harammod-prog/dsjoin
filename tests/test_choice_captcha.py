"""Exercise the REAL _snap_to_option / _edit_distance / filters out of main.py.

main.py is 29k lines and imports the world, so importing it is not an option.
The relevant methods are lifted out of the source by AST and executed in a bare
class, so these tests run the code that actually ships.
"""
import ast
import re
import sys

src = open('main.py', encoding='utf-8').read()
tree = ast.parse(src)

WANT_FUNCS = {'_edit_distance', '_snap_to_option'}
WANT_ATTRS = {'_CHOICE_FURNITURE', '_CHOICE_CODE_RE'}
found_funcs, found_attrs = {}, {}
NL = chr(10)

for node in ast.walk(tree):
    if isinstance(node, ast.ClassDef):
        for item in node.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name in WANT_FUNCS:
                deco = ''
                for d in item.decorator_list:
                    deco += '@' + ast.get_source_segment(src, d) + NL
                found_funcs[item.name] = deco + ast.get_source_segment(src, item)
            if isinstance(item, ast.Assign):
                for t in item.targets:
                    if isinstance(t, ast.Name) and t.id in WANT_ATTRS:
                        found_attrs[t.id] = ast.get_source_segment(src, item)

missing = (WANT_FUNCS - set(found_funcs)) | (WANT_ATTRS - set(found_attrs))
if missing:
    print('MISSING from main.py:', missing)
    sys.exit(1)

body = NL.join(list(found_attrs.values()) + list(found_funcs.values()))
body = NL.join('    ' + l if l.strip() else l for l in body.splitlines())
ns = {'re': re}
exec('class C:' + NL + body, ns)
C = ns['C']

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: got %r, want %r' % ('PASS' if ok else 'FAIL', name, got, want))
    if not ok:
        fails.append(name)


OPTS = ['UMV3M', 'CMVDH', 'C36DN', 'PMVDH']   # the real Lightchain round
TRUTH = 'CMVDH'

print()
print('=== the exact gate from the screenshot (picture reads CMVDH) ===')
check('exact',             C._snap_to_option('CMVDH', OPTS), TRUTH)
check('lowercase',         C._snap_to_option('cmvdh', OPTS), TRUTH)
check('whitespace/quotes', C._snap_to_option('  "CMVDH" ', OPTS), TRUTH)
check('spelled out',       C._snap_to_option('C M V D H', OPTS), TRUTH)

print()
print('=== one-glyph misreads should still land on the right option ===')
check('D read as O (CMVOH)', C._snap_to_option('CMVOH', OPTS), TRUTH)
# G is one edit from BOTH CMVDH and PMVDH, so this is genuinely ambiguous
# and must be discarded rather than guessed.
check('C/P ambiguous (GMVDH)', C._snap_to_option('GMVDH', OPTS), '')

print()
print('=== genuinely ambiguous reads must be DISCARDED, not guessed ===')
check('tie CMVDH/PMVDH',     C._snap_to_option('MVDH', OPTS), '')
check('far from everything', C._snap_to_option('ZZZZZ', OPTS), '')
check('empty',               C._snap_to_option('', OPTS), '')
check('garbage punctuation', C._snap_to_option('---', OPTS), '')

print()
print('=== a decoy that IS the reading is returned as itself ===')
check('decoy exact',       C._snap_to_option('PMVDH', OPTS), 'PMVDH')
check('digit decoy exact', C._snap_to_option('C36DN', OPTS), 'C36DN')

print()
print('=== elimination: once CMVDH is gone, CMVOH must not snap to it ===')
LIVE = ['UMV3M', 'C36DN', 'PMVDH']
check('no longer offered', C._snap_to_option('CMVOH', LIVE), '')

print()
print('=== button label filter (furniture vs codes) ===')


def is_option(label):
    if label.lower() in C._CHOICE_FURNITURE:
        return False
    if not C._CHOICE_CODE_RE.match(label):
        return False
    if len(set(label.lower())) < 2:
        return False
    return True


for lbl, want in [('UMV3M', True), ('CMVDH', True), ('C36DN', True), ('PMVDH', True),
                  ('Verify', False), ('FAQ', False), ('Dismiss message', False),
                  ('Okay', False), ('Learn more', False), ('Answer', False),
                  ('Continue', False), ('', False), ('----', False), ('AAAA', False)]:
    check('label %r' % lbl, is_option(lbl), want)

print()
print('=== edit distance sanity ===')
check('identical', C._edit_distance('abc', 'abc'), 0)
check('one sub',   C._edit_distance('abc', 'abd'), 1)
check('one del',   C._edit_distance('abc', 'ab'), 1)
check('empty',     C._edit_distance('', 'abc'), 3)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
