/**
 * Composer option panel state for image/video models. Everything is driven by the model's
 * option contract (from core); nothing here knows model names or option words.
 */
import type { MediaOptionSpec, MediaOptionsContract, MediaOptionValue } from '../api/myAgentClient';

export type MediaOptionValues = Record<string, MediaOptionValue>;
export interface StoredMediaOptions {
  values: MediaOptionValues;
  interpret: boolean;
}

const KEY = 'my-agent.media-options.v1';
const LAST_KEY = 'my-agent.media-options.last.v1';

type Store = Record<string, StoredMediaOptions>;

function readAll(): Store {
  try {
    const doc = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as Store : {};
  } catch {
    return {};
  }
}

export function readMediaOptions(modelId: string): StoredMediaOptions | undefined {
  const row = readAll()[modelId];
  if (!row || typeof row !== 'object') return undefined;
  return { values: row.values && typeof row.values === 'object' ? row.values : {}, interpret: row.interpret === true };
}

export function writeMediaOptions(modelId: string, kind: 'image' | 'video', next: StoredMediaOptions): void {
  try {
    const all = readAll();
    all[modelId] = next;
    // Bounded: keep the most recent 50 models.
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete all[k];
    localStorage.setItem(KEY, JSON.stringify(all));
    const last = JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}') as Record<string, StoredMediaOptions>;
    last[kind] = next;
    localStorage.setItem(LAST_KEY, JSON.stringify(last));
  } catch { /* storage unavailable: panel still works for this page */ }
}

/** Provider bounds like 1.5–3 mean fractional values are allowed. */
export function isFractional(spec: MediaOptionSpec): boolean {
  return spec.type === 'range' && [spec.min, spec.max].some((b) => b !== undefined && !Number.isInteger(b));
}

export function validateValue(spec: MediaOptionSpec, value: unknown): MediaOptionValue | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  switch (spec.type) {
    case 'enum':
      return spec.values?.find((v) => v === value || String(v) === String(value));
    case 'range':
    case 'integer': {
      const n = typeof value === 'number' ? value : /^-?\d+(\.\d+)?$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
      if (!Number.isFinite(n) || (!isFractional(spec) && !Number.isSafeInteger(n))) return undefined;
      if (spec.min !== undefined && n < spec.min) return undefined;
      if (spec.max !== undefined && n > spec.max) return undefined;
      return n;
    }
    case 'boolean':
      return value === true || value === 'true' ? true : value === false || value === 'false' ? false : undefined;
    default: {
      const s = String(value).trim();
      return s && s.length <= 200 ? s : undefined;
    }
  }
}

/** Keep only values the contract accepts (model switch, catalog change). */
export function filterForContract(contract: MediaOptionsContract, values: MediaOptionValues): { kept: MediaOptionValues; dropped: string[] } {
  const kept: MediaOptionValues = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const spec = contract.options.find((o) => o.name === name);
    const ok = spec ? validateValue(spec, value) : undefined;
    if (ok === undefined) dropped.push(name);
    else kept[name] = ok;
  }
  return { kept, dropped };
}

/**
 * The user's explicit choices for a model: its own saved values; if none yet, the last choices
 * for the same kind carried over where the new contract accepts them. Contract defaults are not
 * copied in — core applies them and labels them as defaults.
 */
export function initialMediaOptions(modelId: string, contract: MediaOptionsContract): StoredMediaOptions & { carriedDropped: string[] } {
  const own = readMediaOptions(modelId);
  if (own) return { ...own, values: filterForContract(contract, own.values).kept, carriedDropped: [] };
  let last: StoredMediaOptions | undefined;
  try { last = (JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}') as Record<string, StoredMediaOptions>)[contract.kind]; } catch { last = undefined; }
  if (!last) return { values: {}, interpret: false, carriedDropped: [] };
  const carried = filterForContract(contract, last.values ?? {});
  return { values: carried.kept, interpret: last.interpret === true, carriedDropped: carried.dropped };
}

/** What a send should carry for the selected model (undefined → nothing extra). */
export function mediaOptionsForRequest(modelId: string, contract?: MediaOptionsContract): StoredMediaOptions | undefined {
  if (!contract) return undefined;
  const state = initialMediaOptions(modelId, contract);
  return Object.keys(state.values).length || state.interpret ? { values: state.values, interpret: state.interpret } : undefined;
}

export function optionLabel(spec: MediaOptionSpec): string {
  return spec.label ?? spec.name;
}

/**
 * Estimate from the catalog's per-second price SKUs (`duration_seconds[_with_audio|_without_audio][_<resolution>]`).
 * Returns undefined whenever the SKUs do not match unambiguously — the reply shows the billed cost.
 */
export function estimateMediaCost(contract: MediaOptionsContract, values: MediaOptionValues): number | undefined {
  const skus = contract.pricing_skus;
  const duration = values.duration;
  if (!skus || typeof duration !== 'number' || duration <= 0) return undefined;
  const resolution = typeof values.resolution === 'string' ? values.resolution.toLowerCase() : undefined;
  const audio = values.generate_audio;
  const rows = Object.entries(skus).flatMap(([key, price]) => {
    if (!key.startsWith('duration_seconds')) return [];
    const rest = key.slice('duration_seconds'.length).split('_').filter(Boolean);
    const audioTag = rest.includes('without') ? false : rest.includes('with') ? true : undefined;
    const res = rest.filter((t) => !['with', 'without', 'audio'].includes(t)).join('_') || undefined;
    const p = Number(price);
    return Number.isFinite(p) ? [{ audioTag, res, p }] : [];
  });
  if (!rows.length) return undefined;
  const resRows = resolution ? rows.filter((r) => r.res === resolution) : [];
  const pool = resRows.length ? resRows : rows.filter((r) => r.res === undefined);
  if (!pool.length) return undefined;
  const audioMatch = pool.filter((r) => audio === false ? r.audioTag === false : r.audioTag !== false);
  const pick = audioMatch.length === 1 ? audioMatch[0] : pool.length === 1 ? pool[0] : undefined;
  return pick ? Math.round(pick.p * duration * 10_000) / 10_000 : undefined;
}
