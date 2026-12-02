#!/usr/bin/env node
/**
 * Fetch the bundled browser for THIS platform into desktop/resources/chromium.
 *
 * Why this exists
 * ---------------
 * The app ships its own browser so a fresh machine needs nothing installed.
 * That browser is platform-specific: the Windows build in the repo cannot run
 * on macOS, and there is no way to cross-build one. Each CI runner therefore
 * fetches the build for its OWN platform before electron-builder packages it,
 * which also keeps every artifact to a single browser instead of three.
 *
 * Source: Chrome for Testing (Google's own versioned, automation-oriented
 * builds). Verified live against the availability API:
 *   https://googlechromelabs.github.io/chrome-for-testing/
 * It publishes win64, mac-arm64 and mac-x64 from one version number, so all
 * three platforms run the SAME Chrome build — which matters, because gate
 * behaviour that depends on browser version then cannot differ between the
 * Windows and macOS builds of this app.
 *
 * Usage:
 *   node desktop/build/fetch-chromium.mjs            # current platform, Stable
 *   node desktop/build/fetch-chromium.mjs --platform mac-arm64
 *   node desktop/build/fetch-chromium.mjs --version 158.0.8127.91
 *   node desktop/build/fetch-chromium.mjs --check    # print what WOULD be done
 */

import fs from 'node:fs';
import path from 'node:path';

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEST = path.join(HERE, '..', 'resources', 'chromium');
const API = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? argv[i + 1] : null;
};
const CHECK_ONLY = argv.includes('--check');

/** Chrome for Testing's platform id for the machine we are running on. */
function hostPlatform() {
  const p = process.platform;
  const a = process.arch;
  if (p === 'win32') return a === 'ia32' ? 'win32' : 'win64';
  if (p === 'darwin') return a === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (p === 'linux') return a === 'arm64' ? 'linux-arm64' : 'linux64';
  throw new Error(`unsupported host platform: ${p}/${a}`);
}

/**
 * Where the browser executable ends up INSIDE the extracted folder.
 * macOS ships an .app bundle, so the binary is several levels down and its
 * name contains spaces — both of which the launcher has to know about.
 */
export function exeRelPath(platform) {
  if (platform.startsWith('win')) return 'chrome.exe';
  if (platform.startsWith('mac')) {
    return path.join('Google Chrome for Testing.app', 'Contents', 'MacOS',
                     'Google Chrome for Testing');
  }
  return 'chrome';
}

async function pickDownload(platform, wantVersion) {
  const res = await fetch(API, { headers: { 'User-Agent': 'fetch-chromium/1.0' } });
  if (!res.ok) throw new Error(`availability API returned ${res.status}`);
  const data = await res.json();
  const channel = data.channels?.Stable;
  if (!channel) throw new Error('no Stable channel in the availability API');
  const version = wantVersion || channel.version;
  const entry = (channel.downloads?.chrome || []).find((d) => d.platform === platform);
  if (!entry) {
    const have = (channel.downloads?.chrome || []).map((d) => d.platform).join(', ');
    throw new Error(`no build for "${platform}". Available: ${have}`);
  }
  // Honour an explicit --version by rewriting the version segment of the URL;
  // the layout is stable (…/chrome-for-testing-public/<version>/<platform>/…).
  const url = wantVersion
    ? entry.url.replace(`/${channel.version}/`, `/${wantVersion}/`)
    : entry.url;
  return { version, url };
}

function extract(zipPath, into) {
  fs.mkdirSync(into, { recursive: true });
  if (process.platform === 'win32') {
    // NOT Expand-Archive. On the GitHub windows-latest runner it fails with
    //   Cannot find an overload for "ExtractToDirectory" and the argument count: "3".
    // regardless of -Force: the runner has a newer Microsoft.PowerShell.Archive
    // module loaded under Windows PowerShell 5.1, and that version calls a
    // 3-argument ZipFile.ExtractToDirectory overload which exists only on .NET
    // Core, not the .NET Framework 5.1 runs on. It cannot be fixed by changing
    // the arguments, and it is invisible on a dev box carrying the older
    // module — this build passed locally and failed on CI for that reason.
    //
    // Call the 2-argument ZipFile overload directly. .NET Framework has it,
    // and going straight to the API skips the module whose version is the
    // problem. This is the primary path because it is the one that does not
    // depend on which tar happens to be first on PATH.
    try {
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='Stop'; ` +
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
        `[System.IO.Compression.ZipFile]::ExtractToDirectory(` +
        `'${zipPath}', '${into}')`],
        { stdio: 'inherit' });
      return;
    } catch (err) {
      console.log(`  (.NET extract failed: ${err.message.split('\n')[0]}; trying tar)`);
    }
    // Fallback: bsdtar from System32 reads zips. NOT a bare 'tar' — on a
    // machine with Git for Windows installed, C:\Program Files\Git\usr\bin\tar
    // (GNU tar) comes first on PATH and treats a "E:\..." argument as a REMOTE
    // host, failing with "tar: Cannot connect to E: resolve failed". The
    // System32 path is addressed explicitly to get bsdtar.
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows',
                             'System32', 'tar.exe');
    execFileSync(sysTar, ['-xf', zipPath, '-C', into], { stdio: 'inherit' });
  } else {
    // ditto preserves macOS bundle metadata and the executable bit; unzip does
    // not always keep the former, which can leave the .app unlaunchable.
    const tool = process.platform === 'darwin' ? 'ditto' : 'unzip';
    const args = process.platform === 'darwin'
      ? ['-x', '-k', zipPath, into]
      : ['-q', '-o', zipPath, '-d', into];
    execFileSync(tool, args, { stdio: 'inherit' });
  }
}

async function main() {
  const platform = argOf('platform') || hostPlatform();
  const wantVersion = argOf('version');
  const { version, url } = await pickDownload(platform, wantVersion);
  const exeRel = exeRelPath(platform);

  console.log(`platform : ${platform}`);
  console.log(`version  : ${version}`);
  console.log(`url      : ${url}`);
  console.log(`dest     : ${DEST}`);
  console.log(`exe      : <dest>/${exeRel}`);
  if (CHECK_ONLY) { console.log('\n--check: nothing downloaded.'); return; }

  // Stage inside the DESTINATION's own filesystem, not os.tmpdir(). On a
  // GitHub Windows runner TEMP is on C: while the workspace is on D:, and
  // fs.renameSync cannot move between devices:
  //   EXDEV: cross-device link not permitted, rename
  //   'C:\Users\RUNNER~1\AppData\Local\Temp\cft-IQjuSL\x'
  //   -> 'D:\a\dsjoin\dsjoin\desktop\resources\chromium'
  // Staging beside the destination keeps the final move on one volume, where
  // rename is also atomic and instant rather than a 300 MB copy.
  const parent = path.dirname(DEST);
  fs.mkdirSync(parent, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(parent, '.cft-'));
  const zipPath = path.join(tmpDir, 'chrome.zip');

  console.log('\ndownloading...');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
  console.log(`  ${(fs.statSync(zipPath).size / 1e6).toFixed(0)} MB`);

  console.log('extracting...');
  const stage = path.join(tmpDir, 'x');
  extract(zipPath, stage);

  // The zip holds ONE top-level folder (chrome-win64 / chrome-mac-arm64 / …).
  // Flatten it so the destination always has the browser at its root, which is
  // what the launcher's bundled-candidate paths expect on every platform.
  const entries = fs.readdirSync(stage);
  const root = entries.length === 1 ? path.join(stage, entries[0]) : stage;

  fs.rmSync(DEST, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  try {
    fs.renameSync(root, DEST);
  } catch (err) {
    // Belt and braces for the EXDEV case above. Staging beside the destination
    // should make this unreachable, but a TEMP override or a junctioned path
    // can still put the two on different volumes, and a 300 MB copy is a much
    // better outcome than a failed build.
    if (err.code !== 'EXDEV') throw err;
    console.log('  (cross-device: copying instead of renaming)');
    fs.cpSync(root, DEST, { recursive: true });
    fs.rmSync(root, { recursive: true, force: true });
  }

  const exe = path.join(DEST, exeRel);
  if (!fs.existsSync(exe)) {
    throw new Error(`extracted, but the executable is missing: ${exe}`);
  }
  if (process.platform !== 'win32') fs.chmodSync(exe, 0o755);
  fs.writeFileSync(path.join(DEST, 'CHROME_FOR_TESTING.txt'),
    `platform=${platform}\nversion=${version}\nsource=${url}\nexe=${exeRel}\n`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`\nOK  ${platform} ${version} -> ${exe}`);
}

main().catch((err) => { console.error(`\nFAILED: ${err.message}`); process.exit(1); });
