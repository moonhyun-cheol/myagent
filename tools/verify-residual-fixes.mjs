// Residual defects after the redesign (B20, B24, B28, B35, B36, B43): each fix is checked on
// the built core. B33 (reviewer aliases) has no code change and is covered by verify-step-budget-review.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

const dist = (p) => new URL(`../core/dist/${p}`, import.meta.url);
const limits = await import(dist('runtime/limits-ledger.js'));
const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push(`PASS ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}: ${error instanceof Error ? error.stack : String(error)}`);
  }
};
const scratch = mkdtempSync(path.join(os.tmpdir(), 'verify-residual-'));

// B20: agent-run-meta is written through temp + rename, unchanged state is not rewritten,
// and an unreadable file is kept aside before it would be replaced.
await check('B20 run-meta atomic write / skip unchanged / keep corrupt file', async () => {
  const meta = await import(dist('agent/agent-run-meta.js'));
  const root = path.join(scratch, 'b20');
  const sid = 'sess-b20';
  const state = meta.loadAgentRunMeta(root, sid);
  state.mutatedPaths = ['a.txt'];
  meta.saveAgentRunMeta(root, sid, state);
  const fp = meta.agentRunMetaPath(root, sid);
  assert.ok(existsSync(fp));
  assert.deepEqual(meta.loadAgentRunMeta(root, sid).mutatedPaths, ['a.txt']);
  const dir = path.dirname(fp);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp file left');
  const before = statSync(fp).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  meta.saveAgentRunMeta(root, sid, meta.loadAgentRunMeta(root, sid));
  assert.equal(statSync(fp).mtimeMs, before, 'same state is not rewritten');
  const changed = meta.loadAgentRunMeta(root, sid);
  changed.mutatedPaths = ['b.txt', 'a.txt'];
  meta.saveAgentRunMeta(root, sid, changed);
  assert.deepEqual(meta.loadAgentRunMeta(root, sid).mutatedPaths, ['b.txt', 'a.txt']);
  // Outside change to the file is not hidden by the skip.
  writeFileSync(fp, JSON.stringify({ mutatedPaths: ['outside.txt'] }), 'utf8');
  meta.saveAgentRunMeta(root, sid, changed);
  assert.deepEqual(meta.loadAgentRunMeta(root, sid).mutatedPaths, ['b.txt', 'a.txt'], 'rewritten after an outside change');
  // Corrupt file: load returns an empty state and keeps a copy.
  writeFileSync(fp, '{"mutatedPaths": ["x.txt"', 'utf8');
  assert.deepEqual(meta.loadAgentRunMeta(root, sid).mutatedPaths, []);
  assert.equal(readFileSync(`${fp}.corrupt`, 'utf8'), '{"mutatedPaths": ["x.txt"');
});

// B24: MCP text results are limited (head + tail) with a visible warning; small results unchanged.
await check('B24 MCP text result limit', async () => {
  const mcp = await import(dist('agent/user-mcp.js'));
  const small = mcp.normalizeUserMcpResult({ content: [{ type: 'text', text: 'hello' }] });
  assert.equal(small.output, 'hello');
  const big = `START ${'가'.repeat(150_000)} END_MARK`;
  const out = mcp.normalizeUserMcpResult({ content: [{ type: 'text', text: big }] });
  const doc = JSON.parse(out.output);
  assert.equal(doc.ok, true);
  assert.equal(doc.truncated, true);
  assert.ok(doc.text.startsWith('START'), 'head kept');
  assert.ok(doc.text.endsWith('END_MARK'), 'tail kept');
  assert.ok(Buffer.byteLength(doc.text) <= limits.TOOL_LIMITS.userMcpResultTextBytes + 200);
  assert.match(doc.warnings[0], /바이트를 생략했습니다/);
  const err = JSON.parse(mcp.normalizeUserMcpResult({ isError: true, content: [{ type: 'text', text: big }] }).output);
  assert.equal(err.ok, false);
  assert.ok(Buffer.byteLength(err.error) <= limits.TOOL_LIMITS.userMcpResultTextBytes + 200);
  const src = readFileSync(new URL('../core/src/agent/user-mcp.ts', import.meta.url), 'utf8');
  assert.match(src, /let match = findIn\(await cachedToolList\(/, 'tool calls reuse the cached tool list');
  assert.match(src, /refresh: true/, 'unknown tool refreshes the list once');
});

// B28: a background process that inherited stdout no longer holds the result until the timeout.
await check('B28 terminal result does not wait for a held output pipe', async () => {
  if (process.platform !== 'win32') return;
  const term = await import(dist('agent/run-terminal.js'));
  const dir = path.join(scratch, 'b28');
  mkdirSync(dir, { recursive: true });
  const cmd = `cmd /c "start /b node -e setTimeout(function(){},12000)"; Write-Output 'MAIN_DONE'`;
  const t0 = Date.now();
  const res = await term.runTerminalCommandAsync(dir, cmd, { timeoutMs: 60_000, approvedCommand: cmd });
  const ms = Date.now() - t0;
  assert.ok(ms < 10_000, `returned after ${ms}ms`);
  assert.equal(res.ok, true, res.stderr);
  assert.equal(res.exit_code, 0);
  assert.equal(res.output_pipe_held, true);
  assert.match(res.stdout, /MAIN_DONE/);
  assert.match(res.stdout, /still holds the output/);
  const plain = await term.runTerminalCommandAsync(dir, "Write-Output 'PLAIN'", { timeoutMs: 30_000, approvedCommand: "Write-Output 'PLAIN'" });
  assert.equal(plain.ok, true);
  assert.equal(plain.output_pipe_held, undefined);
  assert.doesNotMatch(plain.stdout, /still holds the output/);
});

// B35: request bodies over the JSON body limit are refused with 413.
await check('B35 request body limit', async () => {
  const json = await import(dist('http/json.js'));
  const { handleApiError } = await import(dist('http/api-error-handler.js'));
  const fakeReq = (chunks, headers = {}) => Object.assign(Readable.from(chunks.map((c) => Buffer.from(c))), { headers });
  assert.equal(await json.readBody(fakeReq(['{"a":', '1}'])), '{"a":1}');
  await assert.rejects(json.readBody(fakeReq(['x'], { 'content-length': '999' }), 10), json.RequestBodyTooLargeError);
  await assert.rejects(json.readBody(fakeReq(['12345', '67890', 'abc']), 10), json.RequestBodyTooLargeError);
  assert.equal(limits.HTTP_LIMITS.jsonBodyMaxBytes, 32 * 1024 * 1024);
  // Real socket: an oversized streamed body gets a 413 answer.
  const server = http.createServer(async (req, res) => {
    try {
      const body = await json.readBody(req, 1024);
      json.sendJson(res, 200, { ok: true, n: body.length });
    } catch (e) {
      handleApiError(res, e);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const post = (body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    assert.equal((await post('{"x":1}')).status, 200);
    const big = await post(JSON.stringify({ x: 'y'.repeat(5000) }));
    assert.equal(big.status, 413);
    assert.equal(JSON.parse(big.text).error, 'REQUEST_BODY_TOO_LARGE');
  } finally {
    server.close();
  }
  const apiSrc = readFileSync(new URL('../core/src/api-server.ts', import.meta.url), 'utf8');
  assert.match(apiSrc, /declared > HTTP_LIMITS\.jsonBodyMaxBytes/, 'server refuses declared oversize before routes run');
});

// B36: audit events older than 14 days are deleted; the ship queue is not kept while shipping is off.
await check('B36 audit retention 14 days, no queue while shipping is off', async () => {
  const audit = await import(dist('agent/agent-audit-ledger.js'));
  assert.equal(limits.SESSION_LIMITS.auditRetentionDays, 14);
  const root = path.join(scratch, 'b36');
  const dir = path.join(root, 'data', 'audit');
  mkdirSync(dir, { recursive: true });
  const now = Date.parse('2026-12-09T00:00:00Z');
  const day = 86_400_000;
  const line = (ageDays, id) => JSON.stringify({ id, at: new Date(now - ageDays * day).toISOString(), type: 'run_start' });
  writeFileSync(path.join(dir, 'agent-ledger.jsonl'), [line(30, 'old1'), line(15, 'old2'), line(13, 'keep1'), line(1, 'keep2')].join('\n') + '\n');
  writeFileSync(path.join(dir, 'agent-ship-queue.jsonl'), line(30, 'q') + '\n');
  const r = audit.pruneAgentAuditLedger(root, { now });
  assert.equal(r.ledgerRemoved, 2);
  assert.equal(r.queueDeleted, true);
  const kept = readFileSync(path.join(dir, 'agent-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
  assert.deepEqual(kept, ['keep1', 'keep2']);
  assert.equal(existsSync(path.join(dir, 'agent-ship-queue.jsonl')), false);
  // Nothing expired → file untouched.
  assert.equal(audit.pruneAgentAuditLedger(root, { now }).ledgerRemoved, 0);
  // New events go to the ledger only.
  const fresh = path.join(scratch, 'b36-fresh');
  audit.appendAgentAuditEvent(fresh, { type: 'run_start', sessionId: 's' });
  assert.ok(existsSync(path.join(fresh, 'data', 'audit', 'agent-ledger.jsonl')));
  assert.equal(existsSync(path.join(fresh, 'data', 'audit', 'agent-ship-queue.jsonl')), false);
});

// B43: one review never waits past its whole budget, however many candidates hang.
await check('B43 step-budget review total limit', async () => {
  const m = await import(dist('agent/step-budget-review.js'));
  assert.equal(limits.RUN_LIMITS.stepBudgetReviewTotalMs, 150_000);
  const store = { resolveProvider: (_id, modelId) => ({ def: { name: 'OpenRouter' }, modelId, baseUrl: 'https://x', secret: { api_key: 'k' }, wireApi: 'chat_completions' }) };
  const called = [];
  const hang = ({ model, signal }) => new Promise((_resolve, reject) => {
    called.push(model);
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const facts = { userRequest: 'x', stepsUsed: 100, stepLimit: 100, extensionsGranted: 0, actions: [], mutatedPaths: [] };
  const t0 = Date.now();
  const r = await m.reviewStepBudget({ providerStore: store, cqrRoot: path.join(scratch, 'b43'), workingModelId: 'claude-opus-4', facts, complete: hang, totalTimeoutMs: 400 });
  const ms = Date.now() - t0;
  assert.ok(ms < 2_000, `review took ${ms}ms`);
  assert.equal(r.reviewer, 'unavailable');
  assert.equal(r.verdict, 'stop_ask_user');
  assert.match(r.reason, /검토 전체 시간 0초 초과|검토 전체 시간 \d+초 초과/);
  assert.equal(called.length, 1, 'later candidates are not started once the budget is spent');
  // A failing first candidate still falls through to the next within the budget.
  const seen = [];
  const r2 = await m.reviewStepBudget({
    providerStore: store, cqrRoot: path.join(scratch, 'b43'), workingModelId: 'claude-opus-4', facts, totalTimeoutMs: 5_000,
    complete: async ({ model }) => {
      seen.push(model);
      if (seen.length === 1) throw new Error('503');
      return { content: '{"decision":"continue","confidence":0.9,"reason":"ok","instruction":""}' };
    },
  });
  assert.equal(r2.verdict, 'continue');
  assert.equal(seen.length, 2);
  // User stop still wins over the budget.
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const r3 = await m.reviewStepBudget({ providerStore: store, cqrRoot: path.join(scratch, 'b43'), workingModelId: 'x', facts, complete: hang, totalTimeoutMs: 60_000, signal: ac.signal });
  assert.equal(r3.reviewer, 'unavailable');
  assert.doesNotMatch(r3.reason, /초과/);
});

// The B28 background process may still have its cwd inside scratch for a few seconds.
try { rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch { /* temp folder; best effort */ }
for (const line of results) console.log(line);
const failed = results.filter((l) => l.startsWith('FAIL'));
console.log(`verify-residual-fixes: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
