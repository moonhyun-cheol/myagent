import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertWritablePath } from '../security/path-guard.js';
import { openRouterMediaBase } from './openrouter-media-catalog.js';

export interface OpenRouterChatCapability {
  supported_efforts: string[] | null;
  has_reasoning: boolean;
  tools?: boolean;
  input_modalities?: string[];
}

type Snapshot = { updated_at: number; models: Map<string, OpenRouterChatCapability> };
type Entry = { snapshot?: Snapshot; triedAt?: number; pending?: Promise<void> };
const cache = new Map<string, Entry>();
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (v: unknown): string[] | undefined => Array.isArray(v) && v.length <= 128
  && v.every((x) => typeof x === 'string' && /^[a-z_]{1,48}$/.test(x)) ? [...new Set<string>(v)] : undefined;
const modelId = (v: unknown): v is string => typeof v === 'string' && /^~?[\w.-]+\/[\w.:-]+$/.test(v) && v.length <= 256;

function entry(root: string): { state: Entry; file: string } {
  const file = path.resolve(root, 'data/cache/openrouter-chat-models.json');
  let state = cache.get(file);
  if (!state) {
    state = {};
    try {
      const doc = record(JSON.parse(readFileSync(file, 'utf8')));
      const models = new Map<string, OpenRouterChatCapability>();
      for (const [id, raw] of Object.entries(record(doc.models))) {
        const row = record(raw);
        if (modelId(id) && typeof row.has_reasoning === 'boolean') models.set(id, {
          supported_efforts: row.supported_efforts === null ? null : strings(row.supported_efforts) ?? [],
          has_reasoning: row.has_reasoning,
          tools: typeof row.tools === 'boolean' ? row.tools : undefined,
          input_modalities: strings(row.input_modalities),
        });
      }
      if (doc.version === 1 && typeof doc.updated_at === 'number' && models.size) state.snapshot = { updated_at: doc.updated_at, models };
    } catch { /* no last-known catalog */ }
    cache.set(file, state);
  }
  return { state, file };
}

export function openRouterChatCapability(baseUrl?: string, model?: string | null, root = process.env.MY_AGENT_ROOT): OpenRouterChatCapability | undefined {
  if (!root || !model || !openRouterMediaBase(baseUrl)) return undefined;
  // Exact wire ID: a free variant or routing alias is not assumed equivalent.
  return entry(root).state.snapshot?.models.get(model);
}

/** Public catalog, independent of pricing, credentials and provider aliases. */
export async function refreshOpenRouterChatCatalog(baseUrl?: string, root = process.env.MY_AGENT_ROOT, discovery = false): Promise<void> {
  const base = openRouterMediaBase(baseUrl);
  if (!base || !root) return;
  const { state, file } = entry(root);
  if (state.pending) return state.pending;
  const now = Date.now();
  if (!discovery && state.snapshot && now - state.snapshot.updated_at < 5 * 60_000) return;
  if (state.triedAt !== undefined && now - state.triedAt < 60_000) return;
  state.triedAt = now;
  state.pending = (async () => {
    try {
      const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(4_000), redirect: 'error' });
      if (!res.ok) return;
      const { data } = record(await res.json());
      if (!Array.isArray(data) || data.length > 5_000) return;
      const models = new Map<string, OpenRouterChatCapability>();
      for (const raw of data) {
        const row = record(raw);
        if (!modelId(row.id) || models.has(row.id)) continue;
        const reasoning = record(row.reasoning);
        const params = strings(row.supported_parameters);
        models.set(row.id, {
          supported_efforts: reasoning.supported_efforts === null ? null : strings(reasoning.supported_efforts) ?? [],
          has_reasoning: Boolean(Object.keys(reasoning).length || params?.includes('reasoning') || params?.includes('reasoning_effort')),
          tools: params?.includes('tools'),
          input_modalities: strings(record(row.architecture).input_modalities),
        });
      }
      if (!models.size) return;
      const updated_at = Date.now();
      state.snapshot = { updated_at, models };
      const temp = `${file}.${process.pid}.tmp`;
      assertWritablePath(file, root);
      assertWritablePath(temp, root);
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        writeFileSync(temp, JSON.stringify({ version: 1, updated_at, models: Object.fromEntries(models) }));
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
    } catch { /* best effort; retain the last good catalog */ }
  })().finally(() => { state.pending = undefined; });
  return state.pending;
}
