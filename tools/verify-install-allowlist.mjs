#!/usr/bin/env node
/**
 * Release payload allowlist contract (tools/ship-manifest.json).
 *  A. manifest loads; every required entry exists; no entry is also forbidden
 *  B. the install copy set has no organization module, sources, tests, dev docs
 *  C. every tools/ script referenced by the installer, updater, core or a shipped
 *     script is shipped (or declared dev-only with a reason)
 *  D. forbidden pattern + secret scanner semantics
 *  E. final-gate behaviour on synthetic stage + zip (allowlist, secrets, growth)
 *  F. reinstall keeps the separately installed organization module
 *  G. delta ssh2 bundle drops tests/examples/docs
 *  H. cqr-admin machine-id works in an install (no build tooling shipped)
 *  I. publishers and release-preflight are wired to the manifest
 * Usage: node tools/verify-install-allowlist.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectCopyFiles,
  loadShipManifest,
  pathMatchesPattern,
  scanTextForSecrets,
  shipPathDecision,
  shouldShipSource,
  verifyShipArtifact,
} from './ship-manifest.mjs';
import { bundleRuntimePackage } from './bundle-runtime-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');
const ps = (value) => `'${String(value).replaceAll("'", "''")}'`;
// Key-shaped fixtures are assembled at runtime so this source never holds one.
const DASHES = '-'.repeat(5);
const KEY_WORDS = ['PRI', 'VATE KEY'].join('');
const pemHeader = (label) => `${DASHES}BEGIN ${[label, KEY_WORDS].filter(Boolean).join(' ')}${DASHES}`;
const pemBlock = (label) => `${pemHeader(label)}\n${randomBytes(64).toString('base64')}\n${pemHeader(label).replace('BEGIN', 'END')}`;
let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`  FAIL ${name}\n       ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n       ')}`);
  }
}

const manifest = loadShipManifest(root);
const install = collectCopyFiles(root, manifest, 'install');
const delta = collectCopyFiles(root, manifest, 'delta');
const installSet = new Set(install.files.map((f) => f.toLowerCase()));

// ---------------------------------------------------------------- A
check('A1 install: required entries exist, no allow/forbid conflicts', () => {
  assert.deepEqual(install.conflicts, []);
  assert.deepEqual(install.missingRequired, [], `missing: ${install.missingRequired.join(', ')}`);
});
check('A2 delta: required entries exist, no allow/forbid conflicts', () => {
  assert.deepEqual(delta.conflicts, []);
  assert.deepEqual(delta.missingRequired, [], `missing: ${delta.missingRequired.join(', ')}`);
});

// ---------------------------------------------------------------- B
check('B1 install copy set excludes org module, sources, tests, docs, shell sources', () => {
  const bad = install.files.filter((f) => /^(modules|core\/src|ui\/workspace\/src|shell|docs|rulebook|deploy)\//i.test(f)
    || /^tools\/(verify-|test-|lab\/|keys\/|cache\/|fpv\/|e2e\/|fixtures\/)/i.test(f)
    || /(^|\/)(AGENTS\.md|tsconfig\.tsbuildinfo|\.rulebook-link\.yml)$/i.test(f)
    || /\.(log|jsonl)$/i.test(f)
    || /^data\/(sessions\/|vault\/(license\.ocx|provider-keys\.json|activation\.json)$)/i.test(f));
  assert.deepEqual(bad, []);
});
check('B2 install copy set has the runtime essentials', () => {
  for (const rel of ['core/dist/main.js', 'core/config/defaults/deploy-defaults.json', 'core/config/defaults/update-public.pem',
    'ui/workspace/dist/index.html', 'ui/assets/my-agent-app.ico', 'manifest.json', 'package.json', 'UPDATE.bat',
    'tools/install/install.ps1', 'tools/install/install-ui.ps1', 'tools/install/install-preflight.ps1',
    'tools/update/apply-delta.ps1', 'tools/desktop-shortcut.ps1', 'tools/mcp-playwright.mjs', 'tools/bootstrap-ffmpeg.ps1']) {
    assert.ok(installSet.has(rel.toLowerCase()), `install must ship ${rel}`);
  }
  assert.ok(install.files.some((f) => f.startsWith('tools/plugin-templates/')), 'plugin templates must ship');
});
check('B3 only allowlisted data/ files ship', () => {
  const data = install.files.filter((f) => f.startsWith('data/'));
  const allowed = manifest.install.copy.map((e) => e.path).filter((p) => p.startsWith('data/'));
  for (const f of data) assert.ok(allowed.includes(f), `unexpected data file ${f}`);
});

// ---------------------------------------------------------------- C
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'bin', 'obj', '.git'].includes(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}
const posix = (p) => p.replaceAll('\\', '/');
function referencesIn(rel) {
  const full = path.join(root, rel);
  if (!existsSync(full) || statSync(full).isDirectory()) return [];
  const text = readFileSync(full, 'utf8');
  const out = [];
  for (const m of text.matchAll(/tools[\\/][A-Za-z0-9_.\-\\/]+/g)) out.push(posix(m[0]).replace(/[.\\/]+$/, ''));
  for (const m of text.matchAll(/'tools',\s*'([^']+)'/g)) out.push(`tools/${m[1]}`);
  for (const m of text.matchAll(/"tools",\s*"([^"]+)"/g)) out.push(`tools/${m[1]}`);
  for (const m of text.matchAll(/Join-Path\s+(\(Split-Path \$PSScriptRoot -Parent\)|\$PSScriptRoot)\s+'([^']+)'/g)) {
    const base = m[1].startsWith('(') ? path.posix.dirname(path.posix.dirname(rel)) : path.posix.dirname(rel);
    out.push(path.posix.join(base, posix(m[2])));
  }
  if (/\.(mjs|js|cjs)$/.test(rel)) {
    for (const m of text.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      out.push(path.posix.join(path.posix.dirname(rel), m[1] ?? m[2]));
    }
  }
  return out;
}
check('C1 every referenced tools/ script ships (or is declared dev-only)', () => {
  const devOnly = manifest.dev_only_refs?.paths ?? {};
  const seeds = new Set(['UPDATE.bat', ...install.files.filter((f) => f.startsWith('tools/') && /\.(ps1|bat|cmd|mjs|js)$/i.test(f))]);
  for (const file of walk(path.join(root, 'core', 'src'))) if (file.endsWith('.ts')) seeds.add(posix(path.relative(root, file)));
  for (const dir of ['shell/CqrPa.Shell', 'shell/CqrPa.Updater']) {
    for (const file of walk(path.join(root, dir))) if (file.endsWith('.cs')) seeds.add(posix(path.relative(root, file)));
  }
  const catalog = JSON.parse(read('core/config/defaults/optional-runtimes.json'));
  const required = new Set();
  for (const item of catalog.optional_runtimes ?? []) {
    required.add(item.bootstrap ?? `tools/bootstrap-${item.id}-if-needed.ps1`);
    if (item.pin?.lock) required.add(item.pin.lock);
  }
  for (const rel of seeds) for (const ref of referencesIn(rel)) if (ref.startsWith('tools/')) required.add(ref);
  const missing = [];
  for (const ref of required) {
    const full = path.join(root, ref);
    if (!existsSync(full)) continue; // prose / message fragments such as tools/docs
    if (Object.keys(devOnly).some((d) => ref === d || ref.startsWith(`${d}/`))) continue;
    const shipped = statSync(full).isDirectory()
      ? install.files.some((f) => f.toLowerCase().startsWith(`${ref.toLowerCase()}/`))
      : installSet.has(ref.toLowerCase());
    if (!shipped) missing.push(ref);
  }
  assert.deepEqual(missing.sort(), [], `referenced but not shipped (add to install.copy or dev_only_refs): ${missing.join(', ')}`);
  for (const [rel, reason] of Object.entries(devOnly)) {
    assert.ok(typeof reason === 'string' && reason.trim(), `dev_only_refs ${rel} needs a reason`);
    assert.equal(installSet.has(rel.toLowerCase()), false, `${rel} is declared dev-only but ships`);
  }
});

// ---------------------------------------------------------------- D
check('D1 forbidden pattern semantics', () => {
  assert.equal(pathMatchesPattern('modules/organization/module.json', 'modules'), true);
  assert.equal(pathMatchesPattern('modulesx/a', 'modules'), false);
  assert.equal(pathMatchesPattern('tools/verify-run-state.mjs', 'tools/verify-*'), true);
  assert.equal(pathMatchesPattern('tools/verifyx.mjs', 'tools/verify-*'), false);
  assert.equal(pathMatchesPattern('node_modules/ssh2/test/x.js', '**/node_modules/*/test'), true);
  assert.equal(pathMatchesPattern('node_modules/ssh2/node_modules/asn1/test/x.js', '**/node_modules/*/test'), true);
  assert.equal(pathMatchesPattern('node_modules/ssh2/lib/test.js', '**/node_modules/*/test'), false);
  assert.equal(pathMatchesPattern('ui/workspace/tsconfig.tsbuildinfo', '**/tsconfig.tsbuildinfo'), true);
  assert.equal(pathMatchesPattern('data/vault/license.ocx.example', 'data/vault/license.ocx'), false);
  assert.equal(pathMatchesPattern('Core/Src/x.ts', 'core/src'), true, 'Windows paths are case-insensitive');
  assert.equal(shouldShipSource('modules/organization/module.json', manifest, 'install'), false);
  assert.equal(shouldShipSource('core/dist/main.js', manifest, 'install'), true);
  assert.equal(shouldShipSource('core/dist/node_modules/x/index.js', manifest, 'install'), false);
  assert.equal(shipPathDecision('tools/lab/PERSONAL_PACK.md', manifest, 'install').allowed, false);
  assert.equal(shipPathDecision('tools/lab/PERSONAL_PACK.md', manifest, 'delta').allowed, true);
});
check('D2 secret scanner: real-shaped keys hit, CSS / placeholders / parser literals do not', () => {
  assert.equal(scanTextForSecrets(pemBlock(''))[0]?.kind, 'private-key');
  assert.equal(scanTextForSecrets(pemBlock('RSA'))[0]?.kind, 'private-key');
  assert.equal(scanTextForSecrets(`k="${['sk', 'proj', 'aB3dE5fG7h'.repeat(4)].join('-')}"`)[0]?.kind, 'api-key-sk');
  assert.equal(scanTextForSecrets(`t=${['ghp', 'A1b2C3d4E5'.repeat(4)].join('_')}`)[0]?.kind, 'github-token');
  assert.equal(scanTextForSecrets('.m{-webkit-mask-background-position-x:0}.x{--tw-mask-background-repeat:none}').length, 0);
  assert.equal(scanTextForSecrets('placeholder="sk-or-v1-..." / "sk-ant-..."').length, 0);
  assert.equal(scanTextForSecrets(`if (/^${pemHeader('RSA')}$/.test(x))`).length, 0, 'parser literals are not keys');
});

// ---------------------------------------------------------------- E
const tmp = mkdtempSync(path.join(os.tmpdir(), 'my-agent-allowlist-'));
const zipDir = (src, dst) => {
  rmSync(dst, { force: true });
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `Compress-Archive -Path ${ps(path.join(src, '*'))} -DestinationPath ${ps(dst)} -Force`], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
};
const put = (base, rel, content = 'fixture\n') => {
  const file = path.join(base, ...rel.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};
try {
  const bundle = path.join(tmp, 'install');
  const app = path.join(bundle, 'app');
  for (const rel of ['MYAgent.exe', 'MYAgent.Updater.exe', 'core/dist/main.js', 'core/config/defaults/deploy-defaults.json',
    'ui/workspace/dist/index.html', 'tools/install/install.ps1', 'runtime/node/node.exe', 'nm.tar', 'VERSION.txt',
    'README-설치.txt', 'data/vault/.gitkeep', 'bin/my-agent/MYAgent.exe']) put(app, rel);
  put(bundle, 'install.bat', '@echo off\r\n');
  const zip = path.join(tmp, 'install.zip');
  const gate = (extra = {}) => verifyShipArtifact({ root, kind: 'install', stageDir: app, zipPath: zip, manifest, ...extra });

  check('E1 clean install stage + zip pass', () => {
    zipDir(bundle, zip);
    assert.deepEqual(gate().errors, []);
  });
  for (const [label, rel, pattern] of [
    ['organization module', 'modules/organization/module.json', /forbidden \(modules\)/],
    ['core source', 'core/src/agent/x.ts', /forbidden \(core\/src\)/],
    ['UI source', 'ui/workspace/src/App.tsx', /forbidden \(ui\/workspace\/src\)/],
    ['test script', 'tools/verify-something.mjs', /forbidden \(tools\/verify-\*\)/],
    ['updater build residue', 'shell/CqrPa.Updater/bin/Debug/x.dll', /forbidden|developer-only/],
    ['unknown new root folder', 'newfeature/notes.txt', /not in allowlist/],
    ['legacy updater copy', 'bin/cqr-pa-updater/MYAgent.Updater.exe', /forbidden \(bin\/cqr-pa-updater\)/],
    ['chat data', 'data/sessions/sessions.sqlite', /forbidden \(data\/sessions\/\*\)/],
  ]) {
    check(`E2 rejects ${label} in stage and zip`, () => {
      put(app, rel);
      zipDir(bundle, zip);
      const r = gate();
      assert.ok(r.errors.some((e) => e.startsWith(`stage file not allowed: ${rel}`) && pattern.test(e)), r.errors.join('\n'));
      assert.ok(r.errors.some((e) => e.startsWith(`zip entry not allowed: app/${rel}`)), r.errors.join('\n'));
      rmSync(path.join(app, ...rel.split('/')), { force: true });
    });
  }
  check('E3 rejects zip entries outside install.bat + app/', () => {
    put(bundle, 'stray.txt');
    zipDir(bundle, zip);
    const r = gate({ stageDir: null });
    assert.ok(r.errors.some((e) => e.includes('zip entry not allowed: stray.txt')), r.errors.join('\n'));
    rmSync(path.join(bundle, 'stray.txt'));
  });
  check('E4 rejects a key block inside an allowlisted file without echoing it', () => {
    const pem = pemBlock('RSA');
    put(app, 'core/config/defaults/leak.json', JSON.stringify({ k: pem }));
    const r = gate({ zipPath: null });
    assert.ok(r.errors.some((e) => e.includes('secret-like text in core/config/defaults/leak.json: private-key')), r.errors.join('\n'));
    assert.ok(!r.errors.some((e) => e.includes(pem.split('\n')[1].slice(0, 20))), 'secret value must not be echoed');
    rmSync(path.join(app, 'core/config/defaults/leak.json'));
  });
  check('E5 size growth over +25% fails unless overridden', () => {
    const small = path.join(tmp, 'previous.zip');
    const tiny = path.join(tmp, 'tiny');
    put(tiny, 'a.txt', 'x');
    zipDir(tiny, small);
    put(app, 'core/dist/big.js', randomBytes(200_000).toString('hex'));
    zipDir(bundle, zip);
    const r = gate({ previousZip: small, stageDir: null });
    assert.ok(r.errors.some((e) => /zip grew \d+% vs previous previous\.zip/.test(e)), r.errors.join('\n'));
    process.env.MY_AGENT_ALLOW_PAYLOAD_GROWTH = '1';
    try {
      assert.deepEqual(gate({ previousZip: small, stageDir: null }).errors, []);
    } finally {
      delete process.env.MY_AGENT_ALLOW_PAYLOAD_GROWTH;
    }
    assert.deepEqual(gate({ previousZip: zip, stageDir: null }).errors, []);
    rmSync(path.join(app, 'core/dist/big.js'));
  });

  const deltaStage = path.join(tmp, 'delta');
  for (const rel of ['core/dist/main.js', 'ui/workspace/dist/index.html', 'manifest.json', 'MYAgent.exe',
    'bin/my-agent/MYAgent.exe', 'node_modules/ssh2/lib/client.js', 'update-payload.json', 'tools/lab/PERSONAL_PACK.md']) put(deltaStage, rel);
  check('E6 delta: clean stage passes, package tests and org module are rejected', () => {
    assert.deepEqual(verifyShipArtifact({ root, kind: 'delta', stageDir: deltaStage, manifest }).errors, []);
    put(deltaStage, 'node_modules/ssh2/test/test-sftp.js');
    put(deltaStage, 'modules/organization/module.json');
    const r = verifyShipArtifact({ root, kind: 'delta', stageDir: deltaStage, manifest });
    assert.ok(r.errors.some((e) => e.includes('node_modules/ssh2/test/test-sftp.js') && e.includes('**/node_modules/*/test')), r.errors.join('\n'));
    assert.ok(r.errors.some((e) => e.includes('modules/organization/module.json')), r.errors.join('\n'));
  });

  // -------------------------------------------------------------- F
  check('F1 reinstall never treats modules/ (org module stream) as product files', () => {
    const src = read('tools/install/install.ps1');
    const start = src.indexOf('$excludeDirs = @(');
    const end = src.indexOf('$finalExitCode = 0');
    assert.ok(start > 0 && end > start, 'Should-SkipRel block not found');
    const script = path.join(tmp, 'skip.ps1');
    writeFileSync(script, `$sourceIsDevTree = $false\n${src.slice(start, end)}\n`
      + "foreach ($r in @('modules\\organization\\module.json','modules\\organization\\skills\\a.md','core\\dist\\main.js','tools\\install\\install.ps1')) { '{0}={1}' -f $r, (Should-SkipRel $r) }\n", 'utf8');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /modules\\organization\\module\.json=True/);
    assert.match(r.stdout, /modules\\organization\\skills\\a\.md=True/);
    assert.match(r.stdout, /core\\dist\\main\.js=False/);
    assert.match(r.stdout, /tools\\install\\install\.ps1=False/);
  });

  // -------------------------------------------------------------- G
  check('G1 delta ssh2 bundle drops tests, examples and docs but keeps LICENSE and runtime code', () => {
    const target = path.join(tmp, 'ssh2-bundle');
    bundleRuntimePackage(root, target, 'ssh2');
    const base = path.join(target, 'node_modules', 'ssh2');
    for (const gone of ['test', 'examples', '.github', 'README.md', 'SFTP.md']) {
      assert.equal(existsSync(path.join(base, gone)), false, `ssh2/${gone} must not ship`);
    }
    for (const kept of ['LICENSE', 'package.json', 'lib', 'util']) assert.ok(existsSync(path.join(base, kept)), `ssh2/${kept} must ship`);
    assert.deepEqual(verifyShipArtifact({ root, kind: 'delta', stageDir: target, manifest }).errors, []);
  });

  // -------------------------------------------------------------- H
  check('H1 cqr-admin machine-id runs without build tooling (as in an install)', () => {
    const fake = path.join(tmp, 'installed');
    mkdirSync(path.join(fake, 'tools'), { recursive: true });
    cpSync(path.join(root, 'tools', 'cqr-admin.mjs'), path.join(fake, 'tools', 'cqr-admin.mjs'));
    cpSync(path.join(root, 'core', 'dist'), path.join(fake, 'core', 'dist'), { recursive: true });
    cpSync(path.join(root, 'core', 'config', 'defaults'), path.join(fake, 'core', 'config', 'defaults'), { recursive: true });
    cpSync(path.join(root, 'package.json'), path.join(fake, 'package.json'));
    const r = spawnSync(process.execPath, [path.join(fake, 'tools', 'cqr-admin.mjs'), 'machine-id'], {
      cwd: fake, encoding: 'utf8', timeout: 60_000, env: { ...process.env, MY_AGENT_ROOT: fake },
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /[0-9a-f]{8,}/i);
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- I
check('I1 publishers, verifier and release-preflight use the manifest', () => {
  const publish = read('tools/publish.mjs');
  assert.match(publish, /from '\.\/ship-manifest\.mjs'/);
  assert.match(publish, /copyShipFiles\(root, appDir, shipManifest, 'install'\)/);
  assert.doesNotMatch(publish, /function copyTree\(/, 'install zip must not copy the whole repository');
  const publishDelta = read('tools/publish-delta.mjs');
  assert.match(publishDelta, /copyShipFiles\(root, stageDir, shipManifest, 'delta'\)/);
  assert.match(publishDelta, /verifyShipArtifact\(/);
  assert.match(publishDelta, /deleted: shipManifest\.delta\.deleted/);
  assert.match(read('tools/verify-publish-bundle.mjs'), /verifyShipArtifact\(/);
  assert.match(read('tools/release-preflight.mjs'), /runNode\('tools\/verify-install-allowlist\.mjs'\)/);
});

if (failures.length) {
  console.error(`verify-install-allowlist FAILED: ${failures.length} of ${passed + failures.length} checks`);
  process.exit(1);
}
console.log(`verify-install-allowlist: ok (${passed} checks; install ${install.files.length} files, delta ${delta.files.length} files)`);
