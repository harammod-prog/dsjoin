"""The worker card must report numbers that are true, and that agree with each other.

Two separate bugs, both visible on one screenshot of the WORKERS panel:

  WORKER 1   70 SERVERS   56 CAN POST   26 NEEDS VERIFY   40 JOINED THIS RUN

  1. 70 - 56 = 14 servers the account cannot post in, yet the card claimed 26
     needed verification. _NEEDS_VERIFICATION_SQL selected on join_status alone
     and counted NULL / '' as "needs verification", so every server the account
     could ALREADY post in but which had never been given a status was counted
     as gated. Measured on the live DB: account-a 26 (true: 4), account-c
     63 of 67 while able to post in 51 (true: 16). Meanwhile the census sweep,
     which selects on can_post being falsey, reported 14 for the same account —
     two numbers for one quantity, and the wrong one was on screen.

  2. "40 JOINED THIS RUN" on a run that was minutes old and had joined one
     server. _join_counts_by_email() ran a plain GROUP BY over server_joins with
     no time predicate at all, so the run_* buckets were ALL-TIME totals wearing
     a run label.

Both are exercised against real SQLite using the SQL and the function lifted out
of api_store.py, so the test runs the shipped code.
"""
import ast
import os
import sqlite3
import sys
import tempfile

src = open('api_store.py', encoding='utf-8').read()
tree = ast.parse(src)

fails = []


def check(name, got, want):
    ok = got == want
    print('  %s  %s: %r' % ('PASS' if ok else 'FAIL', name, got))
    if not ok:
        print('        wanted %r' % (want,))
        fails.append(name)


_CONST_NS = {'frozenset': frozenset, 'set': set}


def const(name):
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == name for t in n.targets):
            try:
                val = ast.literal_eval(n.value)
            except ValueError:
                # frozenset({...}) is a Call, and _IN_SERVER_STATUSES is a BinOp
                # over an earlier constant — so evaluate against what we already
                # resolved rather than re-stating any of it here.
                val = eval(compile(ast.Expression(n.value), '<const>', 'eval'),
                           dict(_CONST_NS))
            _CONST_NS[name] = val
            return val
    print('MISSING constant: ' + name)
    sys.exit(1)


def func(name):
    for n in ast.walk(tree):
        if isinstance(n, ast.FunctionDef) and n.name == name:
            return ast.get_source_segment(src, n)
    print('MISSING function: ' + name)
    sys.exit(1)


NEEDS = const('_NEEDS_VERIFICATION_SQL')
VERIFIED = const('_VERIFIED_SQL')

# ── A database shaped like the live one, including the exact bug pattern ────
tmp = tempfile.mkdtemp(prefix='workerstats-')
DB = os.path.join(tmp, 't.db')
db = sqlite3.connect(DB)
db.execute('CREATE TABLE account_guilds (email TEXT, guild_id TEXT, can_post INT, '
           'join_status TEXT, is_owner INT DEFAULT 0, member_count INT DEFAULT 0, '
           'updated_at TEXT)')

rows = []
# 56 postable. 13 of them have NEVER been given a status (the live pattern:
# join_status NULL), 7 carry a stale 'gate_pending' from before the gate was
# passed, 2 a stale 'gate_incomplete' — all three groups were miscounted.
for i in range(34):
    rows.append(('a@x', 'p%d' % i, 1, 'verified'))
for i in range(13):
    rows.append(('a@x', 'n%d' % i, 1, None))
for i in range(7):
    rows.append(('a@x', 'g%d' % i, 1, 'gate_pending'))
for i in range(2):
    rows.append(('a@x', 'i%d' % i, 1, 'gate_incomplete'))
# 14 NOT postable: 4 genuinely gated, 10 with no gate at all.
for i in range(4):
    rows.append(('a@x', 'r%d' % i, 0, 'gate_pending'))
for i in range(10):
    rows.append(('a@x', 'u%d' % i, 0, 'verify_unavailable'))
db.executemany('INSERT INTO account_guilds (email, guild_id, can_post, join_status) '
               'VALUES (?,?,?,?)', rows)
db.commit()

total = db.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x'").fetchone()[0]
canpost = db.execute("SELECT COALESCE(SUM(can_post),0) FROM account_guilds "
                     "WHERE email='a@x'").fetchone()[0]
needs = db.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x' "
                   "AND " + NEEDS).fetchone()[0]

print()
print('=== needs-verification cannot exceed the servers you cannot post in ===')
check('total servers', total, 70)
check('can post', canpost, 56)
check('read only', total - canpost, 14)
# 4 unpostable+gated, plus the 9 the account CAN post in whose gate was
# explicitly recorded unpassed (7 gate_pending + 2 gate_incomplete). The 13
# "can post, never checked" rows are the noise, and they are excluded.
check('needs verification', needs, 13)
check('the card now adds up (needs <= read-only)', needs <= total - canpost, True)

# The old SQL, verbatim, for contrast.
OLD = ("(join_status IN ('gate_pending','needs_manual','verify_failed',"
       "'verify_unreachable','gate_incomplete','verify_quota_blocked','') "
       "OR join_status IS NULL)")
old_needs = db.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x' "
                       "AND " + OLD).fetchone()[0]
print()
print('=== the OLD rule, for contrast ===')
check('the ORIGINAL rule swept in every never-checked row', old_needs, 26)
check('which exceeded read-only', old_needs > total - canpost, True)
# And the over-correction that followed hid real work: requiring NOT can_post
# blanket-dropped the 9 explicitly-gated servers the account can post in.
OVER = ("(NOT COALESCE(can_post, 0) AND "
        "(join_status IN ('gate_pending','needs_manual','verify_failed',"
        "'verify_unreachable','gate_incomplete','verify_quota_blocked','') "
        "OR join_status IS NULL))")
over_needs = db.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x' "
                        "AND " + OVER).fetchone()[0]
check('the over-correction hid the explicitly-gated ones', over_needs, 4)
check('which is 9 fewer than are really gated', needs - over_needs, 9)

print()
print('=== verified and needs-verification stay disjoint ===')
both = db.execute("SELECT COUNT(*) FROM account_guilds WHERE email='a@x' "
                  "AND (" + VERIFIED + ") AND " + NEEDS).fetchone()[0]
check('no server is both', both, 0)
db.close()


# ── The run-scoped join counter ─────────────────────────────────────────────
print()
print('=== "joined this run" counts THIS run ===')

JDB = os.path.join(tmp, 'j.db')
jd = sqlite3.connect(JDB)
jd.execute('CREATE TABLE server_joins (email TEXT, server_name TEXT, '
           'joined_at TIMESTAMP, status TEXT, is_member INT)')
jd.executemany('INSERT INTO server_joins VALUES (?,?,?,?,?)', [
    # Yesterday's run: 37 joined. These must NOT be in "this run".
    ('a@x', 's%d' % i, '2026-12-01 10:00:00', 'joined', 1) for i in range(37)
] + [
    # This run (started 2026-12-02 22:03:54 UTC): 3 joined, 1 refused.
    ('a@x', 'new1', '2026-12-02 22:10:00', 'joined', 1),
    ('a@x', 'new2', '2026-12-02 22:30:00', 'joined', 1),
    ('a@x', 'new3', '2026-12-02 23:00:00', 'joined', 1),
    ('a@x', 'bad1', '2026-12-02 22:40:00', 'invite_invalid', 0),
])
jd.commit()
jd.close()

ns = {'sqlite3': sqlite3, 'Optional': __import__('typing').Optional,
      '_connect': lambda: sqlite3.connect(JDB),
      '_ZERO_JOIN_COUNTS': const('_ZERO_JOIN_COUNTS'),
      '_JOINED_STATUSES': const('_JOINED_STATUSES'),
      '_APPLIED_STATUSES': const('_APPLIED_STATUSES'),
      '_REFUSED_STATUSES': const('_REFUSED_STATUSES'),
      '_IN_SERVER_STATUSES': const('_IN_SERVER_STATUSES')}
exec(func('_join_counts_by_email'), ns)
counts = ns['_join_counts_by_email']

all_time = counts()['a@x']
this_run = counts('2026-12-02 22:03:54')['a@x']

check('all-time joined (what the card used to show)', all_time['joined'], 40)
check('joined THIS run', this_run['joined'], 3)
check('refused this run', this_run['refused'], 1)
check('yesterday is excluded', this_run['joined'] < all_time['joined'], True)

print()
print('=== "joined this run" must see the EXTENSION\'s joins ===')
# Under strategy 6 the bot does not join at all — the bomba-rejoin extension
# does — so server_joins never gets a 'joined' row for those. The card sat at 0
# while the account was visibly gaining servers. account_guilds.first_seen is
# written by the census, which reads Discord's own guild list, so it counts a
# join no matter who performed it.
GDB = os.path.join(tmp, 'g.db')
gd = sqlite3.connect(GDB)
gd.execute('CREATE TABLE account_guilds (email TEXT, guild_id TEXT, can_post INT, '
           'join_status TEXT, first_seen DATETIME, updated_at DATETIME)')
gd.executemany('INSERT INTO account_guilds (email, guild_id, first_seen) VALUES (?,?,?)',
               [('a@x', 'old%d' % i, '2026-11-30 09:00:00') for i in range(44)]
               + [('a@x', 'ext%d' % i, '2026-12-02 22:40:00') for i in range(5)]
               + [('a@x', 'nul1', None)])
gd.commit()
gd.close()

ns3 = {'Optional': __import__('typing').Optional,
       '_connect': lambda: sqlite3.connect(GDB)}
exec(func('_new_guilds_by_email'), ns3)
newg = ns3['_new_guilds_by_email']

check('servers entered during this run', newg('2026-12-02 22:03:54').get('a@x'), 5)
check('an older run is excluded', newg('2026-12-03 00:00:00').get('a@x', 0), 0)
check('a NULL first_seen never counts', newg('1970-01-01 00:00:00').get('a@x'), 49)

# The bug being fixed: the extension joined those 5, so the BOT's own table has
# no row for any of them and the old counter could never have seen them.
sj = sqlite3.connect(JDB)
bot_rows = sj.execute(
    "SELECT COUNT(*) FROM server_joins WHERE email='a@x' "
    "AND server_name IN ('ext0','ext1','ext2','ext3','ext4')").fetchone()[0]
sj.close()
check('server_joins has no record of the extension\'s joins', bot_rows, 0)

print()
print('=== the run-start timestamp is normalised for comparison ===')
ns2 = {'Optional': __import__('typing').Optional}


class _FakeDb:
    def __init__(self, ctl):
        self._ctl = ctl

    def get_control(self):
        return self._ctl


ns2['_db'] = _FakeDb({'running': 1, 'started_at': '2026-12-02T22:03:54.436755+00:00'})
exec(func('_run_started_utc'), ns2)
check('ISO-8601 UTC becomes a SQLite-comparable string',
      ns2['_run_started_utc'](), '2026-12-02 22:03:54')

ns2['_db'] = _FakeDb({'running': 0, 'started_at': '2026-12-02T22:03:54+00:00'})
check('no run -> None (card falls back to all-time)', ns2['_run_started_utc'](), None)

ns2['_db'] = _FakeDb({'running': 1, 'started_at': ''})
check('running but no timestamp -> None', ns2['_run_started_utc'](), None)

print()
if fails:
    print('%d FAILURE(S): %s' % (len(fails), fails))
    sys.exit(1)
print('ALL CHECKS PASSED')
