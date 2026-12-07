#!/usr/bin/env node
/**
 * B41: when a run stops on the step budget (or the budget card is refused), the
 * answer body says why it stopped, even if the last model turn was only a tool call.
 * Mock OpenAI-compatible LLM → runCodeAgent (core/dist). Needs a current core/dist.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => pathToFileURL(join(productRoot, 'core', 'dist', rel)).href;
const codeAgent = await import(dist('agent/code-agent.js'));
const providerStoreMod = await import(dist('providers/provider-store.js'));

/** Always answers with one more read_file call and no text. */
function startMockLlm(text) {
  const server = createServer(async (req, res) => {
    if (req.method === 'POST' && /chat\/completions/.test(req.url || '')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const n = (body.messages || []).filter((m) => m.role === 'tool').length;
      const message = {
        role: 'assistant',
        content: text,
        tool_calls: [{ id: `r${n}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) } }],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-stop', object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
        model: body.model || 'mock-stop', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function run({ text = null, onStepBudgetExhausted } = {}) {
  const cqrRoot = mkdtempSync(join(tmpdir(), 'cqr-stop-reason-'));
  mkdirSync(join(cqrRoot, 'data', 'vault'), { recursive: true });
  const workspace = join(cqrRoot, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'a.ts'), 'export const a = 1;\n');
  const mock = await startMockLlm(text);
  try {
    const store = new providerStoreMod.ProviderStore(join(cqrRoot, 'data', 'vault', 'provider-keys.json'), cqrRoot);
    const list = store.createUserProvider({
      name: 'Stop Reason Mock', base_url: mock.baseUrl, model_id: 'mock-stop', api_key: 'sk-mock', compatibility: 'openai',
    });
    const providerId = list.find((p) => p.user_defined)?.id || list[list.length - 1]?.id;
    return await codeAgent.runCodeAgent({
      workspaceRoot: workspace,
      cqrRoot,
      userMessage: 'a.ts를 읽어줘',
      systemPrompt: 'You are MY Agent code agent. Use tools only.',
      history: [],
      providerId,
      modelId: 'mock-stop',
      providerStore: store,
      nasWriteConsent: false,
      sessionId: `stop-reason-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      maxSteps: 2,
      forceToolPack: 'web_dev',
      onToolApproval: async () => true,
      ...(onStepBudgetExhausted ? { onStepBudgetExhausted } : {}),
      onStatus: () => {},
    });
  } finally {
    mock.server.close();
    // The usage log keeps its SQLite file open for the process; temp cleanup is best effort.
    try { rmSync(cqrRoot, { recursive: true, force: true }); } catch { /* left in temp */ }
  }
}

// 1) No budget handler: body names the step cap instead of an empty reply.
const plain = await run();
assert.match(String(plain.content), /멈춘 이유: 실행 단계 상한\(\d+ 스텝\)에 도달했습니다/, String(plain.content));
assert.doesNotMatch(String(plain.content), /응답이 비어 있습니다/);
assert.equal(plain.applicationNotice?.kind, 'continuation');

// 2) Budget card refused: the handler's stop reason reaches the body.
const refused = await run({ onStepBudgetExhausted: async () => ({ extend: 0, stopReason: '추가 실행 예산을 거절해 멈췄습니다.' }) });
assert.match(String(refused.content), /멈춘 이유: 추가 실행 예산을 거절해 멈췄습니다\./, String(refused.content));
assert.match(String(refused.applicationNotice?.message ?? ''), /추가 실행 예산을 거절해 멈췄습니다/);

// 3) Model text is kept and the reason is appended after it.
const withText = await run({ text: '중간 결과입니다.', onStepBudgetExhausted: async () => ({ extend: 0, stopReason: '확인 카드에 5분 동안 응답이 없어 멈췄습니다.' }) });
assert.match(String(withText.content), /^중간 결과입니다\.\n\n> 멈춘 이유: 확인 카드에 5분 동안 응답이 없어 멈췄습니다\./, String(withText.content));

console.log('verify-step-stop-reason: OK');
