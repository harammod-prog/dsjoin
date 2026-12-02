"""Reproduce the "NOPECHA_API_KEY empty in .env" bug, then prove it is fixed.

The bug is not in .env and not in the Settings write. It is that the API process
caches the environment at import time, the bot inherits that cache, and
load_dotenv() in the child refuses to overwrite an existing variable - so a key
saved after startup never reaches the bot.

This exercises the real functions from api_store against a temporary .env.
"""
import ast
import os
import sys
import tempfile
import subprocess
import textwrap

src = open('api_store.py', encoding='utf-8').read()
tree = ast.parse(src)


def grab(name):
    for n in ast.walk(tree):
        if isinstance(n, ast.FunctionDef) and n.name == name:
            return ast.get_source_segment(src, n)
    raise SystemExit('missing function: ' + name)


tmp = tempfile.mkdtemp(prefix='envfix-')
ENV_FILE = os.path.join(tmp, '.env')

ns = {
    'os': os, 're': __import__('re'), 'subprocess': subprocess,
    'ENV_FILE': ENV_FILE,
    'ENV_WRITABLE': ('NOPECHA_API_KEY', 'GEMINI_API_KEY'),
    '_ENV_KEY_RE': __import__('re').compile(r'^[A-Z][A-Z0-9_]*$'),
    'ENV_KEY_ALIASES': {},
}
exec(grab('_parse_env_text'), ns)
exec(grab('_env_for_bot'), ns)
_env_for_bot = ns['_env_for_bot']

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


print()
print('=== 1. dotenv really does ignore an existing empty variable ===')
child = textwrap.dedent('''
    import os
    from dotenv import load_dotenv
    load_dotenv(os.environ['ENVPATH'])
    print(repr(os.environ.get('NOPECHA_API_KEY')))
''')
open(ENV_FILE, 'w', encoding='utf-8').write('NOPECHA_API_KEY=realkey1234567890\n')
e = dict(os.environ, ENVPATH=ENV_FILE, NOPECHA_API_KEY='')     # stale empty, inherited
r = subprocess.run([sys.executable, '-c', child], capture_output=True, text=True, env=e)
check('child with stale empty inherits empty', r.stdout.strip(), "''")

e2 = dict(os.environ, ENVPATH=ENV_FILE)
e2.pop('NOPECHA_API_KEY', None)
r2 = subprocess.run([sys.executable, '-c', child], capture_output=True, text=True, env=e2)
check('child with nothing set reads .env', r2.stdout.strip(), "'realkey1234567890'")

print()
print('=== 2. _env_for_bot layers the CURRENT .env over a stale environment ===')
os.environ['NOPECHA_API_KEY'] = ''                 # what the API process cached
built = _env_for_bot()
check('key handed to the bot', built.get('NOPECHA_API_KEY'), 'realkey1234567890')

print()
print('=== 3. a hand-edit after startup is picked up too ===')
open(ENV_FILE, 'w', encoding='utf-8').write('NOPECHA_API_KEY=edited-by-hand\n')
check('re-read at spawn time', _env_for_bot().get('NOPECHA_API_KEY'), 'edited-by-hand')

print()
print('=== 4. the bot now actually sees it end to end ===')
e3 = dict(_env_for_bot(), ENVPATH=ENV_FILE)
r3 = subprocess.run([sys.executable, '-c', child], capture_output=True, text=True, env=e3)
check('spawned child value', r3.stdout.strip(), "'edited-by-hand'")

print()
print('=== 5. launcher-settled values are NOT clobbered by .env ===')
open(ENV_FILE, 'w', encoding='utf-8').write(
    'NOPECHA_API_KEY=k\nPROGRESS_API_PORT=9999\nCHROME_PATH=C:/wrong/chrome.exe\n')
os.environ['PROGRESS_API_PORT'] = '8765'           # the port the app is really using
os.environ['CHROME_PATH'] = 'C:/right/chrome.exe'
out = _env_for_bot()
check('port kept from launcher', out.get('PROGRESS_API_PORT'), '8765')
check('chrome path kept from launcher', out.get('CHROME_PATH'), 'C:/right/chrome.exe')
check('credential still layered', out.get('NOPECHA_API_KEY'), 'k')

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
