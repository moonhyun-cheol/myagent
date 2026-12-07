import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertWritablePath } from '../security/path-guard.js';
import {
  finalizeContract,
  findDeclaredMediaModel,
  loadMediaOptionsConfig,
  normalizeOptionDescriptors,
  sanitizeOptionSpecs,
  type MediaOptionSpec,
  type MediaOptionsContract,
} from '../media/media-options.js';

export type MediaCatalogKind = 'images' | 'videos';
export interface OpenRouterMediaModel {
  id: string;
  name: string;
  created?: number;
  /** Provider capability descriptors in the common contract form (every option, unknown kinds included). */
  options: MediaOptionSpec[];
  pricing_skus?: Record<string, string>;
  frame_images?: string[];
  generate_audio?: boolean;
  hasSilentPricing?: boolean;
  references?: { min: number; max: number };
}

type Entry = { models?: OpenRouterMediaModel[]; stale?: boolean; triedAt?: number; pending?: Promise<void> };
const cache = new Map<string, Entry>();
const TTL = 60_000;
/** Disk snapshot format; older snapshots stay usable but are refreshed on the next cold read. */
const SNAPSHOT_VERSION = 2;
const object = (x: unknown): Record<string, unknown> => x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};

/** Only the real OpenRouter connection gets these contracts, never a lookalike gateway. */
export function openRouterMediaBase(baseUrl?: string): string | null {
  try {
    const url = new URL(baseUrl ?? '');
    if (url.origin !== 'https://openrouter.ai' || url.username || url.password || url.search || url.hash) return null;
    if (!['', '/api/v1'].includes(url.pathname.replace(/\/$/, ''))) return null;
    return `${url.origin}/api/v1`;
  } catch { return null; }
}

/** Request-keyed descriptors: output modality first (typed), then the endpoint union, then legacy top-level lists. */
function optionsOf(row: Record<string, unknown>): MediaOptionSpec[] {
  if (Array.isArray(row.options)) return sanitizeOptionSpecs(row.options);
  const outputs = (Array.isArray(row.output_modalities) ? row.output_modalities : [])
    .map((o) => object(object(o).supported_parameters));
  const list = (v: unknown) => Array.isArray(v) && v.length ? { type: 'enum', values: v } : undefined;
  const legacy = Object.fromEntries(Object.entries({
    duration: list(row.supported_durations),
    resolution: list(row.supported_resolutions),
    aspect_ratio: list(row.supported_aspect_ratios),
    size: list(row.supported_sizes),
    generate_audio: row.generate_audio === true ? { type: 'boolean' } : undefined,
    seed: row.seed === true ? { type: 'integer' } : undefined,
  }).filter(([, v]) => v));
  return normalizeOptionDescriptors(...outputs, object(row.supported_parameters), legacy);
}

function parse(data: unknown): OpenRouterMediaModel[] | undefined {
  if (!Array.isArray(data) || data.length > 2_000) return undefined;
  const list: OpenRouterMediaModel[] = [];
  const ids = new Set<string>();
  const strings = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length < 32) : undefined;
  for (const value of data) {
    const row = object(value);
    const id = row.id;
    if (typeof id !== 'string' || id.length > 256 || !/^[a-z0-9_.-]+\/[a-z0-9_.:-]+$/i.test(id) || ids.has(id)) continue;
    ids.add(id);
    const refs = object(row.references ?? object(row.supported_parameters).input_references);
    const min = refs.min;
    const max = refs.max;
    const skus = Object.fromEntries(Object.entries(object(row.pricing_skus))
      .filter(([k, v]) => /^[a-z0-9_]{1,80}$/.test(k) && (typeof v === 'string' || typeof v === 'number') && Number.isFinite(Number(v)))
      .slice(0, 64).map(([k, v]) => [k, String(v)]));
    const options = optionsOf(row);
    list.push({
      id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 256) : id,
      created: typeof row.created === 'number' && Number.isFinite(row.created) ? row.created : undefined,
      options,
      ...(Object.keys(skus).length ? { pricing_skus: skus } : {}),
      ...(strings(row.frame_images ?? row.supported_frame_images)?.length ? { frame_images: strings(row.frame_images ?? row.supported_frame_images) } : {}),
      generate_audio: row.generate_audio === true || options.some((o) => o.name === 'generate_audio'),
      hasSilentPricing: row.hasSilentPricing === true || Object.keys(skus).some((x) => x.includes('without_audio')),
      references: typeof min === 'number' && typeof max === 'number' && Number.isInteger(min) && Number.isInteger(max)
        && min >= 0 && min <= Math.min(max, 16) ? { min, max: Math.min(max, 16) } : undefined,
    });
  }
  return list.length || !data.length ? list : undefined;
}

/** One option contract per catalog row; data-file declarations add defaults/labels only. */
export function openRouterMediaContract(root: string | undefined, row: OpenRouterMediaModel, kind: 'image' | 'video', providerId?: string): MediaOptionsContract {
  const config = loadMediaOptionsConfig(root);
  const declaredModel = findDeclaredMediaModel(config, providerId, row.id, kind);
  return finalizeContract({
    kind,
    source: 'openrouter',
    options: row.options,
    ...(row.references ? { references: row.references } : {}),
    ...(row.frame_images ? { frame_images: row.frame_images } : {}),
    ...(row.pricing_skus ? { pricing_skus: row.pricing_skus } : {}),
  }, config, declaredModel?.defaults);
}

function entryFor(root: string, kind: MediaCatalogKind): { state: Entry; file: string } {
  const file = path.join(root, 'data', 'cache', `openrouter-${kind}-models.json`);
  let state = cache.get(file);
  if (!state) {
    state = {};
    try {
      const doc = object(JSON.parse(readFileSync(file, 'utf8')));
      state.models = parse(doc.data);
      state.stale = doc.version !== SNAPSHOT_VERSION;
    } catch { /* first boot */ }
    cache.set(file, state);
  }
  return { state, file };
}

export function getOpenRouterMediaCatalog(root: string, kind: MediaCatalogKind): OpenRouterMediaModel[] | undefined {
  return entryFor(root, kind).state.models;
}

/** Public GET, no credentials. Refresh independently and retain the last successful snapshot on failure. */
export async function refreshOpenRouterMediaCatalogs(root: string, refresh: 'discovery' | 'cold', doFetch = fetch): Promise<void> {
  await Promise.all((['images', 'videos'] as const).map(async (kind) => {
    const { state, file } = entryFor(root, kind);
    if (state.pending) return state.pending;
    if ((refresh === 'cold' && state.models && !state.stale) || (state.triedAt !== undefined && Date.now() - state.triedAt < TTL)) return;
    state.triedAt = Date.now();
    const run = async () => {
      try {
        const response = await doFetch(`https://openrouter.ai/api/v1/${kind}/models`, {
          signal: AbortSignal.timeout(4_000), redirect: 'error',
        });
        if (!response.ok) return;
        const models = parse(object(await response.json()).data);
        if (!models) return;
        state.models = models;
        state.stale = false;
        // Ownership is under the application cache, independent of prices and user selection.
        const temp = `${file}.${process.pid}.tmp`;
        assertWritablePath(file, root);
        assertWritablePath(temp, root);
        mkdirSync(path.dirname(file), { recursive: true });
        try {
          writeFileSync(temp, JSON.stringify({ version: SNAPSHOT_VERSION, data: models }));
          renameSync(temp, file);
        } finally {
          rmSync(temp, { force: true });
        }
      } catch { /* leave prior catalog usable */ }
    };
    state.pending = run().finally(() => { state.pending = undefined; });
    return state.pending;
  }));
}
