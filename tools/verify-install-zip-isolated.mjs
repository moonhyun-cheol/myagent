#!/usr/bin/env node
/**
 * Release gate on the FINAL install ZIP (not the build folder).
 *
 * Extracts only app\runtime\node\* and app\nm.tar(.json) from the ZIP into a
 * temp folder outside the source tree, restores nm.tar the way the installer
 * does (tar.exe -> node_modules), clears inherited Node/npm env, then runs the
 * bundled node.exe:
 *   - node version + arch must equal optional-runtimes.json node.pin (x64)
 *   - require('@napi-rs/canvas').createCanvas(1, 1)
 *   - import pdf-parse, MCP SDK client, mammoth, ssh2
 *   - real SSH loopback (ssh2 Server <-> Client exec) without sshcrypto
 * Any "native binding" / "DOMMatrix" / ERR_DLOPEN_FAILED output fails the gate.
 *
 * Usage: node tools/verify-install-zip-isolated.mjs [--zip <path>] [--keep]
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const keep = argv.includes('--keep');
const zipArgIndex = argv.indexOf('--zip');
const catalog = JSON.parse(readFileSync(path.join(root, 'core', 'config', 'defaults', 'optional-runtimes.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const zipPath = path.resolve(
  zipArgIndex >= 0 ? argv[zipArgIndex + 1] : path.join(root, 'deploy', 'output', `MYAgent-v${manifest.version}-install.zip`),
);
const pinVersion = String(catalog.node?.pin?.version ?? '').trim();
const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

class GateError extends Error {}
function fail(message) {
  throw new GateError(message);
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
}

function isolatedEnv() {
  const env = {};
  for (const key of ['SystemRoot', 'SystemDrive', 'windir', 'COMPUTERNAME', 'USERNAME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramData']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // No inherited NODE_PATH / NODE_OPTIONS / npm_config_*; PATH is System32 only.
  env.PATH = system32;
  env.TEMP = os.tmpdir();
  env.TMP = os.tmpdir();
  return env;
}

function runNode(nodeExe, cwd, args, label) {
  const res = spawnSync(nodeExe, args, { cwd, env: isolatedEnv(), encoding: 'utf8', timeout: 60_000 });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
  if (res.error) fail(`${label}: ${res.error.message}`);
  if (res.status !== 0) fail(`${label}: exit ${res.status}\n${out}`);
  if (/native binding|DOMMatrix|ERR_DLOPEN_FAILED/i.test(out)) fail(`${label}: load warning\n${out}`);
  return out;
}

const SSH_LOOPBACK = `
const { Server, Client, utils } = require('ssh2');
const key = utils.generateKeyPairSync('ed25519');
const server = new Server({ hostKeys: [key.private] }, (conn) => {
  conn.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'cqr' && ctx.password === 'probe') ? ctx.accept() : ctx.reject(['password']));
  conn.on('ready', () => conn.on('session', (accept) => {
    const session = accept();
    session.on('exec', (acc, _rej, info) => { const s = acc(); s.write('pong:' + info.command); s.exit(0); s.end(); });
  }));
  conn.on('error', () => {});
});
const timer = setTimeout(() => { console.error('ssh loopback timeout'); process.exit(2); }, 20000);
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const client = new Client();
  client.on('ready', () => client.exec('ping', (err, stream) => {
    if (err) { console.error(err.message); process.exit(3); }
    let data = '';
    stream.on('data', (d) => { data += d; }).on('close', () => {
      client.end(); server.close(); clearTimeout(timer);
      if (data !== 'pong:ping') { console.error('unexpected ' + data); process.exit(4); }
      console.log('ssh loopback OK');
    });
  })).on('error', (e) => { console.error(e.message); process.exit(5); })
    .connect({ host: '127.0.0.1', port, username: 'cqr', password: 'probe' });
});
`;

let work = null;
try {
  if (!pinVersion) fail('optional-runtimes.json node.pin.version missing');
  if (!existsSync(zipPath)) fail(`install ZIP missing: ${zipPath}`);
  work = mkdtempSync(path.join(os.tmpdir(), 'cqr-zip-isolated-'));
  if (!path.relative(root, work).startsWith('..')) fail('temp folder must be outside the source tree');

  // Extract only the entries the core load check needs (ZIP names use '\').
  const ps = [
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem;",
    `$z=[IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}');`,
    "try { foreach($e in $z.Entries) { $n=$e.FullName -replace '/','\\';",
    "if ($n -match '^app\\\\(nm\\.tar(\\.json)?|runtime\\\\node\\\\[^\\\\]+)$') {",
    `$d=Join-Path '${work.replace(/'/g, "''")}' $n; New-Item -ItemType Directory -Force -Path (Split-Path $d) | Out-Null;`,
    '[IO.Compression.ZipFileExtensions]::ExtractToFile($e,$d,$true) } } } finally { $z.Dispose() }',
  ].join(' ');
  const ex = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  if (ex.status !== 0) fail(`zip extract failed: ${ex.stderr || ex.stdout}`);

  const app = path.join(work, 'app');
  const nodeExe = path.join(app, 'runtime', 'node', 'node.exe');
  const nmTar = path.join(app, 'nm.tar');
  if (!existsSync(nodeExe)) fail('app\\runtime\\node\\node.exe missing in ZIP');
  if (!existsSync(nmTar)) fail('app\\nm.tar missing in ZIP');
  if (!existsSync(`${nmTar}.json`)) fail('app\\nm.tar.json missing in ZIP');
  const nmMeta = JSON.parse(readFileSync(`${nmTar}.json`, 'utf8'));
  const nmSha = await sha256File(nmTar);
  if (nmSha !== nmMeta.sha256) fail(`nm.tar sha256 mismatch (${nmSha} != ${nmMeta.sha256})`);

  const probe = path.join(work, 'probe');
  const modules = path.join(probe, 'node_modules');
  mkdirSync(modules, { recursive: true });
  const tar = spawnSync(path.join(system32, 'tar.exe'), ['-xf', nmTar, '-C', modules], { encoding: 'utf8' });
  if (tar.status !== 0) fail(`tar -xf nm.tar failed: ${tar.stderr}`);

  const versionLine = runNode(nodeExe, probe, ['-p', "process.versions.node + ' ' + process.arch"], 'node version');
  if (versionLine !== `${pinVersion} x64`) fail(`bundled node is '${versionLine}', expected '${pinVersion} x64'`);
  runNode(nodeExe, probe, ['-e', "require('@napi-rs/canvas').createCanvas(1, 1)"], 'canvas createCanvas');
  runNode(nodeExe, probe, ['--input-type=module', '-e',
    "await import('pdf-parse'); await import('@modelcontextprotocol/sdk/client/index.js'); await import('mammoth'); await import('ssh2');"], 'core imports');
  const sshScript = path.join(probe, 'ssh-loopback.cjs');
  writeFileSync(sshScript, SSH_LOOPBACK, 'utf8');
  const ssh = runNode(nodeExe, probe, [sshScript], 'ssh loopback');

  const report = {
    schema: 'my-agent-install-zip-isolated/v1',
    checked_at: new Date().toISOString(),
    zip: path.basename(zipPath),
    zip_sha256: await sha256File(zipPath),
    node: versionLine,
    nm_tar_sha256: nmSha,
    checks: ['node-pin', 'canvas-createCanvas', 'core-imports', ssh],
  };
  const reportPath = path.join(root, 'deploy', 'output', 'install-zip-isolated-check.json');
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`verify-install-zip-isolated: OK ${report.zip} node=${versionLine}; ${ssh}`);
} catch (error) {
  console.error(`verify-install-zip-isolated: FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (work && !keep) rmSync(work, { recursive: true, force: true });
  else if (work) console.log(`kept: ${work}`);
}
