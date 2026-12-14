#requires -Version 5.1
<#
.SYNOPSIS
  Progress window for MY Agent install (core is offline; extras only if checked).
.DESCRIPTION
  Runs tools/install/install.ps1 as a child process. The window never shows raw
  log text: it reads only the structured ##CQR-STEP / ##CQR-SUMMARY lines and
  renders (a) one Korean status line, (b) the step list with state glyphs and
  durations, (c) elapsed time plus the full absolute log path with
  "open log folder" / "copy path" buttons. All Korean strings live in
  core/config/defaults/optional-runtimes.json (installer_ui) because this file
  must stay ASCII for Windows PowerShell 5.1.
  All WinForms handlers are wrapped: an unhandled error inside a Timer tick
  surfaces as a .NET "JIT debugging" crash dialog instead of an install message,
  so every handler catches its own failures and reports them in the window.
#>
param(
  [string]$SourceDir = (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent),
  [string]$TargetDir = '',
  [switch]$SmokeTest,
  [int]$SmokeExitCode = 0,
  [string]$OptionalRuntimes = '',
  [switch]$SkipFeaturePrompt,
  [switch]$AllOptional
)
. (Join-Path $PSScriptRoot 'optional-runtimes.ps1')
. (Join-Path $PSScriptRoot 'install-paths.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'cqr-native.ps1')

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

function Get-FullPathSafe([string]$p) {
  if (-not $p) { return $null }
  return [IO.Path]::GetFullPath($p).TrimEnd('\')
}

function Test-IsDriveRoot([string]$target) {
  $t = Get-FullPathSafe $target
  if (-not $t) { return $false }
  $root = Get-FullPathSafe ([IO.Path]::GetPathRoot($t))
  return $t -eq $root
}

function Test-InstallFolderWritable([string]$folder) {
  return (Test-InstallPathCandidateWritable $folder)
}

function Test-IsProtectedSystemFolder([string]$target) {
  $t = Get-FullPathSafe $target
  if (-not $t) { return $false }
  $roots = @(
    ${env:ProgramFiles},
    ${env:ProgramFiles(x86)},
    $env:windir,
    $env:ProgramData
  )
  foreach ($r in $roots) {
    if (-not $r) { continue }
    $p = Get-FullPathSafe $r
    if (-not $p) { continue }
    if ($t -eq $p) { return $true }
    if ($t.Length -gt $p.Length -and $t.StartsWith($p + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

function Test-IsElevated {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-IsShellDumpFolder([string]$target) {
  $t = Get-FullPathSafe $target
  if (-not $t) { return $false }
  $folders = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('CommonDesktopDirectory'),
    [Environment]::GetFolderPath('MyDocuments'),
    [Environment]::GetFolderPath('UserProfile')
  )
  $folders += (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads')
  foreach ($f in $folders) {
    if (-not $f) { continue }
    if ($t -eq (Get-FullPathSafe $f)) { return $true }
  }
  return $false
}

<#
.SYNOPSIS
  Look up an installer_ui string (dotted key, e.g. 'causes.NPM_FILE_LOCKED') and
  substitute {name} placeholders. Falls back to the given English text.
#>
function Get-UiText([string]$Key, [string]$Fallback = '', [hashtable]$Vars = @{}) {
  $text = $null
  try {
    $node = $script:uiText
    foreach ($part in $Key.Split('.')) {
      if ($null -eq $node) { break }
      $node = $node.$part
    }
    if ($null -ne $node -and [string]$node) { $text = [string]$node }
  } catch { $text = $null }
  if (-not $text) { $text = $Fallback }
  foreach ($k in @($Vars.Keys)) { $text = $text.Replace('{' + $k + '}', [string]$Vars[$k]) }
  return $text
}

<#
.SYNOPSIS
  Map installer output to one cause code (ASCII patterns only; the Korean text
  for each code comes from installer_ui.causes).
#>
function Resolve-InstallFailureCode([string]$Blob) {
  if (-not $Blob) { return 'UNKNOWN' }
  if ($Blob -like '*WEBVIEW2_RUNTIME_MISSING*') { return 'WEBVIEW2_RUNTIME_MISSING' }
  if ($Blob -like '*INSTALL_DISK_SPACE_LOW*') { return 'INSTALL_DISK_SPACE_LOW' }
  if ($Blob -like '*INSTALL_DISK_SPACE_UNKNOWN*') { return 'INSTALL_DISK_SPACE_UNKNOWN' }
  if ($Blob -like '*INSTALL_TARGET_IN_USE*') { return 'INSTALL_TARGET_IN_USE' }
  if ($Blob -like '*INSTALL_ALREADY_RUNNING*') { return 'INSTALL_ALREADY_RUNNING' }
  if ($Blob -like '*INSTALL_PATH_TOO_LONG*') { return 'INSTALL_PATH_TOO_LONG' }
  if ($Blob -like '*INSTALL_OS_UNSUPPORTED*') { return 'INSTALL_OS_UNSUPPORTED' }
  if ($Blob -like '*CANVAS_BINARY_MISSING*') { return 'CANVAS_BINARY_MISSING' }
  if ($Blob -like '*NPM_FILE_LOCKED*') { return 'NPM_FILE_LOCKED' }
  if ($Blob -like '*RUNTIME_PREREQ_MISSING*') { return 'RUNTIME_PREREQ_MISSING' }
  if ($Blob -match 'CORE_BUNDLE_|CORE_DEPENDENC|CORE_RESTORE_SCRIPT_MISSING|INSTALL_PAYLOAD_FILE_MISSING') { return 'CORE_BUNDLE_INCOMPLETE' }
  if ($Blob -like '*cannot be the same folder*' -or $Blob -like '*cannot be inside the unzipped*' -or $Blob -like '*cannot be inside the target*' -or $Blob -like '*cannot be inside the source*') { return 'SAME_OR_INSIDE_SOURCE' }
  if ($Blob -like '*Do not install onto Desktop*' -or $Blob -like '*Documents, Downloads*') { return 'SHELL_FOLDER' }
  if ($Blob -like '*RUN_AS_ADMIN*' -or $Blob -like '*Do not run install*' -or $Blob -like '*as administrator*') { return 'RUN_AS_ADMIN' }
  if ($Blob -like '*Program Files*' -or $Blob -like '*ProgramData (*') { return 'SYSTEM_FOLDER' }
  if ($Blob -like '*does not allow create, rename, and delete*' -or $Blob -like '*not fully writable*' -or $Blob -like '*not writable*' -or $Blob -like '*no write permission*') { return 'FOLDER_NOT_WRITABLE' }
  if ($Blob -like '*drive root*') { return 'DRIVE_ROOT' }
  if ($Blob -like '*is not a batch file*' -or $Blob -like '*tsclient*' -or $Blob -clike '*UNC/*' -or $Blob -clike '*UNC path*') { return 'NETWORK_SOURCE' }
  if ($Blob -like '*is not recognized*') { return 'NODE_START_FAILED' }
  if ($Blob -match 'DOWNLOAD_FAILED|internet|download|WebRequest|ENOTFOUND|ETIMEDOUT|timed out') { return 'DOWNLOAD_FAILED' }
  return 'UNKNOWN'
}

$sourceFull = Get-FullPathSafe $SourceDir
$script:uiCatalog = Get-OptionalRuntimeCatalog $sourceFull
$script:uiText = if ($script:uiCatalog) { $script:uiCatalog.installer_ui } else { $null }
$uiTitle = Get-UiText 'title' 'MY Agent Installer'

if (Test-IsElevated) {
  [void][System.Windows.Forms.MessageBox]::Show(
    (Get-UiText 'admin_block' "Do not run install.bat as administrator.`r`n`r`nClose this message and double-click install.bat normally (without `"Run as administrator`")."),
    $uiTitle,
    [System.Windows.Forms.MessageBoxButtons]::OK,
    [System.Windows.Forms.MessageBoxIcon]::Warning
  )
  exit 1
}

try {
  $script:defaultPath = if ($TargetDir) { $TargetDir } else { Get-DefaultInstallPath -AvoidPath $sourceFull }
} catch {
  [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, $uiTitle, 'OK', 'Error')
  exit 1
}
$defaultPath = $script:defaultPath

if (-not $TargetDir) {
  $defaultOk = Test-InstallFolderWritable $defaultPath
  if (-not $defaultOk) {
    [void][System.Windows.Forms.MessageBox]::Show(
      (Get-UiText 'default_not_writable' "This Windows account cannot create, rename, or delete files in the default install folder:`r`n{path}" @{ path = $defaultPath }),
      $uiTitle,
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    )
    exit 1
  }

  $choice = [System.Windows.Forms.MessageBox]::Show(
    (Get-UiText 'confirm_folder' "MY Agent will be installed in this folder:`r`n{path}`r`n`r`nYes = Install here`r`nNo = Choose a different folder`r`nCancel = Quit" @{ path = $defaultPath }),
    $uiTitle,
    [System.Windows.Forms.MessageBoxButtons]::YesNoCancel,
    [System.Windows.Forms.MessageBoxIcon]::Information
  )
  if ($choice -eq [System.Windows.Forms.DialogResult]::Cancel) {
    exit 1
  }
  if ($choice -eq [System.Windows.Forms.DialogResult]::Yes) {
    $TargetDir = $defaultPath
  }
}

if (-not $TargetDir) {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = Get-UiText 'folder_dialog' 'Select an install folder. Do not choose a drive root (C:\), the Desktop, or the extracted installer folder.'
  $dialog.SelectedPath = $defaultPath
  $dialog.ShowNewFolderButton = $true
  while ($true) {
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) {
      exit 1
    }
    $picked = Get-FullPathSafe $dialog.SelectedPath
    $badSame = $sourceFull -and ($picked -eq $sourceFull)
    $badInside = $sourceFull -and $picked.Length -gt $sourceFull.Length -and $picked.StartsWith($sourceFull + '\', [StringComparison]::OrdinalIgnoreCase)
    $badSourceInside = $sourceFull -and $sourceFull.Length -gt $picked.Length -and $sourceFull.StartsWith($picked + '\', [StringComparison]::OrdinalIgnoreCase)
    $badDump = Test-IsShellDumpFolder $picked
    $badRoot = Test-IsDriveRoot $picked
    $badSystem = Test-IsProtectedSystemFolder $picked
    if (-not $badSame -and -not $badInside -and -not $badSourceInside -and -not $badDump -and -not $badRoot -and -not $badSystem) {
      if (-not (Test-InstallFolderWritable $picked)) {
        [void][System.Windows.Forms.MessageBox]::Show(
          (Get-UiText 'picked_not_writable' "This Windows account cannot create, rename, or delete files in:`r`n{path}`r`n`r`nRecommended:`r`n{default}" @{ path = $picked; default = $defaultPath }),
          $uiTitle,
          [System.Windows.Forms.MessageBoxButtons]::OK,
          [System.Windows.Forms.MessageBoxIcon]::Warning
        )
        continue
      }
      $TargetDir = $dialog.SelectedPath
      break
    }
    $hintKey = if ($badRoot) { 'hint_root' } elseif ($badSystem) { 'hint_system' } elseif ($badDump) { 'hint_dump' } else { 'hint_source' }
    [void][System.Windows.Forms.MessageBox]::Show(
      (Get-UiText $hintKey "Choose a different folder, such as:`r`n{default}" @{ default = $defaultPath }),
      $uiTitle,
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Warning
    )
  }
}

$recordedPath = Get-RecordedInstallPath
if (-not $SmokeTest -and $recordedPath -and $recordedPath -ne (Get-FullPathSafe $TargetDir)) {
  $separateChoice = [System.Windows.Forms.MessageBox]::Show(
    (Get-UiText 'separate_copy' "An existing MY Agent installation was found at:`r`n{recorded}`r`n`r`nInstalling to {path} creates a separate copy. Continue?" @{ recorded = $recordedPath; path = $TargetDir }),
    $uiTitle, 'YesNo', 'Warning'
  )
  if ($separateChoice -ne [System.Windows.Forms.DialogResult]::Yes) { exit 1 }
}

function Show-FeatureChecklist([string]$AppRoot, [string]$ExistingRoot) {
  $catalog = Get-OptionalRuntimeCatalog $AppRoot
  $existingSelection = if ($ExistingRoot) { Read-OptionalRuntimeSelection $ExistingRoot } else { $null }
  $existingSelected = @()
  if ($existingSelection) { $existingSelected = @($existingSelection.selected | ForEach-Object { [string]$_ }) }
  $idleHelp = 'Click an item to see what it does and when you need it.'
  $script:featureHelpMap = @{}
  $script:featureHelpMap['playwright'] = 'Lets the agent open web pages, take screenshots, and click buttons. About 300MB.'
  $script:featureHelpMap['ffmpeg'] = 'Turns a video attachment into still frames the model can see. About 80MB.'
  $script:featureHelpMap['markitdown'] = 'Reads Excel, PowerPoint, and Outlook mail attachments as text. About 60MB.'
  $script:featureHelpMap['repomix'] = 'Packs a whole code folder so the model can read it at once. About 20MB; needs internet (npm).'
  $script:featureHelpMap['ast_grep'] = 'Searches code by structure instead of plain text. About 15MB.'

  $coreItems = @(
    @{ Id = 'chat'; Label = 'Chat' },
    @{ Id = 'workspace_agent'; Label = 'Code agent' },
    @{ Id = 'web_landing'; Label = 'Web landing' },
    @{ Id = 'prompt_master'; Label = 'Prompt master' },
    @{ Id = 'projects'; Label = 'Projects' }
  )
  $optItems = @(
    @{ Id = 'playwright'; Label = 'Browser tools'; Size = '~300MB'; DefaultSelected = $false },
    @{ Id = 'ffmpeg'; Label = 'Video attachments'; Size = '~80MB'; DefaultSelected = $false },
    @{ Id = 'markitdown'; Label = 'Excel/PPT documents'; Size = '~60MB'; DefaultSelected = $false },
    @{ Id = 'repomix'; Label = 'Repo pack'; Size = '~20MB'; DefaultSelected = $false },
    @{ Id = 'ast_grep'; Label = 'Code structure search'; Size = '~15MB'; DefaultSelected = $true }
  )

  if ($catalog) {
    if ($catalog.help_idle) { $idleHelp = [string]$catalog.help_idle }
    $coreItems = @($catalog.core_features | ForEach-Object {
      $script:featureHelpMap[[string]$_.id] = if ($_.detail) { [string]$_.detail } else { [string]$_.summary }
      @{ Id = [string]$_.id; Label = [string]$_.label }
    })
    if ($catalog.license_features) {
      @($catalog.license_features) | ForEach-Object {
        $script:featureHelpMap[[string]$_.id] = if ($_.detail) { [string]$_.detail } else { [string]$_.summary }
      }
    }
    if ($catalog.later_streams) {
      @($catalog.later_streams) | ForEach-Object {
        $script:featureHelpMap[[string]$_.id] = if ($_.detail) { [string]$_.detail } else { [string]$_.summary }
      }
    }
    $optItems = @($catalog.optional_runtimes | ForEach-Object {
      $script:featureHelpMap[[string]$_.id] = if ($_.detail) { [string]$_.detail } else { [string]$_.summary }
      @{ Id = [string]$_.id; Label = [string]$_.label; Size = [string]$_.size_hint; DefaultSelected = [bool]$_.default_selected }
    })
  }

  $form = New-Object System.Windows.Forms.Form
  $form.Text = Get-UiText 'title' 'MY Agent Installer'
  $form.ClientSize = New-Object System.Drawing.Size(560, 636)
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.TopMost = $true
  $form.ShowInTaskbar = $true
  $form.BackColor = [System.Drawing.Color]::FromArgb(248, 249, 251)

  $title = New-Object System.Windows.Forms.Label
  $title.AutoSize = $false
  $title.Location = New-Object System.Drawing.Point(28, 18)
  $title.Size = New-Object System.Drawing.Size(504, 26)
  $title.Font = New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Bold)
  $title.Text = Get-UiText 'checklist_title' 'Choose optional features'
  $form.Controls.Add($title)

  $intro = New-Object System.Windows.Forms.Label
  $intro.AutoSize = $false
  $intro.Location = New-Object System.Drawing.Point(28, 46)
  $intro.Size = New-Object System.Drawing.Size(504, 32)
  $intro.Font = New-Object System.Drawing.Font('Segoe UI', 9)
  $intro.Text = Get-UiText 'checklist_intro' 'Core features are already included. Check the extras to download now. You can add more later in Settings > Add-ons.'
  $form.Controls.Add($intro)

  $coreBox = New-Object System.Windows.Forms.GroupBox
  $coreBox.Text = Get-UiText 'checklist_core' 'Included (click a name for details)'
  $coreBox.Location = New-Object System.Drawing.Point(28, 84)
  $coreBox.Size = New-Object System.Drawing.Size(504, 86)
  $form.Controls.Add($coreBox)

  $coreFlow = New-Object System.Windows.Forms.FlowLayoutPanel
  $coreFlow.Location = New-Object System.Drawing.Point(10, 22)
  $coreFlow.Size = New-Object System.Drawing.Size(482, 56)
  $coreFlow.WrapContents = $true
  $coreFlow.AutoScroll = $false
  $coreBox.Controls.Add($coreFlow)

  $script:ShowFeatureHelp = {
    param([string]$Id)
    $ErrorActionPreference = 'Continue'
    try {
      if (-not $Id) { return }
      $text = [string]$script:featureHelpMap[$Id]
      if (-not $text) { $text = $Id }
      if ($null -ne $script:featureHelp) { $script:featureHelp.Text = $text }
    } catch { }
  }

  foreach ($item in $coreItems) {
    $chip = New-Object System.Windows.Forms.LinkLabel
    $chip.AutoSize = $true
    $chip.Margin = New-Object System.Windows.Forms.Padding(0, 4, 12, 4)
    $chip.Font = New-Object System.Drawing.Font('Segoe UI', 9)
    $chip.Text = [string]$item.Label
    $chip.Tag = [string]$item.Id
    $chip.LinkColor = [System.Drawing.Color]::FromArgb(15, 90, 140)
    $chip.ActiveLinkColor = [System.Drawing.Color]::FromArgb(10, 70, 110)
    $chip.LinkBehavior = 'HoverUnderline'
    $chip.Add_LinkClicked({
      $ErrorActionPreference = 'Continue'
      try {
        & $script:ShowFeatureHelp ([string]$this.Tag)
      } catch { }
    })
    $coreFlow.Controls.Add($chip)
  }

  $optBox = New-Object System.Windows.Forms.GroupBox
  $optBox.Text = Get-UiText 'checklist_optional' 'Optional downloads'
  $optBox.Location = New-Object System.Drawing.Point(28, 178)
  $optBox.Size = New-Object System.Drawing.Size(504, 176)
  $form.Controls.Add($optBox)

  $script:featureChecks = New-Object System.Collections.Generic.List[System.Windows.Forms.CheckBox]
  $y = 24
  foreach ($item in $optItems) {
    $cb = New-Object System.Windows.Forms.CheckBox
    $cb.AutoSize = $false
    $cb.Location = New-Object System.Drawing.Point(16, $y)
    $cb.Size = New-Object System.Drawing.Size(472, 28)
    $cb.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)
    $sizeBit = if ($item.Size) { '   ' + $item.Size } else { '' }
    $cb.Text = ([string]$item.Label) + $sizeBit
    $cb.Tag = [string]$item.Id
    $cb.Checked = if ($existingSelection) { $existingSelected -contains [string]$item.Id } else { [bool]$item.DefaultSelected }
    $cb.Add_Click({
      $ErrorActionPreference = 'Continue'
      try {
        & $script:ShowFeatureHelp ([string]$this.Tag)
      } catch { }
    })
    $optBox.Controls.Add($cb)
    [void]$script:featureChecks.Add($cb)
    $y += 28
  }

  $helpBox = New-Object System.Windows.Forms.GroupBox
  $helpBox.Text = Get-UiText 'checklist_help' 'About this feature'
  $helpBox.Location = New-Object System.Drawing.Point(28, 362)
  $helpBox.Size = New-Object System.Drawing.Size(504, 118)
  $form.Controls.Add($helpBox)

  $script:featureHelp = New-Object System.Windows.Forms.Label
  $script:featureHelp.AutoSize = $false
  $script:featureHelp.Location = New-Object System.Drawing.Point(14, 24)
  $script:featureHelp.Size = New-Object System.Drawing.Size(476, 82)
  $script:featureHelp.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)
  $script:featureHelp.ForeColor = [System.Drawing.Color]::FromArgb(40, 46, 58)
  $script:featureHelp.Text = $idleHelp
  $helpBox.Controls.Add($script:featureHelp)

  $later = New-Object System.Windows.Forms.Label
  $later.AutoSize = $false
  $later.Location = New-Object System.Drawing.Point(28, 486)
  $later.Size = New-Object System.Drawing.Size(504, 28)
  $later.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
  $later.ForeColor = [System.Drawing.Color]::FromArgb(90, 96, 108)
  $later.Text = Get-UiText 'checklist_later' 'The company skill pack and MCP servers are not in this list. Add them later in the app Settings.'
  if ($catalog -and $catalog.later_streams) {
    $later.Text = (@($catalog.later_streams | ForEach-Object { [string]$_.summary }) -join '  ')
    $later.Tag = [string](@($catalog.later_streams)[0].id)
    $later.Cursor = [System.Windows.Forms.Cursors]::Hand
    $later.Add_Click({
      $ErrorActionPreference = 'Continue'
      try {
        $id = [string]$this.Tag
        if ($id) { & $script:ShowFeatureHelp $id }
      } catch { }
    })
  }
  $form.Controls.Add($later)

  $allBtn = New-Object System.Windows.Forms.Button
  $allBtn.Text = Get-UiText 'select_all' 'Select all'
  $allBtn.Location = New-Object System.Drawing.Point(28, 528)
  $allBtn.Size = New-Object System.Drawing.Size(100, 32)
  $allBtn.Add_Click({
    $ErrorActionPreference = 'Continue'
    try {
      foreach ($c in $script:featureChecks) { $c.Checked = $true }
    } catch { }
  })
  $form.Controls.Add($allBtn)

  $noneBtn = New-Object System.Windows.Forms.Button
  $noneBtn.Text = Get-UiText 'clear_all' 'Clear all'
  $noneBtn.Location = New-Object System.Drawing.Point(136, 528)
  $noneBtn.Size = New-Object System.Drawing.Size(90, 32)
  $noneBtn.Add_Click({
    $ErrorActionPreference = 'Continue'
    try {
      foreach ($c in $script:featureChecks) { $c.Checked = $false }
    } catch { }
  })
  $form.Controls.Add($noneBtn)

  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = Get-UiText 'continue' 'Continue'
  $ok.Location = New-Object System.Drawing.Point(312, 528)
  $ok.Size = New-Object System.Drawing.Size(110, 32)
  $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $form.Controls.Add($ok)
  $form.AcceptButton = $ok

  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = Get-UiText 'cancel' 'Cancel'
  $cancel.Location = New-Object System.Drawing.Point(430, 528)
  $cancel.Size = New-Object System.Drawing.Size(102, 32)
  $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $form.Controls.Add($cancel)
  $form.CancelButton = $cancel

  $result = $form.ShowDialog()
  $picked = @()
  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    $picked = @($script:featureChecks | Where-Object { $_.Checked } | ForEach-Object { [string]$_.Tag })
  }
  $form.Dispose()
  return @{ Ok = ($result -eq [System.Windows.Forms.DialogResult]::OK); Ids = $picked }
}

function Quote-ProcessArg([string]$value) {
  if ($null -eq $value) { return '""' }
  return '"' + ($value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

function Quote-PsLiteral([string]$value) {
  return "'" + ($value -replace "'", "''") + "'"
}

$installScript = Join-Path $PSScriptRoot 'install.ps1'
$powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$script:selectedOptionalCsv = $OptionalRuntimes
$script:passOptionalRuntimesArg = $PSBoundParameters.ContainsKey('OptionalRuntimes')
$script:installRunId = [Guid]::NewGuid().ToString('N')
if (-not $SmokeTest -and -not $SkipFeaturePrompt -and -not $AllOptional -and -not $OptionalRuntimes) {
  $choice = Show-FeatureChecklist $sourceFull $TargetDir
  if (-not $choice.Ok) {
    exit 1
  }
  $script:selectedOptionalCsv = @($choice.Ids) -join ','
  $script:passOptionalRuntimesArg = $true
}

# One absolute log per run, identical location on every PC; the child install
# appends to it and this window only parses its ##CQR-STEP lines.
$logInfo = Initialize-CqrInstallLog -RunId $script:installRunId
$logPath = $logInfo.Path
$env:MY_AGENT_INSTALL_LOG_OWNER = 'ui'

$plannedOptional = if ($AllOptional) { @(Get-OptionalRuntimeIds) } else { @(ConvertTo-OptionalRuntimeIdList $script:selectedOptionalCsv) }
$stepPlan = @(Get-CqrInstallStepPlan -Root $sourceFull -Optional $plannedOptional)

if ($SmokeTest) {
  $smokeLines = New-Object System.Collections.Generic.List[string]
  foreach ($s in $stepPlan) {
    [void]$smokeLines.Add("'##CQR-STEP id=$($s.Id) state=start weight=$($s.Weight) label=$($s.Id)'")
    [void]$smokeLines.Add('Start-Sleep -Milliseconds 250')
    $endState = if ($SmokeExitCode -ne 0 -and $s.Id -eq 'core_restore') { 'fail' } else { 'ok' }
    [void]$smokeLines.Add("'##CQR-STEP id=$($s.Id) state=$endState weight=$($s.Weight) ms=250 label=$($s.Id)'")
    if ($endState -eq 'fail') { [void]$smokeLines.Add("'ERROR: CORE_BUNDLE_INCOMPLETE: smoke failure'"); break }
  }
  [void]$smokeLines.Add("'##CQR-SUMMARY exit=$SmokeExitCode total_ms=0 steps=smoke'")
  [void]$smokeLines.Add("exit $SmokeExitCode")
  $workCommand = "& { $($smokeLines -join ';') }"
} else {
  $workCommand = @(
    '&', (Quote-PsLiteral $installScript),
    '-SourceDir', (Quote-PsLiteral $SourceDir),
    '-TargetDir', (Quote-PsLiteral $TargetDir),
    '-InstallRunId', (Quote-PsLiteral $script:installRunId)
  ) -join ' '
  if ($script:passOptionalRuntimesArg) {
    $workCommand = $workCommand + ' -OptionalRuntimes ' + (Quote-PsLiteral $script:selectedOptionalCsv)
  }
  if ($AllOptional) {
    $workCommand = $workCommand + ' -AllOptional'
  }
}

# Capture all streams as text. Child scripts use Stop; npm/pip stderr must not
# become a terminating "ERROR: npm notice" via *>&1.
$innerCommand = @"
`$ErrorActionPreference = 'Continue'
`$log = $(Quote-PsLiteral $logPath)
`$code = 0
try {
  $workCommand *>&1 | ForEach-Object {
    `$s = if (`$_ -is [System.Management.Automation.ErrorRecord]) { `$_.ToString() } else { (`$_ | Out-String).TrimEnd() }
    if (`$s) { Add-Content -LiteralPath `$log -Value `$s -Encoding UTF8 }
  }
  `$code = `$LASTEXITCODE
} catch {
  `$msg = `$_.Exception.Message
  # npm/pip write notices to stderr; under Stop that surfaces here even on success.
  if (`$msg -match '^(npm (notice|warn)|WARNING:)') {
    Add-Content -LiteralPath `$log -Value ('WARN: ' + `$msg) -Encoding UTF8
    if (`$null -eq `$code -or `$code -eq 0) { `$code = 0 }
  } else {
    Add-Content -LiteralPath `$log -Value ('ERROR: ' + `$msg) -Encoding UTF8
    `$code = 1
  }
}
if (`$null -eq `$code) { `$code = 0 }
exit `$code
"@

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $powershellExe
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.Arguments = @(
  '-NoProfile',
  '-ExecutionPolicy', 'Bypass',
  '-Command', (Quote-ProcessArg $innerCommand)
) -join ' '

$script:Glyph = @{
  pending = [string][char]0x00B7
  start   = [string][char]0x25B6
  ok      = [string][char]0x2713
  fail    = [string][char]0x2717
  skip    = [string][char]0x2013
}

# Single script-scoped bag: WinForms handlers run in a child scope, and relying on
# implicit lookup of plain locals is what produced null method calls on tick.
$script:st = @{
  Form        = $null
  Title       = $null
  Status      = $null
  Detail      = $null
  Bar         = $null
  Elapsed     = $null
  Steps       = $null
  LogBox      = $null
  CloseButton = $null
  Timer       = $null
  Proc        = New-Object System.Diagnostics.Process
  LogPath     = $logPath
  LogOffset   = [long]0
  LogRemainder = ''
  Lines       = New-Object System.Collections.Generic.List[string]
  StepModel   = New-Object System.Collections.Generic.List[object]
  TargetDir   = $TargetDir
  StartedAt   = Get-Date
  LastLine    = ''
  Completed   = $false
  Partial     = $false
  FailureCode = ''
  ExitCode    = 1
}
$script:st.Proc.StartInfo = $psi
foreach ($s in $stepPlan) {
  $label = Get-UiText ('steps.' + $s.Id) ([string]$s.Label)
  [void]$script:st.StepModel.Add([pscustomobject]@{ Id = $s.Id; Label = $label; Weight = [int]$s.Weight; State = 'pending'; Ms = 0; StartedAt = $null; Note = '' })
}

$font = 'Malgun Gothic'
$script:st.Form = New-Object System.Windows.Forms.Form
$script:st.Form.Text = $uiTitle
$script:st.Form.ClientSize = New-Object System.Drawing.Size(640, 560)
$script:st.Form.StartPosition = 'CenterScreen'
$script:st.Form.FormBorderStyle = 'FixedDialog'
$script:st.Form.MaximizeBox = $false
$script:st.Form.MinimizeBox = $true
$script:st.Form.TopMost = $true
$script:st.Form.ShowInTaskbar = $true
$script:st.Form.BackColor = [System.Drawing.Color]::FromArgb(248, 249, 251)

$script:st.Title = New-Object System.Windows.Forms.Label
$script:st.Title.AutoSize = $false
$script:st.Title.Location = New-Object System.Drawing.Point(24, 18)
$script:st.Title.Size = New-Object System.Drawing.Size(592, 30)
$script:st.Title.Font = New-Object System.Drawing.Font($font, 13, [System.Drawing.FontStyle]::Bold)
$script:st.Title.Text = Get-UiText 'heading_running' 'Installing MY Agent'
$script:st.Form.Controls.Add($script:st.Title)

$script:st.Status = New-Object System.Windows.Forms.Label
$script:st.Status.AutoSize = $false
$script:st.Status.Location = New-Object System.Drawing.Point(24, 52)
$script:st.Status.Size = New-Object System.Drawing.Size(592, 40)
$script:st.Status.Font = New-Object System.Drawing.Font($font, 10)
$script:st.Status.Text = Get-UiText 'status_preparing' 'Preparing installation...'
$script:st.Form.Controls.Add($script:st.Status)

$script:st.Steps = New-Object System.Windows.Forms.ListView
$script:st.Steps.Location = New-Object System.Drawing.Point(24, 96)
$script:st.Steps.Size = New-Object System.Drawing.Size(592, 250)
$script:st.Steps.View = 'Details'
$script:st.Steps.FullRowSelect = $true
$script:st.Steps.HeaderStyle = 'Nonclickable'
$script:st.Steps.Font = New-Object System.Drawing.Font($font, 9.5)
[void]$script:st.Steps.Columns.Add((Get-UiText 'col_state' 'State'), 56)
[void]$script:st.Steps.Columns.Add((Get-UiText 'col_step' 'Step'), 290)
[void]$script:st.Steps.Columns.Add((Get-UiText 'col_time' 'Time'), 76)
[void]$script:st.Steps.Columns.Add((Get-UiText 'col_result' 'Result'), 166)
$script:st.Form.Controls.Add($script:st.Steps)

$script:st.Bar = New-Object System.Windows.Forms.ProgressBar
$script:st.Bar.Location = New-Object System.Drawing.Point(24, 356)
$script:st.Bar.Size = New-Object System.Drawing.Size(592, 18)
$script:st.Bar.Style = 'Continuous'
$script:st.Bar.Minimum = 0
$script:st.Bar.Maximum = 100
$script:st.Bar.Value = 0
$script:st.Form.Controls.Add($script:st.Bar)

$script:st.Elapsed = New-Object System.Windows.Forms.Label
$script:st.Elapsed.AutoSize = $false
$script:st.Elapsed.Location = New-Object System.Drawing.Point(24, 380)
$script:st.Elapsed.Size = New-Object System.Drawing.Size(592, 22)
$script:st.Elapsed.Font = New-Object System.Drawing.Font($font, 9)
$script:st.Elapsed.ForeColor = [System.Drawing.Color]::FromArgb(110, 116, 128)
$script:st.Elapsed.Text = Get-UiText 'elapsed' 'Elapsed {time}' @{ time = '00:00' }
$script:st.Form.Controls.Add($script:st.Elapsed)

$script:st.Detail = New-Object System.Windows.Forms.Label
$script:st.Detail.AutoSize = $false
$script:st.Detail.Location = New-Object System.Drawing.Point(24, 404)
$script:st.Detail.Size = New-Object System.Drawing.Size(592, 36)
$script:st.Detail.Font = New-Object System.Drawing.Font($font, 8.5)
$script:st.Detail.ForeColor = [System.Drawing.Color]::FromArgb(90, 96, 108)
$script:st.Detail.Text = Get-UiText 'location' 'Install location: {path}' @{ path = $TargetDir }
if ($logInfo.Fallback) { $script:st.Detail.Text = Get-UiText 'log_fallback' 'Log stored elsewhere: {reason}' @{ reason = $logInfo.Reason } }
$script:st.Form.Controls.Add($script:st.Detail)

$logLabel = New-Object System.Windows.Forms.Label
$logLabel.AutoSize = $false
$logLabel.Location = New-Object System.Drawing.Point(24, 444)
$logLabel.Size = New-Object System.Drawing.Size(592, 18)
$logLabel.Font = New-Object System.Drawing.Font($font, 8.5, [System.Drawing.FontStyle]::Bold)
$logLabel.Text = Get-UiText 'log_label' 'Install log (full path)'
$script:st.Form.Controls.Add($logLabel)

$script:st.LogBox = New-Object System.Windows.Forms.TextBox
$script:st.LogBox.Location = New-Object System.Drawing.Point(24, 464)
$script:st.LogBox.Size = New-Object System.Drawing.Size(592, 22)
$script:st.LogBox.ReadOnly = $true
$script:st.LogBox.Font = New-Object System.Drawing.Font('Consolas', 8.5)
$script:st.LogBox.Text = $logPath
$script:st.Form.Controls.Add($script:st.LogBox)

$openBtn = New-Object System.Windows.Forms.Button
$openBtn.Text = Get-UiText 'open_folder' 'Open log folder'
$openBtn.Location = New-Object System.Drawing.Point(24, 500)
$openBtn.Size = New-Object System.Drawing.Size(150, 32)
$openBtn.Add_Click({
  $ErrorActionPreference = 'Continue'
  try {
    $p = [string]$script:st.LogPath
    if (Test-Path -LiteralPath $p) { Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $p + '"') }
    else { Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + (Split-Path -Parent $p) + '"') }
  } catch { }
})
$script:st.Form.Controls.Add($openBtn)

$copyBtn = New-Object System.Windows.Forms.Button
$copyBtn.Text = Get-UiText 'copy_path' 'Copy path'
$copyBtn.Location = New-Object System.Drawing.Point(182, 500)
$copyBtn.Size = New-Object System.Drawing.Size(120, 32)
$copyBtn.Add_Click({
  $ErrorActionPreference = 'Continue'
  try {
    [System.Windows.Forms.Clipboard]::SetText([string]$script:st.LogPath)
    $script:st.Detail.Text = Get-UiText 'copied' 'Log path copied.'
  } catch { }
})
$script:st.Form.Controls.Add($copyBtn)

$script:st.CloseButton = New-Object System.Windows.Forms.Button
$script:st.CloseButton.Text = Get-UiText 'close' 'Close'
$script:st.CloseButton.Location = New-Object System.Drawing.Point(516, 500)
$script:st.CloseButton.Size = New-Object System.Drawing.Size(100, 32)
$script:st.CloseButton.Enabled = $false
$script:st.CloseButton.Add_Click({
  $ErrorActionPreference = 'Continue'
  try { $script:st.Form.Close() } catch { }
})
$script:st.Form.Controls.Add($script:st.CloseButton)

function Format-StepDuration([int]$Ms) {
  if ($Ms -le 0) { return '' }
  $span = [TimeSpan]::FromMilliseconds($Ms)
  if ($span.TotalMinutes -ge 1) { return ('{0}:{1:00}' -f [int][Math]::Floor($span.TotalMinutes), $span.Seconds) }
  return ('{0:0.0}s' -f $span.TotalSeconds)
}

function Update-StepView {
  $st = $script:st
  if ($null -eq $st.Steps) { return }
  $now = Get-Date
  [int]$total = 0
  [double]$done = 0
  $running = $null
  foreach ($m in $st.StepModel) {
    $total += $m.Weight
    if (@('ok', 'fail', 'skip') -contains $m.State) { $done += $m.Weight }
    elseif ($m.State -eq 'start') { $done += $m.Weight * 0.5; $running = $m }
  }
  $st.Steps.BeginUpdate()
  try {
    while ($st.Steps.Items.Count -lt $st.StepModel.Count) {
      $item = New-Object System.Windows.Forms.ListViewItem('')
      [void]$item.SubItems.Add('')
      [void]$item.SubItems.Add('')
      [void]$item.SubItems.Add('')
      [void]$st.Steps.Items.Add($item)
    }
    for ($i = 0; $i -lt $st.StepModel.Count; $i++) {
      $m = $st.StepModel[$i]
      $item = $st.Steps.Items[$i]
      $item.Text = [string]$script:Glyph[$m.State]
      $item.SubItems[1].Text = [string]$m.Label
      $ms = if ($m.State -eq 'start' -and $m.StartedAt) { [int]($now - $m.StartedAt).TotalMilliseconds } else { [int]$m.Ms }
      $item.SubItems[2].Text = Format-StepDuration $ms
      $item.SubItems[3].Text = [string]$m.Note
      $item.ForeColor = switch ($m.State) {
        'fail' { [System.Drawing.Color]::FromArgb(176, 32, 32) }
        'ok' { [System.Drawing.Color]::FromArgb(24, 110, 60) }
        'start' { [System.Drawing.Color]::FromArgb(15, 90, 140) }
        default { [System.Drawing.Color]::FromArgb(110, 116, 128) }
      }
    }
  } finally { $st.Steps.EndUpdate() }
  if ($null -ne $st.Bar -and $total -gt 0 -and -not $st.Completed) {
    $st.Bar.Value = [int][Math]::Min(100, [Math]::Floor(100 * $done / $total))
  }
  if ($running -and -not $st.Completed) {
    $st.Status.Text = Get-UiText 'status_step' '{label}...' @{ label = $running.Label }
  }
}

function Update-StepFromLine([string]$Line) {
  $m = [regex]::Match($Line, '^##CQR-STEP id=(\S+) state=(start|ok|fail|skip) weight=(\d+)(?: ms=(\d+))? label=(.*)$')
  if (-not $m.Success) { return }
  $id = $m.Groups[1].Value
  $state = $m.Groups[2].Value
  $step = $null
  foreach ($s in $script:st.StepModel) { if ($s.Id -eq $id) { $step = $s; break } }
  if (-not $step) {
    $label = Get-UiText ('steps.' + $id) $m.Groups[5].Value
    $step = [pscustomobject]@{ Id = $id; Label = $label; Weight = [int]$m.Groups[3].Value; State = 'pending'; Ms = 0; StartedAt = $null; Note = '' }
    # Unplanned steps (e.g. optional ids chosen from catalog defaults) go before 'finish'.
    $finishIndex = -1
    for ($i = 0; $i -lt $script:st.StepModel.Count; $i++) { if ($script:st.StepModel[$i].Id -eq 'finish') { $finishIndex = $i } }
    if ($finishIndex -ge 0) { $script:st.StepModel.Insert($finishIndex, $step) } else { [void]$script:st.StepModel.Add($step) }
  }
  $step.State = $state
  if ($state -eq 'start') { $step.StartedAt = Get-Date }
  elseif ($m.Groups[4].Success) { $step.Ms = [int]$m.Groups[4].Value }
}

<#
  ##CQR-RUNTIME id=<id> state=installed|kept|failed version=<v|-> ms=<n> code=<code|->
  fills the result column of the matching opt_<id> row (summary table at the end).
#>
function Update-RuntimeResultFromLine([string]$Line) {
  $m = [regex]::Match($Line, '^##CQR-RUNTIME id=(\S+) state=(\S+) version=(\S+) ms=(\d+) code=(\S+)')
  if (-not $m.Success) { return }
  $stepId = 'opt_' + $m.Groups[1].Value
  $version = if ($m.Groups[3].Value -ne '-') { $m.Groups[3].Value } else { '' }
  $code = $m.Groups[5].Value
  $note = switch ($m.Groups[2].Value) {
    'installed' { if ($version) { Get-UiText 'result_ok' 'v{version}' @{ version = $version } } else { '' } }
    'kept' { Get-UiText 'result_kept' 'kept v{version}' @{ version = $version } }
    default { Get-UiText 'result_fail' 'failed: {code}' @{ code = $code } }
  }
  foreach ($s in $script:st.StepModel) {
    if ($s.Id -eq $stepId) { $s.Note = [string]$note; break }
  }
}

function Read-InstallLogDelta {
  $st = $script:st
  if (-not (Test-Path -LiteralPath $st.LogPath)) { return }
  $fs = $null
  try {
    $fs = New-Object System.IO.FileStream($st.LogPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
    if ($fs.Length -le $st.LogOffset) { return }
    [void]$fs.Seek($st.LogOffset, [System.IO.SeekOrigin]::Begin)
    $count = [int]($fs.Length - $st.LogOffset)
    $buf = New-Object byte[] $count
    $read = $fs.Read($buf, 0, $count)
    $st.LogOffset += $read
    $text = $st.LogRemainder + [Text.Encoding]::UTF8.GetString($buf, 0, $read)
    $parts = $text -split "`r?`n"
    $st.LogRemainder = $parts[-1]
    for ($i = 0; $i -lt $parts.Count - 1; $i++) {
      $line = $parts[$i].TrimStart([char]0xFEFF)
      if (-not $line) { continue }
      if ($line.StartsWith('##CQR-STEP ')) { Update-StepFromLine $line; continue }
      if ($line.StartsWith('##CQR-SUMMARY')) { continue }
      if ($line.StartsWith('##CQR-RUNTIME ')) { Update-RuntimeResultFromLine $line; continue }
      [void]$st.Lines.Add($line)
      if ($st.Lines.Count -gt 400) { $st.Lines.RemoveAt(0) }
      if ($line -like 'ERROR:*' -or ($line -cmatch '^[A-Z][A-Z0-9_]+(:[a-z0-9]+)?: ' -and $line -notlike 'WARNING:*' -and $line -notlike 'LOG_DIR_FALLBACK:*')) { $st.LastLine = $line }
    }
  } catch {
    # The log may be briefly locked by the writer; try again next tick.
  } finally {
    if ($fs) { $fs.Dispose() }
  }
}

function Complete-Install {
  $st = $script:st
  if ($null -ne $st.Timer) { $st.Timer.Stop() }
  $st.Completed = $true
  $st.ExitCode = if ($null -ne $st.Proc) { $st.Proc.ExitCode } else { 1 }
  if ($null -ne $st.CloseButton) { $st.CloseButton.Enabled = $true }
  if ($st.LogPath -and (Get-Command Publish-CqrInstallLogCopies -ErrorAction SilentlyContinue)) {
    Publish-CqrInstallLogCopies -LogPath $st.LogPath -Failed ($st.ExitCode -ne 0)
  }
  $logLines = @()
  if ($st.Lines) { $logLines = @($st.Lines) }

  if ($st.ExitCode -eq 0) {
    if ($null -ne $st.Bar) { $st.Bar.Value = 100 }
    $optionalFailures = @()
    $optionalStateWriteFailed = @($logLines | Where-Object { $_ -match 'OPTIONAL_RUNTIME_STATE_WRITE_FAILED' }).Count -gt 0
    $optionalStatePath = Join-Path $st.TargetDir 'data\config\optional-runtimes.json'
    if (Test-Path -LiteralPath $optionalStatePath) {
      try {
        $optionalState = [IO.File]::ReadAllText($optionalStatePath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
        $optionalFailures = @($optionalState.failed | ForEach-Object { [string]$_ } | Where-Object { $_ })
      } catch { }
    }
    if ($optionalFailures.Count -gt 0 -or $optionalStateWriteFailed) {
      $st.Partial = $true
      $st.Title.Text = Get-UiText 'heading_partial' 'Installation complete (some features skipped)'
      $failedNames = @($optionalFailures)
      try {
        if (Get-Command Get-OptionalRuntimeCatalog -ErrorAction SilentlyContinue) {
          $catalogDoc = Get-OptionalRuntimeCatalog $st.TargetDir
          if ($catalogDoc) {
            $failedNames = @($optionalFailures | ForEach-Object {
              $fid = [string]$_
              $hit = @($catalogDoc.optional_runtimes | Where-Object { [string]$_.id -eq $fid } | Select-Object -First 1)
              if ($hit.Count -gt 0 -and $hit[0].label) { [string]$hit[0].label } else { $fid }
            })
          }
        }
      } catch { $failedNames = @($optionalFailures) }
      $st.Status.Text = if ($optionalStateWriteFailed) {
        Get-UiText 'status_partial_state' 'Optional feature status could not be saved (OPTIONAL_RUNTIME_STATE_WRITE_FAILED).'
      } else {
        Get-UiText 'status_partial' 'MY Agent is ready, but some selected features did not install: {names}' @{ names = ($failedNames -join ', ') }
      }
      $st.Detail.Text = Get-UiText 'location' 'Install location: {path}' @{ path = $st.TargetDir }
      return
    }
    $st.Title.Text = Get-UiText 'heading_ok' 'Installation complete'
    $st.Status.Text = Get-UiText 'status_ok' 'Launch MY Agent from the desktop shortcut.'
    $st.Detail.Text = Get-UiText 'location' 'Install location: {path}' @{ path = $st.TargetDir }
    return
  }

  $st.Title.Text = Get-UiText 'heading_fail' 'Installation did not complete'
  $errHits = @($logLines | Where-Object { $_ -like 'ERROR:*' })
  # Only the error lines: the full log also contains PATH values, "Program Files"
  # and URLs that would trigger unrelated guidance.
  $failBlob = ([string]$st.LastLine + ' ' + ($errHits -join ' '))
  $code = Resolve-InstallFailureCode $failBlob
  $st.FailureCode = $code
  $st.Status.Text = Get-UiText ('causes.' + $code) ('Installation failed (' + $code + '). See the log file below.') @{ default = $defaultPath }
  $shown = if ($errHits.Count -gt 0) { [string]$errHits[-1] } elseif ($st.LastLine) { [string]$st.LastLine } else { "exit code $($st.ExitCode)" }
  $st.Detail.Text = if ($shown.Length -gt 220) { $shown.Substring(0, 217) + '...' } else { $shown }
}

$script:st.Timer = New-Object System.Windows.Forms.Timer
$script:st.Timer.Interval = 250
$script:st.Timer.Add_Tick({
  # A terminating error here would escape as an unhandled WinForms exception.
  $ErrorActionPreference = 'Continue'
  try {
    $st = $script:st
    if ($null -eq $st) { return }
    Read-InstallLogDelta
    $span = (Get-Date) - $st.StartedAt
    $st.Elapsed.Text = Get-UiText 'elapsed' 'Elapsed {time}' @{ time = ('{0:mm\:ss}' -f $span) }
    $exited = ($null -ne $st.Proc -and $st.Proc.HasExited)
    if ($exited) {
      Start-Sleep -Milliseconds 150
      Read-InstallLogDelta
    }
    Update-StepView
    if ($exited) {
      Complete-Install
      Update-StepView
    }
  } catch {
    try {
      if ($null -ne $script:st.Timer) { $script:st.Timer.Stop() }
      $script:st.Completed = $true
      $script:st.ExitCode = 1
      $script:st.Title.Text = Get-UiText 'heading_ui_error' 'Installer UI error'
      $script:st.Status.Text = Get-UiText 'status_ui_error' 'The installer window hit an error. Run install.bat again.'
      $script:st.Detail.Text = $_.Exception.Message
      if ($null -ne $script:st.CloseButton) { $script:st.CloseButton.Enabled = $true }
    } catch {
      # Never rethrow from a handler.
    }
  }
})

$script:st.Form.Add_Shown({
  $ErrorActionPreference = 'Continue'
  try {
    Update-StepView
    if (-not $script:st.Proc.Start()) { throw 'Could not start the installer process.' }
    $script:st.Timer.Start()
  } catch {
    $script:st.Completed = $true
    $script:st.ExitCode = 1
    $script:st.Title.Text = Get-UiText 'heading_start_fail' 'Could not start installation'
    $script:st.Status.Text = $_.Exception.Message
    if ($null -ne $script:st.CloseButton) { $script:st.CloseButton.Enabled = $true }
  }
})

$script:st.Form.Add_FormClosing({
  param($eventSender, $formClosingArgs)
  $ErrorActionPreference = 'Continue'
  try {
    $st = $script:st
    if ($st.Completed -or $null -eq $st.Proc -or $st.Proc.HasExited) { return }

    $answer = [System.Windows.Forms.MessageBox]::Show(
      (Get-UiText 'cancel_confirm' 'Installation is still in progress. Cancel it?'),
      (Get-UiText 'cancel_title' 'Cancel MY Agent installation'),
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Warning
    )
    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) {
      if ($null -ne $formClosingArgs) { $formClosingArgs.Cancel = $true }
      return
    }
    # Kill the tree: powershell -> bootstrap scripts -> curl/npm children.
    & taskkill /PID $st.Proc.Id /T /F 2>$null | Out-Null
    $st.ExitCode = 1
    try { Add-Content -LiteralPath $st.LogPath -Value 'ERROR: INSTALL_CANCELLED_BY_USER' -Encoding UTF8 } catch { }
    if (Get-Command Publish-CqrInstallLogCopies -ErrorAction SilentlyContinue) { Publish-CqrInstallLogCopies -LogPath $st.LogPath -Failed $true }
  } catch {
    # Closing anyway.
  }
})

[void]$script:st.Form.ShowDialog()

if ($null -ne $script:st.Timer) { $script:st.Timer.Dispose() }
if ($null -ne $script:st.Proc) { $script:st.Proc.Dispose() }
exit $script:st.ExitCode
