#requires -Version 5.1
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$Repair
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
# The bootstrap skips only when the installed build matches the catalog pin
# (.cqr-pin.json / exact version); an older or unpinned copy is replaced.
Write-Host 'bootstrap-markitdown-if-needed: Excel/PPT/email to markdown with pinned uv + Python (internet)'
& (Join-Path $PSScriptRoot 'bootstrap-oss-sidecars.ps1') -Root $Root -SkipIfExists:(-not $Repair) -OnlyMarkitdown
exit $LASTEXITCODE
