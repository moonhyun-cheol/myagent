import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clipToolActivityOutput,
  createToolActivity,
  MAX_TOOL_ACTIVITY_OUTPUT_CHARS,
  redactActivity,
  redactActivityBounded,
} from '../core/dist/agent/tool-activity.js';
import { runTerminalCommandAsync, listActiveTerminalJobIds } from '../core/dist/agent/run-terminal.js';
import { executeAgentTool } from '../core/dist/agent/agent-tool-execute.js';
import { SessionStore } from '../core/dist/sessions/session-store.js';
import { appendAssistantReply } from '../core/dist/chat/assistant-reply.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = path.join(root, 'data', '_skill_tool_lab');
mkdirSync(base, { recursive: true });
const temp = mkdtempSync(path.join(base, 'tool-activity-'));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let count = 0;
const pass = (name) => { count++; console.log(`PASS ${name}`); };
try {
  const snapshots = [];
  process.env.ACTIVITY_TEST_TOKEN = 'known-secret-value';
  const activity = createToolActivity(
    'mask', 'run_terminal', { command: 'curl --token="private-value"' },
    (row) => snapshots.push(row), undefined, 'model-tool-batch:test-one',
  );
  activity.output('stdout', 'api_key=split');
  await pause(150);
  assert.equal(snapshots.at(-1).output, '');
  activity.output('stdout', '-secret\nknown-secret-value\nAuthorization: Bearer abcdef\n');
  activity.output('stderr', 'warning\n');
  // Synthetic PEM envelope, deliberately no real key material.
  const pem = (edge) => ['-----', edge, ' RSA ', 'PRIVATE', ' KEY-----'].join('');
  activity.output('stdout', `${pem('BEGIN')}\ndummy-key-material\n${pem('END')}\n`);
  activity.finish('{"ok":true,"exit_code":0}');
  const serialized = JSON.stringify(snapshots);
  for (const secret of ['split-secret', 'known-secret-value', 'abcdef', 'private-value', 'dummy-key-material']) assert.ok(!serialized.includes(secret), secret);
  assert.match(snapshots.at(-1).output, /\[stderr\] warning/);
  assert.equal(snapshots.at(-1).state, 'success');
  assert.ok(snapshots.every((row) => row.activityGroupId === 'model-tool-batch:test-one'));
  assert.match(redactActivity('https://name:password@host/path'), /REDACTED/);
  delete process.env.ACTIVITY_TEST_TOKEN;
  pass('split-chunk secrets, known secrets, bearer, synthetic PEM, stderr');

  const complete = [];
  const flood = createToolActivity('flood', 'run_terminal', {}, (row) => complete.push(row));
  const longLine = 'x'.repeat(50_000);
  flood.output('stdout', `${longLine}\n`);
  for (let i = 0; i < 1000; i++) flood.output('stdout', `line ${i} ${'x'.repeat(60)}\n`);
  flood.finish('{"ok":false,"exit_code":3}');
  assert.ok(complete.length <= 3);
  assert.match(complete.at(-1).output, new RegExp(`^${longLine.slice(0, 80)}`));
  assert.match(complete.at(-1).output, /line 0 /);
  assert.match(complete.at(-1).output, /line 999 /);
  assert.ok(complete.at(-1).output.length > 100_000);
  assert.equal(complete.at(-1).truncated, false);
  assert.equal(complete.at(-1).state, 'failed');
  assert.equal(complete.at(-1).exitCode, 3);
  pass('complete long-line and 100k+ output, throttling, exit failure');

  // B19: one row keeps at most MAX_TOOL_ACTIVITY_OUTPUT_CHARS, newest output wins.
  const LIMIT = MAX_TOOL_ACTIVITY_OUTPUT_CHARS;
  assert.equal(LIMIT, 200_000);
  const markerRe = /^\[앞부분 ([\d,]+)자 생략 · 최근 출력만 표시\]\n/;
  const droppedOf = (out) => Number(markerRe.exec(out)?.[1].replace(/,/g, '') ?? 0);
  {
    // Exactly at the cap: not truncated. One more char: truncated, newest kept.
    const rows = [];
    const at = createToolActivity('at-cap', 'run_terminal', {}, (row) => rows.push(row));
    at.output('stdout', `${'a'.repeat(LIMIT - 1)}\n`);
    at.finish('{"ok":true,"exit_code":0}');
    assert.equal(rows.at(-1).output.length, LIMIT);
    assert.equal(rows.at(-1).truncated, false);
    const over = [];
    const o = createToolActivity('over-cap', 'run_terminal', {}, (row) => over.push(row));
    o.output('stdout', `${'a'.repeat(LIMIT - 1)}\n`);
    o.output('stdout', 'tail-line\n');
    o.finish('{"ok":true,"exit_code":0}');
    const last = over.at(-1);
    assert.equal(last.truncated, true);
    assert.match(last.output, markerRe);
    assert.ok(last.output.endsWith('tail-line\n'));
    assert.ok(last.output.replace(markerRe, '').length <= LIMIT);
  }
  {
    // 60MB single line (no newline until the end), streamed in 1MB chunks.
    const rows = [];
    const big = createToolActivity('one-line-60mb', 'run_terminal', {}, (row) => rows.push(row));
    const mb = 'y'.repeat(1024 * 1024);
    const t0 = Date.now();
    for (let i = 0; i < 60; i++) big.output('stdout', mb);
    big.output('stdout', 'END-OF-LINE\n');
    big.finish('{"ok":true,"exit_code":0}');
    const last = rows.at(-1);
    assert.equal(last.truncated, true);
    assert.ok(last.output.endsWith('END-OF-LINE\n'));
    assert.ok(last.output.length <= LIMIT + 80, `row ${last.output.length}`);
    assert.ok(droppedOf(last.output) >= 60 * 1024 * 1024 - LIMIT, `dropped ${droppedOf(last.output)}`);
    assert.ok(Date.now() - t0 < 15_000, `60MB took ${Date.now() - t0}ms`);
  }
  {
    // 300k lines with stderr mixed in: newest lines kept, oldest gone, size capped.
    const rows = [];
    const many = createToolActivity('300k-lines', 'run_terminal', {}, (row) => rows.push(row));
    for (let i = 0; i < 300_000; i++) {
      many.output(i % 10 === 0 ? 'stderr' : 'stdout', `line ${i}\n`);
    }
    many.finish('{"ok":false,"exit_code":2}');
    const last = rows.at(-1);
    assert.equal(last.truncated, true);
    assert.match(last.output, /line 299999\n$/);
    assert.match(last.output, /\[stderr\] line 299990\n/);
    assert.ok(!/\nline 0\n/.test(last.output));
    assert.ok(last.output.replace(markerRe, '').length <= LIMIT);
    // Marker counts what was really dropped: kept + dropped == everything appended.
    let total = 0;
    for (let i = 0; i < 300_000; i++) total += `${i % 10 === 0 ? '[stderr] ' : ''}line ${i}\n`.length;
    assert.equal(droppedOf(last.output) + last.output.replace(markerRe, '').length, total);
    assert.equal(last.state, 'failed');
  }
  {
    // Private key block after truncation stays masked; known secret in the newest part masked.
    process.env.ACTIVITY_TEST_TOKEN = 'tail-secret-value';
    const rows = [];
    const pk = createToolActivity('pk-after-trunc', 'run_terminal', {}, (row) => rows.push(row));
    for (let i = 0; i < 5_000; i++) pk.output('stdout', `${'z'.repeat(80)}\n`);
    const pem = (edge) => ['-----', edge, ' RSA ', 'PRIVATE', ' KEY-----'].join('');
    pk.output('stdout', `${pem('BEGIN')}\nsecret-key-body\n${pem('END')}\ntail-secret-value\n`);
    pk.finish('{"ok":true,"exit_code":0}');
    const out = JSON.stringify(rows);
    assert.ok(!out.includes('secret-key-body'));
    assert.ok(!out.includes('tail-secret-value'));
    assert.equal(rows.at(-1).truncated, true);
    delete process.env.ACTIVITY_TEST_TOKEN;
  }
  {
    // Bounded redaction: secrets inside one long line (pieces cut near separators) stay masked.
    const rows = [];
    const longLine = createToolActivity('long-secret-line', 'run_terminal', {}, (row) => rows.push(row));
    const filler = 'word '.repeat(20_000);
    longLine.output('stdout', `${filler}api_key=leak-me-not ${filler}Bearer tok-leak-2 ${'q'.repeat(30_000)}\n`);
    longLine.finish('{"ok":true,"exit_code":0}');
    const text = JSON.stringify(rows);
    assert.ok(!text.includes('leak-me-not') && !text.includes('tok-leak-2'));
    assert.equal(redactActivityBounded(`${'w '.repeat(10_000)}password=hunter22`).includes('hunter22'), false);
  // Secret env values are collected once per bounded call and still masked in every piece.
  process.env.ISO_VERIFY_API_TOKEN = 'zz-env-secret-9876';
  assert.equal(redactActivityBounded(`${'w '.repeat(6_000)} zz-env-secret-9876 ${'q '.repeat(6_000)}`).includes('zz-env-secret-9876'), false);
  assert.equal(redactActivity('x zz-env-secret-9876 y').includes('zz-env-secret-9876'), false);
  {
    // Streaming row: env values are read once per row and still mask every line.
    let last = null;
    const live = createToolActivity('env-row', 'run_terminal', { command: 'x' }, (r) => { last = r; });
    for (let i = 0; i < 3_000; i += 1) live.output('stdout', `line ${i}\n`);
    live.output('stdout', 'token here zz-env-secret-9876 end\n');
    live.finish(JSON.stringify({ ok: true, exit_code: 0 }));
    assert.equal(last.output.includes('zz-env-secret-9876'), false);
    assert.ok(last.output.includes('line 2999'));
  }
  delete process.env.ISO_VERIFY_API_TOKEN;
  }
  {
    // B26: import keeps the newest part with the same cap and adds to an existing marker.
    const raw = `${'old '.repeat(100_000)}\n${'new '.repeat(60_000)}\nLAST`;
    const clipped = clipToolActivityOutput(raw, redactActivity);
    assert.equal(clipped.truncated, true);
    assert.ok(clipped.output.endsWith('LAST'));
    assert.ok(clipped.output.replace(markerRe, '').length <= LIMIT);
    const again = clipToolActivityOutput(`${clipped.output}${'more '.repeat(50_000)}`, redactActivity);
    assert.ok(droppedOf(again.output) > droppedOf(clipped.output));
    const small = clipToolActivityOutput('short output', redactActivity);
    assert.deepEqual(small, { output: 'short output', truncated: false });
  }
  pass('B19/B26 output cap: at/over cap, 60MB one line, 300k lines + stderr, PEM after cut, import tail');

  for (const tool of ['run_terminal', 'run_tests', 'run_diagnostics']) {
    const rows = [];
    let resolved = false;
    let seenBeforeExit = false;
    const task = executeAgentTool(temp, { id: tool, type: 'function', function: { name: tool,
      arguments: JSON.stringify({ command: "[Console]::Out.WriteLine('first-live'); Start-Sleep -Milliseconds 1300; [Console]::Error.WriteLine('stderr-live'); [Console]::Out.WriteLine('last-live'); exit 0" }) } }, {}, {
      onToolActivity: (row) => {
        rows.push(row);
        if (row.state === 'running' && row.output.includes('first-live') && !resolved) seenBeforeExit = true;
      },
    }).then((result) => { resolved = true; return result; });
    const result = await task;
    assert.equal(JSON.parse(result.output).ok, true, result.output);
    assert.ok(seenBeforeExit, `${tool}: output must arrive BEFORE completion`);
    assert.match(rows.at(-1).output, /stderr-live/);
    assert.match(rows.at(-1).output, /last-live/);
    assert.equal(rows.at(-1).state, 'success');
    pass(`${tool} real shell streams before exit`);
  }

  const controller = new AbortController();
  const cancelRows = [];
  await executeAgentTool(temp, { id: 'cancel', type: 'function', function: { name: 'run_terminal',
    arguments: JSON.stringify({ command: "[Console]::Out.WriteLine('ready'); Start-Sleep -Seconds 20" }) } }, {}, {
    signal: controller.signal,
    onToolActivity: (row) => { cancelRows.push(row); if (row.output.includes('ready')) controller.abort(); },
  });
  assert.equal(cancelRows.at(-1).state, 'cancelled');
  assert.equal(listActiveTerminalJobIds().length, 0);
  const timeout = await runTerminalCommandAsync(temp, 'Start-Sleep -Seconds 20', { timeoutMs: 250 });
  assert.equal(timeout.ok, false); assert.equal(timeout.exit_code, null); assert.match(timeout.stderr, /timed out/);
  const blocked = await runTerminalCommandAsync(temp, 'git push');
  assert.equal(blocked.ok, false);
  assert.match(blocked.stderr, /git push requires user approval for this exact command/);
  const forceBlocked = await runTerminalCommandAsync(temp, 'git push --force');
  assert.equal(forceBlocked.ok, false);
  assert.match(forceBlocked.stderr, /safety policy: git force push/);
  pass('cancel, timeout, cleanup, unchanged command policy');

  const failures = [];
  await executeAgentTool(temp, { id: 'fail', type: 'function', function: { name: 'run_terminal', arguments: '{"command":"exit 7"}' } }, {}, { onToolActivity: (row) => failures.push(row) });
  assert.equal(failures.at(-1).state, 'failed'); assert.equal(failures.at(-1).exitCode, 7);
  pass('real nonzero exit');

  writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "console.log(123)"' } }));
  const detected = await executeAgentTool(temp, { id: 'detected', type: 'function', function: { name: 'run_tests', arguments: '{}' } });
  assert.equal(JSON.parse(detected.output).ok, true, detected.output);
  assert.equal(JSON.parse(detected.output).detected.kind, 'npm');
  pass('auto-detected npm tests');

  const sessions = path.join(temp, 'sessions'); mkdirSync(sessions);
  const store = new SessionStore(sessions, temp);
  store.beginAssistantThought('one'); store.beginAssistantThought('two');
  for (let i = 0; i < 90; i++) store.appendToolActivity('one', { ...snapshots.at(-1), id: String(i) });
  store.appendToolActivity('two', { ...snapshots.at(-1), id: 'only-two' });
  appendAssistantReply(store, 'one', { content: 'done', model: 'fixture', mode: 'chat' });
  appendAssistantReply(store, 'two', { content: 'failed', model: 'fixture', mode: 'chat', application_notice: { kind: 'failure', title: 'test', message: 'test' } });
  const reloaded = new SessionStore(sessions, temp);
  assert.equal(reloaded.load('one').messages[0].tool_activity.length, 90);
  assert.equal(reloaded.load('one').messages[0].work_timeline.length, 90);
  assert.ok(reloaded.load('one').messages[0].tool_activity.every((row) => row.activityGroupId === 'model-tool-batch:test-one'));
  assert.equal(reloaded.load('two').messages[0].tool_activity[0].id, 'only-two');
  assert.equal(reloaded.load('one').messages[0].reasoning, undefined);
  store.beginAssistantThought('one');
  appendAssistantReply(store, 'one', { content: 'new', model: 'fixture', mode: 'chat' });
  assert.equal(store.load('one').messages.at(-1).tool_activity, undefined);
  pass('disk restore, session isolation, complete grouped activities, failure persistence, no next-turn leak');
  console.log(`\n${count} tool-activity checks passed`);
} finally {
  delete process.env.ACTIVITY_TEST_TOKEN;
  rmSync(temp, { recursive: true, force: true });
}
