/**
 * syncRootShellEntry: a shell rebuild must also refresh the checkout-root MYAgent.exe
 * (what dev-run and the try worktree launch), including while that copy is running.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncRootShellEntry } from './shell-publish.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'shell-entry-sync-'));
const outDir = path.join(tmp, 'bin', 'my-agent');
mkdirSync(outDir, { recursive: true });
const rootExe = path.join(tmp, 'MYAgent.exe');
const builtExe = path.join(outDir, 'MYAgent.exe');
const same = (a, b) => readFileSync(a).equals(readFileSync(b));
const oldCopies = () => readdirSync(tmp).filter((name) => name.startsWith('MYAgent.exe.old-'));
let child;

try {
  writeFileSync(builtExe, 'new-shell-build');

  let r = syncRootShellEntry({ root: tmp, outDir });
  assert.equal(r.status, 'absent');
  assert.ok(!existsSync(rootExe), 'no root entry is created when the checkout never had one');
  console.log('  PASS no root entry: nothing created');

  writeFileSync(rootExe, 'new-shell-build');
  r = syncRootShellEntry({ root: tmp, outDir });
  assert.equal(r.status, 'current');
  console.log('  PASS same bytes: left alone');

  writeFileSync(rootExe, 'old-shell-build');
  r = syncRootShellEntry({ root: tmp, outDir });
  assert.equal(r.status, 'updated');
  assert.equal(r.movedAside, undefined);
  assert.ok(same(rootExe, builtExe));
  assert.deepEqual(oldCopies(), []);
  console.log('  PASS stale and not running: replaced in place');

  if (process.platform === 'win32') {
    // A running exe cannot be overwritten, only renamed: run a real exe as MYAgent.exe.
    const ping = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE');
    copyFileSync(ping, rootExe);
    child = spawn(rootExe, ['-n', '30', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
    await sleep(500);
    assert.throws(() => writeFileSync(rootExe, 'x'), 'running copy must be locked for the test to mean anything');

    r = syncRootShellEntry({ root: tmp, outDir, now: new Date('2026-12-14T08:00:00Z') });
    assert.equal(r.status, 'updated');
    assert.equal(r.movedAside, 'MYAgent.exe.old-20261214-080000');
    assert.ok(same(rootExe, builtExe), 'root entry now holds the new build');
    assert.deepEqual(oldCopies(), ['MYAgent.exe.old-20261214-080000']);
    console.log('  PASS running copy: moved aside, new build takes the name');

    r = syncRootShellEntry({ root: tmp, outDir });
    assert.equal(r.status, 'current');
    assert.deepEqual(r.removedOld, [], 'old copy still in use is kept');
    assert.deepEqual(oldCopies(), ['MYAgent.exe.old-20261214-080000']);
    console.log('  PASS old copy in use: kept');

    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    child = undefined;
    await sleep(300);
    r = syncRootShellEntry({ root: tmp, outDir });
    assert.deepEqual(r.removedOld, ['MYAgent.exe.old-20261214-080000']);
    assert.deepEqual(oldCopies(), []);
    console.log('  PASS old copy no longer running: removed on the next build');
  }

  console.log('verify-shell-entry-sync: ok');
} finally {
  if (child) child.kill();
  await sleep(200);
  rmSync(tmp, { recursive: true, force: true });
}
