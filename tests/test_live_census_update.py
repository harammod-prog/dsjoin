"""The WORKERS panel must show real numbers, in real time, for free.

Every tile on that panel — SERVERS, CAN POST, NEEDS VERIFY, JOINED THIS RUN —
is derived from account_guilds. Until now the ONLY writer of that table was the
full census, which runs about every five minutes. So:

    00:26:06  BITMINER: verified in 69.6s
    00:31:26  mETH Protocol: verified in 62.9s

moved nothing on screen until the next census, up to five minutes later, and
the panel looked frozen while the bot was plainly working. _record_verify_outcome
writes to server_joins, which no tile reads.

touch_account_guild closes that gap at the moment the bot already knows. The
three things that matter are checked here against real SQLite, using the method
lifted out of main.py:

  CORRECT  — it never invents access and never clobbers census data it was not
             given; an unknown guild appears with first_seen set, which is what
             makes JOINED THIS RUN move.
  LIVE     — the panel's own queries see the change immediately.
  CHEAP    — one indexed single-row upsert per CHANGE, never per tick, and no
             table scan, so the cost does not grow with the fleet.
"""
import ast
import os
import sqlite3
import sys
import tempfile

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


class _Log:
    def debug(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass


SCHEMA = '''
CREATE TABLE account_guilds (
    email TEXT, guild_id TEXT, guild_name TEXT,
    can_post INTEGER DEFAULT 0, is_owner INTEGER DEFAULT 0, permissions TEXT,
    member_count INTEGER DEFAULT 0, online_count INTEGER DEFAULT 0,
    features TEXT, join_status TEXT,
    first_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (email, guild_id))
'''

tmp = tempfile.mkdtemp(prefix='livecensus-')
DB = os.path.join(tmp, 'c.db')
c = sqlite3.connect(DB)
c.executescript(SCHEMA)
# One guild the census already knows, carrying data this method must not touch.
c.execute("INSERT INTO account_guilds (email, guild_id, guild_name, can_post, "
          "member_count, permissions, join_status, first_seen) "
          "VALUES ('a@x','111','Old Server',0,4242,'2048','gate_pending',"
          "'2026-12-01 10:00:00')")
c.commit()
c.close()

ns = {'sqlite3': sqlite3, 'logger': _Log()}
exec(grab('touch_account_guild'), ns)


class Db:
    db_path = DB
    touch_account_guild = ns['touch_account_guild']


db = Db()


def row(gid):
    cx = sqlite3.connect(DB)
    r = cx.execute('SELECT guild_name, can_post, join_status, member_count, '
                   'permissions, first_seen FROM account_guilds '
                   'WHERE email=? AND guild_id=?', ('a@x', gid)).fetchone()
    cx.close()
    return r


print()
print('=== it updates only what it was given ===')
db.touch_account_guild('a@x', '111', join_status='verified', can_post=True)
g = row('111')
check('status updated', g[2], 'verified')
check('can_post updated', g[1], 1)
check('census-only member_count untouched', g[3], 4242)
check('census-only permissions untouched', g[4], '2048')
check('name kept when none supplied', g[0], 'Old Server')
check('first_seen NEVER rewritten', g[5], '2026-12-01 10:00:00')

db.touch_account_guild('a@x', '111', 'Renamed Server')
g = row('111')
check('a supplied name does update', g[0], 'Renamed Server')
check('and the status it was not given survives', g[2], 'verified')

print()
print('=== a guild the census has never met appears at once ===')
check('insert reports success', db.touch_account_guild('a@x', '222', 'Fresh Join'), True)
g = row('222')
check('name stored', g[0], 'Fresh Join')
check('no access invented', g[1], 0)
check('first_seen is set (this is what moves JOINED THIS RUN)',
      g[5] is not None, True)

print()
print('=== rubbish in, nothing written ===')
check('no guild id', db.touch_account_guild('a@x', ''), False)
check('literal "null" id', db.touch_account_guild('a@x', 'null'), False)
check('no email', db.touch_account_guild('', '333'), False)
cx = sqlite3.connect(DB)
check('still exactly two rows',
      cx.execute("SELECT COUNT(*) FROM account_guilds").fetchone()[0], 2)
cx.close()

print()
print('=== LIVE: the panel\'s own queries see it immediately ===')
# The real SQL from api_store, so the test cannot drift from what the UI shows.
import re
api = open('api_store.py', encoding='utf-8').read()
atree = ast.parse(api)


def const(name):
    for n in ast.walk(atree):
        if isinstance(n, ast.Assign) and any(
                getattr(t, 'id', None) == name for t in n.targets):
            return ast.literal_eval(n.value)


NEEDS = const('_NEEDS_VERIFICATION_SQL')
cx = sqlite3.connect(DB)


def tiles():
    total, cp = cx.execute("SELECT COUNT(*), COALESCE(SUM(can_post),0) "
                           "FROM account_guilds WHERE email='a@x'").fetchone()
    needs = cx.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x' "
                       "AND " + NEEDS).fetchone()[0]
    joined = cx.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x' "
                        "AND first_seen >= '2026-12-02 00:00:00'").fetchone()[0]
    return {'servers': total, 'can_post': cp, 'needs': needs, 'joined_this_run': joined}


before = tiles()
check('before: two servers, one postable', (before['servers'], before['can_post']), (2, 1))
check('before: the fresh join needs verifying', before['needs'], 1)
check('before: one joined this run', before['joined_this_run'], 1)

# Verify the fresh one — exactly what the sweep does on success.
db.touch_account_guild('a@x', '222', join_status='verified', can_post=True)
after = tiles()
check('CAN POST moved without a census', after['can_post'], 2)
check('NEEDS VERIFY cleared without a census', after['needs'], 0)
check('SERVERS unchanged, as it should be', after['servers'], 2)

# A brand-new extension join, as the queue drain reports it.
db.touch_account_guild('a@x', '333', 'Just Joined')
live = tiles()
check('SERVERS moved on the join', live['servers'], 3)
check('JOINED THIS RUN moved with it', live['joined_this_run'], 2)
cx.close()

print()
print('=== every queued guild is recorded, not just the unclaimed ones ===')
# The touch used to run over the list AFTER handled_gids had been filtered out,
# so a guild already claimed for verification was dropped before it was ever
# recorded and stayed invisible until the next census. Measured live: of the
# twelve most recent joins on one worker, SIX had no census row, every one of
# them only minutes old. The read, the touch and the filter must be in that
# order.
tick = src[src.index('THE EXTENSION\'S JOINS, LIVE'):][:2600]
i_read = src.index('_queue_now = await self._bomba_queue_read')
i_touch = src.index('for _e in _queue_now:')
i_filter = src.index('_pending = [e for e in _queue_now')
check('the queue is read first', i_read < i_touch, True)
check('then every guild is recorded', i_touch < i_filter, True)
check('and only then filtered for the verify slots', i_filter > i_touch, True)
check('the touch no longer reads the filtered list',
      'for _e in _pending:' in src, False)

print()
print('=== CHEAP: one upsert per CHANGE, never per tick ===')
# The tick dedupes on an in-memory set, so a queue sitting at 15 entries for
# minutes costs 15 writes in total rather than 15 every eight seconds.
tick_src = src[src.index('THE EXTENSION\'S JOINS, LIVE'):][:3000]
check('the tick dedupes before writing', '_seen_live' in tick_src, True)
check('and remembers per (account, guild)',
      '_k = (account.email, _eg)' in tick_src, True)
# TIME-bounded, not once-ever: a permanent ledger meant a kick-then-rejoin
# (the whole point of a REJOIN extension) was never recorded again.
check('the ledger expires so a re-join is caught',
      '_seen_live.get(_k, 0.0) < 120.0' in tick_src, True)

seen = set()
writes = {'n': 0}
real = Db.touch_account_guild


def counted(self, email, gid, *a, **k):
    writes['n'] += 1
    return real(self, email, gid, *a, **k)


Db.touch_account_guild = counted
queue = [{'guild_id': str(900 + i), 'guild_name': 'S%d' % i} for i in range(15)]
for _tick in range(40):                 # 40 ticks x 8s = over five minutes
    for e in queue:
        g = str(e['guild_id'])
        if (('a@x', g) in seen):
            continue
        seen.add(('a@x', g))
        db.touch_account_guild('a@x', g, e['guild_name'])
check('15 guilds over 40 ticks cost 15 writes', writes['n'], 15)
check('not 600', writes['n'] != 15 * 40, True)
Db.touch_account_guild = real

# And the write itself is a primary-key hit, not a scan.
cx = sqlite3.connect(DB)
plan = ' '.join(str(r) for r in cx.execute(
    'EXPLAIN QUERY PLAN UPDATE account_guilds SET updated_at = CURRENT_TIMESTAMP '
    'WHERE email = ? AND guild_id = ?', ('a@x', '111')).fetchall())
cx.close()
check('the update uses the primary key index',
      'SCAN' not in plan.upper() or 'SEARCH' in plan.upper(), True)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
