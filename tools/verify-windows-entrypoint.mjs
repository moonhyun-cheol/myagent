#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

const project = read('shell/CqrPa.Shell/CqrPa.Shell.csproj');
for (const marker of [
  '<OutputType>WinExe</OutputType>',
  '<RuntimeIdentifier>win-x64</RuntimeIdentifier>',
  '<SelfContained>true</SelfContained>',
  '<PublishSingleFile>true</PublishSingleFile>',
  '<IncludeNativeLibrariesForSelfExtract>true</IncludeNativeLibrariesForSelfExtract>',
  '<ApplicationManifest>app.manifest</ApplicationManifest>',
]) {
  assert.ok(project.includes(marker), `shell publish contract missing: ${marker}`);
}

const shellManifest = read('shell/CqrPa.Shell/app.manifest');
assert.match(shellManifest, /manifestVersion="1\.0"/);
assert.match(
  shellManifest,
  /<dpiAware[^>]*>true\/pm<\/dpiAware>/,
  'WPF shell must declare per-monitor DPI in app.manifest (ApplicationHighDpiMode is WinForms-only)',
);
assert.match(shellManifest, /<dpiAwareness[^>]*>PerMonitorV2,PerMonitor<\/dpiAwareness>/);
assert.ok(project.includes('WFAC010'), 'shell csproj must suppress WFAC010 for manifest DPI declarations');

// Source strings are not enough: update 62 shipped ApplicationHighDpiMode (WinForms-only), which
// left the built WPF exe without any DPI declaration. Inspect the RT_MANIFEST embedded in each
// built shell exe that exists locally, so a stale or regressed build fails here.
function readEmbeddedManifest(file) {
  const buf = readFileSync(file);
  if (buf.readUInt16LE(0) !== 0x5a4d) throw new Error(`${file}: not a PE file`);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x4550) throw new Error(`${file}: missing PE signature`);
  const sectionCount = buf.readUInt16LE(pe + 6);
  const optionalSize = buf.readUInt16LE(pe + 20);
  const optional = pe + 24;
  const magic = buf.readUInt16LE(optional);
  const dataDirs = optional + (magic === 0x20b ? 112 : 96);
  const resourceRva = buf.readUInt32LE(dataDirs + 2 * 8);
  if (!resourceRva) return null;
  const sections = [];
  for (let i = 0; i < sectionCount; i += 1) {
    const s = optional + optionalSize + i * 40;
    sections.push({
      va: buf.readUInt32LE(s + 12),
      vsize: Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16)),
      raw: buf.readUInt32LE(s + 20),
    });
  }
  const toOffset = (rva) => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + x.vsize);
    if (!s) throw new Error(`${file}: RVA 0x${rva.toString(16)} outside sections`);
    return rva - s.va + s.raw;
  };
  const base = toOffset(resourceRva);
  const entries = (dirOffset) => {
    const count = buf.readUInt16LE(base + dirOffset + 12) + buf.readUInt16LE(base + dirOffset + 14);
    return Array.from({ length: count }, (_, i) => {
      const e = base + dirOffset + 16 + i * 8;
      const target = buf.readUInt32LE(e + 4);
      return { id: buf.readUInt32LE(e), subdir: (target & 0x80000000) !== 0, offset: target & 0x7fffffff };
    });
  };
  const manifestType = entries(0).find((e) => e.id === 24 && e.subdir); // RT_MANIFEST
  if (!manifestType) return null;
  const nameEntry = entries(manifestType.offset).find((e) => e.subdir);
  const langEntry = nameEntry && entries(nameEntry.offset).find((e) => !e.subdir);
  if (!langEntry) return null;
  const dataRva = buf.readUInt32LE(base + langEntry.offset);
  const dataSize = buf.readUInt32LE(base + langEntry.offset + 4);
  const start = toOffset(dataRva);
  return buf.subarray(start, start + dataSize).toString('utf8');
}

const builtShellExes = ['bin/my-agent/MYAgent.exe', 'MYAgent.exe'].filter((rel) => existsSync(path.join(root, rel)));
for (const rel of builtShellExes) {
  const embedded = readEmbeddedManifest(path.join(root, rel));
  const hint = `${rel}: embedded manifest lacks per-monitor DPI (stale or regressed build; run npm run build:exe)`;
  assert.ok(embedded, `${rel}: no RT_MANIFEST resource found`);
  assert.match(embedded, /<dpiAware[^>]*>\s*true\/pm\s*<\/dpiAware>/, hint);
  assert.match(embedded, /<dpiAwareness[^>]*>\s*PerMonitorV2,PerMonitor\s*<\/dpiAwareness>/, hint);
}
if (!builtShellExes.length) console.log('verify-windows-entrypoint: no built shell exe present; embedded manifest check skipped');

const updaterProject = read('shell/CqrPa.Updater/CqrPa.Updater.csproj');
for (const marker of [
  '<OutputType>WinExe</OutputType>',
  '<RuntimeIdentifier>win-x64</RuntimeIdentifier>',
  '<SelfContained>true</SelfContained>',
  '<PublishSingleFile>true</PublishSingleFile>',
]) {
  assert.ok(updaterProject.includes(marker), `updater publish contract missing: ${marker}`);
}

const publish = read('tools/publish.mjs');
assert.match(publish, /path\.join\(appDir, 'MYAgent\.exe'\)/);
assert.match(publish, /cpSync\(publishedExe, productExe\)/);
assert.match(publish, /MYAgent\.Updater\.exe/);
// 2bd9d77: publish reuses the fresh build-smart updater lane instead of re-publishing it.
assert.match(publish, /bin', 'my-agent-updater', 'MYAgent\.Updater\.exe'/);

const localBuild = read('tools/build-windows-exe.mjs');
assert.match(localBuild, /path\.join\(root, 'MYAgent\.exe'\)/);
assert.match(localBuild, /publishShell/);
assert.match(localBuild, /MYAgent\.Updater\.exe/);
assert.match(localBuild, /publishUpdater/);

const packageDoc = JSON.parse(read('package.json'));
assert.equal(packageDoc.scripts['build:exe'], 'node tools/build-windows-exe.mjs');

assert.deepEqual(
  readdirSync(root).filter((name) => name.toLowerCase().endsWith('.bat')).sort(),
  ['UPDATE.bat', 'install.bat'],
  'root must expose only install and update BAT files',
);
for (const command of [
  'activation-autostart-install.bat',
  'activation-autostart-remove.bat',
  'activation-server.bat',
  'diagnostics.bat',
  'publish-delta.bat',
  'publish-full.bat',
  'publish-slim.bat',
  'refresh-shortcut.bat',
  'reset-first-run.bat',
  'start-legacy.bat',
]) {
  const body = read(`tools/commands/${command}`);
  assert.match(body, /%~dp0\.\.\\\.\./, `${command} must resolve the project root`);
}
assert.equal(existsSync(path.join(root, 'tsconfig.tsbuildinfo')), false);

const delta = read('tools/publish-delta.mjs');
assert.match(delta, /path\.join\(stageDir, 'MYAgent\.exe'\)/);
assert.match(delta, /path\.join\(stageDir, 'MYAgent\.Updater\.exe'\)/);

const shortcut = read('tools/desktop-shortcut.ps1');
assert.match(shortcut, /\$shortcut\.TargetPath = \$productExe/);
assert.doesNotMatch(shortcut, /\$shortcut\.TargetPath = \$powershell/);

const installer = read('tools/install/install.ps1');
assert.match(installer, /Join-Path \$targetFull 'MYAgent\.exe'/);
assert.match(installer, /\$shortcut\.TargetPath = \$productExe/);
assert.match(installer, /Test-IsDriveRoot/);
assert.match(installer, /Get-DefaultInstallPath/);
assert.doesNotMatch(
  installer,
  /Test-IsNewFolderOnDriveRoot/,
  'C:\\MYAgent must be allowed when writable; do not block new folders on the drive root',
);
assert.match(installer, /Test-IsElevated/);
assert.match(installer, /Test-IsProtectedSystemFolder/);
assert.match(installer, /Test-IsShellDumpFolder/);
assert.match(installer, /Grant-CurrentUserModify/);
assert.match(installer, /Installed folder is not fully writable/);
assert.match(installer, /data\\vault/);
// npm_config_cache went away with the bundled offline npm (4d13977).
assert.match(installer, /cannot be inside the unzipped app folder/);
assert.match(installer, /OptionalRuntimes/);
assert.match(installer, /Save-OptionalRuntimeSelection/);
assert.match(installer, /Install-SelectedOptionalRuntimes/);
assert.match(installer, /install-paths\.ps1/);

const installPaths = read('tools/install/install-paths.ps1');
assert.match(installPaths, /function Get-CurrentUserInstallPath/);
assert.match(installPaths, /function Get-DefaultInstallPath/);
assert.match(installPaths, /Join-Path \$sys \$name/);
assert.match(installPaths, /LocalApplicationData/);
assert.doesNotMatch(installPaths, /\$env:PUBLIC/);
assert.match(installPaths, /Move-Item -LiteralPath \$source -Destination \$moved/);
assert.match(installPaths, /Get-ProductInstallFolderName/);

const optionalCatalog = JSON.parse(read('core/config/defaults/optional-runtimes.json'));
assert.ok(Array.isArray(optionalCatalog.core_features) && optionalCatalog.core_features.length >= 5);
assert.deepEqual(
  optionalCatalog.optional_runtimes.map((item) => item.id).sort(),
  ['ast_grep', 'ffmpeg', 'markitdown', 'playwright', 'repomix'],
);
const optionalHelper = read('tools/install/optional-runtimes.ps1');
assert.match(optionalHelper, /function Get-OptionalRuntimeCatalog/);
assert.match(optionalHelper, /function Get-DefaultOptionalRuntimeIds/);
assert.match(optionalHelper, /ApplyCatalogDefaults/);
assert.match(optionalHelper, /function Save-OptionalRuntimeSelection/);
assert.match(read('tools/install/install-optional.ps1'), /Install-SelectedOptionalRuntimes/);

const launchCqr = read('tools/launch-cqr.ps1');
assert.match(launchCqr, /Read-OptionalRuntimeSelection/);
assert.doesNotMatch(launchCqr, /bootstrap-pipeline-if-needed/);
assert.doesNotMatch(launchCqr, /runtime\\ffmpeg\\ffmpeg\.exe/);
assert.doesNotMatch(
  installer,
  /Source folder cannot be inside the install target/,
  'must allow install to a parent of the unzipped zip (e.g. C:\\app while zip lives in C:\\app\\MY Agent-*-install-slim\\app)',
);

const playwrightBootstrap = read('tools/bootstrap-playwright.ps1');
assert.match(
  playwrightBootstrap,
  /Invoke-CqrNativeTimed -FilePath \$nodeExe -ArgumentList @\(\$cliJs, 'install', 'chromium'\)/,
);
assert.doesNotMatch(
  playwrightBootstrap,
  /Join-Path \$Root 'runtime\\node\\npx\.cmd'/,
  'Chromium install must not call npx.cmd (Hangul profile / no PATH node)',
);

const installUi = read('tools/install/install-ui.ps1');
// eb32b40 rewrote the installer guidance text; wording is not part of this contract.
assert.match(installUi, /Get-DefaultInstallPath/);
assert.doesNotMatch(installUi, /Test-IsNewFolderOnDriveRoot/);
assert.match(installUi, /function Show-FeatureChecklist/);
assert.match(installUi, /\$script:featureHelpMap/);
assert.match(installUi, /DefaultSelected/);
assert.match(installUi, /passOptionalRuntimesArg/);
for (const m of installUi.matchAll(/-match\s+'([^']*)'/g)) {
  assert.ok(
    !/[^\x00-\x7F]/.test(m[1]),
    `install-ui.ps1 -match must be ASCII-only (PS 5.1 no-BOM Korean becomes nested-quantifier crash): ${m[1]}`,
  );
}

assert.equal(existsSync(path.join(root, 'START.bat')), false, 'root START.bat must stay removed');
const start = read('tools/commands/start-legacy.bat');
const exeBranch = start.indexOf('MYAgent.exe');
const legacyLauncher = start.indexOf('launch-cqr.ps1');
assert.ok(exeBranch >= 0 && legacyLauncher > exeBranch, 'legacy launcher must prefer MYAgent.exe');

const bundleVerify = read('tools/verify-publish-bundle.mjs');
assert.match(bundleVerify, /path: 'MYAgent\.exe'/);
assert.match(bundleVerify, /path: 'MYAgent\.Updater\.exe'/);

const updater = read('tools/update/apply-delta.ps1');
assert.match(updater, /'MYAgent\.exe'/);
assert.match(updater, /'MYAgent\.Updater\.exe'/);

const portPolicy = JSON.parse(read('tools/port-keep-policy.json'));
assert.ok(
  portPolicy.keep.some((rule) => (rule.prefixes || []).includes('tools/install/')),
  'port-apply must not overwrite the install checklist',
);
assert.match(read('tools/port-apply.mjs'), /from '\.\/port-keep-policy\.mjs'/);

console.log('verify-windows-entrypoint: ok');
