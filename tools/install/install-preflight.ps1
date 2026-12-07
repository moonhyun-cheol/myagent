#requires -Version 5.1
# Read-only prerequisite checks. Do not download or mutate an existing installation.

function Test-WebView2Registration($Registration) {
  if ($null -eq $Registration) { return $false }
  # The suffix (Runtime) is localized by the Microsoft installer.
  if ([string]$Registration.name -notmatch '^Microsoft Edge WebView2(?:\s|$)') { return $false }
  $version = $null
  return ([Version]::TryParse([string]$Registration.pv, [ref]$version) -and $version -gt [Version]'0.0.0.0')
}

function Test-InstallWebView2Runtime {
  # EdgeUpdate records Evergreen Runtime separately from the Edge browser.
  # Check both user/machine registrations and both registry views (also on ARM64).
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
      $base = $null
      $clients = $null
      try {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        $clients = $base.OpenSubKey('SOFTWARE\Microsoft\EdgeUpdate\Clients')
        if ($null -eq $clients) { continue }
        foreach ($id in $clients.GetSubKeyNames()) {
          $client = $null
          try {
            $client = $clients.OpenSubKey($id)
            if ($client -and (Test-WebView2Registration @{ name = $client.GetValue('name'); pv = $client.GetValue('pv') })) { return $true }
          } finally { if ($client) { $client.Dispose() } }
        }
      } catch { Write-Verbose "WebView2 registry view unavailable: $hive/$view" }
      finally {
        if ($clients) { $clients.Dispose() }
        if ($base) { $base.Dispose() }
      }
    }
  }
  return $false
}

function Assert-InstallWebView2Runtime {
  Write-Host 'Checking Microsoft Edge WebView2 Runtime...'
  if (-not (Test-InstallWebView2Runtime)) {
    throw 'WEBVIEW2_RUNTIME_MISSING: Install Microsoft Edge WebView2 Evergreen Runtime from https://developer.microsoft.com/microsoft-edge/webview2/ then run install.bat again. No product files have been replaced.'
  }
}

function Get-InstallAvailableBytes([string]$TargetRoot) {
  # GetDiskFreeSpaceEx honors mount points and the current user's disk quota.
  if (-not ('MyAgent.InstallDiskProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace MyAgent {
  public static class InstallDiskProbe {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetDiskFreeSpaceEx(string directory, out ulong available, out ulong total, out ulong free);
  }
}
'@
  }
  [UInt64]$available = 0
  [UInt64]$total = 0
  [UInt64]$free = 0
  if (-not [MyAgent.InstallDiskProbe]::GetDiskFreeSpaceEx($TargetRoot, [ref]$available, [ref]$total, [ref]$free)) {
    throw "INSTALL_DISK_SPACE_UNKNOWN: Cannot inspect available disk space at $TargetRoot (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))."
  }
  return $available
}

function Get-InstallRequiredBytes([string]$SourceRoot) {
  [Int64]$payload = 0
  [Int64]$modules = 0
  Get-ChildItem -LiteralPath $SourceRoot -Recurse -File -Force -ErrorAction Stop | ForEach-Object {
    $rel = $_.FullName.Substring($SourceRoot.Length).TrimStart('\')
    if (Should-SkipRel $rel) { return }
    $payload += $_.Length
    if ($rel.StartsWith('nm\', [StringComparison]::OrdinalIgnoreCase) -or
        $rel -eq 'nm.tar' -or $rel -eq 'runtime\node\node_modules.tar') { $modules += $_.Length }
  }
  # Conservative peak: staged payload + replacement headroom + a second nm copy
  # during offline restore, plus 1 GiB reserve. Existing backup files are MOVED
  # on this volume, not copied, so user data is never scanned or counted twice.
  # Optional online feature downloads may need additional space beyond this check.
  return ([Int64](2 * $payload + $modules + 1GB))
}

function Assert-InstallDiskSpace([string]$SourceRoot, [string]$TargetRoot) {
  $required = Get-InstallRequiredBytes $SourceRoot
  $available = Get-InstallAvailableBytes $TargetRoot
  $summary = 'required {0:N2} GiB / available {1:N2} GiB at {2}' -f ($required / 1GB), ($available / 1GB), $TargetRoot
  Write-Host "Checking installation disk space: $summary"
  if ($available -lt $required) {
    throw "INSTALL_DISK_SPACE_LOW: $summary. Free space or choose another local drive, then run install.bat again. No product files have been replaced."
  }
}

# Longest bundled relative path is capped at 160 chars by publish; keep the
# install root short enough that root + 160 stays below MAX_PATH (260).
$script:InstallMaxRootLength = 95

function Get-InstallRunningProcesses([string]$TargetRoot) {
  if (-not (Test-Path -LiteralPath $TargetRoot)) { return @() }
  $prefix = ([IO.Path]::GetFullPath($TargetRoot).TrimEnd('\')) + '\'
  return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $exe = [string]$_.ExecutablePath
    $_.ProcessId -ne $PID -and $exe -and $exe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  } | ForEach-Object { [string]$_.Name } | Sort-Object -Unique)
}

function Test-InstallTlsEndpoint([string]$Url, [int]$TimeoutSec = 5) {
  $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
  if (-not (Test-Path -LiteralPath $curl)) { return [pscustomobject]@{ Ok = $false; Detail = 'curl.exe missing' } }
  if ($env:MY_AGENT_INSTALL_OFFLINE -eq '1') { return [pscustomobject]@{ Ok = $false; Detail = 'offline install mode' } }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $curl --silent --show-error --head --tlsv1.2 --max-time $TimeoutSec --output NUL --write-out 'HTTP %{http_code} TLS-ok' $Url 2>&1
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  $text = (@($out) | ForEach-Object { [string]$_ }) -join ' '
  return [pscustomobject]@{ Ok = ($code -eq 0); Detail = "curl exit $code $text".Trim() }
}

<#
.SYNOPSIS
  Read-only prerequisite table. Every row is logged as ok/FAIL/warn; the first
  blocking failure is thrown with its cause code after the whole table is written.
#>
function Invoke-InstallPreflight {
  param(
    [Parameter(Mandatory = $true)][string]$SourceRoot,
    [Parameter(Mandatory = $true)][string]$TargetRoot,
    [string[]]$SelectedOptional = @(),
    [string]$LogPath = $env:MY_AGENT_INSTALL_LOG
  )
  $rows = New-Object System.Collections.Generic.List[object]
  function Add-Row([string]$Id, [string]$State, [string]$Detail, [string]$Code = '') {
    [void]$rows.Add([pscustomobject]@{ Id = $Id; State = $State; Detail = $Detail })
    if ($State -eq 'FAIL' -and -not $script:preflightBlocking) { $script:preflightBlocking = "${Code}: $Detail" }
  }
  $script:preflightBlocking = $null

  # Windows 10+ x64
  $build = 0
  try { $build = [int](Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop).CurrentBuild } catch { $build = [Environment]::OSVersion.Version.Build }
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($build -lt 10240) { Add-Row 'os' 'FAIL' "Windows build $build (Windows 10 or later required)" 'INSTALL_OS_UNSUPPORTED' }
  else { Add-Row 'os' 'ok' "Windows build $build" }
  if ($arch -eq 'AMD64') { Add-Row 'arch' 'ok' 'x64' }
  elseif ($arch -eq 'ARM64') { Add-Row 'arch' 'warn' 'ARM64 (x64 binaries run under emulation)' }
  else { Add-Row 'arch' 'FAIL' "$arch (64-bit Windows required)" 'INSTALL_OS_UNSUPPORTED' }

  # WebView2
  if (Test-InstallWebView2Runtime) { Add-Row 'webview2' 'ok' 'Microsoft Edge WebView2 Runtime registered' }
  else { Add-Row 'webview2' 'FAIL' 'Microsoft Edge WebView2 Evergreen Runtime missing (https://developer.microsoft.com/microsoft-edge/webview2/)' 'WEBVIEW2_RUNTIME_MISSING' }

  # Running MY Agent.exe / node.exe from the target
  try {
    $running = @(Get-InstallRunningProcesses $TargetRoot)
    if ($running.Count) { Add-Row 'running' 'FAIL' ("running from target: " + ($running -join ', ') + ' - close MY Agent and retry') 'INSTALL_TARGET_IN_USE' }
    else { Add-Row 'running' 'ok' 'no MY Agent / node.exe process from the target folder' }
  } catch { Add-Row 'running' 'warn' 'process list unavailable; the locked-file check during copy still applies' }

  # Log folder
  if ($LogPath -and (Test-Path -LiteralPath $LogPath)) {
    $fallback = if ($env:MY_AGENT_INSTALL_LOG_FALLBACK -eq '1') { " (fallback: $env:MY_AGENT_INSTALL_LOG_FALLBACK_REASON)" } else { '' }
    Add-Row 'log_dir' $(if ($fallback) { 'warn' } else { 'ok' }) ("writable: " + (Split-Path -Parent $LogPath) + $fallback)
  } else { Add-Row 'log_dir' 'warn' 'install log file not created' }

  # VC++ runtime (publish records whether any bundled binary imports it)
  $prereqPath = Join-Path $SourceRoot 'runtime\runtime-prereqs.json'
  if (Test-Path -LiteralPath $prereqPath) {
    try {
      $prereq = [IO.File]::ReadAllText($prereqPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
      if (-not [bool]$prereq.vc_runtime_required) { Add-Row 'vc_runtime' 'ok' 'not required (no bundled binary imports VCRUNTIME/MSVCP)' }
      else {
        $missing = @()
        foreach ($dll in @($prereq.vc_runtime_dlls)) {
          foreach ($dir in @($prereq.vc_runtime_dirs)) {
            $p = Join-Path $SourceRoot ((([string]$dir) -replace '/', '\') + '\' + [string]$dll.name)
            if (-not (Test-Path -LiteralPath $p)) { $missing += $p }
          }
        }
        if ($missing.Count) { Add-Row 'vc_runtime' 'FAIL' ('bundled DLL missing: ' + ($missing -join ', ')) 'RUNTIME_PREREQ_MISSING:vcruntime' }
        else { Add-Row 'vc_runtime' 'ok' ('bundled: ' + (@($prereq.vc_runtime_dlls | ForEach-Object { $_.name }) -join ', ')) }
      }
    } catch { Add-Row 'vc_runtime' 'FAIL' "runtime-prereqs.json unreadable: $($_.Exception.Message)" 'CORE_BUNDLE_INCOMPLETE' }
  } else {
    Add-Row 'vc_runtime' 'warn' 'runtime-prereqs.json not in this package (developer tree)'
  }

  # OS tools
  foreach ($tool in @('curl.exe', 'tar.exe')) {
    $p = Join-Path $env:SystemRoot ('System32\' + $tool)
    if (Test-Path -LiteralPath $p) {
      $raw = ''
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $lines = @(& $p --version 2>&1 | ForEach-Object { [string]$_ })
        foreach ($l in $lines) { if ($l) { Write-Host $l } }
        $raw = if ($lines.Count) { $lines[0] } else { '' }
      } catch { $raw = '' } finally { $ErrorActionPreference = $prevEap }
      Add-Row $tool 'ok' ("$p ($raw)")
    } else { Add-Row $tool 'warn' 'missing in System32 (fallback: WebClient / Expand-Archive)' }
  }

  # TLS 1.2 to npm registry only when an online optional feature is selected
  if (@($SelectedOptional).Count -gt 0) {
    $tls = Test-InstallTlsEndpoint 'https://registry.npmjs.org/' 5
    Add-Row 'tls_npm' $(if ($tls.Ok) { 'ok' } else { 'warn' }) ("registry.npmjs.org: " + $tls.Detail)
  } else {
    Add-Row 'tls_npm' 'skip' 'no optional download selected'
  }

  # Install path length
  $len = ([IO.Path]::GetFullPath($TargetRoot)).Length
  if ($len -gt $script:InstallMaxRootLength) { Add-Row 'path_length' 'FAIL' "$len chars > $($script:InstallMaxRootLength) ($TargetRoot)" 'INSTALL_PATH_TOO_LONG' }
  else { Add-Row 'path_length' 'ok' "$len chars (max $($script:InstallMaxRootLength))" }

  # Disk space (computes the filtered payload size; last because it scans the source)
  try {
    $required = Get-InstallRequiredBytes $SourceRoot
    $available = Get-InstallAvailableBytes $TargetRoot
    $summary = 'required {0:N2} GiB / available {1:N2} GiB' -f ($required / 1GB), ($available / 1GB)
    if ($available -lt $required) { Add-Row 'disk' 'FAIL' $summary 'INSTALL_DISK_SPACE_LOW' } else { Add-Row 'disk' 'ok' $summary }
  } catch {
    Add-Row 'disk' 'FAIL' $_.Exception.Message 'INSTALL_DISK_SPACE_UNKNOWN'
  }

  Write-Host '=== preflight ==='
  Write-Host ('{0,-12} {1,-5} {2}' -f 'check', 'state', 'detail')
  foreach ($r in $rows) { Write-Host ('{0,-12} {1,-5} {2}' -f $r.Id, $r.State, $r.Detail) }
  Write-Host '================='
  if ($script:preflightBlocking) {
    $msg = [string]$script:preflightBlocking
    if ($msg -notmatch '^[A-Z_:a-z0-9]+: ') { $msg = "PREFLIGHT_FAILED: $msg" }
    throw ($msg + ' No product files have been replaced.')
  }
  return $rows.ToArray()
}
