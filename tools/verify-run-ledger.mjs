#!/usr/bin/env node
/**
 * N3 — run ledger (B31, S5, intentional change 15 and 7).
 * - sessions.sqlite gains `runs` (one row per ChatRun) and `run_events` (append-only); user_version stays 2
 * - every ending is written exactly once in the same shape: completed / failed / stopped (user, deadline)
 *   and, after a process died mid-run, `interrupted` at the next start (a live owner is never touched)
 * - events: tool start/end with a structured outcome, cancel, retry, approval, budget decision, limit stop
 * - agent-level result (answer / continuation / agent-failure / refused / stopped) is kept apart from run state
 * - bounded: events per run capped, old runs pruned, session delete removes its runs
 * - a ledger error never changes the run's result
 * - routes: GET /sessions/:id/runs, GET /sessions/:id/runs/:runId (no transcript read)
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');
const dist = (file) => import(pathToFileURL(path.join(repo, 'core', 'dist', file)).href);
const results = [];
const check = async (id, name, fn) => {
  try { await fn(); results.push({ id, ok: true }); console.log(`ok   ${id} ${name}`); }
  catch (error) { results.push({ id, ok: false }); console.log(`FAIL ${id} ${name}: ${String(error?.message ?? error).split('\n')[0].slice(0, 240)}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The run deadline timer is unref'd; keep the loop alive while a test waits on it.
const keepAlive = setInterval(() => {}, 1000);

const { SessionStore } = await dist('sessions/session-store.js');
const runsMod = await dist('chat/chat-runs.js');
const { beginChatRun, executeChatRun, cancelChatRun, trackChatRunTool } = runsMod;
const ledger = await dist('runtime/limits-ledger.js');

const root = mkdtempSync(path.join(os.tmpdir(), 'run-ledger-'));
const sessionsDir = path.join(root, 'data', 'sessions');
const dbPath = path.join(sessionsDir, 'sessions.sqlite');
let store = new SessionStore(sessionsDir, root, undefined, undefined, { deferDailyBackup: true });
const sink = () => (typeof store.runLedgerSink === 'function' ? store.runLedgerSink() : null);
if (typeof runsMod.setRunLedgerSink === 'function') runsMod.setRunLedgerSink(sink());
const runRow = (sid, rid) => (typeof store.runRecord === 'function' ? store.runRecord(sid, rid) : null);
const db = () => new DatabaseSync(dbPath, { readOnly: true });
const ensure = (sid) => { store.ensure(sid); return sid; };

await check('R1', 'schema: runs + run_events tables, user_version stays 2', () => {
  const d = db();
  try {
    const tables = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(tables.includes('runs'), `tables: ${tables}`);
    assert.ok(tables.includes('run_events'));
    assert.equal(d.prepare('PRAGMA user_version').get().user_version, 2);
  } finally { d.close(); }
  assert.ok(ledger.SESSION_LIMITS.runEventsPerRun > 0, 'SESSION_LIMITS.runEventsPerRun missing');
  assert.ok(ledger.SESSION_LIMITS.runRetentionDays >= 30, 'SESSION_LIMITS.runRetentionDays missing');
});

await check('R2', 'completed run: one end row, result, tool events with structured outcome, approval', async () => {
  const sid = ensure('s-ok');
  const run = beginChatRun(sid, 'r-ok');
  const value = await executeChatRun(run, undefined, async () => {
    const end = trackChatRunTool('read_file');
    await sleep(5);
    end('ok');
    runsMod.recordChatRunEvent('approval', { tool: 'write_file', approved: true, by: 'user', wait_ms: 3 });
    runsMod.noteChatRunResult('answer');
    return 'value';
  }, () => {});
  assert.equal(value, 'value');
  const row = runRow(sid, 'r-ok');
  assert.ok(row, 'no run row');
  assert.equal(row.state, 'completed');
  assert.equal(row.result, 'answer');
  assert.ok(row.ended_at && row.started_at <= row.ended_at);
  assert.equal(row.kind, 'chat');
  assert.ok(Number.isFinite(row.elapsed_ms));
  const events = store.runEvents(sid, 'r-ok');
  assert.deepEqual(events.map((e) => e.type), ['tool_start', 'tool_end', 'approval']);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3]);
  assert.equal(events[1].data.tool, 'read_file');
  assert.equal(events[1].data.outcome, 'ok');
  assert.ok(events[1].data.ms >= 0);
  assert.equal(events[2].data.by, 'user');
});

await check('R3', 'failed run: state failed with a short error, written once', async () => {
  const sid = ensure('s-fail');
  const run = beginChatRun(sid, 'r-fail');
  await assert.rejects(executeChatRun(run, undefined, async () => { throw new Error('boom-provider'); }, () => {}));
  const row = runRow(sid, 'r-fail');
  assert.equal(row?.state, 'failed');
  assert.match(row.error ?? '', /boom-provider/);
  assert.ok((row.error ?? '').length <= 300);
});

await check('R4', 'user stop: stopped/user + cancel event', async () => {
  const sid = ensure('s-stop');
  const run = beginChatRun(sid, 'r-stop');
  const done = executeChatRun(run, undefined, (signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  }), () => {});
  await sleep(10);
  cancelChatRun(sid, 'r-stop');
  await done;
  const row = runRow(sid, 'r-stop');
  assert.equal(row?.state, 'stopped');
  assert.equal(row.stop_reason, 'user');
  const events = store.runEvents(sid, 'r-stop');
  assert.ok(events.some((e) => e.type === 'cancel' && e.data.reason === 'user'), JSON.stringify(events));
});

await check('R5', 'whole-task deadline: stopped/deadline', async () => {
  process.env.MY_AGENT_TASK_DEADLINE_MS = '120';
  process.env.MY_AGENT_TASK_DEADLINE_GRACE_MS = '0';
  const sid = ensure('s-deadline');
  try {
    const run = beginChatRun(sid, 'r-deadline');
    await executeChatRun(run, undefined, (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    }), () => {});
  } finally {
    delete process.env.MY_AGENT_TASK_DEADLINE_MS;
    delete process.env.MY_AGENT_TASK_DEADLINE_GRACE_MS;
  }
  const row = runRow(sid, 'r-deadline');
  assert.equal(row?.state, 'stopped');
  assert.equal(row.stop_reason, 'deadline');
  assert.ok(row.deadline_ms <= 200, `deadline_ms=${row.deadline_ms}`);
});

await check('R6', 'end is written exactly once (a late second end is ignored)', () => {
  const s = sink();
  s.endRun({ session_id: 's-ok', run_id: 'r-ok', ended_at: '2099-01-01T00:00:00.000Z', state: 'failed', body: {} });
  const row = runRow('s-ok', 'r-ok');
  assert.equal(row.state, 'completed');
  assert.notEqual(row.ended_at, '2099-01-01T00:00:00.000Z');
  const d = db();
  try { assert.equal(d.prepare("SELECT COUNT(*) n FROM runs WHERE run_id='r-ok'").get().n, 1); } finally { d.close(); }
});

await check('R7', 'process died mid-run: interrupted at next start; a live owner is left open', async () => {
  ensure('s-crash');
  const child = `
    const { pathToFileURL } = require('node:url');
    (async () => {
      const { SessionStore } = await import(pathToFileURL(${JSON.stringify(path.join(repo, 'core/dist/sessions/session-store.js'))}).href);
      const runs = await import(pathToFileURL(${JSON.stringify(path.join(repo, 'core/dist/chat/chat-runs.js'))}).href);
      const store = new SessionStore(${JSON.stringify(sessionsDir)}, ${JSON.stringify(root)}, undefined, undefined, { deferDailyBackup: true });
      runs.setRunLedgerSink(store.runLedgerSink());
      const run = runs.beginChatRun('s-crash', 'r-crash');
      runs.executeChatRun(run, undefined, () => { runs.trackChatRunTool('run_terminal'); return new Promise(() => {}); }, () => {});
      setTimeout(() => process.exit(0), 50);
    })();`;
  const out = spawnSync(process.execPath, ['-e', child], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(out.status, 0, out.stderr);
  const open = runRow('s-crash', 'r-crash');
  assert.ok(open && !open.ended_at, 'child run should be open before restart');
  // Our own live run must survive a second store start.
  const sid = ensure('s-live');
  const live = beginChatRun(sid, 'r-live');
  let release;
  const held = executeChatRun(live, undefined, () => new Promise((r) => { release = r; }), () => {});
  store = new SessionStore(sessionsDir, root, undefined, undefined, { deferDailyBackup: true });
  runsMod.setRunLedgerSink(sink());
  assert.equal(store.startupTimings().runs_recovered, 1);
  const row = runRow('s-crash', 'r-crash');
  assert.equal(row.state, 'interrupted');
  assert.equal(row.stop_reason, 'process_exit');
  const lastEvent = store.runEvents('s-crash', 'r-crash').at(-1);
  assert.equal(lastEvent?.type, 'tool_start');
  assert.equal(row.ended_at, lastEvent.at, 'ended_at = last known activity');
  assert.ok(row.recovered_at);
  assert.equal(runRow(sid, 'r-live').ended_at, null, 'live run was closed by recovery');
  release('x');
  await held;
  assert.equal(runRow(sid, 'r-live').state, 'completed');
});

await check('R8', 'events per run are capped; dropped count (total + per type) is kept on the end row', async () => {
  const cap = ledger.SESSION_LIMITS.runEventsPerRun;
  assert.equal(cap, 1000);
  const sid = ensure('s-cap');
  const run = beginChatRun(sid, 'r-cap');
  await executeChatRun(run, undefined, async () => {
    for (let i = 0; i < cap + 25; i++) runsMod.recordChatRunEvent('retry', { kind: 'provider' });
    for (let i = 0; i < 3; i++) runsMod.recordChatRunEvent('tool_start', { tool: 'read_file' });
  }, () => {});
  assert.equal(store.runEvents(sid, 'r-cap').length, cap);
  assert.equal(runRow(sid, 'r-cap').events_dropped, 28);
  assert.deepEqual(runRow(sid, 'r-cap').events_dropped_by_type, { retry: 25, tool_start: 3 });
});

await check('R9', 'a ledger error never changes the run result', async () => {
  const sid = ensure('s-sinkfail');
  runsMod.setRunLedgerSink({
    startRun() { throw new Error('disk full'); },
    appendEvent() { throw new Error('disk full'); },
    endRun() { throw new Error('disk full'); },
  });
  try {
    const run = beginChatRun(sid, 'r-sinkfail');
    const value = await executeChatRun(run, undefined, async () => {
      trackChatRunTool('read_file')('ok');
      return 42;
    }, () => {});
    assert.equal(value, 42);
  } finally { runsMod.setRunLedgerSink(sink()); }
});

await check('R10', 'retention prunes old runs; deleting a session removes its runs and events', () => {
  const old = new Date(Date.now() - (ledger.SESSION_LIMITS.runRetentionDays + 5) * 86_400_000).toISOString();
  const w = new DatabaseSync(dbPath);
  try {
    w.prepare(`INSERT INTO runs(session_id, run_id, kind, owner_pid, started_at, ended_at, state) VALUES ('s-ok','r-old','chat',1,?,?,'completed')`).run(old, old);
    w.prepare(`INSERT INTO run_events(session_id, run_id, seq, at, type) VALUES ('s-ok','r-old',1,?,'tool_start')`).run(old);
  } finally { w.close(); }
  store = new SessionStore(sessionsDir, root, undefined, undefined, { deferDailyBackup: true });
  runsMod.setRunLedgerSink(sink());
  assert.equal(runRow('s-ok', 'r-old'), null, 'old run not pruned');
  assert.equal(store.runEvents('s-ok', 'r-old').length, 0);
  assert.ok(runRow('s-ok', 'r-ok'), 'recent run pruned');
  assert.equal(store.delete('s-ok'), true);
  assert.equal(runRow('s-ok', 'r-ok'), null);
  assert.equal(store.runEvents('s-ok', 'r-ok').length, 0);
});

await check('R11', 'list: newest first, limit, no transcript read', () => {
  const rows = store.listRuns('s-stop', 10);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].run_id, 'r-stop');
  assert.equal(store.listRuns('missing-session', 10).length, 0);
});

await check('R12', 'wiring in source: api-server sink, step loop approval/budget/limit_stop, orchestrator results, tool outcome', () => {
  assert.match(read('core/src/api-server.ts'), /setRunLedgerSink\(sessionStore\.runLedgerSink\(\)\)/);
  const loop = read('core/src/agent/agent-run-step-loop.ts');
  assert.match(loop, /recordChatRunEvent\('approval'/);
  assert.match(loop, /recordChatRunEvent\('budget'/);
  assert.match(loop, /recordChatRunEvent\('limit_stop'/);
  const orch = read('core/src/chat/chat-orchestrator.ts');
  assert.doesNotMatch(orch, /diagnostic\.outcome =/);
  for (const r of ['answer', 'agent-failure', 'refused', 'stopped']) assert.match(orch, new RegExp(`noteChatRunResult\\([^)]*'${r}'`));
  assert.match(orch, /decidedBy: 'user'/);
  assert.match(orch, /decidedBy: 'reviewer'/);
  assert.match(read('core/src/agent/agent-tool-execute.ts'), /classifyAgentToolOutcome/);
});

// End to end: a real Workspace Agent turn over /chat/stream with a mock model (tool call → answer),
// a persistent provider failure, and the two read routes.
await check('R13', 'end to end: agent turn rows + GET /sessions/:id/runs routes', async () => {
  const { ProjectStore } = await dist('projects/project-store.js');
  const { AttachmentService } = await dist('attachments/attachment-service.js');
  const { ModelRegistry } = await dist('models/model-registry.js');
  const { ProviderStore } = await dist('providers/provider-store.js');
  const { ChatOrchestrator } = await dist('chat/chat-orchestrator.js');
  const { dispatchApiRequest } = await dist('routes/dispatch.js');
  const data = path.join(root, 'data');
  const vault = path.join(data, 'vault');
  const config = path.join(data, 'user-overrides.json');
  const workspace = path.join(root, 'workspace');
  for (const p of [vault, workspace, path.join(root, 'local')]) mkdirSync(p, { recursive: true });
  process.env.MY_AGENT_ROOT = root;
  process.env.LOCALAPPDATA = path.join(root, 'local');
  process.env.MY_AGENT_EMBEDDINGS = 'off';
  process.env.MY_AGENT_PROVIDER_RETRIES = '0';
  process.env.MY_AGENT_TOOL_PLANE_INFRA_RETRIES = '0';
  writeFileSync(path.join(workspace, 'fixture.ts'), 'export const ledgerAnchor = 1;\n');
  writeFileSync(config, JSON.stringify({ dev_workspace_root: workspace }));
  const providers = new ProviderStore(path.join(vault, 'provider-keys.json'), root);
  const projects = new ProjectStore(path.join(data, 'projects'), root);
  const app = new ChatOrchestrator(root, new AttachmentService(path.join(data, 'attachments'), root, 1024),
    new ModelRegistry(path.join(data, 'models'), root), providers, store, projects, config, data, vault,
    path.join(data, 'research'), path.join(data, 'images'));
  let kind = 'ok';
  let calls = 0;
  const mock = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls += 1;
    if (kind === 'fail') { res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'ledger mock bad request' } })); return; }
    const tool = calls === 1 ? { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function',
      function: { name: 'search_files', arguments: JSON.stringify({ query: 'ledgerAnchor' }) } }] } : null;
    const message = tool ?? { role: 'assistant', content: 'LEDGER-ANSWER' };
    const reply = { id: 'm', model: 'ledger-model', choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', delta: message }],
      usage: { prompt_tokens: 10, completion_tokens: 2 } };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
  });
  const ctx = { cqrRoot: root, dataDir: data, paths: { dataDir: data, vaultDir: vault }, orchestrator: app, sessionStore: store,
    projectStore: projects, providerStore: providers, userConfigPath: config, getOverrides: () => ({}),
    license: { assertWritable() {}, assertFeature() {} } };
  const api = createServer(async (req, res) => {
    try { await dispatchApiRequest(ctx, req, res, new URL(req.url, 'http://127.0.0.1'), req.method); }
    catch (error) { if (!res.headersSent) res.writeHead(500); if (!res.writableEnded) res.end(String(error)); }
  });
  const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`)));
  const mockBase = await listen(mock);
  const apiBase = await listen(api);
  process.env.CQR_API_PORT = new URL(apiBase).port;
  try {
    const provider = providers.createUserProvider({ name: 'Ledger Mock', base_url: `${mockBase}/v1`, model_id: 'ledger-model',
      api_key: 'sk-ledger', compatibility: 'openai' }).find((p) => p.user_defined);
    providers.saveKey(provider.id, 'sk-ledger', { base_url: `${mockBase}/v1`, model_id: 'ledger-model', tool_protocol: 'native' });
    const turn = async (sid, runId) => {
      store.ensure(sid);
      store.setScopeSettings(sid, { allowed_paths: [workspace] });
      const r = await fetch(`${apiBase}/chat/stream`, { method: 'POST', signal: AbortSignal.timeout(30_000),
        headers: { 'Content-Type': 'application/json', 'x-cqr-session': sid },
        body: JSON.stringify({ runId, message: 'fixture.ts에서 ledgerAnchor 찾아줘', mode: 'web_dev',
          model: `provider:${provider.id}@ledger-model`, execution_policy: { workspace_behavior: 'agent', approval: 'ask' } }) });
      return r.text();
    };
    const body = await turn('e2e', 'run-e2e-ok');
    const row = runRow('e2e', 'run-e2e-ok');
    assert.equal(row?.state, 'completed', body.slice(0, 400));
    assert.equal(row.result, 'answer');
    assert.ok(row.steps >= 2, `steps=${row.steps}`);
    const events = store.runEvents('e2e', 'run-e2e-ok');
    assert.ok(events.some((e) => e.type === 'tool_end' && e.data.tool === 'search_files' && e.data.outcome === 'ok'), JSON.stringify(events));
    // N6: one size row per model request, numbered in order, sections measured.
    const prompts = events.filter((e) => e.type === 'prompt');
    assert.ok(prompts.length >= 2, `prompt events=${prompts.length}`);
    assert.deepEqual(prompts.map((e) => e.data.n), prompts.map((_, i) => i + 1));
    assert.ok(prompts.every((e) => e.data.system > 0 && e.data.user > 0 && e.data.total >= e.data.system + e.data.user));
    assert.ok(prompts[0].data.tools > 0, 'native tool schemas are counted');
    assert.ok(prompts.at(-1).data.run > 0, 'the second request carries the tool call and result');
    kind = 'fail';
    await turn('e2e', 'run-e2e-fail');
    const failRow = runRow('e2e', 'run-e2e-fail');
    assert.equal(failRow?.state, 'completed', 'agent failure is handled inside the run');
    assert.equal(failRow.result, 'agent-failure');
    const list = await fetch(`${apiBase}/sessions/e2e/runs?limit=5`);
    assert.equal(list.status, 200);
    const lj = await list.json();
    assert.deepEqual(lj.runs.map((r) => r.run_id), ['run-e2e-fail', 'run-e2e-ok']);
    const one = await fetch(`${apiBase}/sessions/e2e/runs/run-e2e-ok`);
    assert.equal(one.status, 200);
    const oj = await one.json();
    assert.equal(oj.run.run_id, 'run-e2e-ok');
    assert.ok(Array.isArray(oj.events) && oj.events.length >= 2);
    assert.doesNotMatch(JSON.stringify(oj), /sk-ledger|ledgerAnchor|LEDGER-ANSWER/, 'ledger must not carry content or secrets');
    assert.equal((await fetch(`${apiBase}/sessions/e2e/runs/nope`)).status, 404);
  } finally {
    await new Promise((r) => api.close(r));
    await new Promise((r) => mock.close(r));
  }
});

try { rmSync(root, { recursive: true, force: true }); } catch { /* SQLite handles may remain on Windows */ }
clearInterval(keepAlive);
const failed = results.filter((r) => !r.ok);
console.log(`run-ledger: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
