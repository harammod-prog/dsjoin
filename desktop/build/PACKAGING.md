# Packaging the Python side (`botapi.exe`)

The desktop app is an Electron shell plus one frozen Python child process. This folder owns the
Python half:

| File | Purpose |
| --- | --- |
| `botapi.spec` | PyInstaller spec — freezes `_run_api_only.py` into a **onedir** bundle |
| `rthook_botapi.py` | PyInstaller **runtime hook** — repairs two frozen-only traps before any import (see pitfall 6) |
| `build-python.ps1` | Build driver: pre-flight checks, PyInstaller run, `--run-bot` dispatch check, runtime-file seeding, PASS/FAIL summary |

## One exe, two processes

`main.py` is **not a file on disk** in a packaged install — it exists only as a module inside
the bundle — so the exe has to be able to be both halves of the app. `_run_api_only.py`
dispatches on argv:

```
botapi.exe                      ->  the REST control API  (default, unchanged)
botapi.exe --run-bot [args...]  ->  the bot, exactly as `python main.py [args...]`
```

`--run-bot` executes main.py's own `if __name__ == '__main__':` block via
`runpy.run_module('main', run_name='__main__', alter_sys=True)` after rewriting `sys.argv`, so
the bot's CLI (`--no-proxies`, `--strategy`, `--num-workers`, `--instance`, `--total`,
`--proxy-endpoint`, `--concurrent`) works unchanged and main.py itself needs no edit. The
dispatch happens *before* `api_server` is imported, so main.py is never imported twice (once as
`main`, once as `__main__`) — that would re-run its module-level `load_dotenv()`, log handler
setup and hcaptcha retry patch.

`api_store.start_bot()` must therefore spawn `[sys.executable, '--run-bot', ...]` when
`sys.frozen` and keep `[sys.executable, MAIN_PY, ...]` in a dev checkout.
`build-python.ps1` fails the build if `botapi.exe --run-bot --help` does not reach main.py's
argparse.

**Output:** `<repo>\dist-python\botapi.exe` (plus its `_internal\` folder).
Electron picks that folder up through the `"from": "../dist-python"` `extraResources` entry in
`desktop/package.json`, so the path must stay exactly `dist-python`.

The frozen exe starts the local aiohttp REST API on `127.0.0.1:8765` (overridable with
`PROGRESS_API_HOST` / `PROGRESS_API_PORT`). Electron spawns it and talks to it over loopback only.

---

## Build

From the **repo root**, in a shell whose `python` is the interpreter that already has the app's
dependencies installed:

```powershell
powershell -ExecutionPolicy Bypass -File desktop\build\build-python.ps1
```

Options:

```powershell
# build with a specific interpreter (must be 64-bit and have the deps installed)
... -File desktop\build\build-python.ps1 -Python "C:\Python313\python.exe"

# re-seed the runtime data files beside an existing exe, without rebuilding
... -File desktop\build\build-python.ps1 -DataOnly
```

Equivalent manual invocation:

```powershell
pyinstaller --noconfirm --clean `
    --distpath . `
    --workpath desktop\build\_work `
    desktop\build\botapi.spec
```

`--distpath` is the repo root, not `dist-python`: the spec's `COLLECT` bundle is *named*
`dist-python`, so PyInstaller writes `.\dist-python\botapi.exe` with no post-build move.

### Prerequisites

* Windows, 64-bit Python 3.10+ (3.13 is what this was built against).
* PyInstaller — the script installs it automatically if missing.
* The app's dependencies in the **same** interpreter: `aiohttp`, `websockets`, `python-dotenv`,
  `pillow`, `certifi`, `google-genai`, `anthropic`, `tenacity`, `hcaptcha-challenger`, and
  `patchright` (preferred) or `playwright`.
* The browser **node driver** installed: `python -m patchright install`.
  The script fails the pre-flight if `…\patchright\driver\package\cli.js` is missing.

Optional packages (`browser_use`, `g4f`, `cloakbrowser`) are imported lazily by `main.py`; the
spec bundles them only when they are installed and skips them cleanly when they are not.

### What the build seeds next to the exe

After a successful build the script creates these **only if absent** — it never copies real
credentials or data:

* `.env.example` — copied from the repo if one exists, otherwise generated with the variable
  names the code reads and blank values. The user copies it to `.env` and fills it in.
* `accounts.json` containing `[]`
* `servers.txt`, `ips.txt`, `keys.txt` — empty (0 bytes)

`.env`, a populated `accounts.json`/`keys.txt`, and `discord_bot.db` are **never** copied from the
dev machine. They are user data and stay beside the exe, writable.

---

## The contract between the Electron shell and the backend

`desktop/electron/main.js` does not let the two sides guess at each other. Everything below is
decided once, in the shell, and handed to the child in its environment. Change one side and you
must change the other.

| What | Who decides | How it reaches the backend |
| --- | --- | --- |
| API port | the shell: `resolvePort()` reads `PROGRESS_API_PORT` from `.env` (data dir first, then the folder holding the exe), else `8765` | `PROGRESS_API_PORT` in the child's env. `os.getenv` wins over `load_dotenv`, so this value is final |
| Bind host | `.env`'s `PROGRESS_API_HOST` if set, else `127.0.0.1` | `PROGRESS_API_HOST`. A non-loopback value is logged as a warning — a desktop install has no reason to publish the control API |
| Writable data root | the shell: the repo in dev, `app.getPath('userData')` packaged | `BOT_DATA_DIR`, which `paths.py` honours before anything else |
| Browser binary | `bootstrap.findChromium()` | `CHROME_PATH` |
| Unpacked extensions | `bootstrap.checkExtensions()` | `BOT_EXT_DIR` |
| Bearer token | the backend creates it | read back from `api_key.txt`, probed beside the exe **and** in the data root, because `api_server._api_key_file()` falls back to the data root when the install folder is read-only |
| Working directory | the shell | the data root when packaged, so `main.py`'s bare `load_dotenv()` finds the `.env` the Settings tab actually writes |

Two consequences worth keeping in mind when changing the spec:

* **`8765` is a contract, not a preference.** It is `_run_api_only.py`'s own default. If the
  fallback in `main.js` ever stops matching it, a launch with no `.env` leaves the UI polling a
  port nothing listens on. `desktop/test/smoke.js` asserts the two agree.
* **Nothing user-writable may live beside the exe.** The sentence above about user data staying
  "beside the exe, writable" is true of a manual unzip into a writable folder only. Installed
  under `C:\Program Files` that folder is read-only, and every writable path (`.env`,
  `accounts.json`, `servers.txt`, `ips.txt`, `bot.log`, `discord_bot.db`, Chrome profiles) resolves
  through `paths.DATA_DIR` instead, i.e. `BOT_DATA_DIR`. The shell seeds the data root on first
  run, not the install folder.

### When the bundle is missing or broken

The shell no longer falls back to `python` on `PATH` unconditionally — on a clean machine that
name exists as a Microsoft Store stub, so the only symptom was a 45-second
"backend did not start in time". `resolvePython()` now:

1. uses `<resources>/python/botapi.exe` if present (packaged), else
2. probes `python`, `python3` and `py -3` by **executing** each one, and uses the first that
   prints a version, against `_run_api_only.py`, else
3. uses `<repo>/dist-python/botapi.exe` if a frozen build exists (dev convenience), else
4. reports every path it tried and names the two ways to fix it.

A child that starts and then dies has its last stderr lines attached to the error, reported on
the process's `close` event rather than `exit` — at `exit` the pipe has not been drained yet and
the tail comes back empty, which is how a `ModuleNotFoundError` traceback used to vanish.

---

## Known pitfalls

### 1. Missing Playwright / Patchright driver (the #1 failure)

PyInstaller only traces Python imports, so `driver\node.exe` and `driver\package\**` are left out
of the bundle. The symptom appears only when the bot actually launches a browser:

```
Executable doesn't exist at ...\playwright\driver\package\cli.js
```

The spec bundles the whole `driver` tree, resolving its location with
`importlib.util.find_spec('patchright' | 'playwright')` — no hardcoded user path — and prints a
loud warning at build time if neither exists. It must land at `<pkg>\driver` because the library
resolves it relative to its own module file, so do not "tidy" that destination path.

If you see the error anyway: run `python -m patchright install` in the build environment and
rebuild. Note this is the *driver* (node bundle); the downloaded Chromium browsers live in
`%LOCALAPPDATA%\ms-playwright` and are **not** bundled — the app uses the system/profile Chrome
plus the repo's `chrome_bot_profile` and `extensions`.

### 2. SSL / certificate failures

`certifi` ships its CA bundle as a **data** file. PyInstaller bundles certifi's `.py` files but
not `cacert.pem`, and `certifi.where()` then returns a path that does not exist inside the frozen
app. Every HTTPS request (Gemini, Anthropic, Discord, proxy checks) then dies with:

```
SSLCertVerificationError: unable to get local issuer certificate
```

The spec bundles `certifi.where()` into `certifi/cacert.pem`, and `build-python.ps1` verifies it
is in the output. Never "fix" this by disabling verification.

### 3. Antivirus / SmartScreen false positives — why onedir, not onefile

A PyInstaller **onefile** exe unpacks a few hundred MB into `%TEMP%` on every launch and
self-executes from there. That behaviour is what most heuristics flag, and Defender quarantining
the exe mid-launch is indistinguishable from a crash to the Electron parent. It is also slow
(seconds of unpack per start) and breaks the driver's expectation of a stable on-disk layout.

Hence **onedir**, plus `upx=False` (UPX-compressed sections are themselves a strong AV signal).
If a scanner still objects, exclude the install directory or code-sign the exe; do not switch to
onefile.

### 4. Silent `hiddenimports` breakage

`main.py` imports most heavy dependencies lazily inside functions and wraps several in
`try/except ImportError` or a broad `except Exception`. A missing hidden import therefore does not
crash the build or the startup — it degrades a single feature at runtime with no visible error.
Each non-obvious entry in `botapi.spec` carries a comment saying what breaks when it is removed.
Prune entries only with a clean-machine retest.

Particularly sharp edges:

* `encodings` — without it the frozen interpreter dies before `main()` with no output at all.
* `sqlite3` / `_sqlite3` — imported *inside* functions in `main.py` and `api_store.py`, so the
  static scan never sees the database access.
* `asyncio.windows_events` — the Proactor loop `asyncio.run()` selects at runtime.
* `websockets.sync.client` — a lazy import from a subpackage the async `__init__` never touches.
* `PIL` plugins — registered by import side effect, so `Image.open()` otherwise fails on valid PNGs.
* `tenacity` — used at import time to defuse hcaptcha-challenger's hardcoded 10× retry; missing it
  silently costs ~45 s per Gemini 503.
* `google.genai` and `hcaptcha_challenger` submodules are collected wholesale
  (`collect_submodules`) because both dispatch by module name at runtime.

### 5. `excludes` can kill the build — or the exe

Two entries in the original exclude list were fatal, and neither failed in an obvious place:

* **`distutils` / `setuptools._distutils`** — PyInstaller ships a `pre_safe_import_module` hook
  that aliases setuptools' vendored `_distutils` onto the name `distutils`. If that name is
  already excluded, the alias raises during **Analysis** and the build dies with
  `ValueError: Target module "distutils" already imported as "ExcludedModule('distutils',)"`.
* **`matplotlib`** — `hcaptcha_challenger/agent/challenger.py` does an unguarded top-level
  `import matplotlib.pyplot as plt`, and `main.py` imports that agent at *its* top level, so
  matplotlib sits on the entry point's critical import chain
  (`_run_api_only` → `api_server` → `api_store` → `main` → `hcaptcha_challenger`). Excluding it
  built fine and then died on launch with a Windows dialog:
  `Failed to execute script '_run_api_only' due to unhandled exception: No module named 'matplotlib'`.
  A bare `hiddenimports` entry is not enough — matplotlib resolves its backend by name and reads
  its `mpl-data` at import time — so the spec uses `collect_all()` for `matplotlib`, `cv2` and
  `numpy` (the latter two come in through the same package's `helper/*` modules).

Which heavy packages are genuinely needed was settled empirically, not guessed: import
`api_server` in a plain interpreter and dump `sys.modules`. The chain pulls `matplotlib`, `cv2`
and `numpy` and nothing below them, so `pandas`, `scipy`, `tensorflow`, `onnxruntime`, `torch`,
`sklearn` and `lxml` stay excluded — they enter the graph only through the optional
`g4f` / `browser_use` provider matrices, and un-excluding them pushed Analysis past 8 minutes and
added GBs. Re-run that sweep before changing the exclude list.

### 6. Import-time writes and missing stdio — what `rthook_botapi.py` is for

Both of these kill the process during `import hcaptcha_challenger`, which is on the entry
point's critical chain, and neither can be fixed without touching a third-party package — so a
PyInstaller **runtime hook** fixes them from outside instead:

* **`sys.stdout` is None.** With `console=False` a windowed build has no standard handles unless
  its parent supplies them. Electron's `spawn()` gives it pipes, so it works there, but
  double-clicking `botapi.exe` produced:
  `Failed to execute script '_run_api_only' due to unhandled exception: Cannot log to objects of type 'NoneType'`
  — hcaptcha_challenger's import-time `init_log()` does `logger.add(sink=sys.stdout)`. The hook
  points stdout/stderr at `<DATA_DIR>\botapi-console.log` (or the null device) when they are
  None, and gives stdin the null device so the bot's `input()` menus raise EOFError rather than
  AttributeError.
* **loguru sinks inside the bundle.** `hcaptcha_challenger/__init__.py` computes
  `LOG_DIR = Path(__file__).parent / "logs" / "{time:YYYY-MM-DD}"` and opens those sinks at
  import time, i.e. inside `_internal\`. Under `C:\Program Files` that directory is read-only
  and the process dies on launch. The package exposes no setting for the path, so the hook wraps
  `loguru.logger.add` *before* the package is imported and rebases any file sink that resolves
  inside the bundle to `<DATA_DIR>\logs\…`. Stream sinks, callables and paths outside the bundle
  pass through untouched.

  When editing that rebase, note it must **not** normalise the path's case: the sink carries a
  `{time:YYYY-MM-DD}` placeholder, and lowercasing it makes loguru read `mm` as *minutes* —
  the log directory comes out named `yyyy-47-11`. `os.path.normcase` is used only to compare
  against the bundle root.

Verified by copying the bundle to NTFS, denying `(WD,AD)` for Everyone on
`_internal\hcaptcha_challenger`, and starting the exe from there: it boots, `/api/health`
returns 200, the sinks appear under `DATA_DIR`, and no `.log` file is created in the bundle.
(Use `(WD,AD)`, not `(W)`: icacls's `(W)` includes SYNCHRONIZE, and denying that makes *every*
open of those files fail — reads included — so the test proves nothing about writes. Note also
that the repo's own drive is exFAT, which carries no ACLs at all, so an `icacls` deny there is
silently a no-op.)

### 7. `console=False` hides tracebacks

The exe is windowed so no console flashes when Electron spawns it. A startup traceback therefore
goes to the (piped) stderr rather than a visible window. When debugging a frozen build, run it
from a terminal and read stderr, or temporarily flip `console=True` in the spec.

### 8. Build-machine state leaking in

The build pulls from whatever interpreter you point at. If the dev machine has a dependency the
clean PC does not, the exe still works (it is bundled) — but if the *dev* machine is missing one,
the failure only shows up at runtime on the user's PC. Always read the pre-flight section of the
build output; every `[warn] … NOT installed` line is a feature that will be dead in the shipped exe.

---

## Verify the output runs standalone

1. **Smoke test on the build machine**

   ```powershell
   cd dist-python
   .\botapi.exe
   ```

   In another shell:

   ```powershell
   curl.exe http://127.0.0.1:8765/api/health
   ```

   A JSON response means the frozen aiohttp server is up. `/api/status` exercises the heavier
   `api_store` → `main` import chain, which is the real proof the hidden imports are right.

2. **Confirm no Python dependency**

   Check the bundle actually carries its interpreter and the driver:

   ```powershell
   Test-Path dist-python\_internal\python3*.dll
   Test-Path dist-python\_internal\patchright\driver\package\cli.js
   Test-Path dist-python\_internal\certifi\cacert.pem
   ```

   Then prove the exe does not reach for the dev install — a frozen build ignores `PYTHONPATH`
   and `PYTHONHOME`, so a run with both poisoned must still succeed:

   ```powershell
   $env:PYTHONPATH = 'C:\nonexistent'; $env:PYTHONHOME = 'C:\nonexistent'
   .\dist-python\botapi.exe
   ```

3. **Clean-PC test (the only test that counts)**

   Copy the whole `dist-python` folder to a Windows machine with **no Python installed**, add a
   `.env` (from `.env.example`), run `botapi.exe`, and hit `/api/health` from the same machine.
   Watch for: a missing-DLL dialog (VC++ runtime), an SSL error on the first outbound call
   (pitfall 2), and a `cli.js` error on the first browser launch (pitfall 1).

4. **End-to-end through Electron**

   ```powershell
   cd desktop
   npm install
   npm run start      # dev: spawns dist-python\botapi.exe
   npm run dist       # packaged installer, with dist-python copied in as resources\python
   ```

   In the packaged app the exe lives at `resources\python\botapi.exe`; its runtime data files
   (`.env`, `accounts.json`, …) sit in that same folder, so that directory must be writable — if
   you install under `C:\Program Files`, confirm the app can still write there or point it at a
   per-user data directory.

---

## Rebuilding cleanly

```powershell
Remove-Item -Recurse -Force dist-python, desktop\build\_work -ErrorAction SilentlyContinue
powershell -ExecutionPolicy Bypass -File desktop\build\build-python.ps1
```

Deleting `dist-python` also deletes any `.env` or data files you placed there — copy them out
first. `--clean` (always passed) only clears PyInstaller's own caches, not the dist folder's
seeded data.
