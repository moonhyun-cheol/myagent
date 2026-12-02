#requires -Version 5.1
<#
.SYNOPSIS
  Install runtime npm dependencies required by core/dist (e.g. @modelcontextprotocol/sdk).
#>
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$SkipIfExists,
  [switch]$AllowOnlineInstall,
  [int]$NpmTimeoutSec = 900
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
. (Join-Path $PSScriptRoot 'cqr-native.ps1')
. (Join-Path $PSScriptRoot 'core-npm-deps.ps1')

if (-not $AllowOnlineInstall) {
  Write-Error 'CORE_ONLINE_INSTALL_DISABLED: use the complete installer with bundled nm dependencies.'
}

# Permission preflight: a blocked node_modules (antivirus / Controlled Folder
# Access / inherited ACL) should fail fast, not stall mid-install.
if (-not (Test-CqrPathWritable (Join-Path $Root 'node_modules'))) {
  Write-Error "bootstrap-npm-deps: no write permission for '$(Join-Path $Root 'node_modules')'. Antivirus, Windows Controlled Folder Access, or inherited folder permissions are blocking create/delete. Allow this folder (or reinstall MY Agent to a per-user folder) and retry."
}

$nodeExe = Join-Path $Root 'runtime\node\node.exe'
if ($SkipIfExists -and (Test-CoreNpmDependencies -Root $Root -NodeExe $nodeExe -Quiet)) {
  Write-Host 'bootstrap-npm-deps: skipped (all core dependencies load successfully)'
  exit 0
}

$pkgJson = Join-Path $Root 'package.json'
if (-not (Test-Path -LiteralPath $pkgJson)) {
  Write-Error "bootstrap-npm-deps: package.json missing -> $pkgJson"
}

# Only the bundled runtime\node node.exe + npm-cli.js is used (Invoke-CqrNpm);
# a PC-installed Node/npm would make results differ per PC.

# Core install must be deterministic and offline-safe: only the three production
# dependencies (sdk/mammoth/pdf-parse). Playwright lives in optionalDependencies,
# and `--omit=dev` alone does NOT exclude optionalDependencies, so without
# `--omit=optional` this step pulls playwright and triggers a ~hundreds-of-MB
# browser download even when the user unchecked "Browser tools" in the installer.
# On a restricted/offline PC that download fails and aborts the whole install.
# Playwright is installed only by its dedicated bootstrap when the checklist
# selects it. Also hard-skip any stray browser download at this step.
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'

Push-Location $Root
try {
  Write-Host "bootstrap-npm-deps: installing production dependencies (bundled node=$nodeExe npm-cli)"
  $code = Invoke-CqrNpm -Root $Root -Arguments @('install', '--omit=dev', '--omit=optional') -WorkingDirectory $Root -TimeoutSec $NpmTimeoutSec
  if ($code -eq 124) {
    Write-Error "bootstrap-npm-deps: npm install timed out after ${NpmTimeoutSec}s. Check internet/proxy and retry."
  }
  if ($code -ne 0) { exit $code }

  # --omit=optional drops the prebuilt canvas binary that pdf-parse needs.
  $lockPath = Join-Path $Root 'package-lock.json'
  $canvasVersion = $null
  try { $canvasVersion = [string](([IO.File]::ReadAllText($lockPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json).packages.'node_modules/@napi-rs/canvas'.version) } catch { }
  if ($canvasVersion -and -not (Test-Path -LiteralPath (Join-Path $Root 'node_modules\@napi-rs\canvas-win32-x64-msvc\skia.win32-x64-msvc.node'))) {
    $code = Invoke-CqrNpm -Root $Root -Arguments @('install', '--no-save', "@napi-rs/canvas-win32-x64-msvc@$canvasVersion") -WorkingDirectory $Root -TimeoutSec $NpmTimeoutSec
    if ($code -ne 0) { exit $code }
  }

  Assert-CoreNpmDependencies -Root $Root -NodeExe $nodeExe
  Write-Host 'bootstrap-npm-deps OK -> all core dependencies load successfully'
  exit 0
}
finally {
  Pop-Location
}
