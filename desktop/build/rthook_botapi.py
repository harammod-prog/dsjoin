"""PyInstaller RUNTIME hook for botapi.exe — runs before the entry script, and before any
app or third-party module is imported.

It repairs two things that are broken ONLY in the frozen build, both of which kill the process
during `import hcaptcha_challenger` (which sits on the entry point's critical import chain:
_run_api_only -> api_server -> api_store -> main -> hcaptcha_challenger):

  1. `sys.stdout` / `sys.stderr` are None.
     With console=False (required — Electron must not flash a console window), a windowed
     PyInstaller build has no standard handles unless its parent supplies them. Electron's
     spawn() gives it pipes, so it works there, but a user double-clicking botapi.exe gets
     sys.stdout is None, and hcaptcha_challenger's import-time init_log() does
     `logger.add(sink=sys.stdout)` -> loguru raises
         Cannot log to objects of type 'NoneType'
     and the exe dies with "Failed to execute script '_run_api_only'". Observed, not theorised.

  2. loguru file sinks pointing INSIDE the bundle.
     hcaptcha_challenger/__init__.py computes
         LOG_DIR = Path(__file__).parent / "logs" / "{time:YYYY-MM-DD}"
     and calls init_log() at import time. Frozen, `__file__` is inside sys._MEIPASS, so loguru
     opens its files in _internal\\hcaptcha_challenger\\logs\\. That happens to work from a
     writable checkout, but when the app is installed under C:\\Program Files the directory is
     read-only, the sink cannot be created, and the whole process dies on launch — exactly the
     clean-PC case this build exists for.

     The package offers no env var or setting for the path, and patching a third-party package
     in site-packages is not acceptable, so the sink is redirected here instead: loguru's
     `logger.add` is wrapped before hcaptcha_challenger is imported, and any file sink that
     resolves inside the bundle is rebased under the writable DATA_DIR. Everything else
     (streams, callables, sinks the app itself chooses) is passed through untouched.

Nothing here changes behaviour in a dev checkout: the hook only runs in the frozen build, and
the rebase only fires for paths inside sys._MEIPASS.
"""

import os
import sys


def _data_dir() -> str:
    """The app's writable data root — paths.py owns this logic (and honours BOT_DATA_DIR)."""
    try:
        import paths
        return paths.DATA_DIR
    except Exception:
        pass
    # paths.py is unavailable only if the bundle is broken; keep the hook non-fatal anyway.
    base = os.environ.get('BOT_DATA_DIR') or os.environ.get('LOCALAPPDATA') or ''
    if base:
        target = base if os.environ.get('BOT_DATA_DIR') else os.path.join(base, 'BotConsole')
    else:
        import tempfile
        target = os.path.join(tempfile.gettempdir(), 'BotConsole')
    try:
        os.makedirs(target, exist_ok=True)
    except Exception:
        pass
    return target


DATA_DIR = _data_dir()


def _ensure_stdio() -> None:
    """Guarantee sys.stdout/sys.stderr are real writable streams (fix #1).

    sys.stdin gets the same treatment, pointed at the null device: the bot's interactive
    menus call input(), and with stdin None that is an AttributeError instead of the
    EOFError a caller can recognise. (Headless starts pass --strategy and --num-workers and
    never reach a prompt.)
    """
    if getattr(sys, 'stdin', None) is None:
        try:
            stdin = open(os.devnull, 'r', encoding='utf-8')
            sys.stdin = stdin
            if getattr(sys, '__stdin__', None) is None:
                sys.__stdin__ = stdin
        except Exception:
            pass
    for name in ('stdout', 'stderr'):
        if getattr(sys, name, None) is not None:
            continue
        stream = None
        for candidate in (os.path.join(DATA_DIR, 'botapi-console.log'), os.devnull):
            try:
                stream = open(candidate, 'a', encoding='utf-8', errors='replace', buffering=1)
                break
            except Exception:
                stream = None
        if stream is None:
            continue
        setattr(sys, name, stream)
        # loguru and others read sys.__stdout__/__stderr__ too.
        if getattr(sys, '__%s__' % name, None) is None:
            setattr(sys, '__%s__' % name, stream)


def _bundle_roots():
    """Bundle directories, case preserved — comparison normalises case separately."""
    roots = []
    meipass = getattr(sys, '_MEIPASS', None)
    if meipass:
        try:
            roots.append(os.path.abspath(meipass))
        except Exception:
            pass
    try:
        roots.append(os.path.dirname(os.path.abspath(sys.executable)))
    except Exception:
        pass
    return roots


def _rebase_sink(sink):
    """If `sink` is a file path inside the bundle, return the DATA_DIR equivalent.

    The path's CASE must survive: a loguru sink can carry formatting placeholders, and
    hcaptcha_challenger's is `.../logs/{time:YYYY-MM-DD}/runtime.log`. Normalising the case of
    the path being rewritten turns that into `{time:yyyy-mm-dd}`, which loguru reads as
    year/MINUTE/day — the directory comes out as "yyyy-47-11". So os.path.normcase is used
    only to COMPARE against the bundle roots, never to build the replacement path.
    """
    if not isinstance(sink, (str, os.PathLike)):
        return sink
    try:
        raw = os.fspath(sink)
        absolute = os.path.abspath(raw)
    except Exception:
        return sink
    key = os.path.normcase(absolute)
    for root in _bundle_roots():
        root_key = os.path.normcase(root)
        if key == root_key or key.startswith(root_key + os.sep):
            tail = os.path.relpath(absolute, root)
            # Keep the package's own sub-structure, just under a writable root, so
            # hcaptcha_challenger/logs/<date>/runtime.log -> <DATA_DIR>/logs/hcaptcha_challenger/logs/...
            new_path = os.path.join(DATA_DIR, 'logs', tail)
            # Only the placeholder-free prefix may be created here: the tail can contain
            # loguru formatting such as "{time:YYYY-MM-DD}", and mkdir'ing that literally
            # would leave a junk directory named after the placeholder. loguru creates the
            # rest itself once it has expanded the name.
            try:
                prefix = new_path.split('{', 1)[0]
                os.makedirs(os.path.dirname(prefix), exist_ok=True)
            except Exception:
                pass
            return new_path
    return sink


def _patch_loguru() -> None:
    """Wrap loguru's logger.add so in-bundle file sinks land in DATA_DIR (fix #2)."""
    try:
        from loguru import logger
    except Exception:
        return  # loguru absent — nothing imports it, nothing to fix
    original_add = logger.add
    if getattr(original_add, '_botapi_patched', False):
        return

    def add(sink=None, *args, **kwargs):
        if sink is None and 'sink' in kwargs:
            sink = kwargs.pop('sink')
        if sink is None:
            # Last-resort guard: never hand loguru a None sink (see fix #1).
            sink = getattr(sys, 'stderr', None) or open(os.devnull, 'w', encoding='utf-8')
        return original_add(_rebase_sink(sink), *args, **kwargs)

    add._botapi_patched = True
    try:
        logger.add = add
    except Exception:
        pass  # a future loguru may lock the attribute down; the build still boots


if getattr(sys, 'frozen', False):
    _ensure_stdio()
    _patch_loguru()
    # Let the frozen process report where the redirected logs went (verification aid; also
    # useful in a support log). Opt-in so it cannot pollute normal output.
    if os.environ.get('BOTAPI_DEBUG_PATHS'):
        try:
            sys.stderr.write('[rthook_botapi] DATA_DIR=%s\n' % DATA_DIR)
            sys.stderr.write('[rthook_botapi] loguru sinks rebased under=%s\n'
                             % os.path.join(DATA_DIR, 'logs'))
            sys.stderr.flush()
        except Exception:
            pass
