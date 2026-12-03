"""Data-access + process-management layer for the REST control API (api_server.py).

Wraps the SAME stores the bot already uses — accounts.json (roster), servers.txt (join
list), ips.txt (proxy pool config), join_progress.json (onboarding-stage tracker), and
discord_bot.db (SQLite, via main.DatabaseManager) — so the API is a read/control layer,
never a second source of truth.

Runs in its OWN process (see _run_api_only.py), separate from the bot's automation
process (`python main.py`), which it starts/stops/pauses via subprocess + a small
`bot_control` row in the same SQLite DB that main.py already polls at account
boundaries (see `_check_control` in main.py).
"""
import asyncio
import json
import os
import re
import subprocess
import sys
import threading
from datetime import datetime, timezone
from typing import Optional

import main as bot_main  # the bot itself — reused for DatabaseManager/Config/constants,
                          # exactly like the existing _run_api_only.py already does.
import paths
from join_progress import STAGES as _JOIN_STAGES

# BASE_DIR must be the WRITABLE data root, not dirname(__file__). In a dev checkout they are
# the same directory, so nothing changes. In the frozen build __file__ lives inside the
# PyInstaller bundle (_internal / sys._MEIPASS): reading accounts.json/servers.txt/ips.txt
# from there would silently serve the empty seeds instead of the user's data, writes would
# land in a throwaway (and under Program Files read-only) directory, and LOG_FILE would miss
# bot.log entirely — main.py already logs to paths.data_path('bot.log'), so GET /api/logs
# would return nothing. paths.DATA_DIR honours BOT_DATA_DIR, which Electron sets.
BASE_DIR = paths.DATA_DIR
ACCOUNTS_FILE = os.path.join(BASE_DIR, 'accounts.json')
SERVERS_FILE = os.path.join(BASE_DIR, 'servers.txt')
IPS_FILE = os.path.join(BASE_DIR, 'ips.txt')
JOIN_PROGRESS_FILE = os.path.join(BASE_DIR, 'join_progress.json')
LOG_FILE = os.path.join(BASE_DIR, 'bot.log')
# main.py is read-only CODE, so it is resolved against APP_DIR (== BASE_DIR in a checkout).
MAIN_PY = paths.app_path('main.py')

_start_time = datetime.now(timezone.utc)

# Serializes read-modify-write cycles on the flat files (accounts.json/servers.txt/ips.txt)
# and start/stop control so two concurrent dashboard requests can't corrupt them.
_file_lock = asyncio.Lock()
_control_lock = asyncio.Lock()

_db = bot_main.DatabaseManager(bot_main.Config().db_file)

# Handle to the bot subprocess THIS api process spawned (best-effort — see stop_bot()
# for the PID-based fallback that also works after an api-process restart).
_bot_proc: Optional[subprocess.Popen] = None


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ─────────────────────────────────────────────────────────────────────────────────────
# accounts.json (roster)
# ─────────────────────────────────────────────────────────────────────────────────────
def _read_accounts_raw() -> list:
    if not os.path.exists(ACCOUNTS_FILE):
        return []
    with open(ACCOUNTS_FILE, 'r', encoding='utf-8') as f:
        data = json.load(f)
    return data if isinstance(data, list) else []


def _write_accounts_raw(rows: list) -> None:
    tmp = ACCOUNTS_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(rows, f, indent=2, ensure_ascii=False)
    os.replace(tmp, ACCOUNTS_FILE)


# ─────────────────────────────────────────────────────────────────────────────────────
# Worker heartbeat (worker_status) — the ONE source for "which worker holds which
# account, and what is that account doing right now".
#
# Two numbers used to be derived from two different places and were then read on one
# screen as if they were the same quantity:
#
#   * /api/status's `workers` came from bot_control.num_workers — how many workers were
#     *configured* at start — while the Workers card counted heartbeat rows. Hence
#     "Running — 3 workers" directly above "0 ACTIVE / no worker has reported yet".
#   * `accounts_active` counted heartbeat rows WITHOUT the PID-liveness gate that
#     list_workers() applies, so a bot that died outside the normal stop path still
#     reported "2 accounts in flight" (and per-account status 'running') while
#     /api/workers returned [].
#
# Everything live now goes through _live_worker_rows(), so the two can no longer
# disagree, and workers_configured / workers_active are reported as separate, explicitly
# named fields next to the (now heartbeat-derived) `workers`.
# ─────────────────────────────────────────────────────────────────────────────────────

# A heartbeat row older than this is reported with stale=True. main.py writes a row when a
# worker picks up an account (and when its activity changes) and deletes it on the way
# out, so there is no fixed tick — staleness is advisory, which is exactly why it is
# surfaced as last_seen_sec rather than used to silently hide a worker.
WORKER_STALE_SEC = 300

# activity key -> human label. Lives here so the renderer never has to hold a copy;
# every worker/account entry carries the derived `activity_label` alongside the key.
ACTIVITY_LABELS = {
    'starting': 'Starting',
    'login': 'Signing in',
    'verify_email': 'Confirming email',
    'solving_captcha': 'Solving captcha',
    'joining': 'Joining servers',
    'onboarding': 'Completing onboarding',
    'verifying': 'Passing verification',
    'census': 'Counting servers',
    'handover': 'Registering on panel',
    'cooldown': 'Cooling down',
    'full': 'At server limit',
    'idle': 'Idle',
    'done': 'Finished',
    'error': 'Error',
}
ACTIVITY_KEYS = tuple(ACTIVITY_LABELS)

# worker_status columns main.py is adding with ALTER TABLE; they may not exist yet.
_WS_ACTIVITY_COLS = ('activity', 'activity_detail')


def activity_label(key) -> Optional[str]:
    """activity key -> label. Unknown keys are prettified rather than dropped, so main.py
    can grow a new activity without the panel showing a blank cell."""
    k = (key or '')
    k = k.strip() if isinstance(k, str) else ''
    if not k:
        return None
    return ACTIVITY_LABELS.get(k) or k.replace('_', ' ').strip().capitalize()


def _parse_db_time(value) -> Optional[datetime]:
    """Parse a timestamp written by either side of the fence into an aware UTC datetime.
    main.py writes worker_status.updated_at with SQLite datetime('now') — 'YYYY-MM-DD
    HH:MM:SS', naive but UTC — while the API writes ISO-8601 with an offset."""
    if not value:
        return None
    s = str(value).strip()
    if s.endswith('Z'):
        s = s[:-1]
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        for fmt in ('%Y-%m-%d %H:%M:%S.%f', '%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M'):
            try:
                dt = datetime.strptime(s, fmt)
                break
            except ValueError:
                continue
        else:
            return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _norm_endpoint(ep) -> Optional[str]:
    """main.py writes the worker's endpoint as ':' when the run uses this machine's own IP
    (--no-proxies collapses the pool to ['']), which the panel rendered literally as the
    IP ':'. Normalise every empty-ish form to None so the UI shows '—'."""
    if not isinstance(ep, str):
        return None
    ep = ep.strip()
    return None if ep in ('', ':', '::', 'None') else ep


def _worker_status_columns() -> set:
    try:
        conn = _connect()
        try:
            return {r[1] for r in conn.execute('PRAGMA table_info(worker_status)')}
        finally:
            conn.close()
    except Exception:
        return set()


def _read_worker_status() -> list:
    """Raw heartbeat rows. Primary source is main.DatabaseManager.get_all_worker_status()
    (one heartbeat, one owner); when that SELECT predates the activity columns the rows
    are topped up from a PRAGMA-guarded query, so this works whether or not the ALTER
    TABLE has landed yet. `activity`/`activity_detail` are always present (possibly None).
    """
    try:
        rows = [dict(r) for r in (_db.get_all_worker_status() or []) if isinstance(r, dict)]
    except Exception:
        rows = []
    if rows and not any(c in rows[0] for c in _WS_ACTIVITY_COLS):
        # Intersected with a literal allowlist, so the interpolated column list below can
        # only ever contain our own identifiers.
        cols = [c for c in _WS_ACTIVITY_COLS if c in _worker_status_columns()]
        if cols:
            extra = {}
            try:
                conn = _connect()
                try:
                    q = f'SELECT worker_idx, {", ".join(cols)} FROM worker_status'
                    for r in conn.execute(q).fetchall():
                        extra[r[0]] = dict(zip(cols, r[1:]))
                finally:
                    conn.close()
            except Exception:
                extra = {}
            for r in rows:
                r.update(extra.get(r.get('worker_idx')) or {})
    for r in rows:
        for c in _WS_ACTIVITY_COLS:
            if not r.get(c):
                r[c] = None
    return rows


def _bot_alive() -> bool:
    ctl = _db.get_control()
    return bool(ctl.get('running')) and _is_pid_alive(ctl.get('pid'))


def _live_worker_rows() -> list:
    """Heartbeat rows for a bot that is actually alive, newest-numbered last.

    Gated on the PID, not on the table alone: a force-killed bot leaves rows behind with
    nothing left to clear them, and trusting them made /api/status claim accounts were in
    flight while /api/workers (which has always had this gate) returned [].
    """
    if not _bot_alive():
        return []
    rows = _read_worker_status()
    return sorted(rows, key=lambda x: (x.get('worker_idx') or 0))


def _worker_status_by_email() -> dict:
    return {w['email']: w for w in _live_worker_rows() if w.get('email')}


def _worker_number(worker_idx) -> int:
    """Worker ordinal from its CDP port (main.py bases chrome_port at 9222). Clamped so a
    non-default base can never render 'Worker -3'."""
    try:
        idx = int(worker_idx)
    except (TypeError, ValueError):
        return 1
    return max(1, idx - 9222 + 1) if idx >= 9222 else max(1, idx + 1)


def _worker_activity(w: dict, now: Optional[datetime] = None) -> dict:
    """The activity/staleness block every worker- and account-shaped response carries."""
    now = now or datetime.now(timezone.utc)
    seen = _parse_db_time(w.get('updated_at'))
    last_seen_sec = max(0, int((now - seen).total_seconds())) if seen else None
    key = w.get('activity') or None
    return {
        'activity': key,
        'activity_detail': w.get('activity_detail') or None,
        'activity_label': activity_label(key),
        'last_seen_sec': last_seen_sec,
        'stale': bool(last_seen_sec is not None and last_seen_sec > WORKER_STALE_SEC),
    }


# ─────────────────────────────────────────────────────────────────────────────────────
# Per-account counters — read in ONE pass per request so every number in a response is
# taken from the same instant and the same scope (all-time, per the DB's own rows).
# They used to be read account-by-account with four fresh sqlite connections EACH
# (get_account_state + get_status_counts + flagged_accounts + a FULL get_account_flags()
# scan per account), which both cost N× the work and let two tiles of one screen land on
# two different snapshots.
# ─────────────────────────────────────────────────────────────────────────────────────

# server_joins.status buckets. `joined`/`applied`/`refused` keep EXACTLY main.py's
# get_status_counts definitions (the renderer's existing columns), and the statuses that
# used to vanish into its dropped `other` bucket are now reported too.
_JOINED_STATUSES = frozenset({'joined', 'already_joined'})
_APPLIED_STATUSES = frozenset({'application_pending', 'applied'})
_REFUSED_STATUSES = frozenset({'invite_invalid', 'no_join_button', 'captcha_blocked',
                               'kicked', 'unable_to_join', 'server_blocked'})
# Statuses that mean "the account IS in this server" even though the row no longer says
# 'joined': save_server_join does INSERT OR REPLACE on PK (email, server_name), so a
# post-join step (notification setup, verification gate, census) OVERWRITES the 'joined'
# status with its own outcome. That is why get_joined_count() reports 58 for this fleet
# while the guild census sees 197 memberships — see the report for main.py.
_IN_SERVER_STATUSES = _JOINED_STATUSES | frozenset({
    'gate_pending', 'gate_unsafe', 'needs_manual', 'notifs_failed', 'notifs_unavailable',
    'verify_unavailable', 'verified', 'verification_complete', 'full_verified',
    'terms_accepted', 'captcha_solved',
    # A failed verification still means the account IS in the server — it only
    # failed the gate. This used to be written as 'joined', so it counted here by
    # accident; once main.py gave it its own status, omitting it would silently
    # under-count in_servers by the number of failed verifications.
    'verify_failed',
    # Same reasoning for the statuses that replaced the old overloaded
    # 'verify_unavailable': the account is IN each of these servers, it just has
    # not got through the gate. Omitting them would drop them out of in_servers.
    'verify_unreachable', 'gate_incomplete', 'verify_quota_blocked'})

_ZERO_JOIN_COUNTS = {'joined': 0, 'applied': 0, 'refused': 0, 'other': 0,
                     'recorded': 0, 'in_servers': 0}


def _run_started_utc() -> Optional[str]:
    """When the CURRENT run started, as a 'YYYY-MM-DD HH:MM:SS' UTC string.

    None when no run is going, which callers read as "no run to scope to".
    bot_control.started_at is an ISO-8601 UTC timestamp; server_joins.joined_at
    is written by SQLite's datetime('now'), which is also UTC, so the two are
    directly comparable once the ISO 'T' and offset are trimmed.
    """
    try:
        ctl = _db.get_control() or {}
        if not ctl.get('running'):
            return None
        raw = str(ctl.get('started_at') or '').strip()
        if not raw:
            return None
        return raw.replace('T', ' ')[:19]
    except Exception:
        return None


def _new_guilds_by_email(since: str) -> dict:
    """email -> how many servers the account ENTERED since `since` (UTC string).

    This, not the server_joins bucket, is what "joined this run" means under
    strategy 6. The bot does not do the joining there — the bomba-rejoin
    extension does — so server_joins only ever gets a row when the BOT itself
    touches a server, and even then a post-join step overwrites the 'joined'
    status with its own outcome (see _IN_SERVER_STATUSES). The card therefore
    sat at 0 while the account was visibly gaining servers.

    account_guilds.first_seen is written when the census meets a guild for the
    first time, and the census reads Discord's own /users/@me/guilds. So it
    counts every join regardless of who performed it — bot, extension, or the
    owner by hand — and it moves in step with the SERVERS tile beside it, which
    is exactly the consistency that was missing.
    """
    out = {}
    try:
        conn = _connect()
        try:
            rows = conn.execute(
                'SELECT email, COUNT(*) FROM account_guilds '
                'WHERE first_seen IS NOT NULL AND first_seen >= ? '
                'GROUP BY email', (since,)).fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []
    for email, n in rows:
        if email:
            out[email] = int(n or 0)
    return out


def _join_counts_by_email(since: Optional[str] = None) -> dict:
    """email -> bucketed server_joins counts, in one GROUP BY instead of one query per
    account. Same bucket definitions as main.py's get_status_counts, plus `other`,
    `recorded` (every outcome row = every server actually attempted) and `in_servers`.

    `since` (a UTC 'YYYY-MM-DD HH:MM:SS' string) restricts the count to rows
    touched at or after that instant — which is what makes the run_* buckets
    actually about this run. Without it these are ALL-TIME totals, and the
    worker card was labelling them "joined this run": it read "40 JOINED THIS
    RUN" on a run that was minutes old and had joined one server.
    """
    out = {}
    try:
        conn = _connect()
        try:
            if since:
                rows = conn.execute(
                    'SELECT email, status, COUNT(*) FROM server_joins '
                    'WHERE joined_at >= ? GROUP BY email, status', (since,)).fetchall()
            else:
                rows = conn.execute(
                    'SELECT email, status, COUNT(*) FROM server_joins '
                    'GROUP BY email, status').fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []
    for email, status, n in rows:
        if not email:
            continue
        n = int(n or 0)
        c = out.setdefault(email, dict(_ZERO_JOIN_COUNTS))
        s = (status or '').strip().lower()
        if s in _JOINED_STATUSES:
            c['joined'] += n
        elif s in _APPLIED_STATUSES:
            c['applied'] += n
        elif s in _REFUSED_STATUSES:
            c['refused'] += n
        else:
            c['other'] += n
        if s in _IN_SERVER_STATUSES:
            c['in_servers'] += n
        c['recorded'] += n
    return out


def _account_states() -> dict:
    """email -> {current_endpoint, attempts, ip_switches, done} in one query."""
    out = {}
    try:
        conn = _connect()
        try:
            rows = conn.execute('SELECT email, current_endpoint, attempts, ip_switches, done '
                                'FROM account_state').fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []
    for email, ep, attempts, switches, done in rows:
        if email:
            out[email] = {'current_endpoint': ep, 'attempts': int(attempts or 0),
                          'ip_switches': int(switches or 0), 'done': bool(done)}
    return out


def _flag_reasons() -> dict:
    """email -> flagged_accounts.reason in one query."""
    out = {}
    try:
        conn = _connect()
        try:
            rows = conn.execute('SELECT email, reason FROM flagged_accounts').fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []
    for email, reason in rows:
        if email:
            out[email] = reason
    return out


def _flag_reason(email: str) -> Optional[str]:
    return _flag_reasons().get(email)


def _account_snapshot() -> dict:
    """One consistent read of every per-account source a response needs."""
    try:
        flags = _db.get_account_flags() or {}
    except Exception:
        flags = {}
    worker_rows = _live_worker_rows()
    _since = _run_started_utc()
    return {
        'states': _account_states(),
        'joins': _join_counts_by_email(),
        # Genuinely scoped to the current run. Falls back to the all-time map
        # when nothing is running, so the card shows the last known figures
        # rather than blanking out between runs.
        'run_joins': _join_counts_by_email(_since) if _since else None,
        # Servers ENTERED this run, from the census — the only source that sees
        # the extension's joins. See _new_guilds_by_email.
        'run_new_guilds': _new_guilds_by_email(_since) if _since else None,
        'census': _census_counts_by_email(),
        'capped': _capped_emails(),
        'reasons': _flag_reasons(),
        'flags': flags,
        'worker_rows': worker_rows,
        'workers': {w['email']: w for w in worker_rows if w.get('email')},
        'now': datetime.now(timezone.utc),
    }


def _account_view(row: dict, running_emails: Optional[dict] = None,
                  snap: Optional[dict] = None) -> dict:
    """One account's roster row + live counters + what it is doing right now.

    `snap` is an _account_snapshot(); without one the account is read on its own (kept so
    the single-account endpoints stay a one-liner). `running_emails` is still accepted
    positionally for every existing caller.
    """
    email = row['email']
    if snap is None:
        _s = _run_started_utc()
        snap = {'states': {email: _db.get_account_state(email)},
                'joins': _join_counts_by_email(),
                'run_joins': _join_counts_by_email(_s) if _s else None,
                'run_new_guilds': _new_guilds_by_email(_s) if _s else None,
                'census': _census_counts_by_email(),
                'capped': _capped_emails(),
                'reasons': _flag_reasons(),
                'flags': (_db.get_account_flags() or {}),
                'workers': running_emails if running_emails is not None else _worker_status_by_email(),
                'now': datetime.now(timezone.utc)}
    workers = running_emails if running_emails is not None else snap.get('workers') or {}
    state = snap['states'].get(email) or {'current_endpoint': None, 'attempts': 0,
                                          'ip_switches': 0, 'done': False}
    counts = snap['joins'].get(email) or dict(_ZERO_JOIN_COUNTS)
    # The run_* block below reports THIS RUN. When a run is going, read it from
    # the run-scoped map; otherwise fall back to the all-time counts (same
    # numbers as before, and the card is not showing a live run anyway).
    _run_map = snap.get('run_joins')
    run_counts = (_run_map.get(email) or dict(_ZERO_JOIN_COUNTS)) if _run_map is not None else counts
    # "Joined this run" comes from the census when a run is going, because the
    # extension does the joining and never writes server_joins. Falls back to
    # the bot's own bucket when there is no run to scope to.
    _new_map = snap.get('run_new_guilds')
    run_joined = (int(_new_map.get(email) or 0)
                  if _new_map is not None else run_counts['joined'])
    census = snap['census'].get(email) or dict(_ZERO_CENSUS)
    done = bool(state.get('done'))
    worker = workers.get(email)
    running = worker is not None
    reason = snap['reasons'].get(email)
    account_flag = snap['flags'].get(email) or {}
    is_deferred = bool(account_flag.get('deferred'))
    if reason == 'account_disabled':
        status = 'disabled'
    elif done:
        status = 'done'
    elif running:
        status = 'running'
    elif is_deferred:
        # Suspected Discord-side "Limited Access" (account-level, not IP-level) — see
        # join_discord_servers' "unable to accept" handling. Auto-clears when it expires.
        status = 'deferred'
    elif reason:
        status = 'error'
    else:
        status = 'idle'
    view = {
        'email': email,
        'status': status,
        'current_ip': state.get('current_endpoint') or None,
        'joined': counts['joined'],
        'refused': counts['refused'],
        'applied': counts['applied'],
        'attempts': state.get('attempts', 0),
        'ip_switches': state.get('ip_switches', 0),
        'done': done,
        'enabled': bool(row.get('enabled', True)),
        'deferred': is_deferred,
        'deferred_reason': account_flag.get('last_reason') if is_deferred else None,
        'deferred_until': account_flag.get('expires_at') if is_deferred else None,
        # ── added: the outcomes that used to be dropped, so the numbers close ──────────
        # joined + applied + refused + other == recorded == every server attempted.
        'other': counts['other'],
        'recorded': counts['recorded'],
        'join_attempts': counts['recorded'],
        'in_servers': counts['in_servers'],
    }
    # ── RUN-SCOPED vs ACCOUNT-SCOPED ──────────────────────────────────────────────────
    # The flat `joined`/`refused`/`applied`/`attempts` above are the BOT's own join-loop
    # counters for this run (account_state + server_joins). Under the default strategy 6
    # the bot does not join servers itself at all — the bomba-rejoin extension does — so
    # those counters stay near zero while the account really sits in ~100 guilds. They are
    # not fake, they measure the bot's own work; shown as "Worker: 17 joined" they read as
    # the account's server count, which is the "17 joined / 19 attempts for an account in
    # 100 servers" contradiction.
    #
    # Ground truth for "how many servers is this account in" is the account_guilds census
    # (_census_account_guilds in main.py, straight from Discord's own
    # /users/@me/guilds?with_counts=true). It is joined in here by email and carries the
    # `total_servers` / `can_post` / `read_only` / `needs_verification` / `census_at` set.
    #
    # Both scopes are ALSO offered under explicit prefixes and nested blocks so nothing is
    # ambiguous: run_* / `run` vs total_* / `account_totals`.
    view.update({
        'total_servers': census['total_servers'],      # account-scoped — census, real
        'servers_censused': census['total_servers'],    # alias, same number
        'can_post': census['can_post'],
        'read_only': census['read_only'],               # can_post + read_only == total_servers
        'verified': census['verified'],
        'needs_verification': census['needs_verification'],
        # verified + needs_verification + verification_other == total_servers
        'verification_other': census['verification_other'],
        'owned': census['owned'],
        'total_reach': census['total_reach'],
        'census_at': census['last_census'],             # None when never censused
        # Discord refused this account at its guild cap and it has been handed
        # to the Bomba panel. Reported next to SERVERS because the count on its
        # own is a snapshot and can lag the refusal -- see _capped_emails.
        'at_server_cap': _at_cap(email, census, snap),
        'run_joined': run_joined,
        'run_refused': run_counts['refused'],
        'run_applied': run_counts['applied'],
        'run_other': run_counts['other'],
        'run_recorded': run_counts['recorded'],
        'run_in_servers': run_counts['in_servers'],
        'run_attempts': state.get('attempts', 0),
        'run_ip_switches': state.get('ip_switches', 0),
    })
    view['run'] = {
        'scope': 'run',
        'joined': run_joined, 'refused': run_counts['refused'],
        'applied': run_counts['applied'], 'other': run_counts['other'],
        'recorded': run_counts['recorded'], 'in_servers': run_counts['in_servers'],
        'attempts': state.get('attempts', 0),
        'ip_switches': state.get('ip_switches', 0),
    }
    view['account_totals'] = {
        'scope': 'account',
        'total_servers': census['total_servers'], 'can_post': census['can_post'],
        'read_only': census['read_only'], 'verified': census['verified'],
        'needs_verification': census['needs_verification'],
        'verification_other': census['verification_other'],
        'owned': census['owned'], 'total_reach': census['total_reach'],
        'census_at': census['last_census'],
    }
    # ── added: what this account is doing RIGHT NOW (worker_status.activity) ───────────
    view.update(_worker_activity(worker or {}, snap.get('now')))
    view['worker_idx'] = worker.get('worker_idx') if worker else None
    view['worker_port'] = view['worker_idx']
    view['worker_number'] = _worker_number(worker['worker_idx']) if worker else None
    view['worker_ip'] = _norm_endpoint(worker.get('endpoint')) if worker else None
    if not view['current_ip']:
        view['current_ip'] = view['worker_ip']
    return view


# Machine-readable statement of WHICH SCOPE each number belongs to, shipped on
# /api/status and /api/workers. The whole bug class fixed here is two scopes rendered side
# by side with nothing to tell them apart ("17 joined · 19 attempts" for an account that
# is in 100 servers; "196 joins · 0 attempts"). A UI that groups by this map cannot do it
# again.
FIELD_SCOPES = {
    'run': ['joined', 'refused', 'applied', 'attempts', 'ip_switches', 'other',
            'recorded', 'join_attempts', 'in_servers', 'total_joined', 'total_attempts',
            'total_join_attempts', 'total_refused', 'total_applied', 'total_other',
            'total_recorded', 'total_in_servers', 'total_ip_switches',
            'run_joined', 'run_refused', 'run_applied', 'run_other', 'run_recorded',
            'run_in_servers', 'run_attempts', 'run_ip_switches'],
    'account': ['total_servers', 'servers_censused', 'can_post', 'read_only', 'verified',
                'needs_verification', 'verification_other', 'owned', 'total_reach',
                'census_at', 'total_servers_censused', 'total_verified',
                'total_needs_verification', 'total_can_post', 'total_read_only'],
    'live': ['workers', 'workers_active', 'workers_configured', 'workers_stale',
             'accounts_active', 'activity', 'activity_detail', 'activity_label',
             'last_seen_sec', 'stale', 'ips_in_use', 'ips_cooling'],
    'labels': {
        'run': "the bot's own join-loop counters for this run (account_state + "
               "server_joins). Strategy 6 has the bomba-rejoin extension do the joining, "
               "so these stay near zero while the account is in ~100 guilds.",
        'account': 'the account_guilds census — what the account is really in, read from '
                   "Discord's own /users/@me/guilds. Ground truth for server counts.",
        'live': 'live worker/IP state from the worker_status heartbeat, valid only while '
                'the bot process is alive.',
    },
}


def _totals(per_account: list) -> dict:
    """Fleet totals — one coherent set, from the one per-account pass above, so no caller
    has to mix /api/status with /api/stats to fill a row of tiles."""
    keys = ('joined', 'refused', 'applied', 'attempts', 'ip_switches', 'other',
            'recorded', 'join_attempts', 'in_servers', 'servers_censused', 'can_post',
            'read_only', 'verified', 'needs_verification', 'verification_other',
            'total_servers', 'owned', 'total_reach',
            'run_joined', 'run_refused', 'run_applied', 'run_other', 'run_recorded',
            'run_in_servers', 'run_attempts', 'run_ip_switches')
    t = {k: sum(int(a.get(k) or 0) for a in per_account) for k in keys}
    t['accounts_total'] = len(per_account)
    t['done'] = sum(1 for a in per_account if a.get('done'))
    t['active'] = sum(1 for a in per_account if a.get('status') == 'running')
    t['idle'] = sum(1 for a in per_account if a.get('status') == 'idle')
    t['deferred'] = sum(1 for a in per_account if a.get('status') == 'deferred')
    t['errored'] = sum(1 for a in per_account if a.get('status') in ('error', 'disabled'))
    # How many accounts a run could actually WORK with right now. Not the same
    # as `active` (which counts accounts already running) and not the same as
    # `accounts_total` (which counts rows in accounts.json, enabled or not).
    #
    # This is what the Start button gates on. Pressing Start with nothing
    # enabled used to launch a run that opened browsers, found no account to
    # dispatch, and exited — looking exactly like a crash. The same count backs
    # the server-side refusal in start_bot, so the button and the API cannot
    # disagree about whether a run is possible.
    t['runnable'] = sum(
        1 for a in per_account
        if a.get('enabled')
        and not a.get('done')
        and not a.get('deferred')
        and a.get('status') != 'disabled')
    return t


async def _fleet() -> tuple:
    """(per_account, totals, snapshot) — the single scope every aggregate endpoint uses.
    The snapshot carries `roster` (accounts.json rows) so a caller that also needs the
    worker list does not re-read anything at a second instant."""
    async with _file_lock:
        rows = _read_accounts_raw()
    snap = _account_snapshot()
    snap['roster'] = rows
    per_account = [_account_view(r, None, snap) for r in rows]
    snap['per_account'] = {a['email']: a for a in per_account}
    return per_account, _totals(per_account), snap


def _workers_from(snap: dict) -> list:
    """The worker list built from an existing snapshot — same rows, same instant, so
    /api/status's embedded `workers_list` and GET /api/workers can never disagree."""
    views = snap.get('per_account') or {}
    now = snap.get('now')
    return [_worker_view(w, views.get(w.get('email')), now)
            for w in sorted(snap.get('worker_rows') or [],
                            key=lambda x: (x.get('worker_idx') or 0))]


async def list_accounts() -> list:
    per_account, _totals_unused, _snap = await _fleet()
    return per_account


def _worker_view(w: dict, view: Optional[dict], now: Optional[datetime] = None) -> dict:
    out = {
        'port': w['worker_idx'],
        'worker_idx': w['worker_idx'],
        'worker_number': _worker_number(w['worker_idx']),
        'email': w.get('email'),
        'current_ip': _norm_endpoint(w.get('endpoint')),
        'updated_at': w.get('updated_at'),
        'joined': view['joined'] if view else 0,
        'refused': view['refused'] if view else 0,
        'applied': view['applied'] if view else 0,
        'attempts': view['attempts'] if view else 0,
        'ip_switches': view['ip_switches'] if view else 0,
        'done': view['done'] if view else False,
        'account_status': view['status'] if view else None,
    }
    # ── added: the full per-account set, BOTH scopes, explicitly named ────────────────
    # run_*  / `run`            = the bot's own join-loop counters for this run
    # total_* / `account_totals` = the account_guilds census — what the account really is
    # in (ground truth; strategy 6 has the extension do the joining, so the run counters
    # are near zero for an account that is in ~100 guilds).
    for key in ('other', 'recorded', 'join_attempts', 'in_servers',
                'run_joined', 'run_refused', 'run_applied', 'run_other', 'run_recorded',
                'run_in_servers', 'run_attempts', 'run_ip_switches',
                'total_servers', 'servers_censused', 'can_post', 'read_only', 'verified',
                'needs_verification', 'verification_other', 'owned', 'total_reach'):
        out[key] = (view or {}).get(key) or 0
    out['census_at'] = (view or {}).get('census_at')
    out['run'] = (view or {}).get('run') or {}
    out['account_totals'] = (view or {}).get('account_totals') or {}
    # ── added: activity + staleness, straight off this worker's heartbeat row, so the UI
    #    can stop painting a green "Working" pill on a worker silent for two hours ──────
    out.update(_worker_activity(w, now))
    return out


async def list_workers() -> list:
    """Live per-worker status: which account each active worker is CURRENTLY processing,
    what that account is doing right now (activity/activity_detail/activity_label), how
    long ago the worker last reported (last_seen_sec/stale), plus that account's live
    stats — GET /api/accounts tells you an account's status is "running", but not WHICH of
    the N workers has it; this fills that gap directly.
    Empty list whenever the bot isn't running (same live-only semantics as _in_use_map)."""
    if not _bot_alive():
        return []
    _per_account, _totals_unused, snap = await _fleet()
    return _workers_from(snap)


async def add_accounts(new_accounts: list) -> int:
    if not isinstance(new_accounts, list) or not new_accounts:
        raise ApiError(400, 'body.accounts must be a non-empty array')
    for a in new_accounts:
        if not isinstance(a, dict) or not a.get('email') or not a.get('mail_password') or not a.get('discord_password'):
            raise ApiError(400, 'each account needs email, mail_password, discord_password')
    async with _file_lock:
        rows = _read_accounts_raw()
        existing = {r['email'] for r in rows}
        added = 0
        for a in new_accounts:
            if a['email'] in existing:
                continue
            rows.append({
                'email': a['email'],
                'mail_password': a['mail_password'],
                'discord_password': a['discord_password'],
                'enabled': True,
            })
            existing.add(a['email'])
            added += 1
        _write_accounts_raw(rows)
    return added


async def get_account(email: str) -> dict:
    async with _file_lock:
        rows = _read_accounts_raw()
    row = next((r for r in rows if r['email'] == email), None)
    if row is None:
        raise ApiError(404, f'unknown account: {email}')
    view = _account_view(row, None, _account_snapshot())
    state = _db.get_account_state(email)
    view['ips_used'] = state.get('ips_used', [])
    return view


async def update_account(email: str, fields: dict) -> None:
    async with _file_lock:
        rows = _read_accounts_raw()
        row = next((r for r in rows if r['email'] == email), None)
        if row is None:
            raise ApiError(404, f'unknown account: {email}')
        if 'mail_password' in fields:
            row['mail_password'] = fields['mail_password']
        if 'discord_password' in fields:
            row['discord_password'] = fields['discord_password']
        if 'enabled' in fields:
            row['enabled'] = bool(fields['enabled'])
        _write_accounts_raw(rows)


async def delete_account(email: str) -> None:
    async with _file_lock:
        rows = _read_accounts_raw()
        new_rows = [r for r in rows if r['email'] != email]
        if len(new_rows) == len(rows):
            raise ApiError(404, f'unknown account: {email}')
        _write_accounts_raw(new_rows)


async def reset_account(email: str) -> None:
    """Clear all progress for `email` (account_state / server_joins / flagged_accounts)
    and re-enable it, so the bot treats it as brand new on its next run."""
    import sqlite3
    async with _file_lock:
        rows = _read_accounts_raw()
        row = next((r for r in rows if r['email'] == email), None)
        if row is None:
            raise ApiError(404, f'unknown account: {email}')
        row['enabled'] = True
        _write_accounts_raw(rows)
    conn = sqlite3.connect(_db.db_path, timeout=30)
    try:
        conn.execute('DELETE FROM account_state WHERE email = ?', (email,))
        conn.execute('DELETE FROM server_joins WHERE email = ?', (email,))
        conn.execute('DELETE FROM flagged_accounts WHERE email = ?', (email,))
        # The guild census too, now that the ENOUGH_SERVERS goal is judged on
        # it rather than on server_joins. Without this, Reset cleared
        # account_state.done and the very next goal check read the untouched
        # census, saw the account already at the target, and marked it done
        # again — making Reset a no-op for the one thing it is pressed for.
        conn.execute('DELETE FROM account_guilds WHERE email = ?', (email,))
        conn.commit()
    finally:
        conn.close()


# ─────────────────────────────────────────────────────────────────────────────────────
# servers.txt (join list) — written in the exact numbered "N. Name / 🔗 URL" format that
# main.py's DiscordBot._load_servers() already parses, so the bot never sees a second format.
# ─────────────────────────────────────────────────────────────────────────────────────
_SERVER_LINE_RE = re.compile(
    r'(\d+)\.\s+(.+?)\s*\n\s*🔗\s*(https?://(?:discord\.gg|discord\.com/invite)/\S+)')


def _read_servers_raw() -> list:
    if not os.path.exists(SERVERS_FILE):
        return []
    with open(SERVERS_FILE, 'r', encoding='utf-8') as f:
        content = f.read()
    out = []
    for _num, name, url in _SERVER_LINE_RE.findall(content):
        out.append({'name': name.strip().rstrip('–').rstrip('-').strip(), 'invite_url': url.strip()})
    return out


def _write_servers_raw(servers: list) -> None:
    lines = [f'Total Discord Servers: {len(servers)}', '']
    for i, s in enumerate(servers, 1):
        lines.append(f'     {i}. {s["name"]}')
        lines.append(f'        🔗 {s["invite_url"]}')
        lines.append('')
    tmp = SERVERS_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines))
    os.replace(tmp, SERVERS_FILE)


async def list_servers() -> list:
    async with _file_lock:
        servers = _read_servers_raw()
    return [{'id': i, 'name': s['name'], 'invite_url': s['invite_url']} for i, s in enumerate(servers)]


async def replace_servers(servers: list) -> int:
    if not isinstance(servers, list):
        raise ApiError(400, 'body.servers must be an array')
    clean = []
    for s in servers:
        if not isinstance(s, dict) or not s.get('name') or not s.get('invite_url'):
            raise ApiError(400, 'each server needs name and invite_url')
        clean.append({'name': s['name'], 'invite_url': s['invite_url']})
    async with _file_lock:
        _write_servers_raw(clean)
    return len(clean)


async def add_server(name: str, invite_url: str) -> None:
    if not name or not invite_url:
        raise ApiError(400, 'name and invite_url are required')
    async with _file_lock:
        servers = _read_servers_raw()
        servers.append({'name': name, 'invite_url': invite_url})
        _write_servers_raw(servers)


async def delete_server(server_id: int) -> None:
    async with _file_lock:
        servers = _read_servers_raw()
        if server_id < 0 or server_id >= len(servers):
            raise ApiError(404, f'unknown server id: {server_id}')
        del servers[server_id]
        _write_servers_raw(servers)


def _invite_code(url: str) -> str:
    code = (url or '').split('?')[0].split('#')[0].rstrip('/')
    if 'discord.gg/' in code:
        return code.split('discord.gg/')[-1]
    if 'discord.com/invite/' in code:
        return code.split('discord.com/invite/')[-1]
    return code.split('/')[-1]


async def servers_progress() -> dict:
    """Categorized breakdown of accounts by onboarding stage, read straight from
    join_progress.json (the bot's own JoinProgressTracker file). Real stage names, from
    join_progress.STAGES: 'full_verified' / 'terms_accepted' / 'captcha_solved' /
    'joined_only' / 'needs_manual' (note: 'full_verified', not 'fully_verified')."""
    groups = {s: [] for s in _JOIN_STAGES}
    if os.path.exists(JOIN_PROGRESS_FILE):
        try:
            with open(JOIN_PROGRESS_FILE, 'r', encoding='utf-8') as f:
                loaded = json.load(f)
            if isinstance(loaded, dict) and isinstance(loaded.get('groups'), dict):
                for stage, entries in loaded['groups'].items():
                    if stage in groups:
                        groups[stage] = entries or []
        except (json.JSONDecodeError, OSError):
            pass
    return {stage: len(entries) for stage, entries in groups.items()}


# ─────────────────────────────────────────────────────────────────────────────────────
# ips.txt (proxy pool config) + live in_use/cooling state
# ─────────────────────────────────────────────────────────────────────────────────────
def _read_ips_raw() -> list:
    if not os.path.exists(IPS_FILE):
        return []
    out = []
    for line in open(IPS_FILE, encoding='utf-8'):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        out.extend(_expand_endpoint(line))
    return list(dict.fromkeys(out))


def _expand_endpoint(line: str) -> list:
    if ':' not in line:
        return [line]
    host, port_part = line.rsplit(':', 1)
    if '-' in port_part:
        start, end = port_part.split('-', 1)
        try:
            return [f'{host}:{p}' for p in range(int(start), int(end) + 1)]
        except ValueError:
            return [line]
    return [line]


def _write_ips_raw(endpoints: list) -> None:
    tmp = IPS_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write('# Proxy endpoints — managed by the REST control API (PUT/POST/DELETE /api/ips)\n')
        for e in endpoints:
            f.write(e + '\n')
    os.replace(tmp, IPS_FILE)


def _in_use_map() -> dict:
    """endpoint -> account email actually held by a LIVE worker right now, derived from the
    worker_status heartbeat (updated whenever a worker starts an account, cleared whenever a
    worker stops/finishes — see main.py's _run_one / clear_worker_status).

    Deliberately NOT derived from account_state.current_endpoint: that field just records the
    last IP an account was ever pinned to (for RESUME-SAME-IP on its NEXT run) and is never
    cleared when the bot stops — reading it directly showed IPs as "in use" indefinitely, even
    with the bot fully stopped and no Chrome running at all (the exact bug being fixed here).

    Also gated on the bot actually being alive: if it crashed without going through the normal
    stop path (killed outside the API, RDP reboot, etc.), worker_status rows could be stale
    with nothing left to clear them — check the PID directly rather than trust the heartbeat
    table alone.
    """
    return {_norm_endpoint(w.get('endpoint')): w['email'] for w in _live_worker_rows()
            if _norm_endpoint(w.get('endpoint')) and w.get('email')}


async def list_ips() -> list:
    async with _file_lock:
        endpoints = _read_ips_raw()
    in_use = _in_use_map()
    cooldowns = _db.get_ip_cooldowns()
    ip_flags = _db.get_ip_flags()  # endpoint -> {fail_count, blacklisted, last_reason}
    now = datetime.now(timezone.utc)
    out = []
    for ep in endpoints:
        until = cooldowns.get(ep)
        cooling = False
        if until:
            try:
                cooling = datetime.fromisoformat(until) > now
            except ValueError:
                cooling = False
        flag = ip_flags.get(ep) or {}
        is_blacklisted = bool(flag.get('blacklisted', False))
        reason_type = flag.get('reason_type')
        # Single unambiguous health label so the dashboard NEVER has to re-derive precedence and
        # can't mislabel a blacklisted IP as "free". Precedence: blacklisted > cooling > free.
        # `in_use_by` is orthogonal (a worker can hold an IP that is also blacklisted during a
        # whole-pool pileup) and is shown separately as the account chip.
        if is_blacklisted:
            status = 'blacklisted'
        elif cooling:
            status = 'cooling'
        else:
            status = 'free'
        # Friendly reason for the blacklist badge text.
        reason_label = {
            'cloudflare': 'Cloudflare block',
            'discord_rate_limit': 'Discord rate-limit',
        }.get(reason_type, 'flagged' if is_blacklisted else None)
        out.append({
            'endpoint': ep,
            'in_use_by': in_use.get(ep),
            'cooling': cooling,
            'cooling_until': until if cooling else None,
            # Persistent blacklist — 2+ failures of EITHER type blacklists the endpoint until
            # it auto-expires (ProxyIPPool.acquire() excludes it meanwhile). Duration depends on
            # reason_type: 'cloudflare' failures (Turnstile/login) = 24h, 'discord_rate_limit'
            # ("Unable to accept invite") = 1h — see main.py DatabaseManager.BLACKLIST_EXPIRY_HOURS.
            'status': status,                       # 'blacklisted' | 'cooling' | 'free'
            'blacklisted': is_blacklisted,
            'blacklist_reason': reason_label,       # 'Cloudflare block' | 'Discord rate-limit' | None
            'fail_count': flag.get('fail_count', 0),
            'last_fail_reason': flag.get('last_reason'),
            'fail_reason_type': reason_type,
            'blacklist_expires_at': flag.get('expires_at'),
        })
    return out


async def replace_ips(endpoints: Optional[list] = None, ranges: Optional[list] = None) -> int:
    all_eps = []
    if endpoints:
        for e in endpoints:
            all_eps.extend(_expand_endpoint(e))
    if ranges:
        for r in ranges:
            all_eps.extend(_expand_endpoint(r))
    if not all_eps:
        raise ApiError(400, 'body must include a non-empty "endpoints" or "ranges" array')
    all_eps = list(dict.fromkeys(all_eps))
    async with _file_lock:
        _write_ips_raw(all_eps)
    return len(all_eps)


async def add_ip(endpoint: str) -> None:
    if not endpoint:
        raise ApiError(400, 'endpoint is required')
    async with _file_lock:
        eps = _read_ips_raw()
        for e in _expand_endpoint(endpoint):
            if e not in eps:
                eps.append(e)
        _write_ips_raw(eps)


async def delete_ip(endpoint: str) -> None:
    async with _file_lock:
        eps = _read_ips_raw()
        if endpoint not in eps:
            raise ApiError(404, f'unknown IP endpoint: {endpoint}')
        eps.remove(endpoint)
        _write_ips_raw(eps)
        _db.clear_ip_cooling(endpoint)
        _db.clear_ip_flag(endpoint)


# ─────────────────────────────────────────────────────────────────────────────────────
# Config (settings)
# ─────────────────────────────────────────────────────────────────────────────────────
# Which settings need a worker restart to take effect vs. are read live at the next
# per-account loop checkpoint (see main.py's _run_one / get_config call sites).
_RESTART_REQUIRED = {
    'num_workers': True,
    'max_concurrent_accounts': True,   # hardcoded to 1/worker in run_multi_worker today
    'captcha_strategy': False,
    'enough_servers': False,
    'unable_switch_threshold': False,
    'account_switch_threshold': False,
    'account_defer_hours': False,
    # Re-read per server via db.get_config('ai_verify', 1) in the join loop → live.
    'ai_verify': False,
    # Read live via db.get_config at each handover, so a PUT takes effect without
    # a restart.
    'disable_after_bomba': False,
    # Strategy 6 only: how many BOT-OWNED parallel Discord verification tabs run next to
    # the single bomba-rejoin extension tab that does the joining (so the real tab count
    # is verify_tabs + 1). main.py re-reads it from app_config every keepalive tick via
    # _clamp_verify_tabs, so a PUT takes effect live — no restart.
    'verify_tabs': False,
}

# Accepted range for each app_config key. Everything incoming is coerced to int and
# clamped/rejected here, so a UI typo can never land a string or a negative in the DB.
_CONFIG_INT_RANGES = {
    'num_workers': (1, 32),
    'max_concurrent_accounts': (1, 16),
    'captcha_strategy': (1, 6),
    'enough_servers': (1, 100000),
    'unable_switch_threshold': (1, 100),
    'account_switch_threshold': (1, 100),
    'account_defer_hours': (1, 8760),
    'ai_verify': (0, 1),
    'disable_after_bomba': (0, 1),
    # Bounds come from main.py itself (VERIFY_TABS_MIN/MAX) so the API can never accept a
    # value the bot would silently clamp behind the operator's back.
    'verify_tabs': (getattr(bot_main, 'VERIFY_TABS_MIN', 1),
                    getattr(bot_main, 'VERIFY_TABS_MAX', 10)),
}

# Defaults the API guarantees GET /api/config reports even if main.py's CONFIG_DEFAULTS
# ever loses them, so the UI shows the real default instead of blank/0.
_CONFIG_FALLBACK_DEFAULTS = {
    'verify_tabs': getattr(bot_main, 'VERIFY_TABS_DEFAULT', 5),
    # ON by default: an account at the 100-server cap that is confirmed on the
    # panel is retired so later runs skip it.
    'disable_after_bomba': 1,
}

# ── Credential-style settings ────────────────────────────────────────────────────────
# The bot reads these with os.getenv / its own .env reader (see main.py's
# _read_key_env_or_dotenv), NOT from app_config — writing them to the DB would have no
# effect at all. So they go to the .env file instead, and ONLY these names may be
# written there: an explicit allowlist, never an arbitrary key from the request body.
ENV_FILE = os.path.join(BASE_DIR, '.env')

ENV_KEYS = (
    'GEMINI_API_KEY',
    'GEMINI_API_KEY_FALLBACK',
    'NVIDIA_API_KEY',
    'ANTHROPIC_API_KEY',
    'CAPSOLVER_KEY',
    'TWOCAPTCHA_KEY',
    'ANTICAPTCHA_KEY',
    'NOPECHA_API_KEY',
    'BOMBA_ACCESS_CODE',
    'CAPTCHA_PROXY_LOGIN',
    'CAPTCHA_PROXY_PASSWORD',
    # Also genuinely read by the bot, so the panel must be able to see/edit them:
    #   GEMINI_PRO_API_KEY  — second Gemini fallback (main.py 311, 4001, 6524, 12456)
    #   NVIDIA_NIM_API_KEY  — accepted alternative spelling of NVIDIA_API_KEY (main.py 439)
    # Both are usually empty; they are reported like any other credential.
    'GEMINI_PRO_API_KEY',
    'NVIDIA_NIM_API_KEY',
)

# DEPRECATED key names the Settings panel used to write. The bot never read them, so
# anything typed into the proxy fields was silently lost. They stay accepted on write and
# are honoured on read, but ALWAYS resolve to the canonical name the bot actually reads
# (main.py 519-520 / 4636-4637 / 6573-6574) — a write through an alias heals an .env that
# still carries the wrong key instead of letting the two spellings diverge.
ENV_KEY_ALIASES = {
    'PROXY_LOGIN': 'CAPTCHA_PROXY_LOGIN',
    'PROXY_PASSWORD': 'CAPTCHA_PROXY_PASSWORD',
}
_ENV_ALIASES_BY_CANON = {}
for _alias, _canon in ENV_KEY_ALIASES.items():
    _ENV_ALIASES_BY_CANON.setdefault(_canon, []).append(_alias)

# ── Non-secret .env settings ─────────────────────────────────────────────────────────
# Same file, same atomic writer, but NOT credentials: their plain values are returned by
# GET /api/config and they are deliberately kept OUT of ENV_KEYS, because _log_redactors()
# walks ENV_KEYS and enrolling a proxy host/port there would blank '1.2.3.4:8080' out of
# every IP-pool log line the operator needs to read.
#
# The bot reads both with plain os.getenv (main.py 517-518, 4634-4635, 6571-6572), so .env
# is where they have to land; without them the panel's proxy group could save the login and
# password but not the host/port they authenticate against.
ENV_SETTINGS = (
    'CAPTCHA_PROXY_ADDRESS',
    'CAPTCHA_PROXY_PORT',
)

# Every name this module may write into .env — the allowlist _write_env_keys enforces.
ENV_WRITABLE = ENV_KEYS + ENV_SETTINGS

# A hostname (RFC-1123 labels) or a bare IPv4/IPv6 literal. No scheme, no path, no port:
# the port is its own field, and a value like 'http://host:8080' would silently break
# main.py's `int(port)` / host:port assembly.
_HOSTNAME_RE = re.compile(
    r'^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
    r'(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$')

# Below this length a 4-character tail is most of the secret, so no hint is returned at
# all (BOMBA_ACCESS_CODE is 6 characters — it gets '').
HINT_MIN_LEN = 8

# Every .env value is only consulted at bot/worker startup (module-level loaders and
# per-worker Config construction), so changing one always needs a restart.
_ENV_KEY_RE = re.compile(r'^[A-Z][A-Z0-9_]*$')


def _resolve_env_key(key: str) -> Optional[str]:
    """Canonical ENV_KEYS name for a requested key, or None if it is not a credential."""
    if not isinstance(key, str):
        return None
    k = key.strip()
    k = ENV_KEY_ALIASES.get(k, k)
    return k if k in ENV_KEYS else None


# NOTE: the old _mask_secret() helper (which produced the human-readable 'set (…vBO0)' /
# 'empty' strings) is gone. BOTH GET and PUT /api/config now report credentials in the one
# structured shape built by _credential_entry() — two shapes in the same API is exactly how
# the original bug happened: the panel could not tell a status string from a value.


def _parse_env_text(text: str) -> dict:
    """name -> unquoted value for every credential-ish line of an .env body.

    Only the FIRST occurrence of a name is kept, matching main.py's own reader
    (_read_key_env_or_dotenv returns the first non-empty match in file order).
    """
    values = {}
    for line in text.split('\n'):
        stripped = line.strip()
        if not stripped or stripped.startswith('#') or '=' not in stripped:
            continue
        name, raw = stripped.split('=', 1)
        name = name.strip()
        if name in ENV_WRITABLE or name in ENV_KEY_ALIASES:
            values.setdefault(name, raw.strip().strip('"').strip("'"))
    return values


def _read_env_file_values() -> dict:
    """_parse_env_text over the .env file; {} when it is missing or unreadable."""
    try:
        if os.path.exists(ENV_FILE):
            with open(ENV_FILE, 'r', encoding='utf-8', errors='replace') as f:
                return _parse_env_text(f.read())
    except OSError:
        pass
    return {}


def _credential_value(key: str, file_values: Optional[dict] = None) -> tuple:
    """(value, source) for one canonical credential key — the real value, never logged.

    .env FIRST, os.environ only as a fallback — deliberately the opposite of main.py's
    read precedence, because this is what the Settings panel both shows and overwrites:

    importing main.py (api_store does) runs its module-level key rotator, which assigns
    os.environ['GEMINI_API_KEY'] = <active key from keys.txt> (main.py 238/245) and even
    parks literals like 'puter-placeholder' / 'claude-placeholder' / 'nvidia-placeholder'
    there (5225/5304/5633). Reading environ first therefore reported a DIFFERENT key than
    the file holds (39 chars from keys.txt vs the 53-char .env key) and a reveal would
    have handed the panel a value that, saved back, would overwrite the real .env entry.

    source: 'env' (from .env — the store writes go to), 'process-env' (present only in
    this process's environment), 'env-alias-deprecated' (only under a deprecated name, so
    a credential the old panel mis-saved still shows as present), or None when unset.
    """
    values = _read_env_file_values() if file_values is None else file_values
    file_value = (values.get(key) or '').strip()
    if file_value:
        return file_value, 'env'
    env_value = (os.environ.get(key) or '').strip()
    if env_value:
        return env_value, 'process-env'
    for alias in _ENV_ALIASES_BY_CANON.get(key, ()):
        alias_value = (values.get(alias) or '').strip() or (os.environ.get(alias) or '').strip()
        if alias_value:
            return alias_value, 'env-alias-deprecated'
    return '', None


def _credential_entry(value: str, source: Optional[str]) -> dict:
    """The masked, machine-readable shape GET /api/config reports per credential.

    NEVER includes the value itself: presence, a 4-character tail (only when the value is
    long enough that the tail cannot identify it), its length and where it came from.
    """
    v = value or ''
    if not v:
        return {'set': False, 'hint': '', 'length': 0, 'source': None}
    return {
        'set': True,
        'hint': f'…{v[-4:]}' if len(v) >= HINT_MIN_LEN else '',
        'length': len(v),
        'source': source,
    }


def _coerce_config_value(key: str, value):
    """int-coerce + range-check one app_config value, or 400."""
    low, high = _CONFIG_INT_RANGES[key]
    if isinstance(value, bool):
        # Only the 0/1 toggles may arrive as a JSON boolean.
        if low == 0 and high == 1:
            return int(value)
        raise ApiError(400, f'{key} must be an integer between {low} and {high}')
    if isinstance(value, int):
        ivalue = value
    elif isinstance(value, str) and re.fullmatch(r'[+-]?\d+', value.strip()):
        ivalue = int(value.strip())
    else:
        raise ApiError(400, f'{key} must be an integer between {low} and {high}')
    if ivalue < low or ivalue > high:
        raise ApiError(400, f'{key} must be an integer between {low} and {high}')
    return ivalue


def _coerce_env_value(key: str, value) -> str:
    """Credentials are single-line strings. No newlines (they would forge extra .env
    lines), no surrounding whitespace. An empty string clears the key."""
    if value is None:
        value = ''
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        value = str(value)
    if not isinstance(value, str):
        raise ApiError(400, f'{key} must be a string')   # never echo the value
    value = value.strip()
    if '\n' in value or '\r' in value or '\x00' in value:
        raise ApiError(400, f'{key} must be a single-line value')
    if len(value) > 4096:
        raise ApiError(400, f'{key} is too long')
    return value


def _coerce_env_setting(key: str, value) -> str:
    """Validate one NON-secret .env setting. Unlike a credential these are echoed back in
    full, so a bad value must be rejected with a clear message rather than stored."""
    if value is None:
        value = ''
    if isinstance(value, bool):
        raise ApiError(400, f'{key} must be a string')
    if isinstance(value, (int, float)):
        value = str(int(value)) if float(value).is_integer() else str(value)
    if not isinstance(value, str):
        raise ApiError(400, f'{key} must be a string')
    value = value.strip()
    if '\n' in value or '\r' in value or '\x00' in value:
        raise ApiError(400, f'{key} must be a single-line value')
    if not value:
        return ''                              # empty clears the setting (proxy disabled)
    if key == 'CAPTCHA_PROXY_PORT':
        if not re.fullmatch(r'\d{1,5}', value) or not 1 <= int(value) <= 65535:
            raise ApiError(400, f'{key} must be an integer between 1 and 65535')
        return str(int(value))
    if key == 'CAPTCHA_PROXY_ADDRESS':
        host = value
        try:                                   # an IPv4/IPv6 literal is always acceptable
            import ipaddress
            ipaddress.ip_address(host.strip('[]'))
            return host
        except ValueError:
            pass
        if not _HOSTNAME_RE.match(host):
            raise ApiError(400, f'{key} must be a hostname or IP address '
                                '(no scheme, port or path)')
        return host
    if len(value) > 4096:
        raise ApiError(400, f'{key} is too long')
    return value


def get_env_settings() -> dict:
    """The NON-secret .env settings, plain values included:

        {'CAPTCHA_PROXY_ADDRESS': {'value': '1.2.3.4', 'set': True, 'source': 'env'}}

    Separate from `credentials` on purpose: these are not secrets, so there is nothing to
    mask and no reveal call needed — and they are not in ENV_KEYS, so the bot.log redactor
    never blanks a proxy endpoint out of the logs.
    """
    file_values = _read_env_file_values()
    out = {}
    for key in ENV_SETTINGS:
        value = (file_values.get(key) or '').strip()
        source = 'env' if value else None
        if not value:
            value = (os.environ.get(key) or '').strip()
            source = 'process-env' if value else None
        out[key] = {'value': value, 'set': bool(value), 'source': source}
    return out


def _env_line(key: str, value: str) -> str:
    """Quote only when needed, and only in a way main.py's own .env reader understands
    (it does `.strip().strip('"').strip("'")` — no backslash un-escaping), so never emit
    an escape sequence that would be read back literally."""
    if not value or not any(c in value for c in ' \t#\'"'):
        return f'{key}={value}'
    if '"' not in value:
        return f'{key}="{value}"'
    if "'" not in value:
        return f"{key}='{value}'"
    raise ApiError(400, f'{key} cannot contain both single and double quotes')


def _write_env_keys(updates: dict) -> dict:
    """Update-or-append each allowlisted key in .env IN PLACE: every other line, comment
    and the file's ordering are preserved byte-for-byte. Atomic (temp file + os.replace)
    with a single rolling .bak, exactly like write_raw_file does for the list files.

    A value identical to what .env already stores is a NO-OP: the file (and its .bak) are
    left untouched rather than rewritten, so a Settings save that changes nothing cannot
    churn .env or roll a good backup away.

    Credential values are never logged and never returned; the caller builds the masked
    report from get_env_status() once the write has landed.
    """
    for key in updates:
        if key not in ENV_WRITABLE or not _ENV_KEY_RE.match(key):
            raise ApiError(400, f'unknown config key(s): {key}')
    try:
        if os.path.exists(ENV_FILE):
            with open(ENV_FILE, 'r', encoding='utf-8', errors='replace') as f:
                original = f.read()
        else:
            original = ''                      # missing .env → created below
    except OSError as e:
        raise ApiError(500, f'could not read .env: {e.strerror or e}')

    stored = _parse_env_text(original)
    # Unchanged values are dropped before anything is written. A key that is absent from
    # .env and is being set to '' counts as unchanged too.
    effective = {k: v for k, v in updates.items() if v != stored.get(k, '')}
    # A deprecated alias line still present in .env must go when its canonical key is
    # written, or the file would carry two spellings of the same credential.
    stale_aliases = {a for k in effective for a in _ENV_ALIASES_BY_CANON.get(k, ())
                     if a in stored}
    if not effective and not stale_aliases:
        return []                              # nothing to do: no write, no new .bak

    lines = original.split('\n') if original else []
    if original.endswith('\n'):
        lines = lines[:-1]                     # don't treat the final newline as a line
    remaining = dict(effective)
    kept = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith('#') or '=' not in stripped:
            kept.append(line)
            continue
        name = stripped.split('=', 1)[0].strip()
        if name in stale_aliases:
            continue                           # drop the dead PROXY_* line entirely
        if name in effective:
            # Rewrite EVERY occurrence, not just the first: main.py takes the first
            # non-empty match, so a stale duplicate further down could otherwise win
            # after the first line was cleared.
            remaining.pop(name, None)
            kept.append(_env_line(name, effective[name]))
        else:
            kept.append(line)
    lines = kept
    for key in ENV_WRITABLE:                   # append any key the file didn't have yet
        if key in remaining:
            lines.append(_env_line(key, remaining.pop(key)))
    data = ('\n'.join(lines) + ('\n' if lines else '')).encode('utf-8')
    if data == original.encode('utf-8'):       # belt and braces: byte-identical → no-op
        return []

    try:
        if os.path.exists(ENV_FILE):
            try:                               # single rolling backup of the old file
                with open(ENV_FILE, 'rb') as src:
                    previous = src.read()
                bak_tmp = ENV_FILE + '.bak.tmp'
                with open(bak_tmp, 'wb') as f:
                    f.write(previous)
                os.replace(bak_tmp, ENV_FILE + '.bak')
            except OSError:
                pass                           # backup is best-effort, never fatal
        tmp = ENV_FILE + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, ENV_FILE)
    except OSError as e:
        # Locked / read-only / AV-held file → a clear 400-level message, not a 500 trace.
        raise ApiError(503, f'could not write .env ({e.strerror or e}) — '
                             'close anything holding the file and retry')

    # MAKE THE NEW VALUES LIVE IN THIS PROCESS, not just on disk.
    #
    # api_store imports main.py, whose module-level load_dotenv() runs ONCE, at
    # import time, so os.environ keeps whatever .env said when the API started.
    # start_bot() then hands this process's environment to the bot through
    # subprocess.Popen, and the child's own load_dotenv() does NOT overwrite a
    # variable that already exists — override defaults to False, and an empty
    # string counts as existing.
    #
    # So a key saved in Settings was written to .env correctly, ignored by this
    # process, inherited by the bot as the old empty string, and then left alone
    # by dotenv. The bot logged
    #   NOPECHA_API_KEY empty in .env — extension will not solve
    # while the file plainly contained a 46-character key. Updating os.environ
    # here closes that gap for every credential, not just this one.
    for _k, _v in effective.items():
        os.environ[_k] = _v
    for _a in stale_aliases:
        os.environ.pop(_a, None)

    return sorted(set(effective) | stale_aliases)


def _env_for_bot() -> dict:
    """This process's environment, with .env's CURRENT credentials layered on.

    The bot inherits our environment, and its own load_dotenv() will not
    overwrite a variable that already exists, so any credential that changed on
    disk after this process started could never reach it. Re-reading the file at
    spawn time means the bot sees what .env says NOW — whether it was changed
    through Settings or edited by hand while the app was open.

    ONLY the ENV_KEYS/ENV_SETTINGS allowlist is layered, never the whole file.
    .env may also carry PROGRESS_API_PORT, PROGRESS_API_HOST or CHROME_PATH, and
    those are settled deliberately by the launcher for this run — letting the
    file win over them would hand the bot a different port from the one the
    desktop app is talking to.
    """
    env = dict(os.environ)
    try:
        with open(ENV_FILE, 'r', encoding='utf-8', errors='replace') as f:
            on_disk = _parse_env_text(f.read())
    except OSError:
        return env
    for key in ENV_WRITABLE:
        if key in on_disk:
            env[key] = on_disk[key]
    return env


def get_env_status() -> dict:
    """Which credentials are present, MASKED, as MACHINE-READABLE objects:

        {'GEMINI_API_KEY': {'set': True, 'hint': '…vBO0', 'length': 53, 'source': 'env'}}

    The old shape was a human-readable string ('set (…vBO0)'), which the Settings panel
    could not tell apart from a value — so every field rendered 'NOT SET' while all the
    credentials were in fact populated. The real value never appears here; use
    reveal_credential() (POST /api/config/reveal) for that.

    Reads the .env file first (see _credential_value for why os.environ is NOT trusted
    first here), then this process's environment, then a deprecated alias spelling.
    """
    file_values = _read_env_file_values()
    out = {}
    for key in ENV_KEYS:
        value, source = _credential_value(key, file_values)
        out[key] = _credential_entry(value, source)
    return out


def reveal_credential(key) -> dict:
    """The REAL value of ONE allowlisted credential, for the Settings panel's eye toggle.

    Returns {'key', 'value', 'set', 'source', 'length'}. An unknown key is a 400; an
    allowlisted but unset key is NOT an error — it answers with value '' and set False.
    The value is never logged (no caller logs it, aiohttp's access log is disabled, and
    get_logs()'s redactor would blank it out of bot.log anyway) and the response must be
    sent with Cache-Control: no-store — see api_server.reveal_config.
    """
    canonical = _resolve_env_key(key)
    if not canonical:
        # Echo only the requested NAME, never anything value-shaped.
        name = key.strip() if isinstance(key, str) else ''
        raise ApiError(400, f'unknown credential key: {name!r}' if name
                       else 'key must be one of the credential keys')
    value, source = _credential_value(canonical)
    return {
        'key': canonical,
        'value': value,
        'set': bool(value),
        'source': source,
        'length': len(value),
    }


def get_config() -> dict:
    """app_config, with every numeric key guaranteed to come back as an INT.

    app_config stores json.dumps(value), so a value written as the string '4' reads back
    as the string '4'. main.py's live-reload then compared/used it as a string —
    captcha_strategy once sat in the DB as '4' while the UI said 6 and the bot quietly ran
    4. Coercing here (and in _coerce_config_value on the way in) closes that both ways.
    """
    config = _db.get_all_config()
    for key, default in _CONFIG_FALLBACK_DEFAULTS.items():
        if config.get(key) is None:
            config[key] = default
    for key, (low, high) in _CONFIG_INT_RANGES.items():
        value = config.get(key)
        if value is None:
            continue
        try:
            config[key] = max(low, min(high, int(value)))
        except (TypeError, ValueError):
            config[key] = _CONFIG_FALLBACK_DEFAULTS.get(key, low)
    return config


def set_config(partial: dict) -> tuple:
    """Apply a partial settings update. Numeric/behavioural keys go to the app_config DB
    table; the credential keys in ENV_KEYS and the non-secret ENV_SETTINGS go to the .env
    file the bot actually reads.

    Returns (config, restart_required, credentials, env_settings). `credentials` is the
    SAME structured {set, hint, length, source} shape GET /api/config reports — one shape
    everywhere — and still never contains a value; `env_settings` carries plain values
    because those are not secrets. Both are reported for every credential/setting, not
    just the written ones, so the panel can re-render from one response."""
    if not isinstance(partial, dict) or not partial:
        raise ApiError(400, 'body must be a non-empty object')
    unknown = (set(partial) - set(_RESTART_REQUIRED) - set(ENV_KEYS)
               - set(ENV_SETTINGS) - set(ENV_KEY_ALIASES))
    if unknown:
        raise ApiError(400, f'unknown config key(s): {", ".join(sorted(unknown))}')
    # Validate EVERYTHING before writing anything, so a bad field can't leave the
    # settings half-applied across two different stores.
    db_updates = {k: _coerce_config_value(k, v) for k, v in partial.items()
                  if k in _RESTART_REQUIRED}
    env_updates = {}
    for k, v in partial.items():
        canonical = _resolve_env_key(k) if (k in ENV_KEYS or k in ENV_KEY_ALIASES) else None
        if not canonical:
            continue
        value = _coerce_env_value(canonical, v)
        if canonical in env_updates and env_updates[canonical] != value:
            # e.g. both PROXY_LOGIN and CAPTCHA_PROXY_LOGIN sent with different values —
            # refuse rather than silently picking one.
            raise ApiError(400, f'conflicting values for {canonical} '
                                '(a deprecated alias was sent alongside it)')
        env_updates[canonical] = value
    for k, v in partial.items():               # non-secret settings, validated and echoed
        if k in ENV_SETTINGS:
            env_updates[k] = _coerce_env_setting(k, v)
    restart_required = False
    for key, value in db_updates.items():
        _db.set_config(key, value)
        restart_required = restart_required or _RESTART_REQUIRED[key]
    if env_updates:
        _write_env_keys(env_updates)
        restart_required = True   # .env is only read at startup
    return get_config(), restart_required, get_env_status(), get_env_settings()


# ─────────────────────────────────────────────────────────────────────────────────────
# Control (start/stop/pause/resume) + status/stats
# ─────────────────────────────────────────────────────────────────────────────────────
def _is_pid_alive(pid: Optional[int]) -> bool:
    """Fast, NON-blocking liveness check. Called on every /api/health and /api/status (the
    endpoints the dashboard polls constantly), so it MUST NOT spawn a subprocess: the old
    tasklist call blocked the aiohttp event loop for the whole spawn, and under heavy CPU load
    (3 CloakBrowser Chromiums + hCaptcha vision solving) that stretched past the dashboard's
    request timeout → intermittent 'Bot is offline' while the bot was actually joining fine.
    Native ctypes OpenProcess is microseconds and never blocks."""
    if not pid:
        return False

    # If THIS process spawned the bot, ask the handle. poll() also reaps the
    # child, so a bot that has exited cannot linger as a zombie — and on POSIX a
    # zombie still answers kill(pid, 0), which would pin the dashboard to
    # "running" forever with no way back.
    try:
        proc = _bot_proc
        if proc is not None and int(proc.pid) == int(pid):
            return proc.poll() is None
    except Exception:
        pass

    # POSIX: signal 0 performs the existence and permission checks without
    # sending anything. This branch is why the macOS build reported the bot as
    # stopped while it was plainly running: the only checks here were
    # ctypes.windll (which does not exist off Windows) and `tasklist` (a Windows
    # command), so both raised and the function returned False unconditionally.
    # /api/status then said running=false forever, the Control tab kept offering
    # "Start Run" instead of Stop/Pause, and the dashboard showed
    # "No workers running" during a healthy run.
    if os.name != 'nt':
        try:
            os.kill(int(pid), 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True          # it exists; it just is not ours to signal
        except Exception:
            return False

    try:
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not h:
            return False
        try:
            code = ctypes.c_ulong()
            ok = k32.GetExitCodeProcess(h, ctypes.byref(code))
            # Handle opened → process exists. STILL_ACTIVE → definitely running (a real exit code
            # other than 259 means it's a lingering handle to an exited pid).
            return bool(ok) and code.value == STILL_ACTIVE
        finally:
            k32.CloseHandle(h)
    except Exception:
        # Windows only, and only if ctypes failed: tasklist is a Windows command.
        # (Reaching this on another OS is impossible now — the POSIX branch above
        # returns first — which is the whole point of the change.)
        try:
            out = subprocess.run(['tasklist', '/FI', f'PID eq {pid}'], capture_output=True,
                                  text=True, timeout=5)
            return str(pid) in out.stdout
        except Exception:
            return False


async def get_status() -> dict:
    """The dashboard's single coherent snapshot.

    Every count below comes from ONE pass over ONE scope (_fleet()), including the
    `totals` block — byte-identical to GET /api/stats's `totals` — so a screen can be
    filled from this response alone and cannot mix two endpoints' scopes against each
    other (the "SERVERS JOINED 196 · 0 attempts" class of contradiction: the value came
    from this endpoint while the hint came from /api/stats, whose `totals` is `{}`
    whenever that second request fails, is slow, or has not landed yet — rendering 0 for
    attempts, Verified, Failed and IP switches all at once).

    `workers` is now the LIVE worker count (same rows, same PID gate as GET /api/workers),
    so it can never again read "3 workers" above "0 ACTIVE"; the configured figure stays
    available as `workers_configured`.
    """
    ctl = _db.get_control()
    running = bool(ctl['running']) and _is_pid_alive(ctl.get('pid'))
    async with _file_lock:
        ips = _read_ips_raw()
    per_account, totals, snap = await _fleet()
    workers_list = _workers_from(snap)
    workers_active = len(workers_list)
    workers_configured = ctl.get('num_workers') or 0
    workers_stale = sum(1 for w in workers_list if w['stale'])
    cooldowns = _db.get_ip_cooldowns()
    now = snap.get('now') or datetime.now(timezone.utc)
    ips_cooling = 0
    for until in cooldowns.values():
        try:
            if datetime.fromisoformat(until) > now:
                ips_cooling += 1
        except (ValueError, TypeError):
            pass
    in_use = {_norm_endpoint(w.get('endpoint')): w.get('email')
              for w in (snap.get('worker_rows') or [])
              if _norm_endpoint(w.get('endpoint')) and w.get('email')}
    return {
        'running': running,
        'paused': bool(ctl['paused']) if running else False,
        # Heartbeat-derived when running (identical source to /api/workers), configured
        # count when stopped — see the docstring.
        'workers': workers_active if running else workers_configured,
        'accounts_total': totals['accounts_total'],
        'accounts_active': totals['active'],
        'accounts_done': totals['done'],
        # Accounts a run could dispatch right now — what Start gates on.
        'accounts_runnable': totals['runnable'],
        'total_joined': totals['joined'],
        'ips_total': len(ips),
        'ips_in_use': len({ep for ep in in_use if ep in ips}),
        'ips_cooling': ips_cooling,
        'started_at': ctl.get('started_at'),
        # ── added: the two worker quantities, named so they can't be confused ──────────
        'workers_configured': workers_configured,   # bot_control.num_workers at start
        'workers_active': workers_active,            # live worker_status heartbeat rows
        'workers_stale': workers_stale,              # of those, silent > WORKER_STALE_SEC
        'worker_stale_after_sec': WORKER_STALE_SEC,
        'workers_list': workers_list,                # == GET /api/workers' `workers`
        # ── added: the rest of the coherent set, same scope as `total_joined` ──────────
        'accounts_idle': totals['idle'],
        'accounts_deferred': totals['deferred'],
        'accounts_errored': totals['errored'],
        'total_attempts': totals['attempts'],          # login attempts (account_state)
        'total_join_attempts': totals['join_attempts'],  # servers with an outcome row
        'total_refused': totals['refused'],
        'total_applied': totals['applied'],
        'total_other': totals['other'],
        'total_recorded': totals['recorded'],
        'total_in_servers': totals['in_servers'],
        'total_ip_switches': totals['ip_switches'],
        'total_servers_censused': totals['servers_censused'],
        'total_verified': totals['verified'],
        'total_needs_verification': totals['needs_verification'],
        # ── account-scoped fleet truth: how many servers the accounts are REALLY in,
        #    from the account_guilds census, not from the bot's own join loop ───────────
        'total_servers': totals['total_servers'],
        'total_can_post': totals['can_post'],
        'total_read_only': totals['read_only'],
        'total_reach': totals['total_reach'],
        'totals': totals,                            # identical to /api/stats's `totals`
        'field_scopes': FIELD_SCOPES,
    }


async def get_stats() -> dict:
    per_account, totals, _snap = await _fleet()
    return {'totals': totals, 'accounts': per_account}


_LOG_REDACT_PLACEHOLDER = '«redacted»'


def _log_redactors() -> list:
    """Secret values to blank out of GET /api/logs: the API bearer token plus every
    credential in .env. The bot does not deliberately log these, but a traceback that
    echoes a request URL or a provider error body can, and the log is served verbatim."""
    secrets_seen = []
    try:
        import api_server
        secrets_seen.append(getattr(api_server, 'API_KEY', '') or '')
    except Exception:
        pass
    try:
        if os.path.exists(ENV_FILE):
            with open(ENV_FILE, 'r', encoding='utf-8', errors='replace') as f:
                for line in f:
                    stripped = line.strip()
                    if not stripped or stripped.startswith('#') or '=' not in stripped:
                        continue
                    name, raw = stripped.split('=', 1)
                    if name.strip() in ENV_KEYS:
                        secrets_seen.append(raw.strip().strip('"').strip("'"))
    except OSError:
        pass
    for k in ENV_KEYS:
        secrets_seen.append((os.environ.get(k) or '').strip())
    # keys.txt is a bare list of Gemini keys main.py loads directly — only the first of
    # them is usually mirrored into .env, so read the file itself too.
    try:
        keys_txt = os.path.join(BASE_DIR, 'keys.txt')
        if os.path.exists(keys_txt):
            with open(keys_txt, 'r', encoding='utf-8', errors='replace') as f:
                for line in f:
                    stripped = line.strip()
                    if stripped and not stripped.startswith('#'):
                        secrets_seen.append(stripped)
    except OSError:
        pass
    # Only values long enough to be a real credential — a short/empty one would match
    # everywhere and shred the log.
    return sorted({s for s in secrets_seen if len(s) >= 12}, key=len, reverse=True)


def get_logs(tail: int = 200) -> list:
    if not os.path.exists(LOG_FILE):
        return []
    with open(LOG_FILE, 'r', encoding='utf-8', errors='replace') as f:
        lines = f.readlines()
    out = [ln.rstrip('\n') for ln in lines[-tail:]]
    redactors = _log_redactors()
    if redactors:
        out = [_redact(ln, redactors) for ln in out]
    return out


def _redact(line: str, redactors: list) -> str:
    for s in redactors:
        if s in line:
            line = line.replace(s, _LOG_REDACT_PLACEHOLDER)
    return line


MAX_WORKERS = 32


async def start_bot(num_workers: Optional[int] = None, strategy: Optional[int] = None,
                    use_proxies: Optional[bool] = None) -> dict:
    """Spawn `python main.py` headlessly (--strategy + --num-workers, bypassing both
    interactive prompts — see the argparse block at the bottom of main.py). Idempotent:
    if the bot is already running, this is a no-op that returns the current state.

    `strategy` (1-6) is ALSO persisted to app_config: each account's _run_one live-reloads
    `db.get_config('captcha_strategy', …)`, so without this write the stored value would
    silently overwrite the caller's choice mid-run (the same bug class the interactive
    menu hit — see the comment above run_multi_worker's set_config call in main.py).

    `use_proxies=False` → pass `--no-proxies`, which makes main.py's master block collapse
    the ips list to [''] exactly as the interactive "[1] Use my own IP" branch does, so the
    run uses the machine's own IP and apply_instance() skips proxy setup entirely.

    Returns the EFFECTIVE values so the UI can confirm what actually started."""
    global _bot_proc
    async with _control_lock:
        cfg = _db.get_all_config()
        if strategy is None:
            strategy = cfg.get('captcha_strategy') or 4
        strategy = _coerce_config_value('captcha_strategy', strategy)
        workers = num_workers if num_workers is not None else (cfg.get('num_workers') or 3)
        workers = _coerce_config_value('num_workers', workers)
        use_own_ip = use_proxies is False

        ctl = _db.get_control()
        if ctl['running'] and _is_pid_alive(ctl.get('pid')):
            # Already running — report what IS running, not what was asked for.
            return {'running': True, 'started': False,
                    'num_workers': ctl.get('num_workers') or workers,
                    'strategy': cfg.get('captcha_strategy') or strategy,
                    'use_proxies': not use_own_ip}

        # NOTHING TO RUN? Then do not start.
        #
        # A run with no enabled account opens its browsers, finds no account to
        # dispatch, and exits seconds later — which on the dashboard is
        # indistinguishable from a crash. Refusing here is both clearer and
        # cheaper, and it means the Start button and the API agree: the button
        # gates on `accounts_runnable`, which is this same count.
        #
        # Checked AFTER the already-running branch above, so this can never
        # interfere with a run that is already going.
        try:
            _, _totals_now, _ = await _fleet()
            _runnable = int(_totals_now.get('runnable') or 0)
        except Exception:
            _runnable = 1          # unreadable roster: fail OPEN, never wedge Start
        if _runnable <= 0:
            raise ApiError(409, 'No account is enabled, so there is nothing for a '
                                'run to do. Enable at least one account on the '
                                'Accounts screen first.')

        _db.set_config('num_workers', workers)
        _db.set_config('captcha_strategy', strategy)
        # Frozen, main.py is not a file on disk — it exists only as a module inside
        # the PyInstaller bundle — so re-exec THIS exe with the --run-bot dispatch
        # flag that _run_api_only.py handles. Without this the packaged app could
        # serve statistics but never actually start the bot, because sys.executable
        # is botapi.exe and MAIN_PY points at a path that does not exist.
        # In a dev checkout this is unchanged: run the interpreter against main.py.
        if getattr(sys, 'frozen', False):
            cmd = [sys.executable, '--run-bot']
        else:
            cmd = [sys.executable, MAIN_PY]
        cmd += ['--strategy', str(strategy), '--num-workers', str(workers)]
        if use_own_ip:
            cmd.append('--no-proxies')
        proc = subprocess.Popen(cmd, cwd=BASE_DIR, env=_env_for_bot())
        _bot_proc = proc
        _db.set_control(running=1, paused=0, pid=proc.pid,
                         started_at=datetime.now(timezone.utc).isoformat(), num_workers=workers)
        return {'running': True, 'started': True, 'num_workers': workers,
                'strategy': strategy, 'use_proxies': not use_own_ip}


async def stop_bot() -> bool:
    global _bot_proc
    async with _control_lock:
        ctl = _db.get_control()
        pid = ctl.get('pid')
        if pid and _is_pid_alive(pid):
            try:
                subprocess.run(['taskkill', '/F', '/PID', str(pid), '/T'], capture_output=True, timeout=15)
            except Exception:
                pass
        _bot_proc = None
        _db.set_control(running=0, paused=0)
        # A hard taskkill gives workers no chance to clear their own heartbeat row (the
        # graceful _StopRequested path does that) — wipe them here so accounts_active/status
        # don't stay stuck on "running" for whatever account each worker was mid-processing.
        _db.clear_all_worker_status()
        return True


async def pause_bot() -> None:
    _db.set_control(paused=1)


async def resume_bot() -> None:
    _db.set_control(paused=0)


# ─────────────────────────────────────────────────────────────────────────────────────
# join_results — Discord tokens + guild IDs from successful joins
# ─────────────────────────────────────────────────────────────────────────────────────
async def get_join_results(limit: int = 1000, offset: int = 0, email_filter: str = None) -> list:
    """Get join results with Discord tokens. Optionally filter by email (filtered in SQL,
    before LIMIT/OFFSET, so a single-account lookup isn't lost behind other accounts'
    more-recent rows)."""
    return _db.get_join_results(limit, offset, email_filter or None)


async def get_join_results_count(email_filter: str = None) -> int:
    """Get total count of join results. Optionally filter by email."""
    return _db.get_join_results_count(email_filter or None)


async def clear_join_results(email: str = None) -> int:
    """Clear join results (optionally for a specific email). Returns rows deleted."""
    return _db.clear_join_results(email)


# ─────────────────────────────────────────────────────────────────────────────────────
# account_guilds — guild census (per-account + fleet-wide roll-up)
#
# Mirrors the SQL of main.py's DatabaseManager.get_account_guild_stats /
# get_account_guilds (same table, created there), but adds the filtering/sorting the
# control panel needs. Every query is parameterised and every helper degrades to an
# empty result if the table doesn't exist yet (fresh DB, census never run).
# ─────────────────────────────────────────────────────────────────────────────────────
GUILD_FILTERS = ('all', 'postable', 'readonly', 'needs_verification')
GUILD_SORTS = ('members', 'name')

# "Joined but not confirmed verified" — the gate/manual-review states the census writes,
# plus the empty/NULL join_status of a row saved before the gate was evaluated at all.
_NEEDS_VERIFICATION_SQL = (
    # 'verify_failed' belongs here, not in the leftover bucket: a server whose gate
    # the bot tried and failed is precisely a server that still needs verification,
    # and it is the one the operator most wants to see. The bot retries it after a
    # cooldown rather than treating it as settled.
    # 'verify_unavailable' is deliberately ABSENT: it now means the server offers
    # no gate at all, so it is read-only for this account rather than pending.
    # The three below are the opposite — a gate exists and has not been passed,
    # which is exactly what "needs verification" should surface.
    #
    # NOT can_post is part of the DEFINITION, not an optimisation. Without it
    # this counted every server whose join_status was NULL or '' — including
    # servers the account can already post in, which by definition have no gate
    # left to pass. Measured on the live DB: account-a reported 26 needing
    # verification while in 70 servers it could post in 56 (真 answer: 4), and
    # account-c reported 63 of 67 while able to post in 51 (真: 16). The
    # worker card said "26 NEEDS VERIFY" next to "56 CAN POST" out of 70, which
    # does not even add up, and the census sweep — which selects on can_post
    # being falsey — was meanwhile reporting 14. Two numbers for one quantity,
    # and the one on screen was the wrong one.
    #
    # TWO DIFFERENT CASES, and an earlier fix wrongly collapsed them.
    #
    # The original rule counted any NULL/'' status as "needs verification",
    # which swept in every server the account can already post in and that
    # nothing has ever looked at — 47 of them on one account, which is how a
    # card came to read "63 of 67 need verification" next to "51 can post".
    #
    # Blanket-requiring NOT can_post fixed that but broke the opposite case:
    # can_post comes from the guild-level permission bitfield, which does NOT
    # encode membership screening, so a server with an explicitly recorded
    # UNPASSED gate can still report can_post = 1. Measured on the live DB,
    # that rule hid 22 such servers — 10 gate_pending + 4 gate_incomplete on
    # one account, 8 gate_pending on another — all of them real work the bot
    # had already tried and failed. The repair migration in main.py knows this
    # state exists too: it deliberately only rewrites rows WHERE can_post = 0.
    #
    # So: an EXPLICIT unpassed-gate status always counts, whatever can_post
    # says — the bot recorded that verdict itself. A blank status counts only
    # when the account has no voice there, since otherwise there is nothing
    # that needs doing.
    "((join_status IN ('gate_pending','needs_manual','verify_failed',"
    "'verify_unreachable','gate_incomplete','verify_quota_blocked')) "
    "OR (NOT COALESCE(can_post, 0) "
    "    AND (join_status IS NULL OR join_status = '')))")

# "Confirmed through the gate" — the positive counterpart, using the SAME column, so the
# three verification buckets PARTITION total_servers exactly:
#   verified + needs_verification + verification_other == total_servers
# (verification_other is everything else the census recorded: gate_unsafe,
# verify_unavailable, notifs_failed, …). Before this, /api/overview reported
# needs_verification with no complement at all and /api/accounts/{email}/stats reported
# no needs_verification at all, so the same quantity was simply absent on one of the two
# screens that showed it.
_VERIFIED_SQL = (
    "(join_status IN ('joined','verified','full_verified','verification_complete'))")

_ZERO_CENSUS = {'total_servers': 0, 'can_post': 0, 'read_only': 0, 'verified': 0,
                'needs_verification': 0, 'verification_other': 0, 'owned': 0,
                'total_reach': 0, 'last_census': None}


def _census_counts_by_email() -> dict:
    """email -> census roll-up, in ONE GROUP BY over account_guilds (was one query per
    account per endpoint). Degrades to {} when the table doesn't exist yet."""
    out = {}
    try:
        conn = _connect()
        try:
            rows = conn.execute(
                f'''SELECT email, COUNT(*), COALESCE(SUM(can_post), 0),
                           SUM(CASE WHEN {_VERIFIED_SQL} THEN 1 ELSE 0 END),
                           SUM(CASE WHEN {_NEEDS_VERIFICATION_SQL} THEN 1 ELSE 0 END),
                           COALESCE(SUM(is_owner), 0), COALESCE(SUM(member_count), 0),
                           MAX(updated_at)
                    FROM account_guilds GROUP BY email''').fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []
    for email, total, postable, verified, needs, owned, reach, last in rows:
        if not email:
            continue
        total = int(total or 0)
        postable = int(postable or 0)
        verified = int(verified or 0)
        needs = int(needs or 0)
        out[email] = {
            'total_servers': total,
            'can_post': postable,
            'read_only': total - postable,
            'verified': verified,
            'needs_verification': needs,
            'verification_other': max(0, total - verified - needs),
            'owned': int(owned or 0),
            'total_reach': int(reach or 0),
            'last_census': last,
        }
    return out

# Discord's limit is 100 guilds; main.py treats >= SERVER_CAP_NEAR as "close
# enough that a refusal is believable". Same number here so the panel and the
# bot cannot disagree about which accounts are full.
_SERVER_CAP_NEAR = 95


def _at_cap(email: str, census: dict, snap: dict) -> bool:
    """Is this account still unable to join anything?

    TWO SOURCES, BECAUSE NEITHER IS ENOUGH ALONE.

    The handover record says Discord refused this account at its guild cap. It
    is written at the moment of the refusal, so it is the only thing that is
    right immediately -- the census is a snapshot taken every few minutes and
    can still read 95 for an account that is already full. That lag is the
    "reaching max 100 servers and still showing 95 servers" report.

    But the record is DURABLE and nothing clears it, while the condition is not
    permanent: an account that was handed over at 98 guilds and has since been
    kicked from thirty of them can join again. Showing CAP there would be a
    worse lie than the stale number, because it reads as "this account is
    finished".

    So: the record is believed unless the census clearly contradicts it -- a
    known count below _SERVER_CAP_NEAR. An uncounted account (census_at None)
    contradicts nothing, so the record stands.
    """
    if (email or '').strip().lower() not in (snap.get('capped') or set()):
        return False
    if not census.get('last_census'):
        return True
    return int(census.get('total_servers') or 0) >= _SERVER_CAP_NEAR


def _capped_emails() -> set:
    """Emails that have hit Discord's ~100-guild cap, in ONE query.

    The marker is the durable `handover:<email>` key main.py writes once
    _handover_at_server_cap resolves (see its get_config guard) -- the same fact
    that stops the account being fed any more invites.

    It is needed because the SERVERS column alone cannot express it. The census
    is a snapshot taken every few minutes, so an account Discord has already
    refused at 100 guilds still renders whatever the last sweep counted. That is
    exactly the mismatch the owner reported -- "reaching max 100 servers and
    still showing 95 servers" -- and no arithmetic on a stale count can fix it.
    The number stays honest about what was counted; this flag says what Discord
    decided.

    Degrades to an empty set when app_config is unreadable, so a panel that
    cannot reach the table shows no cap rather than a wrong one.
    """
    out = set()
    try:
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT key FROM app_config WHERE key LIKE 'handover:%'").fetchall()
        finally:
            conn.close()
    except Exception:
        return out
    for (key,) in rows:
        addr = str(key or '')[len('handover:'):].strip().lower()
        if addr:
            out.add(addr)
    return out


_GUILD_COLS = ('guild_id', 'guild_name', 'can_post', 'is_owner', 'member_count',
               'online_count', 'join_status', 'features', 'updated_at')

_EMAIL_RE = re.compile(r'^[^\s@<>"\']{1,64}@[^\s@<>"\']{1,255}$')


class _PooledConn:
    """One long-lived read connection, handed out with a close() that does not close.

    Every helper here follows the same shape: open a connection, run one SELECT,
    close it in a finally. That is correct but expensive — and not because of
    the queries. Opening a connection is cheap; the FIRST table read on a fresh
    one is not, because SQLite re-reads the schema and re-attaches the WAL
    index. On this project's USB-attached SSD that costs ~10 ms per connection
    against ~0.01 ms on a warm one.

    One dashboard tick builds the per-account snapshot three times across
    /status, /stats and /workers, which came to 36 fresh connections and a
    measured 680 ms of blocking I/O every 3 seconds. None of it touched the
    bot — the API is its own process and WAL readers never block the writer —
    but it is all synchronous work on the aiohttp event loop, so every other
    request queued behind it, including the Stop button.

    Reusing one connection removes the per-connection cost entirely. It is safe
    here because this process does all of its SQLite work on the single asyncio
    thread; the lock is belt-and-braces for any future executor use, and
    check_same_thread=False is what permits that. Read-only by convention: the
    writer is main.py, in its own process, under WAL.
    """

    __slots__ = ('_c',)

    def __init__(self, conn):
        self._c = conn

    def __getattr__(self, name):
        return getattr(self._c, name)

    def close(self):
        """No-op: the pooled connection outlives every caller's finally block."""


_pool_conn = None
_pool_lock = threading.Lock()


def _connect():
    """A reusable read connection to the SAME db main.py uses (path from Config
    via _db.db_path — never hardcoded).

    Callers still `close()` theirs; that is a no-op on the shared handle. If the
    connection is ever found broken it is dropped and rebuilt on the next call,
    so a corrupted handle cannot wedge the API.
    """
    global _pool_conn
    import sqlite3
    with _pool_lock:
        if _pool_conn is not None:
            try:
                _pool_conn.execute('SELECT 1').fetchone()
                return _PooledConn(_pool_conn)
            except Exception:
                try:
                    _pool_conn.close()
                except Exception:
                    pass
                _pool_conn = None
        _pool_conn = sqlite3.connect(_db.db_path, timeout=30,
                                     check_same_thread=False)
        return _PooledConn(_pool_conn)


def _clean_email(email: str) -> str:
    """Validate an `{email}` path param before it ever reaches SQL (it's always bound as
    a parameter too — this is about rejecting junk early with a 400, not escaping)."""
    email = (email or '').strip()
    if not email or not _EMAIL_RE.match(email):
        raise ApiError(400, 'invalid email')
    return email


def _guild_filter_sql(filter_mode: str) -> str:
    if filter_mode == 'postable':
        return ' AND can_post = 1'
    if filter_mode == 'readonly':
        return ' AND COALESCE(can_post, 0) = 0'
    if filter_mode == 'needs_verification':
        return ' AND ' + _NEEDS_VERIFICATION_SQL
    return ''


async def list_account_guilds(email: str, filter_mode: str = 'all', limit: int = 500,
                              sort: str = 'members') -> dict:
    """One account's censused guilds, filtered/sorted for the UI's server table."""
    email = _clean_email(email)
    if filter_mode not in GUILD_FILTERS:
        raise ApiError(400, f'filter must be one of: {", ".join(GUILD_FILTERS)}')
    if sort not in GUILD_SORTS:
        raise ApiError(400, f'sort must be one of: {", ".join(GUILD_SORTS)}')
    order = 'guild_name COLLATE NOCASE ASC' if sort == 'name' else 'member_count DESC'
    q = ('SELECT guild_id, guild_name, can_post, is_owner, member_count, online_count, '
         'join_status, features, updated_at FROM account_guilds WHERE email = ?'
         + _guild_filter_sql(filter_mode)
         + f' ORDER BY {order} LIMIT ?')
    rows = []
    try:
        conn = _connect()
        try:
            rows = conn.execute(q, (email, limit)).fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []   # missing table / unreadable db → empty census, never a 500
    guilds = []
    for r in rows:
        g = dict(zip(_GUILD_COLS, r))
        g['can_post'] = bool(g['can_post'])
        g['is_owner'] = bool(g['is_owner'])
        g['member_count'] = g['member_count'] or 0
        g['online_count'] = g['online_count'] or 0
        g['join_status'] = g['join_status'] or ''
        g['features'] = [f for f in (g['features'] or '').split(',') if f]
        guilds.append(g)
    return {'email': email, 'count': len(guilds), 'guilds': guilds}


async def get_account_census(email: str) -> dict:
    """Census summary for one account (same shape as main.py's get_account_guild_stats),
    plus last_census and the account's row as GET /api/accounts reports it."""
    email = _clean_email(email)
    stats = {'email': email, 'total_servers': 0, 'can_post': 0, 'read_only': 0, 'owned': 0,
             'total_reach': 0, 'by_status': {}, 'post_rate': 0.0, 'last_census': None,
             # ── added: same definition and same SQL as /api/overview, so the two
             #    screens can no longer disagree about what "needs verification" means ──
             'verified': 0, 'needs_verification': 0, 'verification_other': 0,
             'verify_rate': 0.0}
    try:
        conn = _connect()
        try:
            by_status = {r[0]: r[1] for r in conn.execute(
                '''SELECT COALESCE(NULLIF(join_status,''),'unknown'), COUNT(*)
                   FROM account_guilds WHERE email = ? GROUP BY 1''', (email,)).fetchall()}
        finally:
            conn.close()
    except Exception:
        by_status = {}
    census = _census_counts_by_email().get(email) or dict(_ZERO_CENSUS)
    total = census['total_servers']
    postable = census['can_post']
    stats.update({
        'total_servers': total,
        'can_post': postable,
        'read_only': census['read_only'],       # can_post + read_only == total_servers
        'owned': census['owned'],
        'total_reach': census['total_reach'],   # summed member counts
        'by_status': by_status,
        'post_rate': round(100.0 * postable / total, 1) if total else 0.0,
        'last_census': census['last_census'],
        'verified': census['verified'],
        'needs_verification': census['needs_verification'],
        # verified + needs_verification + verification_other == total_servers
        'verification_other': census['verification_other'],
        'verify_rate': round(100.0 * census['verified'] / total, 1) if total else 0.0,
    })
    # The roster row (enabled flag, live status, counters, current activity) — None if
    # this email isn't in accounts.json, so an unknown account is an empty summary rather
    # than a 404/500.
    account = None
    try:
        async with _file_lock:
            rows = _read_accounts_raw()
        row = next((r for r in rows if r.get('email') == email), None)
        if row is not None:
            account = _account_view(row, None, _account_snapshot())
    except Exception:
        account = None
    stats['account'] = account
    # ── added: what this account is doing right now, hoisted to the top level too, so
    #    the Accounts/Fleet views don't have to reach into `account`. ──────────────────
    for k in ('activity', 'activity_detail', 'activity_label', 'last_seen_sec', 'stale',
              'worker_idx', 'worker_number'):
        stats[k] = (account or {}).get(k)
    return stats


async def get_overview() -> dict:
    """Fleet-wide roll-up across every account in the census, with a per-account line.
    unique_servers counts DISTINCT guild_id (the same guild joined by N accounts is one
    server), which is why it can be far below total_servers."""
    out = {'accounts': 0, 'total_servers': 0, 'unique_servers': 0, 'can_post': 0,
           'read_only': 0, 'needs_verification': 0, 'by_status': {}, 'per_account': [],
           # ── added: the complements, so every roll-up here closes arithmetically —
           #    can_post + read_only == total_servers, and
           #    verified + needs_verification + verification_other == total_servers ─────
           'verified': 0, 'verification_other': 0, 'total_reach': 0, 'owned': 0,
           'post_rate': 0.0, 'verify_rate': 0.0, 'last_census': None}
    try:
        conn = _connect()
        try:
            uniq = (conn.execute(
                'SELECT COUNT(DISTINCT guild_id) FROM account_guilds').fetchone()
                or (0,))[0]
            by_status = {r[0]: r[1] for r in conn.execute(
                '''SELECT COALESCE(NULLIF(join_status,''),'unknown'), COUNT(*)
                   FROM account_guilds GROUP BY 1''').fetchall()}
        finally:
            conn.close()
    except Exception:
        uniq, by_status = 0, {}
    # Per-account and fleet-wide now come from the SAME rows (one GROUP BY, summed up),
    # so the fleet line can no longer drift from the sum of its own breakdown.
    census = _census_counts_by_email()
    per_account = {}
    for email, c in census.items():
        per_account[email] = {'email': email, 'total_servers': c['total_servers'],
                              'can_post': c['can_post'], 'read_only': c['read_only'],
                              'needs_verification': c['needs_verification'],
                              'verified': c['verified'],
                              'verification_other': c['verification_other'],
                              'owned': c['owned'], 'total_reach': c['total_reach'],
                              'last_census': c['last_census']}
    # Roster accounts with no censused guilds yet still belong in the list, as zeros —
    # otherwise the dashboard silently loses accounts that haven't been censused.
    try:
        async with _file_lock:
            roster = _read_accounts_raw()
        for r in roster:
            em = r.get('email')
            if em and em not in per_account:
                per_account[em] = {'email': em, 'total_servers': 0, 'can_post': 0,
                                   'read_only': 0, 'needs_verification': 0, 'verified': 0,
                                   'verification_other': 0, 'owned': 0, 'total_reach': 0,
                                   'last_census': None}
    except Exception:
        pass
    rows = sorted(per_account.values(), key=lambda a: (-a['total_servers'], a['email']))
    total = sum(a['total_servers'] for a in rows)
    postable = sum(a['can_post'] for a in rows)
    verified = sum(a['verified'] for a in rows)
    needs = sum(a['needs_verification'] for a in rows)
    stamps = [a['last_census'] for a in rows if a.get('last_census')]
    out.update({
        'total_servers': total,
        'unique_servers': int(uniq or 0),
        'can_post': postable,
        'read_only': total - postable,
        'needs_verification': needs,
        'verified': verified,
        'verification_other': sum(a['verification_other'] for a in rows),
        'owned': sum(a['owned'] for a in rows),
        'total_reach': sum(a['total_reach'] for a in rows),
        'post_rate': round(100.0 * postable / total, 1) if total else 0.0,
        'verify_rate': round(100.0 * verified / total, 1) if total else 0.0,
        'last_census': max(stamps) if stamps else None,
        'by_status': by_status,
        'per_account': rows,
    })
    out['accounts'] = len(rows)
    return out


# ─────────────────────────────────────────────────────────────────────────────────────
# Raw list files — plain-text read/write so the panel can offer a text editor over the
# bot's own list files, without a second format or a second source of truth.
#
# SECURITY: an exact basename allowlist, NOT a directory scan. Secrets that live in this
# same directory (.env, api_key.txt) are therefore unreachable through this endpoint even
# if the name is smuggled in encoded or via traversal — the name must match the allowlist
# verbatim AND the resolved realpath must still sit directly inside BASE_DIR.
# ─────────────────────────────────────────────────────────────────────────────────────
RAW_FILES = ('accounts.json', 'servers.txt', 'ips.txt', 'keys.txt')

# keys.txt is a bare list of Gemini API keys (one per line — main.py's module-level
# loader reads it directly). GET /api/rawfile?name=keys.txt was returning all of them in
# plaintext over HTTP, which is the one place in this API where a credential left the
# machine unmasked. It is now masked on READ and still writable, so the editor keeps
# working; writing a masked line back is refused rather than silently shredding the keys.
_SECRET_RAW_FILES = ('keys.txt',)
_SECRET_MASK_CHAR = '•'


def _mask_secret_lines(content: str) -> str:
    out = []
    for line in (content or '').split('\n'):
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            out.append(line)
            continue
        tail = stripped[-4:] if len(stripped) > 8 else ''
        out.append(_SECRET_MASK_CHAR * 8 + tail)
    return '\n'.join(out)


def _raw_file_path(name: str) -> str:
    name = (name or '').strip()
    if not name or name not in RAW_FILES:
        raise ApiError(400, f'name must be one of: {", ".join(RAW_FILES)}')
    # Belt-and-braces even though `name` is already allowlisted verbatim: no separators,
    # no traversal, no drive/UNC prefix, and the resolved path must stay inside BASE_DIR.
    if ('/' in name or '\\' in name or '..' in name or '\x00' in name
            or os.path.isabs(name) or os.path.basename(name) != name):
        raise ApiError(400, 'invalid name')
    base = os.path.realpath(BASE_DIR)
    path = os.path.realpath(os.path.join(base, name))
    if os.path.dirname(path) != base:
        raise ApiError(400, 'invalid name')
    return path


async def read_raw_file(name: str) -> dict:
    path = _raw_file_path(name)
    async with _file_lock:
        try:
            with open(path, 'r', encoding='utf-8', errors='replace') as f:
                content = f.read()
        except FileNotFoundError:
            content = ''          # not created yet → empty editor, not an error
        except OSError as e:
            raise ApiError(500, f'could not read {name}: {e}')
    basename = os.path.basename(path)
    masked = basename in _SECRET_RAW_FILES
    if masked:
        # Length/line stats below describe the REAL file, so the editor still reports
        # "8 keys"; only the values themselves are withheld.
        real_bytes = len(content.encode('utf-8'))
        real_lines = content.count('\n') + (1 if content and not content.endswith('\n') else 0)
        content = _mask_secret_lines(content)
        return {
            'name': basename,
            'content': content,
            'bytes': real_bytes,
            'lines': real_lines,
            'exists': os.path.exists(path),
            'masked': True,
            'secret': True,
            'note': f'{basename} holds API keys — values are masked on read. Paste real '
                    'keys to replace them; saving the masked text back is refused.',
        }
    return {
        'name': basename,
        'content': content,
        'bytes': len(content.encode('utf-8')),
        'lines': content.count('\n') + (1 if content and not content.endswith('\n') else 0),
        'exists': os.path.exists(path),
        'masked': False,
    }


async def write_raw_file(name: str, content: str) -> dict:
    path = _raw_file_path(name)
    if content is None:
        content = ''
    if not isinstance(content, str):
        raise ApiError(400, 'body.content must be a string')
    if os.path.basename(path) == 'accounts.json':
        # Never let a malformed roster reach the bot: it would read accounts.json as an
        # empty list and silently process nothing.
        try:
            parsed = json.loads(content)
        except json.JSONDecodeError as e:
            raise ApiError(400, f'accounts.json is not valid JSON: {e}')
        if not isinstance(parsed, list):
            raise ApiError(400, 'accounts.json must contain a JSON array')
    if os.path.basename(path) in _SECRET_RAW_FILES and _SECRET_MASK_CHAR in content:
        # The editor loaded masked values; saving them back would wipe the real keys.
        raise ApiError(400, f'{os.path.basename(path)} still contains masked placeholders '
                            '— replace them with the real keys before saving, or leave the '
                            'file untouched')
    data = content.encode('utf-8')
    async with _file_lock:
        try:
            if os.path.exists(path):
                try:                                  # single rolling backup of the old text
                    with open(path, 'rb') as src:
                        previous = src.read()
                    bak_tmp = path + '.bak.tmp'
                    with open(bak_tmp, 'wb') as f:
                        f.write(previous)
                    os.replace(bak_tmp, path + '.bak')
                except OSError:
                    pass
            tmp = path + '.tmp'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, path)
        except OSError as e:
            raise ApiError(500, f'could not write {name}: {e}')
    return {
        'ok': True,
        'name': os.path.basename(path),
        'bytes': len(data),
        'lines': content.count('\n') + (1 if content and not content.endswith('\n') else 0),
    }
