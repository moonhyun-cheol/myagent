#!/usr/bin/env node
/**
 * N7 — run lifetime detached from the screen connection (decision 28) and agent text streaming
 * (decision 19, B32).
 * - closing the /chat/stream connection (reload, transport loss) no longer stops the run; it ends
 *   normally and its reply is saved. The ledger records `stream` detached.
 * - a reopened view sees the run: GET /sessions/:id active_run carries the live draft (streamed
 *   text), the last status, the run clock and a pending approval card that can still be answered.
 * - /system/runs/active lists the live runs with their ids (a reloaded UI re-adopts them).
 * - agent model text is forwarded while it streams (`token`); a new step's text replaces the
 *   previous step's (`reset`), the final answer still arrives as `content_replace`.
 * - a stopped run keeps the text received so far.
 * - both wire APIs in use stream: Chat Completions and Responses.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');
const dist = (file) => import(pathToFileURL(path.join(repo, 'core', 'dist', file)).href);
const results = [];
const check = async (id, name, fn) => {
  try { await fn(); results.push({ id, ok: true }); console.log(`ok   ${id} ${name}`); }
  catch (error) { results.push({ id, ok: false }); console.log(`FAIL ${id} ${name}: ${String(error?.message ?? error).split('\n')[0].slice(0, 300)}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keepAlive = setInterval(() => {}, 1000);
const waitFor = async (what, fn, timeoutMs = 15_000) => {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(50);
  }
};

const root = mkdtempSync(path.join(os.tmpdir(), 'run-detach-'));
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
writeFileSync(path.join(workspace, 'fixture.ts'), 'export const detachAnchor = 1;\n');
writeFileSync(config, JSON.stringify({ dev_workspace_root: workspace }));

const { SessionStore } = await dist('sessions/session-store.js');
const runsMod = await dist('chat/chat-runs.js');
const { ProjectStore } = await dist('projects/project-store.js');
const { AttachmentService } = await dist('attachments/attachment-service.js');
const { ModelRegistry } = await dist('models/model-registry.js');
const { ProviderStore } = await dist('providers/provider-store.js');
const { ChatOrchestrator } = await dist('chat/chat-orchestrator.js');
const { dispatchApiRequest } = await dist('routes/dispatch.js');

const store = new SessionStore(path.join(data, 'sessions'), root, undefined, undefined, { deferDailyBackup: true });
if (typeof runsMod.setRunLedgerSink === 'function') runsMod.setRunLedgerSink(store.runLedgerSink());
const providers = new ProviderStore(path.join(vault, 'provider-keys.json'), root);
const projects = new ProjectStore(path.join(data, 'projects'), root);
const app = new ChatOrchestrator(root, new AttachmentService(path.join(data, 'attachments'), root, 1024),
  new ModelRegistry(path.join(data, 'models'), root), providers, store, projects, config, data, vault,
  path.join(data, 'research'), path.join(data, 'images'));

// ── Mock model: a queue of scripted steps; each request takes the next one. A step streams its
// text chunks (optionally waiting on a gate after chunk `gateAfter`) and may end with one tool call.
const script = [];
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const chatFrame = (delta, finish) => `data: ${JSON.stringify({ id: 'm', model: 'detach-model',
  choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;
const respFrame = (event) => `data: ${JSON.stringify(event)}\n\n`;
const mock = createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  const step = script.shift() ?? { chunks: ['(script empty)'] };
  const responses = new URL(req.url, 'http://x').pathname.endsWith('/responses');
  let closed = false;
  res.on('close', () => { closed = true; step.gate?.open(); });
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunks = step.chunks ?? [];
  for (let i = 0; i < chunks.length; i += 1) {
    if (closed) return;
    res.write(responses ? respFrame({ type: 'response.output_text.delta', delta: chunks[i] }) : chatFrame({ role: 'assistant', content: chunks[i] }));
    if (step.gate && step.gateAfter === i) await step.gate.p;
    else if (step.delayMs) await sleep(step.delayMs);
  }
  if (closed) return;
  const text = chunks.join('');
  if (responses) {
    const output = [
      ...(text ? [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text }] }] : []),
      ...(step.tool ? [{ type: 'function_call', id: 'fc_1', call_id: step.tool.id, name: step.tool.name, arguments: JSON.stringify(step.tool.args) }] : []),
    ];
    if (step.tool) res.write(respFrame({ type: 'response.output_item.done', output_index: output.length - 1, item: output.at(-1) }));
    res.end(respFrame({ type: 'response.completed', response: { id: `resp_${Date.now()}`, model: 'detach-model', status: 'completed', output,
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }));
    return;
  }
  if (step.tool) {
    res.write(chatFrame({ tool_calls: [{ index: 0, id: step.tool.id, type: 'function',
      function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] }));
  }
  res.write(`data: ${JSON.stringify({ id: 'm', model: 'detach-model', choices: [{ index: 0, delta: {}, finish_reason: step.tool ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`);
  res.end('data: [DONE]\n\n');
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

const chatProvider = providers.createUserProvider({ name: 'Detach Chat', base_url: `${mockBase}/v1`, model_id: 'detach-model',
  api_key: 'sk-detach', compatibility: 'openai' }).find((p) => p.user_defined && p.name === 'Detach Chat');
providers.saveKey(chatProvider.id, 'sk-detach', { base_url: `${mockBase}/v1`, model_id: 'detach-model', tool_protocol: 'native' });
const respProvider = providers.createUserProvider({ name: 'Detach Responses', base_url: `${mockBase}/v1`, model_id: 'detach-model',
  api_key: 'sk-detach', compatibility: 'openai' }).find((p) => p.user_defined && p.name === 'Detach Responses');
providers.saveKey(respProvider.id, 'sk-detach', { base_url: `${mockBase}/v1`, model_id: 'detach-model', wire_api: 'responses', tool_protocol: 'native' });

/** Start one turn and read its SSE events in the background. */
const startTurn = (sid, runId, provider, message = 'fixture.ts에서 detachAnchor 찾아줘') => {
  store.ensure(sid);
  store.setScopeSettings(sid, { allowed_paths: [workspace] });
  const ctl = new AbortController();
  const events = [];
  const done = (async () => {
    try {
      const r = await fetch(`${apiBase}/chat/stream`, { method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', 'x-cqr-session': sid },
        body: JSON.stringify({ runId, message, mode: 'web_dev', model: `provider:${provider.id}@detach-model`,
          execution_policy: { workspace_behavior: 'agent', approval: 'ask' } }) });
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const block of parts) {
          const line = block.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          try { events.push({ at: Date.now(), ...JSON.parse(line.slice(5).trim()) }); } catch { /* skip */ }
        }
      }
    } catch { /* aborted by the test = the screen went away */ }
  })();
  return { events, abort: () => ctl.abort(), done };
};
const session = async (sid) => (await fetch(`${apiBase}/sessions/${sid}`)).json();
const runEnded = (sid) => waitFor('run end', async () => !(await session(sid)).active_run, 20_000);
const lastAssistant = (sid) => [...(store.load(sid)?.messages ?? [])].reverse().find((m) => m.role === 'assistant');
const ledgerEvents = (sid, rid) => (typeof store.runEvents === 'function' ? store.runEvents(sid, rid) : []);

try {
  await check('D1', 'closing the stream does not stop the run; the reply is saved (Chat Completions)', async () => {
    const g = gate();
    script.push(
      { chunks: ['검색하겠습니다.'], tool: { id: 'c1', name: 'search_files', args: { query: 'detachAnchor' } } },
      { chunks: ['최종 ', 'DETACH-ANSWER'], gateAfter: 0, gate: g },
    );
    const t = startTurn('d1', 'run-d1', chatProvider);
    await waitFor('step-2 text', () => t.events.find((e) => e.type === 'token' && e.text === '최종 '));
    t.abort();
    await t.done;
    await sleep(300);
    const live = await session('d1');
    assert.equal(live.active_run?.run_id, 'run-d1', 'run must still be active after the screen left');
    // D7 checks the reopened view's data below; release the model now.
    globalThis.__d1Live = live;
    globalThis.__d1Active = await (await fetch(`${apiBase}/system/runs/active`)).json();
    g.open();
    await runEnded('d1');
    const reply = lastAssistant('d1');
    assert.match(reply?.content ?? '', /DETACH-ANSWER/, `saved reply: ${JSON.stringify(reply?.content)}`);
    assert.notEqual(reply.status, 'stopped');
    const row = store.runRecord('d1', 'run-d1');
    assert.equal(row?.state, 'completed');
    assert.equal(row.result, 'answer');
    assert.ok(ledgerEvents('d1', 'run-d1').some((e) => e.type === 'stream' && e.data?.state === 'detached'), 'ledger stream detached event');
  });

  await check('D2', 'reopened view: active_run has the streamed draft text, status and run clock', async () => {
    const live = globalThis.__d1Live;
    assert.ok(live?.active_run, 'no active run captured');
    assert.equal(live.active_run.draft?.content, '최종 ', `draft: ${JSON.stringify(live.active_run.draft?.content)}`);
    assert.ok(typeof live.active_run.status === 'string' && live.active_run.status.length > 0, 'status text');
    assert.ok(Number.isFinite(live.active_run.started_at) && live.active_run.deadline_at > live.active_run.started_at, 'run clock');
  });

  await check('D3', '/system/runs/active lists live runs with ids', async () => {
    const body = globalThis.__d1Active;
    assert.ok(Array.isArray(body?.runs), JSON.stringify(body));
    assert.ok(body.runs.some((r) => r.session_id === 'd1' && r.run_id === 'run-d1' && r.kind === 'chat'));
    assert.ok(body.count >= 1 && Array.isArray(body.sessions), 'existing fields stay');
  });

  await check('D4', 'agent text streams: tokens before done, step reset, final content_replace', async () => {
    script.push(
      { chunks: ['STEP-ONE'], tool: { id: 'c2', name: 'search_files', args: { query: 'detachAnchor' } } },
      { chunks: ['ANS-', 'WER'], delayMs: 400 },
    );
    const t = startTurn('d4', 'run-d4', chatProvider);
    await t.done;
    const tokens = t.events.filter((e) => e.type === 'token');
    assert.ok(tokens.some((e) => e.text === 'STEP-ONE'), `tokens: ${JSON.stringify(tokens.map((e) => e.text))}`);
    const first2 = tokens.find((e) => e.text === 'ANS-');
    const second2 = tokens.find((e) => e.text === 'WER');
    assert.ok(first2 && second2, 'step-2 chunks forwarded');
    assert.equal(first2.reset, true, 'a new step replaces the previous step text');
    assert.ok(!tokens.find((e) => e.text === 'STEP-ONE').reset, 'first text of the run is not a reset');
    assert.ok(second2.at - first2.at >= 250, `forwarded while streaming (gap ${second2.at - first2.at}ms)`);
    const replace = t.events.filter((e) => e.type === 'content_replace').at(-1);
    assert.equal(replace?.text?.trim(), 'ANS-WER');
    const done = t.events.findIndex((e) => e.type === 'done');
    assert.ok(done > t.events.indexOf(second2), 'tokens arrive before done');
  });

  await check('D5', 'approval card survives a reload and can be answered from the reopened view', async () => {
    script.push(
      { chunks: ['명령을 실행하겠습니다.'], tool: { id: 'c3', name: 'run_terminal', args: { command: 'echo detach-approval', confirm: true } } },
      { chunks: ['APPROVAL-DONE'] },
    );
    const t = startTurn('d5', 'run-d5', chatProvider);
    const card = await waitFor('approval card', () => t.events.find((e) => e.type === 'tool_approval'));
    t.abort();
    await t.done;
    await sleep(200);
    const live = await session('d5');
    const pending = live.active_run?.pending_approval;
    assert.equal(pending?.id, card.id, `pending: ${JSON.stringify(live.active_run)}`);
    assert.equal(pending.tool, 'run_terminal');
    assert.ok(pending.expires_at > Date.now(), 'expiry time');
    assert.ok(typeof pending.summary === 'string' && pending.summary.length > 0);
    const ack = await fetch(`${apiBase}/chat/tool-approval`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: card.id, approved: false }) });
    assert.equal(ack.status, 200);
    await runEnded('d5');
    assert.match(lastAssistant('d5')?.content ?? '', /APPROVAL-DONE/);
    const approval = ledgerEvents('d5', 'run-d5').find((e) => e.type === 'approval');
    assert.equal(approval?.data?.by, 'user');
    assert.equal(approval?.data?.approved, false);
  });

  await check('D6', 'a stopped run keeps the text received so far', async () => {
    const g = gate();
    script.push({ chunks: ['STOP-PARTIAL ', 'never'], gateAfter: 0, gate: g });
    const t = startTurn('d6', 'run-d6', chatProvider);
    await waitFor('partial text', () => t.events.find((e) => e.type === 'token' && e.text === 'STOP-PARTIAL '));
    const cancel = await fetch(`${apiBase}/chat/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cqr-session': 'd6' },
      body: JSON.stringify({ runId: 'run-d6' }) });
    assert.equal(cancel.status, 200);
    await t.done;
    await runEnded('d6');
    g.open();
    const reply = lastAssistant('d6');
    assert.equal(reply?.status, 'stopped');
    assert.match(reply.content, /STOP-PARTIAL/, `saved: ${JSON.stringify(reply.content)}`);
    assert.ok(t.events.some((e) => e.type === 'stopped'), `stream ends with stopped: ${t.events.map((e) => e.type).slice(-6).join(',')}`);
  });

  await check('D7', 'Responses wire: text streams and a detached run completes', async () => {
    const g = gate();
    script.push(
      { chunks: ['찾아보겠습니다.'], tool: { id: 'c4', name: 'search_files', args: { query: 'detachAnchor' } } },
      { chunks: ['RESP-', 'ANSWER'], gateAfter: 0, gate: g },
    );
    const t = startTurn('d7', 'run-d7', respProvider);
    await waitFor('responses token', () => t.events.find((e) => e.type === 'token' && e.text === 'RESP-'));
    assert.ok(t.events.some((e) => e.type === 'token' && e.text === '찾아보겠습니다.'), 'step-1 text streamed');
    t.abort();
    await t.done;
    await sleep(200);
    assert.equal((await session('d7')).active_run?.run_id, 'run-d7');
    g.open();
    await runEnded('d7');
    assert.match(lastAssistant('d7')?.content ?? '', /RESP-ANSWER/);
    assert.equal(store.runRecord('d7', 'run-d7')?.state, 'completed');
  });

  await check('D8', 'UI: reset tokens, transport loss adopts the run instead of cancelling, reload re-adopts runs', () => {
    const client = read('ui/workspace/src/api/myAgentClient.ts');
    const storeSrc = read('ui/workspace/src/store/workspaceStore.ts');
    assert.match(client, /onToken\?\.\(evt\.text,\s*evt\.reset === true\)/, 'streamChat passes reset');
    assert.match(client, /pending_approval\?:/, 'SessionActiveRun.pending_approval');
    assert.match(client, /export async function fetchActiveChatRuns/, 'active runs fetch');
    assert.match(storeSrc, /adoptDetachedRun\(sid, job/, 'transport loss adopts the run');
    assert.match(storeSrc, /answerDetachedApproval/, 'detached view answers the approval card');
    assert.match(storeSrc, /fetchActiveChatRuns\(\)/, 'startup re-adopts live runs');
  });
} finally {
  api.closeAllConnections?.();
  mock.closeAllConnections?.();
  await new Promise((r) => api.close(r));
  await new Promise((r) => mock.close(r));
}

try { rmSync(root, { recursive: true, force: true }); } catch { /* SQLite handles may remain on Windows */ }
clearInterval(keepAlive);
const failed = results.filter((r) => !r.ok);
console.log(`run-detach: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
