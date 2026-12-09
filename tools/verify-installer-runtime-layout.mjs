#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');
const install = read('tools/install/install.ps1');
const installTransaction = read('tools/install/install-transaction.ps1');
const bootstrapNode = read('tools/bootstrap-node.ps1');
const bootstrapNodeIfNeeded = read('tools/bootstrap-node-if-needed.ps1');
const restore = read('tools/restore-core-npm-deps.ps1');
const playwright = read('tools/bootstrap-playwright.ps1');
const playwrightIfNeeded = read('tools/bootstrap-playwright-if-needed.ps1');
const playwrightRuntime = read('tools/playwright-runtime.ps1');
const probe = read('core/src/browser/playwright-probe.ts');
const optionalHelpers = read('tools/install/optional-runtimes.ps1');
const installOptional = read('tools/install/install-optional.ps1');
const installUi = read('tools/install/install-ui.ps1');
const ossSidecars = read('tools/bootstrap-oss-sidecars.ps1');
const cqrNative = read('tools/cqr-native.ps1');
const preflight = read('tools/install/install-preflight.ps1');
const npmDeps = read('tools/bootstrap-npm-deps.ps1');
const coreDeps = read('tools/core-npm-deps.ps1');
const publishSrc = read('tools/publish.mjs');
const embedSrc = read('tools/embed-portable-node.mjs');
const catalog = JSON.parse(read('core/config/defaults/optional-runtimes.json'));

assert.ok(
  install.indexOf('Restoring bundled runtime npm dependencies') < install.indexOf('Install-SelectedOptionalRuntimes'),
  'core restore must run before optional runtime installers',
);
assert.match(install, /CORE_BUNDLE_MISSING/);
assert.doesNotMatch(install, /will try npm install/);
assert.match(restore, /node_modules\.installing/);
assert.match(restore, /node_modules\.previous/);
assert.match(restore, /Assert-CoreNpmDependencies/);
assert.match(bootstrapNodeIfNeeded, /process\.versions\.node/);
assert.doesNotMatch(
  bootstrapNodeIfNeeded,
  /if \(Test-Path -LiteralPath \$nodeExe\) \{ exit 0 \}/,
  'a corrupt or unexpected node.exe must not be accepted by existence alone',
);
assert.match(bootstrapNode, /\.installing/);
assert.match(bootstrapNode, /\.previous/);
assert.match(bootstrapNode, /cached\/downloaded archive is invalid and was removed/);
assert.match(bootstrapNode, /Test-NodeRuntimeVersion -Folder \$staging/);
assert.match(bootstrapNode, /unverified downloads are not allowed/);
assert.match(bootstrapNodeIfNeeded, /ignoring CQR_NODE_VERSION in a release install/);
assert.match(bootstrapNodeIfNeeded, /ALLOW-NODE-VERSION-OVERRIDE/);
assert.match(playwright, /runtime\\playwright\\package/);
assert.doesNotMatch(playwright, /Join-Path \$Root 'node_modules\\playwright/);
assert.match(playwrightIfNeeded, /Test-PlaywrightRuntime/);
assert.match(playwrightIfNeeded, /Enable-PlaywrightLocalhostPolicy/);
assert.match(playwrightRuntime, /PLAYWRIGHT_POLICY_CONFIG_INVALID/);
assert.match(playwrightRuntime, /MyAgentPlaywrightVersion = '1\.52\.0'/);
assert.match(playwrightRuntime, /Get-PlaywrightBrowserExecutable/);
assert.doesNotMatch(playwright, /if \(\$code -ne 0\) \{\s*\$sysNpm/s, 'a failed portable npm run must not be repeated with system npm');
assert.match(restore, /failed directory move may leave a target entry/);
assert.match(probe, /runtime', 'playwright', 'package', 'node_modules'/);
assert.ok(optionalHelpers.includes('catalog itself is unavailable or invalid'));
assert.doesNotMatch(optionalHelpers, /\$fallback = @\('[^']+'/,
  'catalog failure must not enable any implicit network download');
assert.match(installOptional, /OPTIONAL_RUNTIME_INSTALL_FAILED/);
assert.match(installOptional, /Enter-InstallTargetLock/);
assert.match(optionalHelpers, /\$existing = Read-OptionalRuntimeSelection \$Root/);
assert.match(install, /Assert-NoRunningInstalledProcess/);
assert.match(install, /Start-InstallProductTransaction/);
assert.ok(
  install.indexOf('Start-InstallProductTransaction') < install.indexOf('$selectedOptionals = Resolve-OptionalRuntimeSelection'),
  'fresh installs must resolve catalog defaults after the new product catalog is applied',
);
assert.ok(
  install.indexOf('$existingOptionalSelection = Read-OptionalRuntimeSelection') < install.indexOf('Start-InstallProductTransaction'),
  'reinstall selection must be captured before its state file is moved into the transaction backup',
);
assert.match(install, /\$useExistingOptionalSelection/);
assert.match(optionalHelpers, /optional runtime '\$id' could not start/);
assert.match(optionalHelpers, /\$ErrorActionPreference = 'Continue'/);
assert.match(install, /Complete-InstallProductTransaction/);
assert.ok(
  install.indexOf('Complete-InstallProductTransaction') < install.indexOf('$optionalResult = Install-SelectedOptionalRuntimes'),
  'required product transaction must commit before optional downloads begin',
);
assert.match(install, /Repair-CopiedProductFiles/);
assert.doesNotMatch(install, /Repair-CopiedTree \$targetFull/);
assert.match(install, /sourceIsDevTree/);
assert.match(install, /data\\_model_bakeoff\\summary\.json/);
assert.match(install, /Undo-InstallTransaction/);
assert.match(install, /Recover-PendingInstallTransaction/);
assert.match(install, /Enter-InstallTargetLock/);
assert.match(install, /Test-IsSubPath \$source \$targetFull/);
assert.match(install, /data\\config\\user-overrides\.json/);
assert.match(installTransaction, /\.install-transaction\.json/);
assert.match(installTransaction, /\.install-product-files\.json/);
assert.match(installTransaction, /node_modules\.previous/);
assert.ok(
  installTransaction.lastIndexOf('Get-InstallTransactionStatePath') < installTransaction.lastIndexOf("Join-Path $Transaction.TargetRoot 'node_modules.previous'"),
  'transaction state must commit before the old core runtime backup is deleted',
);
assert.match(installTransaction, /Installs created before manifests existed/);
assert.match(installTransaction, /@\('core', 'ui', 'shell', 'tools'\)/);
assert.match(installTransaction, /INSTALL_RECOVERY_STAGE_PATH_INVALID/);
assert.match(installTransaction, /INSTALL_RECOVERY_BACKUP_PATH_INVALID/);
assert.match(installTransaction, /INSTALL_RECOVERY_RUN_ID_INVALID/);
assert.match(installTransaction, /INSTALL-DONE\.\*\.tmp/);
assert.match(installTransaction, /node_modules\.installing/);
assert.match(installTransaction, /\.core-deps-verify/);
assert.match(restore, /RetainBackup/);
assert.match(playwright, /Chromium launch smoke failed/);
assert.match(playwrightRuntime, /preserved the invalid user-overrides\.json unchanged/);
assert.match(playwright, /Enable-PlaywrightLocalhostPolicy/);
assert.match(optionalHelpers, /ForEach-Object \{ [^}]*Write-Host \$s \}/, 'optional child output must stay visible in the install log');
assert.match(optionalHelpers, /Invoke-CqrPrefetchArtifacts -Artifacts \$prefetch -MaxParallel 3/, 'pinned optional downloads are prefetched up to 3 at a time');
assert.match(optionalHelpers, /##CQR-RUNTIME id=/, 'optional results are reported for the finish-screen summary');
for (const field of ['installed_version', 'sha256', 'duration_ms', 'failure_code', 'log_path']) {
  assert.match(optionalHelpers, new RegExp(`${field} =`), `optional-runtimes.json must record ${field}`);
}
{
  // P2 pins: every downloadable optional runtime is fixed by version + SHA-256 (or an exact lock).
  const pinCatalog = JSON.parse(read('core/config/defaults/optional-runtimes.json'));
  const pinOf = (id) => pinCatalog.optional_runtimes.find((item) => item.id === id)?.pin;
  const sha = /^[0-9a-f]{64}$/;
  for (const id of ['ffmpeg', 'ast_grep']) {
    const pin = pinOf(id);
    assert.ok(pin?.version && sha.test(pin.sha256) && /^https:\/\//.test(pin.url) && pin.file, `${id} needs a version/url/sha256/file pin`);
    assert.doesNotMatch(pin.url, /release-essentials|latest/, `${id} pin must not be a moving URL`);
  }
  const md = pinOf('markitdown');
  for (const sub of ['uv', 'python']) assert.ok(md?.[sub]?.version && sha.test(md[sub].sha256), `markitdown ${sub} pin required`);
  const mdLock = read(md.lock);
  assert.match(mdLock, /--hash=sha256:/, 'markitdown lock must carry hashes');
  assert.match(mdLock, new RegExp(`^markitdown==${md.version.replace(/\./g, '\\.')}`, 'm'));
  const rx = pinOf('repomix');
  const rxLock = JSON.parse(read(rx.lock));
  assert.equal(rxLock.packages?.['node_modules/repomix']?.version, rx.version, 'repomix lock must match the pin');
  assert.equal(JSON.parse(read('tools/oss-sidecars-package.json')).dependencies?.repomix, rx.version, 'repomix dependency must be the exact pin');
  assert.doesNotMatch(ossSidecars, /pip['"]?, ['"]install['"]?, ['"]--upgrade/, 'no pip self-upgrade');
  assert.match(ossSidecars, /--require-hashes/);
  assert.match(ossSidecars, /Arguments @\('ci'\)/, 'repomix installs with npm ci from the lock');
  assert.match(read('tools/bootstrap-ffmpeg.ps1'), /Get-CqrPinnedArtifact/);
}
assert.match(install, /Run id: \$InstallRunId/);
assert.ok(
  install.indexOf('$targetFull = Get-FullPath $target') < install.indexOf("$completionMarker = Join-Path $targetFull 'INSTALL-DONE.txt'"),
  'completion marker setup must happen only after the target path is resolved',
);
assert.match(install, /'INSTALL-DONE\.txt'/, 'a completion marker from the payload must never be copied into the target');
assert.match(install, /data\\config\\optional-runtimes\.json/, 'transactional payload copy must preserve the prior optional selection document');
assert.match(installUi, /Show-FeatureChecklist \$sourceFull \$TargetDir/);
assert.match(installUi, /Installation complete \(some features skipped\)/);
assert.match(installUi, /OPTIONAL_RUNTIME_STATE_WRITE_FAILED/);
assert.doesNotMatch(installUi, /treating as success/, 'a stale completion marker must never override a failed exit code');
assert.match(optionalHelpers, /"version": 3/);
assert.match(optionalHelpers, /"runtimes": \$runtimesJson/);
assert.match(optionalHelpers, /"requested"/);
assert.match(optionalHelpers, /"installed"/);
assert.match(optionalHelpers, /"failed"/);
assert.match(optionalHelpers, /Test-OptionalRuntimeInstalled/);
assert.match(optionalHelpers, /Test-OptionalRuntimeCommand/);
assert.match(optionalHelpers, /ffmpeg\.exe.*-version/s);
assert.match(optionalHelpers, /markitdown\.exe.*--help/s);
assert.match(optionalHelpers, /ast-grep\.exe.*--version/s);
assert.match(ossSidecars, /requested features are incomplete/);
assert.match(read('tools/cqr-native.ps1'), /ConvertTo-CqrNativeArgument/);
assert.doesNotMatch(playwright, /function Invoke-CqrNativeTimed/, 'playwright must use the shared captured-output runner');
assert.match(playwright, /Invoke-CqrNpm/);

// Node pin: one source of truth, bundled with npm, never downloaded by a release install.
assert.match(catalog.node?.pin?.version ?? '', /^\d+\.\d+\.\d+$/);
assert.match(catalog.node?.pin?.sha256 ?? '', /^[a-f0-9]{64}$/);
assert.match(bootstrapNodeIfNeeded, /CORE_BUNDLE_INCOMPLETE:node/);
assert.match(bootstrapNodeIfNeeded, /node_modules\.tar/);
assert.doesNotMatch(bootstrapNodeIfNeeded, /releaseVersion = '22/, 'Node version must come from optional-runtimes.json node.pin');
assert.doesNotMatch(bootstrapNode, /CQR_NODE_VERSION/, 'bootstrap-node reads only the catalog pin (or explicit params)');
assert.doesNotMatch(embedSrc, /=\s*process\.execPath|\(process\.execPath/, 'embed must use the pinned official zip, not the build PC node');
assert.match(publishSrc, /Node pin OK/);
assert.match(publishSrc, /createCanvas\(2, 2\)/);
assert.match(publishSrc, /schema: 2/);
assert.match(publishSrc, /readPeImports/);
assert.match(publishSrc, /MAX_BUNDLE_REL_PATH = 160/);
assert.doesNotMatch(publishSrc, /npm\.cmd/, 'vendor build must always use the bundled npm-cli');
// canvas binary is a hard core dependency.
assert.match(coreDeps, /skia\.win32-x64-msvc\.node/);
assert.match(coreDeps, /CORE_DEPENDENCY_CANVAS_BINARY_MISSING/);
// No PC-installed node/npm/python fallbacks in installer bootstraps.
for (const [name, src] of [['bootstrap-npm-deps', npmDeps], ['bootstrap-oss-sidecars', ossSidecars], ['bootstrap-playwright', playwright]]) {
  assert.doesNotMatch(src, /Get-Command (node|npm|python)/, `${name} must not fall back to PATH tools`);
  assert.doesNotMatch(src, /ProgramFiles/, `${name} must not use Program Files\\nodejs`);
  assert.doesNotMatch(src, /npm\.cmd/, `${name} must not call npm.cmd`);
}
// Shared helpers: fixed log location, hermetic env, bundled npm, curl/tar, step protocol.
assert.match(cqrNative, /C:\\ProgramData\\MYAgent/);
assert.match(cqrNative, /C:\\MYAgent-logs/);
assert.match(cqrNative, /function Set-CqrHermeticEnv/);
assert.match(cqrNative, /function Invoke-CqrNpm/);
assert.match(cqrNative, /--ignore-scripts/);
assert.match(cqrNative, /NODE_EXTRA_CA_CERTS/);
assert.match(cqrNative, /NPM_FILE_LOCKED/);
assert.match(cqrNative, /--retry-all-errors/);
assert.match(cqrNative, /'tar\.exe'/);
assert.match(cqrNative, /##CQR-STEP id=/);
assert.match(install, /Write-CqrSummary/);
assert.match(install, /Invoke-InstallPreflight/);
assert.match(preflight, /INSTALL_PATH_TOO_LONG/);
assert.match(preflight, /RUNTIME_PREREQ_MISSING:vcruntime/);
assert.match(preflight, /registry\.npmjs\.org/);
assert.doesNotMatch(installUi, /function Get-StageText/, 'UI must read only ##CQR-STEP, never raw log text');
assert.match(installUi, /Update-StepFromLine/);
for (const step of ['preflight', 'copy', 'node', 'core_restore', 'core_verify', 'finish']) {
  assert.ok(catalog.installer_ui?.steps?.[step], `installer_ui.steps.${step} label missing`);
}
for (const code of ['CANVAS_BINARY_MISSING', 'RUNTIME_PREREQ_MISSING', 'CORE_BUNDLE_INCOMPLETE', 'NPM_FILE_LOCKED',
  'WEBVIEW2_RUNTIME_MISSING', 'INSTALL_DISK_SPACE_LOW', 'DOWNLOAD_FAILED', 'INSTALL_TARGET_IN_USE']) {
  assert.ok(catalog.installer_ui?.causes?.[code], `installer_ui.causes.${code} guidance missing`);
}

const repomix = catalog.optional_runtimes.find((item) => item.id === 'repomix');
const playwrightCatalog = catalog.optional_runtimes.find((item) => item.id === 'playwright');
assert.equal(repomix?.default_selected, false, 'Repomix must not trigger online npm by default');
assert.ok(
  playwrightCatalog?.markers?.includes('runtime/playwright/package/node_modules/playwright/package.json'),
  'Playwright marker must use isolated package root',
);

const psFiles = [
  'tools/cqr-native.ps1',
  'tools/core-npm-deps.ps1',
  'tools/bootstrap-node-if-needed.ps1',
  'tools/bootstrap-node.ps1',
  'tools/playwright-runtime.ps1',
  'tools/restore-core-npm-deps.ps1',
  'tools/bootstrap-npm-deps-if-needed.ps1',
  'tools/bootstrap-npm-deps.ps1',
  'tools/bootstrap-playwright-if-needed.ps1',
  'tools/bootstrap-playwright.ps1',
  'tools/bootstrap-oss-sidecars.ps1',
  'tools/bootstrap-repomix-if-needed.ps1',
  'tools/bootstrap-markitdown-if-needed.ps1',
  'tools/bootstrap-ast-grep-if-needed.ps1',
  'tools/install/install-paths.ps1',
  'tools/install/install-preflight.ps1',
  'tools/install/install-transaction.ps1',
  'tools/install/install.ps1',
  'tools/install/install-ui.ps1',
  'tools/install/install-optional.ps1',
  'tools/install/optional-runtimes.ps1',
].map((rel) => path.join(root, rel));
const escapePs = (value) => value.replaceAll("'", "''");
const parseCommand = [
  '$failed = $false',
  ...psFiles.map((file) => `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${escapePs(file)}',[ref]$t,[ref]$e);if($e.Count){$e|%{Write-Error $_.Message};$failed=$true}`),
  "if($failed){exit 1};'installer-powershell-parse: PASS'",
].join(';');
const parsed = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', parseCommand], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(parsed.status, 0, parsed.stderr || parsed.stdout);

const playwrightCheck = [
  `. '${escapePs(path.join(root, 'tools', 'playwright-runtime.ps1'))}'`,
  `$fixture='${escapePs(path.join(os.tmpdir(), `my-agent-pw-marker-${process.pid}`))}'`,
  'Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue',
  "$pkg=Join-Path $fixture 'runtime\\playwright\\package\\node_modules\\playwright'",
  "$browsers=Join-Path $fixture 'runtime\\playwright\\browsers'",
  'New-Item -ItemType Directory -Force -Path $pkg,$browsers|Out-Null',
  `Set-Content -LiteralPath (Join-Path $pkg 'package.json') -Value '{"name":"playwright","version":"1.52.0"}'`,
  "Set-Content -LiteralPath (Join-Path $browsers '.chromium-installed') -Value ok",
  'if(Test-PlaywrightRuntime -Root $fixture){throw "stale marker accepted without browser executable"}',
  "$chrome=Join-Path $browsers 'chromium-test\\chrome-win'",
  'New-Item -ItemType Directory -Force -Path $chrome|Out-Null',
  "Set-Content -LiteralPath (Join-Path $chrome 'chrome.exe') -Value fixture",
  'if(-not (Test-PlaywrightRuntime -Root $fixture)){throw "complete fixture rejected"}',
  `Set-Content -LiteralPath (Join-Path $pkg 'package.json') -Value '{"name":"playwright","version":"9.9.9"}'`,
  'if(Test-PlaywrightRuntime -Root $fixture){throw "wrong package version accepted"}',
  'Remove-Item -LiteralPath $fixture -Recurse -Force',
  "'playwright-completion-check: PASS'",
].join(';');
const playwrightChecked = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', playwrightCheck], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(playwrightChecked.status, 0, playwrightChecked.stderr || playwrightChecked.stdout);

const playwrightPolicyCheck = [
  `. '${escapePs(path.join(root, 'tools', 'playwright-runtime.ps1'))}'`,
  `$fixture='${escapePs(path.join(os.tmpdir(), `my-agent-pw-policy-${process.pid}`))}'`,
  'Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue',
  "$configDir=Join-Path $fixture 'data\\config';New-Item -ItemType Directory -Force -Path $configDir|Out-Null",
  "$config=Join-Path $configDir 'user-overrides.json';Set-Content -LiteralPath $config -Value '{invalid'",
  "$rejected=$false;try{Enable-PlaywrightLocalhostPolicy -Root $fixture}catch{if($_.Exception.Message -match 'PLAYWRIGHT_POLICY_CONFIG_INVALID'){$rejected=$true}else{throw}}",
  "if(-not $rejected){throw 'invalid user overrides were accepted'}",
  "if((Get-Content -LiteralPath $config -Raw).Trim() -ne '{invalid'){throw 'invalid user overrides were overwritten'}",
  "if(@(Get-ChildItem -LiteralPath $configDir -Filter 'user-overrides.json.invalid-*.bak').Count -ne 1){throw 'invalid user overrides backup missing'}",
  "Set-Content -LiteralPath $config -Value '{}'",
  'Enable-PlaywrightLocalhostPolicy -Root $fixture',
  "$doc=Get-Content -LiteralPath $config -Raw|ConvertFrom-Json;if($doc.playwright_allow_localhost -ne $true){throw 'playwright policy was not persisted on retry'}",
  'Remove-Item -LiteralPath $fixture -Recurse -Force',
  "'playwright-policy-retry-check: PASS'",
].join(';');
const playwrightPolicyChecked = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', playwrightPolicyCheck], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(playwrightPolicyChecked.status, 0, playwrightPolicyChecked.stderr || playwrightPolicyChecked.stdout);

const optionalStateCheck = [
  `. '${escapePs(path.join(root, 'tools', 'install', 'optional-runtimes.ps1'))}'`,
  `$fixture='${escapePs(path.join(os.tmpdir(), `my-agent-optional-state-${process.pid}`))}'`,
  'Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue',
  'New-Item -ItemType Directory -Force -Path $fixture|Out-Null',
  "$env:MY_AGENT_INSTALL_LOG='C:\\ProgramData\\MYAgent\\install-logs\\install-test.log'",
  "$res=@([pscustomobject]@{id='ast_grep';state='installed';installed_version='0.45.0';sha256=('a'*64);duration_ms=1200;failure_code=$null;log_path=$env:MY_AGENT_INSTALL_LOG;at='t'},[pscustomobject]@{id='repomix';state='failed';installed_version=$null;sha256=('b'*64);duration_ms=900;failure_code='DOWNLOAD_FAILED';log_path=$env:MY_AGENT_INSTALL_LOG;at='t'})",
  "Save-OptionalRuntimeSelection -Root $fixture -Selected @('repomix','ast_grep') -Installed @('ast_grep') -Failed @('repomix') -Results $res",
  '$doc=Read-OptionalRuntimeSelection $fixture',
  "if($doc.version -ne 3){throw 'optional state schema was not upgraded'}",
  "if($doc.runtimes.ast_grep.installed_version -ne '0.45.0' -or $doc.runtimes.ast_grep.duration_ms -ne 1200){throw 'runtime install record missing'}",
  "if($doc.runtimes.repomix.failure_code -ne 'DOWNLOAD_FAILED' -or -not $doc.runtimes.repomix.log_path){throw 'runtime failure record missing'}",
  "if($doc.log_path -ne $env:MY_AGENT_INSTALL_LOG){throw 'log_path missing'}",
  "if(@($doc.requested) -notcontains 'repomix'){throw 'requested state missing'}",
  "if(@($doc.installed) -notcontains 'ast_grep'){throw 'installed state missing'}",
  "if(@($doc.failed) -notcontains 'repomix'){throw 'failed state missing'}",
  'Remove-Item -LiteralPath $fixture -Recurse -Force',
  "'optional-runtime-state-check: PASS'",
].join(';');
const optionalStateChecked = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', optionalStateCheck], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(optionalStateChecked.status, 0, optionalStateChecked.stderr || optionalStateChecked.stdout);

const nativeArgCheck = [
  `. '${escapePs(path.join(root, 'tools', 'cqr-native.ps1'))}'`,
  `$fixture='${escapePs(path.join(os.tmpdir(), `my agent native args ${process.pid}`))}'`,
  'Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue',
  'New-Item -ItemType Directory -Force -Path $fixture|Out-Null',
  `$script=Join-Path $fixture 'echo args.cjs';$out=Join-Path $fixture 'args output.txt'`,
  `[IO.File]::WriteAllText($script, 'require("fs").writeFileSync(process.argv[2], process.argv[3], "utf8");')`,
  `$code=Invoke-CqrNativeTimed -FilePath '${escapePs(process.execPath)}' -ArgumentList @($script,$out,'hello world') -TimeoutSec 10`,
  "if($code -ne 0){throw \"native argument fixture failed: $code\"}",
  "if((Get-Content -LiteralPath $out -Raw) -ne 'hello world'){throw 'space-containing argument was split'}",
  'Remove-Item -LiteralPath $fixture -Recurse -Force',
  "'native-space-argument-check: PASS'",
].join(';');
const nativeArgChecked = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', nativeArgCheck], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(nativeArgChecked.status, 0, nativeArgChecked.stderr || nativeArgChecked.stdout);

const nodeBootstrapRoot = mkdtempSync(path.join(os.tmpdir(), 'my-agent-node-bootstrap-'));
try {
  const toolsDir = path.join(nodeBootstrapRoot, 'tools');
  const cacheDir = path.join(toolsDir, 'cache');
  const archiveRoot = path.join(nodeBootstrapRoot, `node-v${process.versions.node}-win-x64`);
  const destination = path.join(nodeBootstrapRoot, 'runtime', 'node');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(archiveRoot, { recursive: true });
  mkdirSync(destination, { recursive: true });
  copyFileSync(path.join(root, 'tools', 'bootstrap-node.ps1'), path.join(toolsDir, 'bootstrap-node.ps1'));
  copyFileSync(path.join(root, 'tools', 'cqr-native.ps1'), path.join(toolsDir, 'cqr-native.ps1'));
  copyFileSync(process.execPath, path.join(archiveRoot, 'node.exe'));
  copyFileSync(process.execPath, path.join(destination, 'node.exe'));
  writeFileSync(path.join(destination, 'old-runtime.txt'), 'old');
  const archivePath = path.join(cacheDir, `node-v${process.versions.node}-win-x64.zip`);
  const compressed = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `Compress-Archive -LiteralPath '${escapePs(archiveRoot)}' -DestinationPath '${escapePs(archivePath)}' -Force`,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(compressed.status, 0, compressed.stderr || compressed.stdout);
  const fixtureArchiveSha256 = createHash('sha256').update(readFileSync(archivePath)).digest('hex');

  const installed = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(toolsDir, 'bootstrap-node.ps1'),
    '-Dest', destination, '-Version', process.versions.node, '-ExpectedArchiveSha256', fixtureArchiveSha256,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  assert.ok(!existsSync(path.join(destination, 'old-runtime.txt')), 'verified Node staging must replace the old runtime');
  assert.ok(!existsSync(`${destination}.previous`), 'successful Node swap must remove its backup');

  writeFileSync(archivePath, 'not a zip');
  const corrupt = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(toolsDir, 'bootstrap-node.ps1'),
    '-Dest', destination, '-Version', process.versions.node, '-ExpectedArchiveSha256', fixtureArchiveSha256,
  ], { cwd: root, encoding: 'utf8' });
  assert.notEqual(corrupt.status, 0, 'a corrupt cached Node archive must fail');
  assert.ok(!existsSync(archivePath), 'a corrupt Node cache must be removed so the next attempt can redownload');
  assert.ok(existsSync(path.join(destination, 'node.exe')), 'archive validation failure must preserve the current Node runtime');
} finally {
  rmSync(nodeBootstrapRoot, { recursive: true, force: true });
}

// Reinstall over an older release: install copies the new node.exe + node_modules.tar but
// leaves the old runtime\node\node_modules (it never deletes folders it did not ship).
// The bundled npm tar must replace that old npm instead of being skipped.
const npmReinstallRoot = mkdtempSync(path.join(os.tmpdir(), 'my-agent-npm-reinstall-'));
try {
  const toolsDir = path.join(npmReinstallRoot, 'tools');
  const nodeDir = path.join(npmReinstallRoot, 'runtime', 'node');
  const defaultsDir = path.join(npmReinstallRoot, 'core', 'config', 'defaults');
  for (const dir of [toolsDir, defaultsDir, path.join(nodeDir, 'node_modules', 'npm', 'bin')]) mkdirSync(dir, { recursive: true });
  for (const name of ['bootstrap-node-if-needed.ps1', 'cqr-native.ps1']) {
    copyFileSync(path.join(root, 'tools', name), path.join(toolsDir, name));
  }
  writeFileSync(path.join(defaultsDir, 'optional-runtimes.json'), JSON.stringify({
    node: { pin: { version: process.versions.node, url: 'https://example.invalid/node.zip', sha256: 'a'.repeat(64) } },
  }));
  copyFileSync(process.execPath, path.join(nodeDir, 'node.exe'));
  writeFileSync(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), "console.log('10.0.0-old')\n");
  writeFileSync(path.join(nodeDir, 'node_modules', 'npm', 'old-only.txt'), 'old');
  const bundled = path.join(npmReinstallRoot, 'bundled');
  mkdirSync(path.join(bundled, 'npm', 'bin'), { recursive: true });
  writeFileSync(path.join(bundled, 'npm', 'bin', 'npm-cli.js'), "console.log('11.0.0-bundled')\n");
  writeFileSync(path.join(bundled, 'npm', 'package.json'), '{"name":"npm","version":"11.0.0-bundled"}\n');
  const tarPath = path.join(nodeDir, 'node_modules.tar');
  const packed = spawnSync('tar.exe', ['-cf', tarPath, '-C', bundled, '.'], { encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  writeFileSync(`${tarPath}.json`, JSON.stringify({
    schema: 1, sha256: createHash('sha256').update(readFileSync(tarPath)).digest('hex'), files: 2,
  }));
  const ran = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(toolsDir, 'bootstrap-node-if-needed.ps1'), '-Root', npmReinstallRoot,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr || ran.stdout);
  assert.match(ran.stdout, /npm=11\.0\.0-bundled/, 'the bundled npm tar must replace an older npm left by a previous install');
  assert.ok(!existsSync(path.join(nodeDir, 'node_modules', 'npm', 'old-only.txt')), 'old npm files must not survive the swap');
  assert.ok(!existsSync(tarPath) && !existsSync(`${tarPath}.json`), 'the npm tar is removed once unpacked');
  const again = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(toolsDir, 'bootstrap-node-if-needed.ps1'), '-Root', npmReinstallRoot,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr || again.stdout);
  assert.match(again.stdout, /npm=11\.0\.0-bundled/, 'later starts (no tar) keep the unpacked npm');
} finally {
  rmSync(npmReinstallRoot, { recursive: true, force: true });
}

const optionalFailureIsolationCheck = [
  `$fixture='${escapePs(path.join(os.tmpdir(), `my-agent-optional-failure-${process.pid}`))}'`,
  'Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue',
  "New-Item -ItemType Directory -Force -Path (Join-Path $fixture 'tools')|Out-Null",
  `Copy-Item -LiteralPath '${escapePs(path.join(root, 'tools', 'install', 'optional-runtimes.ps1'))}' -Destination (Join-Path $fixture 'optional-runtimes.ps1')`,
  `$child=Join-Path $fixture 'tools\\bootstrap-ffmpeg-if-needed.ps1'`,
  "[IO.File]::WriteAllText($child, \"param([string]`$Root)`nWrite-Error 'fixture failure'`nexit 7`n\")",
  `. (Join-Path $fixture 'optional-runtimes.ps1')`,
  `$ErrorActionPreference='Stop'`,
  `$result=Install-SelectedOptionalRuntimes -Root $fixture -Selected @('ffmpeg')`,
  "if(@($result.Failed) -notcontains 'ffmpeg'){throw 'optional failure escaped or was not recorded'}",
  'Remove-Item -LiteralPath $fixture -Recurse -Force',
  "'optional-failure-isolation-check: PASS'",
].join(';');
const optionalFailureIsolated = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', optionalFailureIsolationCheck], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(optionalFailureIsolated.status, 0, optionalFailureIsolated.stderr || optionalFailureIsolated.stdout);

const fullTransactionCheck = [
  "$ErrorActionPreference='Stop'",
  `. '${escapePs(path.join(root, 'tools', 'install', 'install-transaction.ps1'))}'`,
  'function Should-SkipRel([string]$rel){return $false}',
  `$fixture='${escapePs(path.join(os.tmpdir(), `my-agent-full-transaction-${process.pid}`))}'`,
  "$src=Join-Path $fixture 'source';$dst=Join-Path $fixture 'target'",
  'Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue',
  'New-Item -ItemType Directory -Force -Path $src,$dst|Out-Null',
  "Set-Content -LiteralPath (Join-Path $src 'a.txt') -Value new-a",
  "Set-Content -LiteralPath (Join-Path $dst 'a.txt') -Value old-a",
  "New-Item -ItemType Directory -Force -Path (Join-Path $dst 'core')|Out-Null",
  "Set-Content -LiteralPath (Join-Path $dst 'core\\stale.txt') -Value old-stale",
  "Set-Content -LiteralPath (Join-Path $dst 'INSTALL-DONE.txt') -Value old-marker",
  "New-Item -ItemType Directory -Force -Path (Join-Path $dst 'node_modules')|Out-Null",
  "Set-Content -LiteralPath (Join-Path $dst 'node_modules\\old-core.txt') -Value old-core",
  '$tx=Start-InstallProductTransaction -SourceRoot $src -TargetRoot $dst -RunId fullfail01',
  "if((Get-Content -LiteralPath (Join-Path $dst 'a.txt') -Raw).Trim() -ne 'new-a'){throw 'new payload missing'}",
  "if(Test-Path -LiteralPath (Join-Path $dst 'core\\stale.txt')){throw 'stale managed file was not removed'}",
  "if(Test-Path -LiteralPath (Join-Path $dst 'INSTALL-DONE.txt')){throw 'old completion marker remained during transaction'}",
  "Move-Item -LiteralPath (Join-Path $dst 'node_modules') -Destination (Join-Path $dst 'node_modules.previous')",
  "New-Item -ItemType Directory -Force -Path (Join-Path $dst 'node_modules')|Out-Null",
  "Set-Content -LiteralPath (Join-Path $dst 'node_modules\\new-core.txt') -Value new-core",
  'Undo-InstallTransaction $tx',
  "if((Get-Content -LiteralPath (Join-Path $dst 'a.txt') -Raw).Trim() -ne 'old-a'){throw 'product rollback failed'}",
  "if((Get-Content -LiteralPath (Join-Path $dst 'core\\stale.txt') -Raw).Trim() -ne 'old-stale'){throw 'stale rollback failed'}",
  "if((Get-Content -LiteralPath (Join-Path $dst 'INSTALL-DONE.txt') -Raw).Trim() -ne 'old-marker'){throw 'completion marker rollback failed'}",
  "if(-not (Test-Path -LiteralPath (Join-Path $dst 'node_modules\\old-core.txt'))){throw 'core runtime rollback failed'}",
  '$tx=Start-InstallProductTransaction -SourceRoot $src -TargetRoot $dst -RunId fullok001',
  "Set-Content -LiteralPath (Join-Path $dst 'INSTALL-DONE.txt') -Value new-marker",
  'Complete-InstallProductTransaction $tx',
  "if(Test-Path -LiteralPath (Join-Path $dst '.install-transaction.json')){throw 'committed state was not cleared'}",
  "if(Test-Path -LiteralPath (Join-Path $dst 'core\\stale.txt')){throw 'stale file returned after commit'}",
  "Set-Content -LiteralPath (Join-Path $src 'a.txt') -Value interrupted-a",
  '$tx=Start-InstallProductTransaction -SourceRoot $src -TargetRoot $dst -RunId interrupt01',
  'Recover-PendingInstallTransaction $dst',
  "if((Get-Content -LiteralPath (Join-Path $dst 'a.txt') -Raw).Trim() -ne 'new-a'){throw 'interrupted install was not recovered'}",
  "Set-Content -LiteralPath (Join-Path $dst 'untouched.txt') -Value untouched",
  "$earlyStage=Join-Path $dst '.install-payload-early0001';$earlyBackup=Join-Path $dst '.install-backup-early0001'",
  'New-Item -ItemType Directory -Force -Path $earlyStage,$earlyBackup|Out-Null',
  "$early=[pscustomobject]@{RunId='early0001';TargetRoot=$dst;StageRoot=$earlyStage;BackupRoot=$earlyBackup;Affected=@('untouched.txt','never-created.txt');PreviouslyExisting=@('untouched.txt');CoreHadPrevious=$true;StartedAt=(Get-Date -Format o)}",
  'Write-InstallTransactionState $early',
  'Recover-PendingInstallTransaction $dst',
  "if((Get-Content -LiteralPath (Join-Path $dst 'untouched.txt') -Raw).Trim() -ne 'untouched'){throw 'pre-move recovery deleted an untouched old file'}",
  "$unsafeState=@{version=2;run_id='unsafe001';target_root=$dst;stage_root=(Join-Path $dst 'data');backup_root=(Join-Path $dst 'data');affected=@('sessions');previously_existing=@('sessions');core_had_previous=$true;started_at=(Get-Date -Format o)}|ConvertTo-Json",
  "Set-Content -LiteralPath (Join-Path $dst '.install-transaction.json') -Value $unsafeState",
  "$unsafeRejected=$false;try{Recover-PendingInstallTransaction $dst}catch{if($_.Exception.Message -match 'INSTALL_RECOVERY_(STAGE|BACKUP)_PATH_INVALID'){$unsafeRejected=$true}else{throw}}",
  "if(-not $unsafeRejected){throw 'unsafe in-target recovery roots were accepted'}",
  "Remove-Item -LiteralPath (Join-Path $dst '.install-transaction.json') -Force",
  "$migrationSrc=Join-Path $fixture 'migration-source';$migrationDst=Join-Path $fixture 'migration-target'",
  "New-Item -ItemType Directory -Force -Path (Join-Path $migrationSrc 'shape'),$migrationDst|Out-Null",
  "Set-Content -LiteralPath (Join-Path $migrationSrc 'shape\\child.txt') -Value child",
  "Set-Content -LiteralPath (Join-Path $migrationDst 'shape') -Value old-file",
  "$oldManifest=@{version=1;files=@('shape')}|ConvertTo-Json;Set-Content -LiteralPath (Join-Path $migrationDst '.install-product-files.json') -Value $oldManifest",
  '$tx=Start-InstallProductTransaction -SourceRoot $migrationSrc -TargetRoot $migrationDst -RunId migrate01',
  "if((Get-Content -LiteralPath (Join-Path $migrationDst 'shape\\child.txt') -Raw).Trim() -ne 'child'){throw 'file-to-directory migration failed'}",
  'Undo-InstallTransaction $tx',
  "if((Get-Content -LiteralPath (Join-Path $migrationDst 'shape') -Raw).Trim() -ne 'old-file'){throw 'file-to-directory rollback failed'}",
  "$reverseSrc=Join-Path $fixture 'reverse-source';$reverseDst=Join-Path $fixture 'reverse-target'",
  "New-Item -ItemType Directory -Force -Path $reverseSrc,(Join-Path $reverseDst 'shape')|Out-Null",
  "Set-Content -LiteralPath (Join-Path $reverseSrc 'shape') -Value new-file",
  "Set-Content -LiteralPath (Join-Path $reverseDst 'shape\\old.txt') -Value old-child",
  "$reverseManifest=@{version=1;files=@('shape\\old.txt')}|ConvertTo-Json;Set-Content -LiteralPath (Join-Path $reverseDst '.install-product-files.json') -Value $reverseManifest",
  '$tx=Start-InstallProductTransaction -SourceRoot $reverseSrc -TargetRoot $reverseDst -RunId reverse01',
  "if(-not (Test-Path -LiteralPath (Join-Path $reverseDst 'shape') -PathType Leaf)){throw 'directory-to-file migration failed'}",
  "if((Get-Content -LiteralPath (Join-Path $reverseDst 'shape') -Raw).Trim() -ne 'new-file'){throw 'directory-to-file payload mismatch'}",
  'Undo-InstallTransaction $tx',
  "if((Get-Content -LiteralPath (Join-Path $reverseDst 'shape\\old.txt') -Raw).Trim() -ne 'old-child'){throw 'directory-to-file rollback failed'}",
  'Remove-Item -LiteralPath $fixture -Recurse -Force',
  "'full-install-transaction-check: PASS'",
].join(';');
const fullTransactionChecked = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', fullTransactionCheck], {
  cwd: root,
  encoding: 'utf8',
});
assert.equal(fullTransactionChecked.status, 0, fullTransactionChecked.stderr || fullTransactionChecked.stdout);

function seedModule(base, rel, pkg, extra = {}) {
  const dir = path.join(base, 'nm', ...rel.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0', type: 'module', main: 'index.js', ...extra }));
  writeFileSync(path.join(dir, 'index.js'), 'export const ok = true;\n');
  return dir;
}

const temp = mkdtempSync(path.join(os.tmpdir(), 'my-agent-core-restore-'));
try {
  const tools = path.join(temp, 'tools');
  const runtimeNode = path.join(temp, 'runtime', 'node');
  mkdirSync(tools, { recursive: true });
  mkdirSync(runtimeNode, { recursive: true });
  for (const name of ['core-npm-deps.ps1', 'restore-core-npm-deps.ps1', 'cqr-native.ps1']) {
    copyFileSync(path.join(root, 'tools', name), path.join(tools, name));
  }
  copyFileSync(process.execPath, path.join(runtimeNode, 'node.exe'));

  const sdk = seedModule(temp, '@modelcontextprotocol/sdk', '@modelcontextprotocol/sdk', {
    exports: { './client/index.js': './client/index.js' },
  });
  mkdirSync(path.join(sdk, 'client'), { recursive: true });
  writeFileSync(path.join(sdk, 'client', 'index.js'), 'export const ok = true;\n');
  seedModule(temp, 'mammoth', 'mammoth');
  seedModule(temp, 'pdf-parse', 'pdf-parse');
  seedModule(temp, 'ssh2', 'ssh2');
  const canvas = seedModule(temp, '@napi-rs/canvas', '@napi-rs/canvas');
  writeFileSync(path.join(canvas, 'index.js'), 'export function createCanvas() { return { getContext: () => ({}) }; }\n');
  const canvasBin = path.join(temp, 'nm', '@napi-rs', 'canvas-win32-x64-msvc');
  mkdirSync(canvasBin, { recursive: true });
  writeFileSync(path.join(canvasBin, 'skia.win32-x64-msvc.node'), 'fixture');
  mkdirSync(path.join(temp, 'node_modules'), { recursive: true });
  writeFileSync(path.join(temp, 'node_modules', 'old-runtime.txt'), 'old');

  const run = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(tools, 'restore-core-npm-deps.ps1'), '-Root', temp,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.ok(existsSync(path.join(temp, 'node_modules', 'mammoth', 'package.json')));
  assert.ok(existsSync(path.join(temp, 'node_modules', 'ssh2', 'package.json')));
  assert.ok(!existsSync(path.join(temp, 'node_modules', 'old-runtime.txt')), 'old runtime must be atomically replaced');
  assert.ok(!existsSync(path.join(temp, 'node_modules.previous')), 'backup must be removed after verification');

  rmSync(path.join(temp, 'nm', 'ssh2'), { recursive: true, force: true });
  writeFileSync(path.join(temp, 'node_modules', 'keep-on-failure.txt'), 'keep');
  const failed = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(tools, 'restore-core-npm-deps.ps1'), '-Root', temp,
  ], { cwd: root, encoding: 'utf8' });
  assert.notEqual(failed.status, 0, 'corrupt bundle must fail');
  assert.ok(existsSync(path.join(temp, 'node_modules', 'keep-on-failure.txt')), 'failed staging validation must preserve current runtime');
} finally {
  rmSync(temp, { recursive: true, force: true });
}

const builtProbePath = path.join(root, 'core', 'dist', 'browser', 'playwright-probe.js');
if (existsSync(builtProbePath)) {
  const isolated = mkdtempSync(path.join(os.tmpdir(), 'my-agent-playwright-isolated-'));
  try {
    const packageDir = path.join(isolated, 'runtime', 'playwright', 'package', 'node_modules', 'playwright');
    const browserDir = path.join(isolated, 'runtime', 'playwright', 'browsers', 'chromium-test', 'chrome-win');
    mkdirSync(packageDir, { recursive: true });
    mkdirSync(browserDir, { recursive: true });
    writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'playwright', version: '1.52.0', main: 'index.js' }));
    writeFileSync(path.join(packageDir, 'index.js'), 'module.exports={chromium:{isolated:true}};\n');
    writeFileSync(path.join(isolated, 'runtime', 'playwright', 'browsers', '.chromium-installed'), 'ok');
    writeFileSync(path.join(browserDir, 'chrome.exe'), 'fixture');
    const builtProbe = await import(`${pathToFileURL(builtProbePath).href}?t=${Date.now()}`);
    const result = builtProbe.probePlaywright(isolated);
    assert.equal(result.available, true);
    assert.match(result.module_path, /runtime[\\/]playwright[\\/]package/);
    const loaded = await builtProbe.importPlaywright(isolated);
    assert.equal(loaded.chromium.isolated, true, 'runtime loader must import from isolated package root');
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

// Release gate runs on the final install ZIP, and delta-shipped ffmpeg bootstrap
// must keep working with the older tools\cqr-native.ps1 left by an update.
assert.match(publishSrc, /verify-install-zip-isolated\.mjs/, 'publish must gate on the isolated final-ZIP load check');
assert.match(read('tools/verify-install-zip-isolated.mjs'), /createCanvas\(1, 1\)[\s\S]*ssh loopback/, 'isolated ZIP gate must load canvas and run ssh loopback');
assert.match(read('tools/bootstrap-ffmpeg.ps1'), /delta-compatible path/, 'bootstrap-ffmpeg needs the delta-compatible pinned path');

console.log('verify-installer-runtime-layout: ok');
