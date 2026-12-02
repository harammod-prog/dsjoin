"""REST control API for the Discord bot, exposed at /api/* for the Bomba control panel.

Runs as its OWN long-lived process (see _run_api_only.py), separate from the bot's
automation process (`python main.py`) — so /api/health and /api/status stay reachable,
and POST /api/control/start can actually work, even when the bot isn't running at all.

Every write goes straight through api_store.py to the SAME files/DB the bot already
uses (accounts.json, servers.txt, ips.txt, discord_bot.db) — no second source of truth.
Auth: every request needs `Authorization: Bearer <API_TOKEN>`.
"""
import logging
import os
import secrets
import sys
import time
from typing import Optional

from aiohttp import web

import api_store as store
import paths

logger = logging.getLogger(__name__)

_BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _api_key_file() -> str:
    """Where the bearer token lives.

    Dev checkout: <repo>/api_key.txt — unchanged.

    Frozen (PyInstaller onedir): __file__ points INSIDE the bundle's _internal directory
    (sys._MEIPASS), which is the wrong place twice over — it is not where the Electron shell
    looks, and it is not guaranteed writable. desktop/electron/main.js reads the token from
    PROJECT_DIR/api_key.txt, i.e. resources/python/api_key.txt == the folder holding
    botapi.exe, so write it there. If that folder is read-only (install under Program Files)
    fall back to the writable DATA_DIR.
    """
    if getattr(sys, 'frozen', False):
        try:
            beside_exe = os.path.join(os.path.dirname(os.path.abspath(sys.executable)),
                                      'api_key.txt')
        except Exception:
            beside_exe = None
        if beside_exe:
            if os.path.exists(beside_exe):
                return beside_exe
            try:  # only claim it if we can actually create it
                with open(beside_exe, 'a', encoding='utf-8'):
                    pass
                return beside_exe
            except OSError:
                pass
        return paths.data_path('api_key.txt')
    return os.path.join(_BASE_DIR, 'api_key.txt')


_API_KEY_FILE = _api_key_file()
_START_MONOTONIC = time.monotonic()
API_VERSION = '1.0'


def _load_or_create_api_key() -> str:
    env_key = os.getenv('API_KEY', '').strip()
    if env_key:
        return env_key
    try:
        if os.path.exists(_API_KEY_FILE):
            with open(_API_KEY_FILE, 'r', encoding='utf-8') as f:
                existing = f.read().strip()
            if existing:
                return existing
    except OSError:
        pass
    new_key = secrets.token_urlsafe(32)
    try:
        with open(_API_KEY_FILE, 'w', encoding='utf-8') as f:
            f.write(new_key)
    except OSError:
        pass
    return new_key


API_KEY = _load_or_create_api_key()  # never logged — share it with Bomba out-of-band


@web.middleware
async def _cors_middleware(request: web.Request, handler):
    """Defensive CORS support: if Bomba's dashboard ever calls this API directly from a
    browser (rather than server-to-server, which isn't subject to CORS at all), the browser
    would otherwise silently discard a perfectly valid response — looking exactly like
    'connected but no data'. Runs BEFORE auth so preflight OPTIONS (which browsers send
    without an Authorization header, by spec) never gets rejected as unauthorized."""
    origin = request.headers.get('Origin', '*')
    if request.method == 'OPTIONS':
        resp = web.Response(status=200)
    else:
        resp = await handler(request)
    resp.headers['Access-Control-Allow-Origin'] = origin
    resp.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS'
    resp.headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type'
    resp.headers['Access-Control-Max-Age'] = '86400'
    return resp


@web.middleware
async def _auth_middleware(request: web.Request, handler):
    auth_header = request.headers.get('Authorization', '')
    bearer = auth_header[7:].strip() if auth_header.lower().startswith('bearer ') else ''
    if not bearer or not secrets.compare_digest(bearer, API_KEY):
        return web.json_response({'error': 'unauthorized'}, status=401)
    return await handler(request)


@web.middleware
async def _error_middleware(request: web.Request, handler):
    try:
        return await handler(request)
    except store.ApiError as e:
        return web.json_response({'error': e.message, 'status': e.status}, status=e.status)
    except web.HTTPException as e:
        # aiohttp's own failures (405 Method Not Allowed on a known path, 404 before the
        # catch-all, 413 Payload Too Large, …) default to an HTML/plain-text body with no
        # `error` key at all. desktop/electron/main.js surfaces `parsed.error ||
        # parsed.message` to the user, so those arrived as a blank/undefined toast —
        # re-emit every one of them as the same JSON error envelope as the rest.
        if e.status >= 400:
            reason = e.reason or f'HTTP {e.status}'
            if e.status == 405:
                reason = f'{request.method} is not allowed on {request.path}'
            return web.json_response({'error': reason, 'status': e.status}, status=e.status)
        raise
    except Exception as e:
        logger.exception(f'Unhandled error on {request.method} {request.path}')
        return web.json_response({'error': f'internal error: {e}', 'status': 500}, status=500)


async def _json_body(request: web.Request) -> dict:
    if request.content_length in (None, 0):
        return {}
    try:
        data = await request.json()
    except Exception:
        raise store.ApiError(400, 'invalid JSON body')
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise store.ApiError(400, 'JSON body must be an object')
    return data


# ── Health & status ──────────────────────────────────────────────────────────────────
async def health(request: web.Request) -> web.Response:
    ctl = store._db.get_control()
    running = bool(ctl['running']) and store._is_pid_alive(ctl.get('pid'))
    return web.json_response({
        'ok': True,
        'version': API_VERSION,
        'running': running,
        'uptime_sec': int(time.monotonic() - _START_MONOTONIC),
    })


async def status(request: web.Request) -> web.Response:
    return web.json_response(await store.get_status())


# ── Control ───────────────────────────────────────────────────────────────────────────
async def control_start(request: web.Request) -> web.Response:
    """POST /api/control/start with {strategy, num_workers, use_proxies} — all optional,
    all honoured. strategy must be 1-6 and is persisted to app_config so the bot's
    per-account live-reload can't overwrite it with a stale stored value. num_workers is
    clamped to 1..store.MAX_WORKERS. use_proxies=false runs on this machine's own IP."""
    body = await _json_body(request)
    num_workers = body.get('num_workers')
    if num_workers is not None:
        if isinstance(num_workers, bool) or not isinstance(num_workers, int) or num_workers < 1:
            raise store.ApiError(400, 'num_workers must be a positive integer')
        num_workers = min(num_workers, store.MAX_WORKERS)

    strategy = body.get('strategy')
    if strategy is not None:
        if isinstance(strategy, bool) or not isinstance(strategy, int) or not 1 <= strategy <= 6:
            raise store.ApiError(400, 'strategy must be an integer between 1 and 6')

    use_proxies = body.get('use_proxies')
    if use_proxies is not None and not isinstance(use_proxies, bool):
        raise store.ApiError(400, 'use_proxies must be a boolean')

    result = await store.start_bot(num_workers, strategy, use_proxies)
    return web.json_response({'ok': True, **result})


async def control_stop(request: web.Request) -> web.Response:
    await store.stop_bot()
    return web.json_response({'ok': True, 'running': False})


async def control_pause(request: web.Request) -> web.Response:
    await store.pause_bot()
    return web.json_response({'ok': True, 'paused': True})


async def control_resume(request: web.Request) -> web.Response:
    await store.resume_bot()
    return web.json_response({'ok': True, 'paused': False})


# ── Settings ──────────────────────────────────────────────────────────────────────────
async def get_config(request: web.Request) -> web.Response:
    """app_config as-is, plus a MASKED presence report for the .env credential keys.

    `credentials` is an object of objects — {set, hint, length, source} per key — so the
    Settings panel can tell 'populated' from 'empty' programmatically. It used to be a
    human-readable string per key ('set (…vBO0)'), which the panel could not distinguish
    from a value, so every field rendered 'NOT SET' while the credentials were all there.
    The real values never appear here; POST /api/config/reveal serves one on demand.

    `env_settings` is a SEPARATE non-secret group (CAPTCHA_PROXY_ADDRESS / _PORT) carrying
    plain values: the proxy group could previously save a login and password but not the
    host and port they authenticate against. They are not credentials, so they are not in
    store.ENV_KEYS and the bot.log redactor never blanks a proxy endpoint out of a log."""
    config = store.get_config()
    config['credentials'] = store.get_env_status()
    config['env_settings'] = store.get_env_settings()
    return web.json_response(config)


async def reveal_config(request: web.Request) -> web.Response:
    """POST /api/config/reveal with {"key": "GEMINI_API_KEY"} → {"key", "value", …}.

    POST, not GET, deliberately: a secret in a query string lands in the browser/Electron
    history, in any proxy or access log on the way, and in `Referer` headers. The body of
    a POST goes nowhere near those.

    Only credential keys on store.ENV_KEYS (or a deprecated alias of one) are revealable —
    anything else is a 400. An allowlisted key that simply isn't set answers 200 with
    value ''. The value is NEVER logged: aiohttp's access log is off (see run_forever) and
    nothing here touches `logger`, so the only place it appears is this response body.
    Cache-Control: no-store keeps the renderer and any intermediary from retaining it.
    """
    body = await _json_body(request)
    result = store.reveal_credential(body.get('key'))
    return web.json_response(result, headers={
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
    })


async def put_config(request: web.Request) -> web.Response:
    """PUT /api/config — numeric/behavioural keys land in app_config; the credential keys
    in store.ENV_KEYS and the non-secret store.ENV_SETTINGS land in .env (where the bot
    actually reads them).

    Credential values are NEVER echoed back: `credentials` is the same structured
    {set, hint, length, source} shape GET /api/config returns — one shape across the whole
    API, instead of the old human-readable 'set (…tail)' string, which the panel could not
    tell apart from a value. `env_settings` echoes its plain (non-secret) values."""
    body = await _json_body(request)
    config, restart_required, credentials, env_settings = store.set_config(body)
    return web.json_response({'ok': True, 'config': config, 'credentials': credentials,
                              'env_settings': env_settings,
                              'restart_required': restart_required})


# ── Accounts ──────────────────────────────────────────────────────────────────────────
async def list_accounts(request: web.Request) -> web.Response:
    """Wrapped under several common keys (accounts/items/data), each item tagged with a
    placeholder job_id/owner — experimental compatibility shim while debugging why Bomba's
    Accounts tab shows 0 despite /api/status reporting the correct total (see chat)."""
    accounts = await store.list_accounts()
    for a in accounts:
        a['job_id'] = None
        a['owner'] = None
    return web.json_response({
        'accounts': accounts,
        'items': accounts,
        'data': accounts,
        'count': len(accounts),
    })


async def list_workers(request: web.Request) -> web.Response:
    """Live per-worker view: which account each of the N workers currently holds, what that
    account is doing right now (activity / activity_detail / activity_label), how long ago
    the worker last reported (last_seen_sec / stale) and that account's live stats
    (joined/refused/applied/attempts/ip_switches/other/recorded/in_servers + its census
    counts) — the piece missing from GET /api/accounts alone, which shows an account's
    status but not WHICH worker has it. Empty list whenever the bot isn't running.

    `count` here is the SAME number as /api/status's `workers` and `workers_active`
    (identical rows, identical PID gate); `workers_configured` is the configured figure
    and is reported separately so the two can't be read as one quantity."""
    workers = await store.list_workers()
    return web.json_response({
        'workers': workers,
        'items': workers,
        'data': workers,
        'count': len(workers),
        'running': store._bot_alive(),
        'workers_active': len(workers),
        'workers_configured': store._db.get_control().get('num_workers') or 0,
        'workers_stale': sum(1 for w in workers if w.get('stale')),
        'worker_stale_after_sec': store.WORKER_STALE_SEC,
        'activity_labels': store.ACTIVITY_LABELS,
        'field_scopes': store.FIELD_SCOPES,
    })


async def post_accounts(request: web.Request) -> web.Response:
    body = await _json_body(request)
    added = await store.add_accounts(body.get('accounts'))
    return web.json_response({'ok': True, 'added': added})


async def get_account(request: web.Request) -> web.Response:
    return web.json_response(await store.get_account(request.match_info['email']))


async def put_account(request: web.Request) -> web.Response:
    body = await _json_body(request)
    await store.update_account(request.match_info['email'], body)
    return web.json_response({'ok': True})


async def delete_account(request: web.Request) -> web.Response:
    await store.delete_account(request.match_info['email'])
    return web.json_response({'ok': True})


async def reset_account(request: web.Request) -> web.Response:
    await store.reset_account(request.match_info['email'])
    return web.json_response({'ok': True})


# ── Servers (join list) ──────────────────────────────────────────────────────────────
async def list_servers(request: web.Request) -> web.Response:
    """Wrapped under several common keys — see list_accounts's docstring."""
    servers = await store.list_servers()
    for s in servers:
        s['job_id'] = None
        s['owner'] = None
    return web.json_response({
        'servers': servers,
        'items': servers,
        'data': servers,
        'count': len(servers),
    })


async def put_servers(request: web.Request) -> web.Response:
    body = await _json_body(request)
    count = await store.replace_servers(body.get('servers'))
    return web.json_response({'ok': True, 'count': count})


async def post_server(request: web.Request) -> web.Response:
    body = await _json_body(request)
    await store.add_server(body.get('name'), body.get('invite_url'))
    return web.json_response({'ok': True})


async def delete_server(request: web.Request) -> web.Response:
    try:
        server_id = int(request.match_info['id'])
    except ValueError:
        raise store.ApiError(400, 'id must be an integer')
    await store.delete_server(server_id)
    return web.json_response({'ok': True})


async def servers_progress(request: web.Request) -> web.Response:
    return web.json_response(await store.servers_progress())


# ── IP pool ───────────────────────────────────────────────────────────────────────────
async def list_ips(request: web.Request) -> web.Response:
    return web.json_response(await store.list_ips())


async def put_ips(request: web.Request) -> web.Response:
    body = await _json_body(request)
    count = await store.replace_ips(body.get('endpoints'), body.get('ranges'))
    return web.json_response({'ok': True, 'count': count})


async def post_ip(request: web.Request) -> web.Response:
    body = await _json_body(request)
    await store.add_ip(body.get('endpoint'))
    return web.json_response({'ok': True})


async def delete_ip(request: web.Request) -> web.Response:
    await store.delete_ip(request.match_info['endpoint'])
    return web.json_response({'ok': True})


# ── Stats & logs ──────────────────────────────────────────────────────────────────────
async def stats(request: web.Request) -> web.Response:
    return web.json_response(await store.get_stats())


async def logs(request: web.Request) -> web.Response:
    try:
        tail = int(request.query.get('tail', '200'))
    except ValueError:
        raise store.ApiError(400, 'tail must be an integer')
    tail = max(1, min(tail, 5000))
    return web.json_response({'lines': store.get_logs(tail)})


# ── Join results with Discord tokens (exposed via ngrok to Bomba) ────────────────────
async def get_join_results(request: web.Request) -> web.Response:
    """Retrieve Discord tokens + guild IDs from successful joins.
    Query params: limit (default 1000), offset (default 0), email (filter by email)."""
    try:
        limit = int(request.query.get('limit', '1000'))
        offset = int(request.query.get('offset', '0'))
    except ValueError:
        raise store.ApiError(400, 'limit and offset must be integers')
    limit = max(1, min(limit, 10000))
    offset = max(0, offset)

    email_filter = request.query.get('email', '').strip()
    results = await store.get_join_results(limit, offset, email_filter)
    count = await store.get_join_results_count(email_filter)

    return web.json_response({
        'results': results,
        'count': count,
        'limit': limit,
        'offset': offset,
    })


async def clear_join_results(request: web.Request) -> web.Response:
    """Clear join results (optionally for a specific email).
    POST body: {email: "optional_email"} or empty to clear all."""
    body = await _json_body(request)
    email = (body.get('email') or '').strip() or None
    deleted = await store.clear_join_results(email)
    return web.json_response({
        'ok': True,
        'deleted': deleted,
        'email_filter': email,
    })


# ── Guild census (account_guilds) ────────────────────────────────────────────────────
async def get_account_guilds(request: web.Request) -> web.Response:
    """One account's censused guilds.
    Query params: filter = all (default) | postable | readonly | needs_verification,
    limit (default 500), sort = members (default, desc) | name."""
    filter_mode = (request.query.get('filter') or 'all').strip().lower()
    sort = (request.query.get('sort') or 'members').strip().lower()
    try:
        limit = int(request.query.get('limit', '500'))
    except ValueError:
        raise store.ApiError(400, 'limit must be an integer')
    limit = max(1, min(limit, 10000))
    return web.json_response(await store.list_account_guilds(
        request.match_info['email'], filter_mode, limit, sort))


async def get_account_census(request: web.Request) -> web.Response:
    """Census summary for one account (totals/reach/post_rate/by_status + last_census)
    plus that account's roster row as GET /api/accounts reports it."""
    return web.json_response(await store.get_account_census(request.match_info['email']))


async def get_overview(request: web.Request) -> web.Response:
    """Fleet-wide census roll-up across ALL accounts, with a per-account breakdown."""
    return web.json_response(await store.get_overview())


# ── Raw list files (plain-text editor over accounts.json/servers.txt/ips.txt/keys.txt) ─
async def get_rawfile(request: web.Request) -> web.Response:
    """GET /api/rawfile?name=<allowlisted basename> — plain text, for a UI text editor."""
    return web.json_response(await store.read_raw_file(request.query.get('name')))


async def put_rawfile(request: web.Request) -> web.Response:
    """PUT /api/rawfile with {name, content} — atomic write, keeps one .bak."""
    body = await _json_body(request)
    return web.json_response(await store.write_raw_file(body.get('name'), body.get('content')))


async def _not_found(request: web.Request) -> web.Response:
    return web.json_response({'error': 'not found'}, status=404)


def build_app() -> web.Application:
    app = web.Application(middlewares=[_cors_middleware, _error_middleware, _auth_middleware])
    r = app.router
    r.add_get('/api/health', health)
    r.add_get('/api/status', status)

    r.add_post('/api/control/start', control_start)
    r.add_post('/api/control/stop', control_stop)
    r.add_post('/api/control/pause', control_pause)
    r.add_post('/api/control/resume', control_resume)

    r.add_get('/api/config', get_config)
    r.add_put('/api/config', put_config)
    r.add_post('/api/config/reveal', reveal_config)

    r.add_get('/api/accounts', list_accounts)
    r.add_post('/api/accounts', post_accounts)
    r.add_get('/api/accounts/{email}', get_account)
    r.add_put('/api/accounts/{email}', put_account)
    r.add_delete('/api/accounts/{email}', delete_account)
    r.add_post('/api/accounts/{email}/reset', reset_account)
    r.add_get('/api/accounts/{email}/guilds', get_account_guilds)
    r.add_get('/api/accounts/{email}/stats', get_account_census)

    r.add_get('/api/overview', get_overview)

    r.add_get('/api/rawfile', get_rawfile)
    r.add_put('/api/rawfile', put_rawfile)

    r.add_get('/api/workers', list_workers)

    r.add_get('/api/servers', list_servers)
    r.add_put('/api/servers', put_servers)
    r.add_post('/api/servers', post_server)
    r.add_delete('/api/servers/{id}', delete_server)
    r.add_get('/api/servers/progress', servers_progress)

    r.add_get('/api/ips', list_ips)
    r.add_put('/api/ips', put_ips)
    r.add_post('/api/ips', post_ip)
    r.add_delete('/api/ips/{endpoint:.*}', delete_ip)

    r.add_get('/api/stats', stats)
    r.add_get('/api/logs', logs)

    r.add_get('/api/join-results', get_join_results)
    r.add_post('/api/join-results/clear', clear_join_results)

    async def _catch_all(request: web.Request) -> web.Response:
        return await _not_found(request)
    r.add_route('*', '/{tail:.*}', _catch_all)
    return app


async def run_forever(host: str, port: int) -> None:
    app = build_app()
    # access_log=None: importing api_store pulls in main.py, whose module-level setup attaches
    # a file handler to the ROOT logger (so bot.log captures the bot's own activity) — without
    # this, aiohttp's per-request access log would ride along on that same root handler and
    # drown out real bot log lines in GET /api/logs.
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, host, port)
    await site.start()
    logger.info(f'🌐 REST control API listening on http://{host}:{port}/api  '
                f'(Authorization: Bearer <token> required — see api_key.txt)')
    import asyncio
    await asyncio.Event().wait()
