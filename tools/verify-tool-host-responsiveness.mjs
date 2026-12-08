#!/usr/bin/env node
// Redesign step 4: a running tool must not freeze the local service.
// Measures, while a slow tool runs through executeAgentTool:
//   - max_gap_ms: longest pause of a 10ms timer (event-loop block; sync tools freeze it)
//   - cancel_ms:  time from abort to the tool call settling (sync tools cannot be stopped)
// Cases: git_diff (slow external diff), search_files fallback walk (ripgrep hidden).
// Usage: node tools/verify-tool-host-responsiveness.mjs [--baseline]   (after core tsc)
//   --baseline  only print the numbers (records the pre-change state); no assertions.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseline = process.argv.includes('--baseline');
const childMode = process.argv.includes('--child-search');
const MAX_GAP_MS = 300;
const MAX_CANCEL_MS = 1_500;

const { executeAgentTool } = await import(new URL('../core/dist/agent/agent-tool-execute.js', import.meta.url).href);

function call(name, args) {
  return { id: `t_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/** Run one tool call while sampling the event loop; optionally abort after `abortAfterMs`. */
async function measure(ws, name, args, abortAfterMs) {
  const ac = new AbortController();
  let last = Date.now();
  let maxGap = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 10);
  let abortedAt = 0;
  const abortTimer = abortAfterMs == null ? null : setTimeout(() => { abortedAt = Date.now(); ac.abort(); }, abortAfterMs);
  const started = Date.now();
  let output = '';
  let error = null;
  try {
    const r = await executeAgentTool(ws, call(name, args), {}, { signal: ac.signal });
    output = r.output;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const settled = Date.now();
  clearInterval(timer);
  if (abortTimer) clearTimeout(abortTimer);
  maxGap = Math.max(maxGap, settled - last);
  return {
    total_ms: settled - started,
    max_gap_ms: maxGap,
    cancel_ms: abortAfterMs == null ? null : abortedAt ? settled - abortedAt : settled - started,
    abort_fired_during_call: abortAfterMs == null ? null : abortedAt > 0 && abortedAt <= settled,
    output_head: String(output).slice(0, 160),
    error,
  };
}

function report(label, r) {
  console.log(`${baseline ? 'BASELINE' : 'MEASURE'} ${label} ${JSON.stringify(r)}`);
}

const lab = path.join(root, 'data', '_skill_tool_lab');
mkdirSync(lab, { recursive: true });

if (childMode) {
  // Search fallback walk: ripgrep is hidden from PATH by the parent.
  const ws = mkdtempSync(path.join(lab, 'responsive-search-'));
  try {
    for (let d = 0; d < 40; d++) {
      const dir = path.join(ws, `d${d}`);
      mkdirSync(dir);
      for (let f = 0; f < 100; f++) {
        const lines = Array.from({ length: 80 }, (_, i) => `const v_${d}_${f}_${i} = ${i}; // filler text`);
        writeFileSync(path.join(dir, `f${f}.ts`), lines.join('\n'));
      }
    }
    // Regex search for a pattern that never matches walks every file.
    const args = { query: 'never_matching_[0-9]{9}_zz', path: '.', regex: true };
    const plain = await measure(ws, 'search_files', args);
    report('search_files.walk', plain);
    const cancelled = await measure(ws, 'search_files', args, 50);
    report('search_files.walk.cancel', cancelled);
    if (!baseline) {
      assert.ok(plain.max_gap_ms < MAX_GAP_MS, `search walk blocked the event loop for ${plain.max_gap_ms}ms`);
      assert.ok(cancelled.abort_fired_during_call, 'abort timer never ran while the walk was in progress');
      assert.ok(cancelled.cancel_ms < MAX_CANCEL_MS, `search cancel took ${cancelled.cancel_ms}ms`);
      console.log('PASS search_files fallback walk stays responsive and stops on abort');
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
  process.exit(0);
}

// ---- git_diff with a slow external diff driver ----
const ws = mkdtempSync(path.join(lab, 'responsive-git-'));
const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: ws, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
};
try {
  git('init', '-q');
  writeFileSync(path.join(ws, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'a');
  writeFileSync(path.join(ws, 'a.txt'), 'two\n');
  // git runs GIT_EXTERNAL_DIFF through its shell; ';:' swallows the appended file arguments.
  process.env.GIT_EXTERNAL_DIFF = 'sleep 2;:';
  const plain = await measure(ws, 'git_diff', {});
  report('git_diff.slow', plain);
  const cancelled = await measure(ws, 'git_diff', {}, 300);
  report('git_diff.slow.cancel', cancelled);
  delete process.env.GIT_EXTERNAL_DIFF;
  const fast = await measure(ws, 'git_status', {});
  report('git_status', fast);
  if (!baseline) {
    assert.ok(plain.total_ms >= 1_800, `slow diff driver did not run (${plain.total_ms}ms)`);
    assert.ok(plain.max_gap_ms < MAX_GAP_MS, `git_diff blocked the event loop for ${plain.max_gap_ms}ms`);
    assert.ok(cancelled.abort_fired_during_call, 'abort timer never ran while git_diff was in progress');
    assert.ok(cancelled.cancel_ms < MAX_CANCEL_MS, `git_diff cancel took ${cancelled.cancel_ms}ms`);
    assert.match(fast.output_head, /"branch"/, 'git_status output shape changed');
    console.log('PASS git_diff stays responsive and stops on abort');
  }
} finally {
  delete process.env.GIT_EXTERNAL_DIFF;
  rmSync(ws, { recursive: true, force: true });
}

// ---- step 4-4: remote MCP call that never answers returns "stopped" right away ----
if (!baseline) {
  const http = await import('node:http');
  const hung = http.createServer(() => { /* never respond */ });
  await new Promise((resolve) => hung.listen(0, '127.0.0.1', resolve));
  const cqrRoot = mkdtempSync(path.join(lab, 'responsive-mcp-'));
  try {
    mkdirSync(path.join(cqrRoot, 'data', 'config'), { recursive: true });
    writeFileSync(path.join(cqrRoot, 'data', 'config', 'user-mcp-servers.json'), JSON.stringify({
      servers: [{ id: 'hang', url: `http://127.0.0.1:${hung.address().port}/mcp`, enabled: true }],
    }));
    const ac = new AbortController();
    let abortedAt = 0;
    setTimeout(() => { abortedAt = Date.now(); ac.abort(); }, 300);
    const started = Date.now();
    const r = await executeAgentTool(cqrRoot, call('mcp_hang_ping', {}), {}, { signal: ac.signal, cqrRoot });
    const settled = Date.now();
    const result = { total_ms: settled - started, cancel_ms: abortedAt ? settled - abortedAt : null, output_head: r.output.slice(0, 160) };
    report('mcp.hang.cancel', result);
    assert.ok(abortedAt > 0, 'abort timer never ran while the MCP call was pending');
    assert.ok(result.cancel_ms < MAX_CANCEL_MS, `MCP stop took ${result.cancel_ms}ms`);
    const parsed = JSON.parse(r.output);
    assert.equal(parsed.reason, 'chat_stopped');
    assert.equal(parsed.termination_unconfirmed, true);
    console.log('PASS mcp tool returns stopped immediately on abort');
  } finally {
    hung.closeAllConnections?.();
    hung.close();
    rmSync(cqrRoot, { recursive: true, force: true });
  }
}

// ---- step 4-4: market pipeline process is killed on chat stop ----
if (!baseline) {
  const { runMarketPipeline } = await import(new URL('../core/dist/skills/market-pipeline-runner.js', import.meta.url).href);
  const orgRoot = mkdtempSync(path.join(lab, 'responsive-market-'));
  try {
    const entry = path.join(orgRoot, 'slow-entry.mjs');
    writeFileSync(entry, 'setTimeout(() => {}, 20000);\n');
    const ac = new AbortController();
    let abortedAt = 0;
    setTimeout(() => { abortedAt = Date.now(); ac.abort(); }, 300);
    let errName = '';
    try {
      await runMarketPipeline({
        cqrRoot: orgRoot, phase: 'research', brief: 'ski pants', signal: ac.signal,
        capabilityOverride: { org_root: orgRoot, pipeline_entry: entry, python: process.execPath },
        readReportOverride: () => null, readPackOverride: () => null,
      });
    } catch (e) {
      errName = e?.name ?? String(e);
    }
    const cancelMs = Date.now() - abortedAt;
    report('market.pipeline.cancel', { cancel_ms: cancelMs, error: errName });
    assert.ok(abortedAt > 0, 'abort timer never ran while the pipeline was running');
    assert.equal(errName, 'AbortError');
    assert.ok(cancelMs < MAX_CANCEL_MS, `market pipeline stop took ${cancelMs}ms`);
    console.log('PASS market pipeline stops on abort');
  } finally {
    rmSync(orgRoot, { recursive: true, force: true });
  }
}

// ---- search fallback in a child process (ripgrep hidden) ----
const sep = process.platform === 'win32' ? ';' : ':';
const rgName = process.platform === 'win32' ? 'rg.exe' : 'rg';
const env = { ...process.env };
env.PATH = (env.PATH ?? env.Path ?? '').split(sep).filter((d) => d && !existsSync(path.join(d, rgName))).join(sep);
if (env.Path !== undefined) env.Path = env.PATH;
const childArgs = [fileURLToPath(import.meta.url), '--child-search', ...(baseline ? ['--baseline'] : [])];
const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, childArgs, { env, stdio: 'inherit', windowsHide: true });
  child.on('close', (c) => resolve(c ?? 1));
});
assert.equal(code, 0, 'search child failed');
console.log(baseline ? 'BASELINE recorded' : 'PASS verify-tool-host-responsiveness');
