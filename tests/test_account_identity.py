"""Exercise the account-identity guard lifted straight out of main.py.

The bug this covers: the login path accepted ANY live Discord session purely
because the URL contained "channels/", without asking whose it was. A Chrome
profile is reused across accounts, so the session on screen is very often the
PREVIOUS account's. Observed live: the dashboard showed worker-account@example.com
while Discord's own Account Info read other-account@example.com - two different
accounts, both in the fleet. The bot then saved the wrong token under the right
email and joined servers as the wrong account.

2026-12-03: the guard was there and it had NEVER ONCE FIRED. _logged_in_email
fetched /api/v9/users/@me with no Authorization header, and Discord's user API
does not authenticate by cookie - so the request was 401 every time, the helper
returned '' every time, and '' was read as "unverified, carry on". Measured:
three workers started, the queue handed account-b the profile still signed in
as account-a, and the census wrote account-a's 96 guilds into account-b's rows and
account-b's 91 into account-a's. Discord, asked properly, said port 9222 was
account-a while the bot believed it was account-b.

The old stub hid this completely: it returned the email for ANY evaluate() that
mentioned users/@me, so a call that could never have worked against the real
API passed. The stub below is a Discord that behaves like Discord - no token,
no answer - so the missing header is a FAILURE here, not a silent pass.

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


# _logged_in_email reads the token out of the page before it asks Discord who
# this is. The real one goes through an iframe to dodge Discord's localStorage
# trap; here it just hands back whatever the stub page is holding.
async def _extract_discord_token(self, page):
    return getattr(page, 'token', '')


Bot._extract_discord_token = _extract_discord_token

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
    """Minimal Playwright page stand-in, with a Discord that behaves like Discord.

    THE POINT OF THIS CLASS IS THE 401. /api/v9/users/@me authenticates on the
    Authorization header, not on cookies. A probe that does not send the token
    gets 401 and learns nothing - which is exactly what shipped, and exactly
    what no stub was modelling. `token` is what the page is holding; a request
    without it answers '' no matter who is signed in.
    """

    def __init__(self, email=None, closed=False, url='https://discord.com/channels/@me',
                 land_on='https://discord.com/login', fetch_raises=False,
                 token='tok-for-this-page'):
        self._email = email
        self._closed = closed
        self.url = url
        self._land_on = land_on
        self._fetch_raises = fetch_raises
        self.token = token
        self.context = StubContext()
        self.storage_cleared = False
        self.navigated = None
        self.sent_authorization = None

    def is_closed(self):
        return self._closed

    async def evaluate(self, js, *a):
        if 'users/@me' in js:
            if self._fetch_raises:
                raise RuntimeError('target closed')
            # The helper passes the token it managed to read as the argument.
            sent = a[0] if a else None
            self.sent_authorization = sent
            if not sent:
                return ''          # 401 - the real API's answer, now modelled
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
print('=== it must SEND THE TOKEN - the bug that made the guard a no-op ===')
p = StubPage(email='other-account@example.com')
run(bot._logged_in_email(p))
check('the token reached the request', p.sent_authorization, 'tok-for-this-page')
# A page with no token cannot be identified, and the helper must say so rather
# than inventing an answer. This is the ONLY case where '' is correct.
check('a page holding no token answers "unknown"',
      run(bot._logged_in_email(StubPage(email='other-account@example.com', token=''))),
      '')

print()
print('=== the comparison the login branch makes ===')


def would_switch(signed_in, wanted):
    """Mirrors the guard. UNKNOWN NOW COUNTS AS WRONG.

    It used to read "switch only on a CONFIRMED different account", on the
    reasoning that an unverifiable session is rarely the wrong one. That
    reasoning was sound and the premise was false: the probe could never
    verify anything, so 'unknown' was not the rare case, it was every case,
    and two accounts' censuses were swapped. Refusing an unnamed session costs
    one login; accepting it costs working as somebody else.
    """
    return signed_in.lower() != (wanted or '').lower()


check('different account -> sign out',
      would_switch('other-account@example.com', 'worker-account@example.com'), True)
check('same account -> proceed',
      would_switch('worker-account@example.com', 'worker-account@example.com'), False)
check('case differs only -> proceed',
      would_switch('WORKER-ACCOUNT@EXAMPLE.COM', 'worker-account@example.com'), False)
check('identity unknown -> sign out (fail closed)',
      would_switch('', 'worker-account@example.com'), True)

print()
print('=== and main.py really does fail closed at BOTH call sites ===')
# The resume path: an unnamed live profile session is refused, so the caller
# falls through to injecting THIS account's own saved token.
check('the resume path refuses an unnamed session',
      "not reusing it; the saved token" in src, True)
# The login path: same verdict, reached by clearing the session. (Matched on a
# fragment that is contiguous in the source — the sentence is split across
# f-string lines, so the whole phrase never appears as one literal.)
check('the login path signs the unnamed session out',
      "signing out and logging in properly rather than assuming " in src, True)
check('and it really does clear it, rather than just logging',
      src.count('if await self._clear_discord_session(page):'), 2)
# One probe, not two copies with different bugs.
check('the resume path uses the shared probe',
      src.count('who = await self._logged_in_email(page)'), 2)
check('no inline copy of the fetch is left',
      src.count("fetch('/api/v9/users/@me')"), 0)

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
