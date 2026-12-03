import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRouterChatCapability, refreshOpenRouterChatCatalog } from '../core/dist/models/openrouter-chat-catalog.js';
import { buildModelPicker, encodeProviderModelPick } from '../core/dist/models/model-picker.js';
import { modelReasoningCapability } from '../core/dist/providers/reasoning-levels.js';
import { resolveSessionReasoningEffort } from '../core/dist/providers/harness-policy.js';
import { chatCompletion, chatCompletionStream, chatCompletionWithTools } from '../core/dist/providers/openai-compatible.js';

const root = mkdtempSync(path.join(tmpdir(), 'my-agent-or-chat-'));
const offline = mkdtempSync(path.join(tmpdir(), 'my-agent-or-offline-'));
const base = 'https://openrouter.ai/api/v1';
const model = 'vendor/claude-unrecognized';
const textOnly = 'vendor/gpt-5-chat';
const any = 'vendor/reasoning-all';
const rows = [
  { id: model, reasoning: { supported_efforts: ['high', 'minimal', 'none'] }, supported_parameters: ['reasoning', 'tools'], architecture: { input_modalities: ['text', 'image'] } },
  { id: textOnly, supported_parameters: [], architecture: { input_modalities: ['text'] } },
  { id: any, reasoning: { supported_efforts: null } },
  { id: 'vendor/fixed', reasoning: { mandatory: true } },
];
const post = [];
let catalogCalls = 0;
let down = false;
let failStream = false;
let respondWithTool = false;
const fetchOriginal = fetch;
const initial = [{ role: 'user', content: 'hello' }];
const tool = { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } };
const image = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,cG5n' } }] }];
const options = { wireApi: 'responses', catalogRoot: root };
globalThis.fetch = async (url, init) => {
  if (String(url) === `${base}/models`) {
    if (!init?.headers) catalogCalls++;
    return Response.json(down ? { error: 'offline' } : { data: rows }, { status: down ? 503 : 200 });
  }
  assert.match(String(url), /\/api\/v1\/responses$/);
  const body = JSON.parse(init.body);
  post.push(body);
  const output = respondWithTool
    ? [{ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' }]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }];
  const response = { id: `resp_${post.length}`, model: body.model, status: 'completed', output };
  if (!body.stream) return Response.json(response);
  if (failStream) return new Response(`data: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error' } } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  return new Response([
    { type: 'response.output_text.delta', delta: 'ok' },
    { type: 'response.completed', response },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
};
try {
  await Promise.all([refreshOpenRouterChatCatalog(base, root), refreshOpenRouterChatCatalog(base, root)]);
  assert.equal(catalogCalls, 1);
  const file = 'data/cache/openrouter-chat-models.json';
  mkdirSync(path.join(offline, 'data/cache'), { recursive: true });
  writeFileSync(path.join(offline, file), readFileSync(path.join(root, file)));
  down = true;
  await refreshOpenRouterChatCatalog(base, offline, true);
  assert.equal(openRouterChatCapability(base, model, offline).tools, true);
  down = false;
  const support = (id, url = base) => modelReasoningCapability(id, url, root).supported_efforts;
  assert.deepEqual(support(model), ['minimal', 'high']);
  assert.deepEqual(support(textOnly), []);
  assert.deepEqual(support('vendor/fixed'), []);
  assert.equal(support(any).length, 6);
  assert.deepEqual(support(`${model}:free`), []);
  assert.equal(support(textOnly, 'https://other.example/api/v1').length, 6);
  const def = { id: 'custom', base_url: base, custom: true, name: 'OpenRouter' };
  const secret = { api_key: 'mock-key', model_id: model };
  const picked = await buildModelPicker({ load: () => ({ models: [] }) }, { company_model_ids: [model, textOnly] }, {
    getDefinition: () => def, getSecret: () => secret, getDefaultId: () => 'custom', getConfiguredIds: () => ['custom'], listDefinitions: () => [def],
    resolveProvider: (_, id = model) => ({ def, secret, baseUrl: base, modelId: id }),
  }, { cqrRoot: root });
  assert.deepEqual(picked.options.find(x => x.value === encodeProviderModelPick('custom', model)).reasoning_capability.supported_efforts, support(model));
  assert.equal(picked.options.find(x => x.value === encodeProviderModelPick('custom', textOnly)).chat_capability.tools, false);
  assert.equal(resolveSessionReasoningEffort('auto', {}, { baseUrl: base, modelId: model, root }), null);
  assert.equal(resolveSessionReasoningEffort('high', {}, { baseUrl: base, modelId: model, root }), 'high');
  assert.equal(resolveSessionReasoningEffort('medium', {}, { baseUrl: base, modelId: model, root }), null);

  let tokens = '';
  await chatCompletionStream(base, 'mock-key', model, initial, delta => { tokens += delta; }, options);
  assert.equal(tokens, 'ok');
  assert.equal(post.at(-1).reasoning, undefined);
  await chatCompletion(base, 'mock-key', model, image, { ...options, reasoningEffort: 'high' });
  assert.equal(post.at(-1).reasoning.effort, 'high');
  assert.equal(post.at(-1).input[0].content[0].type, 'input_image');
  await chatCompletion(base, 'mock-key', textOnly, initial, { ...options, reasoningEffort: 'medium' });
  assert.equal(post.at(-1).reasoning, undefined);
  const before = post.length;
  await assert.rejects(chatCompletionWithTools(base, 'mock-key', textOnly, initial, [tool], options), { code: 'MODEL_TOOLS_UNSUPPORTED' });
  await assert.rejects(chatCompletion(base, 'mock-key', textOnly, image, options), { code: 'MODEL_IMAGE_INPUT_UNSUPPORTED' });
  assert.equal(post.length, before);

  const responsesState = { version: 1, provider_id: 'custom', model_id: model, mode: 'client_replay' };
  respondWithTool = true;
  const first = await chatCompletionWithTools(base, 'mock-key', model, initial, [tool], { ...options, responsesState });
  assert.equal(first.tool_calls[0].id, 'call_1');
  respondWithTool = false;
  const resumed = [...initial, { role: 'assistant', content: null, tool_calls: first.tool_calls }, { role: 'tool', tool_call_id: 'call_1', content: 'tool result' }];
  const replayOptions = { ...options, responsesState: JSON.parse(JSON.stringify(responsesState)) };
  await chatCompletionWithTools(base, 'mock-key', model, resumed, [tool], replayOptions);
  assert.equal(post.at(-1).input.filter(x => x.type === 'function_call_output').length, 1);
  assert.equal(post.at(-1).input.find(x => x.type === 'function_call_output').output, 'tool result');
  assert.equal(post.at(-1).previous_response_id, undefined);
  assert.equal(post.at(-1).store, false);
  failStream = true;
  await assert.rejects(chatCompletionStream(base, 'mock-key', model, initial, () => {}, options), /RESPONSES_FAILED/);
  console.log('verify-openrouter-chat-policy: official metadata, picker/wire agreement, streaming, tool resume, feature guards OK');
} finally {
  globalThis.fetch = fetchOriginal;
  rmSync(root, { recursive: true, force: true });
  rmSync(offline, { recursive: true, force: true });
}
