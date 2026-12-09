#requires -Version 5.1
<#
.SYNOPSIS
  "Node / npm check" step. Release installs (no .git) only verify the bundled,
  pinned runtime and unpack npm from runtime\node\node_modules.tar; they never
  download Node. A mismatch fails with CORE_BUNDLE_INCOMPLETE:node.
#>
param(
  [Parameter(Mandatory = $true)][string]$Root
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
. (Join-Path $PSScriptRoot 'cqr-native.ps1')

$nodeDir = Join-Path $Root 'runtime\node'
$nodeExe = Join-Path $nodeDir 'node.exe'
$npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
$npmTar = Join-Path $nodeDir 'node_modules.tar'

$releaseVersion = $null
$catalogPath = Join-Path $Root 'core\config\defaults\optional-runtimes.json'
try {
  $releaseVersion = [string](([IO.File]::ReadAllText($catalogPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json).node.pin.version)
} catch { $releaseVersion = $null }
if (-not $releaseVersion) { throw "CORE_BUNDLE_INCOMPLETE:node: node.pin missing in $catalogPath. Download the complete install ZIP again." }

$isDevTree = Test-Path -LiteralPath (Join-Path $Root '.git')
$allowVersionOverride = $isDevTree -or
  (Test-Path -LiteralPath (Join-Path $Root 'tools\install\ALLOW-NODE-VERSION-OVERRIDE'))
$expectedVersion = if ($allowVersionOverride -and $env:CQR_NODE_VERSION) {
  [string]$env:CQR_NODE_VERSION
} else {
  $releaseVersion
}
if (-not $allowVersionOverride -and $env:CQR_NODE_VERSION -and $env:CQR_NODE_VERSION -ne $releaseVersion) {
  Write-Host "bootstrap-node-if-needed: ignoring CQR_NODE_VERSION in a release install (fixed=$releaseVersion)"
}

function Get-InstalledNodeVersion {
  if (-not (Test-Path -LiteralPath $nodeExe)) {
    Write-Host "bootstrap-node-if-needed: node.exe missing -> $nodeExe"
    return $null
  }
  $code = Invoke-CqrNativeTimed -FilePath $nodeExe -ArgumentList @('-p', 'process.versions.node') -TimeoutSec 30 -Quiet
  $out = ([string]$script:CqrLastNativeOutput).Trim()
  if ($code -ne 0) {
    # Keep stderr + exit code: a blocked/corrupt node.exe must be diagnosable from the log.
    Write-Host "bootstrap-node-if-needed: node.exe version probe failed (exit=$code): $out"
    return $null
  }
  return $out
}

$installedVersion = Get-InstalledNodeVersion
if ($installedVersion -ne $expectedVersion) {
  if (-not $allowVersionOverride) {
    throw "CORE_BUNDLE_INCOMPLETE:node: bundled Node is '$installedVersion' but this release requires $expectedVersion. Download the complete install ZIP again (Node is never downloaded during install)."
  }
  if (Test-Path -LiteralPath $nodeExe) {
    Write-Host "bootstrap-node-if-needed: developer tree - repairing Node runtime (found=$installedVersion expected=$expectedVersion)"
  } else {
    Write-Host 'bootstrap-node-if-needed: developer tree - first-run Node setup (internet required)'
  }
  & (Join-Path $PSScriptRoot 'bootstrap-node.ps1') -Dest $nodeDir -Version $expectedVersion
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# npm ships inside the release ZIP as one tar (deep npm paths would break the
# 260-char ZIP limit). The tar is present only right after an install copied this
# release, and it is removed below once unpacked. Always unpack it then: a reinstall
# over an older release keeps the old runtime\node\node_modules (the installer never
# deletes folders it did not ship), so without this a new Node would keep the old npm.
if (Test-Path -LiteralPath $npmTar) {
  $staging = Join-Path $nodeDir '.node_modules.installing'
  $target = Join-Path $nodeDir 'node_modules'
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  try {
    Expand-CqrBundleTar -Tar $npmTar -Destination $staging -Code 'CORE_BUNDLE_INCOMPLETE:npm'
    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $staging -Destination $target
  } finally {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  }
}
if (-not (Test-Path -LiteralPath $npmCli)) {
  throw "CORE_BUNDLE_INCOMPLETE:npm: bundled npm missing ($npmCli). Download the complete install ZIP again."
}
if (Test-Path -LiteralPath $npmTar) {
  Remove-Item -LiteralPath $npmTar, ($npmTar + '.json') -Force -ErrorAction SilentlyContinue
}

# Record raw node/npm output in the log (npm runs fully offline here).
$code = Invoke-CqrNativeTimed -FilePath $nodeExe -ArgumentList @($npmCli, '--version') -TimeoutSec 120
if ($code -ne 0) { throw "CORE_BUNDLE_INCOMPLETE:npm: bundled npm failed to start (exit $code)" }
Write-Host "bootstrap-node-if-needed: OK node=$expectedVersion npm=$(([string]$script:CqrLastNativeOutput).Trim()) (no download)"
exit 0
