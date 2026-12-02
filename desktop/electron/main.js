'use strict';
/*
 * Electron main process.
 *
 * Owns the whole lifecycle the terminal used to own:
 *   - locates the Python runtime (bundled in a packaged build, system Python in dev)
 *   - starts the bot's local REST API as a child process and waits for it to answer
 *   - proxies every renderer request to that API, attaching the Bearer token so the
 *     token never has to live in the renderer
 *   - tails bot.log and streams new lines to the UI
 *   - shuts the child down cleanly on quit, including on Windows where a plain
 *     SIGTERM does not reliably reach a Python process tree
 */
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const bootstrap = require('./bootstrap');

const isDev = !app.isPackaged || process.argv.includes('--dev');

// In a packaged build everything ships under resources/. In dev we run straight
// out of the repo, one level up from desktop/.
const RES = isDev ? path.join(__dirname, '..', '..') : process.resourcesPath;
const PROJECT_DIR = isDev ? path.join(__dirname, '..', '..') : path.join(RES, 'python');

let win = null;
let apiProc = null;
let apiPort = 0;            // 0 until resolvePort() has run — never a guess
let apiToken = '';
let logTail = null;
let quitting = false;
let runtimeReport = null;   // result of the first-run environment check
let adoptedBackend = false; // true when we attached to a backend we did not spawn
let pythonChoice = null;    // result of resolvePython()
const stderrTail = [];      // last lines the child wrote to stderr
const STDERR_TAIL_MAX = 40;

/* ------------------------------------------------------------------ paths */

// The ONE writable root. The Python side resolves it as paths.DATA_DIR and
// honours BOT_DATA_DIR, which we set below, so both sides must name the same
// folder or they read different .env / api_key.txt / bot.log files:
//   - api_store.BASE_DIR  = paths.DATA_DIR  -> accounts.json, servers.txt,
//     ips.txt, .env, bot.log
//   - api_server._api_key_file() = beside botapi.exe when writable, else
//     paths.DATA_DIR
// In dev the repo checkout IS the data dir (paths.py returns app_dir for a
// writable, non-frozen checkout), which keeps `npm start` identical to
// `python main.py`. Packaged, the install folder may be read-only
// (Program Files), so everything the backend writes goes to userData.
let _dataDir = null;
function dataDir() {
  if (_dataDir) return _dataDir;
  _dataDir = isDev ? PROJECT_DIR : app.getPath('userData');
  return _dataDir;
}

/**
 * Pick the Python runtime, and say exactly why when there is none.
 *
 * Priority: the bundled PyInstaller exe, then a *working* system Python
 * against the repo entrypoint. "Working" is not "a file called python.exe is
 * on PATH": Windows ships an App Execution Alias at that very name which only
 * opens the Microsoft Store, so the candidate is executed once and has to
 * print its version before it counts.
 *
 * Returns { kind: 'bundled'|'system'|'none', cmd, args, detail, problems }.
 */
// The frozen backend's filename is PLATFORM-SPECIFIC. PyInstaller emits
// botapi.exe on Windows and a plain, extensionless `botapi` everywhere else —
// the macOS CI log says so outright: "frozen backend: dist-python/botapi".
// Hardcoding botapi.exe made the macOS app look for a file that does not exist,
// fall through to hunting for a system Python, find none, and report
// "API unreachable" while the backend sat beside it in the bundle, unused.
const BACKEND_EXE = process.platform === 'win32' ? 'botapi.exe' : 'botapi';

/**
 * Make sure a bundled backend can actually be executed, and say so if it cannot.
 *
 * The published .dmg and .zip both record mode 0755 for
 * Contents/Resources/python/botapi (verified by reading the release artifact's
 * zip central directory), so this is normally a no-op. It matters when the .zip
 * has been unpacked by a tool that discards POSIX modes — the file is then
 * present but not executable, spawn fails with EACCES, and without this the app
 * would blame a missing Python runtime for what is really a permissions bit.
 */
function ensureExecutable(p) {
  if (process.platform === 'win32') return null;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return null;
  } catch (_) {
    try {
      fs.chmodSync(p, 0o755);
      fs.accessSync(p, fs.constants.X_OK);
      return null;
    } catch (e) {
      return `${p} is not executable and chmod failed (${e.code || e.message}). `
           + 'Re-extract the download with Finder, or run: chmod +x "' + p + '"';
    }
  }
}

function resolvePython() {
  // Packaged: extraResources maps ../dist-python -> resources/python, so the
  // binary sits at <resourcesPath>/python/<BACKEND_EXE>.
  const bundled = path.join(RES, 'python', BACKEND_EXE);
  if (fileExists(bundled)) {
    const perm = ensureExecutable(bundled);
    return {
      kind: 'bundled', cmd: bundled, args: [], detail: bundled,
      problems: perm ? [perm] : [],
    };
  }

  const entry = path.join(PROJECT_DIR, '_run_api_only.py');
  const hasEntry = fileExists(entry);
  const sys = findSystemPython();
  // Dev deliberately prefers the source entrypoint over the frozen build: a
  // rebuild of dist-python is not part of the edit/run loop, so running the exe
  // would silently test stale code. The frozen build is only the dev fallback
  // when there is no Python at all (checked after the system probe, below).
  if (sys && hasEntry) {
    return {
      kind: 'system',
      cmd: sys.cmd,
      args: sys.prefix.concat([entry]),
      detail: `${sys.cmd} ${sys.version} -> ${entry}`,
      problems: [],
    };
  }

  // Dev with no Python installed: use the frozen build from the repo if one has
  // been produced. Checked last so a normal dev box never runs a stale exe.
  const devFrozen = path.join(PROJECT_DIR, 'dist-python', BACKEND_EXE);
  if (fileExists(devFrozen)) {
    return { kind: 'bundled', cmd: devFrozen, args: [], detail: devFrozen, problems: [] };
  }

  const problems = [
    `No bundled backend at ${bundled}.`,
    `No frozen build at ${devFrozen}.`,
  ];
  if (!sys) problems.push('No working Python on PATH (tried: python, python3, py -3).');
  if (!hasEntry) problems.push(`No source entrypoint at ${entry}.`);
  return { kind: 'none', cmd: null, args: [], detail: '', problems };
}

const SYSTEM_PYTHON_CANDIDATES = [
  { cmd: 'python', prefix: [] },
  { cmd: 'python3', prefix: [] },
  { cmd: 'py', prefix: ['-3'] },
];

function findSystemPython() {
  for (const c of SYSTEM_PYTHON_CANDIDATES) {
    try {
      const r = spawnSync(c.cmd, c.prefix.concat(['-c', 'import sys;print(sys.version.split()[0])']), {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        shell: false,
      });
      if (r.error || r.status !== 0) continue;
      const v = String(r.stdout || '').trim().split(/\r?\n/).pop();
      if (/^\d+\.\d+/.test(v)) return { cmd: c.cmd, prefix: c.prefix, version: v };
    } catch (_) {}
  }
  return null;
}

function fileExists(p) {
  try { return !!p && fs.statSync(p).isFile(); } catch (_) { return false; }
}

function readToken() {
  // The backend writes its own bearer token beside botapi.exe when that folder
  // is writable, and falls back to the data dir when it is not (an install
  // under Program Files). Probe both, newest-wins is not needed — the first
  // non-empty hit is the file the backend actually used, because it only ever
  // falls back when the first location could not be created.
  for (const p of [path.join(PROJECT_DIR, 'api_key.txt'), path.join(dataDir(), 'api_key.txt')]) {
    try {
      if (fileExists(p)) {
        const t = fs.readFileSync(p, 'utf8').trim();
        if (t) return t;
      }
    } catch (_) {}
  }
  return '';
}

// Must agree with the backend. _run_api_only.py defaults to 8765 when
// PROGRESS_API_PORT is absent, so that is the fallback here too — guessing a
// different number would leave the UI polling a port nothing listens on.
// bootstrap.js writes 30120 into a fresh .env, and that value wins when present.
const DEFAULT_API_PORT = 8765;

/**
 * Decide the port ONCE, then tell the child what it is.
 *
 * Both sides used to guess independently: main.js parsed .env, and the backend
 * re-read the same file through main.py's load_dotenv() — which searches the
 * *current working directory*, not the data dir, so a packaged install with its
 * .env in userData gave the backend no port at all (8765) while this side read
 * 30120 from the file it could see. The fix is to stop guessing twice: the
 * value resolved here is exported into the child's environment, and os.getenv
 * wins over load_dotenv (python-dotenv does not override a set variable). So
 * whatever this function returns IS the port the backend binds.
 */
function resolvePort() {
  const v = readEnvValue('PROGRESS_API_PORT');
  const n = v ? parseInt(v, 10) : NaN;
  if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  return DEFAULT_API_PORT;
}

// .env lives in the data dir (that is api_store.ENV_FILE, the file the Settings
// tab writes). The project dir is checked second for a dev layout and for an
// install that shipped a prefilled .env beside the exe.
function envFileCandidates() {
  const seen = [];
  for (const d of [dataDir(), PROJECT_DIR]) {
    const p = path.join(d, '.env');
    if (!seen.includes(p)) seen.push(p);
  }
  return seen;
}

function readEnvValue(key) {
  const re = new RegExp('^\\s*' + key + '\\s*=\\s*["\']?([^"\'\\r\\n#]*)', 'm');
  for (const p of envFileCandidates()) {
    try {
      if (!fileExists(p)) continue;
      const m = fs.readFileSync(p, 'utf8').match(re);
      if (m && m[1].trim()) return m[1].trim();
    } catch (_) {}
  }
  return '';
}

/* -------------------------------------------------------------- api child */

/**
 * Is something already answering on our port, and is it one of ours?
 *
 * Resolves 'free' | 'ours' | 'foreign'. /api/health needs the bearer token, so
 * a 401 carrying the API's own JSON error body still identifies the listener as
 * this bot's API — that case is 'ours' with a token we have to re-read.
 */
function classifyPort(port) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/health', method: 'GET',
      headers: Object.assign({ Accept: 'application/json' }, apiToken ? { Authorization: 'Bearer ' + apiToken } : {}),
      timeout: 2500,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        // A 200 is NOT enough on its own: any web server on this port answers
        // 200 to an unknown path, and treating that as our backend meant the
        // app adopted a stranger and then timed out talking to it. Require the
        // health document's own shape.
        if (res.statusCode === 200) {
          let body = null;
          try { body = JSON.parse(data); } catch (_) { body = null; }
          if (body && body.ok === true && body.version !== undefined) {
            return resolve({ state: 'ours', detail: `authorized, API v${body.version}` });
          }
          return resolve({
            state: 'foreign',
            detail: 'HTTP 200 but the response is not this bot\'s /api/health document',
          });
        }
        if (res.statusCode === 401 && /unauthorized/i.test(data)) {
          return resolve({ state: 'ours', detail: 'running but our token does not match' });
        }
        resolve({ state: 'foreign', detail: `HTTP ${res.statusCode} from a service that is not this bot's API` });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => {
      // Nothing bound at all, or bound but speaking something other than HTTP.
      const code = (e && e.code) || '';
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH') {
        return resolve({ state: 'free', detail: code });
      }
      resolve({ state: 'free', detail: code || (e && e.message) || 'no answer' });
    });
    req.end();
  });
}

/**
 * Start the backend, or deliberately adopt one that is already running.
 *
 * Why adopt rather than refuse or kill: an always-on API process is a supported
 * deployment of this project (_run_api_only.py under the BotControllerAPI
 * keep-alive task), and a second child could not bind the port anyway — it
 * would die at once and look like a mystery crash. Killing it is worse: we
 * cannot tell an orphan of our own from a process the user runs on purpose, and
 * taskkilling the wrong one loses a live run. So we attach, and the log says in
 * one line that this backend is not ours and will be left running on exit.
 * A listener that is NOT this API (some unrelated service on the port) is a
 * hard error naming the port, because nothing good can come of talking to it.
 */
async function startApi() {
  apiPort = resolvePort();
  apiToken = readToken();

  const existing = await classifyPort(apiPort);
  if (existing.state === 'foreign') {
    note('backend-error',
      `Port ${apiPort} is already in use by another program (${existing.detail}). ` +
      `Close it, or set PROGRESS_API_PORT to a free port in Settings, then restart the app.`);
    return false;
  }
  if (existing.state === 'ours') {
    adoptedBackend = true;
    note('log', `Backend already running on 127.0.0.1:${apiPort} (${existing.detail}). ` +
      'Adopting it: this app did not start it and will NOT stop it when you quit.');
    return true;
  }

  pythonChoice = resolvePython();
  if (pythonChoice.kind === 'none') {
    // The old code fell through to `python` on PATH here, so a clean machine
    // got nothing but "The backend did not start in time." 45 seconds later.
    note('backend-error',
      'The backend cannot start: no Python runtime was found.\n' +
      pythonChoice.problems.map((p) => '  - ' + p).join('\n') + '\n' +
      `Fix: reinstall using an installer that includes the bundled backend ` +
      `(dist-python/${BACKEND_EXE}), or install Python 3.11+ from python.org and ` +
      `restart the app.`);
    return false;
  }
  note('log', `Backend runtime: ${pythonChoice.kind} — ${pythonChoice.detail}`);

  const { cmd, args } = pythonChoice;
  // Hand the child everything it must not have to rediscover: which port to
  // bind, which browser to drive, where the unpacked extensions live, and a
  // writable data directory. Installed under Program Files the app folder is
  // read-only, so the bot's db/logs/profiles have to go to userData —
  // paths.py honours BOT_DATA_DIR.
  const extraEnv = {
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    // Settles the port on this side only; see resolvePort().
    PROGRESS_API_PORT: String(apiPort),
  };
  // Respect an explicit host (an always-on install may publish the API on the
  // LAN on purpose) but default to loopback: a desktop app has no reason to
  // expose a control API to the network.
  const host = readEnvValue('PROGRESS_API_HOST') || '127.0.0.1';
  extraEnv.PROGRESS_API_HOST = host;
  if (!/^(127\.0\.0\.1|localhost|::1)$/i.test(host)) {
    note('log', `Note: PROGRESS_API_HOST is ${host}, so the control API is reachable from ` +
      'other machines on your network. Set it to 127.0.0.1 in .env to keep it local.');
  }
  // Only redirect the data directory in a packaged build. In dev the repo folder
  // IS the data directory — that is where bot.db, accounts.json and servers.txt
  // already live — and pointing the backend at userData instead opened an empty
  // database beside them: the app showed 0 servers and no history while the real
  // run had thousands of rows. paths.py already probes whether the app folder is
  // writable, so leaving this unset gives dev exactly what `python main.py` gets.
  if (!isDev) extraEnv.BOT_DATA_DIR = dataDir();
  if (runtimeReport && runtimeReport.chromium && runtimeReport.chromium.path) {
    extraEnv.CHROME_PATH = runtimeReport.chromium.path;
  }
  if (runtimeReport && runtimeReport.extensions && runtimeReport.extensions.dir) {
    extraEnv.BOT_EXT_DIR = runtimeReport.extensions.dir;
  }
  // Working directory: the data dir in a packaged install, the repo in dev
  // (where they are the same folder anyway).
  //
  // This matters because main.py calls `load_dotenv()` with no path, and
  // python-dotenv then searches upward from the CURRENT WORKING DIRECTORY. A
  // packaged install keeps .env in the data dir — that is where api_store
  // writes it, so it is the file the Settings tab edits — while the install
  // folder has none. Launching the child in the install folder therefore gave
  // it no .env at all: every key the user saved in Settings was invisible to
  // the bot. Pointing cwd at the data dir puts load_dotenv() on the right
  // file. (The proper fix belongs on the Python side —
  // load_dotenv(paths.data_path('.env')) — which this agent does not own; see
  // the report.)
  const childCwd = isDev ? PROJECT_DIR : dataDir();
  try {
    apiProc = spawn(cmd, args, {
      cwd: childCwd,
      env: { ...process.env, ...extraEnv },
      windowsHide: true,
    });
  } catch (e) {
    note('backend-error', `Could not start the backend (${cmd}): ${e.message}`);
    return false;
  }
  apiProc.on('error', (e) => {
    // ENOENT for a cmd that passed the probe, a missing DLL, a blocked exe…
    note('backend-error', `Could not start the backend (${cmd}): ${e.message}`);
  });
  const relay = (buf, isErr) => {
    String(buf).split(/\r?\n/).forEach((l) => {
      if (!l.trim()) return;
      if (isErr) {
        stderrTail.push(l);
        if (stderrTail.length > STDERR_TAIL_MAX) stderrTail.shift();
      }
      send('log', l);
    });
  };
  apiProc.stdout && apiProc.stdout.on('data', (b) => relay(b, false));
  apiProc.stderr && apiProc.stderr.on('data', (b) => relay(b, true));
  // 'exit' fires as soon as the process is gone, which is BEFORE its piped
  // stderr has been drained — reporting from there printed "it produced no
  // error output" for a child that had in fact written a full traceback
  // (measured, not theorised). So the code is recorded on 'exit' and reported
  // on 'close', which fires once the stdio streams are finished. A timer backs
  // that up: if a surviving grandchild holds the pipes open, 'close' may never
  // arrive at all.
  let exitInfo = null;
  let exitTimer = null;
  const reportExit = () => {
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
    if (!exitInfo || exitInfo.reported || quitting) return;
    exitInfo.reported = true;
    // An exit code on its own is useless for diagnosis — a PyInstaller bundle
    // missing a hidden import dies with a traceback on stderr and code 1.
    const tail = stderrTail.slice(-12).join('\n');
    note('backend-error',
      `The backend stopped unexpectedly (${exitInfo.signal ? 'signal ' + exitInfo.signal : 'exit code ' + exitInfo.code}).` +
      (tail ? `\nLast output:\n${tail}` : '\nIt produced no error output.'));
  };
  apiProc.on('exit', (code, signal) => {
    apiProc = null;
    exitInfo = { code, signal, reported: false };
    exitTimer = setTimeout(reportExit, 1500);
  });
  apiProc.on('close', reportExit);
  return true;
}

function apiRequest(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port: apiPort,
      path: '/api/' + String(apiPath).replace(/^\/+/, ''),
      method,
      headers: Object.assign(
        { Accept: 'application/json' },
        apiToken ? { Authorization: 'Bearer ' + apiToken } : {},
        payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}
      ),
      timeout: 20000,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = { raw: data }; }
        if (res.statusCode >= 400) {
          const err = new Error((parsed && (parsed.error || parsed.message)) || `HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;   // waitForApi distinguishes 401 from "not up yet"
          reject(err);
        } else {
          resolve(parsed);
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForApi(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let unauthorized = 0;
  while (Date.now() < deadline) {
    // Re-read every round, not just when empty: the backend creates
    // api_key.txt on its first start, so the token usually does not exist yet
    // at the moment of the first probe, and it may regenerate the file if the
    // old one was unreadable.
    const fresh = readToken();
    if (fresh) apiToken = fresh;
    try {
      await apiRequest('GET', 'health');
      note('backend-ready', { port: apiPort, adopted: adoptedBackend });
      return true;
    } catch (e) {
      if (e && e.statusCode === 401) {
        unauthorized += 1;
        // The server is up and talking; waiting longer will never help.
        if (unauthorized >= 4) {
          note('backend-error',
            `The backend is running on port ${apiPort} but rejected this app's access token. ` +
            `Delete api_key.txt in ${dataDir()} (and beside the backend executable), then restart the app. ` +
            (adoptedBackend ? 'The backend on that port was started by something else, so it is using its own token.' : ''));
          return false;
        }
      }
      // No point waiting out the timeout if the child is already gone — its
      // own exit handler has already reported the stderr tail.
      if (!adoptedBackend && !apiProc) return false;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  note('backend-error',
    `The backend did not answer on 127.0.0.1:${apiPort} within ${Math.round(timeoutMs / 1000)}s` +
    (pythonChoice ? ` (runtime: ${pythonChoice.kind}, ${pythonChoice.detail})` : '') + '.' +
    (stderrTail.length ? `\nLast output:\n${stderrTail.slice(-12).join('\n')}` : ''));
  return false;
}

/* ------------------------------------------------------------- log tailing */

function startLogTail() {
  // main.py logs to paths.data_path('bot.log'), i.e. the writable data dir —
  // in dev that is the repo, packaged it is userData. Tailing PROJECT_DIR
  // unconditionally meant a packaged build watched a file that never appears.
  const file = path.join(dataDir(), 'bot.log');
  let pos = 0;
  try { pos = fs.existsSync(file) ? fs.statSync(file).size : 0; } catch (_) { pos = 0; }
  let ino = 0;
  try { ino = fs.existsSync(file) ? Number(fs.statSync(file).ino) || 0 : 0; } catch (_) { ino = 0; }
  logTail = setInterval(() => {
    try {
      if (!fs.existsSync(file)) return;
      const st = fs.statSync(file);
      const size = st.size;
      // Log rotation resets the file; start over rather than seeking past the end.
      if (size < pos) pos = 0;
      // Rotation can also REPLACE the file with one that is already larger than
      // our offset (logging.handlers renames the old file and opens a new one).
      // A changed file index means a new file, so rewind instead of skipping
      // its first `pos` bytes. Guarded on both ids being known: exFAT reports 0.
      const nextIno = Number(st.ino) || 0;
      if (ino && nextIno && nextIno !== ino) { pos = 0; }
      if (nextIno) ino = nextIno;
      if (size === pos) return;
      const fd = fs.openSync(file, 'r');
      const len = size - pos;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      fs.closeSync(fd);
      pos = size;
      buf.toString('utf8').split(/\r?\n/).forEach((l) => { if (l.trim()) send('log', l); });
    } catch (_) {}
  }, 900);
}

/* ----------------------------------------------------------------- window */

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/**
 * A startup diagnostic: shown in the UI's log AND written to the main
 * process's own stdout.
 *
 * The renderer is not always there to receive it — the window may still be
 * loading when the port check runs, and a failure before `ready-to-show` would
 * otherwise vanish entirely. Only lifecycle lines go through here, never
 * relayed bot output, so the terminal does not become a second log tail.
 */
function note(channel, payload) {
  try {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    (channel === 'backend-error' ? console.error : console.log)(`[${channel}] ${text}`);
  } catch (_) {}
  send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1340,
    height: 880,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#0f1116',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // One app means one window. DevTools used to open detached on every dev
  // launch, which put a second window on screen beside the app. It is now
  // opt-in: `npm run dev` passes --devtools, plain `npm start` does not.
  if (process.argv.includes('--devtools')) win.webContents.openDevTools({ mode: 'detach' });
  win.on('closed', () => { win = null; });
}

/* -------------------------------------------------------------------- ipc */

ipcMain.handle('api', async (_e, { method, path: p, body }) => {
  try {
    return { ok: true, data: await apiRequest(method, p, body) };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

// Paths the user themselves chose in a native dialog during this session. Only
// these may be read back by `read-import-file` — the renderer cannot name a path
// of its own and have it opened.
const pickedPaths = new Set();
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

ipcMain.handle('pick-file', async (_e, kind) => {
  // 'accounts' accepts BOTH shapes in one dialog: the importer decides the
  // format from the file's CONTENT, so forcing the operator to pick the right
  // extension filter first would only be a way to hide their own file from them.
  const filters = kind === 'accounts'
    ? [{ name: 'Account lists', extensions: ['txt', 'json', 'csv', 'list'] },
       { name: 'All files', extensions: ['*'] }]
    // 'proxies' is the Proxies screen's import: a plain list of host:port lines,
    // which operators keep as .txt or .list about equally often.
    : kind === 'proxies'
      ? [{ name: 'Proxy lists', extensions: ['txt', 'list', 'csv'] },
         { name: 'All files', extensions: ['*'] }]
    : kind === 'json'
      ? [{ name: 'JSON', extensions: ['json'] }, { name: 'All files', extensions: ['*'] }]
      : [{ name: 'Text', extensions: ['txt'] }, { name: 'All files', extensions: ['*'] }];
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters });
  if (r.canceled || !r.filePaths.length) return null;
  const chosen = path.resolve(r.filePaths[0]);
  pickedPaths.add(chosen);
  return chosen;
});

// Import: read a file the user picked. This cannot go through the bot API — that
// endpoint deliberately accepts only four known basenames and rejects absolute
// paths, so an import of some arbitrary list file would always have failed there.
ipcMain.handle('read-import-file', async (_e, p) => {
  const target = path.resolve(String(p || ''));
  if (!pickedPaths.has(target)) throw new Error('That file was not chosen in a file dialog.');
  const st = fs.statSync(target);
  if (!st.isFile()) throw new Error('Not a file.');
  if (st.size > MAX_IMPORT_BYTES) throw new Error(`File is too large (${Math.round(st.size / 1048576)} MB).`);
  return { path: target, content: fs.readFileSync(target, 'utf8') };
});

// Export: hand the user a Save dialog. Doing this in main avoids a blob: download
// in the renderer, which the page's CSP has no reason to allow.
ipcMain.handle('save-file', async (_e, { name, content }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: String(name || 'export.txt') });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, String(content ?? ''), 'utf8');
  return r.filePath;
});

ipcMain.handle('open-external', async (_e, url) => {
  if (/^https?:\/\//i.test(String(url))) await shell.openExternal(url);
});

ipcMain.handle('paths', async () => ({
  projectDir: PROJECT_DIR,
  dataDir: dataDir(),
  isDev,
  port: apiPort || null,            // null, not a guess, before resolvePort() ran
  backend: pythonChoice ? pythonChoice.kind : (adoptedBackend ? 'adopted' : 'unknown'),
  adopted: adoptedBackend,
}));

/* ------------------------------------------------------------------- boot */

// One instance only — two copies would fight over the API port and the SQLite db.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    createWindow();
    // First-run check BEFORE the backend starts: seed missing data files, find
    // a Chromium, confirm the extensions are present. Its result feeds the
    // child's environment, so it has to happen first.
    try {
      runtimeReport = await bootstrap.ensureRuntime({
        projectDir: PROJECT_DIR,
        dataDir: dataDir(),
        resourcesDir: RES,
        isDev,
      });
      const summary = bootstrap.firstRunReport(runtimeReport);
      try { console.log(String(summary)); } catch (_) {}
      String(summary).split(/\r?\n/).forEach((l) => { if (l.trim()) send('log', l); });
      send('runtime', runtimeReport);
      if (runtimeReport && !runtimeReport.ok && runtimeReport.problems) {
        runtimeReport.problems.forEach((p) => note('backend-error', p));
      }
    } catch (e) {
      note('backend-error', `Setup check failed: ${e.message}`);
    }
    // Order matters and is load-bearing:
    //   1. ensureRuntime() seeds .env in the data dir (above)
    //   2. startApi() resolves the port from that .env and EXPORTS it to the
    //      child, so a first run cannot read one port while the backend binds
    //      another
    //   3. startLogTail() needs nothing from either, but bot.log only exists
    //      once the data dir does
    const started = await startApi();
    startLogTail();
    if (started) await waitForApi();
  });

  app.on('window-all-closed', () => { app.quit(); });

  // Idempotent on purpose: it is wired to before-quit, will-quit, process
  // 'exit', four signals and uncaughtException, several of which fire in the
  // same teardown. `apiProc` is nulled before the kill returns, so the second
  // and later calls find nothing to kill — there is no double taskkill.
  // A backend we merely adopted is never touched: it is not ours to stop.
  function shutdown() {
    const proc = apiProc;
    apiProc = null;
    quitting = true;
    if (logTail) { clearInterval(logTail); logTail = null; }
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const pid = proc.pid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        // A signal does not reliably reach a whole Python tree on Windows, so
        // kill by pid with /T. spawnSync, not spawn: inside a process 'exit'
        // handler the event loop is already done and an async spawn would
        // never run, leaving the backend orphaned — which is the very thing
        // this handler exists to prevent.
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true, timeout: 10000, stdio: 'ignore',
        });
      } else {
        proc.kill('SIGTERM');
      }
    } catch (_) {}
  }

  app.on('before-quit', shutdown);
  // before-quit does not fire when the process is killed from outside — closing
  // the terminal that ran `npm start`, Task Manager, or a crash. Without these
  // the Python backend survives as an orphan still holding the API port, and
  // the next launch finds the port taken by a process it does not own.
  app.on('will-quit', shutdown);
  process.on('exit', shutdown);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try { process.on(sig, () => { shutdown(); app.quit(); }); } catch (_) {}
  }
  process.on('uncaughtException', (err) => {
    try { send('backend-error', `Unexpected error: ${err && err.message}`); } catch (_) {}
    shutdown();
  });
}
