#requires -Version 5.1
param(
  [Parameter(Mandatory = $true)][string]$Root
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
# Called after a delta update. Only the sidecars the user selected
# (data\config\optional-runtimes.json, catalog defaults when absent) are brought
# to the catalog pin; unselected ones are never downloaded. The bootstrap skips a
# component whose .cqr-pin.json / exact version already matches the pin.
$helpers = Join-Path $PSScriptRoot 'install\optional-runtimes.ps1'
if (-not (Test-Path -LiteralPath $helpers)) {
  Write-Host 'bootstrap-oss-sidecars-if-needed: install\optional-runtimes.ps1 missing - nothing selected, skipped'
  exit 0
}
. $helpers
if (-not (Get-Command Test-OptionalRuntimeSelected -ErrorAction SilentlyContinue)) {
  # Delta-updated PCs keep the older install\optional-runtimes.ps1; sidecars stay as installed.
  Write-Host 'bootstrap-oss-sidecars-if-needed: older install helpers (delta update) - skipped; run install.bat from the latest ZIP to refresh sidecars'
  exit 0
}
$switchById = [ordered]@{ markitdown = 'OnlyMarkitdown'; repomix = 'OnlyRepomix'; ast_grep = 'OnlyAstGrep' }
$code = 0
foreach ($id in $switchById.Keys) {
  if (-not (Test-OptionalRuntimeSelected -Root $Root -Id $id)) {
    Write-Host "bootstrap-oss-sidecars-if-needed: $id not selected - skipped"
    continue
  }
  Write-Host "bootstrap-oss-sidecars-if-needed: ensuring pinned $id"
  $splat = @{ Root = $Root; SkipIfExists = $true }
  $splat[$switchById[$id]] = $true
  try {
    & (Join-Path $PSScriptRoot 'bootstrap-oss-sidecars.ps1') @splat
    if ($LASTEXITCODE -ne 0) { $code = 1 }
  } catch {
    Write-Warning "bootstrap-oss-sidecars-if-needed: $id - $($_.Exception.Message)"
    $code = 1
  }
}
exit $code
