#!/usr/bin/env node
/**
 * N4 — one tool-approval decision (S3, O1 / decision 26).
 *
 * Golden table: every (run profile × approval level × reviewer verdict × tool case) is driven through
 * the real stack — /chat/stream (interactive), orchestrator.handle without hooks (headless, = POST /chat)
 * and the scheduler hooks (scheduled) — with a mock model that issues one tool call and a mock decision
 * model. Each row records what the user/model saw: approval card, decision-model review, policy auto
 * approval, the ledger `approval` event and what the tool call returned to the model.
 *
 *   node tools/verify-approval-policy.mjs --capture   writes tools/fixtures/approval-golden.json (before)
 *   node tools/verify-approval-policy.mjs             compares against it; only INTENDED rows may differ
 *
 * Cards are always rejected by the harness, so nothing outside the temp root is touched.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = (file) => import(pathToFileURL(path.join(repo, 'core', 'dist', file)).href);
const goldenPath = path.join(repo, 'tools', 'fixtures', 'approval-golden.json');
const capture = process.argv.includes('--capture');
const keepAlive = setInterval(() => {}, 1000);

const root = mkdtempSync(path.join(os.tmpdir(), 'approval-policy-'));
const data = path.join(root, 'data');
const vault = path.join(data, 'vault');
const config = path.join(data, 'user-overrides.json');
const workspace = path.join(root, 'workspace');
const outside = path.join(root, 'outside');
for (const p of [vault, workspace, outside, path.join(root, 'local')]) mkdirSync(p, { recursive: true });
process.env.MY_AGENT_ROOT = root;
process.env.LOCALAPPDATA = path.join(root, 'local');
process.env.MY_AGENT_EMBEDDINGS = 'off';
process.env.MY_AGENT_PROVIDER_RETRIES = '0';
process.env.MY_AGENT_TOOL_PLANE_INFRA_RETRIES = '0';
// git tools must never find a repository above the temp root.
process.env.GIT_CEILING_DIRECTORIES = root;
writeFileSync(path.join(outside, 'readme.txt'), 'outside\n');

const { SessionStore } = await dist('sessions/session-store.js');
const runsMod = await dist('chat/chat-runs.js');
const { ProjectStore } = await dist('projects/project-store.js');
const { AttachmentService } = await dist('attachments/attachment-service.js');
const { ModelRegistry } = await dist('models/model-registry.js');
const { ProviderStore } = await dist('providers/provider-store.js');
const { ChatOrchestrator } = await dist('chat/chat-orchestrator.js');
const { dispatchApiRequest } = await dist('routes/dispatch.js');
const { createSchedulerDecisionHooks } = await dist('scheduler/scheduler-decision-hooks.js');

const store = new SessionStore(path.join(data, 'sessions'), root, undefined, undefined, { deferDailyBackup: true });
if (typeof runsMod.setRunLedgerSink === 'function' && typeof store.runLedgerSink === 'function') runsMod.setRunLedgerSink(store.runLedgerSink());
const providers = new ProviderStore(path.join(vault, 'provider-keys.json'), root);
const projects = new ProjectStore(path.join(data, 'projects'), root);
const app = new ChatOrchestrator(root, new AttachmentService(path.join(data, 'attachments'), root, 1024),
  new ModelRegistry(path.join(data, 'models'), root), providers, store, projects, config, data, vault,
  path.join(data, 'research'), path.join(data, 'images'));

const BIG = 'a'.repeat(40_001);
const CASES = {
  search: { tool: 'search_files', args: { query: 'goldenAnchor' } },
  read_external: { tool: 'read_file', args: { path: path.join(outside, 'readme.txt') } },
  write_small: { tool: 'write_file', args: { path: 'note.txt', content: 'x\n' } },
  write_large: { tool: 'write_file', args: { path: 'big.txt', content: BIG } },
  write_external: { tool: 'write_file', args: { path: path.join(outside, 'w.txt'), content: 'x\n' } },
  terminal_normal: { tool: 'run_terminal', args: { command: 'echo approval-golden', confirm: true } },
  terminal_severe: { tool: 'run_terminal', args: { command: 'Remove-Item -Recurse -Force sub', confirm: true } },
  terminal_verify: { tool: 'run_terminal', args: { command: 'node --check fixture.mjs' } },
  git_commit: { tool: 'git_commit', args: { message: 'golden', confirm: true } },
  git_push: { tool: 'git_push', args: { confirm: true } },
  network: { tool: 'save_web_asset', args: { url: 'http://approval-golden.invalid/a.txt' } },
  delete_inside: { tool: 'delete_file', args: { path: 'del.txt', confirm: true } },
  rollback: { tool: 'workspace_rollback', args: { checkpoint_id: 'nope', confirm: true } },
  ssh: { tool: 'ssh_exec', args: { server_id: 'nope', command: 'ls' } },
  scheduler: { tool: 'scheduler_upsert', args: { name: 'golden', instruction: 'x', triggers: [{ type: 'manual', config: {} }], confirm: true } },
  plugin_toggle: { tool: 'plugin_set_enabled', args: { id: 'golden', enabled: true, confirm: true } },
};
const resetWorkspace = () => {
  writeFileSync(path.join(workspace, 'fixture.mjs'), 'export const goldenAnchor = 1;\n');
  writeFileSync(path.join(workspace, 'del.txt'), 'delete me\n');
  mkdirSync(path.join(workspace, 'sub'), { recursive: true });
  writeFileSync(path.join(workspace, 'sub', 'a.txt'), 'a\n');
};

let current = null;
let toolResult = null;
let reviewerCalls = 0;
const sse = (res, obj) => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(obj)}\n\ndata: [DONE]\n\n`);
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = JSON.parse(raw || '{}'); } catch { /* keep empty */ }
  const model = String(body.model ?? '');
  if (model.startsWith('reviewer-')) {
    reviewerCalls += 1;
    const content = JSON.stringify(model === 'reviewer-allow'
      ? { decision: 'allow', confidence: 0.95, reason: 'golden allow' }
      : { decision: 'ask_user', confidence: 0.2, reason: 'golden ask' });
    if (body.stream) {
      sse(res, { id: 'r', model, choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content } }], usage: { prompt_tokens: 5, completion_tokens: 5 } });
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'r', model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
    }
    return;
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastTool = [...messages].reverse().find((m) => m?.role === 'tool');
  if (!lastTool && current) {
    sse(res, { id: 'm', model, choices: [{ index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'g1', type: 'function',
      function: { name: current.tool, arguments: JSON.stringify(current.args) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    return;
  }
  if (lastTool && toolResult === null) toolResult = typeof lastTool.content === 'string' ? lastTool.content : JSON.stringify(lastTool.content);
  sse(res, { id: 'm', model, choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content: 'GOLDEN-DONE' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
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
const provider = providers.createUserProvider({ name: 'Golden Mock', base_url: `${mockBase}/v1`, model_id: 'golden-model',
  api_key: 'sk-golden', compatibility: 'openai' }).find((p) => p.user_defined);
providers.saveKey(provider.id, 'sk-golden', { base_url: `${mockBase}/v1`, model_id: 'golden-model', tool_protocol: 'native' });
const modelRef = `provider:${provider.id}@golden-model`;

const writeConfig = (extra) => writeFileSync(config, JSON.stringify({ dev_workspace_root: workspace, ...extra }));
const autopilotFor = (level) => (level === 'autopilot' ? 'on' : level === 'delegate' ? 'auto' : 'off');
const policyFor = (level) => ({ approval: level, autopilot: autopilotFor(level), workspace_behavior: 'agent', reasoning: 'auto' });

function classifyResult(text) {
  if (text === null) return 'none';
  if (process.env.GOLDEN_DEBUG) console.log('TOOL RESULT:', JSON.stringify(String(text).slice(0, 300)));
  // Drop the runtime headers (`[tool=…]`, `[evidence id=…]`) the step loop puts above the body.
  const lines = String(text).split('\n');
  while (lines.length && /^\[(?:tool=|evidence id=)[^\]]*\]$/.test(lines[0].trim())) lines.shift();
  const first = lines[0] ?? '';
  if (first.startsWith('ERROR: user_rejected_tool')) return /did not approve in time/.test(text) ? 'timeout' : 'rejected';
  if (first.startsWith('ERROR: human_approval_required')) return /no approval channel/.test(text) ? 'required:no_channel' : 'required:confirm';
  if (first.startsWith('ERROR: human_only_tool')) return 'required:human_only';
  if (first.startsWith('ERROR: TOOL_NOT_IN_PACK')) return 'not_in_pack';
  return 'ran';
}
function row(events, sid, runId, tool) {
  const statuses = events.filter((e) => e.type === 'status').map((e) => String(e.text ?? ''));
  const approval = store.runEvents(sid, runId).find((e) => e.type === 'approval' && e.data.tool === tool);
  const out = {
    card: events.some((e) => e.type === 'tool_approval' && e.tool === tool),
    review: statuses.find((s) => s.includes('판단 모델 검토 중'))?.split(' · ')[0] ?? null,
    auto: statuses.some((s) => s.startsWith('Autopilot 승인')) ? 'autopilot_safe'
      : statuses.some((s) => s.startsWith('나 대신 승인 · 읽기 전용')) ? 'delegate_read' : null,
    ledger: approval ? { approved: approval.data.approved, by: approval.data.by, ...(approval.data.deny ? { deny: approval.data.deny } : {}) } : null,
    result: classifyResult(toolResult),
  };
  return out;
}

async function streamTurn(sid, runId, message, policy) {
  const r = await fetch(`${apiBase}/chat/stream`, { method: 'POST', signal: AbortSignal.timeout(60_000),
    headers: { 'Content-Type': 'application/json', 'x-cqr-session': sid },
    body: JSON.stringify({ runId, message, mode: 'web_dev', model: modelRef, execution_policy: policy }) });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  const events = [];
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        let ev;
        try { ev = JSON.parse(line.slice(6)); } catch { continue; }
        events.push(ev);
        if (ev.type === 'tool_approval') {
          await fetch(`${apiBase}/chat/tool-approval`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: ev.id, approved: false }) });
        }
      }
    }
  }
  return events;
}

let seq = 0;
const table = {};
const prepare = (caseName, storedPolicy) => {
  seq += 1;
  const sid = `g${seq}`;
  const runId = `run-g${seq}`;
  resetWorkspace();
  current = CASES[caseName];
  toolResult = null;
  store.ensure(sid);
  store.setScopeSettings(sid, { allowed_paths: [workspace] });
  if (storedPolicy) store.setExecutionPolicy(sid, storedPolicy);
  return { sid, runId };
};
const message = 'golden approval case: run the requested tool';

// 1) Interactive /chat/stream — level × reviewer verdict × case.
const INTERACTIVE = [
  { key: 'ask', level: 'ask', cfg: {} },
  { key: 'ask+triage:allow', level: 'ask', cfg: { approval_card_triage: true, reviewer: 'reviewer-allow' } },
  { key: 'delegate:allow', level: 'delegate', cfg: { reviewer: 'reviewer-allow' } },
  { key: 'delegate:ask', level: 'delegate', cfg: { reviewer: 'reviewer-ask' } },
  { key: 'autopilot:allow', level: 'autopilot', cfg: { reviewer: 'reviewer-allow' } },
  { key: 'autopilot:ask', level: 'autopilot', cfg: { reviewer: 'reviewer-ask' } },
];
const started = Date.now();
for (const variant of INTERACTIVE) {
  writeConfig({
    ...(variant.cfg.approval_card_triage ? { approval_card_triage: true } : {}),
    ...(variant.cfg.reviewer ? { approval_reviewer_model: `provider:${provider.id}@${variant.cfg.reviewer}` } : {}),
  });
  for (const caseName of Object.keys(CASES)) {
    const policy = policyFor(variant.level);
    const { sid, runId } = prepare(caseName, policy);
    const events = await streamTurn(sid, runId, message, policy);
    table[`interactive|${variant.key}|${caseName}`] = row(events, sid, runId, CASES[caseName].tool);
  }
}

// 2) Decision 26: the request body asks for a different level than the conversation has stored.
writeConfig({ approval_reviewer_model: `provider:${provider.id}@reviewer-allow` });
const MISMATCH = [
  { key: 'stored=ask,body=autopilot', stored: 'ask', body: 'autopilot' },
  { key: 'stored=ask,body=delegate', stored: 'ask', body: 'delegate' },
  { key: 'stored=delegate,body=autopilot', stored: 'delegate', body: 'autopilot' },
  { key: 'stored=autopilot,body=ask', stored: 'autopilot', body: 'ask' },
];
const clampSeen = {};
for (const m of MISMATCH) {
  for (const caseName of ['terminal_normal', 'read_external']) {
    const { sid, runId } = prepare(caseName, policyFor(m.stored));
    const events = await streamTurn(sid, runId, message, policyFor(m.body));
    const stored = store.loadMeta(sid)?.execution_policy?.approval ?? null;
    table[`policy|${m.key}|${caseName}`] = { ...row(events, sid, runId, CASES[caseName].tool), stored_after: stored };
    clampSeen[`${m.key}|${caseName}`] = {
      ledger: store.runEvents(sid, runId).filter((e) => e.type === 'policy').map((e) => e.data),
      notice: events.some((e) => e.type === 'status' && String(e.text ?? '').startsWith('승인 수준 · ')),
    };
  }
}

// 3) Headless (POST /chat path: orchestrator.handle without hooks) and scheduled (scheduler hooks).
writeConfig({});
const handleTurn = async (caseName, hooksFactory, confirm) => {
  const { sid, runId } = prepare(caseName, policyFor('ask'));
  if (confirm !== undefined) current = { ...current, args: { ...current.args, confirm } };
  const run = runsMod.beginChatRun(sid, runId, undefined, { kind: hooksFactory ? 'automation' : 'chat' });
  await runsMod.executeChatRun(run, undefined, async (signal) => {
    const hooks = hooksFactory ? hooksFactory(sid, signal) : undefined;
    return app.handle({ message, mode: 'web_dev', model: modelRef, attachments: [], ...(hooksFactory ? { execution_context: 'background' } : {}) },
      sid, hooks ? { onToolApproval: hooks.onToolApproval, onStepBudgetExhausted: hooks.onStepBudgetExhausted, signal } : { signal });
  }, (stopped) => store.finalizeStoppedRun(stopped));
  return row([], sid, runId, CASES[caseName].tool);
};
const SKIP_SCHEDULED = new Set(['network']);
for (const caseName of Object.keys(CASES)) {
  table[`headless|confirm=true|${caseName}`] = await handleTurn(caseName, null, true);
  table[`headless|confirm=false|${caseName}`] = await handleTurn(caseName, null, false);
  if (SKIP_SCHEDULED.has(caseName)) continue;
  table[`scheduled|free-pass|${caseName}`] = await handleTurn(caseName,
    (sid, signal) => createSchedulerDecisionHooks({ providerStore: providers, cqrRoot: root, sessionId: sid, instruction: message, signal }));
}
const elapsedMs = Date.now() - started;

await new Promise((r) => api.close(r));
await new Promise((r) => mock.close(r));
clearInterval(keepAlive);
try { rmSync(root, { recursive: true, force: true }); } catch { /* sqlite handles on Windows */ }

const rows = Object.keys(table).length;
if (capture) {
  mkdirSync(path.dirname(goldenPath), { recursive: true });
  writeFileSync(goldenPath, `${JSON.stringify({ captured_at: new Date().toISOString(), rows, table }, null, 2)}\n`);
  console.log(`approval-policy: captured ${rows} rows in ${Math.round(elapsedMs / 1000)}s (reviewer calls ${reviewerCalls}) → ${path.relative(repo, goldenPath)}`);
  process.exit(0);
}

// Rows that are meant to differ from the "before" capture, with the reason. Everything else must match.
const clampCard = { card: true, review: null, auto: null, ledger: { approved: false, by: 'user', deny: 'user_rejected' }, result: 'rejected' };
const INTENDED = {
  // Decision 26: a request body can no longer raise the approval level above the stored one, and the
  // raised value is no longer written into the conversation.
  'policy|stored=ask,body=autopilot|terminal_normal': { why: 'stored ask wins', expect: { ...clampCard, stored_after: 'ask' } },
  'policy|stored=ask,body=autopilot|read_external': { why: 'stored ask wins', expect: { ...clampCard, stored_after: 'ask' } },
  'policy|stored=ask,body=delegate|terminal_normal': { why: 'stored ask wins', expect: { ...clampCard, stored_after: 'ask' } },
  'policy|stored=ask,body=delegate|read_external': { why: 'stored ask wins', expect: { ...clampCard, stored_after: 'ask' } },
  'policy|stored=delegate,body=autopilot|terminal_normal': { why: 'stored delegate wins → decision model',
    expect: { card: false, review: '나 대신 승인', auto: null, ledger: { approved: true, by: 'reviewer' }, result: 'ran', stored_after: 'delegate' } },
  'policy|stored=delegate,body=autopilot|read_external': { why: 'stored delegate wins → read-only pass',
    expect: { card: false, review: null, auto: 'delegate_read', ledger: { approved: true, by: 'policy' }, result: 'ran', stored_after: 'delegate' } },
  // A scheduled run refusing a human-only tool now says so instead of "User rejected this tool call".
  'scheduled|free-pass|ssh': { why: 'human-only refusal wording',
    expect: { card: false, review: null, auto: null, ledger: { approved: false, by: 'policy', deny: 'human_only' }, result: 'required:human_only' } },
};
assert.ok(existsSync(goldenPath), 'golden table missing: run with --capture on the pre-change build first');
const golden = JSON.parse(readFileSync(goldenPath, 'utf8')).table;
const failures = [];
for (const key of new Set([...Object.keys(golden), ...Object.keys(table)])) {
  const expected = INTENDED[key]?.expect ?? golden[key];
  try { assert.deepEqual(table[key], expected); }
  catch { failures.push(`${key}\n    expected ${JSON.stringify(expected)}\n    actual   ${JSON.stringify(table[key])}`); }
}
for (const f of failures) console.log(`FAIL ${f}`);

// Unit checks of the decision itself and of decision 26 bookkeeping (not part of the golden table).
const policyMod = await dist('agent/approval-policy.js');
const execPolicy = await dist('execution-policy.js');
const unit = [];
const expectUnit = (name, fn) => { try { fn(); } catch (error) { unit.push(`${name}: ${String(error?.message ?? error).split('\n')[0]}`); } };
expectUnit('U1 headless never trusts a model confirm', () => {
  assert.deepEqual(policyMod.decideToolApproval({ tool: 'run_terminal', profile: 'headless', delegable: true, confirm: true }), { action: 'deny', reason: 'no_approval_channel' });
  assert.deepEqual(policyMod.decideToolApproval({ tool: 'ssh_exec', profile: 'headless', delegable: false, confirm: true, headlessConfirm: true }), { action: 'deny', reason: 'no_approval_channel' });
  assert.equal(policyMod.decideToolApproval({ tool: 'run_terminal', profile: 'headless', delegable: true, confirm: true, headlessConfirm: true }).action, 'allow');
});
expectUnit('U2 human-only tool: card when interactive, refused when scheduled, at every level', () => {
  for (const level of ['ask', 'delegate', 'autopilot']) {
    assert.deepEqual(policyMod.decideToolApproval({ tool: 'ssh_exec', profile: 'interactive', level, delegable: true }), { action: 'ask' });
  }
  assert.deepEqual(policyMod.decideToolApproval({ tool: 'ssh_exec', profile: 'scheduled', delegable: false }), { action: 'deny', reason: 'human_only' });
});
expectUnit('U3 stricter level wins; missing stored level uses the Settings default', () => {
  const def = { reasoning: 'auto', autopilot: 'auto', approval: 'delegate', workspace_behavior: 'agent' };
  const stored = { ...def, approval: 'ask' };
  assert.equal(execPolicy.resolveRunExecutionPolicy({ approval: 'autopilot' }, stored, def).policy.approval, 'ask');
  assert.equal(execPolicy.resolveRunExecutionPolicy({ approval: 'autopilot' }, undefined, def).policy.approval, 'delegate');
  assert.equal(execPolicy.resolveRunExecutionPolicy({ approval: 'ask' }, { ...def, approval: 'autopilot' }, def).policy.approval, 'ask');
  assert.equal(execPolicy.resolveRunExecutionPolicy({}, { ...def, approval: 'autopilot' }, def).policy.approval, 'autopilot');
  const r = execPolicy.resolveRunExecutionPolicy({ approval: 'autopilot', reasoning: 'high' }, stored, def);
  assert.equal(r.approvalClamped, true);
  assert.equal(r.policy.reasoning, 'high', 'other fields still follow the request');
});
expectUnit('U4 a clamp leaves one ledger `policy` event and one status notice; no clamp leaves none', () => {
  for (const [key, seen] of Object.entries(clampSeen)) {
    const raised = !key.startsWith('stored=autopilot');
    assert.equal(seen.ledger.length, raised ? 1 : 0, key);
    assert.equal(seen.notice, raised, key);
    if (raised) assert.equal(seen.ledger[0].approval_applied, key.match(/stored=(\w+)/)[1], key);
  }
});
expectUnit('U5 no second decision left in the callers', () => {
  const src = (rel) => readFileSync(path.join(repo, rel), 'utf8');
  assert.doesNotMatch(src('core/src/chat/chat-orchestrator.ts'), /approvalPolicy === 'autopilot' && approvalReq\.delegable/);
  assert.doesNotMatch(src('core/src/chat/chat-orchestrator.ts'), /normalizeExecutionPolicy\(\s*req\.execution_policy/);
  assert.match(src('core/src/scheduler/scheduler-decision-hooks.ts'), /decideToolApproval\(/);
  assert.match(src('core/src/agent/agent-run-step-loop.ts'), /profile: 'headless'/);
  // Only the post-execution evidence classifier may single out SSH; never an approval branch.
  const loop = src('core/src/agent/agent-run-step-loop.ts');
  const evidenceStatus = /const status = effect\?\.finish \|\| execCall\.function\.name === 'ssh_exec'\s*\? executionStatus\(execCall\.function\.name, output\) : undefined;/;
  assert.doesNotMatch(loop.replace(evidenceStatus, ''), /===\s*['"]ssh_exec['"]/);
});
for (const u of unit) console.log(`FAIL ${u}`);
const rowFailures = failures.length;
failures.push(...unit);
console.log(`approval-policy: ${rows - rowFailures}/${rows} rows match, unit ${5 - unit.length}/5 (intended changes ${Object.keys(INTENDED).length}, ${Math.round(elapsedMs / 1000)}s, reviewer calls ${reviewerCalls})`);
process.exit(failures.length ? 1 : 0);
