#!/usr/bin/env node
/**
 * Video follow-ups (V-1, V-2). Uses core/dist; fetch is stubbed (no network, no cost).
 *  V1  a follow-up to a generated video continues its stored prompt (interpreter decides)
 *  V2  attached / previously generated images become frame_images when the model accepts them
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MY_AGENT_LLM_USAGE_STORE = 'jsonl'; // Windows must not hold a SQLite handle during cleanup.
const dist = new URL('../core/dist/', import.meta.url);
const load = (p) => import(new URL(p, dist));
const ctxMod = await load('chat/modes/image-edit-context.js');
const { handleVideoGenMode } = await load('chat/modes/video-gen.js');
const { generateVideo } = await load('video/video-generation.js');
const { fetchWithUsage } = await load('providers/llm-usage-log.js');

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`ok   ${name}`); }
  catch (e) { fails.push(name); console.log(`FAIL ${name}: ${e?.message ?? e}`); }
}

const base = 'https://openrouter.ai/api/v1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]);
const root = mkdtempSync(path.join(os.tmpdir(), 'verify-video-followup-'));
const sessionId = 'sess_vid_1';
const imageOut = path.join(root, 'data', 'outputs', 'images');
const videoOut = path.join(root, 'data', 'outputs', 'videos');
mkdirSync(path.join(imageOut, sessionId), { recursive: true });
writeFileSync(path.join(imageOut, sessionId, 'img01.png'), png);
const org = path.join(root, 'modules', 'organization');
mkdirSync(org, { recursive: true });
writeFileSync(path.join(org, 'module.json'), JSON.stringify({ id: 'test-org', kind: 'organization-module', version: '1.0.0', update_sequence: 1, install_root: 'modules/organization', required_core_api: '1.0.0', capabilities: [] }));

const imgUrl = `/outputs/images/${sessionId}/img01.png`;
const vidUrl = `/outputs/videos/${sessionId}/vid01.mp4`;
const afterImage = [
  { role: 'user', content: '눈 덮인 산 위의 텐트' },
  { role: 'assistant', content: '이미지를 생성했습니다.', mode: 'image_gen', media: [{ kind: 'image', url: imgUrl, mime: 'image/png' }], media_prompt: '눈 덮인 산 위의 주황색 텐트, 새벽' },
];
const afterVideo = [
  ...afterImage,
  { role: 'user', content: '이 장면으로 영상' },
  { role: 'assistant', content: '동영상을 생성했습니다.', media: [{ kind: 'video', url: vidUrl, mime: 'video/mp4' }], image_urls: [vidUrl], media_prompt: '주황색 텐트 위로 눈이 내리는 새벽, 카메라가 천천히 다가감' },
];

const providerStore = { getDefinition: () => ({ base_url: base }), getSecret: () => ({ api_key: 'sk-test', base_url: base }) };
const resolved = { route: { type: 'provider', providerId: 'or', modelId: 'test/vid', baseUrl: base }, display: 'test/vid' };
const contract = (frames) => ({ kind: 'video', source: 'openrouter', options: [], ...(frames ? { frame_images: frames } : {}) });

let jobSeq = 0;
async function runVideoTurn({ messages, message, frames = ['first_frame'], decision, throwDecision = false, attachmentIds = [], attachmentMime = 'image/png', interpreterHttp = false }) {
  const posts = [];
  const interpreterCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === `${base}/videos` && init.method === 'POST') {
      posts.push(JSON.parse(init.body));
      // Unique per turn: the video usage row is written once per job id.
      return Response.json({ id: `job-${(jobSeq += 1)}`, status: 'completed', usage: { cost: 0.1 } });
    }
    if (u.startsWith(`${base}/videos/`) && u.includes('/content')) return new Response(mp4);
    if (u === `${base}/chat/completions`) {
      return Response.json({ model: 'google/gemini-2.5-flash-lite', choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 330, completion_tokens: 31, cost: 0.00004 } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const cloudChat = { complete: async (_p, user, _a, _h, system) => {
    interpreterCalls.push({ user, system });
    if (throwDecision) throw new Error('interpreter down');
    // Real interpreter calls go through the usage logger (tokens + cost reach the collector).
    if (interpreterHttp) {
      const res = await fetchWithUsage(`${base}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'google/gemini-2.5-flash-lite' }) });
      await res.text();
    }
    return { content: JSON.stringify(decision ?? { mode: 'new', prompt: 'x' }) };
  } };
  const appended = [];
  const all = [...messages, { role: 'user', content: message }];
  const sessionStore = {
    load: () => ({ id: sessionId, messages: [...all, ...appended] }),
    append: (_id, m) => { appended.push(m); return {}; },
    notePendingVideoJob: () => {},
  };
  const attachments = {
    get: (id) => (id.startsWith('att') ? { mime: attachmentMime } : null),
    readBytes: (id) => (id.startsWith('att') ? Buffer.concat([png, Buffer.from(id)]) : null),
  };
  try {
    const res = await handleVideoGenMode({
      providerStore, sessionStore, cqrRoot: root, videoOut, imageOut, sessionId, message,
      routing: { mode: 'chat' }, resolved, model: { id: 'test/vid', label: 'Test Video', contract: contract(frames) },
      cloudChat, attachments, attachmentIds,
    });
    return { res, posts, interpreterCalls, stored: appended.at(-1) };
  } finally { globalThis.fetch = realFetch; }
}

const prevDataUrl = `data:image/png;base64,${png.toString('base64')}`;

await check('V0-a findPreviousGeneratedMedia: newest wins (image, then video); foreign session video ignored', () => {
  const img = ctxMod.findPreviousGeneratedMedia(afterImage, imageOut, sessionId);
  assert.equal(img?.kind, 'image');
  assert.equal(img?.prompt, '눈 덮인 산 위의 주황색 텐트, 새벽');
  const vid = ctxMod.findPreviousGeneratedMedia(afterVideo, imageOut, sessionId);
  assert.equal(vid?.kind, 'video');
  assert.equal(vid?.prompt, '주황색 텐트 위로 눈이 내리는 새벽, 카메라가 천천히 다가감');
  const foreign = [...afterImage, { role: 'assistant', content: 'v', media: [{ kind: 'video', url: '/outputs/videos/other/v.mp4' }] }];
  assert.equal(ctxMod.findPreviousGeneratedMedia(foreign, imageOut, sessionId)?.kind, 'image');
});
await check('V0-b request body carries frame_images in the documented shape', async () => {
  const bodies = [];
  await generateVideo({
    baseUrl: base, apiKey: 'k', model: { id: 'm' }, prompt: 'p', options: { duration: 4 },
    frameImages: [{ url: 'data:image/png;base64,AA', frameType: 'first_frame' }],
    output: { dir: path.join(videoOut, 'x'), urlPrefix: '/outputs/videos/x', baseName: 'b', cqrRoot: root },
    fetchImpl: async (url, init = {}) => {
      if (init.method === 'POST') { bodies.push(JSON.parse(init.body)); return Response.json({ id: 'j', status: 'completed' }); }
      return new Response(mp4);
    },
  });
  assert.deepEqual(bodies[0].frame_images, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' }, frame_type: 'first_frame' }]);
  assert.equal(bodies[0].duration, 4);
});

await check('V1-a follow-up to a video: interpreter sees the stored prompt; edit → standalone prompt, no frame, note', async () => {
  const r = await runVideoTurn({ messages: afterVideo, message: '더 밝게', decision: { mode: 'edit', prompt: '주황색 텐트 위로 눈이 내리는 밝은 아침, 카메라가 천천히 다가감' } });
  assert.equal(r.interpreterCalls.length, 1);
  assert.match(r.interpreterCalls[0].user, /카메라가 천천히 다가감/);
  assert.match(r.interpreterCalls[0].system, /does NOT see the previous result/);
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].prompt, '주황색 텐트 위로 눈이 내리는 밝은 아침, 카메라가 천천히 다가감');
  assert.equal(r.posts[0].frame_images, undefined);
  assert.match(r.stored.content, /이전 영상의 프롬프트에/);
  assert.equal(r.stored.media_prompt, '주황색 텐트 위로 눈이 내리는 밝은 아침, 카메라가 천천히 다가감');
});
await check('V1-b new-video follow-up: message unchanged, no note', async () => {
  const r = await runVideoTurn({ messages: afterVideo, message: '바다 위 요트 영상', decision: { mode: 'new', prompt: 'x' } });
  assert.equal(r.posts[0].prompt, '바다 위 요트 영상');
  assert.doesNotMatch(r.stored.content, /이전/);
});
await check('V1-c interpreter failure: halts paid video generation and asks user to confirm', async () => {
  const r = await runVideoTurn({ messages: afterVideo, message: '더 밝게', throwDecision: true });
  assert.equal(r.posts.length, 0);
  assert.match(r.stored.content, /유료 동영상 생성을 멈췄습니다/);
});
await check('V1-d first video of a conversation: no interpreter call; reply stores media_prompt', async () => {
  const r = await runVideoTurn({ messages: [], message: '고양이 영상' });
  assert.equal(r.interpreterCalls.length, 0);
  assert.equal(r.stored.media_prompt, '고양이 영상');
});

await check('V2-a follow-up to a generated image, model takes first_frame: image sent as first frame', async () => {
  const r = await runVideoTurn({ messages: afterImage, message: '이걸로 영상 만들어줘', decision: { mode: 'edit', prompt: '텐트 위로 눈이 천천히 내리고 카메라가 다가감' } });
  assert.match(r.interpreterCalls[0].system, /FIRST FRAME/);
  assert.deepEqual(r.posts[0].frame_images, [{ type: 'image_url', image_url: { url: prevDataUrl }, frame_type: 'first_frame' }]);
  assert.equal(r.posts[0].prompt, '텐트 위로 눈이 천천히 내리고 카메라가 다가감');
  assert.match(r.stored.content, /이전에 생성한 이미지를 영상의 첫 장면으로/);
});
await check('V2-b same, model without frame support: prompt continued, no frame_images, note', async () => {
  const r = await runVideoTurn({ messages: afterImage, message: '이걸로 영상', frames: null, decision: { mode: 'edit', prompt: '눈 덮인 산 위의 주황색 텐트, 새벽, 눈이 내림' } });
  assert.match(r.interpreterCalls[0].system, /does NOT see the previous result/);
  assert.equal(r.posts[0].frame_images, undefined);
  assert.match(r.stored.content, /첫 장면 이미지를 받지 않아/);
});
await check('V2-c attached image: first frame, no interpreter call', async () => {
  const r = await runVideoTurn({ messages: afterVideo, message: '이 사진으로 영상', attachmentIds: ['att1'] });
  assert.equal(r.interpreterCalls.length, 0);
  assert.equal(r.posts[0].frame_images.length, 1);
  assert.equal(r.posts[0].frame_images[0].frame_type, 'first_frame');
  assert.notEqual(r.posts[0].frame_images[0].image_url.url, prevDataUrl);
  assert.match(r.stored.content, /첨부한 이미지를 영상의 첫 장면으로/);
});
await check('V2-d two attachments + last_frame support: first and last frame', async () => {
  const r = await runVideoTurn({ messages: [], message: '전환 영상', frames: ['first_frame', 'last_frame'], attachmentIds: ['att1', 'att2'] });
  assert.deepEqual(r.posts[0].frame_images.map((f) => f.frame_type), ['first_frame', 'last_frame']);
  assert.match(r.stored.content, /마지막 장면/);
});
await check('V2-e attachment but model takes no frames: fails before the paid submit', async () => {
  const r = await runVideoTurn({ messages: [], message: '이 사진으로 영상', frames: null, attachmentIds: ['att1'] });
  assert.equal(r.posts.length, 0);
  assert.match(r.res.content, /첫 장면 이미지를 받지 않습니다/);
});
await check('V2-f unsupported attachment type (GIF): fails before submit', async () => {
  const r = await runVideoTurn({ messages: [], message: '영상', attachmentIds: ['att1'], attachmentMime: 'image/gif' });
  assert.equal(r.posts.length, 0);
  assert.match(r.res.content, /PNG·JPEG·WebP/);
});

await check('V3 video bubble usage: billed cost includes the interpreter, but no interpreter tokens shown as video tokens', async () => {
  const r = await runVideoTurn({ messages: afterVideo, message: '더 밝게', decision: { mode: 'edit', prompt: '밝은 아침의 텐트' }, interpreterHttp: true });
  assert.equal(r.interpreterCalls.length, 1);
  assert.equal(r.stored.usage?.input_tokens, undefined);
  assert.equal(r.stored.usage?.output_tokens, undefined);
  assert.ok(Math.abs((r.stored.usage?.cost_usd ?? 0) - 0.10004) < 1e-9, `cost ${r.stored.usage?.cost_usd}`);
  assert.equal(r.res.usage?.input_tokens, undefined);
});

try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\n${pass}/${pass + fails.length} passed`);
if (fails.length) process.exit(1);
