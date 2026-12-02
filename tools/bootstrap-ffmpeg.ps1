#requires -Version 5.1
<#
.SYNOPSIS
  Install the pinned ffmpeg build (optional runtime) into runtime/ffmpeg.
  Version, URL and SHA-256 come only from core/config/defaults/optional-runtimes.json
  (optional_runtimes[id=ffmpeg].pin). The zip is reused from the SHA cache
  (C:\ProgramData\MYAgent\cache\<sha256>) and is never accepted unverified.
#>
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$SkipIfExists,
  [int]$DownloadTimeoutSec = 900
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
. (Join-Path $PSScriptRoot 'cqr-native.ps1')
if (-not (Get-Command Get-CqrPinnedArtifact -ErrorAction SilentlyContinue)) {
  # A core delta update ships this script but keeps the older tools\cqr-native.ps1.
  # Self-contained path with the same catalog pin (URL + SHA-256); no PC fallback.
  $destDir = Join-Path $Root 'runtime\ffmpeg'
  $ffmpegExe = Join-Path $destDir 'ffmpeg.exe'
  $markerPath = Join-Path $destDir '.cqr-pin.json'
  try {
    $catalog = Get-Content -LiteralPath (Join-Path $Root 'core\config\defaults\optional-runtimes.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $pin = ($catalog.optional_runtimes | Where-Object { $_.id -eq 'ffmpeg' } | Select-Object -First 1).pin
    if (-not $pin -or -not $pin.url -or -not $pin.sha256) { throw 'ffmpeg pin missing in optional-runtimes.json' }
    $sha = ([string]$pin.sha256).ToLowerInvariant()
    if ($SkipIfExists -and (Test-Path -LiteralPath $ffmpegExe) -and (Test-Path -LiteralPath $markerPath)) {
      $m = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
      if ([string]$m.version -eq [string]$pin.version -and [string]$m.sha256 -eq $sha) {
        Write-Host "bootstrap-ffmpeg: skipped (pinned $($pin.version) present) -> $ffmpegExe"
        exit 0
      }
    }
    $cacheDir = Join-Path $env:ProgramData "MYAgent\cache\$sha"
    New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
    $zip = Join-Path $cacheDir ([string]$pin.file)
    $ok = (Test-Path -LiteralPath $zip) -and ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() -eq $sha)
    if (-not $ok) {
      Write-Host "bootstrap-ffmpeg: downloading pinned ffmpeg $($pin.version)"
      $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
      if (Test-Path -LiteralPath $curl) {
        & $curl --fail --location --retry 3 --connect-timeout 20 --ssl-revoke-best-effort -o $zip ([string]$pin.url)
        if ($LASTEXITCODE -ne 0) { throw "DOWNLOAD_FAILED: curl exit $LASTEXITCODE" }
      } else {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        (New-Object Net.WebClient).DownloadFile([string]$pin.url, $zip)
      }
      $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($got -ne $sha) { Remove-Item -LiteralPath $zip -Force; throw "DOWNLOAD_SHA_MISMATCH: $got" }
    }
    $extract = Join-Path ([IO.Path]::GetTempPath()) ('cqr-ffmpeg-extract-' + [guid]::NewGuid().ToString('n'))
    try {
      Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
      $bin = Get-ChildItem -Path $extract -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
      $probe = Get-ChildItem -Path $extract -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1
      if (-not $bin) { throw 'ARCHIVE_EXTRACT_FAILED: ffmpeg.exe not found in the pinned archive' }
      New-Item -ItemType Directory -Force -Path $destDir | Out-Null
      Copy-Item -LiteralPath $bin.FullName -Destination $ffmpegExe -Force
      if ($probe) { Copy-Item -LiteralPath $probe.FullName -Destination (Join-Path $destDir 'ffprobe.exe') -Force }
    } finally {
      if (Test-Path -LiteralPath $extract) { Remove-Item -LiteralPath $extract -Recurse -Force -ErrorAction SilentlyContinue }
    }
    $first = (& $ffmpegExe -version 2>&1 | Select-Object -First 1) -join ''
    if ($first -notmatch ('ffmpeg version ' + [regex]::Escape([string]$pin.version) + '\b')) { throw "ffmpeg version mismatch: '$first'" }
    $markerJson = ([ordered]@{ id = 'ffmpeg'; installed_at = (Get-Date -Format o); sha256 = $sha; version = [string]$pin.version } | ConvertTo-Json -Compress)
    [IO.File]::WriteAllText($markerPath, $markerJson + "`n", (New-Object Text.UTF8Encoding($false)))
    Write-Host "bootstrap-ffmpeg OK ($($pin.version), delta-compatible path) -> $destDir"
    exit 0
  } catch {
    Write-Warning "bootstrap-ffmpeg failed: $($_.Exception.Message)"
    exit 1
  }
}

$destDir = Join-Path $Root 'runtime\ffmpeg'
$ffmpegExe = Join-Path $destDir 'ffmpeg.exe'
$ffprobeExe = Join-Path $destDir 'ffprobe.exe'
$markerPath = Join-Path $destDir '.cqr-pin.json'

$pin = Get-CqrRuntimePin -Root $Root -Id 'ffmpeg'
$expected = @{ id = 'ffmpeg'; version = [string]$pin.version; sha256 = ([string]$pin.sha256).ToLowerInvariant() }

if ($SkipIfExists -and (Test-Path -LiteralPath $ffmpegExe) -and (Test-CqrPinMarker -Path $markerPath -Expected $expected)) {
  Write-Host "bootstrap-ffmpeg: skipped (pinned $($pin.version) present) -> $ffmpegExe"
  exit 0
}

# Permission preflight: a blocked runtime\ffmpeg (antivirus / Controlled Folder
# Access / inherited ACL) should fail fast, not stall mid-download.
if (-not (Test-CqrPathWritable $destDir)) {
  Write-Error "bootstrap-ffmpeg: no write permission for '$destDir'. Antivirus, Windows Controlled Folder Access, or inherited folder permissions are blocking create/delete. Allow this folder (or reinstall MY Agent to a per-user folder) and retry."
}

$extract = Join-Path ([IO.Path]::GetTempPath()) ("cqr-ffmpeg-extract-" + [guid]::NewGuid().ToString('n'))

try {
  Write-Host "bootstrap-ffmpeg: pinned ffmpeg $($pin.version) sha256=$($expected.sha256)"
  $zip = Get-CqrPinnedArtifact -Url ([string]$pin.url) -Sha256 ([string]$pin.sha256) -FileName ([string]$pin.file) -TimeoutSec $DownloadTimeoutSec
  Expand-CqrArchive -Archive $zip -Destination $extract

  $bin = Get-ChildItem -Path $extract -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
  $probe = Get-ChildItem -Path $extract -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1
  if (-not $bin) { throw 'ARCHIVE_EXTRACT_FAILED: ffmpeg.exe not found in the pinned archive' }
  Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
  Copy-Item -LiteralPath $bin.FullName -Destination $ffmpegExe -Force
  if ($probe) { Copy-Item -LiteralPath $probe.FullName -Destination $ffprobeExe -Force }

  $code = Invoke-CqrNativeTimed -FilePath $ffmpegExe -ArgumentList @('-version') -TimeoutSec 30
  if ($code -ne 0) { throw "ffmpeg -version exit $code" }
  $first = ([string]$script:CqrLastNativeOutput -split "`r?`n" | Select-Object -First 1)
  if ($first -notmatch ('ffmpeg version ' + [regex]::Escape([string]$pin.version) + '\b')) {
    throw "ffmpeg version mismatch: expected $($pin.version), got '$first'"
  }
  Write-CqrPinMarker -Path $markerPath -Values $expected
  Write-Host "bootstrap-ffmpeg OK ($($pin.version)) -> $destDir"
  exit 0
} catch {
  Write-Warning "bootstrap-ffmpeg failed: $($_.Exception.Message)"
  exit 1
} finally {
  if (Test-Path -LiteralPath $extract) { Remove-Item -LiteralPath $extract -Recurse -Force -ErrorAction SilentlyContinue }
}
