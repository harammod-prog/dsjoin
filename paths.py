"""Portable path resolution for the bot.

Keeps the app runnable from a read-only install directory (an installer drops the
code under %LOCALAPPDATA%\\Programs\\... or Program Files) while behaving EXACTLY
as before in a normal developer checkout.

Two roots:
    APP_DIR   where the code / read-only assets live (frozen-aware).
    DATA_DIR  writable; db, logs, config, Chrome profiles.

In a writable checkout (dev mode) DATA_DIR == APP_DIR, so nothing moves.

Pure stdlib. Imports nothing from the app (no import cycle) and never raises on
import — every probe is wrapped, with a safe fallback.
"""

import os
import sys
import tempfile

__all__ = [
    'APP_DIR', 'DATA_DIR', 'data_path', 'app_path', 'ext_dir', 'ensure_dirs',
    'is_dev_mode', 'is_frozen',
]


def _frozen() -> bool:
    return bool(getattr(sys, 'frozen', False))


def _app_dir() -> str:
    """Where the code/assets live. Under PyInstaller that's the unpacked bundle."""
    if _frozen():
        meipass = getattr(sys, '_MEIPASS', None)
        if meipass:
            try:
                return os.path.abspath(meipass)
            except Exception:
                return str(meipass)
        try:
            return os.path.dirname(os.path.abspath(sys.executable))
        except Exception:
            pass
    try:
        return os.path.dirname(os.path.abspath(__file__))
    except Exception:
        return os.path.abspath(os.getcwd())


def _is_writable(directory: str) -> bool:
    """Actually try to create and delete a temp file — never guess from the path."""
    if not directory or not os.path.isdir(directory):
        return False
    try:
        fd, tmp = tempfile.mkstemp(prefix='.wtest-', dir=directory)
    except Exception:
        return False
    try:
        os.close(fd)
    except Exception:
        pass
    try:
        os.unlink(tmp)
    except Exception:
        pass
    return True


def _default_data_dir() -> str:
    """Per-user writable location used when the install dir isn't writable."""
    if os.name == 'nt':
        base = os.environ.get('LOCALAPPDATA') or os.environ.get('APPDATA')
        if not base:
            base = os.path.join(os.path.expanduser('~'), 'AppData', 'Local')
        return os.path.join(base, 'BotConsole')
    return os.path.join(os.path.expanduser('~'), '.local', 'share', 'botconsole')


def _mkdirs(directory: str) -> bool:
    try:
        os.makedirs(directory, exist_ok=True)
        return True
    except Exception:
        return False


def _resolve_data_dir(app_dir: str) -> str:
    # 1) explicit override always wins
    env = (os.environ.get('BOT_DATA_DIR') or '').strip().strip('"').strip("'")
    if env:
        try:
            env = os.path.abspath(os.path.expanduser(env))
        except Exception:
            pass
        _mkdirs(env)
        return env

    # 2) dev mode: a normal writable checkout keeps every file exactly where it is
    if not _frozen() and _is_writable(app_dir):
        return app_dir

    # 3) installed (or read-only) → per-user data directory
    target = _default_data_dir()
    if _mkdirs(target) and _is_writable(target):
        return target

    # 4) last resorts, so import can never fail
    fallback = os.path.join(tempfile.gettempdir(), 'BotConsole')
    if _mkdirs(fallback):
        return fallback
    return app_dir


is_frozen = _frozen()
APP_DIR = _app_dir()
DATA_DIR = _resolve_data_dir(APP_DIR)
is_dev_mode = (os.path.normcase(os.path.abspath(DATA_DIR))
               == os.path.normcase(os.path.abspath(APP_DIR)))


def data_path(*parts) -> str:
    """Absolute path under DATA_DIR, creating the parent directories."""
    p = os.path.join(DATA_DIR, *[str(x) for x in parts])
    parent = os.path.dirname(p)
    if parent:
        _mkdirs(parent)
    return p


def app_path(*parts) -> str:
    """Absolute path under APP_DIR (read-only assets shipped with the code)."""
    return os.path.join(APP_DIR, *[str(x) for x in parts])


def ext_dir() -> str:
    """The unpacked-extensions folder ($BOT_EXT_DIR, else <APP_DIR>/extensions)."""
    env = (os.environ.get('BOT_EXT_DIR') or '').strip().strip('"').strip("'")
    if env:
        try:
            return os.path.abspath(os.path.expanduser(env))
        except Exception:
            return env
    return app_path('extensions')


def ensure_dirs() -> None:
    """Create DATA_DIR (and the dirs the app writes into). Never raises."""
    _mkdirs(DATA_DIR)


ensure_dirs()
