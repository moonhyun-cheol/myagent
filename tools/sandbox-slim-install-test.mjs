#!/usr/bin/env node
/**
 * Offline sandbox install test for the release install ZIP.
 *
 * 1) deploy/output/LATEST_INSTALL_ZIP.txt (or --publish to build it first)
 * 2) Extract with tar.exe -> run app/tools/install/install.ps1 into a temp target
 *    with the network blocked for the installer process tree:
 *      MY_AGENT_INSTALL_OFFLINE=1 (every installer download is refused),
 *      HTTP(S)/ALL_PROXY=http://127.0.0.1:9 (dead proxy), npm_config_offline=true.
 * 3) Assert core/runtime markers, then read the run log from the fixed absolute
 *    folder C:\ProgramData\MYAgent\install-logs (fallback C:\MYAgent-logs) and check:
 *    preflight table, "Node/npm check" ok without any nodejs.org download, every
 *    ##CQR-STEP ending ok/skip, raw curl and npm output, ##CQR-SUMMARY exit=0.
 *
 * The file name is historical ("slim" zips were retired: Node is always bundled).
 *
 * Usage:
 *   node tools/sandbox-slim-install-test.mjs
 *   node tools/sandbox-slim-install-test.mjs --publish        # build the install zip first
 *   node tools/sandbox-slim-install-test.mjs --with-optional  # online: Playwright + ffmpeg etc.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'deploy', 'output');
const sandboxRoot = path.join(process.env.TEMP || process.env.TMP || outDir, `cqr-sandbox-${process.pid}`);
const extractDir = path.join(sandboxRoot, 'extract');
const installDir = path.join(sandboxRoot, 'install');
const wantPublish = process.argv.includes('--publish');
const withOptional = process.argv.includes('--with-optional');
const catalog = JSON.parse(readFileSync(path.join(root, 'core', 'config', 'defaults', 'optional-runtimes.json'), 'utf8'));
const pinVersion = catalog.node.pin.version;

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}
function ok(msg) {
  console.log(`OK: ${msg}`);
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', encoding: 'utf8', ...opts });
  if ((r.status ?? 1) !== 0) fail(`${cmd} ${args.join(' ')} exit ${r.status}`);
  return r;
}

if (wantPublish) {
  console.log('--- publish install zip ---');
  run(process.execPath, [path.join(root, 'tools/publish.mjs')]);
}

const ptr = path.join(outDir, 'LATEST_INSTALL_ZIP.txt');
let zipPath = existsSync(ptr) ? readFileSync(ptr, 'utf8').trim() : '';
if (!zipPath || !existsSync(zipPath)) {
  const ver = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')).version;
  const guess = path.join(outDir, `MYAgent-v${ver}-install.zip`);
  if (existsSync(guess)) zipPath = guess;
}
if (!zipPath || !existsSync(zipPath)) fail('install zip missing — run: node tools/publish.mjs');
ok(`install zip ${zipPath} (${(statSync(zipPath).size / 1e6).toFixed(1)} MB)`);

for (const d of [extractDir, installDir]) {
  if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
}
ok(`sandbox root ${sandboxRoot}`);

const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
run(existsSync(tarExe) ? tarExe : 'tar', ['-xf', zipPath, '-C', extractDir]);

const appSrc = path.join(extractDir, 'app');
if (!existsSync(path.join(appSrc, 'core', 'dist', 'main.js'))) fail('zip layout: app/core/dist/main.js missing');
for (const rel of ['runtime/node/node.exe', 'runtime/node/node_modules.tar', 'runtime/node/node_modules.tar.json', 'nm.tar', 'nm.tar.json', 'runtime/runtime-prereqs.json']) {
  if (!existsSync(path.join(appSrc, ...rel.split('/')))) fail(`zip must ship ${rel}`);
}
ok('zip ships bundled node.exe + npm tar + nm.tar + runtime-prereqs.json');

const installPs1 = path.join(appSrc, 'tools', 'install', 'install.ps1');
const runId = `sandbox${randomUUID().replace(/-/g, '').slice(0, 24)}`;
// Isolated LOCALAPPDATA: the installer writes the install-root pointer there, and a
// sandbox run must never redirect the real MY Agent installation pointer.
const sandboxLocalAppData = path.join(sandboxRoot, 'localappdata');
mkdirSync(sandboxLocalAppData, { recursive: true });
// Never replace the user's real "MY Agent.lnk" desktop shortcut from a test run.
const installEnv = {
  ...process.env,
  MY_AGENT_INSTALL_TARGET: installDir,
  LOCALAPPDATA: sandboxLocalAppData,
  MY_AGENT_INSTALL_SKIP_SHORTCUT: '1',
};
delete installEnv.MY_AGENT_INSTALL_LOG;
delete installEnv.MY_AGENT_INSTALL_LOG_OWNER;
if (!withOptional) {
  installEnv.MY_AGENT_INSTALL_SKIP_OPTIONAL = '1';
  installEnv.MY_AGENT_INSTALL_OFFLINE = '1';
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy']) installEnv[name] = 'http://127.0.0.1:9';
  installEnv.NO_PROXY = '';
  installEnv.npm_config_offline = 'true';
} else {
  delete installEnv.MY_AGENT_INSTALL_SKIP_OPTIONAL;
  delete installEnv.MY_AGENT_INSTALL_OFFLINE;
}

console.log(`--- install.ps1 (sandbox, ${withOptional ? 'online + all optional' : 'network blocked, no optional'}) run=${runId} ---`);
const installArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs1, '-SourceDir', appSrc, '-TargetDir', installDir, '-InstallRunId', runId];
if (withOptional) installArgs.push('-AllOptional');
const started = Date.now();
run('powershell', installArgs, { env: installEnv });
const durationMs = Date.now() - started;

const checks = [
  ['core/dist/main.js', true],
  ['ui/workspace/dist/index.html', true],
  ['MYAgent.exe', true],
  ['INSTALL-DONE.txt', true],
  ['runtime/node/node.exe', true],
  ['runtime/node/node_modules/npm/bin/npm-cli.js', true],
  ['node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node', true],
  ['data/config/optional-runtimes.json', true],
  ['nm.tar', false],
  ['modules/organization', false],
];
for (const [rel, required] of checks) {
  const present = existsSync(path.join(installDir, ...rel.split('/')));
  if (required && !present) fail(`after install missing ${rel}`);
  if (!required && present && rel === 'nm.tar') fail('nm.tar must be removed after restore');
  if (present || required) ok(`${rel}${required ? '' : ' (present)'}`);
}

const nodeExe = path.join(installDir, 'runtime', 'node', 'node.exe');
const smoke = spawnSync(nodeExe, ['-p', 'process.versions.node'], { cwd: installDir, encoding: 'utf8' });
if (smoke.status !== 0 || String(smoke.stdout).trim() !== pinVersion) fail(`bundled node is not the pin ${pinVersion}: ${smoke.stdout}${smoke.stderr}`);
ok(`bundled node ${pinVersion}`);
const canvas = spawnSync(nodeExe, ['--input-type=module', '-e',
  "const { createCanvas } = await import('@napi-rs/canvas'); const c = createCanvas(2, 2); console.log(c.width + 'x' + c.height);"], { cwd: installDir, encoding: 'utf8' });
if (canvas.status !== 0) fail(`canvas createCanvas failed after install: ${canvas.stderr || canvas.stdout}`);
ok(`canvas createCanvas ${String(canvas.stdout).trim()}`);

// --- install log from the fixed absolute folder ----------------------------
const logDirs = ['C:\\ProgramData\\MYAgent\\install-logs', 'C:\\MYAgent-logs'];
let logPath = '';
for (const dir of logDirs) {
  if (!existsSync(dir)) continue;
  const hit = readdirSync(dir).find((n) => n.startsWith('install-') && n.endsWith(`-${runId}.log`));
  if (hit) { logPath = path.join(dir, hit); break; }
}
if (!logPath) fail(`install log for run ${runId} not found in ${logDirs.join(' or ')}`);
const fileName = path.basename(logPath);
if (!/^install-\d{8}-\d{6}-.+-.+-[A-Za-z0-9_-]+\.log$/.test(fileName)) fail(`log file name pattern unexpected: ${fileName}`);
ok(`install log ${logPath}`);
const log = readFileSync(logPath, 'utf8');

const need = (re, what) => { if (!re.test(log)) fail(`log missing ${what}`); ok(`log has ${what}`); };
need(/=== preflight ===/, 'preflight table');
for (const row of ['os', 'arch', 'webview2', 'running', 'log_dir', 'vc_runtime', 'curl.exe', 'tar.exe', 'tls_npm', 'path_length', 'disk']) {
  need(new RegExp(`^${row.replace('.', '\\.')}\\s+(ok|warn|skip)\\s`, 'm'), `preflight row ${row}`);
}
need(/=== environment snapshot ===/, 'environment snapshot');
need(/^##CQR-STEP id=node state=ok /m, '"Node/npm check" ok');
need(/bootstrap-node-if-needed: OK node=.* \(no download\)/, 'node check without download');
if (/download: https:\/\/nodejs\.org|downloading https:\/\/nodejs\.org/i.test(log)) fail('log shows a nodejs.org download');
ok('no nodejs.org download');
if (!withOptional && /^download: /m.test(log)) fail('offline run attempted a download');
need(/curl \d+\.\d+/i, 'raw curl output (curl --version)');
need(/npm-cli\.js" "--version"[\s\S]*?\n\d+\.\d+\.\d+/, 'raw npm output (npm --version)');
need(/core-npm-deps: canvas createCanvas\(2,2\) OK/, 'canvas load check');
const steps = [...log.matchAll(/^##CQR-STEP id=(\S+) state=(\S+) /gm)].map((m) => ({ id: m[1], state: m[2] }));
const ends = new Map();
for (const s of steps) if (s.state !== 'start') ends.set(s.id, s.state);
for (const id of ['preflight', 'copy', 'node', 'core_restore', 'core_verify', 'finish']) {
  if (!ends.has(id)) fail(`step ${id} never finished`);
}
for (const [id, state] of ends) {
  if (state !== 'ok' && state !== 'skip') fail(`step ${id} ended ${state}`);
}
ok(`all ${ends.size} ##CQR-STEP ended ok/skip`);
need(/^##CQR-SUMMARY exit=0 total_ms=\d+ steps=/m, '##CQR-SUMMARY exit=0');

const summary = {
  ok: true,
  zip: zipPath,
  zip_mb: Number((statSync(zipPath).size / 1e6).toFixed(1)),
  network_blocked: !withOptional,
  install_ms: durationMs,
  log: logPath,
  steps: Object.fromEntries(ends),
  install: installDir,
};
writeFileSync(path.join(outDir, 'sandbox-install-result.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log('sandbox-slim-install-test: OK');
console.log(JSON.stringify(summary, null, 2));
