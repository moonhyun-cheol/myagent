#requires -Version 5.1
# Shared optional-runtime catalog + install helpers (ASCII script; labels live in UTF-8 JSON).

function Get-OptionalRuntimeIds {
  return @('playwright', 'ffmpeg', 'markitdown', 'repomix', 'ast_grep')
}

function Get-OptionalRuntimeStepWeight([string]$Id) {
  switch ($Id) {
    'playwright' { return 20 }
    'ffmpeg' { return 8 }
    'markitdown' { return 8 }
    'repomix' { return 5 }
    'ast_grep' { return 3 }
    default { return 5 }
  }
}

<#
.SYNOPSIS
  Ordered install step plan shared by install.ps1 (emits ##CQR-STEP) and
  install-ui.ps1 (renders the list and weight-based progress before any output).
#>
function Get-CqrInstallStepPlan {
  param([string]$Root = '', [string[]]$Optional = @())
  $catalog = if ($Root) { Get-OptionalRuntimeCatalog $Root } else { $null }
  $labels = $null
  if ($catalog -and $catalog.installer_ui) { $labels = $catalog.installer_ui.steps }
  $plan = New-Object System.Collections.Generic.List[object]
  foreach ($step in @(
    @{ Id = 'preflight'; Weight = 5; Fallback = 'Preflight' },
    @{ Id = 'copy'; Weight = 30; Fallback = 'Copy product files' },
    @{ Id = 'node'; Weight = 5; Fallback = 'Node/npm check' },
    @{ Id = 'core_restore'; Weight = 20; Fallback = 'Restore core components' },
    @{ Id = 'core_verify'; Weight = 10; Fallback = 'Verify core components (canvas)' }
  )) {
    $label = if ($labels -and $labels.($step.Id)) { [string]$labels.($step.Id) } else { $step.Fallback }
    [void]$plan.Add([pscustomobject]@{ Id = $step.Id; Weight = $step.Weight; Label = $label })
  }
  foreach ($id in @(Get-OptionalRuntimeIds)) {
    if (@($Optional) -notcontains $id) { continue }
    $label = $id
    if ($catalog) {
      $hit = @($catalog.optional_runtimes | Where-Object { [string]$_.id -eq $id } | Select-Object -First 1)
      if ($hit.Count -gt 0 -and $hit[0].label) { $label = [string]$hit[0].label }
    }
    [void]$plan.Add([pscustomobject]@{ Id = "opt_$id"; Weight = (Get-OptionalRuntimeStepWeight $id); Label = $label })
  }
  $finishLabel = if ($labels -and $labels.finish) { [string]$labels.finish } else { 'Finish' }
  [void]$plan.Add([pscustomobject]@{ Id = 'finish'; Weight = 5; Label = $finishLabel })
  return $plan.ToArray()
}

<#
.SYNOPSIS
  {version, sha256} recorded for one optional runtime: the catalog pin version and
  the pinned artifact SHA-256 (or the lock file SHA-256 for lock-based installs).
#>
function Get-OptionalRuntimePinInfo([string]$Root, [string]$Id) {
  $info = [ordered]@{ version = $null; sha256 = $null }
  $catalog = Get-OptionalRuntimeCatalog $Root
  if (-not $catalog) { return $info }
  $hit = @($catalog.optional_runtimes | Where-Object { [string]$_.id -eq $Id } | Select-Object -First 1)
  if ($hit.Count -eq 0 -or -not $hit[0].pin) { return $info }
  $pin = $hit[0].pin
  if ($pin.version) { $info.version = [string]$pin.version }
  if ($pin.sha256) {
    $info.sha256 = ([string]$pin.sha256).ToLowerInvariant()
  } elseif ($pin.lock) {
    $lock = Join-Path $Root ([string]$pin.lock)
    if (Test-Path -LiteralPath $lock) { $info.sha256 = (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLowerInvariant() }
  }
  return $info
}

<#
.SYNOPSIS
  Pinned downloads (url/sha256/file) needed by the selected optional runtimes, for
  the parallel SHA-cache prefetch. Lock-based installs (npm/pip) are not listed.
#>
function Get-OptionalRuntimePrefetchList([string]$Root, [string[]]$Selected = @()) {
  $out = New-Object System.Collections.Generic.List[object]
  $catalog = Get-OptionalRuntimeCatalog $Root
  if (-not $catalog) { return @() }
  foreach ($id in @($Selected)) {
    $hit = @($catalog.optional_runtimes | Where-Object { [string]$_.id -eq $id } | Select-Object -First 1)
    if ($hit.Count -eq 0 -or -not $hit[0].pin) { continue }
    $pin = $hit[0].pin
    foreach ($p in @($pin, $pin.uv, $pin.python)) {
      if ($p -and $p.url -and $p.sha256 -and $p.file) {
        [void]$out.Add([pscustomobject]@{ Url = [string]$p.url; Sha256 = [string]$p.sha256; FileName = [string]$p.file })
      }
    }
  }
  return $out.ToArray()
}

function Resolve-OptionalRuntimeFailureCode([string[]]$Lines = @()) {
  $pattern = '\b(DOWNLOAD_HASH_MISMATCH|DOWNLOAD_FAILED|RUNTIME_PREREQ_MISSING(?::[a-z_]+)?|RUNTIME_PIN_MISSING(?::[a-z_]+)?|RUNTIME_PIN_INVALID|NPM_FILE_LOCKED|NPM_INSTALL_FAILED|PIP_INSTALL_FAILED|ARCHIVE_EXTRACT_FAILED)\b'
  foreach ($line in @($Lines)) {
    $m = [regex]::Match([string]$line, $pattern)
    if ($m.Success) { return $m.Groups[1].Value }
  }
  return 'OPTIONAL_INSTALL_FAILED'
}

function Write-OptionalRuntimeResultLine([object]$Result) {
  $ver = if ($Result.installed_version) { [string]$Result.installed_version } else { '-' }
  $code = if ($Result.failure_code) { [string]$Result.failure_code } else { '-' }
  Write-Host ('##CQR-RUNTIME id={0} state={1} version={2} ms={3} code={4}' -f $Result.id, $Result.state, $ver, [int]$Result.duration_ms, $code)
}

function Write-OptionalRuntimeStep([string]$Id, [string]$State, [int]$Weight, [string]$Label) {
  if (Get-Command Write-CqrStep -ErrorAction SilentlyContinue) {
    Write-CqrStep -Id $Id -State $State -Weight $Weight -Label $Label
  } else {
    Write-Host ('##CQR-STEP id={0} state={1} weight={2} label={3}' -f $Id, $State, $Weight, $Label)
  }
}

function Test-OptionalRuntimeCommand {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$ArgumentList = @('--version'),
    [int]$TimeoutSec = 20
  )
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
  try {
    if (-not (Get-Command Invoke-CqrNativeTimed -ErrorAction SilentlyContinue)) {
      . (Join-Path $Root 'tools\cqr-native.ps1')
    }
    return (Invoke-CqrNativeTimed -FilePath $FilePath -ArgumentList $ArgumentList -TimeoutSec $TimeoutSec -WorkingDirectory $Root) -eq 0
  } catch {
    return $false
  }
}

function Test-OptionalRuntimeInstalled {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$Id
  )
  switch ($Id) {
    'playwright' {
      $pkg = Join-Path $Root 'runtime\playwright\package\node_modules\playwright\package.json'
      $marker = Join-Path $Root 'runtime\playwright\browsers\.chromium-installed'
      $versionOk = $false
      if (Test-Path -LiteralPath $pkg) {
        try { $versionOk = ([string]((Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version) -eq '1.52.0') } catch { $versionOk = $false }
      }
      $browser = @(Get-ChildItem -LiteralPath (Join-Path $Root 'runtime\playwright\browsers') -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -in @('chrome.exe', 'headless_shell.exe') } | Select-Object -First 1)
      return $versionOk -and (Test-Path -LiteralPath $marker) -and $browser.Count -gt 0
    }
    'ffmpeg' { return Test-OptionalRuntimeCommand -Root $Root -FilePath (Join-Path $Root 'runtime\ffmpeg\ffmpeg.exe') -ArgumentList @('-version') }
    'markitdown' { return Test-OptionalRuntimeCommand -Root $Root -FilePath (Join-Path $Root 'runtime\oss-sidecars\venv\Scripts\markitdown.exe') -ArgumentList @('--help') -TimeoutSec 120 }
    'repomix' {
      $packageRoot = Join-Path $Root 'runtime\oss-sidecars\node_modules\repomix'
      $pkgPath = Join-Path $packageRoot 'package.json'
      $nodeExe = Join-Path $Root 'runtime\node\node.exe'
      if (-not (Test-Path -LiteralPath $pkgPath) -or -not (Test-Path -LiteralPath $nodeExe)) { return $false }
      try {
        $pkg = [IO.File]::ReadAllText($pkgPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
        $binRel = if ($pkg.bin -is [string]) { [string]$pkg.bin } else { [string]$pkg.bin.repomix }
        if (-not $binRel) { return $false }
        return Test-OptionalRuntimeCommand -Root $Root -FilePath $nodeExe -ArgumentList @((Join-Path $packageRoot $binRel), '--version')
      } catch { return $false }
    }
    'ast_grep' { return Test-OptionalRuntimeCommand -Root $Root -FilePath (Join-Path $Root 'runtime\oss-sidecars\bin\ast-grep.exe') -ArgumentList @('--version') }
    default { return $false }
  }
}

function Expand-OptionalRuntimeId([string]$Id) {
  $clean = ([string]$Id).Trim().ToLowerInvariant()
  if ($clean -eq 'oss_sidecars') { return @('markitdown', 'repomix', 'ast_grep') }
  return @($clean)
}

function Get-OptionalRuntimeCatalogPath([string]$Root) {
  if (-not $Root) { return $null }
  return Join-Path $Root 'core\config\defaults\optional-runtimes.json'
}

function Get-OptionalRuntimeCatalog([string]$Root) {
  $path = Get-OptionalRuntimeCatalogPath $Root
  if (-not $path -or -not (Test-Path -LiteralPath $path)) { return $null }
  try {
    $raw = [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false))
    return $raw | ConvertFrom-Json
  } catch {
    return $null
  }
}

function ConvertTo-OptionalRuntimeIdList([string]$Csv) {
  if (-not $Csv) { return @() }
  $valid = Get-OptionalRuntimeIds
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($part in $Csv.Split(@(',', ';'), [StringSplitOptions]::RemoveEmptyEntries)) {
    foreach ($id in @(Expand-OptionalRuntimeId $part)) {
      if ($id -and ($valid -contains $id) -and -not $out.Contains($id)) {
        [void]$out.Add($id)
      }
    }
  }
  return @($out)
}

function Get-OptionalRuntimeSelectionPath([string]$Root) {
  return Join-Path $Root 'data\config\optional-runtimes.json'
}

function Read-OptionalRuntimeSelection([string]$Root) {
  $path = Get-OptionalRuntimeSelectionPath $Root
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  try {
    $raw = [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false))
    return $raw | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Get-DefaultOptionalRuntimeIds([string]$Root) {
  # Missing/corrupt catalog data must not trigger any implicit network install.
  # A valid catalog below may still opt in explicitly safe defaults.
  $fallback = @()
  $catalog = Get-OptionalRuntimeCatalog $Root
  if (-not $catalog) { return $fallback }
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($item in @($catalog.optional_runtimes)) {
    $id = [string]$item.id
    if ($id -and [bool]$item.default_selected) { [void]$out.Add($id) }
  }
  # A valid catalog may intentionally select nothing. Fall back only when the
  # catalog itself is unavailable or invalid, not when its default set is empty.
  return @($out)
}

function Test-OptionalRuntimeSelected {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$Id
  )
  # PowerShell treats $id and $Id as the same variable. Preserve the query before iterating.
  $requestedIds = @(Expand-OptionalRuntimeId $Id)
  $doc = Read-OptionalRuntimeSelection $Root
  $selected = New-Object System.Collections.Generic.List[string]
  if ($doc) {
    foreach ($raw in @($doc.selected)) {
      foreach ($id in @(Expand-OptionalRuntimeId $raw)) {
        if ($id -and -not $selected.Contains($id)) { [void]$selected.Add($id) }
      }
    }
  } else {
    foreach ($id in @(Get-DefaultOptionalRuntimeIds $Root)) {
      if ($id -and -not $selected.Contains($id)) { [void]$selected.Add($id) }
    }
  }
  foreach ($candidate in $requestedIds) {
    if ($selected -contains $candidate) { return $true }
  }
  return $false
}

function ConvertTo-JsonStringArray([string[]]$Items) {
  $bits = New-Object System.Collections.Generic.List[string]
  foreach ($item in @($Items)) {
    if ($null -eq $item) { continue }
    $s = [string]$item
    if (-not $s) { continue }
    [void]$bits.Add(('"' + ($s -replace '\\', '\\' -replace '"', '\"') + '"'))
  }
  if ($bits.Count -eq 0) { return '[]' }
  return '[' + ($bits -join ',') + ']'
}

function Save-OptionalRuntimeSelection {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [string[]]$Selected = @(),
    [string[]]$Installed = @(),
    [string[]]$Failed = @(),
    [object[]]$Results = @()
  )
  $valid = Get-OptionalRuntimeIds
  $sel = New-Object System.Collections.Generic.List[string]
  foreach ($id in @($Selected)) {
    foreach ($clean in @(Expand-OptionalRuntimeId $id)) {
      if ($clean -and ($valid -contains $clean) -and -not $sel.Contains($clean)) {
        [void]$sel.Add($clean)
      }
    }
  }
  $skipped = New-Object System.Collections.Generic.List[string]
  foreach ($id in $valid) {
    if (-not $sel.Contains($id)) { [void]$skipped.Add($id) }
  }
  $destDir = Join-Path $Root 'data\config'
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null
  $stamp = Get-Date -Format o
  # Per-runtime install record: installed_version, sha256, duration_ms,
  # failure_code and log_path (the run log that produced it).
  $runtimeMap = [ordered]@{}
  foreach ($r in @($Results)) {
    if (-not $r -or -not $r.id -or ($valid -notcontains [string]$r.id)) { continue }
    $runtimeMap[[string]$r.id] = [ordered]@{
      state = [string]$r.state
      installed_version = $r.installed_version
      sha256 = $r.sha256
      duration_ms = [int]$r.duration_ms
      failure_code = $r.failure_code
      log_path = $r.log_path
      at = $r.at
    }
  }
  $runtimesJson = if ($runtimeMap.Count -gt 0) { $runtimeMap | ConvertTo-Json -Depth 4 -Compress } else { '{}' }
  $logJson = if ($env:MY_AGENT_INSTALL_LOG) { '"' + ($env:MY_AGENT_INSTALL_LOG -replace '\\', '\\' -replace '"', '\"') + '"' } else { 'null' }
  $json = @"
{
  "version": 3,
  "selected": $(ConvertTo-JsonStringArray @($sel)),
  "requested": $(ConvertTo-JsonStringArray @($sel)),
  "installed": $(ConvertTo-JsonStringArray @($Installed)),
  "failed": $(ConvertTo-JsonStringArray @($Failed)),
  "skipped": $(ConvertTo-JsonStringArray @($skipped)),
  "runtimes": $runtimesJson,
  "log_path": $logJson,
  "updated_at": "$stamp"
}
"@
  $destPath = Get-OptionalRuntimeSelectionPath $Root
  $tempPath = $destPath + '.tmp'
  [IO.File]::WriteAllText($tempPath, $json.Trim() + "`n", [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tempPath -Destination $destPath -Force
}

function Resolve-OptionalRuntimeSelection {
  param(
    [string]$Root = '',
    [string]$OptionalRuntimes = '',
    [switch]$AllOptional,
    [switch]$ApplyCatalogDefaults
  )
  if ($env:MY_AGENT_INSTALL_SKIP_OPTIONAL -eq '1') { return @() }
  if ($AllOptional) { return Get-OptionalRuntimeIds }
  if ($OptionalRuntimes) { return ConvertTo-OptionalRuntimeIdList $OptionalRuntimes }
  if ($env:MY_AGENT_INSTALL_OPTIONAL) { return ConvertTo-OptionalRuntimeIdList $env:MY_AGENT_INSTALL_OPTIONAL }
  if ($ApplyCatalogDefaults) {
    $existing = Read-OptionalRuntimeSelection $Root
    if ($existing) {
      return ConvertTo-OptionalRuntimeIdList (@($existing.selected) -join ',')
    }
    return Get-DefaultOptionalRuntimeIds $Root
  }
  return @()
}

function Install-SelectedOptionalRuntimes {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [string[]]$Selected = @()
  )
  $map = @{
    playwright   = 'tools\bootstrap-playwright-if-needed.ps1'
    ffmpeg       = 'tools\bootstrap-ffmpeg-if-needed.ps1'
    markitdown   = 'tools\bootstrap-markitdown-if-needed.ps1'
    repomix      = 'tools\bootstrap-repomix-if-needed.ps1'
    ast_grep     = 'tools\bootstrap-ast-grep-if-needed.ps1'
  }
  $labels = @{
    playwright   = 'Installing Playwright (browser tools, ~300MB)...'
    ffmpeg       = 'Installing pinned ffmpeg (video attachments, ~220MB)...'
    markitdown   = 'Installing pinned MarkItDown + Python (Excel/PowerPoint/email, ~270MB)...'
    repomix      = 'Installing Repomix (repo pack, ~20MB)...'
    ast_grep     = 'Installing ast-grep (code structure search, ~15MB)...'
  }

  # Optional runtimes are best-effort: a failed/aborted optional (offline,
  # proxy, antivirus, or download timeout) must never abort the core install.
  # Run each optional bootstrap in an isolated child PowerShell process so a
  # child `exit` or terminating error cannot kill this installer, then downgrade
  # any non-zero result to a warning. Only the core (Node, npm deps) hard-fails.
  $psHost = $null
  try { $psHost = (Get-Process -Id $PID -ErrorAction SilentlyContinue).Path } catch { }
  if (-not $psHost -or -not (Test-Path -LiteralPath $psHost)) {
    $psHost = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  }
  if (-not (Test-Path -LiteralPath $psHost)) { $psHost = 'powershell.exe' }
  $optionalFailures = New-Object System.Collections.Generic.List[string]
  $optionalInstalled = New-Object System.Collections.Generic.List[string]
  $results = New-Object System.Collections.Generic.List[object]
  $stepLabels = @{}
  foreach ($s in @(Get-CqrInstallStepPlan -Root $Root -Optional @($Selected))) { $stepLabels[$s.Id] = $s.Label }

  # Independent pinned downloads go into the SHA cache first, up to 3 at a time;
  # extraction, npm and pip below stay sequential and then hit the cache.
  $prefetch = @(Get-OptionalRuntimePrefetchList -Root $Root -Selected @($Selected))
  if ($prefetch.Count -gt 0) {
    try {
      if (-not (Get-Command Invoke-CqrPrefetchArtifacts -ErrorAction SilentlyContinue)) { . (Join-Path $Root 'tools\cqr-native.ps1') }
      Invoke-CqrPrefetchArtifacts -Artifacts $prefetch -MaxParallel 3
    } catch {
      Write-Warning "optional prefetch skipped: $($_.Exception.Message)"
    }
  }

  foreach ($id in @(Get-OptionalRuntimeIds)) {
    $pinInfo = Get-OptionalRuntimePinInfo $Root $id
    if (@($Selected) -notcontains $id) {
      Write-Host ""
      Write-Host "[SKIP] $id (not selected)"
      if (Test-OptionalRuntimeInstalled -Root $Root -Id $id) {
        [void]$optionalInstalled.Add($id)
        $kept = [pscustomobject]@{ id = $id; state = 'kept'; installed_version = $pinInfo.version; sha256 = $pinInfo.sha256; duration_ms = 0; failure_code = $null; log_path = $env:MY_AGENT_INSTALL_LOG; at = (Get-Date -Format o) }
        [void]$results.Add($kept)
      }
      continue
    }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $childLines = New-Object System.Collections.Generic.List[string]
    $rel = $map[$id]
    $scriptPath = Join-Path $Root $rel
    $stepId = "opt_$id"
    $stepWeight = Get-OptionalRuntimeStepWeight $id
    $stepLabel = if ($stepLabels.ContainsKey($stepId)) { [string]$stepLabels[$stepId] } else { $id }
    Write-OptionalRuntimeStep $stepId 'start' $stepWeight $stepLabel
    if (-not (Test-Path -LiteralPath $scriptPath)) {
      Write-Host ""
      Write-Host "WARN: missing $rel - skipping $id"
      [void]$optionalFailures.Add($id)
      $missing = [pscustomobject]@{ id = $id; state = 'failed'; installed_version = $null; sha256 = $pinInfo.sha256; duration_ms = [int]$sw.ElapsedMilliseconds; failure_code = 'RUNTIME_PREREQ_MISSING:bootstrap'; log_path = $env:MY_AGENT_INSTALL_LOG; at = (Get-Date -Format o) }
      [void]$results.Add($missing)
      Write-OptionalRuntimeResultLine $missing
      Write-OptionalRuntimeStep $stepId 'fail' $stepWeight $stepLabel
      continue
    }
    Write-Host ""
    Write-Host $labels[$id]
    $code = 1
    $previousErrorAction = $ErrorActionPreference
    try {
      # Child tools legitimately write progress/notices to stderr. Keep those
      # records visible without allowing one optional installer to terminate the
      # required product transaction.
      $ErrorActionPreference = 'Continue'
      & $psHost -NoProfile -ExecutionPolicy Bypass -File $scriptPath -Root $Root 2>&1 |
        ForEach-Object { $s = [string]$_; [void]$childLines.Add($s); Write-Host $s }
      if ($null -ne $LASTEXITCODE) { $code = [int]$LASTEXITCODE }
    } catch {
      Write-Warning "optional runtime '$id' could not start: $($_.Exception.Message)"
      $code = 1
    } finally {
      $ErrorActionPreference = $previousErrorAction
    }
    $sw.Stop()
    if ($code -ne 0 -or -not (Test-OptionalRuntimeInstalled -Root $Root -Id $id)) {
      $failureCode = Resolve-OptionalRuntimeFailureCode @($childLines)
      Write-Warning "optional runtime '$id' did not finish (exit $code, $failureCode). The core app is still installed; to add it later, run install.bat again with internet access and check it."
      [void]$optionalFailures.Add($id)
      $failed = [pscustomobject]@{ id = $id; state = 'failed'; installed_version = $null; sha256 = $pinInfo.sha256; duration_ms = [int]$sw.ElapsedMilliseconds; failure_code = $failureCode; log_path = $env:MY_AGENT_INSTALL_LOG; at = (Get-Date -Format o) }
      [void]$results.Add($failed)
      Write-OptionalRuntimeResultLine $failed
      Write-OptionalRuntimeStep $stepId 'fail' $stepWeight $stepLabel
    } else {
      [void]$optionalInstalled.Add($id)
      $ok = [pscustomobject]@{ id = $id; state = 'installed'; installed_version = $pinInfo.version; sha256 = $pinInfo.sha256; duration_ms = [int]$sw.ElapsedMilliseconds; failure_code = $null; log_path = $env:MY_AGENT_INSTALL_LOG; at = (Get-Date -Format o) }
      [void]$results.Add($ok)
      Write-OptionalRuntimeResultLine $ok
      Write-OptionalRuntimeStep $stepId 'ok' $stepWeight $stepLabel
    }
  }

  if ($optionalFailures.Count -gt 0) {
    Write-Host ""
    Write-Host ("Optional runtimes not installed: " + ($optionalFailures -join ', '))
    Write-Host "These are optional and the core app is installed. To add them, run install.bat again with internet access."
  }
  return [pscustomobject]@{ Installed = @($optionalInstalled); Failed = @($optionalFailures); Results = $results.ToArray() }
}
