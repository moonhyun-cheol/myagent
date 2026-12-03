import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertWritablePath } from '../security/path-guard.js';

export type MediaCatalogKind = 'images' | 'videos';
export interface OpenRouterMediaModel {
  id: string;
  name: string;
  created?: number;
  supported_durations?: number[];
  supported_resolutions?: string[];
  supported_aspect_ratios?: string[];
  generate_audio?: boolean;
  hasSilentPricing?: boolean;
  references?: { min: number; max: number };
}

type Entry = { models?: OpenRouterMediaModel[]; triedAt?: number; pending?: Promise<void> };
const cache = new Map<string, Entry>();
const TTL = 60_000;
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
    list.push({
      id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 256) : id,
      created: typeof row.created === 'number' && Number.isFinite(row.created) ? row.created : undefined,
      supported_durations: Array.isArray(row.supported_durations)
        ? row.supported_durations.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0) : undefined,
      supported_resolutions: strings(row.supported_resolutions),
      supported_aspect_ratios: strings(row.supported_aspect_ratios),
      generate_audio: row.generate_audio === true,
      hasSilentPricing: row.hasSilentPricing === true || Object.keys(object(row.pricing_skus)).some((x) => x.includes('without_audio')),
      references: typeof min === 'number' && typeof max === 'number' && Number.isInteger(min) && Number.isInteger(max)
        && min >= 0 && min <= Math.min(max, 16) ? { min, max: Math.min(max, 16) } : undefined,
    });
  }
  return list.length || !data.length ? list : undefined;
}

function entryFor(root: string, kind: MediaCatalogKind): { state: Entry; file: string } {
  const file = path.join(root, 'data', 'cache', `openrouter-${kind}-models.json`);
  let state = cache.get(file);
  if (!state) {
    state = {};
    try { state.models = parse(object(JSON.parse(readFileSync(file, 'utf8'))).data); } catch { /* first boot */ }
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
    if ((refresh === 'cold' && state.models) || (state.triedAt !== undefined && Date.now() - state.triedAt < TTL)) return;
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
        // Ownership is under the application cache, independent of prices and user selection.
        const temp = `${file}.${process.pid}.tmp`;
        assertWritablePath(file, root);
        assertWritablePath(temp, root);
        mkdirSync(path.dirname(file), { recursive: true });
        try {
          writeFileSync(temp, JSON.stringify({ data: models }));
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