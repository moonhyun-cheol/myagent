#requires -Version 5.1
param(
  [Parameter(Mandatory = $true)][string]$Root
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
# The bootstrap skips only when the installed build matches the catalog pin
# (.cqr-pin.json / exact version); an older or unpinned copy is replaced.
Write-Host 'bootstrap-ast-grep-if-needed: pinned structural code search (internet unless cached)'
& (Join-Path $PSScriptRoot 'bootstrap-oss-sidecars.ps1') -Root $Root -SkipIfExists -OnlyAstGrep
exit $LASTEXITCODE
