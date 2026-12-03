#!/usr/bin/env node
/**
 * Media option contracts: every OpenRouter image/video model (live catalog when reachable, plus
 * synthetic edge cases) yields a usable contract; requests carry only contract options; unset
 * options are omitted; interpreter/declared/probe paths behave. Mocked generation — no credits.
 * Requires a fresh core build (npx tsc -p tsconfig.json).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dist = new URL('../core/dist/', import.meta.url);
const mo = await import(new URL('media/media-options.js', dist));
const { probeMediaFile } = await import(new URL('media/media-probe.js', dist));
const catalog = await import(new URL('models/openrouter-media-catalog.js', dist));
const { generateOpenRouterImage } = await import(new URL('image/openrouter-image.js', dist));
const { generateVideo } = await import(new URL('video/video-generation.js', dist));
const { findDeclaredVideoModel } = await import(new URL('video/video-models.js', dist));
const { prepareMediaRequest } = await import(new URL('chat/modes/media-options-request.js', dist));

const RESERVED = new Set(['model', 'prompt', 'input_references', 'frame_images', 'response_format', 'stream', 'provider', 'usage', 'user', 'messages', 'input', 'tools']);
const STRUCTURAL = new Set(['model', 'prompt', 'response_format', 'input_references']);
const root = mkdtempSync(path.join(tmpdir(), 'media-options-'));
process.env.MY_AGENT_LLM_USAGE_STORE = 'jsonl';

const valid = (o) => o.type === 'enum' ? o.values[0] : o.type === 'range' || o.type === 'integer' ? (o.min ?? 1) : o.type === 'boolean' ? true : 'x';
const invalid = (o) => o.type === 'enum' ? '__not_listed__' : o.type === 'boolean' ? 'maybe'
  : (o.type === 'range' || o.type === 'integer') && o.max !== undefined ? o.max + 1 : (o.type === 'range' || o.type === 'integer') ? 1.5 : undefined;

function checkContract(kind, row, raw) {
  const contract = catalog.openRouterMediaContract(root, row, kind);
  assert.equal(contract.kind, kind);
  for (const o of contract.options) {
    assert.ok(!RESERVED.has(o.name), `${row.id}: reserved ${o.name}`);
    const ok = mo.resolveMediaOptions(contract, { panel: { [o.name]: valid(o) } });
    assert.ok(o.name in ok.values, `${row.id}: valid ${o.name} accepted`);
    const bad = invalid(o);
    if (bad !== undefined) {
      const r = mo.resolveMediaOptions(contract, { panel: { [o.name]: bad } });
      assert.ok(!(o.name in r.values) && r.dropped.some((d) => d.name === o.name && d.reason === 'invalid'), `${row.id}: invalid ${o.name} dropped`);
    }
  }
  const unknown = mo.resolveMediaOptions(contract, { panel: { zz_not_an_option: 1 } });
  assert.deepEqual(unknown.values, {});
  assert.equal(unknown.dropped[0].reason, 'unsupported');
  // Nothing the provider published is lost (raw descriptor keys ⊆ contract names).
  if (raw) {
    const keys = new Set([
      ...Object.keys(raw.supported_parameters ?? {}),
      ...(raw.output_modalities ?? []).flatMap((m) => Object.keys(m?.supported_parameters ?? {})),
    ].filter((k) => !RESERVED.has(k) && /^[a-z][a-z0-9_]{0,63}$/.test(k)));
    const names = new Set(contract.options.map((o) => o.name));
    for (const k of keys) assert.ok(names.has(k), `${row.id}: kept ${k}`);
  }
  // Defaults are only ever values the contract accepts.
  for (const [k, v] of Object.entries(contract.defaults ?? {})) {
    assert.equal(mo.validateMediaOptionValue(contract.options.find((o) => o.name === k), v), v, `${row.id}: default ${k}`);
  }
  return contract;
}

try {
  // 1. Synthetic edge cases: merge order, boolean = "supported", unknown kinds, legacy lists.
  const synth = {
    id: 'test/edge', name: 'edge',
    supported_parameters: { seed: { type: 'boolean' }, size: { type: 'boolean' }, model: { type: 'enum', values: ['x'] }, input_references: { type: 'range', min: 0, max: 2 } },
    output_modalities: [{ type: 'image', supported_parameters: { seed: { type: 'integer' }, size: { type: 'unknown' }, quality: { type: 'enum', values: ['low', 'high'] }, n: { type: 'range', min: 1, max: 4 }, brand_new: { type: 'fancy' } } }],
    supported_durations: [4, 8],
  };
  const realFetch = globalThis.fetch;
  let live = { images: [], videos: [] };
  try {
    for (const kind of ['images', 'videos']) {
      const r = await realFetch(`https://openrouter.ai/api/v1/${kind}/models`, { signal: AbortSignal.timeout(15_000) });
      live[kind] = (await r.json()).data ?? [];
    }
  } catch { console.warn('verify-media-options: live catalog unreachable — synthetic cases only'); live = { images: [], videos: [] }; }
  globalThis.fetch = async (url) => {
    const kind = String(url).includes('/images/') ? 'images' : 'videos';
    return Response.json({ data: kind === 'images' ? [synth, ...live.images] : [{ ...synth, id: 'test/edge-video' }, ...live.videos] });
  };
  await catalog.refreshOpenRouterMediaCatalogs(root, 'discovery');
  globalThis.fetch = realFetch;
  const images = catalog.getOpenRouterMediaCatalog(root, 'images');
  const videos = catalog.getOpenRouterMediaCatalog(root, 'videos');
  const edge = images.find((m) => m.id === 'test/edge');
  const byName = Object.fromEntries(edge.options.map((o) => [o.name, o]));
  assert.equal(byName.seed.type, 'integer', 'typed descriptor beats boolean');
  assert.equal(byName.size.type, 'text', 'unknown kind kept as text');
  assert.equal(byName.brand_new.type, 'text');
  assert.equal(byName.n.type, 'range');
  assert.equal(byName.model, undefined, 'reserved field never an option');
  assert.deepEqual(byName.duration.values, [4, 8], 'legacy top-level list kept');
  assert.deepEqual(edge.references, { min: 0, max: 2 });

  const rawById = new Map([...live.images, ...live.videos].map((r) => [r.id, r]));
  let contracts = 0;
  for (const row of images) { checkContract('image', row, rawById.get(row.id)); contracts++; }
  for (const row of videos) { checkContract('video', row, rawById.get(row.id)); contracts++; }
  assert.ok(contracts >= 2);

  // 2. Request bodies: only contract options + structural fields; unset → omitted.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
  const bodies = [];
  const fake = async (url, init = {}) => {
    const u = String(url);
    if (init.method === 'POST') {
      bodies.push(JSON.parse(init.body));
      return u.endsWith('/images')
        ? Response.json({ data: [{ b64_json: png.toString('base64'), media_type: 'image/png' }, { b64_json: png.toString('base64'), media_type: 'image/png' }] })
        : Response.json({ id: 'j', status: 'completed' });
    }
    return new Response(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]));
  };
  const out = { cqrRoot: root, imageOut: path.join(root, 'img'), sessionId: 's' };
  const edgeContract = catalog.openRouterMediaContract(root, edge, 'image');
  const chosen = mo.resolveMediaOptions(edgeContract, { panel: { quality: 'high', n: 2, seed: '7', zz: 1 } });
  const saved = await generateOpenRouterImage({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k', modelId: edge.id, prompt: 'p', references: [], ...out, options: chosen.values, fetchImpl: fake });
  assert.equal(saved.length, 1, 'identical returned images are stored once');
  assert.deepEqual(bodies.at(-1), { quality: 'high', n: 2, seed: 7, model: edge.id, prompt: 'p', response_format: 'url' });
  await generateOpenRouterImage({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k', modelId: edge.id, prompt: 'p', references: [], ...out, options: {}, fetchImpl: fake });
  assert.deepEqual(Object.keys(bodies.at(-1)).sort(), ['model', 'prompt', 'response_format'], 'nothing chosen → no option fields');
  for (const row of videos.slice(0, 40)) {
    const contract = catalog.openRouterMediaContract(root, row, 'video');
    const resolved = mo.resolveMediaOptions(contract, { defaults: contract.defaults });
    await generateVideo({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k', model: { id: row.id, label: row.id }, prompt: 'p', options: resolved.values,
      output: { dir: path.join(root, 'v'), urlPrefix: '/outputs/videos/v', baseName: row.id.replace(/\W/g, '_'), cqrRoot: root }, pollIntervalMs: 1, fetchImpl: fake });
    const body = bodies.at(-1);
    const names = new Set(contract.options.map((o) => o.name));
    for (const k of Object.keys(body)) assert.ok(STRUCTURAL.has(k) || names.has(k), `${row.id}: body key ${k} is in contract`);
    if ('duration' in body) assert.ok(names.has('duration'));
  }

  // 3. Priority + sentence interpreter (fake model reply; panel wins, bad values dropped).
  const vEdge = catalog.openRouterMediaContract(root, videos.find((m) => m.id === 'test/edge-video'), 'video');
  const cloudChat = { complete: async (_p, _m, _a, _h, system) => {
    assert.match(system, /duration/);
    return { content: 'sure {"options":{"duration":8,"quality":"ultra"},"prompt":"a duck in the rain"}', model: 'x' };
  } };
  const prepared = await prepareMediaRequest({ cqrRoot: root, contract: vEdge, message: '비 오는 오리 8초', turn: { panel: {}, interpret: true }, cloudChat, providerId: 'custom' });
  assert.equal(prepared.resolved.values.duration, 8);
  assert.equal(prepared.resolved.sources.duration, 'interpreted');
  assert.equal(prepared.prompt, 'a duck in the rain');
  const panelWins = await prepareMediaRequest({ cqrRoot: root, contract: vEdge, message: 'x', turn: { panel: { duration: 4 }, interpret: true }, cloudChat, providerId: 'custom' });
  assert.equal(panelWins.resolved.values.duration, 4);
  assert.equal(panelWins.resolved.sources.duration, 'panel');
  const failing = await prepareMediaRequest({ cqrRoot: root, contract: vEdge, message: 'x', turn: { interpret: true }, cloudChat: { complete: async () => { throw new Error('down'); } }, providerId: 'custom' });
  assert.match(failing.notes[0], /읽지 못해/);
  assert.equal(failing.prompt, 'x');
  assert.equal(mo.parseInterpreterReply('no json'), null);

  // 4. Declared contract for a gateway without a catalog (data file only).
  mkdirSync(path.join(root, 'data', 'config'), { recursive: true });
  writeFileSync(path.join(root, 'data', 'config', 'media-options.json'), JSON.stringify({
    declared_models: [{ provider: 'gw', model: 'acme/clip-1', kind: 'video', label: 'Acme Clip', options: [{ name: 'duration', type: 'enum', values: [5, 10] }, { name: 'motion', type: 'range', min: 1, max: 10 }], defaults: { duration: 5 } }],
    labels: { motion: '움직임' },
  }));
  mo.resetMediaOptionsConfigCache();
  assert.equal(findDeclaredVideoModel(root, 'other', 'acme/clip-1'), null, 'declaration is provider-bound');
  const declared = findDeclaredVideoModel(root, 'gw', 'acme/clip-1');
  assert.equal(declared.label, 'Acme Clip');
  assert.equal(declared.contract.source, 'declared');
  assert.deepEqual(declared.contract.defaults, { duration: 5 });
  assert.equal(declared.contract.options.find((o) => o.name === 'motion').label, '움직임');
  assert.deepEqual(mo.resolveMediaOptions(declared.contract, { panel: { motion: 11 }, defaults: declared.contract.defaults }).values, { duration: 5 });

  // 5. Actual-result probe from bytes.
  const pngFile = path.join(root, 'a.png');
  writeFileSync(pngFile, png);
  assert.deepEqual(probeMediaFile(pngFile, 'image'), { width: 1, height: 1 });
  const box = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, 'ascii'); return Buffer.concat([h, body]); };
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(4000, 16);
  const tkhd = Buffer.alloc(84); tkhd.writeUInt32BE(1280 << 16 >>> 0, 76); tkhd.writeUInt32BE(720 << 16 >>> 0, 80);
  const mp4 = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.alloc(16)), box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', box('tkhd', tkhd))]))]);
  const mp4File = path.join(root, 'a.mp4');
  writeFileSync(mp4File, mp4);
  assert.deepEqual(probeMediaFile(mp4File, 'video'), { duration_seconds: 4, width: 1280, height: 720 });

  console.log(`verify-media-options: ${contracts} catalog contracts (live images=${live.images.length}, videos=${live.videos.length}), bodies, interpreter, declared, probe OK`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
