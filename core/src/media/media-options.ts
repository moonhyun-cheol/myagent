/**
 * Model-independent media generation options.
 *
 * Every image/video model is described by the same "option contract" — the provider's own
 * capability descriptors (OpenRouter `supported_parameters`) or an explicit data-file
 * declaration for other gateways. Core never keys behaviour on model names or option words:
 * it renders, validates and forwards whatever the contract lists, and omits everything the
 * user did not choose so the provider default applies.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type MediaKind = 'image' | 'video';
export type MediaOptionType = 'enum' | 'range' | 'integer' | 'boolean' | 'text';
export type MediaOptionValue = string | number | boolean;
export type MediaOptionValues = Record<string, MediaOptionValue>;
export type MediaOptionSource = 'panel' | 'interpreted' | 'default';

export interface MediaOptionSpec {
  name: string;
  type: MediaOptionType;
  values?: (string | number)[];
  min?: number;
  max?: number;
  /** Display-only label from the data file; absent → UI shows the raw name. */
  label?: string;
}

export interface MediaOptionsContract {
  kind: MediaKind;
  source: 'openrouter' | 'declared';
  options: MediaOptionSpec[];
  /** Data-declared starting values; applied only when the contract accepts them. */
  defaults?: MediaOptionValues;
  references?: { min: number; max: number };
  frame_images?: string[];
  pricing_skus?: Record<string, string>;
}

export interface ResolvedMediaOptions {
  values: MediaOptionValues;
  sources: Record<string, MediaOptionSource>;
  dropped: { name: string; value: unknown; reason: 'unsupported' | 'invalid'; source: MediaOptionSource }[];
}

/** Transport-owned request fields: never user options, whatever a catalog lists. */
const RESERVED = new Set([
  'model', 'prompt', 'input_references', 'frame_images', 'response_format', 'stream',
  'provider', 'usage', 'user', 'messages', 'input', 'tools',
]);
const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const RANK: Record<MediaOptionType, number> = { enum: 4, range: 3, integer: 2, text: 1, boolean: 0 };
const object = (x: unknown): Record<string, unknown> => x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function descriptor(name: string, raw: unknown): MediaOptionSpec | null {
  if (!NAME_RE.test(name) || RESERVED.has(name)) return null;
  const d = object(raw);
  const type = d.type;
  if (type === 'enum') {
    const values = (Array.isArray(d.values) ? d.values : [])
      .filter((v): v is string | number => (typeof v === 'string' && v.length > 0 && v.length <= 64) || finite(v))
      .slice(0, 200);
    return values.length ? { name, type: 'enum', values: [...new Set(values)] } : null;
  }
  if (type === 'range' || type === 'integer') {
    const min = finite(d.min) ? d.min : undefined;
    const max = finite(d.max) ? d.max : undefined;
    if (min !== undefined && max !== undefined && min > max) return null;
    if (type === 'range' && (min === undefined || max === undefined)) return { name, type: 'integer', ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
    return { name, type, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
  }
  if (type === 'boolean') return { name, type: 'boolean' };
  // Unknown/new descriptor kinds stay usable as free text instead of being dropped.
  return { name, type: 'text' };
}

/**
 * Merge capability descriptor maps (first source wins order; a more specific type wins
 * over `boolean`, which OpenRouter uses for "supported, shape unspecified").
 */
export function normalizeOptionDescriptors(...sources: unknown[]): MediaOptionSpec[] {
  const merged = new Map<string, MediaOptionSpec>();
  for (const source of sources) {
    for (const [name, raw] of Object.entries(object(source)).slice(0, 128)) {
      const spec = descriptor(name, raw);
      if (!spec) continue;
      const prior = merged.get(name);
      if (!prior || RANK[spec.type] > RANK[prior.type]) merged.set(name, spec);
    }
  }
  return [...merged.values()];
}

/** Re-validate stored specs (disk cache, data files) through the same descriptor rules. */
export function sanitizeOptionSpecs(raw: unknown): MediaOptionSpec[] {
  if (!Array.isArray(raw)) return [];
  const map: Record<string, unknown> = {};
  for (const row of raw.slice(0, 128)) {
    const r = object(row);
    if (typeof r.name === 'string' && !(r.name in map)) map[r.name] = r.type === 'text' ? { type: 'unknown' } : r;
  }
  return normalizeOptionDescriptors(map);
}

export function validateMediaOptionValue(spec: MediaOptionSpec, value: unknown): MediaOptionValue | undefined {
  switch (spec.type) {
    case 'enum': {
      const hit = spec.values?.find((v) => v === value || String(v) === String(value).trim());
      return hit;
    }
    case 'range':
    case 'integer': {
      // Integer steps unless the provider's own bounds are fractional (e.g. 1.5–3).
      const fractional = spec.type === 'range' && [spec.min, spec.max].some((b) => b !== undefined && !Number.isInteger(b));
      const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : NaN;
      if (!Number.isFinite(n) || (!fractional && !Number.isSafeInteger(n))) return undefined;
      if (spec.min !== undefined && n < spec.min) return undefined;
      if (spec.max !== undefined && n > spec.max) return undefined;
      return n;
    }
    case 'boolean':
      if (value === true || value === 'true') return true;
      if (value === false || value === 'false') return false;
      return undefined;
    default: {
      const s = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
      return s && s.length <= 200 && !/[\x00-\x1f\x7f]/.test(s) ? s : undefined;
    }
  }
}

/**
 * Priority: panel (explicit user choice) > interpreted (from the prompt) > data defaults.
 * Nothing else is added: unset options are omitted so the provider default applies.
 */
export function resolveMediaOptions(
  contract: Pick<MediaOptionsContract, 'options'>,
  layers: { panel?: unknown; interpreted?: unknown; defaults?: unknown },
): ResolvedMediaOptions {
  const out: ResolvedMediaOptions = { values: {}, sources: {}, dropped: [] };
  const specs = new Map(contract.options.map((s) => [s.name, s] as const));
  for (const source of ['panel', 'interpreted', 'default'] as const) {
    const layer = object(source === 'default' ? layers.defaults : layers[source]);
    for (const [name, value] of Object.entries(layer).slice(0, 64)) {
      if (name in out.values || value === null || value === undefined || value === '') continue;
      const spec = specs.get(name);
      if (!spec) {
        // Data defaults silently apply only where supported; user/interpreted values are reported.
        if (source !== 'default') out.dropped.push({ name, value, reason: 'unsupported', source });
        continue;
      }
      const accepted = validateMediaOptionValue(spec, value);
      if (accepted === undefined) {
        if (source !== 'default') out.dropped.push({ name, value, reason: 'invalid', source });
        continue;
      }
      out.values[name] = accepted;
      out.sources[name] = source;
    }
  }
  return out;
}

/** Plain-object request field from clients: primitives only, bounded. */
export function sanitizeRequestOptions(raw: unknown): MediaOptionValues | undefined {
  const entries = Object.entries(object(raw))
    .filter(([k, v]) => NAME_RE.test(k) && (typeof v === 'string' ? v.length <= 200 : typeof v === 'boolean' || finite(v)))
    .slice(0, 64);
  return entries.length ? Object.fromEntries(entries) as MediaOptionValues : undefined;
}

// ---------------------------------------------------------------------------------------------
// Data file: labels, defaults, interpreter, declared contracts (no code changes per model).

export interface DeclaredMediaModel {
  /** Provider id this declaration is bound to; `*` = any provider with this model id. */
  provider: string;
  model: string;
  kind: MediaKind;
  options?: MediaOptionSpec[];
  defaults?: MediaOptionValues;
  label?: string;
}

export interface MediaOptionsConfig {
  labels: Record<string, string>;
  value_labels: Record<string, string>;
  /** Compact result-summary templates per option (`{value}` = value text); absent → `label value`. */
  summary_formats: Record<string, string>;
  default_options: Partial<Record<MediaKind, MediaOptionValues>>;
  interpreter: { model: string | null; timeout_ms: number };
  /**
   * Auto-resubmit policy for provider-terminal failures that carry no reason and no charge
   * and end within `fast_fail_ms` of submission (rejected before generation started).
   */
  failure_retry: { video: { max_auto_retries: number; fast_fail_ms: number } };
  declared_models: DeclaredMediaModel[];
}

function defaultsPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', '..', 'config', 'defaults', 'media-options.json'),
    path.join(here, '..', 'config', 'defaults', 'media-options.json'),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

function readJson(file: string): Record<string, unknown> {
  try { return object(JSON.parse(readFileSync(file, 'utf8'))); } catch { return {}; }
}

function stringMap(raw: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(object(raw)).filter(([k, v]) => k.length <= 64 && typeof v === 'string' && v.length <= 64)) as Record<string, string>;
}

function declared(raw: unknown): DeclaredMediaModel[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 500).flatMap((row) => {
    const r = object(row);
    const model = typeof r.model === 'string' ? r.model.trim() : '';
    const kind = r.kind === 'image' || r.kind === 'video' ? r.kind : null;
    if (!model || model.length > 256 || !kind) return [];
    return [{
      provider: typeof r.provider === 'string' && r.provider.trim() ? r.provider.trim() : '*',
      model, kind,
      ...(Array.isArray(r.options) ? { options: sanitizeOptionSpecs(r.options) } : {}),
      ...(sanitizeRequestOptions(r.defaults) ? { defaults: sanitizeRequestOptions(r.defaults) } : {}),
      ...(typeof r.label === 'string' && r.label.trim() ? { label: r.label.trim().slice(0, 120) } : {}),
    }];
  });
}

let cachedConfig: { key: string; config: MediaOptionsConfig } | null = null;

/** Core defaults merged with the PC's `data/config/media-options.json` (user/org override). */
export function loadMediaOptionsConfig(cqrRoot?: string): MediaOptionsConfig {
  const userFile = cqrRoot ? path.join(cqrRoot, 'data', 'config', 'media-options.json') : '';
  const key = `${userFile}`;
  if (cachedConfig?.key === key && process.env.MY_AGENT_MEDIA_OPTIONS_NOCACHE !== '1') return cachedConfig.config;
  const base = readJson(defaultsPath());
  const user = userFile && existsSync(userFile) ? readJson(userFile) : {};
  const interp = { ...object(base.interpreter), ...object(user.interpreter) };
  const defaults = (raw: unknown, kind: MediaKind) => sanitizeRequestOptions(object(raw)[kind]);
  const config: MediaOptionsConfig = {
    labels: { ...stringMap(base.labels), ...stringMap(user.labels) },
    value_labels: { ...stringMap(base.value_labels), ...stringMap(user.value_labels) },
    summary_formats: { ...stringMap(base.summary_formats), ...stringMap(user.summary_formats) },
    default_options: {
      image: { ...defaults(base.default_options, 'image'), ...defaults(user.default_options, 'image') },
      video: { ...defaults(base.default_options, 'video'), ...defaults(user.default_options, 'video') },
    },
    interpreter: {
      model: typeof interp.model === 'string' && interp.model.trim() ? interp.model.trim() : null,
      timeout_ms: finite(interp.timeout_ms) && interp.timeout_ms > 0 ? Math.min(interp.timeout_ms, 120_000) : 30_000,
    },
    failure_retry: { video: videoRetry(object(base.failure_retry).video, object(user.failure_retry).video) },
    // User declarations come first so they override a shipped one for the same model.
    declared_models: [...declared(user.declared_models), ...declared(base.declared_models)],
  };
  cachedConfig = { key, config };
  return config;
}

function videoRetry(base: unknown, user: unknown): { max_auto_retries: number; fast_fail_ms: number } {
  const merged = { ...object(base), ...object(user) };
  const retries = merged.max_auto_retries;
  const fast = merged.fast_fail_ms;
  return {
    // Hard ceiling of 2: each resubmission is a new paid request if the provider does start.
    max_auto_retries: finite(retries) && retries >= 0 ? Math.min(Math.floor(retries), 2) : 0,
    fast_fail_ms: finite(fast) && fast > 0 ? Math.min(fast, 600_000) : 60_000,
  };
}

export function resetMediaOptionsConfigCache(): void {
  cachedConfig = null;
}

export function findDeclaredMediaModel(config: MediaOptionsConfig, providerId: string | undefined, modelId: string, kind?: MediaKind): DeclaredMediaModel | undefined {
  return config.declared_models.find((d) => d.model === modelId && (!kind || d.kind === kind)
    && (d.provider === '*' || d.provider === providerId));
}

/** Attach display labels and finalize data defaults against the contract. */
export function finalizeContract(contract: MediaOptionsContract, config: MediaOptionsConfig, extraDefaults?: MediaOptionValues): MediaOptionsContract {
  const options = contract.options.map((o) => (config.labels[o.name] ? { ...o, label: config.labels[o.name] } : o));
  const defaults = resolveMediaOptions({ options }, {
    defaults: { ...config.default_options[contract.kind], ...contract.defaults, ...extraDefaults },
  }).values;
  return { ...contract, options, ...(Object.keys(defaults).length ? { defaults } : { defaults: undefined }) };
}

// ---------------------------------------------------------------------------------------------
// Human-readable summaries (Korean UI copy; option names come from the contract/data labels).

const SOURCE_LABEL: Record<MediaOptionSource, string> = { panel: '직접 선택', interpreted: '문장에서 읽음', default: '기본값' };

function valueText(value: unknown, config: MediaOptionsConfig): string {
  if (value === true) return '켬';
  if (value === false) return '끔';
  const s = String(value);
  return config.value_labels[s] ?? s;
}

export function describeAppliedOptions(contract: MediaOptionsContract, resolved: ResolvedMediaOptions, config: MediaOptionsConfig): string[] {
  const label = (name: string) => contract.options.find((o) => o.name === name)?.label ?? config.labels[name] ?? name;
  const item = (name: string, value: unknown) => {
    const text = valueText(value, config);
    const format = config.summary_formats[name];
    return format && format.includes('{value}') ? format.replace('{value}', text) : `${label(name)} ${text}`;
  };
  const lines: string[] = [];
  const entries = Object.entries(resolved.values);
  const sources = new Set(entries.map(([k]) => resolved.sources[k]));
  if (!entries.length) {
    lines.push('요청: 지정 없음 (공급사 기본값)');
  } else if (sources.size === 1) {
    // One shared source is stated once instead of after every value.
    lines.push(`요청: ${entries.map(([k, v]) => item(k, v)).join(' · ')} (${SOURCE_LABEL[[...sources][0]]})`);
  } else {
    lines.push(`요청: ${entries.map(([k, v]) => `${item(k, v)} (${SOURCE_LABEL[resolved.sources[k]]})`).join(' · ')}`);
  }
  if (resolved.dropped.length) {
    const dropped = resolved.dropped.map((d) => `${label(d.name)} ${String(d.value).slice(0, 40)}`);
    lines.push(`이 모델이 받지 않아 뺀 옵션: ${dropped.join(' · ')}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Optional natural-language interpretation (the user's sentence → contract option values).

export function interpreterSystemPrompt(contract: MediaOptionsContract): string {
  const lines = contract.options.map((o) => {
    const shape = o.type === 'enum' ? `one of ${JSON.stringify(o.values)}`
      : o.type === 'range' || o.type === 'integer' ? `${[o.min, o.max].some((b) => b !== undefined && !Number.isInteger(b)) ? 'number' : 'integer'}${o.min !== undefined ? ` >= ${o.min}` : ''}${o.max !== undefined ? ` <= ${o.max}` : ''}`
        : o.type === 'boolean' ? 'true or false' : 'short string';
    return `- ${o.name}${o.label ? ` (${o.label})` : ''}: ${shape}`;
  });
  return [
    `You convert a user's ${contract.kind} generation request into API options.`,
    'Allowed options (use exactly these names and values):',
    ...lines,
    'Rules:',
    '- Include an option ONLY when the user explicitly asked for it (e.g. a resolution, length, orientation). Never guess.',
    '- Map wording to the closest allowed value (e.g. "세로"/"vertical" -> a portrait aspect ratio such as 9:16 when allowed).',
    '- "prompt": the user\'s description with the option phrases removed. Keep the original language, meaning and details; add nothing.',
    'Reply with JSON only: {"options": {...}, "prompt": "..."}',
  ].join('\n');
}

export function parseInterpreterReply(text: string): { options: MediaOptionValues; prompt?: string } | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const doc = object(JSON.parse(text.slice(start, end + 1)));
    const options = sanitizeRequestOptions(doc.options) ?? {};
    const prompt = typeof doc.prompt === 'string' && doc.prompt.trim() ? doc.prompt.trim().slice(0, 8_000) : undefined;
    return { options, ...(prompt ? { prompt } : {}) };
  } catch {
    return null;
  }
}
