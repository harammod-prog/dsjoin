# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for botapi.exe — the frozen REST control plane (`_run_api_only.py`).

The Electron shell (desktop/electron/main.js) spawns this exe as a child process and talks to
it over 127.0.0.1, so the exe must boot on a clean Windows PC with NO Python installed.

Build it from the REPO ROOT (paths below are resolved relative to the spec file, but the
entry script and runtime data files live at the root). Use desktop\\build\\build-python.ps1,
or equivalently:

    pyinstaller --noconfirm --clean ^
        --distpath e:\\python-smart-discord ^
        --workpath e:\\python-smart-discord\\desktop\\build\\_work ^
        desktop\\build\\botapi.spec

The COLLECT bundle is named "dist-python", so with --distpath pointing at the repo root the
result is exactly  <repo>\\dist-python\\botapi.exe  (+ its _internal tree), which is what
desktop/package.json copies in as extraResources.

Deliberate choices:
  * onedir (EXE + COLLECT), not onefile. onefile unpacks a multi-hundred-MB temp tree on every
    launch (slow) and is the single biggest trigger for Windows Defender / SmartScreen false
    positives. onedir also lets the Playwright driver keep its real on-disk layout.
  * console=False — Electron owns the UI; a console window would flash up on every spawn.
    stdout/stderr still reach the parent process through the pipe, and the bot writes bot.log.
"""

import os
import sys
import importlib.util

from PyInstaller.utils.hooks import collect_all, collect_submodules, collect_data_files

# ── Repo root ────────────────────────────────────────────────────────────────────────────
# SPECPATH is <repo>/desktop/build, so the repo root is two levels up. Resolved this way (not
# from os.getcwd()) so the spec still works if PyInstaller is invoked from another directory.
REPO_ROOT = os.path.abspath(os.path.join(SPECPATH, os.pardir, os.pardir))

ENTRY = os.path.join(REPO_ROOT, '_run_api_only.py')


def _have(module_name):
    """True if `module_name` is importable in the build environment.

    Several of this app's dependencies are optional at runtime (main.py guards them with
    try/except ImportError or imports them lazily inside a function). Probing instead of
    hardcoding keeps the build green on machines where they are not installed.
    """
    try:
        return importlib.util.find_spec(module_name) is not None
    except (ImportError, ValueError, ModuleNotFoundError):
        return False


def _pkg_dir(module_name):
    """Absolute on-disk directory of an installed package, or None."""
    try:
        spec = importlib.util.find_spec(module_name)
    except (ImportError, ValueError, ModuleNotFoundError):
        return None
    if spec is None:
        return None
    if spec.submodule_search_locations:
        return os.path.abspath(list(spec.submodule_search_locations)[0])
    if spec.origin and spec.origin != 'built-in':
        return os.path.dirname(os.path.abspath(spec.origin))
    return None


# ── hiddenimports ────────────────────────────────────────────────────────────────────────
# Everything here is invisible to PyInstaller's static analysis, and every entry breaks the
# frozen build SILENTLY (an ImportError swallowed by a try/except, or an empty API response)
# rather than at build time. Do not prune without re-testing on a clean machine.
hiddenimports = [
    # Entry point imports api_server -> api_store -> main (1.2MB module). main.py reaches
    # these through local/lazy imports and getattr, so name them explicitly.
    'api_server',
    'api_store',
    'main',
    'join_progress',
    'gmx_handler',

    # stdlib that PyInstaller can miss or that is pulled in only at runtime.
    'encodings',             # without it the frozen interpreter dies before main() with
                             # "unable to get the locale encoding" — nothing is printed.
    'encodings.idna',        # aiohttp/urllib hostname encoding for non-ASCII hosts.
    'sqlite3',               # DatabaseManager (main.py) + api_store.py import it *inside*
    'sqlite3.dbapi2',        # functions, so the static scan never sees discord_bot.db access.
    '_sqlite3',
    'asyncio',
    'asyncio.selector_events',
    'asyncio.windows_events',  # the Proactor event loop asyncio.run() picks on Windows; it is
                               # selected by platform check at runtime, not by import.
    'logging.handlers',      # RotatingFileHandler for bot.log (lazy import, main.py).
    'secrets',
    'mimetypes',             # lazy import in main.py for attachment uploads.
    'ctypes',                # api_store.py uses ctypes for the Windows process checks.
    'uuid',
    'json',
    'base64',
    'socket',
    'ssl',
    'email.mime.text',       # pulled in by http/urllib paths some providers take.
    'multiprocessing',
    'multiprocessing.pool',

    # aiohttp: the REST server itself. Its web handlers and the HTTP client are resolved
    # through registries/dynamic dispatch, so submodules are not all statically reachable.
    'aiohttp',
    'aiohttp.web',
    'aiohttp.worker',
    'aiohttp.client',
    'aiohttp.resolver',      # falls back to the threaded resolver when aiodns is absent.

    # websockets: main.py uses `from websockets.sync.client import connect` (lazy, line ~1118).
    # The sync client lives in a subpackage the async-facing __init__ does not import.
    'websockets',
    'websockets.sync',
    'websockets.sync.client',
    'websockets.client',
    'websockets.legacy',
    'websockets.legacy.client',

    # python-dotenv: `from dotenv import load_dotenv` — the package namespace is tiny but the
    # main module is loaded lazily via its __getattr__ shim on some versions.
    'dotenv',
    'dotenv.main',

    # Pillow: `from PIL import Image` (lazy). Image plugins are registered by *import side
    # effect* from a dynamically built list, so none of them are statically reachable; without
    # these, Image.open() raises "cannot identify image file" on a perfectly valid PNG.
    'PIL',
    'PIL.Image',
    'PIL.ImageFile',
    'PIL._imaging',
    'PIL.PngImagePlugin',
    'PIL.JpegImagePlugin',
    'PIL.WebPImagePlugin',
    'PIL.BmpImagePlugin',

    # anthropic SDK (lazy `import anthropic` in main.py). Pulls pydantic + httpx, whose model
    # construction is runtime-reflective.
    'anthropic',
    'anthropic.types',
    'httpx',
    'httpcore',
    'h11',
    'certifi',
    'pydantic',
    'pydantic_core',

    # tenacity — imported at main.py import time to re-point hcaptcha_challenger's hardcoded
    # retry controller. If it is missing the patch is swallowed by a broad `except Exception`
    # and every Gemini 503 costs ~45s instead of failing fast.
    'tenacity',
]

# google-genai: `from google import genai` / `from google.genai import types`. `google` is a
# namespace package, and genai dispatches to its transport/type modules dynamically — collecting
# the whole subpackage is the only reliable way to avoid a runtime AttributeError deep inside it.
if _have('google.genai'):
    hiddenimports += collect_submodules('google.genai')
    hiddenimports += [
        'google',
        'google.auth',          # credential resolution path inside google-genai
        'google.oauth2',
    ] if _have('google.auth') else ['google']

# hcaptcha-challenger: imported UNGUARDED at the top of main.py
# (`from hcaptcha_challenger.agent import AgentV`), so api_store -> main fails outright without
# it. Its provider modules (tools.internal.providers.*) are selected by name at runtime.
if _have('hcaptcha_challenger'):
    hiddenimports += collect_submodules('hcaptcha_challenger')

# patchright / playwright: main.py prefers patchright and falls back to playwright. The async
# API drives the driver over a pipe; the transport + generated protocol modules are loaded
# dynamically, so collect each installed package wholesale.
for _browser_pkg in ('patchright', 'playwright'):
    if _have(_browser_pkg):
        hiddenimports += collect_submodules(_browser_pkg)

# Optional extras, lazily imported inside main.py functions and present only on some machines
# (browser_use ~line 6025, g4f ~line 6088, cloakbrowser guarded by try/except at line 34).
# Only the exact modules main.py names are listed — collect_submodules() on these drags in their
# whole optional-provider matrix (hundreds of modules, oci/gpt4all/langchain probes) and inflates
# the bundle by hundreds of MB for features the API process does not need to boot.
_optional_modules = {
    'browser_use': ['browser_use', 'browser_use.browser', 'browser_use.llm.views'],
    'g4f': ['g4f', 'g4f.client', 'g4f.Provider'],
    'cloakbrowser': ['cloakbrowser'],
}
for _opt_pkg, _opt_mods in _optional_modules.items():
    if _have(_opt_pkg):
        hiddenimports += _opt_mods

binaries = []
# `datas` is populated here AND in the datas section further down (same list).
datas = []

# ── matplotlib / opencv / numpy (dragged in by hcaptcha_challenger, NOT optional) ────────
# hcaptcha_challenger/agent/challenger.py has an unguarded top-level
# `import matplotlib.pyplot as plt`, and main.py imports that agent at ITS top level, so this
# is on the critical import path of the entry point: _run_api_only -> api_server -> api_store
# -> main -> hcaptcha_challenger.agent -> matplotlib. Its helper/* modules add cv2 + numpy.
#
# A bare hiddenimports entry is not enough for matplotlib: it loads its backend by NAME at
# runtime and reads its matplotlibrc/mpl-data at import time, so without the data files the
# import itself raises. collect_all() takes the modules, the binaries and the data in one go.
for _heavy_pkg in ('matplotlib', 'cv2', 'numpy'):
    if _have(_heavy_pkg):
        _h_datas, _h_binaries, _h_hidden = collect_all(_heavy_pkg)
        datas += _h_datas
        binaries += _h_binaries
        hiddenimports += _h_hidden

# The Agg (headless) backend is the only one this process can use — there is no GUI toolkit
# in the bundle (tkinter is excluded). Name it explicitly so the backend registry resolves.
if _have('matplotlib'):
    hiddenimports += ['matplotlib.backends.backend_agg', 'matplotlib.pyplot']

hiddenimports = sorted(set(hiddenimports))


# ── datas ────────────────────────────────────────────────────────────────────────────────
# (`datas` was already created above and seeded by the matplotlib/cv2/numpy collect_all.)

# certifi's CA bundle. PyInstaller bundles certifi's .py files but NOT its cacert.pem data
# file, and certifi.where() then points at a path that does not exist inside the frozen app.
# Result: every HTTPS call (Gemini, Anthropic, Discord, proxy checks) dies with
# SSLCertVerificationError / "unable to get local issuer certificate" on the user's machine.
try:
    import certifi
    datas.append((certifi.where(), 'certifi'))
except Exception as _certifi_err:  # certifi not installed — httpx/requests will use the OS store
    print(f'[botapi.spec] WARNING: certifi not bundled ({_certifi_err}); HTTPS may fail in the '
          f'frozen build.')

# The Playwright / Patchright NODE DRIVER. This is the single most common frozen-build failure:
# PyInstaller only sees Python files, so `driver/node.exe` and `driver/package/**` are left out
# and the first async_playwright() call raises
#   "Executable doesn't exist ... playwright/driver/package/cli.js".
# The driver must land at "<pkg>/driver" because the library resolves it relative to its own
# module file (Path(__file__).parent / "driver"). Paths are discovered via find_spec so this
# spec contains no machine-specific site-packages path.
#
# Only the PREFERRED package's driver is bundled: main.py tries patchright first and falls back
# to playwright only when patchright is absent, and each driver carries its own ~60MB node.exe,
# so shipping both would double that for a copy that is never used.
_driver_found = False
for _browser_pkg in ('patchright', 'playwright'):
    _pkg_root = _pkg_dir(_browser_pkg)
    if not _pkg_root:
        continue
    # Non-.py package metadata the library reads at import time (e.g. its own version info).
    try:
        datas += [d for d in collect_data_files(_browser_pkg)
                  if os.sep + 'driver' + os.sep not in d[0]]
    except Exception:
        pass
    _driver = os.path.join(_pkg_root, 'driver')
    if os.path.isdir(_driver) and not _driver_found:
        # Whole tree in one entry: node.exe, package/cli.js, package/lib/**, package.json.
        datas.append((_driver, os.path.join(_browser_pkg, 'driver')))
        _driver_found = True
        print(f'[botapi.spec] bundling {_browser_pkg} driver from {_driver}')

if not _driver_found:
    print('[botapi.spec] WARNING: no patchright/playwright driver directory found. The frozen '
          'exe will fail at async_playwright(). Run `python -m patchright install` (or '
          '`python -m playwright install`) in the build environment and rebuild.')

# hcaptcha-challenger ships non-Python assets (model/prompt json) that it loads by path.
# Its `logs/` subdirectory is skipped: the package writes its loguru files INTO its own
# install directory, so by build time the dev machine has months of runtime.log / error.log /
# serialize.log in there, and collect_data_files would copy every one of them into the
# shipped bundle — pure bloat, and dev-machine log content has no business in a build
# artefact. (The runtime hook redirects those sinks to DATA_DIR anyway.)
if _have('hcaptcha_challenger'):
    try:
        datas += [d for d in collect_data_files('hcaptcha_challenger')
                  if os.sep + 'logs' + os.sep not in d[0]
                  and not d[1].replace('/', os.sep).endswith(os.sep + 'logs')]
    except Exception:
        pass

# anthropic / google-genai ship .json or .pyi resources read via importlib.resources.
for _data_pkg in ('anthropic', 'google.genai', 'tiktoken_ext'):
    if _have(_data_pkg):
        try:
            datas += collect_data_files(_data_pkg)
        except Exception:
            pass

# NOTE: runtime data files the app reads/writes next to the exe (.env, accounts.json,
# servers.txt, ips.txt, keys.txt, discord_bot.db) are deliberately NOT bundled here — they are
# user data and must stay writable beside the exe. build-python.ps1 seeds empty placeholders.


# ── excludes ─────────────────────────────────────────────────────────────────────────────
# Pure bloat for a headless API process; tkinter alone drags in ~15MB of Tcl/Tk and triggers
# DLL-not-found warnings on machines without it.
excludes = [
    'tkinter',
    'Tkinter',
    '_tkinter',
    'turtle',
    # NOTE: matplotlib / numpy / cv2 are NOT excludable. hcaptcha_challenger's
    # agent/challenger.py does an UNGUARDED `import matplotlib.pyplot as plt` at module
    # top level, and main.py imports that agent at its own top level, so excluding it
    # makes the frozen exe die on launch with
    #   "Failed to execute script '_run_api_only' ... No module named 'matplotlib'"
    # (the chain is _run_api_only -> api_server -> api_store -> main -> hcaptcha_challenger).
    # They are collected in the matplotlib/cv2 block above instead.
    'notebook',
    'jupyter',
    'jupyter_core',
    'IPython',
    'ipykernel',
    'pytest',
    '_pytest',
    'nose',
    'sphinx',

    # Heavy scientific/ML stacks that are NOT on this process's import chain. Verified by
    # importing api_server in a plain interpreter and dumping sys.modules: the chain pulls
    # matplotlib, cv2 and numpy (via hcaptcha_challenger) and nothing below. They only enter
    # the graph through the optional g4f / browser_use / matplotlib-extras provider matrices,
    # and leaving them in makes Analysis crawl and adds GBs for code that never runs here.
    'pandas',
    'scipy',
    'tensorflow',
    'onnxruntime',
    'torch',
    'sklearn',
    'lxml',
    'pydoc_data',
    'test',
    'lib2to3',
    # NOTE: 'distutils' / 'setuptools._distutils' must NOT be excluded. PyInstaller ships a
    # pre_safe_import_module hook that aliases setuptools' vendored _distutils onto the name
    # "distutils"; if the name is already in excludes, alias_module() raises at ANALYSIS time:
    #   ValueError: Target module "distutils" already imported as "ExcludedModule('distutils',)"
    # i.e. the build dies outright. Leave both names alone.
]


block_cipher = None

a = Analysis(
    [ENTRY],
    # Repo root on the path so `import api_server` / `main` / `join_progress` resolve.
    pathex=[REPO_ROOT],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    # Runs before the entry script and before any third-party import. It makes
    # sys.stdout/sys.stderr real streams (a windowed build spawned without handles has
    # them as None, and hcaptcha_challenger's import-time init_log() then dies with
    # "Cannot log to objects of type 'NoneType'") and redirects loguru file sinks that
    # resolve inside the bundle to the writable DATA_DIR — see the file's docstring.
    runtime_hooks=[os.path.join(SPECPATH, 'rthook_botapi.py')],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,      # onedir: binaries go to COLLECT, not into the exe
    name='botapi',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,                  # UPX-packed exes are flagged by most AV engines — leave it off
    console=False,              # Electron spawns this; no console window should appear
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    # The COLLECT folder name IS the output directory name. Combined with
    # `--distpath <repo root>` this produces <repo>\dist-python\botapi.exe directly, with no
    # post-build move, and matches the "from": "../dist-python" extraResources entry in
    # desktop/package.json.
    name='dist-python',
)
