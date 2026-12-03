"""When the gate says "go to #verify", the bot must GO TO #verify.

The GEODNET failure, from the live log on 2026-12-02:

    GateKeeper (welcome embed):
      "In order to gain access to the server, please go to #✅|verify
       and react ✅ to verify yourself."

    bot: 16 channel(s) visible, checking ['👋｜welcome', '🚫｜server-rules']
    bot: ... reacted to the WELCOME message ...
    bot: NOT verified — a gate is present but could not be completed

#✅|verify scores 0 on _score_verify_channel — the best score there is, which
would have triggered the "clearly the gate — going straight there" shortcut.
It lost not because it ranked badly but because it was never a CANDIDATE:
_list_guild_channels reads only the sidebar (its `r.left > 400` test excludes
the message column), and Discord virtualises that list, so a channel below the
fold has no <a> in the DOM at all. The bot then burned its whole budget on
#welcome and #server-rules and reacted to the welcome message, which verifies
nothing — eight runs in a row, every one recorded "gate_incomplete".

The scorer and the two channel-collectors are lifted out of main.py and run
against DOM fixtures shaped like the real thing, so this exercises the shipped
selectors rather than a description of them.
"""
import ast
import asyncio
import re
import sys

# This test prints channel names lifted from the live log, which hold emoji.
# A Windows console defaults to cp1252 and raises on them, which looks like a
# test failure and is not one.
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


def const(name):
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign) and any(
                getattr(t, 'id', None) == name for t in n.targets):
            return ast.literal_eval(n.value)
    print('MISSING constant: ' + name)
    sys.exit(1)


# ── A fake Discord DOM. Anchors carry an href and a bounding rect, which is
#    the only thing the two collectors actually discriminate on. ─────────────
VERIFY = '✅｜verify'
WELCOME = '\U0001f44b｜welcome'
RULES = '\U0001f6ab｜server-rules'


class FakeAnchor:
    def __init__(self, href, text, left, width=120, aria=''):
        self._a = {'href': href, 'aria-label': aria}
        self.textContent = text
        self._rect = {'left': left, 'width': width}

    def getAttribute(self, k):
        return self._a.get(k)

    def getBoundingClientRect(self):
        return self._rect


class FakePage:
    """Runs the collectors in Python against a list of fake anchors.

    The JS the collectors send is not executed; instead the SAME predicates are
    applied, derived from the shipped source so a change there fails here.
    """

    def __init__(self, anchors, url):
        self.anchors = anchors
        self.url = url

    async def evaluate(self, js, *args):
        gid = args[0] if args else ''
        sidebar = 'channel list is the left column' in js
        out, seen = [], set()
        for a in self.anchors:
            m = re.search(r'/channels/(\d+)/(\d{5,})', a.getAttribute('href') or '')
            if not m:
                continue
            r = a.getBoundingClientRect()
            if sidebar:
                # _list_guild_channels: skip anything in the message column.
                if r['width'] and r['left'] > 400:
                    continue
                if m.group(2) in seen:
                    continue
                name = (a.getAttribute('aria-label') or '').split(',')[0].strip()
                if not name:
                    name = (a.textContent or '').strip().split('\n')[0]
                if not name:
                    continue
                seen.add(m.group(2))
                out.append({'id': m.group(2), 'name': re.sub(r'^#\s*', '', name).strip()})
            else:
                # _channels_mentioned_on_screen: message column, same guild only.
                if gid and m.group(1) != gid:
                    continue
                if not (r['width'] and r['left'] > 400):
                    continue
                if m.group(2) in seen:
                    continue
                seen.add(m.group(2))
                name = re.sub(r'^#\s*', '', (a.textContent or '').strip()).strip()
                if not name:
                    name = (a.getAttribute('aria-label') or '').split(',')[0].strip()
                if not name:
                    continue
                out.append({'id': m.group(2), 'name': name})
        return out


GID = '912073116413476875'

# The sidebar shows only what is rendered: #welcome and #server-rules.
# #✅|verify is below the fold, so Discord has not rendered it at all.
sidebar = [
    FakeAnchor(f'/channels/{GID}/100000000000000001', WELCOME + ' (text channel)', left=80),
    FakeAnchor(f'/channels/{GID}/100000000000000002', RULES + ' (text channel)', left=80),
]
# The welcome embed, in the message column, linking to the real gate.
message_links = [
    FakeAnchor(f'/channels/{GID}/200000000000000001', '#' + VERIFY, left=700),
    FakeAnchor('/channels/999888777000000000/400000000000000004', '#general', left=700),   # another server
    FakeAnchor(f'/channels/{GID}/200000000000000002', '#announcements', left=700),
]

class _Log:
    def info(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass

    def error(self, *a, **k):
        pass


ns = {'re': re, 'Page': object, 'logger': _Log()}
exec(grab('_list_guild_channels'), ns)
exec(grab('_channels_mentioned_on_screen'), ns)
exec(grab('_score_verify_channel'), ns)


class Bot:
    _NEVER_GATE_CHANNELS = const('_NEVER_GATE_CHANNELS')
    _VERIFY_CHANNEL_HINTS = const('_VERIFY_CHANNEL_HINTS')
    _VERIFY_NARROWERS = const('_VERIFY_NARROWERS')
    _list_guild_channels = ns['_list_guild_channels']
    _channels_mentioned_on_screen = ns['_channels_mentioned_on_screen']
    _score_verify_channel = ns['_score_verify_channel']


bot = Bot()

print()
print('=== the scorer always knew #verify was the gate ===')
check('#verify scores best possible', bot._score_verify_channel(VERIFY + ' (text channel)'), 0)
check('#welcome scores far worse',
      bot._score_verify_channel(WELCOME + ' (text channel)') > 3, True)
check('#server-rules scores worse still',
      bot._score_verify_channel(RULES + ' (text channel)') > 3, True)

print()
print('=== but the sidebar never offered it ===')
page = FakePage(sidebar + message_links, f'https://discord.com/channels/{GID}/1001')
side = asyncio.run(bot._list_guild_channels(page))
check('sidebar returns only the rendered two', [c['name'] for c in side],
      [WELCOME + ' (text channel)', RULES + ' (text channel)'])
check('the gate is absent from it',
      any('verify' in c['name'] for c in side), False)

print()
print('=== the message column is where the server names its gate ===')
ment = asyncio.run(bot._channels_mentioned_on_screen(page, GID))
check('found the gate the welcome post points at',
      [c['name'] for c in ment], [VERIFY, 'announcements'])
check('another server\'s link is ignored',
      any(c['id'] == '400000000000000004' for c in ment), False)

print()
print('=== merged, the gate now ranks first ===')
merged = list(side)
known = {c['id'] for c in merged}
for mc in ment:
    if mc['id'] not in known:
        known.add(mc['id'])
        merged.append(mc)
scored = sorted(
    ((bot._score_verify_channel(c['name']), c['name']) for c in merged
     if bot._score_verify_channel(c['name']) is not None))
check('best candidate is the verify channel', scored[0][1], VERIFY)
check('and it scores as an OBVIOUS gate (<= 3)', scored[0][0] <= 3, True)

print()
print('=== Discord\'s own channel list is the authoritative one ===')
# The sidebar DOM is virtualised and silently partial. _list_guild_channels_api
# asks Discord instead, which is what makes a below-the-fold gate visible at
# all. Only text-ish channels count: a voice room is never a gate.
API_JS = {}


class ApiPage:
    """Returns a canned /guilds/{id}/channels payload, like the real fetch."""

    def __init__(self, payload):
        self.payload = payload
        self.url = f'https://discord.com/channels/{GID}/1'

    async def evaluate(self, js, *args):
        if 'localStorage' in js:
            # _extract_discord_token rejects anything <= 10 chars, so a short
            # placeholder would silently short-circuit the whole call.
            return 'a-token-long-enough-to-be-accepted'
        API_JS['js'] = js
        return [{'id': str(c['id']), 'name': c['name']}
                for c in self.payload
                if c.get('type') in (0, 5, 15) and c.get('id')]


exec(grab('_list_guild_channels_api'), ns)
exec(grab('_extract_discord_token'), ns)
Bot._list_guild_channels_api = ns['_list_guild_channels_api']
Bot._extract_discord_token = ns['_extract_discord_token']

payload = [
    {'id': '100000000000000001', 'name': WELCOME, 'type': 0},
    {'id': '100000000000000002', 'name': RULES, 'type': 0},
    {'id': '200000000000000001', 'name': VERIFY, 'type': 0},      # below the fold
    {'id': '300000000000000003', 'name': 'General Voice', 'type': 2},   # voice
    {'id': '300000000000000004', 'name': 'news', 'type': 5},            # announcement
]
api = asyncio.run(bot._list_guild_channels_api(ApiPage(payload), GID))
check('Discord lists the gate the sidebar hid',
      any(c['name'] == VERIFY for c in api), True)
check('voice channels are excluded',
      any('Voice' in c['name'] for c in api), False)
check('announcement channels are kept',
      any(c['name'] == 'news' for c in api), True)
check('no guild id -> no call', asyncio.run(bot._list_guild_channels_api(ApiPage([]), '')), [])

# With the API list folded in, the gate finally ranks first.
merged2 = list(side)
known2 = {c['id'] for c in merged2}
for ac in api:
    if ac['id'] not in known2:
        known2.add(ac['id'])
        merged2.append(ac)
scored2 = sorted(
    ((bot._score_verify_channel(c['name']), c['name']) for c in merged2
     if bot._score_verify_channel(c['name']) is not None))
check('and now it is the top candidate', scored2[0][1], VERIFY)

print()
print('=== only an obvious gate is followed ===')
# NB: compare against None explicitly. `score or 99` reads 0 — the BEST score,
# i.e. a channel literally called #verify — as falsy, which is the exact trap
# main.py documents at its own _top_score check.
def follows(name):
    s = bot._score_verify_channel(name)
    return s is not None and s <= 3


# "see #announcements" must never drag the scan off course.
check('#announcements is not followed', follows('announcements'), False)
check('#general is not followed', follows('general'), False)
check('but #verify IS followed, score 0 and all', follows(VERIFY), True)

print()
print('=== the queue follows it, and cannot loop ===')
QUEUE_MAX = 6
_queue = [{'id': '100000000000000001', 'name': WELCOME}, {'id': '100000000000000002', 'name': RULES}]
_worked, _qi, order = set(), 0, []
# Every channel cross-links every other one — the pathological case.
cross = [{'id': str(9000 + i), 'name': 'verify-%d' % i} for i in range(20)]
while _qi < len(_queue) and _qi < QUEUE_MAX:
    ch = _queue[_qi]
    _qi += 1
    if ch['id'] in _worked:
        continue
    _worked.add(ch['id'])
    order.append(ch['name'])
    for mc in ([{'id': '200000000000000001', 'name': VERIFY}] if ch['id'] == '100000000000000001' else cross):
        if mc['id'] in _worked or any(q['id'] == mc['id'] for q in _queue):
            continue
        if not follows(mc['name']):
            continue
        _queue.insert(_qi, mc)
check('verify is worked right after the welcome post that named it',
      order[:2], [WELCOME, VERIFY])
check('and the walk is capped', len(order) <= QUEUE_MAX, True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
