<#
.SYNOPSIS
    Freezes the Python REST control plane (_run_api_only.py) into <repo>\dist-python\botapi.exe.

.DESCRIPTION
    Runs PyInstaller against desktop\build\botapi.spec (onedir) and seeds the runtime data files
    the app expects next to the exe. Never copies real credentials: only placeholders are created,
    and only when the file does not already exist.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File desktop\build\build-python.ps1

.NOTES
    Produces: <repo>\dist-python\botapi.exe  (+ _internal\)
    Electron picks this folder up via the "../dist-python" extraResources entry in package.json.
#>

[CmdletBinding()]
param(
    # Python interpreter to build with. Must be the SAME 64-bit interpreter that has the app's
    # dependencies installed (patchright, google-genai, hcaptcha-challenger, ...).
    [string]$Python = 'python',

    # Skip the PyInstaller run and only (re)seed the runtime data files beside an existing exe.
    [switch]$DataOnly
)

$ErrorActionPreference = 'Stop'

# ── Paths ────────────────────────────────────────────────────────────────────────────────
$BuildDir = Split-Path -Parent $MyInvocation.MyCommand.Path          # <repo>\desktop\build
$RepoRoot = (Resolve-Path (Join-Path $BuildDir '..\..')).Path        # <repo>
$SpecFile = Join-Path $BuildDir 'botapi.spec'
$WorkPath = Join-Path $BuildDir '_work'
$DistRoot = $RepoRoot                                               # COLLECT name = dist-python
$OutDir   = Join-Path $RepoRoot 'dist-python'
$OutExe   = Join-Path $OutDir 'botapi.exe'

$script:Problems = @()
$script:Notes    = @()

function Write-Step  ([string]$m) { Write-Host ''; Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Ok    ([string]$m) { Write-Host "    [ok]   $m" -ForegroundColor Green }
function Write-Warn2 ([string]$m) { Write-Host "    [warn] $m" -ForegroundColor Yellow; $script:Notes += $m }
function Write-Bad   ([string]$m) { Write-Host "    [FAIL] $m" -ForegroundColor Red;    $script:Problems += $m }

Write-Host '--------------------------------------------------------------'
Write-Host ' botapi.exe  -  PyInstaller onedir build'
Write-Host " repo root : $RepoRoot"
Write-Host " spec      : $SpecFile"
Write-Host " output    : $OutExe"
Write-Host '--------------------------------------------------------------'

# ── 1. Sanity: spec + entry point ────────────────────────────────────────────────────────
Write-Step 'Checking inputs'
if (-not (Test-Path -LiteralPath $SpecFile)) { throw "Spec file not found: $SpecFile" }
Write-Ok "spec found"

$Entry = Join-Path $RepoRoot '_run_api_only.py'
if (-not (Test-Path -LiteralPath $Entry)) { throw "Entry point not found: $Entry" }
Write-Ok "entry point _run_api_only.py found"

# ── 2. Python ────────────────────────────────────────────────────────────────────────────
Write-Step 'Checking Python'
$PyVersion = $null
try { $PyVersion = & $Python --version } catch { $PyVersion = $null }
if (-not $PyVersion -or $LASTEXITCODE -ne 0) {
    throw "Python not found or not runnable as '$Python'. Install Python 3.10+ (64-bit) or pass -Python <path to python.exe>."
}
Write-Ok "$($PyVersion -join ' ')"

$Arch = & $Python -c "import struct,sys; sys.stdout.write(str(struct.calcsize('P')*8))"
if ($Arch -ne '64') { Write-Warn2 "Interpreter is $Arch-bit; the Electron app ships a 64-bit build. Use a 64-bit Python." }

# ── 3. PyInstaller (install if missing) ──────────────────────────────────────────────────
Write-Step 'Checking PyInstaller'
$PiVersion = $null
try { $PiVersion = & $Python -m PyInstaller --version } catch { $PiVersion = $null }
if (-not $PiVersion -or $LASTEXITCODE -ne 0) {
    Write-Warn2 'PyInstaller missing - installing it now (pip install pyinstaller)'
    & $Python -m pip install --upgrade pyinstaller
    if ($LASTEXITCODE -ne 0) { throw "pip install pyinstaller failed (exit $LASTEXITCODE)." }
    $PiVersion = & $Python -m PyInstaller --version
    if ($LASTEXITCODE -ne 0) { throw 'PyInstaller still not runnable after install.' }
}
Write-Ok "PyInstaller $($PiVersion -join ' ')"

# ── 4. Dependency pre-flight (warn only - the spec degrades gracefully) ──────────────────
Write-Step 'Checking app dependencies in the build interpreter'
$Required = @(
    @{ Import = 'aiohttp';              Pip = 'aiohttp' },
    @{ Import = 'websockets';           Pip = 'websockets' },
    @{ Import = 'dotenv';               Pip = 'python-dotenv' },
    @{ Import = 'PIL';                  Pip = 'pillow' },
    @{ Import = 'certifi';              Pip = 'certifi' },
    @{ Import = 'google.genai';         Pip = 'google-genai' },
    @{ Import = 'anthropic';            Pip = 'anthropic' },
    @{ Import = 'tenacity';             Pip = 'tenacity' },
    @{ Import = 'hcaptcha_challenger';  Pip = 'hcaptcha-challenger' }
)
foreach ($dep in $Required) {
    & $Python -c "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('$($dep.Import)') else 1)" 2>$null
    if ($LASTEXITCODE -eq 0) { Write-Ok "$($dep.Import)" }
    else { Write-Warn2 "$($dep.Import) NOT installed - the frozen exe will fail on import. pip install $($dep.Pip)" }
}

# patchright OR playwright must be present, and its node driver must be installed.
$BrowserPkg = $null
foreach ($cand in @('patchright', 'playwright')) {
    & $Python -c "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('$cand') else 1)" 2>$null
    if ($LASTEXITCODE -eq 0) { $BrowserPkg = $cand; break }
}
if (-not $BrowserPkg) {
    Write-Bad 'Neither patchright nor playwright is installed - the browser automation cannot be bundled. pip install patchright'
} else {
    Write-Ok "browser package: $BrowserPkg"
    $DriverCli = & $Python -c @"
import importlib.util, os, sys
s = importlib.util.find_spec('$BrowserPkg')
root = list(s.submodule_search_locations)[0]
sys.stdout.write(os.path.join(root, 'driver', 'package', 'cli.js'))
"@
    if (Test-Path -LiteralPath $DriverCli) { Write-Ok "node driver present ($DriverCli)" }
    else { Write-Bad "node driver missing - run: $Python -m $BrowserPkg install  (expected $DriverCli)" }
}

if ($script:Problems.Count -gt 0 -and -not $DataOnly) {
    Write-Host ''
    Write-Host 'Pre-flight found blocking problems; fix them and re-run. Nothing was built.' -ForegroundColor Red
    $script:Problems | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
    exit 1
}

# ── 5. Build ─────────────────────────────────────────────────────────────────────────────
if ($DataOnly) {
    Write-Step 'Skipping PyInstaller (-DataOnly)'
} else {
    Write-Step 'Running PyInstaller (onedir, --noconfirm --clean)'
    Push-Location $RepoRoot
    try {
        & $Python -m PyInstaller --noconfirm --clean `
            --distpath "$DistRoot" `
            --workpath "$WorkPath" `
            "$SpecFile"
        $piExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($piExit -ne 0) {
        Write-Host ''
        Write-Host "PyInstaller FAILED (exit $piExit). See the output above; the last 'ERROR:' line is usually the cause." -ForegroundColor Red
        exit $piExit
    }
    Write-Ok 'PyInstaller completed'
}

if (-not (Test-Path -LiteralPath $OutExe)) {
    Write-Host ''
    Write-Host "BUILD FAILED: expected exe not produced: $OutExe" -ForegroundColor Red
    exit 1
}

# ── 6. Verify the bundled driver + CA bundle landed in the output ────────────────────────
Write-Step 'Verifying bundle contents'
$Internal = Join-Path $OutDir '_internal'
$DriverOk = $false
foreach ($cand in @('patchright', 'playwright')) {
    foreach ($base in @($Internal, $OutDir)) {
        $cli = Join-Path $base "$cand\driver\package\cli.js"
        if (Test-Path -LiteralPath $cli) { Write-Ok "driver bundled: $cli"; $DriverOk = $true }
    }
}
if (-not $DriverOk) { Write-Bad 'playwright/patchright driver NOT in the output - async_playwright() will fail at runtime.' }

# The exe must be able to be BOTH processes: no args = REST API, --run-bot = the bot
# (api_store.start_bot() spawns [sys.executable, '--run-bot', ...] when frozen, because
# main.py is not a file on disk in a packaged install). `--run-bot --help` proves the bot's
# own argparse is live inside the bundle and exits without touching Discord or any account.
Write-Step 'Checking the --run-bot dispatch'
# Point the probe at a throwaway data dir so importing main.py cannot create bot.log or any
# example data file in the real per-user data directory.
$ProbeData = Join-Path ([System.IO.Path]::GetTempPath()) ("botapi-probe-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $ProbeData | Out-Null
$PrevData = $env:BOT_DATA_DIR
$env:BOT_DATA_DIR = $ProbeData
# NOTE: no `2>&1` here. In Windows PowerShell 5.1 redirecting a native exe's stderr wraps every
# line in a NativeCommandError, which $ErrorActionPreference='Stop' then turns into a thrown
# terminating error — and this exe DOES write informational lines to stderr on startup. Capture
# stdout only (argparse prints --help there) and judge the result by the exit code.
$BotHelp = & $OutExe --run-bot --help | Out-String
$BotHelpExit = $LASTEXITCODE
if ($null -eq $PrevData) { Remove-Item Env:BOT_DATA_DIR -ErrorAction SilentlyContinue } else { $env:BOT_DATA_DIR = $PrevData }
Remove-Item -LiteralPath $ProbeData -Recurse -Force -ErrorAction SilentlyContinue
if ($BotHelpExit -eq 0 -and $BotHelp -match '--no-proxies') {
    Write-Ok '--run-bot --help reached main.py argparse (--no-proxies present)'
} else {
    Write-Bad "--run-bot dispatch broken (exit $BotHelpExit). Output: $($BotHelp.Trim())"
}

$CertOk = $false
foreach ($base in @($Internal, $OutDir)) {
    $pem = Join-Path $base 'certifi\cacert.pem'
    if (Test-Path -LiteralPath $pem) { Write-Ok "CA bundle bundled: $pem"; $CertOk = $true }
}
if (-not $CertOk) { Write-Warn2 'certifi\cacert.pem not found in the output - HTTPS calls may fail with certificate errors.' }

# ── 7. Seed runtime data files next to the exe ───────────────────────────────────────────
# These live BESIDE the exe because the app reads/writes them at runtime. Real credential files
# (.env, the populated accounts.json / keys.txt / servers.txt, discord_bot.db) are NEVER copied.
Write-Step 'Seeding runtime data files beside the exe'

# .env.example: copied from the repo if one exists, otherwise generated from the variable names
# the code reads. Values are intentionally blank - the user fills them in and renames to .env.
$EnvExampleOut = Join-Path $OutDir '.env.example'
if (Test-Path -LiteralPath $EnvExampleOut) {
    Write-Ok '.env.example already present (left untouched)'
} else {
    $EnvExampleSrc = Join-Path $RepoRoot '.env.example'
    if (Test-Path -LiteralPath $EnvExampleSrc) {
        Copy-Item -LiteralPath $EnvExampleSrc -Destination $EnvExampleOut
        Write-Ok '.env.example copied from repo'
    } else {
        $template = @'
# Copy this file to ".env" (same folder as botapi.exe) and fill in your own values.
# Nothing here is secret: these are placeholders only.

# --- Local control API (the Electron shell connects to this) ---
PROGRESS_API_HOST=127.0.0.1
PROGRESS_API_PORT=8765
API_KEY=
BOMBA_ACCESS_CODE=

# --- AI providers ---
GEMINI_API_KEY=
GEMINI_PRO_API_KEY=
ANTHROPIC_API_KEY=

# --- Captcha solvers (optional) ---
TWOCAPTCHA_KEY=
ANTICAPTCHA_KEY=
CAPSOLVER_KEY=
NOPECHA_API_KEY=

# --- Browser / proxy ---
CHROME_PATH=
CHROME_PORT=
USE_CLOAKBROWSER=1
PROXY_SESSION_FORMAT=
CAPTCHA_PROXY_ADDRESS=
CAPTCHA_PROXY_PORT=
CAPTCHA_PROXY_LOGIN=
CAPTCHA_PROXY_PASSWORD=
PUTER_API_URL=
'@
        Set-Content -LiteralPath $EnvExampleOut -Value $template -Encoding utf8
        Write-Ok '.env.example generated (no repo copy existed)'
    }
}

# Empty placeholders so a first run on a clean PC does not crash on a missing file.
$Seeds = @(
    @{ Name = 'accounts.json'; Content = '[]' },
    @{ Name = 'servers.txt';   Content = ''   },
    @{ Name = 'ips.txt';       Content = ''   },
    @{ Name = 'keys.txt';      Content = ''   }
)
foreach ($seed in $Seeds) {
    $target = Join-Path $OutDir $seed.Name
    if (Test-Path -LiteralPath $target) {
        Write-Ok "$($seed.Name) already present (left untouched)"
    } else {
        # -NoNewline keeps servers.txt/ips.txt/keys.txt genuinely empty (0 bytes).
        Set-Content -LiteralPath $target -Value $seed.Content -Encoding utf8 -NoNewline
        Write-Ok "$($seed.Name) created"
    }
}

# ── 8. Summary ───────────────────────────────────────────────────────────────────────────
$SizeMb = [math]::Round(((Get-ChildItem -LiteralPath $OutDir -Recurse -File |
            Measure-Object -Property Length -Sum).Sum / 1MB), 1)

Write-Host ''
Write-Host '--------------------------------------------------------------'
if ($script:Problems.Count -eq 0) {
    Write-Host ' RESULT: PASS' -ForegroundColor Green
} else {
    Write-Host ' RESULT: FAIL' -ForegroundColor Red
}
Write-Host "  exe        : $OutExe"
Write-Host "  folder     : $OutDir"
Write-Host "  total size : $SizeMb MB"
if ($script:Notes.Count -gt 0) {
    Write-Host '  warnings   :' -ForegroundColor Yellow
    $script:Notes | ForEach-Object { Write-Host "    - $_" -ForegroundColor Yellow }
}
if ($script:Problems.Count -gt 0) {
    Write-Host '  failures   :' -ForegroundColor Red
    $script:Problems | ForEach-Object { Write-Host "    - $_" -ForegroundColor Red }
    Write-Host '--------------------------------------------------------------'
    exit 1
}
Write-Host ''
Write-Host '  Next: verify it runs standalone (see desktop\build\PACKAGING.md)'
Write-Host "    `"$OutExe`"   then open http://127.0.0.1:8765/api/health"
Write-Host '--------------------------------------------------------------'
exit 0
