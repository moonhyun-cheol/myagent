#!/usr/bin/env node
/**
 * Core update -> Node runtime swap (shell NodeRuntimeUpdate.cs), on the real published
 * MYAgent.exe with `--apply-node-update` in a throw-away install root.
 *
 * The staged runtime is the real one publish-delta ships (tools/node-update-stage.mjs:
 * pinned node.exe + npm tar). The "old" runtime is a stand-in exe with a different
 * product version (ping.exe copied as node.exe), so the test needs no old Node download.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { publishShell } from './shell-publish.mjs';
import { stageNodeUpdate } from './node-update-stage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pin = JSON.parse(readFileSync(path.join(root, 'core', 'config', 'defaults', 'optional-runtimes.json'), 'utf8')).node.pin.version;
const ping = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE');
const temp = mkdtempSync(path.join(os.tmpdir(), 'my-agent-node-update-'));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  PASS ${name}`); };

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

try {
  const shellOut = path.join(temp, 'shell');
  const published = publishShell({
    root,
    projPath: path.join(root, 'shell', 'CqrPa.Shell', 'CqrPa.Shell.csproj'),
    outDir: shellOut,
    label: 'verify-node-runtime-update',
  });
  assert.equal(published.ok, true, published.reason);
  const shellExe = path.join(shellOut, 'MYAgent.exe');

  const install = path.join(temp, 'install');
  const nodeDir = path.join(install, 'runtime', 'node');
  const staged = path.join(install, 'bin', 'node-update');
  const log = path.join(install, 'data', 'logs', 'shell-startup.log');
  const state = path.join(install, 'data', 'runtime', 'node-update-state.json');
  mkdirSync(path.join(install, 'core', 'config', 'defaults'), { recursive: true });
  writeFileSync(path.join(install, 'manifest.json'), '{ "version": "0.0.0-node-update-test" }\n');
  const writePin = (version) => writeFileSync(
    path.join(install, 'core', 'config', 'defaults', 'optional-runtimes.json'),
    `${JSON.stringify({ node: { pin: { version } } })}\n`,
  );
  writePin(pin);
  cpSync(shellExe, path.join(install, 'MYAgent.exe'));
  const oldRuntime = () => {
    rmSync(nodeDir, { recursive: true, force: true });
    mkdirSync(path.join(nodeDir, 'node_modules', 'npm'), { recursive: true });
    cpSync(ping, path.join(nodeDir, 'node.exe'));
    writeFileSync(path.join(nodeDir, 'node_modules', 'npm', 'OLD-NPM.txt'), 'old\n');
  };
  const stage = () => {
    const s = stageNodeUpdate(root, install);
    assert.equal(s.ok, true, s.reason);
  };
  const apply = () => sh(path.join(install, 'MYAgent.exe'), ['--apply-node-update']);
  const logText = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  const nodeVersion = () => sh(path.join(nodeDir, 'node.exe'), ['-p', 'process.versions.node']).out;
  const npmVersion = () => sh(path.join(nodeDir, 'node.exe'), [path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '--version']).out;
  const leftovers = () => ['node.next', 'node.prev'].filter((d) => existsSync(path.join(install, 'runtime', d)));

  // 1. Old runtime + staged pinned runtime -> swapped, npm replaced, staging removed.
  oldRuntime();
  stage();
  let r = apply();
  assert.equal(r.code, 0, r.out);
  assert.equal(nodeVersion(), pin);
  assert.match(npmVersion(), /^\d+\.\d+\.\d+$/);
  assert.equal(existsSync(path.join(nodeDir, 'node_modules', 'npm', 'OLD-NPM.txt')), false, 'old npm left behind');
  assert.equal(existsSync(staged), false, 'staged copy not removed');
  assert.deepEqual(leftovers(), []);
  assert.match(logText(), new RegExp(`node_update: runtime\\\\node \\S+ -> ${pin.replaceAll('.', '\\.')}`));
  ok(`swap: stand-in runtime -> node ${pin}, npm ${npmVersion()}, staging and backup removed`);

  // 2. Nothing staged -> no-op.
  r = apply();
  assert.equal(r.code, 0, r.out);
  assert.equal(nodeVersion(), pin);
  ok('no staged runtime: nothing happens');

  // 3. Already on the pin (every later update re-ships the same Node) -> staging just removed.
  stage();
  r = apply();
  assert.equal(r.code, 0, r.out);
  assert.equal(existsSync(staged), false);
  assert.match(logText(), /node_update: not needed/);
  ok('already on the pin: staged copy removed, runtime untouched');

  // 3b. On the pin but npm missing (node.exe-only copy) -> reinstalled from the staged copy.
  rmSync(path.join(nodeDir, 'node_modules'), { recursive: true, force: true });
  stage();
  r = apply();
  assert.equal(r.code, 0, r.out);
  assert.equal(nodeVersion(), pin);
  assert.match(npmVersion(), /^\d+\.\d+\.\d+$/);
  assert.equal(existsSync(staged), false);
  assert.deepEqual(leftovers(), []);
  assert.match(logText(), /has no npm; reinstalling it from the staged copy/);
  ok(`on the pin without npm: reinstalled, npm ${npmVersion()}`);

  // 4. Staged copy that is not this release's pin is never installed (no downgrade).
  oldRuntime();
  stage();
  writePin('99.0.0');
  r = apply();
  assert.equal(r.code, 0, r.out);
  assert.notEqual(nodeVersion(), pin, 'a non-pin runtime was installed');
  assert.equal(existsSync(staged), false);
  writePin(pin);
  ok('staged version != pin: not installed, staged copy removed');

  // 5a. An old node.exe still running from runtime\node (orphaned child): Windows allows
  //     the folder rename, so the swap happens; node.prev goes on a later launch.
  oldRuntime();
  stage();
  const runner = spawn(path.join(nodeDir, 'node.exe'), ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    r = apply();
    assert.equal(r.code, 0, r.out);
    assert.equal(nodeVersion(), pin);
    assert.equal(runner.exitCode, null, 'old process was stopped');
  } finally {
    runner.kill();
    await new Promise((resolve) => (runner.exitCode === null ? runner.once('exit', resolve) : resolve()));
  }
  r = apply();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(leftovers(), [], 'node.prev not cleaned once the old process exited');
  ok('old node.exe still running: swapped anyway, node.prev removed on the next launch');

  // 5b. A file of runtime\node held open without delete sharing (antivirus, editor):
  //     swap refused, current runtime intact, not counted as a failed attempt; next launch swaps.
  oldRuntime();
  stage();
  const lockFile = path.join(nodeDir, 'node_modules', 'npm', 'OLD-NPM.txt');
  const locker = spawn('powershell', ['-NoProfile', '-Command',
    `$f=[IO.File]::Open('${lockFile.replace(/'/g, "''")}','Open','Read','None'); [Console]::Out.WriteLine('locked'); Start-Sleep 60`],
  { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    await new Promise((resolve) => locker.stdout.once('data', resolve));
    r = apply();
    assert.equal(r.code, 1, `locked swap should fail: ${r.out}`);
    assert.equal(existsSync(lockFile), true, 'current runtime damaged');
    assert.notEqual(nodeVersion(), pin);
    assert.equal(existsSync(staged), true, 'staged copy dropped after a lock');
    assert.deepEqual(leftovers(), []);
    assert.equal(existsSync(state), false, 'a lock was counted as a failed attempt');
  } finally {
    locker.kill();
    await new Promise((resolve) => (locker.exitCode === null ? locker.once('exit', resolve) : resolve()));
  }
  r = apply();
  assert.equal(r.code, 0, r.out);
  assert.equal(nodeVersion(), pin);
  ok('runtime file locked: refused and kept intact, swapped on the next launch');

  // 6. Broken staged copy (tar hash) -> fails without touching runtime; 3 attempts then gives up.
  oldRuntime();
  stage();
  const tarJson = path.join(staged, 'node_modules.tar.json');
  const doc = JSON.parse(readFileSync(tarJson, 'utf8'));
  doc.sha256 = '0'.repeat(64);
  writeFileSync(tarJson, JSON.stringify(doc));
  for (let i = 1; i <= 3; i += 1) {
    r = apply();
    assert.equal(r.code, 1, r.out);
    assert.equal(JSON.parse(readFileSync(state, 'utf8')).attempts, i);
  }
  r = apply();
  assert.equal(r.code, 1, r.out);
  assert.match(logText(), /node_update: gave up after 3 failed attempts/);
  assert.equal(existsSync(path.join(nodeDir, 'node_modules', 'npm', 'OLD-NPM.txt')), true, 'runtime touched by a broken copy');
  assert.deepEqual(leftovers(), []);
  ok('broken staged copy: runtime untouched, gives up after 3 attempts');

  console.log(`verify-node-runtime-update: ok (${pass} checks)`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
