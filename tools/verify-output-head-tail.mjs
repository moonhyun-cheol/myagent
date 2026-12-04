#!/usr/bin/env node
/**
 * Model-facing tool output keeps the start AND the end of long output (final error /
 * test summary), with the omitted middle reported in UTF-8 bytes.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href + `?t=${Date.now()}`);
const ht = await load('core/dist/agent/output-head-tail.js');
const term = await load('core/dist/agent/run-terminal.js');

// 1) Short text passes unchanged.
assert.deepEqual(ht.limitHeadTail('hello', 100), { text: 'hello', truncated: false, omittedBytes: 0 });

// 2) ASCII: head 20 % + tail 80 %, exact omitted byte count.
{
  const text = `START${'x'.repeat(10_000)}END`;
  const r = ht.limitHeadTail(text, 1_000);
  assert.equal(r.truncated, true);
  assert.ok(r.text.startsWith('START'));
  assert.ok(r.text.endsWith('END'));
  assert.equal(r.omittedBytes, Buffer.byteLength(text) - 1_000);
  assert.match(r.text, new RegExp(`${r.omittedBytes} bytes omitted from the middle`));
}

// 3) Multi-byte text never splits a code point and stays within budget (+ marker).
{
  const text = `가${'나다라'.repeat(5_000)}끝`;
  const r = ht.limitHeadTail(text, 999);
  assert.ok(!r.text.includes('\uFFFD'), 'no replacement chars');
  assert.ok(r.text.startsWith('가'));
  assert.ok(r.text.endsWith('끝'));
  const kept = Buffer.byteLength(r.text) - Buffer.byteLength(ht.omittedMarker(r.omittedBytes));
  assert.ok(kept <= 999, `kept ${kept} bytes`);
  assert.equal(kept + r.omittedBytes, Buffer.byteLength(text));
}

// 4) Streaming capture == limitHeadTail on the whole stream, with bounded memory.
{
  const cap = new ht.HeadTailCapture(5_000);
  let full = '';
  for (let i = 0; i < 20_000; i += 1) {
    const chunk = `line ${i} 줄\n`;
    cap.push(chunk);
    full += chunk;
  }
  assert.equal(cap.byteLength, Buffer.byteLength(full));
  assert.deepEqual(cap.result(), ht.limitHeadTail(full, 5_000));
  const under = new ht.HeadTailCapture(5_000, 'abc');
  under.push('def');
  assert.deepEqual(under.result(), { text: 'abcdef', truncated: false, omittedBytes: 0 });
}

// 5) Real run_terminal: ~1 MB output keeps its first line and its FINAL line.
if (process.platform === 'win32') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-head-tail-'));
  try {
    const cmd = "Write-Output 'FIRST_MARK'; 1..20000 | % { 'filler line ' + $_ + ' ' + ('y' * 40) }; Write-Output 'FINAL_MARK error at the end'";
    const res = await term.runTerminalCommandAsync(dir, cmd, { timeoutMs: 60_000, approvedCommand: cmd });
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.truncated, true);
    assert.ok(res.stdout.includes('FIRST_MARK'), 'head kept');
    assert.ok(res.stdout.includes('FINAL_MARK error at the end'), 'tail kept');
    assert.match(res.stdout, /bytes omitted from the middle/);
    assert.ok(Buffer.byteLength(res.stdout) < 101_000, `stdout ${Buffer.byteLength(res.stdout)} bytes`);
    const formatted = JSON.parse(term.formatRunTerminalOutput(res));
    assert.ok(formatted.output.includes('FINAL_MARK'), 'model-facing JSON keeps the tail');
    assert.equal(formatted.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('verify-output-head-tail: OK');
