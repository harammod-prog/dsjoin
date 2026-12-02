# Bot Console — desktop app

An Electron front end for the bot that normally runs as `python main.py`.
Everything the terminal asks for — proxy choice, captcha strategy, worker
count — is a control in the UI, plus live logs, per-account server stats and a
text editor for the list files.

---

## Running it in development

You need Python and Node installed for the dev loop. (The shipped build needs
neither — see *Building the installer*.)

```powershell
cd desktop
npm install
npm start          # or: npm run dev   (opens DevTools)
```

On launch the app:

1. runs a first-run check (`electron/bootstrap.js`) — seeds any missing data
   files, locates a Chromium, confirms both extensions are present;
2. starts the Python REST API as a child process;
3. waits for `GET /api/health`, then enables the UI.

Nothing is overwritten. An existing `.env`, `accounts.json`, `servers.txt`,
`ips.txt` or `keys.txt` is left exactly as it is.

---

## Where your data lives

| Mode | Location |
|---|---|
| Dev checkout (writable folder) | the repo folder — identical to running `main.py` directly |
| Installed build | `%LOCALAPPDATA%\BotConsole` |

`paths.py` decides this by actually probing whether the app folder is
writable, so a dev setup keeps working with no file moves, while an install
under `Program Files` (read-only) still runs. Override it with `BOT_DATA_DIR`.

The Electron main process passes `BOT_DATA_DIR`, `CHROME_PATH` and
`BOT_EXT_DIR` down to Python, so the backend never has to rediscover them.

---

## Building the installer

Two stages: freeze Python, then package Electron around it.

```powershell
# 1. Python -> ..\dist-python\botapi.exe   (see build/PACKAGING.md)
cd desktop\build
.\build-python.ps1

# 2. Electron + installer -> desktop\dist\
cd ..
npm install
npm run dist
```

`package.json` maps `../dist-python` to `resources/python` and `../extensions`
to `resources/extensions`. `extraResources` is deliberately outside the asar
archive — `chrome.exe` and the unpacked extensions must be real files on disk.

### Shipping a browser

The app looks for a Chromium in this order: bundled → Playwright → installed
Chrome → Edge. For a build that needs nothing preinstalled, copy a Chromium
into `desktop/resources/chromium/` before packaging and it will be found first.

This matters more than it looks. **Google Chrome 137+ removed
`--load-extension`** and exposes the `Extensions` CDP domain instead;
**vanilla Chromium is the exact opposite** — no CDP domain, but the switch
still works. The bot passes both and then checks the CDP target list to see
which actually took effect, so either browser works. Chrome cannot legally be
redistributed; Chromium (BSD) can.

Rough sizes: bundling Chromium gives a ~420 MB installer (~1 GB installed);
relying on an installed Chrome gives ~230 MB but is not self-contained.

---

## Testing

```powershell
cd desktop
node test\smoke.js        # structural + behavioural checks
.\test\run-tests.ps1      # the above, plus an Electron resolution check
```

`test/CHECKLIST.md` covers what automation cannot: that each tab renders, that
start/stop genuinely drives the bot and leaves no orphaned `python`/`chrome`
processes, that logs stream without duplicates across a log rotation, that
settings survive a restart, and that a clean machine with no Python or Node
can install and run the result.

---

## Layout

```
desktop/
  electron/
    main.js          process supervision, API proxy, log tailing
    preload.js       the only renderer↔Node bridge (contextIsolation on)
    bootstrap.js     first-run checks, browser discovery, data seeding
  renderer/
    index.html       shell + sidebar
    app.js           routing and the Dashboard/Control/Settings tabs
    editor.js/.css   text editor for accounts.json, servers.txt, ips.txt, keys.txt
    accounts-detail  per-account server stats
    styles.css       design tokens and shared components
  build/             PyInstaller spec + build script
  test/              smoke suite + manual QA checklist
```

### Security notes

- `contextIsolation` is on and `nodeIntegration` off. The renderer cannot touch
  `fs`, `child_process` or the network; every call goes through a named IPC
  channel.
- The API bearer token is read and attached in the **main** process. Page code
  never sees it.
- The `rawfile` endpoint that backs the editor accepts an exact allowlist of
  four basenames. `.env`, `api_key.txt`, absolute paths and `..` traversal are
  rejected, and the resolved path is asserted to still sit in the project
  directory. Writes are atomic with a `.bak`, and `accounts.json` must parse as
  a JSON array before it is written.

### Unsigned builds

Without code signing, Windows SmartScreen shows "Unknown publisher" and the
user must click *More info → Run anyway*. Defender also flags frozen Python
executables fairly often. Signing the installer is the only real fix.
