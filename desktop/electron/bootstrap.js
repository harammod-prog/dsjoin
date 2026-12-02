'use strict';

/**
 * bootstrap.js - first-run setup for the Electron MAIN process.
 *
 * Goal: a user installs the app on a clean Windows PC, launches it, and
 * everything the Python side needs is already in place:
 *   - a Chromium/Chrome binary that can be driven over CDP
 *   - the runtime data files (accounts.json, servers.txt, ips.txt, keys.txt, .env)
 *   - the unpacked browser extensions (nopecha, bomba-rejoin)
 *
 * Nothing here is allowed to throw: every function collects its failures into
 * the returned report so the UI can show actionable problems instead of the
 * app dying on startup.
 *
 * Node builtins only (fs, path, os) - no npm dependencies.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function existsFile(p) {
  try {
    return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

function existsDir(p) {
  try {
    return !!p && fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

function listDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (_) {
    return [];
  }
}

/**
 * Never infer writability from the path — probe it, the way paths.py does on
 * the Python side. Creates the directory first: on a clean machine the per-user
 * data folder does not exist yet, and "missing" is not "read-only".
 */
function isWritableDir(dir) {
  if (!dir) return false;
  try {
    if (!existsDir(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    return false;
  }
  const probe = path.join(dir, '.wtest-' + process.pid + '-' + Date.now());
  try {
    fs.writeFileSync(probe, '');
  } catch (_) {
    return false;
  }
  try { fs.unlinkSync(probe); } catch (_) {}
  return true;
}

function env(name) {
  const v = process.env[name];
  return v && v.trim() ? v : null;
}

// ---------------------------------------------------------------------------
// 1. findChromium
// ---------------------------------------------------------------------------

/**
 * Locate a Chromium-family binary we can drive over CDP.
 *
 * Priority: bundled -> Playwright download -> installed Chrome -> Edge.
 *
 * NOTE on extensions: `supportsExtensions` is reported as true for every
 * source, but Chrome/Chromium 137+ silently IGNORES the `--load-extension`
 * command-line switch. The app therefore does not rely on that flag at all -
 * it launches the browser with `--enable-unsafe-extension-debugging` and loads
 * the unpacked extensions through the CDP `Extensions.loadUnpacked` method,
 * which still works on current builds (including Edge).
 *
 * @param {string} resourcesDir  process.resourcesPath (packaged) or the repo root (dev)
 * @param {boolean} isDev
 * @returns {{path:string, source:'bundled'|'playwright'|'chrome'|'edge', supportsExtensions:boolean}|null}
 */
function findChromium(resourcesDir, isDev) {
  try {
    const hit = (p, source) => ({
      path: p,
      source,
      supportsExtensions: true, // see the Chrome 137+ note above
    });

    // (a) a browser shipped inside the app's resources
    //
    // Packaged: electron-builder copies desktop/resources/chromium to
    //   <resourcesPath>/chromium  (see "extraResources" in package.json),
    //   so resourcesDir + 'chromium' is the hit.
    // Dev: resourcesDir is the repo root, and the staged build lives at
    //   <repo>/desktop/resources/chromium, so that path is probed too.
    // The executable's name and depth differ by platform: Windows has a bare
    // chrome.exe at the root of the folder, macOS ships an .app bundle whose
    // binary sits four levels down and has spaces in its name. Chrome for
    // Testing is what desktop/build/fetch-chromium.mjs stages, so both shapes
    // are probed — plus plain "chrome" for a Linux build.
    const BUNDLED_EXE_NAMES = process.platform === 'darwin'
      ? [path.join('Google Chrome for Testing.app', 'Contents', 'MacOS',
                   'Google Chrome for Testing'),
         path.join('Chromium.app', 'Contents', 'MacOS', 'Chromium')]
      : process.platform === 'win32'
        ? ['chrome.exe']
        : ['chrome'];
    const bundledRoots = [];
    if (resourcesDir) {
      bundledRoots.push(path.join(resourcesDir, 'chromium'));
      bundledRoots.push(path.join(resourcesDir, 'desktop', 'resources', 'chromium'));
    }
    // last resort: relative to this file (desktop/electron/bootstrap.js)
    bundledRoots.push(path.join(__dirname, '..', 'resources', 'chromium'));
    const bundledCandidates = [];
    for (const root of bundledRoots) {
      for (const name of BUNDLED_EXE_NAMES) bundledCandidates.push(path.join(root, name));
    }
    for (const c of bundledCandidates) {
      if (existsFile(c)) return hit(c, 'bundled');
    }

    // (b) Playwright's downloaded browsers
    const playwright = findPlaywrightChromium();
    if (playwright) return hit(playwright, 'playwright');

    // (c) an installed browser. macOS keeps these in /Applications (or the
    // user's own ~/Applications), with the binary inside the .app bundle.
    if (process.platform === 'darwin') {
      const home = os.homedir();
      const macApps = [
        ['Google Chrome.app', 'Google Chrome'],
        ['Google Chrome Beta.app', 'Google Chrome Beta'],
        ['Chromium.app', 'Chromium'],
        ['Brave Browser.app', 'Brave Browser'],
        ['Microsoft Edge.app', 'Microsoft Edge'],
      ];
      for (const base of ['/Applications', path.join(home, 'Applications')]) {
        for (const [app, bin] of macApps) {
          const c = path.join(base, app, 'Contents', 'MacOS', bin);
          if (existsFile(c)) return hit(c, 'chrome');
        }
      }
      return null;      // nothing installed and nothing bundled
    }

    // (c) an installed Google Chrome
    const localAppData = env('LOCALAPPDATA') || path.join(os.homedir(), 'AppData', 'Local');
    const chromeCandidates = [
      env('ProgramFiles') && path.join(env('ProgramFiles'), 'Google', 'Chrome', 'Application', 'chrome.exe'),
      env('ProgramFiles(x86)') && path.join(env('ProgramFiles(x86)'), 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      // common hardcoded fallbacks in case the env vars are missing
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ].filter(Boolean);
    for (const c of chromeCandidates) {
      if (existsFile(c)) return hit(c, 'chrome');
    }

    // (d) Microsoft Edge - last resort, it is Chromium too and speaks CDP
    const edgeCandidates = [
      env('ProgramFiles(x86)') && path.join(env('ProgramFiles(x86)'), 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      env('ProgramFiles') && path.join(env('ProgramFiles'), 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter(Boolean);
    for (const c of edgeCandidates) {
      if (existsFile(c)) return hit(c, 'edge');
    }

    return null;
  } catch (_) {
    // never throw out of here - a missing browser is a reportable problem,
    // not a crash
    return null;
  }
}

/**
 * Scan %LOCALAPPDATA%\ms-playwright for chromium-<revision> folders.
 *
 * Why the manual scan + numeric sort instead of taking the first match:
 * several revisions usually coexist and we want the newest. Plain string
 * sorting is wrong ("chromium-1091" > "chromium-999" lexicographically is
 * false), so the trailing digits are compared numerically. And because an
 * interrupted download leaves the revision folder in place WITHOUT a
 * chrome.exe inside, we walk the sorted list and keep descending until we
 * find a revision that really has the executable.
 */
function findPlaywrightChromium() {
  try {
    const localAppData = env('LOCALAPPDATA') || path.join(os.homedir(), 'AppData', 'Local');
    const roots = [];
    if (env('PLAYWRIGHT_BROWSERS_PATH')) roots.push(env('PLAYWRIGHT_BROWSERS_PATH'));
    // Playwright's cache location is per-platform. Only the Windows path was
    // listed here, so on macOS this fallback searched
    // ~/AppData/Local/ms-playwright — a directory that cannot exist there — and
    // always returned null, silently removing a browser the user may well have.
    if (process.platform === 'darwin') {
      roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
    } else if (process.platform === 'linux') {
      roots.push(path.join(os.homedir(), '.cache', 'ms-playwright'));
    }
    roots.push(path.join(localAppData, 'ms-playwright'));

    for (const root of roots) {
      if (!existsDir(root)) continue;

      const revisions = listDirs(root)
        .filter((name) => /^chromium(_headless_shell)?-\d+$/i.test(name))
        .map((name) => ({ name, rev: parseInt(String(name).replace(/^\D+/, ''), 10) || 0 }))
        // prefer the full chromium build over the headless shell, then the
        // highest revision number
        .sort((a, b) => {
          const aShell = /headless/i.test(a.name) ? 1 : 0;
          const bShell = /headless/i.test(b.name) ? 1 : 0;
          if (aShell !== bShell) return aShell - bShell;
          return b.rev - a.rev;
        });

      // The binary's name and depth inside a revision folder differ per
      // platform: Windows has chrome-win64/chrome.exe, macOS ships an .app
      // bundle (chrome-mac/Chromium.app/Contents/MacOS/Chromium), Linux has
      // chrome-linux/chrome. Only the Windows shape was checked.
      const RELS = process.platform === 'darwin'
        ? [path.join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
           path.join('chrome-mac', 'Google Chrome for Testing.app', 'Contents',
                     'MacOS', 'Google Chrome for Testing')]
        : process.platform === 'linux'
          ? [path.join('chrome-linux', 'chrome'),
             path.join('chrome-linux', 'headless_shell')]
          : [path.join('chrome-win64', 'chrome.exe'),
             path.join('chrome-win', 'chrome.exe')];
      for (const r of revisions) {
        for (const rel of RELS) {
          const exe = path.join(root, r.name, rel);
          if (existsFile(exe)) return exe; // first complete install wins
        }
      }
    }
    return null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 2. ensureDataFiles
// ---------------------------------------------------------------------------

const TEXT_FILE_HEADERS = {
  'servers.txt': [
    '# One Discord server invite per line (e.g. https://discord.gg/abc123 or just abc123).',
    '# Lines starting with # are ignored.',
    '',
  ].join('\r\n'),
  'ips.txt': [
    '# One proxy per line: host:port or host:port:user:pass',
    '# Optionally prefix with a scheme: http://, socks5://',
    '# Lines starting with # are ignored.',
    '',
  ].join('\r\n'),
  'keys.txt': [
    '# One license/API key per line, used round-robin.',
    '# Lines starting with # are ignored.',
    '',
  ].join('\r\n'),
};

// .env template. Keys are intentionally EMPTY - we never write real secrets,
// and an existing .env is never touched (see ensureDataFiles).
const ENV_TEMPLATE = [
  '# Environment configuration. Fill in the values you need and restart the app.',
  '# This file is created once, on first run, and is never overwritten.',
  '',
  '# Google Gemini API key (primary).',
  'GEMINI_API_KEY=',
  '',
  '# Google Gemini API key used when the primary one is rate limited / fails.',
  'GEMINI_API_KEY_FALLBACK=',
  '',
  '# NVIDIA NIM / build.nvidia.com API key.',
  'NVIDIA_API_KEY=',
  '',
  '# Anthropic (Claude) API key.',
  'ANTHROPIC_API_KEY=',
  '',
  '# CapSolver captcha-solving service key.',
  'CAPSOLVER_KEY=',
  '',
  '# 2Captcha captcha-solving service key.',
  'TWOCAPTCHA_KEY=',
  '',
  '# Anti-Captcha captcha-solving service key.',
  'ANTICAPTCHA_KEY=',
  '',
  '# NopeCHA API key (also used by the bundled NopeCHA extension).',
  'NOPECHA_API_KEY=',
  '',
  '# Access code for the Bomba rejoin service.',
  'BOMBA_ACCESS_CODE=',
  '',
  '# Credentials for the proxy used while solving captchas (optional).',
  'CAPTCHA_PROXY_LOGIN=',
  'CAPTCHA_PROXY_PASSWORD=',
  '',
  '# Local progress API the desktop UI talks to.',
  'PROGRESS_API_HOST=127.0.0.1',
  'PROGRESS_API_PORT=30120',
  '',
  '# Set to 1 to route browser traffic through CloakBrowser.',
  'USE_CLOAKBROWSER=0',
  '',
].join('\r\n');

/**
 * Create any missing runtime files in projectDir. Existing files are left
 * completely alone - a user's accounts.json / .env must never be clobbered by
 * a restart or an app update.
 *
 * @param {string} projectDir
 * @returns {{created: string[], errors: string[]}}
 */
function ensureDataFiles(projectDir) {
  const created = [];
  const errors = [];

  if (!projectDir) {
    errors.push('ensureDataFiles: no project directory was given.');
    return { created, errors };
  }

  const write = (name, content) => {
    const target = path.join(projectDir, name);
    try {
      if (fs.existsSync(target)) return; // never overwrite
      fs.writeFileSync(target, content, 'utf8');
      created.push(name);
    } catch (e) {
      errors.push(`Could not create ${name}: ${(e && e.message) || e}`);
    }
  };

  try {
    if (!existsDir(projectDir)) fs.mkdirSync(projectDir, { recursive: true });
  } catch (e) {
    errors.push(`Could not create data directory ${projectDir}: ${(e && e.message) || e}`);
    return { created, errors };
  }

  // accounts.json must be valid JSON from the very first read
  write('accounts.json', '[]\r\n');

  for (const name of Object.keys(TEXT_FILE_HEADERS)) {
    write(name, TEXT_FILE_HEADERS[name]);
  }

  // .env: template with empty values only, and only when absent.
  write('.env', ENV_TEMPLATE);

  return { created, errors };
}

// ---------------------------------------------------------------------------
// 3. ensureRuntime
// ---------------------------------------------------------------------------

const REQUIRED_EXTENSIONS = ['nopecha', 'bomba-rejoin'];

function checkExtensions(projectDir, resourcesDir, isDev) {
  const dir = isDev
    ? path.join(projectDir || '', 'extensions')
    : path.join(resourcesDir || '', 'extensions');

  const found = [];
  const missing = [];

  for (const name of REQUIRED_EXTENSIONS) {
    const manifest = path.join(dir, name, 'manifest.json');
    if (existsFile(manifest)) found.push(name);
    else missing.push(name);
  }

  return { ok: missing.length === 0, found, missing, dir };
}

/**
 * Full first-run check. Resolves (never rejects) with the report.
 *
 * @param {{projectDir:string, resourcesDir:string, isDev:boolean}} opts
 */
async function ensureRuntime(opts) {
  const o = opts || {};
  const projectDir = o.projectDir || process.cwd();
  // The seeds must land where the BACKEND reads them. api_store.BASE_DIR is
  // paths.DATA_DIR, which honours BOT_DATA_DIR — the value main.js passes here
  // as dataDir. Seeding projectDir instead put accounts.json/.env next to the
  // frozen exe, where nothing reads them, and failed outright when that folder
  // is read-only (an install under Program Files). In dev the two are the same
  // directory, so dev behaviour is unchanged.
  const dataDir = o.dataDir || projectDir;
  const resourcesDir = o.resourcesDir || projectDir;
  const isDev = !!o.isDev;

  const problems = [];
  let dataFiles = { created: [], errors: [] };
  let chromium = null;
  let writable = false;
  let extensions = { ok: false, found: [], missing: REQUIRED_EXTENSIONS.slice(), dir: '' };

  try {
    writable = isWritableDir(dataDir);
    if (!writable) {
      problems.push(
        `The data folder ${dataDir} is not writable, so settings, the database and logs ` +
        'cannot be saved. Reinstall to a folder you own, or run the app as the user that owns it.'
      );
    }
    dataFiles = ensureDataFiles(dataDir);
    for (const err of dataFiles.errors) problems.push(err);
  } catch (e) {
    problems.push(`Data file setup failed: ${(e && e.message) || e}`);
  }

  try {
    chromium = findChromium(resourcesDir, isDev);
    if (!chromium) {
      problems.push(
        'No Chromium found. Install Google Chrome, or run: npx playwright install chromium'
      );
    } else if (chromium.source === 'edge') {
      problems.push(
        'Only Microsoft Edge was found. It will work, but Google Chrome is recommended - install it from https://www.google.com/chrome/'
      );
    }
  } catch (e) {
    problems.push(`Browser detection failed: ${(e && e.message) || e}`);
  }

  try {
    extensions = checkExtensions(projectDir, resourcesDir, isDev);
    if (!extensions.ok) {
      problems.push(
        `Missing browser extension(s): ${extensions.missing.join(', ')}. ` +
          `Expected each one as a folder with a manifest.json inside ${extensions.dir}. ` +
          'Reinstall the app, or copy the extensions folder from the project into that path.'
      );
    }
  } catch (e) {
    problems.push(`Extension check failed: ${(e && e.message) || e}`);
  }

  const ok = !!chromium && extensions.ok && dataFiles.errors.length === 0 && writable;

  return {
    ok,
    chromium,
    extensions,
    dataFiles,
    problems,
    // handy extras for logging; harmless for callers that ignore them
    projectDir,
    dataDir,
    dataDirWritable: writable,
    resourcesDir,
    isDev,
  };
}

// ---------------------------------------------------------------------------
// 4. firstRunReport
// ---------------------------------------------------------------------------

/**
 * Render a report from ensureRuntime() as a short multi-line string for the
 * UI or the log.
 *
 * @param {object} report
 * @returns {string}
 */
function firstRunReport(report) {
  try {
    const r = report || {};
    const lines = [];

    lines.push(r.ok ? 'Setup check: OK' : 'Setup check: action needed');

    if (r.dataDir) {
      lines.push(`Data folder: ${r.dataDir}${r.dataDirWritable === false ? ' (NOT writable)' : ''}`);
    }

    if (r.chromium && r.chromium.path) {
      lines.push(`Browser: ${r.chromium.source} - ${r.chromium.path}`);
    } else {
      lines.push('Browser: not found');
    }

    const ext = r.extensions || {};
    const extFound = (ext.found || []).join(', ') || 'none';
    lines.push(`Extensions: ${extFound}${(ext.missing || []).length ? ` (missing: ${ext.missing.join(', ')})` : ''}`);
    if (ext.dir) lines.push(`Extensions folder: ${ext.dir}`);

    const df = r.dataFiles || {};
    if ((df.created || []).length) {
      lines.push(`Created data files: ${df.created.join(', ')}`);
    } else {
      lines.push('Data files: already present');
    }

    if ((r.problems || []).length) {
      lines.push('');
      lines.push('Problems:');
      for (const p of r.problems) lines.push(`  - ${p}`);
    }

    return lines.join('\n');
  } catch (e) {
    return `Setup check: report could not be rendered (${(e && e.message) || e})`;
  }
}

module.exports = {
  ensureRuntime, findChromium, ensureDataFiles, firstRunReport, isWritableDir,
};
