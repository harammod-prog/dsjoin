"""Exercise the account-identity guard lifted straight out of main.py.

The bug this covers: the login path accepted ANY live Discord session purely
because the URL contained "channels/", without asking whose it was. A Chrome
profile is reused across accounts, so the session on screen is very often the
PREVIOUS account's. Observed live: the dashboard showed worker-account@example.com
while Discord's own Account Info read other-account@example.com - two different
accounts, both in the fleet. The bot then saved the wrong token under the right
email and joined servers as the wrong account.

main.py is 29k lines and imports the world, so the two helpers are lifted by
AST and run against stub pages. That keeps the test honest: it runs the shipped
source, not a paraphrase.
"""
import ast
import asyncio
import sys

src = open('main.py', encoding='utf-8').read()
tree = ast.parse(src)

WANT = {'_logged_in_email', '_clear_discord_session'}
found = {}
for node in ast.walk(tree):
    if isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef)) and node.name in WANT:
        found[node.name] = ast.get_source_segment(src, node)

missing = WANT - set(found)
if missing:
    print('MISSING from main.py:', missing)
    sys.exit(1)


class _Log:
    def info(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass

    def error(self, *a, **k):
        pass


NL = chr(10)
body = NL.join(found[n] for n in sorted(found))
body = NL.join('    ' + l if l.strip() else l for l in body.splitlines())
ns = {'Page': object, 'logger': _Log(), 'asyncio': asyncio}
exec('class Bot:' + NL + body, ns)
Bot = ns['Bot']

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


class StubContext:
    def __init__(self):
        self.cleared = False

    async def clear_cookies(self):
        self.cleared = True


class StubPage:
    """Minimal Playwright page stand-in."""

    def __init__(self, email=None, closed=False, url='https://discord.com/channels/@me',
                 land_on='https://discord.com/login', fetch_raises=False):
        self._email = email
        self._closed = closed
        self.url = url
        self._land_on = land_on
        self._fetch_raises = fetch_raises
        self.context = StubContext()
        self.storage_cleared = False
        self.navigated = None

    def is_closed(self):
        return self._closed

    async def evaluate(self, js, *a):
        if 'users/@me' in js:
            if self._fetch_raises:
                raise RuntimeError('target closed')
            return self._email or ''
        if 'localStorage' in js:
            self.storage_cleared = True
            return None
        return None

    async def goto(self, url, **k):
        self.navigated = url
        self.url = self._land_on
        return None


run = asyncio.get_event_loop_profile if False else asyncio.run
bot = Bot()

print()
print('=== _logged_in_email: ask Discord, never the sidebar ===')
check('reports the signed-in email',
      run(bot._logged_in_email(StubPage(email='other-account@example.com'))),
      'other-account@example.com')
check('no session -> empty', run(bot._logged_in_email(StubPage(email=''))), '')
check('closed page -> empty', run(bot._logged_in_email(StubPage(closed=True))), '')
check('fetch throws -> empty (unknown, not a match)',
      run(bot._logged_in_email(StubPage(fetch_raises=True))), '')

print()
print('=== the comparison the login branch makes ===')


def would_switch(signed_in, wanted):
    """Mirrors the guard: switch only on a CONFIRMED different account."""
    return bool(signed_in) and signed_in.lower() != (wanted or '').lower()


check('different account -> sign out',
      would_switch('other-account@example.com', 'worker-account@example.com'), True)
check('same account -> proceed',
      would_switch('worker-account@example.com', 'worker-account@example.com'), False)
check('case differs only -> proceed',
      would_switch('WORKER-ACCOUNT@EXAMPLE.COM', 'worker-account@example.com'), False)
check('identity unknown -> do NOT sign out',
      would_switch('', 'worker-account@example.com'), False)

print()
print('=== _clear_discord_session ===')
p = StubPage(land_on='https://discord.com/login')
check('clears and reaches the login form', run(bot._clear_discord_session(p)), True)
check('cookies cleared', p.context.cleared, True)
check('storage cleared', p.storage_cleared, True)
check('sent to /login', p.navigated, 'https://discord.com/login')

stuck = StubPage(land_on='https://discord.com/channels/@me')
check('still signed in afterwards -> False (not a silent success)',
      run(bot._clear_discord_session(stuck)), False)

check('closed page -> False', run(bot._clear_discord_session(StubPage(closed=True))), False)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
