import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildModelPicker, encodeProviderModelPick } from '../core/dist/models/model-picker.js';
import { getOpenRouterMediaCatalog, refreshOpenRouterMediaCatalogs } from '../core/dist/models/openrouter-media-catalog.js';
import { ChatOrchestrator } from '../core/dist/chat/chat-orchestrator.js';
import { handleImageGenMode } from '../core/dist/chat/modes/image-gen.js';
import { handleVideoGenMode } from '../core/dist/chat/modes/video-gen.js';
import { setModelPricingFileForTest } from '../core/dist/models/model-pricing.js';

const base = 'https://openrouter.ai/api/v1';
const banana = 'google/gemini-nano-banana-2.1';
const oldImage = 'google/gemini-3-pro-image';
const omni = 'google/gemini-omni-1.2-flash';
const veo = 'google/veo-3.1-fast';
const neutral = 'test/image-named-but-text';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]);
const def = { id: 'custom', custom: true, name: 'OpenRouter', base_url: base };
const secret = { api_key: 'fixture-key', model_id: neutral };
const providerStore = {
  getDefinition: () => def, getSecret: () => secret, getDefaultId: () => 'custom',
  getConfiguredIds: () => ['custom'], listDefinitions: () => [def],
  resolveProvider: (_, modelId = neutral) => ({ def, secret, modelId, baseUrl: def.base_url }),
};
const registry = { load: () => ({ models: [], default_llm_id: null }) };
const root = mkdtempSync(path.join(tmpdir(), 'openrouter-media-'));
const failedRoot = mkdtempSync(path.join(tmpdir(), 'openrouter-media-offline-'));
const oldFetch = globalThis.fetch;
const oldUsageStore = process.env.MY_AGENT_LLM_USAGE_STORE;
process.env.MY_AGENT_LLM_USAGE_STORE = 'jsonl'; // Windows must not hold a SQLite handle during cleanup.
const requests = [];
const json = (data, status = 200) => Response.json(data, { status });
let imageMode = 'inline';
/** Queued provider answers for the next video POSTs (FIFO); empty = completed. */
const videoPlan = [];
let videoPosts = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  requests.push({ url: u, ...init });
  if (u === `${base}/models`) return json({ data: [{ id: neutral }, { id: omni }] });
  if (u === `${base}/images/models`) return json({ data: [banana, oldImage].map((id) => ({ id, name: id, supported_parameters: { input_references: { type: 'range', min: 0, max: 1 } } })) });
  if (u === `${base}/videos/models`) return json({ data: [omni, veo].map((id) => ({ id, name: id, supported_durations: id === omni ? [6] : [4, 6], supported_aspect_ratios: id === omni ? ['9:16'] : ['16:9'], supported_resolutions: id === omni ? ['1080p'] : ['720p'], generate_audio: true, ...(id === veo ? { pricing_skus: { duration_seconds_without_audio: '0.1' } } : {}) })) });
  if (u === `${base}/images` && init.method === 'POST') {
    const body = JSON.parse(init.body);
    assert.ok([banana, oldImage].includes(body.model));
    assert.equal(body.reasoning, undefined);
    if (body.model === banana && imageMode === 'inline') assert.match(body.input_references[0].image_url.url, /^data:image\/png;base64,/);
    if (imageMode === 'reject') return json({ error: { message: 'blocked' } }, 404);
    return json({ data: [imageMode === 'inline' ? { b64_json: png, media_type: 'image/png' } : { url: 'https://cdn.example.com/i.png' }], usage: { cost: 0.04 } });
  }
  if (u === 'https://cdn.example.com/i.png') return new Response(Buffer.from(png, 'base64'));
  if (u === `${base}/videos` && init.method === 'POST') {
    const body = JSON.parse(init.body);
    assert.ok([omni, veo].includes(body.model));
    assert.equal(body.duration, body.model === veo ? 4 : undefined);
    assert.equal(body.aspect_ratio, body.model === veo ? '16:9' : undefined);
    assert.equal(body.resolution, body.model === veo ? '720p' : undefined);
    assert.equal(body.generate_audio, body.model === veo ? false : undefined);
    videoPosts += 1;
    const planned = videoPlan.shift();
    if (planned) return json({ id: `${body.model === omni ? 'omni' : 'veo'}-fail-${videoPosts}`, status: 'failed', error: planned });
    return json({ id: body.model === omni ? 'omni-job' : 'veo-job', status: 'completed', usage: { cost: 0.2 } });
  }
  if (u.startsWith(`${base}/videos/`) && u.includes('/content')) return new Response(mp4);
  throw new Error(`Unexpected fetch: ${u}`);
};
setModelPricingFileForTest(null);
try {
  const videoModels = [{ id: veo }];
  const selection = [oldImage, banana, veo, omni, neutral];
  const discovered = await buildModelPicker(registry, {}, providerStore, { cqrRoot: root, refreshRemote: true, videoModels });
  assert.ok(discovered.company_models.available.includes(banana), 'image-only catalog entry joins search');
  assert.ok(discovered.company_models.available.includes(omni));
  assert.ok(discovered.options.every((o) => o.value !== encodeProviderModelPick('custom', omni)), 'search does not automatically select');
  const hidden = await buildModelPicker(registry, { company_model_ids: selection }, providerStore, { cqrRoot: root });
  assert.ok(!hidden.company_models.available.includes(omni), 'general catalog cannot leak video into search without org');
  assert.ok(hidden.options.every((o) => o.value !== encodeProviderModelPick('custom', omni)), 'saved video hidden without org');
  const picked = await buildModelPicker(registry, { company_model_ids: selection }, providerStore, { cqrRoot: root, videoModels });
  const category = (id) => picked.options.find((opt) => opt.value === encodeProviderModelPick('custom', id))?.category;
  assert.equal(category(banana), 'image');
  assert.equal(category(omni), 'video');
  const contractOf = (id) => picked.options.find((opt) => opt.value === encodeProviderModelPick('custom', id))?.media_options;
  assert.equal(contractOf(banana).kind, 'image', 'image option carries its contract');
  assert.deepEqual(contractOf(banana).references, { min: 0, max: 1 });
  assert.equal(contractOf(omni).kind, 'video');
  assert.deepEqual(contractOf(veo).defaults, { duration: 4, resolution: '720p', aspect_ratio: '16:9', generate_audio: false }, 'shipped values only where the contract accepts them');
  assert.equal(contractOf(omni).defaults, undefined, 'no unsupported starting values');
  assert.ok(requests.filter((r) => /\/(images|videos)\/models$/.test(r.url)).every((r) => !r.headers));
  assert.ok(JSON.parse(readFileSync(path.join(root, 'data/cache/openrouter-images-models.json'))).data.some((m) => m.id === banana));

  // Same session, user changes the model in the composer. Use the actual chat routing method.
  const messages = [];
  const sessionId = 'media';
  const sessionStore = { append: (_, m) => messages.push(m), notePendingVideoJob: () => {}, load: () => ({ messages, preferred_model: encodeProviderModelPick('custom', oldImage) }) };
  const orch = Object.assign(Object.create(ChatOrchestrator.prototype), { cqrRoot: root, configPath: path.join(root, 'missing.json'), sessionStore, projectStore: {}, modelRegistry: registry, providerStore });
  const routing = { mode: 'code_agent', confidence: 1, layer: 'explicit' };
  const resolved = (modelId) => ({ display: `OpenRouter/${modelId}`, route: { type: 'provider', providerId: 'custom', baseUrl: base, modelId } });
  const select = (id) => orch.resolveMediaRoute(routing, { model: encodeProviderModelPick('custom', id) }, sessionId);
  const imageDeps = { sessionStore, providerStore, cqrRoot: root, imageOut: path.join(root, 'outputs/images'), sessionId, message: '빙벽',
    attachments: { get: () => ({ mime: 'image/png' }), readBytes: () => Buffer.from(png, 'base64') },
    cloudChat: { complete: () => assert.fail('must not call chat/Responses for an OpenRouter media model') },
  };
  assert.equal((await select(neutral)).routing.mode, 'code_agent');
  for (const id of [oldImage, banana]) {
    imageMode = id === banana ? 'inline' : 'url';
    const turn = await select(id);
    assert.equal(turn.routing.mode, 'image_gen');
    const result = await handleImageGenMode({ ...imageDeps, routing: turn.routing, resolved: resolved(id), attachmentIds: id === banana ? ['ref'] : [] });
    assert.ok(result.image?.url.startsWith('/outputs/images/'));
    assert.equal(result.usage.cost_usd, 0.04);
    assert.equal(messages.at(-1).media[0].mime, 'image/png');
  }
  assert.equal(requests.find((r) => r.url === 'https://cdn.example.com/i.png').headers, undefined);
  imageMode = 'reject';
  const before = requests.length;
  const halted = await handleImageGenMode({ ...imageDeps, routing: (await select(banana)).routing, resolved: resolved(banana), attachmentIds: [] });
  assert.match(halted.content, /이전 이미지 수정 여부를 확인해 주세요/);
  assert.equal(requests.slice(before).filter((r) => r.method === 'POST').length, 0, 'undecided follow-up halts before paid POST');
  const failure = await handleImageGenMode({ ...imageDeps, routing: (await select(banana)).routing, resolved: resolved(banana), attachmentIds: [], mediaOptions: { followUpMode: 'new' } });
  assert.match(failure.content, /HTTP 404/);
  assert.equal(failure.image, undefined);
  assert.equal(requests.slice(before).filter((r) => r.method === 'POST').length, 1, 'no paid retry');

  const videoDeps = { sessionStore, providerStore, cqrRoot: root, videoOut: path.join(root, 'outputs/videos'), sessionId, message: '빙벽', routing, mediaOptions: { followUpMode: 'new' } };
  const blocked = await handleVideoGenMode({ ...videoDeps, resolved: resolved(omni), model: (await select(omni)).videoModel });
  assert.match(blocked.content, /조직 모듈/);
  assert.ok(!requests.some((r) => r.url === `${base}/videos`));
  const org = path.join(root, 'modules/organization');
  mkdirSync(org, { recursive: true });
  writeFileSync(path.join(org, 'module.json'), JSON.stringify({ id: 'test-org', kind: 'organization-module', version: '1.0.0', update_sequence: 1, install_root: 'modules/organization', required_core_api: '1.0.0', capabilities: [] }));
  for (const id of [veo, omni]) {
    const result = await handleVideoGenMode({ ...videoDeps, resolved: resolved(id), model: (await select(id)).videoModel });
    assert.ok(result.images?.[0].url.startsWith('/outputs/videos/'));
    assert.equal(result.usage.cost_usd, 0.2);
    assert.equal(messages.at(-1).media[0].mime, 'video/mp4');
  }

  // Reasonless quick provider rejection: one automatic resubmission with the same request.
  const omniTurn = async () => handleVideoGenMode({ ...videoDeps, resolved: resolved(omni), model: (await select(omni)).videoModel, pickerModelIds: [veo, omni, neutral] });
  videoPosts = 0;
  videoPlan.push('Video generation failed');
  const recovered = await omniTurn();
  assert.equal(videoPosts, 2, 'exactly one automatic resubmission');
  assert.ok(recovered.images?.[0].url.startsWith('/outputs/videos/'));
  assert.match(recovered.content, /자동으로 1회 다시 보냈습니다/);
  assert.equal(messages.at(-1).video_job.job_id, 'omni-job', 'reply carries the successful job');

  videoPosts = 0;
  videoPlan.push('Video generation failed', 'Video generation failed');
  const exhausted = await omniTurn();
  assert.equal(videoPosts, 2, 'retry budget is 1 (shipped policy)');
  assert.match(exhausted.content, /자동으로 1회 다시 보냈지만 모두 실패/);
  assert.match(exhausted.content, /Veo 3\.1 Fast/, 'suggests another picked video model');
  assert.doesNotMatch(exhausted.content.split('오류 원문')[0], /gemini-omni/, 'never suggests the failed model');
  assert.doesNotMatch(exhausted.content, /image-named-but-text/, 'non-video picks are not suggested');
  assert.equal(messages.at(-1).video_job.status, 'failed');

  videoPosts = 0;
  videoPlan.push('moderation');
  const withReason = await omniTurn();
  assert.equal(videoPosts, 1, 'a failure with a provider reason is never resubmitted');
  assert.match(withReason.content, /공급자 사유: moderation/);
  assert.match(withReason.content, /같은 요청을 다시 보내 보세요/);

  videoPosts = 0;
  videoPlan.push('Video generation failed');
  const noPicks = await handleVideoGenMode({ ...videoDeps, resolved: resolved(omni), model: (await select(omni)).videoModel });
  assert.equal(videoPosts, 2);
  assert.ok(noPicks.images?.[0], 'retry works without a picker selection');

  // Restart/outage: a disk copy of the last catalog keeps known models usable.
  mkdirSync(path.join(failedRoot, 'data/cache'), { recursive: true });
  writeFileSync(path.join(failedRoot, 'data/cache/openrouter-images-models.json'), readFileSync(path.join(root, 'data/cache/openrouter-images-models.json')));
  await refreshOpenRouterMediaCatalogs(failedRoot, 'discovery', async () => json({ error: 'offline' }, 503));
  assert.ok(getOpenRouterMediaCatalog(failedRoot, 'images').some((m) => m.id === banana));
  assert.equal(getOpenRouterMediaCatalog(failedRoot, 'videos'), undefined);
  console.log('verify-openrouter-media: picker, same-session switch, media API/persistence, org gate, offline cache OK');
} finally {
  globalThis.fetch = oldFetch;
  if (oldUsageStore === undefined) delete process.env.MY_AGENT_LLM_USAGE_STORE;
  else process.env.MY_AGENT_LLM_USAGE_STORE = oldUsageStore;
  rmSync(root, { force: true, recursive: true });
  rmSync(failedRoot, { force: true, recursive: true });
}
