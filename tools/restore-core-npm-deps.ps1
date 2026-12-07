#requires -Version 5.1
<#
.SYNOPSIS
  Restore bundled production node_modules transactionally without using npm.
.DESCRIPTION
  Release ZIPs carry the tree as one nm.tar (+ nm.tar.json with SHA-256 and
  file count) extracted by the OS tar.exe, so npm's deep paths never pass
  through the 260-char ZIP/Expand-Archive limit. Older packages with an
  unpacked nm\ folder are copied with robocopy.
#>
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$RetainBackup
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
. (Join-Path $PSScriptRoot 'core-npm-deps.ps1')
$nativeHelpers = Join-Path $PSScriptRoot 'cqr-native.ps1'
if (Test-Path -LiteralPath $nativeHelpers) { . $nativeHelpers }

$vendored = Join-Path $Root 'nm'
$vendoredTar = Join-Path $Root 'nm.tar'
$target = Join-Path $Root 'node_modules'
$staging = Join-Path $Root 'node_modules.installing'
$backup = Join-Path $Root 'node_modules.previous'
$verifyRoot = Join-Path $Root '.core-deps-verify'
$nodeExe = Join-Path $Root 'runtime\node\node.exe'

$useTar = Test-Path -LiteralPath $vendoredTar
if (-not $useTar -and -not (Test-Path -LiteralPath $vendored)) {
  throw "CORE_BUNDLE_MISSING: bundled runtime dependencies were not found at $vendoredTar (or $vendored)"
}
if (-not (Test-Path -LiteralPath $nodeExe)) {
  throw 'CORE_NODE_MISSING: portable Node must be prepared before dependency restore'
}

# Recover an interrupted previous swap before starting a new transaction.
if (-not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
  Move-Item -LiteralPath $backup -Destination $target
}
Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $verifyRoot -Recurse -Force -ErrorAction SilentlyContinue
if ((Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $backup)) {
  if (Test-CoreNpmDependencies -Root $Root -NodeExe $nodeExe -Quiet) {
    Remove-Item -LiteralPath $backup -Recurse -Force
  } else {
    Remove-Item -LiteralPath $target -Recurse -Force
    Move-Item -LiteralPath $backup -Destination $target
  }
}

try {
  if ($useTar) {
    if (-not (Get-Command Expand-CqrBundleTar -ErrorAction SilentlyContinue)) {
      throw "CORE_BUNDLE_INCOMPLETE: installer helper missing ($nativeHelpers)"
    }
    Expand-CqrBundleTar -Tar $vendoredTar -Destination $staging -Code 'CORE_BUNDLE_INCOMPLETE'
  } else {
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    $robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
    $rc = 16
    if (Test-Path -LiteralPath $robocopy) {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $robocopy $vendored $staging /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
        $rc = $LASTEXITCODE
      } finally { $ErrorActionPreference = $prevEap }
    }
    if ($rc -ge 8) {
      if (Test-Path -LiteralPath $robocopy) { throw "CORE_BUNDLE_INCOMPLETE: robocopy exit $rc copying $vendored" }
      Get-ChildItem -LiteralPath $vendored -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $staging -Recurse -Force
      }
    }
    $expected = @(Get-ChildItem -LiteralPath $vendored -Recurse -File -Force).Count
    $actual = @(Get-ChildItem -LiteralPath $staging -Recurse -File -Force).Count
    if ($expected -ne $actual) { throw "CORE_BUNDLE_INCOMPLETE: copied $actual of $expected files from $vendored" }
  }

  # Validate the staged tree before touching the current runtime.
  New-Item -ItemType Directory -Force -Path $verifyRoot | Out-Null
  Move-Item -LiteralPath $staging -Destination (Join-Path $verifyRoot 'node_modules')
  Assert-CoreNpmDependencies -Root $verifyRoot -NodeExe $nodeExe
  Move-Item -LiteralPath (Join-Path $verifyRoot 'node_modules') -Destination $staging
  Remove-Item -LiteralPath $verifyRoot -Recurse -Force
} catch {
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $verifyRoot -Recurse -Force -ErrorAction SilentlyContinue
  throw "CORE_BUNDLE_VERIFY_FAILED: $($_.Exception.Message)"
}

$swapped = $false
try {
  if (Test-Path -LiteralPath $target) {
    Move-Item -LiteralPath $target -Destination $backup
  }
  Move-Item -LiteralPath $staging -Destination $target
  $swapped = $true
  Assert-CoreNpmDependencies -Root $Root -NodeExe $nodeExe
  if (-not $RetainBackup) {
    Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
  }
  Write-Host "Core runtime dependencies restored and verified offline -> $target"
} catch {
  if (Test-Path -LiteralPath $backup) {
    # A failed directory move may leave a target entry even before `$swapped`
    # becomes true. Always clear that partial target before restoring backup.
    if (Test-Path -LiteralPath $target) {
      Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $backup -Destination $target
  } elseif ($swapped -and (Test-Path -LiteralPath $target)) {
    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
  }
  throw "CORE_BUNDLE_RESTORE_FAILED: $($_.Exception.Message)"
} finally {
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $verifyRoot -Recurse -Force -ErrorAction SilentlyContinue
}
