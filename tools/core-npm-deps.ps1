#requires -Version 5.1
# Shared validation for the production dependencies required by core/dist.

function Test-CoreNpmDependencies {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$NodeExe,
    [switch]$Quiet
  )

  $required = @(
    'node_modules\@modelcontextprotocol\sdk\package.json',
    'node_modules\mammoth\package.json',
    'node_modules\pdf-parse\package.json',
    'node_modules\ssh2\package.json',
    'node_modules\@napi-rs\canvas\package.json'
  )
  foreach ($rel in $required) {
    $candidate = Join-Path $Root $rel
    if (-not (Test-Path -LiteralPath $candidate)) {
      if (-not $Quiet) { Write-Host "CORE_DEPENDENCY_MISSING: $candidate" }
      return $false
    }
  }
  # pdf-parse -> pdfjs -> @napi-rs/canvas loads this prebuilt binary at runtime.
  # `npm --omit=optional` silently drops it, which broke PDF attachments.
  $canvasBinary = Join-Path $Root 'node_modules\@napi-rs\canvas-win32-x64-msvc\skia.win32-x64-msvc.node'
  if (-not (Test-Path -LiteralPath $canvasBinary)) {
    if (-not $Quiet) { Write-Host "CORE_DEPENDENCY_CANVAS_BINARY_MISSING: $canvasBinary" }
    return $false
  }
  if (-not (Test-Path -LiteralPath $NodeExe)) {
    if (-not $Quiet) { Write-Host "CORE_NODE_MISSING: $NodeExe" }
    return $false
  }

  $verifyScript = Join-Path $Root '.core-deps-verify.mjs'
  $canvasScript = Join-Path $Root '.core-canvas-verify.mjs'
  $verifyJs = "await Promise.all([import('@modelcontextprotocol/sdk/client/index.js'), import('mammoth'), import('pdf-parse'), import('ssh2')]);"
  $canvasJs = "const { createCanvas } = await import('@napi-rs/canvas'); const c = createCanvas(2, 2); if (!c || !c.getContext('2d')) { throw new Error('createCanvas(2,2) returned no 2d context'); } console.log('core-npm-deps: canvas createCanvas(2,2) OK');"
  $prev = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    [IO.File]::WriteAllText($verifyScript, $verifyJs + "`n", [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText($canvasScript, $canvasJs + "`n", [Text.UTF8Encoding]::new($false))
    $out = & $NodeExe $verifyScript 2>&1
    $code = $LASTEXITCODE
    if ($code -ne 0) {
      if (-not $Quiet) {
        @($out) | ForEach-Object { Write-Host ([string]$_) }
        Write-Host "CORE_DEPENDENCY_LOAD_FAILED: exit $code"
      }
      return $false
    }
    $out = & $NodeExe $canvasScript 2>&1
    $code = $LASTEXITCODE
    if (-not $Quiet) { @($out) | ForEach-Object { Write-Host ([string]$_) } }
    if ($code -ne 0) {
      if (-not $Quiet) { Write-Host "CORE_DEPENDENCY_CANVAS_BINARY_MISSING: canvas failed to load or draw (exit $code)" }
      return $false
    }
    return $true
  } catch {
    if (-not $Quiet) { Write-Host "CORE_DEPENDENCY_LOAD_FAILED: $($_.Exception.Message)" }
    return $false
  } finally {
    $ErrorActionPreference = $prev
    Remove-Item -LiteralPath $verifyScript, $canvasScript -Force -ErrorAction SilentlyContinue
  }
}

function Assert-CoreNpmDependencies {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$NodeExe
  )
  $canvasBinary = Join-Path $Root 'node_modules\@napi-rs\canvas-win32-x64-msvc\skia.win32-x64-msvc.node'
  if (-not (Test-CoreNpmDependencies -Root $Root -NodeExe $NodeExe)) {
    if (-not (Test-Path -LiteralPath $canvasBinary)) {
      throw "CORE_DEPENDENCY_CANVAS_BINARY_MISSING: CANVAS_BINARY_MISSING - $canvasBinary is missing; PDF attachments would fail"
    }
    throw "CORE_DEPENDENCY_LOAD_FAILED: required runtime packages are missing or cannot be loaded from $Root"
  }
}
