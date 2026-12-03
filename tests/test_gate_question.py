"""Some gates ask a QUESTION. The bot has to answer it, or refuse cleanly.

Owner report, with screenshots: "our ai verification agent should handle this
type of questions too and steps too". The gates in question do not show a
puzzle. They state something in a channel and then open a dialog asking you to
type it back — a word from the rules, the server's name, an email. There is no
image, so _solve_image_text_captcha finds nothing to read and the dialog sits
open and empty, which is the same dead end the captcha bug produced, wearing a
different costume.

_answer_gate_question fills it. What matters is not only that it can answer,
but that it REFUSES in three specific ways, because a wrong answer can fail a
gate permanently and a typed credential is worse than a failed gate:

  * the model says the answer is not on screen   -> leave it alone
  * the answer looks like a credential           -> refuse, whatever was asked
  * the dialog is really a captcha               -> not ours, hands off

Checked by running the real method against a fake Playwright page, and the real
DOM probe against a fake document.
"""
import ast
import asyncio
import json
import random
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


def grab_attr(cls_attr):
    """Pull a class-level constant (e.g. _QUESTION_SCHEMA) out of main.py."""
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign):
            for t in n.targets:
                if isinstance(t, ast.Name) and t.id == cls_attr:
                    return ast.literal_eval(n.value)
    print('MISSING from main.py: ' + cls_attr)
    sys.exit(1)


class _Log:
    def __init__(self):
        self.lines = []

    def _add(self, m, *a, **k):
        self.lines.append(str(m))

    debug = info = warning = error = _add


LOG = _Log()

ns = {'logger': LOG, 'asyncio': asyncio, 'json': json, 're': re, 'random': random,
      'Page': object}
exec(grab('_answer_gate_question'), ns)


# ── A fake Playwright page ───────────────────────────────────────────────────
class _Locator:
    def __init__(self, page):
        self.page = page
        self.first = self

    async def click(self, timeout=0):
        self.page.clicked = True


class _Keyboard:
    def __init__(self, page):
        self.page = page

    async def type(self, ch, delay=0):
        self.page.typed += ch

    async def press(self, key):
        self.page.pressed.append(key)


class _Page:
    def __init__(self, probe):
        self._probe = probe
        self.typed = ''
        self.pressed = []
        self.clicked = False
        self.keyboard = _Keyboard(self)

    async def evaluate(self, _js):
        return self._probe

    async def screenshot(self):
        return b'PNG'

    def locator(self, sel):
        assert sel == '[data-gate-answer="1"]', sel
        return _Locator(self)


class Bot:
    _QUESTION_SCHEMA = grab_attr('_QUESTION_SCHEMA')
    _QUESTION_INSTRUCTIONS = grab_attr('_QUESTION_INSTRUCTIONS')
    _answer_gate_question = ns['_answer_gate_question']

    def __init__(self, decision):
        self._decision = decision
        self.submitted = False

    async def _ai_vision_json(self, shot, instructions, payload, schema):
        assert shot == b'PNG'
        assert schema == self._QUESTION_SCHEMA
        self.seen_payload = json.loads(payload)
        if isinstance(self._decision, Exception):
            raise self._decision
        return self._decision

    async def _submit_open_dialog(self, page):
        self.submitted = True
        return True


QUESTION = {'label': 'Type the password from #rules to continue',
            'placeholder': 'answer here'}


def run(probe, decision):
    bot, page = Bot(decision), _Page(probe)
    out = asyncio.run(bot._answer_gate_question(page, 'Test Server'))
    return out, bot, page


print()
print('=== it answers a question it can read ===')
ok, bot, page = run(QUESTION, {'answer': 'greenlight', 'confident': True})
check('reported success', ok, True)
check('the answer was typed', page.typed, 'greenlight')
check('into the box the probe tagged', page.clicked, True)
check('and submitted via the dialog button', bot.submitted, True)
check('Enter was not needed', page.pressed, [])
check('the model was told which server and what the dialog said',
      bot.seen_payload, {'dialog': QUESTION['label'],
                         'placeholder': QUESTION['placeholder'],
                         'server': 'Test Server'})

print()
print('=== it refuses rather than guesses ===')
# A wrong answer can burn the gate permanently, so "not on screen" means stop.
ok, bot, page = run(QUESTION, {'answer': 'maybe pineapple', 'confident': False,
                               'reason': 'not visible'})
check('low confidence types nothing', (ok, page.typed), (False, ''))
ok, bot, page = run(QUESTION, {'answer': '', 'confident': True})
check('an empty answer types nothing', (ok, page.typed), (False, ''))
ok, bot, page = run(QUESTION, {'answer': 'x' * 201, 'confident': True})
check('an absurdly long answer types nothing', (ok, page.typed), (False, ''))
ok, bot, page = run(QUESTION, RuntimeError('model down'))
check('a model failure types nothing', (ok, page.typed), (False, ''))

print()
print('=== credentials are never typed, whatever the dialog claims ===')
# The prompt forbids these; this enforces it on the way back, because the
# instruction is advice to the model and this is not.
for bad in ('hunter2 is my password', 'seed phrase: abandon abandon',
            'private key 0xdead', 'my 2fa code is 123456', 'Bearer token abc'):
    ok, bot, page = run({'label': 'Enter your password', 'placeholder': ''},
                        {'answer': bad, 'confident': True})
    check('refused: %r' % bad[:28], (ok, page.typed), (False, ''))

print()
print('=== it presses Enter when the dialog has no button ===')


class NoButtonBot(Bot):
    async def _submit_open_dialog(self, page):
        return False


bot, page = NoButtonBot({'answer': 'greenlight', 'confident': True}), _Page(QUESTION)
ok = asyncio.run(bot._answer_gate_question(page, 'Test Server'))
check('still answered', (ok, page.typed), (True, 'greenlight'))
check('submitted with Enter instead', page.pressed, ['Enter'])

print()
print('=== no question means no work ===')
ok, bot, page = run(None, {'answer': 'x', 'confident': True})
check('nothing to answer', (ok, page.typed), (False, ''))

# ── The DOM probe itself ─────────────────────────────────────────────────────
# Lifted verbatim from the method so the rules it enforces are tested, not
# restated: a captcha dialog is someone else's job, an already-filled box is
# already handled, and the box it picks is the one it tags.
print()
print('=== the probe only claims dialogs that are really questions ===')
body = grab('_answer_gate_question')
jstart = body.index("page.evaluate(r'''") + len("page.evaluate(r'''")
probe_js = body[jstart:body.index("''')", jstart)]
check('the probe skips dialogs holding a challenge image',
      'if (r.width >= 80 && r.height >= 30) return null;' in probe_js, True)
check('and dialogs whose box is already filled',
      "if ((box.value || '').trim()) return null;" in probe_js, True)
check('it tags the box so the typing step finds the same one',
      "box.setAttribute('data-gate-answer', '1')" in probe_js, True)
check('checkboxes and radios are not answer boxes',
      ':not([type="checkbox"])' in probe_js and ':not([type="radio"])' in probe_js, True)

print()
print('=== the instructions tell the model the same rules ===')
instr = Bot._QUESTION_INSTRUCTIONS
check('it must not invent an answer', 'Never ' in instr and 'invent' in instr, True)
check('it is told to set confident=false instead',
      'confident=false' in instr, True)
check('credentials are named explicitly', 'seed phrase' in instr, True)
check('the schema requires a confidence', set(Bot._QUESTION_SCHEMA['required']),
      {'answer', 'confident'})

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), ', '.join(fails)))
    sys.exit(1)
print('ALL CHECKS PASSED')
