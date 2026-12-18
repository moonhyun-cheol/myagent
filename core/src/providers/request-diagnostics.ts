import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// Diagnostics only. Matching digests stay in memory; section fingerprints contain no raw text.
function prefixHints(items: unknown[]) {
  const sections: Record<string, string> = {};
  let folded: number | undefined;
  const kinds = items.slice(0, 40).map(v => {
    const m = row(v), blocks = list(m.content);
    if (m.type === 'function_call_output' || m.role === 'tool' || blocks.some(b => row(b).type === 'tool_result')) return 'result';
    if (m.type === 'function_call' || list(m.tool_calls).length || blocks.some(b => row(b).type === 'tool_use')) return 'call';
    if (m.role !== 'user') return m.role === 'assistant' ? 'assistant' : m.role === 'system' || m.role === 'developer' ? 'instruction' : 'other';
    const { text } = parts(m.content);
    const summary = /^\[history compress · (\d{1,9}) earlier turns folded\]/.exec(text);
    if (summary) { folded ??= Number(summary[1]); return 'summary'; }
    if (text.startsWith('## Turn context (runtime-provided')) return 'turn';
    if (text.startsWith('Runtime update (not a user request):')) return 'runtime';
    if (!text.startsWith('## Workspace context (runtime-provided')) return 'user';
    if (!Object.keys(sections).length) {
      const keys = new Map([['## 사용자 메모리', 'memory'], ['## 작업 폴더 (Dev Workspace)', 'folder'], ['## Repository map (key symbols)', 'repo']]);
      const groups = new Map<string, string[]>();
      for (const section of text.split(/(?=^## )/m)) {
        const key = keys.get(section.split('\n', 1)[0].trim()) ?? 'rest';
        const group = groups.get(key) ?? [];
        group.push(section);
        groups.set(key, group);
      }
      for (const [key, group] of groups) sections[key] = digest(JSON.stringify(group)).slice(0, 10);
    }
    return 'workspace';
  });
  return { kinds, folded, sections };
}
export const requestKey = Symbol('agent.currentRequest');
type Row = Record<string, unknown>;
const row = (v: unknown): Row => v && typeof v === 'object' ? v as Row : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const names = (tools: unknown) => list(tools).map(t => row(row(t).function).name ?? row(t).name ?? row(t).type)
  .map(n => typeof n === 'string' && /^[\w.:-]{1,128}$/.test(n) ? n : '?');
function parts(content: unknown) {
  if (typeof content === 'string') return { text: content, images: 0 };
  let text = '', images = 0;
  for (const p of list(content)) {
    const part = row(p);
    if (typeof part.text === 'string') text += part.text;
    if (['image_url','input_image','image'].includes(String(part.type))) images++;
  }
  return { text, images };
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
type Source = { tools: string[]; sections: Record<string, number>; current?: { hash: string; images: number; ordinal: number } };
type Scope = { cuts: Map<string, [number | null, number]>; source?: Source };
const scope = new AsyncLocalStorage<Scope>();
export function diagnosticScope<T>(work: () => T, reset: boolean): T {
  return scope.run({ cuts: (!reset && scope.getStore()?.cuts) || new Map() }, work);
}
export function noteCut(id: string, original: number | undefined, kept: number) {
  scope.getStore()?.cuts.set(id, [original ?? null, kept]);
}
export function noteSource(messages: unknown[], tools: unknown[], sizes: object) {
  const state = scope.getStore();
  if (!state) return;
  const sections: Record<string, number> = {};
  for (const key of ['system','workspace','history','turn','user','run','tools']) {
    const value = row(sizes)[key];
    if (typeof value === 'number') sections[key] = Math.ceil(value / 3);
  }
  const source: Source = { tools: names(tools), sections };
  const users = messages.filter(m => row(m).role === 'user');
  const ordinal = users.findIndex(m => Reflect.get(row(m), requestKey) === true);
  if (ordinal >= 0) {
    const { text, images } = parts(row(users[ordinal]).content);
    source.current = { hash: digest(text), images, ordinal };
  }
  state.source = source;
}

/** Inspect the serialized JSON, not the pre-adapter messages. Text estimates exclude vision. */
export function inspectRequest(body: Row, items: unknown[], compare = true) {
  try {
    if (!Array.isArray(body.messages) && !Array.isArray(body.input)) return undefined;
    const state = scope.getStore(), src = compare ? state?.source : undefined;
    const tools = names(body.tools), actual = new Set(tools), expected = new Set(src?.tools);
    const order: string[] = [];
    let index = -1, matches = 0;
    let system = parts(body.instructions ?? body.system).text;
    let images = 0, ordinal = 0, turn = -1, workspace = -1;
    let currentImages: number | undefined;
    for (const [i, v] of items.entries()) {
      const m = row(v), p = parts(m.content);
      const role = String(m.role ?? m.type);
      order.push(['system','developer','user','assistant','tool','function_call','function_call_output','reasoning'].includes(role) ? role : 'other');
      if (role === 'system' || role === 'developer') system += '\n' + p.text;
      images += p.images;
      if (role !== 'user') continue;
      if (src?.current && digest(p.text) === src.current.hash) {
        matches++;
        if (ordinal === src.current.ordinal) { currentImages = p.images; index = i; }
      } else if (p.text.startsWith('## Turn context (')) turn = i;
      else if (p.text.startsWith('## Workspace context (')) workspace = i;
      ordinal++;
    }
    const layers = [0,0,0];
    const markers = [...system.matchAll(/^## Layer ([123]) — /gm)];
    markers.forEach((m,i) => { layers[Number(m[1])-1] += (markers[i+1]?.index ?? system.length) - m.index; });
    const current = src?.current;

    return {
      version: 1, layer_marker_chars: layers, layer_tokens_est: layers.map(n => Math.ceil(n/3)),
      source_tokens_est: src?.sections, turn_cuts: Object.fromEntries(state?.cuts ?? []),
      order: order.join(','), workspace, turn, images,
      prefix: compare ? prefixHints(items) : undefined,
      current: current ? { index, matches, expected_images: current.images, images: currentImages,
        status: index < 0 ? 'unmatched' : current.images !== currentImages ? 'images_changed' : turn >= index || workspace >= index || (turn >= 0 && workspace > turn) ? 'order_changed' : 'matched' } : undefined,
      tools, missing: src && [...expected].filter(n => !actual.has(n)), extra: src && [...actual].filter(n => !expected.has(n)),
    };
  } catch { return undefined; }
}
