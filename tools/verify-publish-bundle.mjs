#!/usr/bin/env node
/**
 * Verify staged install tree has everything needed for dev-parity deploy.
 * Usage: node tools/verify-publish-bundle.mjs [--app-dir PATH]
 */
import { checkDeployParity } from './deploy-parity.mjs';
import { isInstallZipDevelopmentPath } from './install-zip-development-paths.mjs';
import { verifyShipArtifact } from './ship-manifest.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getArg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return null;
  return process.argv[i + 1];
}

const appDir = path.resolve(getArg('--app-dir') ?? path.join(root, 'deploy', 'output', 'stage', 'app'));
const zipPath = getArg('--zip-path');
const previousZip = getArg('--previous-zip');
const nodeDeferred = process.argv.includes('--node-mode=deferred');
const allowNoVendor = process.argv.includes('--no-vendor-node-modules');

const checks = [
  {
    id: 'api',
    path: 'core/dist/main.js',
    label: 'Node API (core/dist/main.js)',
  },
  {
    id: 'ui',
    path: 'ui/workspace/dist/index.html',
    label: 'Workspace UI',
  },
  {
    id: 'node',
    path: 'runtime/node/node.exe',
    label: 'Portable Node',
    optional: process.argv.includes('--no-node') || nodeDeferred,
  },
  {
    id: 'shell',
    path: 'MYAgent.exe',
    label: 'single user entry (MYAgent.exe)',
  },
  {
    id: 'updater',
    path: 'MYAgent.Updater.exe',
    label: 'transactional update helper (MYAgent.Updater.exe)',
  },

  {
    id: 'deploy_defaults',
    path: 'core/config/defaults/deploy-defaults.json',
    label: 'deploy-defaults.json',
  },
  {
    id: 'install_preflight',
    path: 'tools/install/install-preflight.ps1',
    label: 'installer prerequisite checks',
  },
];

function resolveCheck(c) {
  const rels = c.paths ?? [c.path];
  for (const rel of rels) {
    const full = path.join(appDir, rel);
    if (existsSync(full)) return { ok: true, rel, full };
  }
  return { ok: false, rel: rels[0], full: path.join(appDir, rels[0]) };
}

let failed = 0;
console.log(`verify-publish-bundle: ${appDir}\n`);

const forbiddenLauncherMarkers = [
  'WorkKitLauncher.exe',
  'work-kit-launcher',
  'WorkKitLauncher',
  'launcher-manifest.json',
  'launcher-stable.json',
  'install-launcher',
  'launcher-publish',
];

function findForbiddenLauncherPaths(dir, base = '') {
  const hits = [];
  for (const name of readdirSync(dir)) {
    const rel = base ? `${base}/${name}` : name;
    const full = path.join(dir, name);
    const norm = rel.replace(/\\/g, '/');
    if (isInstallZipDevelopmentPath(norm)) {
      console.error(`  FAIL developer-only path must not ship: ${norm}`);
      failed++;
      continue;
    }
    if (forbiddenLauncherMarkers.some((m) => norm.includes(m))) hits.push(norm);
    if (statSync(full).isDirectory()) hits.push(...findForbiddenLauncherPaths(full, rel));
  }
  return hits;
}

const launcherHits = findForbiddenLauncherPaths(appDir);
if (launcherHits.length) {
  for (const rel of launcherHits.slice(0, 40)) {
    console.error(`  FAIL launcher residue present: ${rel}`);
  }
  if (launcherHits.length > 40) {
    console.error(`  FAIL … and ${launcherHits.length - 40} more launcher residue path(s)`);
  }
  failed += launcherHits.length;
} else {
  console.log('  OK   no launcher residue anywhere under stage app');
}

for (const rel of ['tools/lab', '.playwright', '.my-agent', 'docs', 'Log History', 'deploy-publish.log']) {
  if (existsSync(path.join(appDir, rel))) {
    console.error(`  FAIL developer-only directory must not ship: ${rel}`);
    failed++;
  }
}

// Bundled npm: runtime/node/node_modules.tar (release) or an unpacked npm (legacy/fixture).
const nodeOptional = process.argv.includes('--no-node') || nodeDeferred;
const npmTar = path.join(appDir, 'runtime', 'node', 'node_modules.tar');
const npmUnpacked = path.join(appDir, 'runtime', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
if (existsSync(npmTar)) {
  const entries = listTar(npmTar);
  if (entries?.has('npm/bin/npm-cli.js') && existsSync(`${npmTar}.json`)) {
    console.log('  OK   bundled npm (runtime/node/node_modules.tar contains npm/bin/npm-cli.js)');
  } else {
    console.error('  FAIL runtime/node/node_modules.tar lacks npm/bin/npm-cli.js or its manifest');
    failed++;
  }
} else if (existsSync(npmUnpacked)) {
  console.log('  OK   bundled npm (runtime/node/node_modules/npm)');
} else if (nodeOptional) {
  console.log('  SKIP bundled npm (optional)');
} else {
  console.error('  FAIL bundled npm missing (runtime/node/node_modules.tar)');
  failed++;
}

const stagedRulebook = path.join(appDir, 'rulebook');
if (existsSync(stagedRulebook)) {
  console.error('  FAIL rulebook must not be included in the product payload');
  failed++;
} else {
  console.log('  OK   rulebook absent from product payload');
}

for (const rel of ['WorkKitLauncher.exe', 'bin/work-kit-launcher', 'ui/work-kit-launcher', 'launcher-manifest.json']) {
  if (existsSync(path.join(appDir, rel))) {
    console.error(`  FAIL removed launcher artifact is present: ${rel}`);
    failed++;
  } else {
    console.log(`  OK   removed launcher artifact absent: ${rel}`);
  }
}

for (const c of checks) {
  const r = resolveCheck(c);
  if (r.ok) {
    console.log(`  OK   ${c.label}`);
    continue;
  }
  if (c.optional) {
    console.log(`  SKIP ${c.label} (optional)`);
    continue;
  }
  console.error(`  FAIL ${c.label} — missing: ${r.rel}`);
  failed++;
}

const requiredVendorPackages = [
  'nm/@modelcontextprotocol/sdk/package.json',
  'nm/mammoth/package.json',
  'nm/pdf-parse/package.json',
  'nm/ssh2/package.json',
  'nm/@napi-rs/canvas/package.json',
  'nm/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
];

function tarExe() {
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return existsSync(sys) ? sys : 'tar';
}
function listTar(tarPath) {
  const r = spawnSync(tarExe(), ['-tf', tarPath], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return new Set(r.stdout.split(/\r?\n/).map((x) => x.trim().replace(/^\.\//, '')).filter(Boolean));
}

// Release layout: nm.tar (+ nm.tar.json). Legacy/fixture layout: nm/ folders.
const nmTar = path.join(appDir, 'nm.tar');
const hasNmTar = existsSync(nmTar);
const nmTarEntries = hasNmTar ? listTar(nmTar) : null;
if (hasNmTar) {
  if (!nmTarEntries) {
    console.error('  FAIL nm.tar could not be listed with tar.exe');
    failed++;
  } else if (!existsSync(`${nmTar}.json`)) {
    console.error('  FAIL nm.tar.json manifest missing');
    failed++;
  } else {
    const doc = JSON.parse(readFileSync(`${nmTar}.json`, 'utf8'));
    if (doc.max_rel_path > 160) {
      console.error(`  FAIL nm.tar longest install path ${doc.max_rel_path} > 160`);
      failed++;
    } else {
      console.log(`  OK   nm.tar manifest (${doc.files} files, longest ${doc.max_rel_path} chars)`);
    }
  }
}
for (const rel of requiredVendorPackages) {
  const present = hasNmTar
    ? Boolean(nmTarEntries?.has(rel.slice('nm/'.length)))
    : existsSync(path.join(appDir, ...rel.split('/')));
  if (present) {
    console.log(`  OK   offline core package bundled (${rel})`);
  } else if (allowNoVendor) {
    console.log(`  SKIP offline core package (${rel}; explicit developer online mode)`);
  } else {
    console.error(`  FAIL offline core package missing: ${rel}`);
    failed++;
  }
}

if (zipPath) {
  const resolvedZip = path.resolve(zipPath);
  if (!existsSync(resolvedZip) || statSync(resolvedZip).size <= 0) {
    console.error(`  FAIL final install ZIP missing or empty: ${resolvedZip}`);
    failed++;
  } else if (process.platform !== 'win32') {
    console.error('  FAIL final install ZIP inventory requires Windows PowerShell');
    failed++;
  } else {
    const quoted = resolvedZip.replaceAll("'", "''");
    const inventory = spawnSync('powershell.exe', [
      '-NoProfile', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem;$z=[IO.Compression.ZipFile]::OpenRead('${quoted}');try{$z.Entries|ForEach-Object{$_.FullName}}finally{$z.Dispose()}`,
    ], { encoding: 'utf8' });
    if (inventory.status !== 0) {
      console.error(`  FAIL could not read final install ZIP: ${inventory.stderr || inventory.stdout}`);
      failed++;
    } else {
      const entries = new Set(inventory.stdout.split(/\r?\n/).map((x) => x.trim().replaceAll('\\', '/')).filter(Boolean));
      const requiredEntries = [
        'install.bat',
        'app/MYAgent.exe',
        'app/tools/install/install.ps1',
        'app/tools/install/install-ui.ps1',
        'app/tools/install/install-preflight.ps1',
        ...(!allowNoVendor
          ? (hasNmTar ? ['app/nm.tar', 'app/nm.tar.json'] : requiredVendorPackages.map((rel) => `app/${rel}`))
          : []),
        ...(existsSync(npmTar) ? ['app/runtime/node/node_modules.tar', 'app/runtime/node/node_modules.tar.json'] : []),
      ];
      for (const rel of requiredEntries) {
        if (entries.has(rel)) console.log(`  OK   final ZIP entry: ${rel}`);
        else {
          console.error(`  FAIL final ZIP entry missing: ${rel}`);
          failed++;
        }
      }
      for (const rel of entries) {
        if (isInstallZipDevelopmentPath(rel.replace(/^app\//i, ''))
          || /^app\/(tools\/lab|\.playwright|\.my-agent|docs|rulebook|Log History)(\/|$)|\.(?:log|jsonl)$/i.test(rel)) {
          console.error(`  FAIL final ZIP contains developer-only files: ${rel}`);
          failed++;
          break;
        }
      }
    }
  }
}

const deployPath = path.join(appDir, 'core/config/defaults/deploy-defaults.json');
if (existsSync(deployPath)) {
  const deploy = JSON.parse(readFileSync(deployPath, 'utf8'));
  if (!deploy.activation_server_url?.trim()) {
    console.warn('  WARN deploy-defaults.activation_server_url is empty (file-only license mode)');
  } else {
    console.log(`  OK   Activation server: ${deploy.activation_server_url}`);
  }
}

const stagedBundle = path.join(appDir, 'core/config/defaults/keys-bundle.default.enc');
if (existsSync(stagedBundle)) {
  console.error('  FAIL keys-bundle.default.enc must not ship (bundle generation was retired with Ollama)');
  failed++;
} else {
  console.log('  OK   no generated keys bundle in stage');
}

// Allowlist gate (tools/ship-manifest.json): every staged file and final ZIP entry
// must be listed, nothing forbidden, no secret-shaped text, no unexpected growth.
{
  const gate = verifyShipArtifact({ root, kind: 'install', stageDir: appDir, zipPath, previousZip });
  for (const note of gate.notes) console.log(`  OK   payload gate: ${note}`);
  for (const e of gate.errors) {
    console.error(`  FAIL payload gate: ${e}`);
    failed++;
  }
  if (!gate.errors.length) console.log('  OK   payload gate: only allowlisted files, no secret-shaped text');
}

const parity = checkDeployParity(root, { appDir, skipDevLicense: true });
for (const w of parity.warnings) console.warn(`  WARN ${w}`);
for (const e of parity.errors) {
  console.error(`  FAIL ${e}`);
  failed++;
}

console.log('');
if (failed > 0) {
  console.error(`verify-publish-bundle FAILED (${failed} required checks)`);
  process.exit(1);
}
console.log('verify-publish-bundle OK — install zip matches full feature deploy');
