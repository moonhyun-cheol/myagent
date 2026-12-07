#requires -Version 5.1
<#
.SYNOPSIS
  Install portable OSS sidecars under runtime/oss-sidecars (markitdown, repomix, ast-grep).

.DESCRIPTION
  Every component is pinned in core/config/defaults/optional-runtimes.json
  (optional_runtimes[].pin) so every PC gets the same result:
    - ast-grep : pinned release zip + SHA-256 (SHA cache reuse)
    - markitdown: pinned uv + pinned python-build-standalone (both SHA-256), then
                  uv pip install --require-hashes --only-binary :all: -r
                  tools/requirements-oss-sidecars.lock.txt. PC-installed Python is never used.
    - repomix  : exact version + tools/oss-sidecars-package-lock.json, npm ci with
                  the bundled node.exe + npm-cli.js (Invoke-CqrNpm).
  Each component writes a .cqr-pin.json marker; -SkipIfExists skips a component
  only when its marker matches the current pin.
#>
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$SkipIfExists,
  [switch]$SkipAstGrep,
  [switch]$OnlyMarkitdown,
  [switch]$OnlyRepomix,
  [switch]$OnlyAstGrep,
  [int]$PipTimeoutSec = 900,
  [int]$NpmTimeoutSec = 900,
  [int]$DownloadTimeoutSec = 600
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
. (Join-Path $PSScriptRoot 'cqr-native.ps1')
if (-not (Get-Command Get-CqrPinnedArtifact -ErrorAction SilentlyContinue)) {
  # A core delta update can ship this script without the newer shared helpers.
  Write-Warning 'RUNTIME_PREREQ_MISSING:installer-helpers: tools\cqr-native.ps1 is older than this bootstrap. Run install.bat from the latest install ZIP.'
  exit 1
}
$ossRoot = Join-Path $Root 'runtime\oss-sidecars'
$venvDir = Join-Path $ossRoot 'venv'
$venvPy = Join-Path $venvDir 'Scripts\python.exe'
$markitdownExe = Join-Path $venvDir 'Scripts\markitdown.exe'
$venvMarker = Join-Path $venvDir '.cqr-pin.json'
$pythonDir = Join-Path $Root 'runtime\python'
$pythonExe = Join-Path $pythonDir 'python.exe'
$pythonMarker = Join-Path $pythonDir '.cqr-pin.json'
$uvDir = Join-Path $Root 'runtime\uv'
$uvExe = Join-Path $uvDir 'uv.exe'
$uvMarker = Join-Path $uvDir '.cqr-pin.json'
$marker = Join-Path $ossRoot '.oss-sidecars-installed'
$pkgTemplate = Join-Path $Root 'tools\oss-sidecars-package.json'
$lockTemplate = Join-Path $Root 'tools\oss-sidecars-package-lock.json'
$repomixPkg = Join-Path $ossRoot 'node_modules\repomix\package.json'
$binDir = Join-Path $ossRoot 'bin'
$sgExe = Join-Path $binDir 'ast-grep.exe'
$sgMarker = Join-Path $binDir 'ast-grep.cqr-pin.json'

$onlyCount = @($OnlyMarkitdown, $OnlyRepomix, $OnlyAstGrep).Where({ $_.IsPresent }).Count
if ($onlyCount -gt 1) {
  throw 'Only one of -OnlyMarkitdown, -OnlyRepomix, or -OnlyAstGrep may be specified.'
}
$installMarkitdown = ($onlyCount -eq 0) -or $OnlyMarkitdown
$installRepomix = ($onlyCount -eq 0) -or $OnlyRepomix
$installAstGrep = (($onlyCount -eq 0) -or $OnlyAstGrep) -and -not $SkipAstGrep

$bundleVersion = 5
New-Item -ItemType Directory -Force -Path $ossRoot | Out-Null
foreach ($legacyName in @('goose.exe', 'goose')) {
  $legacyPath = Join-Path $binDir $legacyName
  if (Test-Path -LiteralPath $legacyPath) {
    Write-Host "bootstrap-oss-sidecars: removing retired coding sidecar ($legacyName)"
    Remove-Item -LiteralPath $legacyPath -Force
  }
}
$warnings = New-Object System.Collections.Generic.List[string]

function Get-PinExpectation([object]$Pin, [string]$Id) {
  return @{ id = $Id; version = [string]$Pin.version; sha256 = ([string]$Pin.sha256).ToLowerInvariant() }
}

<#
  Extract one pinned archive into $TargetDir (replacing it) via a sibling staging
  folder, then write the pin marker. $Inner is the archive's top-level folder to
  promote (python-build-standalone ships 'python\'), or '' for a flat archive.
#>
function Install-PinnedArchiveDir {
  param([object]$Pin, [string]$Id, [string]$TargetDir, [string]$MarkerPath, [string]$Inner = '')
  $archive = Get-CqrPinnedArtifact -Url ([string]$Pin.url) -Sha256 ([string]$Pin.sha256) -FileName ([string]$Pin.file) -TimeoutSec $DownloadTimeoutSec
  $parent = Split-Path -Parent $TargetDir
  $stage = Join-Path $parent ('.stage-' + $Id + '-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
  try {
    Expand-CqrArchive -Archive $archive -Destination $stage
    $source = if ($Inner) { Join-Path $stage $Inner } else { $stage }
    if (-not (Test-Path -LiteralPath $source)) { throw "ARCHIVE_EXTRACT_FAILED: '$Inner' not found in $archive" }
    if (Test-Path -LiteralPath $TargetDir) { Remove-Item -LiteralPath $TargetDir -Recurse -Force }
    Move-Item -LiteralPath $source -Destination $TargetDir
  } finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
  }
  Write-CqrPinMarker -Path $MarkerPath -Values (Get-PinExpectation $Pin $Id)
}

# --- Python sidecar: markitdown (pinned uv + pinned Python + hash lock) ---
if ($installMarkitdown) {
  try {
    $mdPin = Get-CqrRuntimePin -Root $Root -Id 'markitdown'
    $lockPath = Join-Path $Root ([string]$mdPin.lock)
    if (-not (Test-Path -LiteralPath $lockPath)) { throw "RUNTIME_PIN_MISSING:markitdown: lock file missing ($lockPath)" }
    $lockSha = Get-CqrFileSha256 $lockPath
    $venvExpected = @{ id = 'markitdown'; version = [string]$mdPin.version; lock_sha256 = $lockSha; python = [string]$mdPin.python.version }
    if ($SkipIfExists -and (Test-Path -LiteralPath $markitdownExe) -and (Test-CqrPinMarker -Path $venvMarker -Expected $venvExpected)) {
      Write-Host "bootstrap-oss-sidecars: markitdown $($mdPin.version) skipped (pinned venv present)"
    } else {
      if (-not ((Test-Path -LiteralPath $uvExe) -and (Test-CqrPinMarker -Path $uvMarker -Expected (Get-PinExpectation $mdPin.uv 'uv')))) {
        Write-Host "bootstrap-oss-sidecars: installing pinned uv $($mdPin.uv.version)"
        Install-PinnedArchiveDir -Pin $mdPin.uv -Id 'uv' -TargetDir $uvDir -MarkerPath $uvMarker
      }
      if (-not ((Test-Path -LiteralPath $pythonExe) -and (Test-CqrPinMarker -Path $pythonMarker -Expected (Get-PinExpectation $mdPin.python 'python')))) {
        Write-Host "bootstrap-oss-sidecars: installing pinned Python $($mdPin.python.version)"
        if (Test-Path -LiteralPath $venvDir) { Remove-Item -LiteralPath $venvDir -Recurse -Force }
        Install-PinnedArchiveDir -Pin $mdPin.python -Id 'python' -TargetDir $pythonDir -MarkerPath $pythonMarker -Inner 'python'
      }
      if (-not (Test-Path -LiteralPath $uvExe)) { throw 'RUNTIME_PREREQ_MISSING:uv: runtime\uv\uv.exe missing after install' }
      if (-not (Test-Path -LiteralPath $pythonExe)) { throw 'RUNTIME_PREREQ_MISSING:python: runtime\python\python.exe missing after install' }
      # uv reads no user/system config, never downloads its own Python, and trusts the
      # Windows certificate store (company TLS inspection).
      $env:UV_NO_CONFIG = '1'
      $env:UV_PYTHON_DOWNLOADS = 'never'
      $env:UV_SYSTEM_CERTS = '1'
      if (-not $env:UV_CACHE_DIR) { $env:UV_CACHE_DIR = Join-Path (Get-CqrCacheRoot) 'uv' }
      if ($env:MY_AGENT_INSTALL_OFFLINE -eq '1') { $env:UV_OFFLINE = '1' }
      if (Test-Path -LiteralPath $venvDir) { Remove-Item -LiteralPath $venvDir -Recurse -Force }
      Write-Host "bootstrap-oss-sidecars: creating venv with pinned Python ($pythonExe)"
      $vcode = Invoke-CqrNativeTimed -FilePath $uvExe -ArgumentList @('venv', '--no-config', '--python', $pythonExe, '--no-python-downloads', $venvDir) -TimeoutSec 300
      if ($vcode -ne 0) { throw "PIP_INSTALL_FAILED: uv venv exit $vcode" }
      Write-Host "bootstrap-oss-sidecars: uv pip install --require-hashes markitdown $($mdPin.version) (internet)"
      $pcode = Invoke-CqrNativeTimed -FilePath $uvExe -ArgumentList @('pip', 'install', '--no-config', '--python', $venvPy, '--require-hashes', '--only-binary', ':all:', '--no-python-downloads', '-r', $lockPath) -TimeoutSec $PipTimeoutSec
      if ($pcode -eq 124) { throw "PIP_INSTALL_FAILED: uv pip install timed out after ${PipTimeoutSec}s (check internet/proxy)" }
      if ($pcode -ne 0) { throw "PIP_INSTALL_FAILED: uv pip install exit $pcode" }
      if (-not (Test-Path -LiteralPath $markitdownExe)) { throw 'PIP_INSTALL_FAILED: markitdown.exe missing after install' }
      Write-CqrPinMarker -Path $venvMarker -Values $venvExpected
    }
  } catch {
    $warnings.Add("markitdown: $($_.Exception.Message)")
  }
}

# --- Node sidecar: repomix (exact version + package-lock, npm ci) ---
if ($installRepomix) {
  try {
    $rxPin = Get-CqrRuntimePin -Root $Root -Id 'repomix'
    $current = ''
    if (Test-Path -LiteralPath $repomixPkg) {
      try { $current = [string]((Get-Content -LiteralPath $repomixPkg -Raw | ConvertFrom-Json).version) } catch { $current = '' }
    }
    if ($SkipIfExists -and $current -eq [string]$rxPin.version) {
      Write-Host "bootstrap-oss-sidecars: repomix $current skipped (pinned version present)"
    } else {
      if (-not (Test-Path -LiteralPath $pkgTemplate)) { throw 'RUNTIME_PIN_MISSING:repomix: tools/oss-sidecars-package.json missing' }
      if (-not (Test-Path -LiteralPath $lockTemplate)) { throw 'RUNTIME_PIN_MISSING:repomix: tools/oss-sidecars-package-lock.json missing' }
      Copy-Item -LiteralPath $pkgTemplate -Destination (Join-Path $ossRoot 'package.json') -Force
      Copy-Item -LiteralPath $lockTemplate -Destination (Join-Path $ossRoot 'package-lock.json') -Force
      Write-Host "bootstrap-oss-sidecars: npm ci repomix $($rxPin.version) (internet)"
      $ncode = Invoke-CqrNpm -Root $Root -Arguments @('ci') -WorkingDirectory $ossRoot -TimeoutSec $NpmTimeoutSec
      if ($ncode -eq 124) { throw "NPM_INSTALL_FAILED: npm ci timed out after ${NpmTimeoutSec}s (check internet/proxy)" }
      if ($ncode -ne 0) { throw "NPM_INSTALL_FAILED: npm ci exit $ncode" }
      $after = [string]((Get-Content -LiteralPath $repomixPkg -Raw | ConvertFrom-Json).version)
      if ($after -ne [string]$rxPin.version) { throw "NPM_INSTALL_FAILED: repomix $after installed, pin is $($rxPin.version)" }
    }
  } catch {
    $warnings.Add("repomix: $($_.Exception.Message)")
  }
}

# --- ast-grep portable binary (pinned zip + SHA-256) ---
if ($installAstGrep) {
  try {
    $sgPin = Get-CqrRuntimePin -Root $Root -Id 'ast_grep'
    $sgExpected = Get-PinExpectation $sgPin 'ast_grep'
    if ($SkipIfExists -and (Test-Path -LiteralPath $sgExe) -and (Test-CqrPinMarker -Path $sgMarker -Expected $sgExpected)) {
      Write-Host "bootstrap-oss-sidecars: ast-grep $($sgPin.version) skipped (pinned binary present)"
    } else {
      New-Item -ItemType Directory -Force -Path $binDir | Out-Null
      Write-Host "bootstrap-oss-sidecars: installing pinned ast-grep $($sgPin.version)"
      $zip = Get-CqrPinnedArtifact -Url ([string]$sgPin.url) -Sha256 ([string]$sgPin.sha256) -FileName ([string]$sgPin.file) -TimeoutSec $DownloadTimeoutSec
      Remove-Item -LiteralPath $sgMarker -Force -ErrorAction SilentlyContinue
      Expand-CqrArchive -Archive $zip -Destination $binDir
      if (-not (Test-Path -LiteralPath $sgExe)) { throw 'ARCHIVE_EXTRACT_FAILED: ast-grep.exe not found after extract' }
      Write-CqrPinMarker -Path $sgMarker -Values $sgExpected
    }
  } catch {
    $warnings.Add("ast-grep: $($_.Exception.Message)")
  }
}

$stamp = @{
  bundleVersion = $bundleVersion
  at = (Get-Date -Format o)
  markitdown = [bool](Test-Path -LiteralPath $markitdownExe)
  repomix = [bool](Test-Path -LiteralPath $repomixPkg)
  astGrep = [bool](Test-Path -LiteralPath $sgExe)
  warnings = @($warnings)
}
Set-Content -LiteralPath $marker -Value ($stamp | ConvertTo-Json -Depth 4) -Encoding utf8

foreach ($w in $warnings) {
  Write-Warning "bootstrap-oss-sidecars: $w"
}

$requestedMissing = New-Object System.Collections.Generic.List[string]
if ($installMarkitdown -and @($warnings | Where-Object { $_ -like 'markitdown:*' }).Count -gt 0) { [void]$requestedMissing.Add('markitdown') }
if ($installRepomix -and @($warnings | Where-Object { $_ -like 'repomix:*' }).Count -gt 0) { [void]$requestedMissing.Add('repomix') }
if ($installAstGrep -and @($warnings | Where-Object { $_ -like 'ast-grep:*' }).Count -gt 0) { [void]$requestedMissing.Add('ast-grep') }
if ($requestedMissing.Count -gt 0) {
  Write-Error ('bootstrap-oss-sidecars: requested features are incomplete: ' + ($requestedMissing -join ', '))
  exit 1
}

Write-Host "bootstrap-oss-sidecars: done (markitdown=$($stamp.markitdown) repomix=$($stamp.repomix) ast-grep=$($stamp.astGrep))"
exit 0
