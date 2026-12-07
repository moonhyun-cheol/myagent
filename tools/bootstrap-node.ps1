#requires -Version 5.1
<#
.SYNOPSIS
  Developer/repair bootstrap: place the pinned official Node.js Windows x64 zip
  (node.exe + npm) into runtime/node. Release installers never call this: they
  ship the same pinned runtime and fail with CORE_BUNDLE_INCOMPLETE:node instead.
.DESCRIPTION
  The pin {version, url, sha256} is read only from
  core/config/defaults/optional-runtimes.json (node.pin). -Version together with
  -ExpectedArchiveSha256 may override it explicitly (tests / developer trees).
#>
param(
  [Parameter(Mandatory = $true)][string]$Dest,
  [string]$Version = '',
  [string]$ExpectedArchiveSha256 = '',
  [switch]$SkipIfExists,
  [int]$DownloadTimeoutSec = 900
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'cqr-native.ps1')

function Get-NodePinFromCatalog {
  $catalogPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'core\config\defaults\optional-runtimes.json'
  if (-not (Test-Path -LiteralPath $catalogPath)) { return $null }
  try {
    $doc = [IO.File]::ReadAllText($catalogPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
    return $doc.node.pin
  } catch {
    return $null
  }
}

$pinUrl = ''
if (-not $Version -or -not $ExpectedArchiveSha256) {
  $pin = Get-NodePinFromCatalog
  if ($pin) {
    if (-not $Version) { $Version = [string]$pin.version }
    if ($Version -eq [string]$pin.version) {
      if (-not $ExpectedArchiveSha256) { $ExpectedArchiveSha256 = [string]$pin.sha256 }
      $pinUrl = [string]$pin.url
    }
  }
}
if (-not $Version -or -not $ExpectedArchiveSha256) {
  throw "bootstrap-node: no trusted SHA-256 is configured for Node '$Version' (optional-runtimes.json node.pin). Supply -ExpectedArchiveSha256 explicitly; unverified downloads are not allowed."
}

$nodeExe = Join-Path $Dest 'node.exe'
function Test-NodeRuntimeVersion([string]$Folder, [string]$ExpectedVersion) {
  $candidate = Join-Path $Folder 'node.exe'
  if (-not (Test-Path -LiteralPath $candidate)) {
    Write-Host "bootstrap-node: version check - node.exe missing in $Folder"
    return $false
  }
  $code = Invoke-CqrNativeTimed -FilePath $candidate -ArgumentList @('-p', 'process.versions.node') -TimeoutSec 30 -Quiet
  $actual = ([string]$script:CqrLastNativeOutput).Trim()
  if ($code -ne 0 -or $actual -ne $ExpectedVersion) {
    Write-Host "bootstrap-node: version check failed for $candidate (exit=$code expected=$ExpectedVersion output=$actual)"
    return $false
  }
  return $true
}
if ($SkipIfExists -and (Test-NodeRuntimeVersion -Folder $Dest -ExpectedVersion $Version)) {
  Write-Host "bootstrap-node: skipped (verified $Version) -> $nodeExe"
  exit 0
}

# Build/developer cache first (tools\cache), then the shared machine cache.
$zipName = "node-v$Version-win-x64.zip"
$cacheDir = Join-Path $PSScriptRoot 'cache'
if (-not (Test-Path -LiteralPath (Join-Path $cacheDir $zipName))) {
  $sharedCache = if ($env:MY_AGENT_INSTALL_CACHE) { $env:MY_AGENT_INSTALL_CACHE } else { Join-Path (Get-CqrWorkBase) 'cache' }
  $cacheDir = Join-Path $sharedCache $ExpectedArchiveSha256.ToLowerInvariant()
}
New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null

# Permission preflight: fail fast if the destination or cache is blocked
# (antivirus / Controlled Folder Access / inherited ACL) instead of stalling.
$destParent = Split-Path -Parent $Dest
foreach ($needWritable in @($destParent, $cacheDir)) {
  if ($needWritable -and -not (Test-CqrPathWritable $needWritable)) {
    Write-Error "bootstrap-node: no write permission for '$needWritable'. Antivirus, Windows Controlled Folder Access, or inherited folder permissions are blocking create/delete. Allow this folder (or reinstall MY Agent to a per-user folder) and retry."
  }
}

$zipPath = Join-Path $cacheDir $zipName
$url = if ($pinUrl) { $pinUrl } else { "https://nodejs.org/dist/v$Version/$zipName" }

if (-not (Test-Path -LiteralPath $zipPath)) {
  Write-Host "bootstrap-node: downloading $url"
  $dlCode = Invoke-CqrDownload -Uri $url -OutFile $zipPath -TimeoutSec $DownloadTimeoutSec
  if ($dlCode -eq 124) {
    Write-Error "DOWNLOAD_FAILED: bootstrap-node download timed out after ${DownloadTimeoutSec}s and was aborted. Check internet/proxy/antivirus and retry."
  }
  if ($dlCode -ne 0) {
    Write-Error "DOWNLOAD_FAILED: bootstrap-node download failed ($url). Check internet/proxy and retry."
  }
}

$actualArchiveSha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualArchiveSha256 -ne $ExpectedArchiveSha256.ToLowerInvariant()) {
  Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
  throw "bootstrap-node: Node archive SHA-256 mismatch; removed untrusted cache/download (expected $ExpectedArchiveSha256, got $actualArchiveSha256)."
}
Write-Host "bootstrap-node: verified official archive SHA-256 ($actualArchiveSha256)"

$temp = Join-Path ([IO.Path]::GetTempPath()) ("cqr-node-" + [guid]::NewGuid().ToString('n'))
$staging = $Dest + '.installing'
$backup = $Dest + '.previous'
New-Item -ItemType Directory -Force -Path $temp | Out-Null

# Recover a standalone bootstrap interrupted during the final directory swap.
if (-not (Test-Path -LiteralPath $Dest) -and (Test-Path -LiteralPath $backup)) {
  Move-Item -LiteralPath $backup -Destination $Dest
}
if ((Test-Path -LiteralPath $Dest) -and (Test-Path -LiteralPath $backup)) {
  if (Test-NodeRuntimeVersion -Folder $Dest -ExpectedVersion $Version) {
    Remove-Item -LiteralPath $backup -Recurse -Force
  } else {
    Remove-Item -LiteralPath $Dest -Recurse -Force
    Move-Item -LiteralPath $backup -Destination $Dest
  }
}
Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue

try {
  try {
    Expand-CqrArchive -Archive $zipPath -Destination $temp
    $inner = Get-ChildItem -LiteralPath $temp -Directory | Select-Object -First 1
    if (-not $inner -or -not (Test-NodeRuntimeVersion -Folder $inner.FullName -ExpectedVersion $Version)) {
      throw "unexpected or invalid Node archive layout/version in $zipPath"
    }
  } catch {
    # A corrupt cached archive otherwise fails every reinstall forever. Remove it
    # only when archive extraction/runtime validation failed, not on a later
    # destination permission or swap failure.
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    throw "bootstrap-node: cached/downloaded archive is invalid and was removed; retry to download it again. $($_.Exception.Message)"
  }

  New-Item -ItemType Directory -Force -Path $staging | Out-Null
  Get-ChildItem -LiteralPath $inner.FullName -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $staging -Recurse -Force
  }
  if (-not (Test-NodeRuntimeVersion -Folder $staging -ExpectedVersion $Version)) {
    throw "bootstrap-node: staged runtime failed version check (expected $Version)"
  }

  if (Test-Path -LiteralPath $Dest) { Move-Item -LiteralPath $Dest -Destination $backup }
  try {
    Move-Item -LiteralPath $staging -Destination $Dest
    if (-not (Test-NodeRuntimeVersion -Folder $Dest -ExpectedVersion $Version)) {
      throw "installed runtime failed version check (expected $Version)"
    }
    Set-Content -LiteralPath (Join-Path $Dest 'node.version.txt') -Value "v$Version`nwin-x64`nsha256=$actualArchiveSha256`n" -Encoding UTF8
  } catch {
    if (Test-Path -LiteralPath $Dest) { Remove-Item -LiteralPath $Dest -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $backup) { Move-Item -LiteralPath $backup -Destination $Dest }
    throw
  }

  Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "bootstrap-node OK -> $nodeExe (v$Version)"
} finally {
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $temp) {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
