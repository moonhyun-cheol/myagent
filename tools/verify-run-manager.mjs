#!/usr/bin/env node
/**
 * Redesign step 5 (run manager) baseline + regression.
 *  A) Step budget survives a second attempt inside the same ChatRun (infra retry / auto-resume).
 *  B) Whole-task deadline: the step loop stops at a step boundary and leaves a continuation.
 *  C) Hard stop: a model call that hangs past deadline + grace is cancelled (reason=deadline).
 *  D) A user 「이어서」 is a new ChatRun and gets a fresh deadline.
 *  E) stopAllChatRuns(reason=shutdown) stops cooperative runs and reports the rest as unconfirmed.
 * Uses a mock OpenAI-compatible LLM and core/dist. Collects every failure before exiting.
 */
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => pathToFileURL(join(productRoot, 'core', 'dist', rel)).href;
const codeAgent = await import(dist('agent/code-agent.js'));
const providerStoreMod = await import(dist('providers/provider-store.js'));
const chatRuns = await import(dist('chat/chat-runs.js'));
const { beginChatRun, executeChatRun, cancelChatRun } = chatRuns;

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else { failures.push(name); console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

/** Answers every call with one more read_file call. `hangFrom` = 0-based call index that never answers. */
function startMockLlm({ delayMs = 0, hangFrom = Infinity } = {}) {
  let calls = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !/chat\/completions/.test(req.url || '')) { res.writeHead(404); res.end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const index = calls++;
    if (index >= hangFrom) return; // never answers
    if (delayMs) await sleep(delayMs);
    const n = (body.messages || []).filter((m) => m.role === 'tool').length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-rm', object: 'chat.completion', model: body.model || 'mock-rm',
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: `r${n}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) } }] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => { server.closeAllConnections?.(); server.close(); },
  })));
}

async function setup(mockOpts) {
  const cqrRoot = mkdtempSync(join(tmpdir(), 'cqr-run-manager-'));
  mkdirSync(join(cqrRoot, 'data', 'vault'), { recursive: true });
  const workspace = join(cqrRoot, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'a.ts'), 'export const a = 1;\n');
  const mock = await startMockLlm(mockOpts);
  const store = new providerStoreMod.ProviderStore(join(cqrRoot, 'data', 'vault', 'provider-keys.json'), cqrRoot);
  const list = store.createUserProvider({ name: 'Run Manager Mock', base_url: mock.baseUrl, model_id: 'mock-rm', api_key: 'sk-mock', compatibility: 'openai' });
  const providerId = list.find((p) => p.user_defined)?.id || list[list.length - 1]?.id;
  const sessionId = `run-manager-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const agent = (extra = {}) => codeAgent.runCodeAgent({
    workspaceRoot: workspace, cqrRoot, userMessage: 'a.ts를 읽어줘', systemPrompt: 'You are MY Agent code agent. Use tools only.',
    history: [], providerId, modelId: 'mock-rm', providerStore: store, nasWriteConsent: false, sessionId,
    forceToolPack: 'web_dev', onToolApproval: async () => true, onStatus: () => {}, ...extra,
  });
  const close = () => { mock.close(); try { rmSync(cqrRoot, { recursive: true, force: true }); } catch { /* temp */ } };
  return { sessionId, agent, close };
}

const refuse = async () => ({ extend: 0, stopReason: '추가 예산 거절' });

// A) budget continuity across attempts of one ChatRun
{
  const env = await setup({});
  try {
    const run = beginChatRun(env.sessionId, 'rm-a');
    const out = await executeChatRun(run, undefined, async (signal) => {
      const first = await env.agent({ onStepBudgetExhausted: refuse, signal });
      const second = await env.agent({ onStepBudgetExhausted: refuse, signal });
      return { first, second };
    }, () => {});
    check('A first attempt uses the step budget', out?.first?.steps === 100, `steps=${out?.first?.steps}`);
    check('A second attempt starts with the budget already spent', out?.second?.steps === 0, `steps=${out?.second?.steps}`);
    check('A run clock counts 100 steps in total', run.clock?.steps === 100, `clock.steps=${run.clock?.steps}`);
  } finally { env.close(); }
}

// B) soft deadline at a step boundary
await withEnv({ MY_AGENT_TASK_DEADLINE_MS: '700' }, async () => {
  const env = await setup({ delayMs: 120 });
  try {
    const run = beginChatRun(env.sessionId, 'rm-b');
    const started = Date.now();
    const result = await executeChatRun(run, undefined, (signal) => env.agent({ onStepBudgetExhausted: refuse, signal }), () => {});
    const ms = Date.now() - started;
    check('B deadline taken from the ledger env', run.clock && run.clock.deadlineAt - run.clock.startedAt === 700,
      `deadline=${run.clock ? run.clock.deadlineAt - run.clock.startedAt : 'none'}`);
    check('B stops early with a deadline reason', /작업 전체 시간 제한/.test(String(result?.content)) && (result?.steps ?? 999) < 20,
      `steps=${result?.steps} ms=${ms}`);
    check('B leaves a continuation notice', result?.applicationNotice?.kind === 'continuation');
  } finally { env.close(); }
});

// C) hard stop past deadline + grace while a model call hangs
await withEnv({ MY_AGENT_TASK_DEADLINE_MS: '300', MY_AGENT_TASK_DEADLINE_GRACE_MS: '400' }, async () => {
  const env = await setup({ delayMs: 50, hangFrom: 1 });
  try {
    const run = beginChatRun(env.sessionId, 'rm-c');
    let stopped = null;
    const started = Date.now();
    const exec = executeChatRun(run, undefined, (signal) => env.agent({ signal }), (r) => { stopped = r; });
    const winner = await Promise.race([exec.then(() => 'done', () => 'threw'), sleep(5000).then(() => 'timeout')]);
    const ms = Date.now() - started;
    check('C hanging call is cut after deadline + grace', winner === 'done' && ms < 4000, `${winner} after ${ms}ms`);
    check('C stop reason is deadline', stopped?.stopReason === 'deadline', `stopReason=${stopped?.stopReason}`);
    if (winner === 'timeout') { cancelChatRun(env.sessionId, 'rm-c'); await exec.catch(() => {}); }
  } finally { env.close(); }
});

// D) a user 「이어서」 is a new ChatRun with a fresh deadline
{
  const a = beginChatRun('rm-d', 'rm-d1');
  await executeChatRun(a, undefined, async () => sleep(30), () => {});
  const b = beginChatRun('rm-d', 'rm-d2');
  await executeChatRun(b, undefined, async () => {}, () => {});
  check('D resumed run gets a fresh 120 min deadline',
    b.clock.startedAt >= a.clock.startedAt + 30 && b.clock.deadlineAt - b.clock.startedAt === 120 * 60_000);
}

// E) stop-all on shutdown
if (typeof chatRuns.stopAllChatRuns !== 'function') {
  check('E stopAllChatRuns exists', false);
} else {
  const stoppedIds = [];
  const cooperative = beginChatRun('rm-e1', 'rm-e1');
  const stubborn = beginChatRun('rm-e2', 'rm-e2');
  const p1 = executeChatRun(cooperative, undefined, (signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')), { once: true });
  }), (r) => stoppedIds.push(r.sessionId));
  const p2 = executeChatRun(stubborn, undefined, async () => { await sleep(1200); }, (r) => stoppedIds.push(r.sessionId));
  const res = await chatRuns.stopAllChatRuns({ reason: 'shutdown', waitMs: 400 });
  check('E cooperative run is stopped', res.stopped.includes('rm-e1') && stoppedIds.includes('rm-e1'), JSON.stringify(res));
  check('E stubborn run is reported unconfirmed', res.unconfirmed.includes('rm-e2'), JSON.stringify(res));
  check('E stop reason is shutdown', cooperative.stopReason === 'shutdown' && stubborn.stopReason === 'shutdown');
  await Promise.allSettled([p1, p2]);
  const idle = await chatRuns.stopAllChatRuns({ reason: 'shutdown', waitMs: 400 });
  check('E idle stop-all returns nothing', idle.stopped.length === 0 && idle.unconfirmed.length === 0);
  check('E stopped notices name the reason',
    /시간 제한/.test(chatRuns.stoppedRunNotice('deadline', 120 * 60_000)) && /종료/.test(chatRuns.stoppedRunNotice('shutdown'))
    && chatRuns.stoppedRunNotice('user') === '');
}

if (failures.length) {
  console.log(`verify-run-manager: FAIL (${failures.length})`);
  process.exit(1);
}
console.log('verify-run-manager: OK');
