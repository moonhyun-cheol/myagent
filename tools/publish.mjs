#!/usr/bin/env node
/**
 * Build the neutral product install zip (no secrets, user data, or organization modules).
 * Usage: node tools/publish.mjs [--no-vendor-node-modules]
 *
 * Release installers are fully offline for the core: the pinned official Node.js
 * (node.exe + npm, core/config/defaults/optional-runtimes.json node.pin) is always
 * embedded. `--no-node` / `--node-mode=deferred` (install-time Node download) are
 * rejected because they made every PC depend on nodejs.org during install.
 */
import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  statSync,
  rmSync,
  mkdirSync,
  cpSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readPeImports, VC_RUNTIME_DLLS } from './pe-imports.mjs';
import { isInstallZipDevelopmentPath } from './install-zip-development-paths.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeModeArg = process.argv.find((a) => a.startsWith('--node-mode='));
if (process.argv.includes('--no-node') || (nodeModeArg && nodeModeArg !== '--node-mode=bundled')) {
  console.error(
    'publish: --no-node / --node-mode=deferred are no longer supported. Release installers always '
    + 'bundle the pinned Node.js + npm so install never downloads Node (offline PCs, proxies).',
  );
  process.exit(1);
}
const preflightDone = process.env.MY_AGENT_BUILD_PREFLIGHT_DONE === '1';
if (!preflightDone) {
  const preflightArgs = [path.join(root, 'tools', 'release-preflight.mjs')];
  if (process.env.MY_AGENT_RELEASE_ALLOW_DIRTY === '1') preflightArgs.push('--allow-dirty');
  const preflight = spawnSync(process.execPath, preflightArgs, { cwd: root, stdio: 'inherit', env: process.env });
  if (preflight.status !== 0) process.exit(preflight.status ?? 1);
}
const outDir = path.join(root, 'deploy', 'output');
const stageDir = path.join(outDir, 'stage');
const appDir = path.join(stageDir, 'app');
// Offline install: bundle core production node_modules into the zip unless opted out.
const skipVendor = process.argv.includes('--no-vendor-node-modules');
const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const ver = manifest.version ?? '1.0.0';
const runtimeCatalog = JSON.parse(readFileSync(path.join(root, 'core', 'config', 'defaults', 'optional-runtimes.json'), 'utf8'));
const nodePin = runtimeCatalog?.node?.pin;
if (!nodePin?.version || !/^[a-f0-9]{64}$/i.test(String(nodePin?.sha256 ?? ''))) {
  console.error('publish: optional-runtimes.json node.pin {version,url,sha256} missing');
  process.exit(1);
}
const MAX_BUNDLE_REL_PATH = 160;

/** All files under dir as posix paths relative to dir. */
function listFilesRel(dir, base = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFilesRel(full, rel));
    else out.push(rel);
  }
  return out;
}

function tarExe() {
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return existsSync(sys) ? sys : 'tar';
}

/**
 * Pack a deep node_modules tree into ONE tar so Compress-Archive / Expand-Archive
 * never see npm's deep paths (260-char limit). `installPrefix` is where the tree
 * lands relative to the install root; the longest resulting relative path must
 * stay <= 160 chars so any install root up to ~100 chars is safe.
 */
function packBundleTar(srcDir, tarPath, installPrefix) {
  const files = listFilesRel(srcDir);
  let longest = '';
  for (const rel of files) {
    const full = `${installPrefix}/${rel}`;
    if (full.length > longest.length) longest = full;
  }
  if (longest.length > MAX_BUNDLE_REL_PATH) {
    console.error(`publish: bundle path too long (${longest.length} > ${MAX_BUNDLE_REL_PATH}): ${longest}`);
    process.exit(1);
  }
  rmSync(tarPath, { force: true });
  mkdirSync(path.dirname(tarPath), { recursive: true });
  const tar = spawnSync(tarExe(), ['-cf', tarPath, '-C', srcDir, '.'], { encoding: 'utf8' });
  if (tar.status !== 0 || !existsSync(tarPath)) {
    console.error(`publish: tar pack failed for ${srcDir}: ${tar.stderr || tar.stdout}`);
    process.exit(1);
  }
  const sha256 = createHash('sha256').update(readFileSync(tarPath)).digest('hex');
  const doc = { schema: 1, sha256, files: files.length, max_rel_path: longest.length, install_prefix: installPrefix };
  writeFileSync(`${tarPath}.json`, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  console.log(`publish: packed ${installPrefix} -> ${path.relative(appDir, tarPath)} (${files.length} files, longest ${longest.length} chars)`);
  return doc;
}

const norm = spawnSync(
  process.execPath,
  [path.join(root, 'tools', 'normalize-encoding.mjs'), '--target', 'source'],
  { cwd: root, stdio: 'inherit' },
);
if (norm.status !== 0) process.exit(norm.status ?? 1);

{
  const installUi = readFileSync(path.join(root, 'tools/install/install-ui.ps1'), 'utf8');
  for (const m of installUi.matchAll(/-match\s+'([^']*)'/g)) {
    if (/[^\x00-\x7F]/.test(m[1])) {
      console.error(
        'publish: install-ui.ps1 -match must be ASCII-only (PowerShell 5.1 no-BOM Korean regex crash)',
      );
      process.exit(1);
    }
  }
}

import { checkDeployParity } from './deploy-parity.mjs';

// release-preflight (above) already built every release lane (defaults/core/ui/
// shell/updater) and recorded the receipt. A forced `build.mjs` here rebuilt
// core+ui a second time, and shell/updater were `dotnet publish`ed again below.
// build-smart only rebuilds lanes whose sources changed since the receipt
// (normally none) and fails if any lane is still stale afterwards.
const build = spawnSync(process.execPath, [path.join(root, 'tools', 'build-smart.mjs')], {
  cwd: root,
  stdio: 'inherit',
});
if (build.status !== 0) process.exit(build.status ?? 1);

const parity = checkDeployParity(root);
for (const w of parity.warnings) console.warn(`publish parity WARN: ${w}`);
if (!parity.ok) {
  for (const e of parity.errors) console.error(`publish parity FAIL: ${e}`);
  console.error('publish aborted — fix deploy parity (policy.json, deploy-defaults, license.ocx.example)');
  process.exit(1);
}
console.log('publish: deploy parity OK (dev test === activation features)');

{
  const emb = spawnSync(process.execPath, [path.join(root, 'tools', 'embed-portable-node.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
  if (emb.status !== 0) process.exit(emb.status ?? 1);
}
const portableNode = path.join(root, 'runtime', 'node', 'node.exe');
const portableNpmCli = path.join(root, 'runtime', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
{
  const probe = spawnSync(portableNode, ['-p', 'process.versions.node'], { encoding: 'utf8' });
  const embedded = probe.status === 0 ? String(probe.stdout).trim() : `(failed: ${probe.stderr || probe.error?.message})`;
  if (embedded !== nodePin.version) {
    console.error(`publish: runtime/node/node.exe is ${embedded}, pin is ${nodePin.version} — aborting`);
    process.exit(1);
  }
  if (!existsSync(portableNpmCli)) {
    console.error('publish: runtime/node/node_modules/npm/bin/npm-cli.js missing — aborting (installer needs bundled npm)');
    process.exit(1);
  }
  console.log(`publish: Node pin OK (${embedded}, npm-cli present)`);
}

const skipDirs = new Set([
  '.git',
  'node_modules',
  'logs',
  'Log History',
  'deploy',
  'stage',
  '.cursor',
  // Dev scratch — previously shipped ~340 MB into slim zip (gitignored, copyTree did not skip).
  '.tmp',
  // Local soft-delete trash (gitignored). Must never ship; can contain retired launcher paths.
  '.cqr-pa',
  'test-results',
  '.my_agent_remote',
  // RULEBOOK is maintained outside the product payload (ADR-RE-008).
  'rulebook',
  // Dev workspace scratch (gitignored): document-collab drafts and browser logs
  // shipped in 1.1.14/1.1.15 install zips via copyTree.
  '.my-agent',
  '.playwright',
  // Repo-level developer notes (plans, ledgers, ops memos). Nothing at runtime
  // reads them; 1.1.22/1.1.23 install zips shipped them as app/docs/*.md.
  'docs',
]);

/**
 * Matched at every path depth, not just the first segment: `skipDirs` only
 * checked the top-level name, so `ui/workspace/node_modules` shipped 223 MB of
 * dev dependencies (monaco-editor, typescript, oxlint) inside the install zip.
 * The app only needs the built `ui/workspace/dist`.
 */
const skipAnySegment = new Set(['node_modules', '.git', '.cursor', '__pycache__']);
const skipRelPrefixes = [
  // Developer experiments include self-contained Debug/Release browser builds.
  'tools/lab',
  'tools/keys',
  'tools/cache',
  'runtime/node',
  'runtime/pipeline-venv',
  'runtime/python-embed',
  'runtime/playwright',
  // Video keyframes bootstrap at install/first-run (tools/bootstrap-ffmpeg.ps1).
  // Shipping the essentials build added ~194 MB and dominated slim zip size.
  'runtime/ffmpeg',
  // Portable OSS sidecars (markitdown/repomix/ast-grep) — install/START/UPDATE bootstrap.
  'runtime/oss-sidecars',
  'bin/my-agent',
  'bin/work-kit-launcher',
  'ui/work-kit-launcher',
  'shell/WorkKitLauncher',
  '.github',
  'activation-server',
];

/**
 * The only `data/` files that ship — everything else there is runtime state and
 * the empty dirs are recreated below. Copying the live tree shipped the dev's
 * `data/vault/.verify-backup/provider-keys.json`, sessions and audit logs, and
 * the nested `data/agent-checkpoints` snapshots pushed paths past the 260-char
 * `Compress-Archive` limit, so the install zip silently failed to build.
 */
const dataAllowlist = new Set([
  'data/_model_bakeoff/summary.json',
  'data/owui-models-snapshot.json',
  'data/vault/.gitkeep',
  'data/vault/license.ocx.example',
  'data/config/user-mcp-servers.example.json',
]);

function shouldCopyData(norm) {
  if (dataAllowlist.has(norm)) return true;
  // Still descend into the directories that lead to an allowlisted file.
  for (const keep of dataAllowlist) {
    if (keep.startsWith(`${norm}/`)) return true;
  }
  return false;
}

function shouldCopy(rel) {
  const norm = rel.replace(/\\/g, '/');
  if (isInstallZipDevelopmentPath(norm)) return false;
  if (/\.(?:log|jsonl)$/i.test(norm)) return false;
  if (norm === 'install.bat') return false;
  if (norm === 'WorkKitLauncher.exe' || norm === 'launcher-manifest.json' || norm === 'channels/launcher-stable.json') return false;
  if (norm.includes('tools/test-')) return false;
  const parts = norm.split('/');
  if (parts.some((seg) => skipAnySegment.has(seg))) return false;
  const top = parts[0];
  if (skipDirs.has(top)) return false;
  if (top === 'data') return shouldCopyData(norm);
  for (const p of skipRelPrefixes) {
    if (norm === p || norm.startsWith(p + '/')) return false;
  }
  return true;
}

function copyTree(src, dst, base = '') {
  for (const name of readdirSync(src)) {
    const rel = base ? `${base}/${name}` : name;
    if (!shouldCopy(rel)) continue;
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (statSync(s).isDirectory()) {
      mkdirSync(d, { recursive: true });
      copyTree(s, d, rel);
    } else {
      mkdirSync(path.dirname(d), { recursive: true });
      cpSync(s, d);
    }
  }
}

if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
mkdirSync(appDir, { recursive: true });
copyTree(root, appDir);

// runtime/node is in skipRelPrefixes (avoid copying while embed runs / size control);
// ship node.exe + its top-level files explicitly and npm's deep node_modules as one tar.
{
  const nodeSrc = path.join(root, 'runtime', 'node');
  const nodeDst = path.join(appDir, 'runtime', 'node');
  mkdirSync(path.dirname(nodeDst), { recursive: true });
  if (existsSync(nodeDst)) rmSync(nodeDst, { recursive: true, force: true });
  mkdirSync(nodeDst, { recursive: true });
  for (const name of readdirSync(nodeSrc)) {
    if (name === 'node_modules') continue;
    cpSync(path.join(nodeSrc, name), path.join(nodeDst, name), { recursive: true });
  }
  packBundleTar(path.join(nodeSrc, 'node_modules'), path.join(nodeDst, 'node_modules.tar'), 'runtime/node/node_modules');
  console.log('publish: bundled runtime/node (node.exe + npm tar) -> stage');
}

// --- Offline core node_modules bundling ----------------------------------
// Restricted / air-gapped PCs cannot reach registry.npmjs.org, so the three
// production deps (@modelcontextprotocol/sdk, mammoth, pdf-parse, ssh2) are
// vendored into the zip as one `nm.tar` (deep npm paths never touch the
// 260-char Compress-Archive limit). pdf-parse needs the prebuilt
// @napi-rs/canvas Windows binary: `--omit=optional` drops it, so its exact
// lock version is added explicitly. Lifecycle scripts are disabled
// (`--ignore-scripts`), so no node-gyp / Python / VS Build Tools are needed.
// install.ps1 restores `nm.tar` -> node_modules (zero network).
// devDependencies and optionalDependencies (Playwright) are excluded here just
// like the runtime bootstrap, so this never pulls the ~300MB browser download.
let vendModulesForPe = null;
if (!skipVendor) {
  const vendorBuild = path.join(outDir, 'vendor-build');
  const vendModules = path.join(vendorBuild, 'node_modules');
  const vendorKeyFile = path.join(vendorBuild, '.vendor-key');
  const installArgs = ['install', '--omit=dev', '--omit=optional', '--no-fund', '--no-audit', '--ignore-scripts'];

  // Cache key = the dependency graph only. package.json / package-lock.json
  // carry the product `version`, which changes every release, so hashing the
  // raw files would force a fresh npm install each time.
  const pkgDoc = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lockSrc = path.join(root, 'package-lock.json');
  const lockDoc = existsSync(lockSrc) ? JSON.parse(readFileSync(lockSrc, 'utf8')) : null;
  const lockPackages = { ...(lockDoc?.packages ?? {}) };
  const lockRoot = lockPackages[''] ?? {};
  delete lockPackages[''];
  const canvasPackage = String(runtimeCatalog?.canvas?.package ?? '@napi-rs/canvas-win32-x64-msvc');
  const canvasBinary = String(runtimeCatalog?.canvas?.binary ?? 'skia.win32-x64-msvc.node');
  const canvasVersion = lockPackages['node_modules/@napi-rs/canvas']?.version;
  if (!canvasVersion) {
    console.error('publish: package-lock.json has no node_modules/@napi-rs/canvas version — cannot pin the canvas binary');
    process.exit(1);
  }
  const vendorKey = createHash('sha256')
    .update(JSON.stringify({
      schema: 2,
      dependencies: pkgDoc.dependencies ?? {},
      optionalDependencies: pkgDoc.optionalDependencies ?? {},
      lockRootDependencies: lockRoot.dependencies ?? {},
      lockRootOptional: lockRoot.optionalDependencies ?? {},
      lockPackages,
      installArgs,
      canvas: `${canvasPackage}@${canvasVersion}`,
      npm: `portable-node-${nodePin.version}`,
    }))
    .digest('hex');
  const cachedKey = existsSync(vendorKeyFile) ? readFileSync(vendorKeyFile, 'utf8').trim() : '';
  const vendorReused = cachedKey === vendorKey && existsSync(vendModules);

  const vendorEnv = {
    ...process.env,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    npm_config_cache: path.join(vendorBuild, '.npm-cache'),
  };

  if (vendorReused) {
    console.log('publish: core dependency graph unchanged — reusing vendor-build/node_modules (npm install skipped)');
  } else {
    // Keep `.npm-cache` across rebuilds so even a changed graph mostly installs offline.
    mkdirSync(vendorBuild, { recursive: true });
    for (const name of readdirSync(vendorBuild)) {
      if (name === '.npm-cache') continue;
      rmSync(path.join(vendorBuild, name), { recursive: true, force: true });
    }
    const vendorPkg = { ...pkgDoc, dependencies: { ...(pkgDoc.dependencies ?? {}), [canvasPackage]: canvasVersion } };
    writeFileSync(path.join(vendorBuild, 'package.json'), `${JSON.stringify(vendorPkg, null, 2)}\n`, 'utf8');
    if (lockDoc) cpSync(lockSrc, path.join(vendorBuild, 'package-lock.json'));

    // Always the bundled, pinned node + npm-cli (never the build PC's npm).
    const vend = spawnSync(portableNode, [portableNpmCli, ...installArgs], {
      cwd: vendorBuild,
      env: vendorEnv,
      stdio: 'inherit',
    });
    if (vend.status !== 0) {
      console.error(
        'publish: vendoring core node_modules failed — offline install would break. '
        + 'Fix network/dependencies at build time, or pass --no-vendor-node-modules to skip.',
      );
      process.exit(vend.status ?? 1);
    }
  }
  const requiredCorePackages = [
    path.join('@modelcontextprotocol', 'sdk', 'package.json'),
    path.join('mammoth', 'package.json'),
    path.join('pdf-parse', 'package.json'),
    path.join('ssh2', 'package.json'),
    path.join('@napi-rs', 'canvas', 'package.json'),
    path.join(...canvasPackage.split('/'), canvasBinary),
  ];
  for (const rel of requiredCorePackages) {
    if (!existsSync(path.join(vendModules, rel))) {
      console.error(`publish: vendored node_modules missing ${rel} — aborting.`);
      rmSync(vendorKeyFile, { force: true });
      process.exit(1);
    }
  }
  // Load check with the SAME pinned node that ships (native addon ABI included).
  const verifyCore = spawnSync(portableNode, ['--input-type=module', '-e',
    "await Promise.all([import('@modelcontextprotocol/sdk/client/index.js'), import('mammoth'), import('pdf-parse'), import('ssh2')]);"
    + " const { createCanvas } = await import('@napi-rs/canvas'); const c = createCanvas(2, 2);"
    + " if (!c.getContext('2d')) throw new Error('canvas 2d context unavailable'); console.log('publish: canvas createCanvas(2,2) OK');"], {
    cwd: vendorBuild,
    env: vendorEnv,
    stdio: 'inherit',
  });
  if (verifyCore.status !== 0) {
    console.error('publish: vendored core dependencies failed the runtime load check — aborting.');
    // Never trust this cache again: the next publish reinstalls from scratch.
    rmSync(vendorKeyFile, { force: true });
    process.exit(verifyCore.status ?? 1);
  }
  // Written only after the package + runtime load checks pass (also on reuse),
  // so a half-finished or broken install is never treated as reusable.
  writeFileSync(vendorKeyFile, `${vendorKey}\n`, 'utf8');
  vendModulesForPe = vendModules;
  for (const stale of ['nm', 'nm.tar', 'nm.tar.json']) rmSync(path.join(appDir, stale), { recursive: true, force: true });
  packBundleTar(vendModules, path.join(appDir, 'nm.tar'), 'node_modules');
  console.log('publish: vendored core node_modules -> stage/app/nm.tar (offline install)');
} else {
  console.log('publish: --no-vendor-node-modules — offline core deps NOT bundled (install needs network)');
  const onlineMarker = path.join(appDir, 'tools', 'install', 'ALLOW-ONLINE-CORE-DEPS');
  writeFileSync(onlineMarker, 'developer/slim package explicitly allows online core dependency install\n', 'utf8');
}

// --- Visual C++ runtime dependency check (PE import tables) ---------------
// App-local VC++ DLLs are shipped only when a bundled native binary imports
// them; the result is recorded for the installer preflight either way.
{
  const canvasPackage = String(runtimeCatalog?.canvas?.package ?? '@napi-rs/canvas-win32-x64-msvc');
  const canvasBinary = String(runtimeCatalog?.canvas?.binary ?? 'skia.win32-x64-msvc.node');
  const peTargets = [
    ['runtime/node/node.exe', portableNode],
    [`node_modules/${canvasPackage}/${canvasBinary}`, vendModulesForPe ? path.join(vendModulesForPe, ...canvasPackage.split('/'), canvasBinary) : null],
    ['runtime/oss-sidecars/bin/ast-grep.exe', path.join(root, 'runtime', 'oss-sidecars', 'bin', 'ast-grep.exe')],
  ];
  const binaries = [];
  for (const [rel, file] of peTargets) {
    if (!file || !existsSync(file)) {
      binaries.push({ path: rel, present: false, note: 'not present at build time (installed later or not bundled)' });
      continue;
    }
    const { imports } = readPeImports(file);
    const vc = imports.filter((name) => VC_RUNTIME_DLLS.includes(name));
    binaries.push({ path: rel, present: true, imports, vc_runtime: vc });
    console.log(`publish: PE imports ${rel}: ${vc.length ? `needs ${vc.join(', ')}` : 'no VC++ runtime DLL'}`);
  }
  const needed = [...new Set(binaries.flatMap((b) => b.vc_runtime ?? []))];
  const pinned = Array.isArray(runtimeCatalog?.vc_runtime?.dlls) ? runtimeCatalog.vc_runtime.dlls : [];
  const shipped = [];
  if (needed.length) {
    for (const dll of needed) {
      const entry = pinned.find((d) => String(d?.name ?? '').toLowerCase() === dll);
      const src = entry ? path.join(root, 'tools', 'cache', 'vc-runtime', String(entry.name)) : null;
      if (!entry || !existsSync(src)
        || createHash('sha256').update(readFileSync(src)).digest('hex') !== String(entry.sha256 ?? '').toLowerCase()) {
        console.error(
          `publish: ${dll} is imported by a bundled binary but no SHA-pinned redistributable copy is configured `
          + '(optional-runtimes.json vc_runtime.dlls + tools/cache/vc-runtime/). Aborting.',
        );
        process.exit(1);
      }
      for (const dstDir of ['runtime/node', 'runtime/oss-sidecars/bin']) {
        mkdirSync(path.join(appDir, ...dstDir.split('/')), { recursive: true });
        cpSync(src, path.join(appDir, ...dstDir.split('/'), String(entry.name)));
      }
      shipped.push({ name: String(entry.name), sha256: String(entry.sha256).toLowerCase() });
    }
  }
  const prereqs = {
    schema: 1,
    generated_at: new Date().toISOString(),
    node: { version: nodePin.version, sha256: String(nodePin.sha256).toLowerCase() },
    vc_runtime_required: needed.length > 0,
    vc_runtime_dlls: shipped,
    vc_runtime_dirs: needed.length ? ['runtime/node', 'runtime/oss-sidecars/bin'] : [],
    binaries,
  };
  mkdirSync(path.join(appDir, 'runtime'), { recursive: true });
  writeFileSync(path.join(appDir, 'runtime', 'runtime-prereqs.json'), `${JSON.stringify(prereqs, null, 2)}\n`, 'utf8');
  console.log(`publish: runtime-prereqs.json written (vc_runtime_required=${prereqs.vc_runtime_required})`);
}

const deployDefaultsPath = path.join(appDir, 'core', 'config', 'defaults', 'deploy-defaults.json');
if (existsSync(deployDefaultsPath)) {
  const deployDoc = JSON.parse(readFileSync(deployDefaultsPath, 'utf8'));
  deployDoc.note = 'Neutral core bundle. Install organization modules through their independent signed update stream.';
  writeFileSync(deployDefaultsPath, JSON.stringify(deployDoc, null, 2) + '\n', 'utf8');
}

// No keys bundle is generated: the only shipped entry was the retired Ollama provider.
// Import paths (/setup bundle import, activation keys_bundle) still accept an operator-provided file.

const shellProj = path.join(appDir, 'shell', 'CqrPa.Shell', 'CqrPa.Shell.csproj');
const shellOut = path.join(appDir, 'bin', 'my-agent');
if (existsSync(shellProj)) {
  // The `shell` build lane is fresh (build-smart above), so root bin/my-agent is
  // the `dotnet publish` of the current shell sources. Copy it instead of
  // publishing the same project a second time into the stage.
  const builtShell = path.join(root, 'bin', 'my-agent');
  if (!existsSync(path.join(builtShell, 'MYAgent.exe'))) {
    console.error(`publish: shell build output missing: ${builtShell} (run node tools/build-smart.mjs)`);
    process.exit(1);
  }
  if (existsSync(shellOut)) rmSync(shellOut, { recursive: true, force: true });
  cpSync(builtShell, shellOut, { recursive: true });
  console.log('publish: reused fresh shell build bin/my-agent -> stage');
  const publishedExe = path.join(shellOut, 'MYAgent.exe');
  const productExe = path.join(appDir, 'MYAgent.exe');
  if (!existsSync(publishedExe)) {
    console.error(`publish: shell executable missing after publish: ${publishedExe}`);
    process.exit(1);
  }
  cpSync(publishedExe, productExe);
  console.log('publish: single user entry -> app/MYAgent.exe');
  // Drop Debug/Release/obj trees left by the publish build — the runnable
  // binary is already in bin/my-agent; shipping shell/**/bin added megabytes of
  // duplicate WebView2 XML/DLL and inflated the slim install zip.
  for (const junk of ['bin', 'obj']) {
    const junkPath = path.join(appDir, 'shell', 'CqrPa.Shell', junk);
    if (existsSync(junkPath)) rmSync(junkPath, { recursive: true, force: true });
  }
  // Slim: MYAgent.exe is the entry. bin/my-agent is the same self-contained publish (~70 MB extra).
}

// Same for the `updater` lane: bin/my-agent-updater is already fresh.
const updaterExe = path.join(root, 'bin', 'my-agent-updater', 'MYAgent.Updater.exe');
if (!existsSync(updaterExe)) {
  console.error(`publish: updater build output missing: ${updaterExe} (run node tools/build-smart.mjs)`);
  process.exit(1);
}
cpSync(updaterExe, path.join(appDir, 'MYAgent.Updater.exe'));
console.log('publish: update helper -> app/MYAgent.Updater.exe');


const stagedTmp = path.join(appDir, '.tmp');
if (existsSync(stagedTmp)) {
  rmSync(stagedTmp, { recursive: true, force: true });
  console.log('publish: dropped stage .tmp (dotnet/nuget cache)');
}

for (const sub of [
  'data/vault',
  'data/config',
  'data/sessions',
  'data/models/llm',
  'data/attachments',
  'data/outputs/images',
  'data/outputs/research',
]) {
  mkdirSync(path.join(appDir, ...sub.split('/')), { recursive: true });
}

writeFileSync(
  path.join(appDir, 'data', 'vault', '.gitkeep'),
  '# license.ocx / keys-bundle.enc — tools/commands/setup-vault.bat 또는 앱 초기 설정\n',
);

writeFileSync(path.join(appDir, 'VERSION.txt'), `MY Agent v${ver}\n`, 'utf8');

const readme = `MY Agent v${ver}
============

zip 구조: install.bat (루트) + app\\ (본체)

1. install.bat — 설치 폴더 선택 · 바탕화면 바로가기
2. MYAgent.exe — 채팅·에이전트·설정에서 작업 키트 관리

설치 후 채팅·범용 스킬·브라우저 자동화·심층리서치를 사용할 수 있습니다.
작업 키트는 MY Agent 설정→작업 키트에서 받고 적용합니다.

업데이트: UPDATE.bat (delta zip, data/ 보존)
관리자 명령: tools\commands\

Node: runtime/node — Node.js ${nodePin.version} + npm 포함 (설치 중 다운로드 없음)
조직 전용 기능: 별도의 서명된 모듈 업데이트로 설치

설치 로그: C:\\ProgramData\\MYAgent\\install-logs\\install-<날짜시각>-<PC명>-<사용자>-<runId>.log

선택 기능만 설치 때 다운로드 (체크한 경우 · 토큰/유료키 불필요):
  · runtime/ffmpeg — 영상 첨부 키프레임
  · runtime/playwright/browsers — web_dev 브라우저 도구 (Chromium)
  · runtime/oss-sidecars — markitdown / repomix / ast-grep

토큰·유료 API 키가 있어야만 되는 기능은 제품 기본 경로에 넣지 않음 (설치 시 자동 발급되는 org 번들만 예외).

옵션 (zip 미포함 · 수동 drop-in):
  · runtime/llama-cpp/llama-server.exe — 로컬 GGUF 추론
  · runtime/sd-cpp/sd.exe — 로컬 Stable Diffusion 이미지

관리자: docs/DEPLOY.md — 활성화 서버 + allowlist
`;
writeFileSync(path.join(appDir, 'README-설치.txt'), readme, 'utf8');
cpSync(path.join(root, 'tools', 'install', 'install.bat'), path.join(stageDir, 'install.bat'));
const koreanInstall = path.join(root, '설치.bat');
if (existsSync(koreanInstall)) {
  cpSync(koreanInstall, path.join(stageDir, '설치.bat'));
}

mkdirSync(outDir, { recursive: true });
const zipName = `MYAgent-v${ver}-install.zip`;
const zipPath = path.join(outDir, zipName);

if (process.platform === 'win32') {
  const ps = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' },
  );
  if (ps.status !== 0) process.exit(ps.status ?? 1);
  // Compress-Archive can throw (long paths, vanished dirs) and still exit 0,
  // which previously printed "Published ->" for a zip that was never written.
  if (!existsSync(zipPath)) {
    console.error(
      `publish zip FAILED: ${zipPath} was not created. `
      + 'Check Compress-Archive errors above (paths over 260 chars are the usual cause).',
    );
    process.exit(1);
  }
} else {
  console.error('publish zip: Windows Compress-Archive required');
  process.exit(1);
}

const verifyArgs = [
  path.join(root, 'tools', 'verify-publish-bundle.mjs'),
  '--app-dir',
  appDir,
  '--zip-path',
  zipPath,
];
if (skipVendor) verifyArgs.push('--no-vendor-node-modules');
const verify = spawnSync(process.execPath, verifyArgs, { cwd: root, stdio: 'inherit' });
if (verify.status !== 0) process.exit(verify.status ?? 1);

// Release gate on the final archive itself: extract it outside the source tree
// and load canvas / pdf-parse / MCP / mammoth / ssh2 with the bundled node.exe.
if (!skipVendor) {
  const isolated = spawnSync(
    process.execPath,
    [path.join(root, 'tools', 'verify-install-zip-isolated.mjs'), '--zip', zipPath],
    { cwd: root, stdio: 'inherit' },
  );
  if (isolated.status !== 0) {
    console.error('publish: final install ZIP failed the isolated load check; not marking it as latest');
    process.exit(isolated.status ?? 1);
  }
}

// Update the latest pointer only after the actual archive—not merely stage/app—
// has passed the root/app/offline-dependency inventory contract.
writeFileSync(path.join(outDir, 'LATEST_INSTALL_ZIP.txt'), zipPath + '\n');

console.log('Published ->', zipPath);
