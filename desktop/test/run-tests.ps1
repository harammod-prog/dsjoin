<#
.SYNOPSIS
    Verification runner for the Bot Console desktop app.

.DESCRIPTION
    Stage 1  node test/smoke.js      - static, structural and behavioural checks.
    Stage 2  npx electron --version  - confirms Electron actually resolves,
                                       skipped when npm or node_modules is absent.

    Exit code: 0 only when every stage that ran succeeded.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\test\run-tests.ps1
#>

[CmdletBinding()]
param(
    # Skip the Electron resolution stage even when it could run.
    [switch]$SkipElectron
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$TestDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir  = Split-Path -Parent $TestDir
$SmokeJs = Join-Path $TestDir 'smoke.js'
$NodeMod = Join-Path $AppDir 'node_modules'

function Write-Head($text) {
    Write-Host ''
    Write-Host ('=' * 64) -ForegroundColor DarkGray
    Write-Host "  $text" -ForegroundColor Cyan
    Write-Host ('=' * 64) -ForegroundColor DarkGray
}

function Test-Tool($name) {
    try {
        $null = Get-Command $name -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

# Stage results: @{ Name; Status; Detail }
$stages = New-Object System.Collections.ArrayList

function Add-Stage($name, $status, $detail) {
    $null = $stages.Add([pscustomobject]@{ Name = $name; Status = $status; Detail = $detail })
}

Write-Head 'Bot Console verification'
Write-Host "  app dir : $AppDir"
Write-Host "  test dir: $TestDir"

# --------------------------------------------------------------- stage 1
Write-Head 'Stage 1/2 - smoke.js'

if (-not (Test-Tool 'node')) {
    Write-Host '  node is not on PATH - cannot run the suite.' -ForegroundColor Red
    Add-Stage 'smoke.js' 'FAIL' 'node not found on PATH'
    $smokeExit = 127
} elseif (-not (Test-Path -LiteralPath $SmokeJs)) {
    Write-Host "  missing: $SmokeJs" -ForegroundColor Red
    Add-Stage 'smoke.js' 'FAIL' 'smoke.js not found'
    $smokeExit = 1
} else {
    $nodeVersion = (& node --version)
    Write-Host "  node $nodeVersion"
    Write-Host ''

    # Run from the app dir so relative paths inside the suite behave the same
    # way they do for the app itself.
    Push-Location $AppDir
    try {
        & node $SmokeJs
        $smokeExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    if ($smokeExit -eq 0) {
        Add-Stage 'smoke.js' 'PASS' 'all checks passed (warnings/skips allowed)'
    } else {
        Add-Stage 'smoke.js' 'FAIL' "exit code $smokeExit"
    }
}

# --------------------------------------------------------------- stage 2
Write-Head 'Stage 2/2 - Electron resolves'

$electronExit = 0
if ($SkipElectron) {
    Write-Host '  skipped by -SkipElectron' -ForegroundColor DarkGray
    Add-Stage 'electron --version' 'SKIP' 'requested with -SkipElectron'
} elseif (-not (Test-Tool 'npm')) {
    Write-Host '  npm is not on PATH - skipping.' -ForegroundColor DarkGray
    Add-Stage 'electron --version' 'SKIP' 'npm not found on PATH'
} elseif (-not (Test-Path -LiteralPath $NodeMod)) {
    Write-Host '  node_modules is absent - run "npm install" first. Skipping.' -ForegroundColor DarkGray
    Add-Stage 'electron --version' 'SKIP' 'node_modules not installed'
} else {
    Push-Location $AppDir
    try {
        $out = & npx --no-install electron --version
        $electronExit = $LASTEXITCODE
    } catch {
        $out = $_.Exception.Message
        $electronExit = 1
    } finally {
        Pop-Location
    }

    $outText = ($out | Out-String).Trim()
    if ($electronExit -eq 0 -and $outText) {
        Write-Host "  electron $outText" -ForegroundColor Green
        Add-Stage 'electron --version' 'PASS' $outText
    } else {
        Write-Host "  electron did not resolve: $outText" -ForegroundColor Red
        Add-Stage 'electron --version' 'FAIL' "exit code $electronExit $outText".Trim()
    }
}

# ---------------------------------------------------------------- summary
Write-Head 'Summary'

foreach ($s in $stages) {
    $colour = switch ($s.Status) {
        'PASS' { 'Green' }
        'FAIL' { 'Red' }
        'SKIP' { 'DarkGray' }
        default { 'Yellow' }
    }
    $label = $s.Status.PadRight(4)
    Write-Host ("  {0}  {1,-20} {2}" -f $label, $s.Name, $s.Detail) -ForegroundColor $colour
}

$failed = @($stages | Where-Object { $_.Status -eq 'FAIL' })
Write-Host ''
if ($failed.Count -gt 0) {
    Write-Host "  RESULT: FAIL ($($failed.Count) of $($stages.Count) stages failed)" -ForegroundColor Red
    Write-Host ''
    if ($smokeExit -ne 0) { exit $smokeExit } else { exit $electronExit }
}

Write-Host "  RESULT: PASS ($($stages.Count) stages)" -ForegroundColor Green
Write-Host '  Automated checks only - see CHECKLIST.md for the manual QA pass.' -ForegroundColor DarkGray
Write-Host ''
exit 0
