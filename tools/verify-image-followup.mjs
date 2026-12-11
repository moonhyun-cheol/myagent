#!/usr/bin/env node
/**
 * Image follow-ups and image size (E-1, E-2, I-1, I-3). Uses core/dist; no network.
 *  E1  image mode: an edit follow-up sends the previous generated image as a reference
 *  E2  the agent can list and fetch images this conversation generated
 *  I1  model-bound images are shrunk once (large → 1568px JPEG, small/GIF unchanged)
 *  I3  finished replay chains drop inline images
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';

process.env.MY_AGENT_LLM_USAGE_STORE = 'jsonl'; // Windows must not hold a SQLite handle during cleanup.
const usageDir = mkdtempSync(path.join(os.tmpdir(), 'verify-image-followup-usage-'));
process.env.MY_AGENT_LLM_USAGE_LOG_DIR = usageDir;
const dist = new URL('../core/dist/', import.meta.url);
const load = (p) => import(new URL(p, dist));
const ctxMod = await load('chat/modes/image-edit-context.js');
const { handleImageGenMode } = await load('chat/modes/image-gen.js');
const catalog = await load('agent/conversation-image-catalog.js');
const { executeAgentTool } = await load('agent/agent-tool-execute.js');
const shrink = await load('agent/model-image-shrink.js');
const usage = await load('agent/agent-context-usage.js');
const compaction = await load('sessions/session-compaction.js');
const { fetchWithUsage } = await load('providers/llm-usage-log.js');

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`ok   ${name}`); }
  catch (e) { fails.push(name); console.log(`FAIL ${name}: ${e?.message ?? e}`); }
}

function png(width, height, noisy = false) {
  const c = createCanvas(width, height);
  const g = c.getContext('2d');
  g.fillStyle = '#3366cc'; g.fillRect(0, 0, width, height);
  if (noisy) {
    const img = g.getImageData(0, 0, width, height);
    for (let i = 0; i < img.data.length; i += 4) { img.data[i] = (i * 7) % 251; img.data[i + 1] = (i * 13) % 241; img.data[i + 2] = (i * 3) % 239; }
    g.putImageData(img, 0, 0);
  }
  return c.toBuffer('image/png');
}

const root = mkdtempSync(path.join(os.tmpdir(), 'verify-image-followup-'));
const sessionId = 'sess_img_1';
const imageOut = path.join(root, 'data', 'outputs', 'images');
mkdirSync(path.join(imageOut, sessionId), { recursive: true });
mkdirSync(path.join(root, 'data', 'cache'), { recursive: true });
writeFileSync(path.join(root, 'data', 'cache', 'openrouter-images-models.json'), JSON.stringify({
  version: 2, data: [{ id: 'test/edit-model', name: 'Edit', references: { min: 0, max: 4 } }, { id: 'test/no-ref', name: 'NoRef', references: { min: 0, max: 0 } }],
}));
const prevPng = png(64, 64);
writeFileSync(path.join(imageOut, sessionId, 'prev01.png'), prevPng);
const prevUrl = `/outputs/images/${sessionId}/prev01.png`;

function sessionStore(messages) {
  const appended = [];
  return { appended, load: () => ({ id: sessionId, messages: [...messages, ...appended] }), append: (_id, m) => { appended.push(m); return {}; } };
}
const history = [
  { role: 'user', content: '파란 배경의 고양이 로고', at: '2026-12-09T00:00:00Z' },
  { role: 'assistant', content: '이미지를 생성했습니다.', mode: 'image_gen', image_urls: [prevUrl], media: [{ kind: 'image', url: prevUrl, mime: 'image/png', bytes: prevPng.length, sha256: 'x' }], media_prompt: '파란 배경의 고양이 로고, 미니멀' },
  { role: 'user', content: '배경만 빨갛게 바꿔줘' },
];
const providerStore = { getDefinition: () => ({ base_url: 'https://openrouter.ai/api/v1' }), getSecret: () => ({ api_key: 'sk-test' }) };
const resolved = (modelId) => ({ route: { type: 'provider', providerId: 'or', modelId, baseUrl: 'https://openrouter.ai/api/v1' }, display: modelId });
const outPng = png(32, 32).toString('base64');

async function runImageTurn({ decision, throwDecision = false, attachmentIds = [], modelId = 'test/edit-model', messages = history }) {
  const bodies = [];
  const interpreterCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ data: [{ b64_json: outPng }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const cloudChat = { complete: async (_p, user, _a, _h, system) => {
    interpreterCalls.push({ user, system });
    if (throwDecision) throw new Error('interpreter down');
    return { content: JSON.stringify(decision) };
  } };
  const store = sessionStore(messages);
  const attachments = {
    get: (id) => (id === 'att1' ? { mime: 'image/png', stored_path: '' } : null),
    readBytes: (id) => (id === 'att1' ? png(16, 16) : null),
  };
  try {
    const res = await handleImageGenMode({
      attachments, cloudChat, imageBackend: {}, providerStore, sessionStore: store, cqrRoot: root, imageOut,
      sessionId, message: messages[messages.length - 1].content, routing: { mode: 'image_gen' }, resolved: resolved(modelId), attachmentIds,
    });
    return { res, bodies, interpreterCalls, stored: store.appended.at(-1) };
  } finally { globalThis.fetch = realFetch; }
}

await check('E1-h chat-image (custom) connection: interpreter call is logged as image generation, not chat', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ model: 'google/gemini-2.5-flash-lite', choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 300, completion_tokens: 30, cost: 0.00004 } });
  const calls = [];
  const cloudChat = { complete: async (_p, user) => {
    calls.push(user);
    const res = await fetchWithUsage('https://example.test/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'google/gemini-2.5-flash-lite' }) });
    await res.text();
    if (calls.length === 1) return { content: JSON.stringify({ mode: 'edit', prompt: '배경만 빨간색' }) };
    throw new Error('image backend down');
  } };
  const customStore = { getDefinition: () => ({ base_url: 'https://example.test/v1', custom: true }), getSecret: () => ({ api_key: 'sk-test' }) };
  try {
    await handleImageGenMode({
      attachments: { get: () => null, readBytes: () => null }, cloudChat, imageBackend: {}, providerStore: customStore,
      sessionStore: sessionStore(history), cqrRoot: root, imageOut, sessionId, message: history.at(-1).content,
      routing: { mode: 'image_gen' }, resolved: { route: { type: 'provider', providerId: 'owui', modelId: 'chat-image' }, display: 'chat-image' }, attachmentIds: [],
    });
  } catch { /* the failed image call may surface; only the usage rows matter here */ }
  finally { globalThis.fetch = realFetch; }
  assert.ok(calls.length >= 1, 'interpreter was not called');
  const finish = readdirSync(usageDir).flatMap((f) => readFileSync(path.join(usageDir, f), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)).filter((r) => r.event === 'finish');
  assert.ok(finish.length >= 1, 'no usage rows');
  assert.deepEqual([...new Set(finish.map((r) => r.purpose))], ['image']);
  assert.equal(finish[0].session_id, sessionId);
});
await check('E1-a previous image found with stored media_prompt; foreign segment rejected', () => {
  const prev = ctxMod.findPreviousGeneratedImage(history, imageOut, sessionId);
  assert.equal(prev?.url, prevUrl);
  assert.equal(prev?.prompt, '파란 배경의 고양이 로고, 미니멀');
  assert.equal(ctxMod.resolveSessionImageFile(imageOut, sessionId, '/outputs/images/other/prev01.png'), null);
  assert.equal(ctxMod.resolveSessionImageFile(imageOut, sessionId, `/outputs/images/${sessionId}/..%2Fx.png`), null);
});
await check('E1-b reply parser: edit / new / garbage', () => {
  assert.deepEqual(ctxMod.parseFollowUpReply('{"mode":"edit","prompt":"배경을 빨강으로, 나머지 유지"}', 'm'), { edit: true, prompt: '배경을 빨강으로, 나머지 유지' });
  assert.deepEqual(ctxMod.parseFollowUpReply('```json\n{"mode":"new","prompt":"x"}\n```', 'orig'), { edit: false, prompt: 'orig' });
  assert.equal(ctxMod.parseFollowUpReply('sure!', 'm'), null);
});
await check('E1-c edit follow-up sends the previous image as reference + preserves exact user edit prompt', async () => {
  const r = await runImageTurn({ decision: { mode: 'edit', prompt: '이전 이미지에서 배경만 빨간색으로 바꾸고 나머지는 그대로' } });
  assert.equal(r.interpreterCalls.length, 1);
  assert.match(r.interpreterCalls[0].user, /PREVIOUS_PROMPT/);
  assert.equal(r.bodies.length, 1);
  assert.equal(r.bodies[0].input_references?.length, 1);
  assert.equal(r.bodies[0].input_references[0].image_url.url, `data:image/png;base64,${prevPng.toString('base64')}`);
  assert.equal(r.bodies[0].prompt, '배경만 빨갛게 바꿔줘');
  assert.match(r.stored.content, /이전에 생성한 이미지를 참고로/);
  assert.equal(r.stored.media_prompt, '배경만 빨갛게 바꿔줘');
});
await check('E1-d new-picture follow-up sends no reference and the message unchanged', async () => {
  const r = await runImageTurn({ decision: { mode: 'new', prompt: 'ignored' } });
  assert.equal(r.bodies[0].input_references, undefined);
  assert.equal(r.bodies[0].prompt, '배경만 빨갛게 바꿔줘');
});
await check('E1-e explicit attachment wins: no interpreter call, attachment is the only reference', async () => {
  const r = await runImageTurn({ decision: { mode: 'edit', prompt: 'x' }, attachmentIds: ['att1'] });
  assert.equal(r.interpreterCalls.length, 0);
  assert.equal(r.bodies[0].input_references?.length, 1);
  assert.notEqual(r.bodies[0].input_references[0].image_url.url, `data:image/png;base64,${prevPng.toString('base64')}`);
});
await check('E1-f interpreter failure: halts paid image generation and asks user to confirm', async () => {
  const r = await runImageTurn({ throwDecision: true });
  assert.equal(r.bodies.length, 0);
  assert.match(r.stored.content, /유료 생성을 멈췄습니다/);
});
await check('E1-g model without reference support: no interpreter call', async () => {
  const r = await runImageTurn({ decision: { mode: 'edit', prompt: 'x' }, modelId: 'test/no-ref' });
  assert.equal(r.interpreterCalls.length, 0);
  assert.equal(r.bodies[0].input_references, undefined);
});
await check('E1-h first image of a conversation: no interpreter call', async () => {
  const r = await runImageTurn({ decision: { mode: 'edit', prompt: 'x' }, messages: [{ role: 'user', content: '고양이' }] });
  assert.equal(r.interpreterCalls.length, 0);
});

await check('E2-a catalog lists generated images with generated:<file> ids', () => {
  const entries = catalog.buildConversationImageCatalog(history);
  const gen = entries.find((e) => e.generated);
  assert.equal(gen?.attachment_id, 'generated:prev01.png');
  assert.match(catalog.formatConversationImageCatalogNote(entries), /generated by an image model/);
  assert.equal(catalog.generatedImageFileOfId('generated:../x.png'), null);
});
await check('E2-b conversation_image_get returns the generated image of this session only', async () => {
  const call = (id, sid) => executeAgentTool(root, { id: 'c1', type: 'function', function: { name: 'conversation_image_get', arguments: JSON.stringify({ attachment_id: id }) } }, {}, { cqrRoot: root, sessionId: sid });
  const ok = await call('generated:prev01.png', sessionId);
  assert.equal(JSON.parse(ok.output).ok, true);
  assert.equal(ok.followUpImage, `data:image/png;base64,${prevPng.toString('base64')}`);
  const other = await call('generated:prev01.png', 'sess_other');
  assert.equal(JSON.parse(other.output).ok, false);
  assert.equal(other.followUpImage, undefined);
  const traversal = await call('generated:..\\..\\x.png', sessionId);
  assert.equal(JSON.parse(traversal.output).ok, false);
});

await check('I1-a large image → 1568px JPEG, much smaller', async () => {
  const big = png(3000, 2000, true);
  const r = await shrink.shrinkImageForModel(`data:image/png;base64,${big.toString('base64')}`);
  assert.equal(r.changed, true);
  assert.match(r.url, /^data:image\/jpeg;base64,/);
  assert.ok(r.afterBytes < r.beforeBytes, `${r.beforeBytes} → ${r.afterBytes}`);
  const { readImageSize } = await load('agent/decision-image-fit.js');
  const size = readImageSize(Buffer.from(r.url.split(',')[1], 'base64'));
  assert.equal(Math.max(size.width, size.height), 1568);
  const again = await shrink.shrinkImageForModel(`data:image/png;base64,${big.toString('base64')}`);
  assert.equal(again.url, r.url, 'same input → same bytes (cache-stable)');
});
await check('I1-b small image and GIF pass unchanged; no canvas → unchanged', async () => {
  const small = `data:image/png;base64,${png(200, 200).toString('base64')}`;
  assert.equal((await shrink.shrinkImageForModel(small)).url, small);
  const gif = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  assert.equal((await shrink.shrinkImageForModel(gif)).url, gif);
  shrink.setModelImageCanvasForTest(null);
  const big = `data:image/png;base64,${png(2000, 1800, true).toString('base64')}`;
  assert.equal((await shrink.shrinkImageForModel(big)).url, big);
  shrink.setModelImageCanvasForTest(undefined);
});
await check('I1-c token estimate counts an image part', () => {
  const t = usage.estimateMessagesTokens([{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]);
  assert.ok(t >= usage.IMAGE_PART_TOKENS, String(t));
});
await check('I1-d >20MB 4K generated PNG is found, fitted at full 4K resolution for edit, and readable via conversation_image_get', async () => {
  const { randomFillSync } = await import('node:crypto');
  const { readImageSize } = await load('agent/decision-image-fit.js');
  const w = 3400, h = 1900;
  const c4k = createCanvas(w, h);
  const g4k = c4k.getContext('2d');
  const raw = g4k.createImageData(w, h);
  randomFillSync(raw.data);
  for (let i = 3; i < raw.data.length; i += 4) raw.data[i] = 255;
  g4k.putImageData(raw, 0, 0);
  const png4k = c4k.toBuffer('image/png');
  assert.ok(png4k.length > 20 * 1024 * 1024 && png4k.length <= 25 * 1024 * 1024, `expected 20-25 MiB 4K PNG, got ${png4k.length}`);
  const file4k = 'prev4k.png';
  const url4k = `/outputs/images/${sessionId}/${file4k}`;
  writeFileSync(path.join(imageOut, sessionId, file4k), png4k);
  const hist4k = [
    { role: 'user', content: '4K 풍경 생성', at: '2026-12-11T00:00:00Z' },
    { role: 'assistant', content: '이미지를 생성했습니다.', mode: 'image_gen', image_urls: [url4k], media: [{ kind: 'image', url: url4k, mime: 'image/png', bytes: png4k.length, sha256: 'y' }], media_prompt: '4K 설산 풍경' },
    { role: 'user', content: '하늘에 노을만 추가해줘' },
  ];
  const found = ctxMod.findPreviousGeneratedImage(hist4k, imageOut, sessionId, url4k);
  assert.equal(found?.url, url4k, '20-25 MiB 4K PNG must not be skipped by findPreviousGeneratedImage');
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ data: [{ b64_json: outPng }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await handleImageGenMode({
      attachments: { get: () => null, readBytes: () => null },
      cloudChat: { complete: async () => ({ content: '{}' }) },
      imageBackend: {},
      providerStore,
      sessionStore: sessionStore(hist4k),
      cqrRoot: root,
      imageOut,
      sessionId,
      message: '하늘에 노을만 추가해줘',
      routing: { mode: 'image_gen' },
      resolved: resolved('test/edit-model'),
      attachmentIds: [],
      mediaOptions: { followUpMode: 'edit', targetUrl: url4k },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(bodies.length, 1);
  const refUrl = bodies[0].input_references?.[0]?.image_url?.url ?? '';
  assert.match(refUrl, /^data:image\/jpeg;base64,/, 'oversized 4K PNG re-encoded as high-quality JPEG');
  const refBytes = Buffer.from(refUrl.split(',')[1], 'base64');
  assert.ok(refBytes.length < 20 * 1024 * 1024, `fitted bytes within 20 MiB: ${refBytes.length}`);
  assert.deepEqual(readImageSize(refBytes), { width: w, height: h }, 'preserves exact 4K pixel dimensions');
  const toolRes = await executeAgentTool(
    root,
    { id: 'c4k', type: 'function', function: { name: 'conversation_image_get', arguments: JSON.stringify({ attachment_id: `generated:${file4k}` }) } },
    {},
    { cqrRoot: root, sessionId },
  );
  assert.equal(JSON.parse(toolRes.output).ok, true, 'conversation_image_get accepts <=25 MiB generated 4K PNG');
});

await check('I3 finished replay chain with images is dropped; without images untouched', () => {
  const base = { version: 1, mode: 'client_replay', provider_id: 'p', model_id: 'm', next_message_index: 5, updated_at: 'x', usage: { input_tokens: 9 }, request_contract: { version: 1 } };
  const withImg = { ...base, replay_items: [{ role: 'user', content: [{ type: 'input_text', text: 'a' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] };
  const next = compaction.dropReplayImages(withImg, 'now');
  assert.equal(next.replay_items, undefined);
  assert.equal(next.request_contract, undefined);
  assert.equal(next.next_message_index, 0);
  assert.deepEqual(next.usage, { input_tokens: 9 });
  assert.equal(compaction.dropReplayImages({ ...base, replay_items: [{ role: 'user', content: [{ type: 'input_text', text: 'a' }] }] }), null);
});

// The usage log DB may still hold a handle on Windows; a leftover temp dir is harmless.
try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
try { rmSync(usageDir, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\n${pass}/${pass + fails.length} passed`);
if (fails.length) process.exit(1);
