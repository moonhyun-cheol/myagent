#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Run the same fixture against untouched builds without copying it into the baseline tree.
const replayRoot = process.argv[2] === '--replay' ? process.argv[3] : undefined;
const dist = (file) => import(replayRoot
  ? pathToFileURL(path.resolve(replayRoot, 'core/dist', file)).href
  : new URL(`../core/dist/${file}`, import.meta.url).href);
const { SessionStore } = await dist('sessions/session-store.js');
const {
  beginChatRun,
  cancelChatRun,
  ChatRunConflict,
  startChatRunDiagnostics,
} = await dist('chat/chat-runs.js');
const { initSse, sseDone, sseEvent } = await dist('chat/sse.js');
const { dispatchApiRequest } = await dist('routes/dispatch.js');

const listenServer = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});
const closeServer = (server) => new Promise((resolve) => server.close(resolve));
const parseSse = (body) => body.split(/\r?\n/).filter((line) => line.startsWith('data: '))
  .map((line) => line.slice(6)).filter((line) => line !== '[DONE]').map(JSON.parse);

async function captureDiagnostics(work) {
  const rows = [];
  const original = console.info;
  const prefix = '[chat-run-diagnostic] ';
  console.info = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith(prefix)) rows.push(JSON.parse(args[0].slice(prefix.length)));
    original(...args);
  };
  try { return { result: await work(), rows }; } finally { console.info = original; }
}

function verifySummary(row) {
  assert.ok(Number.isFinite(row.elapsed_ms) && row.elapsed_ms >= 0);
  assert.equal(row.cleanup?.outcome, 'returned');
  assert.ok(Number.isFinite(row.cleanup.elapsed_ms) && row.cleanup.elapsed_ms >= 0);
  for (const timing of row.timings) {
    assert.ok(Number.isFinite(timing.at_ms) && timing.at_ms >= 0 && timing.at_ms <= row.elapsed_ms);
    if (['attempt', 'step', 'model', 'budget-review', 'tool'].includes(timing.phase)) {
      assert.ok(Number.isFinite(timing.elapsed_ms) && timing.elapsed_ms >= 0);
    } else assert.equal(timing.elapsed_ms, undefined);
  }
  assert.doesNotMatch(JSON.stringify(row), /P0-SYNTHETIC|P0-PREVIOUS|P0-FINAL|sk-p0|fixture\.ts|P0 mock provider error/);
}

async function replayWorkspace() {
  const { ProjectStore } = await dist('projects/project-store.js');
  const { AttachmentService } = await dist('attachments/attachment-service.js');
  const { ModelRegistry } = await dist('models/model-registry.js');
  const { ProviderStore } = await dist('providers/provider-store.js');
  const { ChatOrchestrator } = await dist('chat/chat-orchestrator.js');
  const { ensureEmbeddingIndex } = await dist('agent/index/agent-embedding-index.js');
  const { buildAgentContinuationSnapshot } = await dist('agent/agent-continuation-snapshot.js');
  const { recordSessionContinuationSnapshot } = await dist('agent/agent-run-meta.js');
  const root = mkdtempSync(path.join(os.tmpdir(), 'myagent-workspace-replay-'));
  const data = path.join(root, 'data');
  const vault = path.join(data, 'vault');
  const config = path.join(data, 'user-overrides.json');
  const workspace = path.join(root, 'workspace');
  for (const p of [vault, workspace, path.join(root, 'local')]) mkdirSync(p, { recursive: true });
  process.env.MY_AGENT_ROOT = root;
  process.env.LOCALAPPDATA = path.join(root, 'local');
  writeFileSync(path.join(workspace, 'fixture.ts'), 'export const orchardAnchor = "P0-SYNTHETIC-EVIDENCE";\n');
  writeFileSync(config, JSON.stringify({ dev_workspace_root: workspace }));
  const providers = new ProviderStore(path.join(vault, 'provider-keys.json'), root);
  const sessions = new SessionStore(path.join(data, 'sessions'), root, undefined, undefined, { deferDailyBackup: true });
  const projects = new ProjectStore(path.join(data, 'projects'), root);
  const app = new ChatOrchestrator(root, new AttachmentService(path.join(data, 'attachments'), root, 1024),
    new ModelRegistry(path.join(data, 'models'), root), providers, sessions, projects, config, data, vault,
    path.join(data, 'research'), path.join(data, 'images'));
  let scenario;
  const mock = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const messages = body.messages ?? [];
      const text = messages.map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
      const tools = (body.tools ?? []).map((t) => t.function.name);
      const call = scenario.wire.push({
        stream: body.stream === true,
        history: text.includes('P0-PREVIOUS-ANSWER'),
        queryHits: text.includes('## Query search hits'),
        embeddingHits: text.includes('## Embedding retrieval'),
        continuation: text.includes('P0-PREVIOUS-SNAPSHOT'),
        hasEvidence: messages.some((m) => m.role === 'tool' && String(m.content).includes('P0-SYNTHETIC-EVIDENCE')),
        tools,
      });
      if (scenario.kind === 'failure' || (scenario.kind === 'retry' && call === 1)) {
        res.writeHead(scenario.kind === 'failure' ? 429 : 504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'P0 mock provider error' } }));
        return;
      }
      let tool;
      if (scenario.kind === 'continue' && call === 1) tool = ['active_task', { action: 'resume_run' }];
      if (scenario.kind === 'search' && call === 1) tool = ['search_files', { query: 'orchardAnchor' }];
      const message = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `p0-call-${call}`, type: 'function',
        function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
        : { role: 'assistant', content: 'P0-FINAL-ANSWER' };
      const reply = { id: 'p0-model', model: 'p0-model', choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop',
        [body.stream ? 'delta' : 'message']: message }] };
      if (body.stream) res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  const api = createServer(async (req, res) => {
    try {
      await dispatchApiRequest({ cqrRoot: root, dataDir: data, paths: { dataDir: data, vaultDir: vault },
        orchestrator: app, sessionStore: sessions, projectStore: projects, providerStore: providers,
        userConfigPath: config, getOverrides: () => ({}), license: { assertWritable() {}, assertFeature() {} },
      }, req, res, new URL(req.url, 'http://127.0.0.1'), req.method);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      if (!res.writableEnded) res.end(String(error));
    }
  });
  try {
    const mockBase = await listenServer(mock);
    const provider = providers.createUserProvider({ name: 'P0 Mock', base_url: `${mockBase}/v1`,
      model_id: 'p0-model', api_key: 'sk-p0-fixture', compatibility: 'openai' }).find((p) => p.user_defined);
    assert.ok(provider);
    providers.saveKey(provider.id, 'sk-p0-fixture', { base_url: `${mockBase}/v1`, model_id: 'p0-model', tool_protocol: 'native' });
    const apiBase = await listenServer(api);
    process.env.CQR_API_PORT = new URL(apiBase).port;
    const output = [];
    for (const [id, kind, index, message] of [
      ['continue', 'continue', false, '이어서 진행'],
      ['search-off', 'search', false, 'fixture.ts에서 orchardAnchor 파일 근거를 찾아줘'],
      ['search-on', 'search', true, 'fixture.ts에서 orchardAnchor 파일 근거를 찾아줘'],
      ['retry', 'retry', false, 'P0 일시 공급자 오류 이후 답변'],
      ['failure', 'failure', false, 'P0 지속 공급자 오류'],
      ['followup', 'followup', false, '이전 답변 다음 질문'],
    ]) {
      process.env.MY_AGENT_EMBEDDINGS = index ? 'local' : 'off';
      process.env.MY_AGENT_PROVIDER_RETRIES = '1';
      process.env.MY_AGENT_RESPONSES_RATE_LIMIT_BASE_MS = '5';
      process.env.MY_AGENT_PROVIDER_RETRY_BASE_MS = '5';
      if (index) assert.ok(ensureEmbeddingIndex(workspace, { cqrRoot: root, force: true })?.chunks.length);
      const sid = id === 'followup' ? 'continue' : id;
      sessions.ensure(sid);
      sessions.setScopeSettings(sid, { allowed_paths: [workspace] });
      if (kind === 'continue') {
        sessions.append(sid, { role: 'user', content: 'P0-PREVIOUS-QUESTION', at: '2025-01-01T00:00:00Z' });
        sessions.append(sid, { role: 'assistant', content: 'P0-PREVIOUS-ANSWER', at: '2025-01-01T00:00:01Z' });
        recordSessionContinuationSnapshot(root, sid, buildAgentContinuationSnapshot({ step: 2, elapsedMs: 100,
          payloadChars: 40, evidenceRefs: [], readPaths: [], mutatedPaths: [], lastModelOutput: 'P0-PREVIOUS-SNAPSHOT' }));
      }
      scenario = { kind, wire: [] };
      const response = await fetch(`${apiBase}/chat/stream`, { method: 'POST', signal: AbortSignal.timeout(20_000),
        headers: { 'Content-Type': 'application/json', 'x-cqr-session': sid },
        body: JSON.stringify({ runId: `p0-${id}`, message, mode: 'web_dev', model: `provider:${provider.id}@p0-model`,
          execution_policy: { workspace_behavior: 'agent', approval: 'ask' } }),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.ok(scenario.wire.length, `${id}: workspace did not reach the mock: ${body}`);
      assert.ok(scenario.wire[0].tools.includes('read_file'), `${id}: not the Workspace Agent plane: ${body.slice(0, 3000)}`);
      const events = parseSse(body);
      assert.ok(events.some((e) => e.type === 'done' && e.runId === `p0-${id}`), `${id}: no terminal event`);
      const answer = events.filter((e) => ['content_replace', 'error', 'done', 'stopped'].includes(e.type))
        .map(({ type, text, model, mode, message, code, applicationNotice }) => ({ type, text, model, mode, message, code,
          notice: applicationNotice?.kind }));
      const saved = sessions.load(sid).messages.filter((m) => m.run_id === `p0-${id}`)
        .map(({ role, content, status, model, mode, model_exclude }) => ({ role, content, status, model, mode, model_exclude }));
      if (kind !== 'failure') assert.ok(saved.some((m) => m.role === 'assistant' && m.content === 'P0-FINAL-ANSWER'), body);
      if (kind === 'search') assert.ok(scenario.wire.some((w) => w.hasEvidence), `${id}: missing file evidence`);
      if (kind === 'continue' || kind === 'followup') assert.ok(scenario.wire.some((w) => w.history), `${id}: missing prior answer`);
      if (kind === 'continue') assert.ok(events.some((e) => e.type === 'tool_complete' && e.tool === 'active_task' && e.ok), 'resume_run failed');
      if (kind === 'failure') assert.ok(saved.some((m) => m.role === 'assistant' && m.content.includes('P0 mock provider error')), body);
      if (kind === 'retry') assert.ok(scenario.wire.length > 1, `${id}: retry did not run`);
      assert.equal(scenario.wire[0].embeddingHits, index, `${id}: unexpected embedding context`);
      output.push({ id, wire: scenario.wire, answer, saved,
        toolOutcomes: events.filter((e) => e.type === 'tool_complete').map(({ tool, ok }) => ({ tool, ok })) });
    }
    if (process.env.P0_REPLAY_RECORD) writeFileSync(process.env.P0_REPLAY_RECORD, JSON.stringify(output, null, 2));
    console.log(`workspace-replay: ${output.map(({ id, wire }) => `${id}=${wire.length}`).join(' ')}`);
    return output;
  } finally {
    if (api.listening) await closeServer(api);
    if (mock.listening) await closeServer(mock);
    try { rmSync(root, { recursive: true, force: true }); } catch { /* SQLite handles can remain open on Windows. */ }
  }
}

if (process.argv[2] === '--compare') {
  const [before, after, off, on] = process.argv.slice(3).map((file) => JSON.parse(readFileSync(file, 'utf8')));
  assert.deepEqual(before.map((row) => row.id), after.map((row) => row.id));
  const fields = ['wire', 'toolOutcomes', 'answer', 'saved'];
  const differences = before.flatMap((row, i) => fields.filter((field) => !isDeepStrictEqual(row[field], after[i][field]))
    .map((field) => `${row.id}.${field}`));
  const a = before.find((row) => row.id === 'failure');
  const b = after.find((row) => row.id === 'failure');
  const firstWireDifference = a.wire.findIndex((call, i) => !isDeepStrictEqual(call, b.wire[i]));
  console.log(`baseline first=${differences[0] ?? 'none'}; differences=${differences.join(',') || 'none'}; `
    + `failure wire=${a.wire.length}->${b.wire.length}; first differing request=${firstWireDifference < 0 ? 'none' : firstWireDifference + 1}`);
  assert.deepEqual(off, after, 'instrumented build with diagnostic off must match original 29d911d');
  assert.deepEqual(on, off, 'diagnostic on/off changed workspace response, tool result, termination or persistence');
  console.log('workspace diagnostic on/off and original 29d911d: identical stable projections');
} else if (replayRoot) {
  const { result, rows } = await captureDiagnostics(replayWorkspace);
  if (process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS === '1') {
    assert.deepEqual(rows.map((row) => row.runId), result.map(({ id }) => `p0-${id}`));
    for (const row of rows) {
      verifySummary(row);
      assert.ok(row.timings.some((t) => t.phase === 'attempt'));
      assert.ok(row.timings.some((t) => t.phase === 'step'));
      assert.ok(row.timings.some((t) => t.phase === 'model'));
    }
    assert.ok(rows[0].timings.some((t) => t.phase === 'resume' && t.kind === 'model-directed'));
    for (const id of ['p0-retry', 'p0-failure']) {
      assert.ok(rows.find((row) => row.runId === id).timings.some((t) => t.phase === 'provider-retry'), `${id}: missing provider retry`);
    }
    assert.equal(rows.find((row) => row.runId === 'p0-failure').outcome, 'agent-failure');
  } else assert.deepEqual(rows, []);
} else {
  const old = process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS;
  try {
    delete process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS;
    const off = await captureDiagnostics(() => verifyRace('off'));
    assert.deepEqual(off.rows, []);
    process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS = '1';
    const on = await captureDiagnostics(() => verifyRace('on'));
    assert.deepEqual(on.result, off.result);
    assert.deepEqual(on.rows.map(({ runId, state }) => [runId, state]), [['run-a', 'stopped'], ['run-b', 'completed']]);
    on.rows.forEach(verifySummary);
    assert.ok(on.rows[0].cancelling_ms >= 0);
    assert.equal(on.rows[1].cancelling_ms, undefined);
    console.log('chat run race: PASS (diagnostic off/on identical; late result blocked)');
  } finally {
    if (old === undefined) delete process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS;
    else process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS = old;
  }
}

async function verifyRace(variant) {
const temp = mkdtempSync(path.join(os.tmpdir(), 'myagent-chat-run-race-'));
const sessionsDir = path.join(temp, 'sessions');
mkdirSync(sessionsDir, { recursive: true });
const store = new SessionStore(sessionsDir, temp);
const sessionId = `race-session-${variant}`;
store.ensure(sessionId);

let releaseA;
const aGate = new Promise((resolve) => { releaseA = resolve; });
let aSignal;
let aStartedResolve;
const aStarted = new Promise((resolve) => { aStartedResolve = resolve; });
let lateWriteBlocked = false;

const license = {
  assertWritable() {},
  assertFeature() {},
};
const orchestrator = {
  async handleStream(req, sid, res, signal) {
    startChatRunDiagnostics();
    initSse(res);
    store.append(sid, { role: 'user', content: req.message, at: new Date().toISOString() });
    if (req.message === 'A') {
      aSignal = signal;
      sseEvent(res, { type: 'token', text: 'A-partial' });
      aStartedResolve();
      await aGate;
      try {
        store.append(sid, { role: 'assistant', content: 'A-late', at: new Date().toISOString() });
      } catch (error) {
        lateWriteBlocked = error?.name === 'AbortError';
      }
      sseEvent(res, { type: 'token', text: 'A-late-event' });
      sseEvent(res, { type: 'done', model: 'mock-a', mode: 'chat' });
      sseDone(res);
      return;
    }
    store.append(sid, { role: 'assistant', content: 'B-answer', at: new Date().toISOString() });
    sseEvent(res, { type: 'token', text: 'B-answer' });
    sseEvent(res, { type: 'done', model: 'mock-b', mode: 'chat' });
    sseDone(res);
  },
};

const ctx = {
  cqrRoot: temp,
  paths: {},
  port: 0,
  appVersion: 'test',
  workspaceUiDir: null,
  workKitLauncherUiDir: null,
  userConfigPath: path.join(temp, 'user-overrides.json'),
  imageOut: path.join(temp, 'images'),
  getOverrides: () => ({}),
  license,
  orchestrator,
  sessionStore: store,
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await dispatchApiRequest(ctx, req, res, url, req.method ?? 'GET');
  } catch (error) {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    if (!res.writableEnded) res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined }));
  }
});

const listen = () => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve());
});
const close = () => new Promise((resolve) => server.close(() => resolve()));
const post = (base, pathname, runId, message, signal) => fetch(`${base}${pathname}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-cqr-session': sessionId },
  body: JSON.stringify(message === undefined ? { runId } : { runId, message }),
  signal,
});

try {
  // Cancel-before-start is a permanent tombstone: a delayed request cannot revive it.
  const overtakenSession = `overtake-session-${variant}`;
  assert.equal(cancelChatRun(overtakenSession, 'run-overtaken'), 'stopped');
  assert.throws(
    () => beginChatRun(overtakenSession, 'run-overtaken'),
    (error) => error instanceof ChatRunConflict && error.code === 'CHAT_RUN_ALREADY_USED',
  );

  await listen();
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  const abortA = new AbortController();
  const aResponsePromise = post(base, '/chat/stream', 'run-a', 'A', abortA.signal);
  const aResponse = await aResponsePromise;
  if (aResponse.status !== 200) {
    throw new Error(`A stream failed (${aResponse.status}): ${await aResponse.text()}`);
  }
  await aStarted;

  // N7 (decision 28): closing the response transport (reload, transport loss) leaves the run
  // going; only the explicit, run-scoped /chat/cancel stops it.
  abortA.abort();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.notEqual(aSignal?.aborted, true, 'response close must not abort the server run');

  const cancelling = await post(base, '/chat/cancel', 'run-a');
  assert.equal(cancelling.status, 200);
  assert.equal((await cancelling.json()).state, 'cancelling');
  assert.equal(aSignal?.aborted, true, '/chat/cancel did not reach the server run');

  // A second run cannot enter while A is still unwinding/persisting its stopped record.
  const busy = await post(base, '/chat/stream', 'run-b-busy', 'B');
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error, 'CHAT_RUN_BUSY');

  releaseA();
  for (let i = 0; i < 40; i += 1) {
    const status = await post(base, '/chat/cancel', 'run-a');
    const doc = await status.json();
    if (doc.state === 'stopped') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const stopped = await post(base, '/chat/cancel', 'run-a');
  assert.equal((await stopped.json()).state, 'stopped');
  assert.equal(lateWriteBlocked, true, 'late assistant persistence was not rejected');

  const bResponse = await post(base, '/chat/stream', 'run-b', 'B');
  assert.equal(bResponse.status, 200);
  const bBody = await bResponse.text();
  assert.match(bBody, /"runId":"run-b"/);
  assert.match(bBody, /B-answer/);

  const messages = store.load(sessionId)?.messages ?? [];
  assert.equal(messages.some((message) => message.content === 'A-late'), false);
  assert.equal(messages.some((message) => message.content === 'A-late-event'), false);
  const stoppedReply = messages.find((message) => message.role === 'assistant' && message.run_id === 'run-a');
  assert.ok(stoppedReply);
  assert.equal(stoppedReply.status, 'stopped');
  assert.equal(stoppedReply.model_exclude, true);
  const bReplies = messages.filter((message) => message.role === 'assistant' && message.run_id === 'run-b');
  assert.equal(bReplies.length, 1, 'follow-up run was persisted more than once');
  const bReply = bReplies[0];
  assert.equal(bReply?.content, 'B-answer');
  assert.equal(bReply?.status, 'completed');

  // run_state carries wall-clock times; compare its shape, not the timestamps.
  const stableEvents = parseSse(bBody).filter((e) => e.type !== 'ping').map((e) => {
    if (e.type !== 'run_state') return e;
    assert.ok(Number.isFinite(e.started_at) && e.deadline_at > e.started_at, 'run_state clock');
    const { started_at: _s, deadline_at: _d, ...rest } = e;
    return rest;
  });
  return { lateWriteBlocked, events: stableEvents,
    messages: messages.map(({ role, content, status, run_id, model_exclude }) => ({ role, content, status, run_id, model_exclude })) };
} finally {
  releaseA?.();
  if (server.listening) await close();
  try { rmSync(temp, { recursive: true, force: true }); } catch (error) {
    if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error;
  }
}
}
