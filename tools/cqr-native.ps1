#requires -Version 5.1
# Shared installer helpers: native process execution with captured output, fixed
# install log / temp / cache locations, hermetic environment, bundled npm,
# curl/tar downloads and the structured ##CQR-STEP progress protocol.
# ASCII-only on purpose (Windows PowerShell 5.1 reads BOM-less scripts as ANSI).

$script:CqrInstallBase = 'C:\ProgramData\MYAgent'
$script:CqrInstallFallbackBase = 'C:\MYAgent-logs'
$script:CqrLastNativeOutput = ''
$script:CqrNativeScriptPath = $PSCommandPath
if ($null -eq $script:CqrStepStarted) { $script:CqrStepStarted = @{} }
if ($null -eq $script:CqrStepResults) { $script:CqrStepResults = New-Object System.Collections.Generic.List[object] }
if ($null -eq $script:CqrRunStarted) { $script:CqrRunStarted = Get-Date }

function ConvertTo-CqrNativeArgument([string]$Value) {
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  # Start-Process joins ArgumentList into one command line on Windows PowerShell
  # 5.1. Quote every argument with the Windows argv escaping rules so paths with
  # spaces and trailing backslashes survive that join unchanged.
  return '"' + ($Value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

<#
.SYNOPSIS
  Run a native exe without PowerShell Stop treating stderr (npm notice/warn) as terminating.
  Returns the process exit code. stdout/stderr lines are written via Write-Host.
#>
function Invoke-CqrNative {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$ArgumentList = @()
  )
  if (-not (Test-Path -LiteralPath $FilePath)) {
    Write-Error "Invoke-CqrNative: not found: $FilePath"
    return 1
  }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $code = 0
  try {
    # 2>&1 + Continue: npm/pip stderr becomes ErrorRecord objects, not terminating errors.
    $lines = & $FilePath @ArgumentList 2>&1
    if ($null -ne $LASTEXITCODE) { $code = [int]$LASTEXITCODE }
    foreach ($line in @($lines)) {
      if ($null -eq $line) { continue }
      $text = if ($line -is [System.Management.Automation.ErrorRecord]) {
        $line.ToString()
      } else {
        "$line"
      }
      if ($text -ne '') { Write-Host $text }
    }
  } catch {
    Write-Host ("Invoke-CqrNative: " + $_.Exception.Message)
    $code = 1
  } finally {
    $ErrorActionPreference = $prev
  }
  return $code
}

function Get-CqrSystemTool([string]$Name) {
  # OS tools come from System32 only; a PATH lookup could pick up a different
  # curl/tar per PC and make installs non-deterministic.
  $candidate = Join-Path $env:SystemRoot ('System32\' + $Name)
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  return $null
}

function Get-CqrCaptureDir {
  $dir = [IO.Path]::GetTempPath()
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  return $dir
}

function Read-CqrCaptureFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  try { return [IO.File]::ReadAllText($Path, [Text.UTF8Encoding]::new($false)) } catch { return '' }
}

<#
.SYNOPSIS
  Run a native exe bounded by a wall-clock timeout so a stalled child (hung npm
  install / browser download / pip) can never block the installer forever.
  stdout and stderr are captured to files first and then re-emitted with
  Write-Host, so the complete raw output always reaches the install log.
  Returns the process exit code, or 124 after killing the process tree on timeout.
  The captured text of the last call is kept in $script:CqrLastNativeOutput.
#>
function Invoke-CqrNativeTimed {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$ArgumentList = @(),
    [int]$TimeoutSec = 600,
    [string]$WorkingDirectory = '',
    [switch]$Quiet
  )
  $script:CqrLastNativeOutput = ''
  if (-not (Test-Path -LiteralPath $FilePath)) {
    Write-Host "Invoke-CqrNativeTimed: not found: $FilePath"
    return 1
  }
  $captureDir = Get-CqrCaptureDir
  $captureId = [Guid]::NewGuid().ToString('N')
  $outFile = Join-Path $captureDir ("cqr-native-$captureId.out")
  $errFile = Join-Path $captureDir ("cqr-native-$captureId.err")
  $spArgs = @{
    FilePath               = $FilePath
    NoNewWindow            = $true
    PassThru               = $true
    RedirectStandardOutput = $outFile
    RedirectStandardError  = $errFile
  }
  $joined = ''
  if ($ArgumentList -and $ArgumentList.Count -gt 0) {
    $joined = (@($ArgumentList | ForEach-Object { ConvertTo-CqrNativeArgument ([string]$_) }) -join ' ')
    $spArgs.ArgumentList = $joined
  }
  if ($WorkingDirectory -and (Test-Path -LiteralPath $WorkingDirectory)) { $spArgs.WorkingDirectory = $WorkingDirectory }
  if (-not $Quiet) { Write-Host ("> " + $FilePath + ' ' + $joined) }
  $started = Get-Date
  $code = 1
  try {
    $proc = Start-Process @spArgs
    # Touch the handle immediately so ExitCode stays available after exit.
    $null = $proc.Handle
    if (-not $proc.WaitForExit([int]([Math]::Max(1, $TimeoutSec) * 1000))) {
      Write-Host "Invoke-CqrNativeTimed: step exceeded ${TimeoutSec}s -> aborting hung process (pid=$($proc.Id))"
      try { & taskkill.exe /PID $proc.Id /T /F 2>&1 | Out-Null } catch { }
      $code = 124
    } else {
      try { $proc.WaitForExit() } catch { }
      $code = [int]$proc.ExitCode
    }
  } catch {
    Write-Host ("Invoke-CqrNativeTimed: " + $_.Exception.Message)
    $code = 1
  } finally {
    $stdout = Read-CqrCaptureFile $outFile
    $stderr = Read-CqrCaptureFile $errFile
    $script:CqrLastNativeOutput = ($stdout + "`n" + $stderr)
    if (-not $Quiet) {
      foreach ($line in @(($stdout -split "`r?`n") + ($stderr -split "`r?`n"))) {
        if ($line -ne '') { Write-Host $line }
      }
    }
    Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
  if (-not $Quiet) {
    $ms = [int]((Get-Date) - $started).TotalMilliseconds
    Write-Host ("< exit=$code (${ms} ms) " + [IO.Path]::GetFileName($FilePath))
  }
  return $code
}

<#
.SYNOPSIS
  Verify a folder can be created + written + deleted before a long download, so a
  blocked path (antivirus / Controlled Folder Access / inherited ACL) surfaces
  immediately with actionable text instead of a silent mid-download stall.
#>
function Test-CqrPathWritable([string]$Folder) {
  try {
    New-Item -ItemType Directory -Force -Path $Folder | Out-Null
    $probe = Join-Path $Folder ('.cqr-probe-{0}-{1}' -f $PID, [Guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($probe, 'probe')
    Remove-Item -LiteralPath $probe -Force
    return $true
  } catch {
    return $false
  }
}

function Initialize-CqrSharedBase {
  # C:\ProgramData\MYAgent is shared by every Windows account on the PC. Grant
  # BUILTIN\Users modify so a second account can still write logs/caches.
  $base = $script:CqrInstallBase
  try {
    $created = -not (Test-Path -LiteralPath $base)
    New-Item -ItemType Directory -Force -Path $base | Out-Null
    if ($created) {
      try {
        $users = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')
        $acl = Get-Acl -LiteralPath $base
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($users, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $base -AclObject $acl
      } catch { }
    }
  } catch { }
  return (Test-CqrPathWritable $base)
}

function Get-CqrWorkBase {
  if (Initialize-CqrSharedBase) { return $script:CqrInstallBase }
  New-Item -ItemType Directory -Force -Path $script:CqrInstallFallbackBase -ErrorAction SilentlyContinue | Out-Null
  return $script:CqrInstallFallbackBase
}

function ConvertTo-CqrFileNamePart([string]$Value) {
  if (-not $Value) { return 'unknown' }
  $clean = $Value
  foreach ($c in [IO.Path]::GetInvalidFileNameChars()) { $clean = $clean.Replace([string]$c, '_') }
  return ($clean -replace '\s+', '_')
}

<#
.SYNOPSIS
  Create (or reuse) the run log at
  C:\ProgramData\MYAgent\install-logs\install-<yyyyMMdd-HHmmss>-<PC>-<user>-<runId>.log.
  Falls back to C:\MYAgent-logs\ when ProgramData is not writable and records why.
  Exports MY_AGENT_INSTALL_LOG for child processes. Keeps the newest 20 logs.
#>
function Initialize-CqrInstallLog {
  param([Parameter(Mandatory = $true)][string]$RunId)
  if ($env:MY_AGENT_INSTALL_LOG -and (Test-Path -LiteralPath $env:MY_AGENT_INSTALL_LOG -PathType Leaf)) {
    return [pscustomobject]@{
      Path     = $env:MY_AGENT_INSTALL_LOG
      Dir      = (Split-Path -Parent $env:MY_AGENT_INSTALL_LOG)
      Fallback = ($env:MY_AGENT_INSTALL_LOG_FALLBACK -eq '1')
      Reason   = [string]$env:MY_AGENT_INSTALL_LOG_FALLBACK_REASON
      Reused   = $true
    }
  }
  $primary = Join-Path $script:CqrInstallBase 'install-logs'
  $dir = $primary
  $reason = ''
  $primaryOk = $false
  if (Initialize-CqrSharedBase) { $primaryOk = Test-CqrPathWritable $primary }
  if (-not $primaryOk) {
    $reason = "cannot create/write $primary for account $env:USERNAME"
    $dir = $script:CqrInstallFallbackBase
    if (-not (Test-CqrPathWritable $dir)) {
      $reason = "$reason; cannot write $dir either"
      $dir = Join-Path ([IO.Path]::GetTempPath()) 'MYAgent-install-logs'
      New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
  }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $name = 'install-{0}-{1}-{2}-{3}.log' -f $stamp, (ConvertTo-CqrFileNamePart $env:COMPUTERNAME), (ConvertTo-CqrFileNamePart $env:USERNAME), $RunId
  $path = Join-Path $dir $name
  $header = New-Object System.Text.StringBuilder
  if ($reason) { [void]$header.AppendLine("LOG_DIR_FALLBACK: $reason -> $dir") }
  [void]$header.AppendLine(('MY Agent install log run={0} started={1} log={2}' -f $RunId, (Get-Date -Format o), $path))
  [IO.File]::WriteAllText($path, $header.ToString(), [Text.UTF8Encoding]::new($true))
  try {
    $old = @(Get-ChildItem -LiteralPath $dir -Filter 'install-*.log' -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -Skip 20)
    foreach ($f in $old) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue }
  } catch { }
  $env:MY_AGENT_INSTALL_LOG = $path
  $env:MY_AGENT_INSTALL_LOG_FALLBACK = if ($reason) { '1' } else { '0' }
  $env:MY_AGENT_INSTALL_LOG_FALLBACK_REASON = $reason
  return [pscustomobject]@{ Path = $path; Dir = $dir; Fallback = [bool]$reason; Reason = $reason; Reused = $false }
}

function Publish-CqrInstallLogCopies {
  param([string]$LogPath, [bool]$Failed)
  if (-not $LogPath -or -not (Test-Path -LiteralPath $LogPath)) { return }
  $dir = Split-Path -Parent $LogPath
  try { Copy-Item -LiteralPath $LogPath -Destination (Join-Path $dir 'last-install.log') -Force } catch { }
  if ($Failed) {
    try { Copy-Item -LiteralPath $LogPath -Destination (Join-Path $dir 'last-failure.log') -Force } catch { }
  }
}

<#
.SYNOPSIS
  Make every PC run installer children the same way: no inherited Node/npm/Python
  overrides, an empty npmrc, bundled Node first on PATH, and fixed TEMP/cache roots.
  Proxy variables are kept (company networks need them) but recorded in the log.
#>
function Set-CqrHermeticEnv {
  param(
    [string]$Root = '',
    [Parameter(Mandatory = $true)][string]$RunId
  )
  $base = Get-CqrWorkBase
  $tmp = Join-Path $base ('tmp\' + $RunId)
  $cache = Join-Path $base 'cache'
  foreach ($d in @($tmp, $cache, (Join-Path $cache 'npm'), (Join-Path $cache 'pip'), (Join-Path $cache 'uv'))) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
  }
  $env:TEMP = $tmp
  $env:TMP = $tmp
  $env:MY_AGENT_INSTALL_TMP = $tmp
  $env:MY_AGENT_INSTALL_CACHE = $cache
  foreach ($name in @('NODE_OPTIONS', 'NODE_PATH', 'npm_config_prefix', 'npm_config_globalconfig', 'PYTHONHOME', 'PYTHONPATH')) {
    Remove-Item -LiteralPath ("Env:" + $name) -ErrorAction SilentlyContinue
  }
  foreach ($item in @(Get-ChildItem Env: | Where-Object { $_.Name -like 'PIP_*' })) {
    Remove-Item -LiteralPath ("Env:" + $item.Name) -ErrorAction SilentlyContinue
  }
  $env:npm_config_cache = Join-Path $cache 'npm'
  $env:PIP_CACHE_DIR = Join-Path $cache 'pip'
  $env:UV_CACHE_DIR = Join-Path $cache 'uv'
  # npm refuses one file for both levels ("double-loading config"), so use two empty files.
  $userRc = Join-Path $cache 'empty-user.npmrc'
  $globalRc = Join-Path $cache 'empty-global.npmrc'
  foreach ($rc in @($userRc, $globalRc)) { if (-not (Test-Path -LiteralPath $rc)) { [IO.File]::WriteAllText($rc, '') } }
  $env:npm_config_userconfig = $userRc
  $env:npm_config_globalconfig = $globalRc
  $env:npm_config_update_notifier = 'false'
  $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
  if ($Root) {
    $nodeDir = Join-Path $Root 'runtime\node'
    $env:PATH = $nodeDir + [IO.Path]::PathSeparator + $env:PATH
  }
  $proxy = @()
  foreach ($name in @('HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'npm_config_proxy', 'npm_config_https_proxy')) {
    $v = [Environment]::GetEnvironmentVariable($name)
    if ($v) { $proxy += ('{0}={1}' -f $name, ($v -replace '//[^/@]+@', '//***@')) }
  }
  $script:CqrProxySummary = if ($proxy.Count) { $proxy -join '; ' } else { '(none)' }
  return [pscustomobject]@{ Base = $base; Temp = $tmp; Cache = $cache; Proxy = $script:CqrProxySummary }
}

function Remove-CqrRunTemp {
  $tmp = $env:MY_AGENT_INSTALL_TMP
  if (-not $tmp) { return }
  if ($tmp -notmatch '\\tmp\\[A-Za-z0-9_-]+$') { return }
  try { Set-Location -LiteralPath ([Environment]::GetFolderPath('UserProfile')) } catch { }
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

function Get-CqrBundledNodeVersions([string]$Root) {
  $node = Join-Path $Root 'runtime\node\node.exe'
  $cli = Join-Path $Root 'runtime\node\node_modules\npm\bin\npm-cli.js'
  $nodeVersion = '(missing)'
  $npmVersion = '(missing)'
  if (Test-Path -LiteralPath $node) {
    if ((Invoke-CqrNativeTimed -FilePath $node -ArgumentList @('-v') -TimeoutSec 20 -Quiet) -eq 0) { $nodeVersion = $script:CqrLastNativeOutput.Trim() }
    if ((Test-Path -LiteralPath $cli) -and (Invoke-CqrNativeTimed -FilePath $node -ArgumentList @($cli, '--version') -TimeoutSec 60 -Quiet) -eq 0) {
      $npmVersion = $script:CqrLastNativeOutput.Trim()
    }
  }
  return [pscustomobject]@{ Node = $nodeVersion; Npm = $npmVersion }
}

function Write-CqrEnvSnapshot {
  param([string]$Root = '', [string]$LogPath = $env:MY_AGENT_INSTALL_LOG)
  $os = ''
  try {
    $cv = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
    $os = '{0} build {1}.{2}' -f $cv.ProductName, $cv.CurrentBuild, $cv.UBR
  } catch { $os = [string][Environment]::OSVersion.VersionString }
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  $asciiUser = ([string]$env:USERNAME) -match '^[\x20-\x7E]*$'
  $asciiProfile = ([string]$env:USERPROFILE) -match '^[\x20-\x7E]*$'
  Write-Host '=== environment snapshot ==='
  Write-Host "os           : $os"
  Write-Host "arch         : $arch (process 64-bit=$([Environment]::Is64BitProcess))"
  Write-Host "powershell   : $($PSVersionTable.PSVersion)"
  Write-Host "account ascii: user=$asciiUser profile=$asciiProfile"
  if ($Root) {
    $v = Get-CqrBundledNodeVersions $Root
    Write-Host "bundled node : $($v.Node) ($Root\runtime\node\node.exe)"
    Write-Host "bundled npm  : $($v.Npm)"
  }
  foreach ($tool in @('node', 'npm', 'python')) {
    $found = @()
    try { $found = @(& where.exe $tool 2>$null) } catch { }
    $shown = if ($found.Count) { $found -join ' | ' } else { '(not on PATH)' }
    Write-Host ("PATH {0,-8}: {1} (reference only, never used)" -f $tool, $shown)
  }
  Write-Host "proxy        : $(if ($script:CqrProxySummary) { $script:CqrProxySummary } else { '(not recorded)' })"
  Write-Host "temp         : $env:TEMP"
  Write-Host "npm cache    : $env:npm_config_cache"
  Write-Host "log          : $LogPath"
  Write-Host '==========================='
}

function Export-CqrSystemCaPem {
  $cache = if ($env:MY_AGENT_INSTALL_CACHE) { $env:MY_AGENT_INSTALL_CACHE } else { Join-Path (Get-CqrWorkBase) 'cache' }
  New-Item -ItemType Directory -Force -Path $cache -ErrorAction SilentlyContinue | Out-Null
  $pem = Join-Path $cache 'system-ca.pem'
  try {
    if ((Test-Path -LiteralPath $pem) -and ((Get-Item -LiteralPath $pem).LastWriteTime -gt (Get-Date).AddDays(-1))) { return $pem }
    $seen = @{}
    $sb = New-Object System.Text.StringBuilder
    foreach ($store in @('Cert:\LocalMachine\Root', 'Cert:\CurrentUser\Root', 'Cert:\LocalMachine\CA')) {
      foreach ($cert in @(Get-ChildItem -LiteralPath $store -ErrorAction SilentlyContinue)) {
        if (-not $cert.RawData -or $seen.ContainsKey($cert.Thumbprint)) { continue }
        $seen[$cert.Thumbprint] = $true
        [void]$sb.AppendLine('-----BEGIN CERTIFICATE-----')
        [void]$sb.AppendLine([Convert]::ToBase64String($cert.RawData, [Base64FormattingOptions]::InsertLineBreaks))
        [void]$sb.AppendLine('-----END CERTIFICATE-----')
      }
    }
    if ($seen.Count -eq 0) { return $null }
    [IO.File]::WriteAllText($pem, $sb.ToString(), [Text.Encoding]::ASCII)
    Write-Host "system-ca: exported $($seen.Count) Windows root certificates -> $pem"
    return $pem
  } catch {
    Write-Host "WARN: could not export Windows root certificates: $($_.Exception.Message)"
    return $null
  }
}

<#
.SYNOPSIS
  The only way installer scripts run npm: bundled runtime\node\node.exe + npm-cli.js.
  Adds deterministic flags (no fund/audit, prefer offline, no lifecycle scripts),
  trusts the Windows root store for company TLS inspection, and retries once on
  antivirus file locks (EPERM/EBUSY) before failing with NPM_FILE_LOCKED.
#>
function Invoke-CqrNpm {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [string]$WorkingDirectory = '',
    [int]$TimeoutSec = 900,
    [switch]$NoDefaultFlags
  )
  $node = Join-Path $Root 'runtime\node\node.exe'
  $cli = Join-Path $Root 'runtime\node\node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $node)) { throw "RUNTIME_PREREQ_MISSING:node: bundled node.exe missing at $node" }
  if (-not (Test-Path -LiteralPath $cli)) { throw "RUNTIME_PREREQ_MISSING:npm: bundled npm-cli.js missing at $cli" }
  if (-not $WorkingDirectory) { $WorkingDirectory = (Get-Location).Path }
  $argv = @($cli) + @($Arguments)
  $verb = if ($Arguments.Count) { [string]$Arguments[0] } else { '' }
  if (-not $NoDefaultFlags -and @('install', 'i', 'ci', 'add') -contains $verb) {
    $argv += @('--no-fund', '--no-audit', '--prefer-offline', '--ignore-scripts', '--fetch-retries=3')
  }
  $prevCa = $env:NODE_EXTRA_CA_CERTS
  $pem = Export-CqrSystemCaPem
  if ($pem) { $env:NODE_EXTRA_CA_CERTS = $pem }
  try {
    $code = Invoke-CqrNativeTimed -FilePath $node -ArgumentList $argv -TimeoutSec $TimeoutSec -WorkingDirectory $WorkingDirectory
    if ($code -ne 0 -and $code -ne 124 -and $script:CqrLastNativeOutput -match 'EPERM|EBUSY') {
      Write-Host 'Invoke-CqrNpm: file lock (EPERM/EBUSY) - removing the partial node_modules and retrying once'
      Remove-Item -LiteralPath (Join-Path $WorkingDirectory 'node_modules') -Recurse -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 3
      $code = Invoke-CqrNativeTimed -FilePath $node -ArgumentList $argv -TimeoutSec $TimeoutSec -WorkingDirectory $WorkingDirectory
      if ($code -ne 0 -and $code -ne 124 -and $script:CqrLastNativeOutput -match 'EPERM|EBUSY') {
        throw "NPM_FILE_LOCKED: npm could not replace files in $WorkingDirectory (antivirus or another program is holding them)."
      }
    }
    return $code
  } finally {
    if ($null -eq $prevCa) { Remove-Item Env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue } else { $env:NODE_EXTRA_CA_CERTS = $prevCa }
  }
}

<#
.SYNOPSIS
  Download a URL with the OS curl.exe (retries, connect timeout, revocation
  best-effort for TLS-inspecting proxies). Falls back to a TLS 1.2 WebClient only
  when curl.exe is absent. Returns 0 on success, 1 on failure, 124 on timeout.
  MY_AGENT_INSTALL_OFFLINE=1 blocks every download (offline verification).
#>
function Invoke-CqrDownload {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$TimeoutSec = 600
  )
  if ($env:MY_AGENT_INSTALL_OFFLINE -eq '1') {
    Write-Host "DOWNLOAD_FAILED: offline install mode blocks network download ($Uri)"
    return 1
  }
  $partial = $OutFile + '.partial'
  Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutFile) -ErrorAction SilentlyContinue | Out-Null
  Write-Host "download: $Uri -> $OutFile"
  $curl = Get-CqrSystemTool 'curl.exe'
  if ($curl) {
    $common = @('--fail', '--location', '--silent', '--show-error', '--connect-timeout', '20', '--max-time', [string]$TimeoutSec,
      '--output', $partial, '--write-out', 'HTTP %{http_code} bytes=%{size_download} time=%{time_total}s\n')
    $code = Invoke-CqrNativeTimed -FilePath $curl -ArgumentList ($common + @('--retry', '3', '--retry-all-errors', '--ssl-revoke-best-effort', $Uri)) -TimeoutSec ($TimeoutSec + 120)
    if ($code -eq 2 -or $code -eq 4) {
      Write-Host 'download: this curl.exe rejected --retry-all-errors/--ssl-revoke-best-effort; retrying with basic options'
      $code = Invoke-CqrNativeTimed -FilePath $curl -ArgumentList ($common + @('--retry', '3', $Uri)) -TimeoutSec ($TimeoutSec + 120)
    }
    if ($code -ne 0) {
      Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
      if ($code -eq 28 -or $code -eq 124) { Write-Host "DOWNLOAD_FAILED: timed out ($Uri)"; return 124 }
      Write-Host "DOWNLOAD_FAILED: curl exit $code ($Uri)"
      return 1
    }
  } else {
    Write-Host 'download: curl.exe not found in System32; using TLS 1.2 WebClient'
    $job = Start-Job -ScriptBlock {
      param($u, $o)
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      (New-Object Net.WebClient).DownloadFile($u, $o)
    } -ArgumentList $Uri, $partial
    if (-not (Wait-Job $job -Timeout ([int][Math]::Max(1, $TimeoutSec)))) {
      Stop-Job $job -ErrorAction SilentlyContinue
      Remove-Job $job -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
      Write-Host "DOWNLOAD_FAILED: timed out ($Uri)"
      return 124
    }
    $failed = ($job.State -eq 'Failed')
    if ($failed) {
      $reason = $job.ChildJobs[0].JobStateInfo.Reason
      Write-Host ("DOWNLOAD_FAILED: " + $(if ($reason) { $reason.Message } else { 'WebClient failed' }) + " ($Uri)")
    }
    Remove-Job $job -Force -ErrorAction SilentlyContinue
    if ($failed) { Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue; return 1 }
  }
  Move-Item -LiteralPath $partial -Destination $OutFile -Force
  return 0
}

<#
.SYNOPSIS
  Extract an archive with the OS tar.exe (zip or tar). Expand-Archive is used
  only for .zip files when tar.exe is missing. Throws ARCHIVE_EXTRACT_FAILED.
#>
function Expand-CqrArchive {
  param(
    [Parameter(Mandatory = $true)][string]$Archive,
    [Parameter(Mandatory = $true)][string]$Destination,
    [int]$TimeoutSec = 900
  )
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  $tar = Get-CqrSystemTool 'tar.exe'
  if ($tar) {
    $code = Invoke-CqrNativeTimed -FilePath $tar -ArgumentList @('-xf', $Archive, '-C', $Destination) -TimeoutSec $TimeoutSec
    if ($code -ne 0) { throw "ARCHIVE_EXTRACT_FAILED: tar exit $code ($Archive): $($script:CqrLastNativeOutput.Trim())" }
    return
  }
  if ($Archive -notmatch '\.zip$') { throw "ARCHIVE_EXTRACT_FAILED: tar.exe is required to extract $Archive" }
  Write-Host 'extract: tar.exe not found in System32; using Expand-Archive'
  try {
    Expand-Archive -LiteralPath $Archive -DestinationPath $Destination -Force
  } catch {
    throw "ARCHIVE_EXTRACT_FAILED: Expand-Archive ($Archive): $($_.Exception.Message)"
  }
}

function Get-CqrRuntimeCatalog([string]$Root) {
  $path = Join-Path $Root 'core\config\defaults\optional-runtimes.json'
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  try { return ([IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json) } catch { return $null }
}

<#
.SYNOPSIS
  Pin object ({version, url, sha256, file, ...}) of one optional runtime from
  core\config\defaults\optional-runtimes.json. The catalog is the only place
  optional runtime versions/URLs/SHA-256 values are written.
#>
function Get-CqrRuntimePin {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$Id
  )
  $catalog = Get-CqrRuntimeCatalog $Root
  if (-not $catalog) { throw "RUNTIME_PIN_MISSING:${Id}: optional-runtimes.json is missing or unreadable" }
  $hit = @($catalog.optional_runtimes | Where-Object { [string]$_.id -eq $Id } | Select-Object -First 1)
  if ($hit.Count -eq 0 -or -not $hit[0].pin) { throw "RUNTIME_PIN_MISSING:${Id}: no pin in optional-runtimes.json" }
  return $hit[0].pin
}

<#
.SYNOPSIS
  Read/write the small .cqr-pin.json marker that records which pinned build is
  installed in a runtime folder. A marker mismatch means "reinstall the pin".
#>
function Read-CqrPinMarker([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try { return ([IO.File]::ReadAllText($Path, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json) } catch { return $null }
}

function Test-CqrPinMarker {
  param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][hashtable]$Expected)
  $doc = Read-CqrPinMarker $Path
  if (-not $doc) { return $false }
  foreach ($k in $Expected.Keys) {
    if ([string]$doc.$k -ne [string]$Expected[$k]) { return $false }
  }
  return $true
}

function Write-CqrPinMarker {
  param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][hashtable]$Values)
  $doc = [ordered]@{}
  foreach ($k in @($Values.Keys | Sort-Object)) { $doc[$k] = [string]$Values[$k] }
  $doc['installed_at'] = (Get-Date -Format o)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
  [IO.File]::WriteAllText($Path, ($doc | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
}

function Get-CqrFileSha256([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-CqrCacheRoot {
  $cache = if ($env:MY_AGENT_INSTALL_CACHE) { $env:MY_AGENT_INSTALL_CACHE } else { Join-Path (Get-CqrWorkBase) 'cache' }
  New-Item -ItemType Directory -Force -Path $cache | Out-Null
  return $cache
}

<#
.SYNOPSIS
  Return a verified local copy of a pinned download. The SHA-256 is the cache key:
  C:\ProgramData\MYAgent\cache\<sha256>\<file>. A cached file is reused only after
  its hash is re-checked; otherwise it is downloaded with Invoke-CqrDownload and
  verified. Throws DOWNLOAD_FAILED / DOWNLOAD_HASH_MISMATCH / RUNTIME_PIN_INVALID.
#>
function Get-CqrPinnedArtifact {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$Sha256,
    [Parameter(Mandatory = $true)][string]$FileName,
    [int]$TimeoutSec = 900
  )
  $sha = $Sha256.Trim().ToLowerInvariant()
  if ($sha -notmatch '^[0-9a-f]{64}$') { throw "RUNTIME_PIN_INVALID: sha256 '$Sha256' for $FileName" }
  if (-not $FileName -or $FileName -match '[\\/]') { throw "RUNTIME_PIN_INVALID: file name '$FileName'" }
  $dir = Join-Path (Get-CqrCacheRoot) $sha
  $file = Join-Path $dir $FileName
  if (Test-Path -LiteralPath $file -PathType Leaf) {
    $have = Get-CqrFileSha256 $file
    if ($have -eq $sha) {
      Write-Host "cache: hit $file (sha256 ok)"
      return $file
    }
    Write-Host "cache: $file has sha256 $have (expected $sha) - downloading again"
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  }
  $code = Invoke-CqrDownload -Uri $Url -OutFile $file -TimeoutSec $TimeoutSec
  if ($code -eq 124) { throw "DOWNLOAD_FAILED: timed out after ${TimeoutSec}s ($Url)" }
  if ($code -ne 0) { throw "DOWNLOAD_FAILED: $Url" }
  $got = Get-CqrFileSha256 $file
  if ($got -ne $sha) {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    throw "DOWNLOAD_HASH_MISMATCH: $FileName expected sha256 $sha but got $got ($Url)"
  }
  Write-Host "cache: stored $file (sha256 ok)"
  return $file
}

<#
.SYNOPSIS
  Download independent pinned artifacts into the SHA cache, at most MaxParallel at
  a time (each in its own PowerShell job). Extraction/npm/pip stay sequential in
  the bootstraps, which then hit the cache. Failures here are only warnings: the
  bootstrap retries the download itself and reports the real failure code.
#>
function Invoke-CqrPrefetchArtifacts {
  param(
    [object[]]$Artifacts = @(),
    [int]$MaxParallel = 3,
    [int]$TimeoutSec = 1800
  )
  $list = @($Artifacts | Where-Object { $_ -and $_.Url -and $_.Sha256 -and $_.FileName })
  if ($list.Count -eq 0) { return }
  if ($MaxParallel -lt 1) { $MaxParallel = 1 }
  $native = $script:CqrNativeScriptPath
  if (-not $native) { $native = Join-Path $PSScriptRoot 'cqr-native.ps1' }
  $queue = New-Object System.Collections.Queue
  foreach ($a in $list) { $queue.Enqueue($a) }
  $running = New-Object System.Collections.Generic.List[object]
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $started = Get-Date
  Write-Host ("prefetch: {0} pinned download(s), up to {1} at a time" -f $list.Count, $MaxParallel)
  while ($queue.Count -gt 0 -or $running.Count -gt 0) {
    while ($queue.Count -gt 0 -and $running.Count -lt $MaxParallel) {
      $a = $queue.Dequeue()
      $job = Start-Job -ScriptBlock {
        param($nativePath, $u, $s, $f, $t)
        $ErrorActionPreference = 'Stop'
        . $nativePath
        try {
          $p = Get-CqrPinnedArtifact -Url $u -Sha256 $s -FileName $f -TimeoutSec $t
          "PREFETCH_OK $p"
        } catch {
          "PREFETCH_FAIL $($_.Exception.Message)"
        }
      } -ArgumentList $native, ([string]$a.Url), ([string]$a.Sha256), ([string]$a.FileName), 900
      [void]$running.Add([pscustomobject]@{ Job = $job; Name = [string]$a.FileName })
    }
    Start-Sleep -Milliseconds 300
    foreach ($r in $running.ToArray()) {
      if (@('Completed', 'Failed', 'Stopped') -notcontains [string]$r.Job.State) { continue }
      $jobOut = @(Receive-Job -Job $r.Job -ErrorAction SilentlyContinue 6>&1 2>&1)
      foreach ($line in $jobOut) { Write-Host ("prefetch[{0}] {1}" -f $r.Name, [string]$line) }
      Remove-Job -Job $r.Job -Force -ErrorAction SilentlyContinue
      [void]$running.Remove($r)
    }
    if ((Get-Date) -gt $deadline) {
      foreach ($r in $running.ToArray()) {
        Write-Host "prefetch[$($r.Name)] timed out; the bootstrap will retry it"
        Stop-Job -Job $r.Job -ErrorAction SilentlyContinue
        Remove-Job -Job $r.Job -Force -ErrorAction SilentlyContinue
      }
      break
    }
  }
  Write-Host ("prefetch: done in {0} ms" -f [int]((Get-Date) - $started).TotalMilliseconds)
}

function Read-CqrBundleManifest([string]$Tar) {
  $manifest = $Tar + '.json'
  if (-not (Test-Path -LiteralPath $manifest)) { return $null }
  return ([IO.File]::ReadAllText($manifest, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json)
}

<#
.SYNOPSIS
  Extract a publish-time bundle tar (nm.tar / runtime\node\node_modules.tar) and
  verify its SHA-256 and file count against the sibling <tar>.json manifest.
#>
function Expand-CqrBundleTar {
  param(
    [Parameter(Mandatory = $true)][string]$Tar,
    [Parameter(Mandatory = $true)][string]$Destination,
    [string]$Code = 'CORE_BUNDLE_INCOMPLETE'
  )
  $manifest = Read-CqrBundleManifest $Tar
  if (-not $manifest) { throw "${Code}: bundle manifest missing ($Tar.json)" }
  $actual = (Get-FileHash -LiteralPath $Tar -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne ([string]$manifest.sha256).ToLowerInvariant()) {
    throw "${Code}: bundle hash mismatch for $Tar (expected $($manifest.sha256), got $actual)"
  }
  Expand-CqrArchive -Archive $Tar -Destination $Destination
  $count = @(Get-ChildItem -LiteralPath $Destination -Recurse -File -Force -ErrorAction Stop).Count
  if ($count -ne [int]$manifest.files) {
    throw "${Code}: extracted file count mismatch for $Tar (expected $($manifest.files), got $count)"
  }
  Write-Host "bundle: verified $Tar (sha256 ok, $count files) -> $Destination"
}

<#
.SYNOPSIS
  Structured progress protocol read by install-ui.ps1:
  ##CQR-STEP id=<id> state=start|ok|fail|skip weight=<n> [ms=<n>] label=<text>
#>
function Write-CqrStep {
  param(
    [Parameter(Mandatory = $true)][string]$Id,
    [Parameter(Mandatory = $true)][ValidateSet('start', 'ok', 'fail', 'skip')][string]$State,
    [int]$Weight = 1,
    [string]$Label = ''
  )
  $now = Get-Date
  $msPart = ''
  if ($State -eq 'start') {
    $script:CqrStepStarted[$Id] = $now
  } else {
    $ms = 0
    if ($script:CqrStepStarted.ContainsKey($Id)) { $ms = [int]($now - $script:CqrStepStarted[$Id]).TotalMilliseconds }
    [void]$script:CqrStepResults.Add([pscustomobject]@{ Id = $Id; State = $State; Ms = $ms; Weight = $Weight })
    $msPart = " ms=$ms"
  }
  Write-Host ('##CQR-STEP id={0} state={1} weight={2}{3} label={4}' -f $Id, $State, $Weight, $msPart, $Label)
}

function Write-CqrSummary {
  param([int]$ExitCode = 0)
  $total = [int]((Get-Date) - $script:CqrRunStarted).TotalMilliseconds
  $parts = @($script:CqrStepResults | ForEach-Object { '{0}:{1}:{2}' -f $_.Id, $_.State, $_.Ms })
  Write-Host ('##CQR-SUMMARY exit={0} total_ms={1} steps={2}' -f $ExitCode, $total, ($parts -join ','))
}
