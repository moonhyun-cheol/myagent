#!/usr/bin/env node
/**
 * N1 / B50 — request size accounting for the agent context gate.
 *  U) Token estimate: Korean text is not chars / 4; tool definitions are counted.
 *  A) Context gate uses the token estimate (Korean payload, tool definitions, cache-stable rebuild).
 *  C) Calibration: the provider's reported input tokens correct the next estimate.
 *  O) Context-overflow errors are recognised by failure class (status + provider category).
 *  E1) Fake model that reports real input tokens: the run rebuilds before the model limit
 *      instead of ending in HTTP 400.
 *  E2) The app believes the window is larger than the model's: the first context-length
 *      400 recalibrates, rebuilds the request and retries the same step once.
 * Uses core/dist. Collects every failure before exiting.
 */
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => pathToFileURL(join(productRoot, 'core', 'dist', rel)).href;

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else { failures.push(name); console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const pct = (n) => (typeof n === 'number' ? n.toFixed(2) : String(n));

const assembler = await import(dist('agent/agent-context-assembler.js'));
const { AgentEvidenceStore } = await import(dist('agent/agent-evidence-store.js'));
let usage = null;
try { usage = await import(dist('agent/agent-context-usage.js')); } catch (error) {
  check('U0 agent-context-usage module exists', false, String(error?.code || error?.message || error));
}

// 15 Hangul syllables + 5 spaces = 20 chars.
const KOREAN = '한국어 문장으로 된 작업 기록입니다 ';
const tmpRoot = mkdtempSync(join(tmpdir(), 'cqr-context-usage-'));
const newStore = (id) => new AgentEvidenceStore({ cqrRoot: tmpRoot, runId: id });

// U) estimates
if (usage) {
  const ko = KOREAN.repeat(1000);
  const en = 'plain english words in a sentence '.repeat(1000);
  const koTokens = usage.estimateTextTokens(ko);
  const enTokens = usage.estimateTextTokens(en);
  check('U5 test text is Hangul (file encoding)', /^[가-힣 ]+$/.test(KOREAN) && KOREAN.length === 20, JSON.stringify(KOREAN));
  check('U1 Korean counts about one token per syllable', koTokens >= ko.replace(/\s/g, '').length * 0.9, `chars=${ko.length} tokens=${koTokens}`);
  check('U2 English stays near chars/3..4', enTokens >= en.length / 4 && enTokens <= en.length / 2.5, `chars=${en.length} tokens=${enTokens}`);
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'x'.repeat(30_000), parameters: { type: 'object' } } }];
  check('U3 tool definitions are counted', usage.estimateToolsTokens(tools) >= 30_000 / 4, `tokens=${usage.estimateToolsTokens(tools)}`);
  check('U4 tool estimate is stable per array', usage.estimateToolsTokens(tools) === usage.estimateToolsTokens(tools));
}

// A) assembler: Korean payload + tool definitions
const sys = { role: 'system', content: 'SYSTEM' };
{
  // ~110K chars of Korean prose: the old gate saw 110K / (120K*4) = 23%; real tokens are near the 120K window.
  const koMessages = [sys, { role: 'user', content: 'req' }, { role: 'assistant', content: KOREAN.repeat(5_500) }];
  const r = assembler.prepareAgentContextForRequest({
    phase: 'work', messages: koMessages, userMessage: 'req', evidenceStore: newStore('ko'), modelId: 'unlisted/default-window',
  });
  check('A1 Korean-heavy payload near the window is rebuilt', r.action !== 'unchanged', `action=${r.action} utilization=${pct(r.utilization)}`);
  check('A2 result reports token figures', typeof r.usedTokens === 'number' && typeof r.budgetTokens === 'number', `usedTokens=${r.usedTokens}`);
}
{
  const ascii = [sys, { role: 'user', content: 'req' }, { role: 'assistant', content: 'a'.repeat(120_000) }];
  const without = assembler.prepareAgentContextForRequest({
    phase: 'work', messages: ascii, userMessage: 'req', evidenceStore: newStore('t0'), modelId: 'unlisted/default-window',
  });
  const withTools = assembler.prepareAgentContextForRequest({
    phase: 'work', messages: ascii, userMessage: 'req', evidenceStore: newStore('t1'), modelId: 'unlisted/default-window',
    toolTokens: 70_000,
  });
  check('A3 same messages without tools stay unchanged', without.action === 'unchanged', `action=${without.action} u=${pct(without.utilization)}`);
  check('A4 tool definitions push the request over the trigger', withTools.action !== 'unchanged', `action=${withTools.action} u=${pct(withTools.utilization)}`);
  if (withTools.action !== 'unchanged') {
    const next = assembler.prepareAgentContextForRequest({
      phase: 'work', messages: withTools.messages, userMessage: 'req', evidenceStore: newStore('t1'), modelId: 'unlisted/default-window',
      toolTokens: 70_000,
    });
    check('A5 the step after a rebuild does not rebuild again (cache stays)', next.action === 'unchanged', `u=${pct(next.utilization)}`);
  }
}

// C) calibration from provider usage
if (usage) {
  usage.resetContextCalibration();
  const model = 'unlisted/calibrated';
  const msgs = [sys, { role: 'user', content: 'req' }, { role: 'assistant', content: 'b'.repeat(150_000) }];
  const before = assembler.prepareAgentContextForRequest({ phase: 'work', messages: msgs, userMessage: 'req', evidenceStore: newStore('c0'), modelId: model });
  usage.recordContextUsage({ modelId: model, estimatedTokens: before.rawTokens, actualTokens: Math.round(before.rawTokens * 2.5) });
  const after = assembler.prepareAgentContextForRequest({ phase: 'work', messages: msgs, userMessage: 'req', evidenceStore: newStore('c1'), modelId: model });
  check('C1 uncalibrated request is below the trigger', before.action === 'unchanged', `u=${pct(before.utilization)}`);
  check('C2 reported tokens raise the next estimate', after.utilization > before.utilization * 2, `${pct(before.utilization)} -> ${pct(after.utilization)}`);
  check('C3 calibrated request over the trigger is rebuilt', after.action !== 'unchanged', `action=${after.action}`);
  const other = assembler.prepareAgentContextForRequest({ phase: 'work', messages: msgs, userMessage: 'req', evidenceStore: newStore('c2'), modelId: 'unlisted/other' });
  check('C4 calibration is per model', other.action === 'unchanged', `u=${pct(other.utilization)}`);
  check('C5 Messages API input excludes cache reads', usage.actualInputTokens({ prompt_tokens: 100, cached_tokens: 5_000, cache_write_tokens: 50 }, 'messages') === 5_150);
  check('C6 Chat/Responses input already includes cache reads', usage.actualInputTokens({ prompt_tokens: 6_000, cached_tokens: 5_000 }, 'responses') === 6_000);
  usage.resetContextCalibration();
}

// O) overflow classification
if (usage) {
  const http = (status, message) => Object.assign(new Error(message), { status });
  check('O1 Responses 400 with category context_length', usage.isContextOverflowError(http(400, 'RESPONSES_HTTP_400: Provider returned error {"category":"context_length","reason":"context_length"}')));
  check('O2 Chat 400 maximum context length', usage.isContextOverflowError(http(400, "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.")));
  check('O3 413 request too large', usage.isContextOverflowError(http(413, 'HTTP 413: request entity too large')));
  check('O4 503 is not overflow', !usage.isContextOverflowError(http(503, 'HTTP 503: maximum context length')));
  check('O5 400 authentication is not overflow', !usage.isContextOverflowError(http(400, 'HTTP 400: invalid api key')));
}

// E) fake model end to end
const codeAgent = await import(dist('agent/code-agent.js'));
const providerStoreMod = await import(dist('providers/provider-store.js'));

/** Reports body bytes as input tokens (denser than the app's estimate); 400 above `limit`. */
function startMockLlm({ limit, toolCalls = 6 }) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !/chat\/completions/.test(req.url || '')) { res.writeHead(404); res.end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw || '{}');
    const tokens = Buffer.byteLength(raw);
    const view = raw.includes('## Runtime context view');
    if (tokens > limit) {
      calls.push({ tokens, view, status: 400 });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `This model's maximum context length is ${limit} tokens. However, your messages resulted in ${tokens} tokens.`, type: 'invalid_request_error', code: 'context_length_exceeded' } }));
      return;
    }
    calls.push({ tokens, view, status: 200, stream: body.stream === true });
    const index = calls.filter((c) => c.status === 200).length;
    const message = index <= toolCalls
      ? { role: 'assistant', content: null, tool_calls: [{ id: `r${index}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `f${index}.md` }) } }] }
      : { role: 'assistant', content: 'DONE_ALL_FILES' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-cu', object: 'chat.completion', model: body.model || 'mock-cu',
      choices: [{ index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }],
      usage: { prompt_tokens: tokens, completion_tokens: 5, total_tokens: tokens + 5 },
    }));
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    calls,
    close: () => { server.closeAllConnections?.(); server.close(); },
  })));
}

async function runScenario(name, limit) {
  usage?.resetContextCalibration?.();
  const cqrRoot = mkdtempSync(join(tmpdir(), `cqr-context-${name}-`));
  mkdirSync(join(cqrRoot, 'data', 'vault'), { recursive: true });
  const workspace = join(cqrRoot, 'workspace');
  mkdirSync(workspace, { recursive: true });
  for (let i = 1; i <= 8; i += 1) writeFileSync(join(workspace, `f${i}.md`), `# 파일 ${i}\n${KOREAN.repeat(700)}\n`);
  const mock = await startMockLlm({ limit });
  try {
    const store = new providerStoreMod.ProviderStore(join(cqrRoot, 'data', 'vault', 'provider-keys.json'), cqrRoot);
    const list = store.createUserProvider({ name: 'Context Usage Mock', base_url: mock.baseUrl, model_id: 'mock-cu', api_key: 'sk-mock', compatibility: 'openai' });
    const providerId = list.find((p) => p.user_defined)?.id || list[list.length - 1]?.id;
    let result; let error;
    try {
      result = await codeAgent.runCodeAgent({
        workspaceRoot: workspace, cqrRoot, userMessage: '파일 f1~f6을 차례로 읽고 요약해줘', systemPrompt: 'You are MY Agent code agent.',
        history: [], providerId, modelId: 'mock-cu', providerStore: store, nasWriteConsent: false,
        sessionId: `context-usage-${name}-${Date.now()}`, forceToolPack: 'web_dev',
        onToolApproval: async () => true, onStatus: () => {}, onStepBudgetExhausted: async () => ({ extend: 0, stopReason: 'stop' }),
      });
    } catch (e) { error = e; }
    return { result, error, calls: mock.calls };
  } finally {
    mock.close();
    try { rmSync(cqrRoot, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

// status:sizeK, v = rebuilt context view, s = streamed attempt
const trace = (calls) => calls.map((c) => `${c.status}:${Math.round(c.tokens / 1000)}K${c.view ? 'v' : ''}${c.stream ? 's' : ''}`).join(',');
{
  // App window: default 128K (-8K reserve). The model limit matches: 128K "tokens" (= body bytes).
  const { result, error, calls } = await runScenario('e1', 128_000);
  console.log(`     E1 trace ${trace(calls)}`);
  const overflowed = calls.filter((c) => c.status === 400).length;
  check('E1 run finishes without a model error', !error, String(error?.message ?? '').slice(0, 160));
  check('E1 no request exceeded the model limit', overflowed === 0, trace(calls));
  check('E1 the request was rebuilt before the limit', calls.some((c) => c.view), trace(calls));
  check('E1 final answer arrives', /DONE_ALL_FILES/.test(JSON.stringify(result ?? {})), trace(calls));
}
{
  // The model's real window (70K) is far below what the app assumes (128K).
  const { result, error, calls } = await runScenario('e2', 70_000);
  console.log(`     E2 trace ${trace(calls)}`);
  const firstOverflow = calls.findIndex((c) => c.status === 400);
  const afterOverflow = firstOverflow >= 0 ? calls[firstOverflow + 1] : undefined;
  check('E2 run finishes despite the first context-length 400', !error, String(error?.message ?? '').slice(0, 160));
  check('E2 overflow is retried with a rebuilt, smaller request',
    Boolean(afterOverflow && afterOverflow.status === 200 && afterOverflow.view && afterOverflow.tokens < calls[firstOverflow].tokens), trace(calls));
  check('E2 later steps stay under the real window (learned)', calls.filter((c) => c.status === 400).length <= 1, trace(calls));
  check('E2 final answer arrives', /DONE_ALL_FILES/.test(JSON.stringify(result ?? {})), trace(calls));
}

try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* temp */ }
if (failures.length) {
  console.log(`verify-context-usage: ${failures.length} failure(s)`);
  process.exit(1);
}
console.log('verify-context-usage: ok');
