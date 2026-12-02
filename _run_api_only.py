"""Standalone entrypoint for the REST control API (see api_server.py / api_store.py).

Runs ONLY the API — never launches Chrome or touches accounts directly — so it can stay
up as an always-on control plane for the Bomba dashboard (health/status/start/stop/etc.)
regardless of whether the bot automation process (`python main.py`, started via
POST /api/control/start) is currently running.

Kept alive forever by keepalive_api.ps1 (Scheduled Task "BotControllerAPI-KeepAlive"):
the moment this process exits for any reason, that script restarts it a few seconds later.
Ctrl+C / process kill to stop.

── Dual role in the frozen build ──────────────────────────────────────────────────────
This file is also the PyInstaller entry point (desktop/build/botapi.spec), and the frozen
exe has to be able to be BOTH processes, because `main.py` is not a file on disk in a
packaged install — it only exists as a module inside the bundle:

    botapi.exe                      -> the REST API (unchanged default behaviour)
    botapi.exe --run-bot [args...]  -> the bot, exactly as `python main.py [args...]`

So api_store.start_bot() can spawn the bot as [sys.executable, '--run-bot', ...] when
frozen, and the bot's own CLI (--no-proxies, --strategy, --num-workers, --instance,
--total, --proxy-endpoint, --concurrent) keeps working untouched.
"""
import asyncio
import os
import sys

# The flag that selects the bot instead of the API. Must match api_store.start_bot().
RUN_BOT_FLAG = '--run-bot'


def _run_bot(bot_argv) -> int:
    """Run main.py's own `if __name__ == '__main__':` block in this process.

    main.py keeps its whole startup sequence (argparse, the example-file seeding, the
    interactive menus, the headless branch) inside that block, with no callable wrapper, and
    main.py must not be edited — so the block is executed via runpy under the name
    '__main__', which is precisely what `python main.py` does. runpy.run_module() reads the
    module's code object through the import system, so it works for a module that lives in
    the PyInstaller archive and has no .py file on disk.

    sys.argv is rewritten first so main.py's argparse sees only the bot's own flags; argv[0]
    is spelled 'main.py' so usage/error text reads the way it always has.
    """
    import runpy

    sys.argv = ['main.py'] + list(bot_argv)
    # alter_sys=True makes runpy swap sys.modules['__main__'] for the executing module, so
    # anything in main.py that looks itself up under '__main__' behaves as under CPython.
    runpy.run_module('main', run_name='__main__', alter_sys=True)
    return 0


def _run_api() -> None:
    import api_server

    host = os.getenv('PROGRESS_API_HOST', '127.0.0.1')
    port = int(os.getenv('PROGRESS_API_PORT', '8765'))
    print(f'API-only mode running on http://{host}:{port}/api — Ctrl+C to stop.')
    asyncio.run(api_server.run_forever(host, port))


if __name__ == '__main__':
    # Dispatch BEFORE importing api_server: in --run-bot mode the API's module chain
    # (api_server -> api_store -> main) must not be imported, or main.py would be imported
    # once as 'main' and then executed again as '__main__', running its module-level setup
    # (load_dotenv, the log handler, the hcaptcha retry patch) twice.
    if len(sys.argv) > 1 and sys.argv[1] == RUN_BOT_FLAG:
        raise SystemExit(_run_bot(sys.argv[2:]))
    _run_api()
