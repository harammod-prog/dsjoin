#!/usr/bin/env node
'use strict';
/*
 * smoke.js — dependency-free verification suite for the Bot Console desktop app.
 *
 * Plain Node, no test framework, no npm installs. Run it with:
 *
 *     node test/smoke.js              (from desktop/)
 *     node smoke.js                   (from desktop/test/)
 *
 * It never writes inside the repository: the only files it creates live in a
 * throwaway directory under os.tmpdir(), removed again on the way out.
 *
 * Exit code is 0 unless at least one check FAILs. WARN and SKIP are not
 * failures — a dev box with no Chromium installed, or with the backend not
 * running, is still a valid box.
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const vm = require('vm');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

/* ------------------------------------------------------------------ paths */

const APP_DIR = path.resolve(__dirname, '..');        // desktop/
const REPO_DIR = path.resolve(APP_DIR, '..');         // python-smart-discord/

const P = {
  pkg: path.join(APP_DIR, 'package.json'),
  main: path.join(APP_DIR, 'electron', 'main.js'),
  preload: path.join(APP_DIR, 'electron', 'preload.js'),
  bootstrap: path.join(APP_DIR, 'electron', 'bootstrap.js'),
  html: path.join(APP_DIR, 'renderer', 'index.html'),
  css: path.join(APP_DIR, 'renderer', 'styles.css'),
  appjs: path.join(APP_DIR, 'renderer', 'app.js'),
  editorjs: path.join(APP_DIR, 'renderer', 'editor.js'),
  editorcss: path.join(APP_DIR, 'renderer', 'editor.css'),
  acdjs: path.join(APP_DIR, 'renderer', 'accounts-detail.js'),
  acdcss: path.join(APP_DIR, 'renderer', 'accounts-detail.css'),
  env: path.join(REPO_DIR, '.env'),
  apiKey: path.join(REPO_DIR, 'api_key.txt'),
  // The frozen backend and the source entrypoint it replaces.
  frozen: path.join(REPO_DIR, 'dist-python', 'botapi.exe'),
  entry: path.join(REPO_DIR, '_run_api_only.py'),
};

// Must agree with api_server.py, which falls back to 8765 when
// PROGRESS_API_PORT is absent. A different guess here would make the live-API
// check report "not running" against a backend that is running fine.
const DEFAULT_PORT = 8765;

/* --------------------------------------------------------------- reporting */

const useColor = (() => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  if (process.platform === 'win32' && !process.env.WT_SESSION && !process.env.TERM) {
    // Legacy conhost may not understand ANSI; stay plain unless clearly a TTY.
    return Boolean(process.stdout.isTTY) && Boolean(process.env.ANSICON || process.env.ConEmuANSI);
  }
  return Boolean(process.stdout.isTTY);
})();

const C = (code) => (s) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : String(s));
const paint = {
  PASS: C('32'),
  FAIL: C('31;1'),
  WARN: C('33'),
  SKIP: C('90'),
  head: C('36;1'),
  dim: C('90'),
  bold: C('1'),
};

const results = [];

function record(status, name, detail) {
  results.push({ status, name, detail: detail === undefined ? '' : String(detail) });
}
const pass = (name, detail) => record('PASS', name, detail);
const fail = (name, detail) => record('FAIL', name, detail);
const warn = (name, detail) => record('WARN', name, detail);
const skip = (name, detail) => record('SKIP', name, detail);

/** Tiny assert helper: PASS when cond is truthy, FAIL otherwise. */
function check(cond, name, detail) {
  if (cond) pass(name, detail);
  else fail(name, detail || 'assertion failed');
  return Boolean(cond);
}

/** Run a thunk, turning an unexpected throw into a FAIL instead of a crash. */
async function guard(name, fn) {
  try {
    return await fn();
  } catch (e) {
    fail(name, (e && e.message) || String(e));
    return undefined;
  }
}

function rel(p) {
  const r = path.relative(APP_DIR, p);
  return r.startsWith('..') ? p : r.split(path.sep).join('/');
}

/* --------------------------------------------------------------- utilities */

function readMaybe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}

function envPort() {
  const src = readMaybe(P.env);
  if (!src) return DEFAULT_PORT;
  const m = src.match(/^\s*PROGRESS_API_PORT\s*=\s*"?(\d+)"?/m);
  return m ? parseInt(m[1], 10) : DEFAULT_PORT;
}

/** Parse a CommonJS/script source without running a line of it. */
function parsesAsScript(file) {
  const src = readMaybe(file);
  if (src === null) return { ok: false, error: 'file not readable' };
  try {
    // Wrapped the way Node wraps a CJS module, so top-level `return`,
    // `require`, `module` and friends parse exactly as they do at runtime.
    new vm.Script(
      '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n});',
      { filename: file }
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** Does this error text mean "that was ES-module syntax", rather than a real bug? */
function looksLikeModuleSyntax(msg) {
  const m = String(msg || '').toLowerCase();
  const hints = [
    'cannot use import statement',
    'unexpected token \'export\'',
    'unexpected token export',
    'unexpected token \'import\'',
    'unexpected identifier \'from\'',
    'cannot use \'import.meta\'',
    'import.meta',
    'may only be used in es modules',
    'await is only valid',
    'top-level await',
  ];
  return hints.some((h) => m.indexOf(h) !== -1);
}

/* ============================================================ 1. structure */

function checkFilesExist() {
  const expected = [
    ['package.json', P.pkg],
    ['electron/main.js', P.main],
    ['electron/preload.js', P.preload],
    ['electron/bootstrap.js', P.bootstrap],
    ['renderer/index.html', P.html],
    ['renderer/styles.css', P.css],
    ['renderer/app.js', P.appjs],
  ];
  const missing = expected.filter(([, p]) => !isFile(p)).map(([label]) => label);
  check(
    missing.length === 0,
    'expected files exist',
    missing.length ? 'missing: ' + missing.join(', ') : `${expected.length} files present`
  );
}

function checkPackageJson() {
  const raw = readMaybe(P.pkg);
  if (raw === null) { fail('package.json parses', 'file not readable'); return; }

  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (e) {
    fail('package.json parses', (e && e.message) || String(e));
    return;
  }
  pass('package.json parses', `${pkg.name || '?'}@${pkg.version || '?'}`);

  const mainRel = pkg.main;
  if (!mainRel) {
    fail('package.json main points at a real file', 'no "main" field');
  } else {
    const mainAbs = path.resolve(APP_DIR, mainRel);
    check(isFile(mainAbs), 'package.json main points at a real file', mainRel);
  }

  const extras = (pkg.build && pkg.build.extraResources) || null;
  if (!Array.isArray(extras) || extras.length === 0) {
    fail('build.extraResources present', 'build.extraResources missing or empty');
    return;
  }
  const mapped = extras.map((e) => `${e && e.from} -> ${e && e.to}`);
  // All three must be listed. Chromium is not optional: the whole point of the
  // bundle is a machine with no Chrome, and an installer missing it produces an
  // app that launches and then cannot drive a browser at all.
  const wants = [
    { from: '../dist-python', to: 'python' },
    { from: '../extensions', to: 'extensions' },
    { from: 'resources/chromium', to: 'chromium' },
  ];
  const absent = wants.filter(
    (w) => !extras.some((e) => e && e.from === w.from && e.to === w.to)
  );
  check(
    absent.length === 0,
    'build.extraResources present',
    absent.length
      ? 'missing ' + absent.map((w) => `${w.from} -> ${w.to}`).join(', ') + ' (have: ' + mapped.join(', ') + ')'
      : mapped.join(', ')
  );
}

function checkScriptSyntax() {
  for (const [label, file] of [
    ['electron/main.js', P.main],
    ['electron/preload.js', P.preload],
    ['electron/bootstrap.js', P.bootstrap],
  ]) {
    if (!isFile(file)) { fail(`${label} parses`, 'file missing'); continue; }
    const r = parsesAsScript(file);
    check(r.ok, `${label} parses`, r.ok ? 'syntax OK (not executed)' : r.error);
  }

  checkModuleSyntax();
}

/** The renderer files are ES modules, so a plain vm.Script would reject them. */
function checkModuleSyntax() {
  for (const [label, file] of [
    ['renderer/app.js parses', P.appjs],
    ['renderer/editor.js parses', P.editorjs],
    ['renderer/accounts-detail.js parses', P.acdjs],
  ]) checkOneModule(label, file);
}

function checkOneModule(label, target) {
  const src = readMaybe(target);
  if (src === null) { fail(label, 'file missing'); return; }

  // Best case: this Node was started with --experimental-vm-modules.
  if (typeof vm.SourceTextModule === 'function') {
    try {
      new vm.SourceTextModule(src, { identifier: target });
      pass(label, 'ES module syntax OK via vm.SourceTextModule (not executed)');
      return;
    } catch (e) {
      fail(label, (e && e.message) || String(e));
      return;
    }
  }

  // Next best: borrow a child Node that *does* have module parsing enabled.
  const child = spawnSync(
    process.execPath,
    [
      '--experimental-vm-modules',
      '--no-warnings',
      '-e',
      'const fs=require("fs"),vm=require("vm");' +
        'const f=process.argv[1];' +
        'if(typeof vm.SourceTextModule!=="function"){process.exit(3);}' +
        'try{new vm.SourceTextModule(fs.readFileSync(f,"utf8"),{identifier:f});}' +
        'catch(e){process.stderr.write(String(e&&e.message||e));process.exit(1);}',
      target,
    ],
    { encoding: 'utf8', timeout: 30000 }
  );
  if (!child.error && child.status === 0) {
    pass(label, 'ES module syntax OK via child vm.SourceTextModule (not executed)');
    return;
  }
  if (!child.error && child.status === 1) {
    fail(label, String(child.stderr || '').trim() || 'module parse failed');
    return;
  }

  // Fallback: parse-only via Function. ES-module-specific syntax cannot be
  // represented this way, so a module-shaped complaint is a SKIP, not a FAIL.
  try {
    new Function(src); // eslint-disable-line no-new-func
    pass(label, 'syntax OK via Function (no module parser available)');
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (looksLikeModuleSyntax(msg)) {
      skip(label, 'no ES module parser available; Function check cannot judge: ' + msg);
    } else {
      fail(label, msg);
    }
  }
}

function checkHtml() {
  const src = readMaybe(P.html);
  if (src === null) {
    fail('index.html references styles.css + app.js', 'file missing');
    fail('index.html has no external URLs', 'file missing');
    return;
  }

  const refsCss = src.indexOf('styles.css') !== -1;
  const refsApp = src.indexOf('app.js') !== -1;
  check(
    refsCss && refsApp,
    'index.html references styles.css + app.js',
    refsCss && refsApp
      ? 'both referenced'
      : `missing ${[!refsCss && 'styles.css', !refsApp && 'app.js'].filter(Boolean).join(' + ')}`
  );

  // Pull every src=/href= value and reject any that is remote. Attribute values
  // may be single- or double-quoted; unquoted attributes are not used here.
  const offenders = [];
  const attr = /\b(?:src|href|srcset|data-src|action|poster)\s*=\s*("([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = attr.exec(src)) !== null) {
    const value = (m[2] !== undefined ? m[2] : m[3]) || '';
    if (/^\s*(?:https?:)?\/\//i.test(value)) offenders.push(value.trim().slice(0, 80));
  }
  // Also catch remote URLs hiding in inline CSS url(...) or import statements.
  const inline = /url\(\s*['"]?\s*(https?:)?\/\/[^)]*\)|@import\s+['"](https?:)?\/\/[^'"]*['"]|from\s+['"](https?:)?\/\/[^'"]*['"]/gi;
  while ((m = inline.exec(src)) !== null) offenders.push(m[0].trim().slice(0, 80));

  check(
    offenders.length === 0,
    'index.html has no external URLs',
    offenders.length ? 'found: ' + offenders.slice(0, 4).join(' | ') : 'fully offline (no http(s) or protocol-relative refs)'
  );
}

/**
 * The sub-panels are only useful if they are actually reachable. Each module
 * builds its own DOM on mount, so nothing in index.html hints at whether it was
 * ever hooked up — the app would look complete with two dead tabs.
 */
function checkWiring() {
  const html = readMaybe(P.html) || '';
  const app = readMaybe(P.appjs) || '';
  const preload = readMaybe(P.preload) || '';

  const missingPanels = [
    ['panel-editor', /id="panel-editor"/],
    ['panel-fleet', /id="panel-fleet"/],
    ['editor.css link', /href="editor\.css"/],
    ['fleet nav item', /data-tab="fleet"/],
  ].filter(([, re]) => !re.test(html)).map(([n]) => n);
  check(missingPanels.length === 0, 'index.html hosts both sub-panels',
    missingPanels.length ? 'missing: ' + missingPanels.join(', ')
      : 'panel-editor + panel-fleet, editor.css, fleet nav');

  const missingWire = [
    ['imports editor.js', /import\s*\{[^}]*mountEditor[^}]*\}\s*from\s*'\.\/editor\.js'/],
    ['imports accounts-detail.js', /import\s*\{[^}]*mountAccountsDetail[^}]*\}\s*from\s*'\.\/accounts-detail\.js'/],
    ['mounts editor', /mountEditor\(\s*host\s*\)/],
    ['mounts fleet', /mountAccountsDetail\(\s*host\s*\)/],
    ['fleet tab registered', /fleet:\s*\{/],
  ].filter(([, re]) => !re.test(app)).map(([n]) => n);
  check(missingWire.length === 0, 'app.js imports and mounts both modules',
    missingWire.length ? 'missing: ' + missingWire.join(', ')
      : 'both imported, mounted and routed');

  // The editor's Import button reads a path the user picked in a native dialog.
  // That cannot go through the bot API, whose rawfile endpoint deliberately
  // accepts four basenames only — so it needs its own IPC channel.
  const editor = readMaybe(P.editorjs) || '';
  const usesChannel = /window\.api\.readImportFile\(/.test(editor);
  const bridged = /readImportFile:/.test(preload);
  const stillBroken = /rawfile\?name=['"]?\s*\+\s*encodeURIComponent\(path\)/.test(editor);
  check(usesChannel && bridged && !stillBroken,
    'editor import does not go through the allowlisted rawfile endpoint',
    stillBroken ? 'editor.js still asks the API for an absolute path'
      : (usesChannel && bridged) ? 'readImportFile exposed in preload and used by the editor'
        : `missing ${[!usesChannel && 'editor call', !bridged && 'preload bridge'].filter(Boolean).join(' + ')}`);

  const saveOk = /window\.api\.saveFile\(/.test(editor) && /saveFile:/.test(preload);
  check(saveOk, 'editor export uses a native save dialog',
    saveOk ? 'saveFile exposed in preload and used by the editor'
      : 'export still depends on a blob: download the page CSP does not allow');
}

/* ================================================ 1b. runtime resolution */

/**
 * Which backend would the app run, and does main.js decide it the same way?
 *
 * The regression this guards: pythonExe() used to return `python` on PATH as an
 * unconditional fallback, so a machine with neither a bundled exe nor a real
 * Python spawned nothing useful and the only symptom was a 45-second timeout.
 */
function checkPythonDecision() {
  const src = readMaybe(P.main) || '';

  // (a) the decision is explicit and bundled-first
  const hasResolver = /function\s+resolvePython\s*\(/.test(src);
  const bundledFirst = /resolvePython[\s\S]{0,400}?botapi\.exe/.test(src);
  const hasNone = /kind:\s*'none'/.test(src);
  const probesSystem = /function\s+findSystemPython\s*\(/.test(src) && /spawnSync\(/.test(src);
  const missing = [
    [!hasResolver, 'resolvePython()'],
    [!bundledFirst, 'bundled botapi.exe probed first'],
    [!hasNone, "a 'none' outcome"],
    [!probesSystem, 'findSystemPython() that actually executes a candidate'],
  ].filter(([bad]) => bad).map(([, n]) => n);
  check(missing.length === 0, 'main.js decides bundled-vs-system Python explicitly',
    missing.length ? 'missing: ' + missing.join(', ')
      : 'bundled exe first, probed system Python second, explicit none');

  // (b) no silent fallback to a bare `python` that may not exist
  const silent = /cmd:\s*'python'\s*,\s*args:\s*\[/.test(src);
  check(!silent, 'main.js has no silent fallback to `python` on PATH',
    silent ? 'pythonExe() still returns a bare `python` command'
      : 'a missing runtime is reported, not guessed at');

  // (c) what this machine would actually use
  const haveFrozen = isFile(P.frozen);
  const sys = findWorkingPython();
  const label = 'a backend runtime is available on this machine';
  if (haveFrozen) {
    pass(label, 'bundled: ' + rel(P.frozen));
  } else if (sys && isFile(P.entry)) {
    warn(label, `no dist-python yet — would fall back to system Python ${sys.version} ` +
      `(${sys.cmd}); an installer built now is incomplete`);
  } else {
    fail(label, 'no dist-python/botapi.exe and no working Python on PATH — ' +
      'the app would report "no Python runtime was found"');
  }

  // (d) the packaged path main.js probes has to be where extraResources puts it
  const pkg = (() => { try { return JSON.parse(readMaybe(P.pkg) || '{}'); } catch (_) { return {}; } })();
  const extras = (pkg.build && pkg.build.extraResources) || [];
  const pyTo = (extras.find((e) => e && e.from === '../dist-python') || {}).to;
  const probesResourcesPython = /path\.join\(RES,\s*'python',\s*'botapi\.exe'\)/.test(src);
  check(pyTo === 'python' && probesResourcesPython,
    'bundled backend path agrees with extraResources',
    pyTo === 'python' && probesResourcesPython
      ? "main.js probes <resources>/python/botapi.exe, extraResources maps ../dist-python -> python"
      : `extraResources puts it at "${pyTo}" but main.js probes ${probesResourcesPython ? 'resources/python' : 'something else'}`);
}

function findWorkingPython() {
  for (const c of [{ cmd: 'python', prefix: [] }, { cmd: 'python3', prefix: [] }, { cmd: 'py', prefix: ['-3'] }]) {
    try {
      const r = spawnSync(c.cmd, c.prefix.concat(['-c', 'import sys;print(sys.version.split()[0])']), {
        encoding: 'utf8', timeout: 8000, windowsHide: true,
      });
      if (r.error || r.status !== 0) continue;
      const v = String(r.stdout || '').trim().split(/\r?\n/).pop();
      if (/^\d+\.\d+/.test(v)) return { cmd: c.cmd, version: v };
    } catch (_) {}
  }
  return null;
}

/**
 * The port has exactly one owner now: main.js resolves it and exports
 * PROGRESS_API_PORT into the child's environment. Two things must stay true —
 * the fallback still matches the backend's own default (for the case where the
 * variable is somehow not inherited), and the export is actually there.
 */
function checkPortAgreement() {
  const src = readMaybe(P.main) || '';
  const entry = readMaybe(P.entry);

  const mainDefault = (() => {
    const m = src.match(/DEFAULT_API_PORT\s*=\s*(\d+)/);
    return m ? parseInt(m[1], 10) : NaN;
  })();
  if (entry === null) {
    skip('main.js default port matches the backend default', 'cannot read ' + rel(P.entry));
  } else {
    const m = entry.match(/PROGRESS_API_PORT['"]\s*,\s*['"](\d+)['"]/);
    const backendDefault = m ? parseInt(m[1], 10) : NaN;
    check(Number.isInteger(mainDefault) && mainDefault === backendDefault,
      'main.js default port matches the backend default',
      Number.isInteger(backendDefault)
        ? `main.js ${mainDefault} vs ${rel(P.entry)} ${backendDefault}`
        : 'could not find the backend default in ' + rel(P.entry));
  }

  check(Number.isInteger(mainDefault) && mainDefault === DEFAULT_PORT,
    'smoke suite probes the same default port as main.js',
    `smoke ${DEFAULT_PORT} vs main.js ${mainDefault}`);

  const exports_ = /PROGRESS_API_PORT:\s*String\(apiPort\)/.test(src);
  check(exports_, 'main.js exports the resolved port to the backend',
    exports_ ? 'PROGRESS_API_PORT is set in the child environment, so both sides cannot disagree'
      : 'the child is left to re-discover the port from .env — the race is back');

  // The seeded .env must be readable by main.js's own parser.
  const tmplPort = (() => {
    const b = readMaybe(P.bootstrap) || '';
    const m = b.match(/PROGRESS_API_PORT=(\d+)/);
    return m ? parseInt(m[1], 10) : NaN;
  })();
  const reads = /PROGRESS_API_PORT/.test(src) && /readEnvValue\(/.test(src);
  check(Number.isInteger(tmplPort) && reads,
    'the .env template main.js seeds is one main.js can parse',
    Number.isInteger(tmplPort) ? `template writes ${tmplPort}, main.js reads it via readEnvValue()`
      : 'bootstrap .env template has no PROGRESS_API_PORT line');
}

/**
 * Everything the backend writes has to land in the one writable data dir, and
 * everything main.js reads back has to come from that same dir. These drifted
 * apart once already (main.js tailed <install>/bot.log while the backend wrote
 * <userData>/bot.log, so the Logs tab was permanently empty in a packaged build).
 */
function checkDataDirAgreement() {
  const src = readMaybe(P.main) || '';
  const boot = readMaybe(P.bootstrap) || '';

  const wants = [
    ['a single dataDir() resolver', /function\s+dataDir\s*\(/],
    ['BOT_DATA_DIR set from it', /BOT_DATA_DIR\s*=\s*dataDir\(\)/],
    ['bot.log tailed from it', /path\.join\(dataDir\(\),\s*'bot\.log'\)/],
    ['.env read from it', /path\.join\(d,\s*'\.env'\)|path\.join\(dataDir\(\),\s*'\.env'\)/],
    ['api_key.txt probed in it', /path\.join\(dataDir\(\),\s*'api_key\.txt'\)/],
  ].filter(([, re]) => !re.test(src)).map(([n]) => n);
  check(wants.length === 0, 'main.js reads and writes one data directory',
    wants.length ? 'missing: ' + wants.join(', ')
      : 'dataDir() drives BOT_DATA_DIR, bot.log, .env and api_key.txt');

  const seeded = /ensureDataFiles\(dataDir\)/.test(boot);
  const probed = /function\s+isWritableDir\s*\(/.test(boot);
  check(seeded && probed, 'bootstrap seeds the data directory and proves it is writable',
    seeded && probed ? 'ensureDataFiles(dataDir) plus a real write probe'
      : `missing ${[!seeded && 'seed into dataDir', !probed && 'writability probe'].filter(Boolean).join(' + ')}`);
}

/** An occupied port must be diagnosed, not driven blind. */
function checkPortOwnership() {
  const src = readMaybe(P.main) || '';
  const wants = [
    ['classifyPort()', /function\s+classifyPort\s*\(/],
    ['a foreign listener is refused', /state\s*===\s*'foreign'/],
    ['an existing backend is adopted deliberately', /adoptedBackend\s*=\s*true/],
    ['adoption is not killed on quit', /const proc = apiProc;/],
    ['the kill is synchronous', /spawnSync\('taskkill'/],
  ].filter(([, re]) => !re.test(src)).map(([n]) => n);
  check(wants.length === 0, 'main.js checks who owns the port before starting',
    wants.length ? 'missing: ' + wants.join(', ')
      : 'free/ours/foreign are told apart; only a child we spawned is killed');

  const tail = /stderrTail/.test(src) && /Last output:/.test(src);
  check(tail, 'a non-zero backend exit reports its stderr tail',
    tail ? 'the last stderr lines accompany the exit code'
      : 'only the exit code is surfaced — a PyInstaller import error stays invisible');
}

/* =========================================================== 2. bootstrap */

const BOOTSTRAP_FNS = ['ensureRuntime', 'findChromium', 'ensureDataFiles', 'firstRunReport'];

function loadBootstrap() {
  if (!isFile(P.bootstrap)) {
    fail('bootstrap.js exports ' + BOOTSTRAP_FNS.join('/'), 'file missing');
    return null;
  }
  let mod;
  try {
    mod = require(P.bootstrap);
  } catch (e) {
    fail(
      'bootstrap.js exports ' + BOOTSTRAP_FNS.join('/'),
      'require() threw: ' + ((e && e.message) || String(e))
    );
    return null;
  }
  const missing = BOOTSTRAP_FNS.filter((n) => typeof (mod || {})[n] !== 'function');
  check(
    missing.length === 0,
    'bootstrap.js exports ' + BOOTSTRAP_FNS.join('/'),
    missing.length ? 'not functions: ' + missing.join(', ') : 'all four are functions'
  );
  return mod || null;
}

const DATA_FILES = ['accounts.json', '.env', 'servers.txt', 'ips.txt', 'keys.txt'];

async function checkEnsureDataFiles(boot) {
  const label = 'ensureDataFiles creates seed files (temp dir)';
  const idemLabel = 'ensureDataFiles is idempotent (does not clobber)';

  if (!boot || typeof boot.ensureDataFiles !== 'function') {
    skip(label, 'bootstrap.ensureDataFiles unavailable');
    skip(idemLabel, 'bootstrap.ensureDataFiles unavailable');
    return;
  }

  let tmp = null;
  try {
    // Deliberately a scratch directory: this check must never write to the repo.
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botconsole-smoke-'));

    await boot.ensureDataFiles(tmp);

    const missing = DATA_FILES.filter((f) => !isFile(path.join(tmp, f)));
    if (missing.length) {
      fail(label, 'not created: ' + missing.join(', ') + ' (in ' + tmp + ')');
      skip(idemLabel, 'seed files were not created');
      return;
    }
    pass(label, DATA_FILES.join(', '));

    // accounts.json must be a usable empty list, not just a touched file.
    const accPath = path.join(tmp, 'accounts.json');
    let acc;
    try {
      acc = JSON.parse(fs.readFileSync(accPath, 'utf8'));
    } catch (e) {
      fail('accounts.json seeds as []', 'does not parse: ' + ((e && e.message) || String(e)));
      acc = undefined;
    }
    if (acc !== undefined) {
      check(
        Array.isArray(acc) && acc.length === 0,
        'accounts.json seeds as []',
        Array.isArray(acc) ? `array of length ${acc.length}` : 'not an array: ' + typeof acc
      );
    }

    // Second call must leave edited content alone.
    const sentinelAcc = JSON.stringify([{ smoke: 'sentinel' }]);
    const sentinelTxt = 'smoke-sentinel-line\n';
    fs.writeFileSync(accPath, sentinelAcc, 'utf8');
    fs.writeFileSync(path.join(tmp, 'servers.txt'), sentinelTxt, 'utf8');

    await boot.ensureDataFiles(tmp);

    const accAfter = readMaybe(accPath);
    const srvAfter = readMaybe(path.join(tmp, 'servers.txt'));
    const kept = accAfter === sentinelAcc && srvAfter === sentinelTxt;
    check(
      kept,
      idemLabel,
      kept
        ? 'edited accounts.json + servers.txt survived a second call'
        : 'overwritten: ' +
          [accAfter !== sentinelAcc && 'accounts.json', srvAfter !== sentinelTxt && 'servers.txt']
            .filter(Boolean)
            .join(', ')
    );
  } catch (e) {
    fail(label, (e && e.message) || String(e));
  } finally {
    if (tmp) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

async function checkFindChromium(boot) {
  const label = 'findChromium locates a browser';
  if (!boot || typeof boot.findChromium !== 'function') {
    skip(label, 'bootstrap.findChromium unavailable');
    return;
  }
  try {
    const found = await boot.findChromium();
    if (found && typeof found === 'object') {
      const where = found.path || found.exe || found.executable || found.browserPath || '';
      const name = found.name || found.channel || found.kind || 'chromium';
      pass(label, `${name}${where ? ' @ ' + where : ''}`);
    } else if (typeof found === 'string' && found) {
      pass(label, found);
    } else {
      // A machine with no Chrome/Edge/Chromium is a legitimate state here.
      warn(label, 'returned ' + JSON.stringify(found === undefined ? null : found) + ' — no browser on this box');
    }
  } catch (e) {
    fail(label, 'threw: ' + ((e && e.message) || String(e)));
  }
}

/* ============================================================= 3. live api */

function probePort(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (up) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) {}
      resolve(up);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function getHealth(port, token, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/health',
        method: 'GET',
        headers: Object.assign(
          { Accept: 'application/json' },
          token ? { Authorization: 'Bearer ' + token } : {}
        ),
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function checkLiveApi() {
  const label = 'GET /api/health returns 200';
  const port = envPort();

  const up = await probePort(port);
  if (!up) {
    skip(label, `nothing listening on 127.0.0.1:${port} — backend not running`);
    return;
  }

  const token = (readMaybe(P.apiKey) || '').trim();
  if (!token) warn('api_key.txt holds a bearer token', 'missing or empty: ' + rel(P.apiKey));
  else pass('api_key.txt holds a bearer token', `${token.length} chars`);

  try {
    const res = await getHealth(port, token);
    check(
      res.status === 200,
      label,
      `HTTP ${res.status} on :${port}` +
        (res.status === 200 ? '' : ' — body: ' + String(res.body).replace(/\s+/g, ' ').slice(0, 120))
    );
  } catch (e) {
    fail(label, `port ${port} accepted a connection but the request failed: ` + ((e && e.message) || String(e)));
  }

  // main.js decides "this listener is one of ours" from an unauthenticated
  // /api/health answering 401 with the API's own error body. If that ever
  // changed, an already-running backend would be misread as a foreign service
  // and the app would refuse to start for no reason.
  const own = 'an unauthenticated /api/health identifies the backend (401 unauthorized)';
  try {
    const res = await getHealth(port, '');
    check(res.status === 401 && /unauthorized/i.test(res.body), own,
      `HTTP ${res.status} — ${String(res.body).replace(/\s+/g, ' ').slice(0, 80)}`);
  } catch (e) {
    fail(own, (e && e.message) || String(e));
  }
}

/* ================================================================= output */

function printTable() {
  const nameW = Math.max(6, ...results.map((r) => r.name.length));
  const line = paint.dim('-'.repeat(6 + nameW + 3 + 2));

  console.log('');
  console.log(paint.head('  Bot Console — smoke suite'));
  console.log(paint.dim('  app:  ' + APP_DIR));
  console.log(paint.dim('  repo: ' + REPO_DIR));
  console.log(paint.dim('  node: ' + process.version + ' on ' + process.platform));
  console.log('');
  console.log(line);

  for (const r of results) {
    const tag = (paint[r.status] || ((s) => s))(r.status.padEnd(4));
    const name = r.name.padEnd(nameW);
    console.log(`  ${tag}  ${name}  ${r.detail ? paint.dim(r.detail) : ''}`.trimEnd());
  }

  console.log(line);
}

function printSummary() {
  const n = (s) => results.filter((r) => r.status === s).length;
  const counts = { PASS: n('PASS'), FAIL: n('FAIL'), WARN: n('WARN'), SKIP: n('SKIP') };
  const parts = ['PASS', 'FAIL', 'WARN', 'SKIP'].map(
    (s) => (counts[s] ? paint[s](`${counts[s]} ${s.toLowerCase()}`) : paint.dim(`0 ${s.toLowerCase()}`))
  );
  const verdict = counts.FAIL
    ? paint.FAIL('RESULT: FAIL')
    : counts.WARN
      ? paint.WARN('RESULT: PASS (with warnings)')
      : paint.PASS('RESULT: PASS');

  console.log(`  ${results.length} checks: ` + parts.join(paint.dim(' · ')));
  console.log(`  ${verdict}`);
  console.log('');
  return counts.FAIL;
}

/* =================================================================== main */

async function main() {
  await guard('structural checks', async () => {
    checkFilesExist();
    checkPackageJson();
    checkScriptSyntax();
    checkHtml();
    checkWiring();
    checkPythonDecision();
    checkPortAgreement();
    checkDataDirAgreement();
    checkPortOwnership();
  });

  const boot = await guard('bootstrap load', async () => loadBootstrap());
  await checkEnsureDataFiles(boot);
  await checkFindChromium(boot);
  await checkLiveApi();

  printTable();
  const failures = printSummary();
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((e) => {
  console.error('\n  smoke.js crashed: ' + ((e && e.stack) || e) + '\n');
  process.exitCode = 1;
});
