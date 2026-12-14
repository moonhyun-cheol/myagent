/**
 * Prompt fragment ledger (N6, decision 36 / intended change 17).
 *
 * The model request is assembled from many fragments built in different files. This file is
 * the one place that lists every fragment with a length limit: where it comes from, where it
 * sits in the request, its limit, and what happens past the limit. Builders read their limit
 * from here (`promptLimit`) and report every cut (`reportPromptCut`), so a cut is never
 * silent: the prompt carries a note, and the run ledger records which fragment was cut once per
 * run. `recordPromptRequest` records the per-section size of every model request.
 *
 * Wording of the fragments is not owned here; only sizes, limits and overflow behavior.
 */
import { currentChatRun, recordChatRunEvent, type ChatRun } from '../chat/chat-runs.js';
import type { ChatMessage } from '../providers/openai-compatible.js';

/** Where the fragment rides in the request. */
export type PromptPlacement = 'system' | 'workspace' | 'turn' | 'history' | 'tools';
/**
 * What happens past the limit. Every policy leaves a visible note in the prompt:
 * - digest_noted: lines shortened / later lines dropped, with a footer naming the full file
 * - cut_noted: text cut at the limit, followed by a cut marker
 * - drop_noted: whole entries dropped, with a "N개 생략" count line
 * - fold_noted: older items folded into a one-line summary
 */
export type PromptOverflow = 'digest_noted' | 'cut_noted' | 'drop_noted' | 'fold_noted';
export type PromptLimitUnit = 'chars' | 'entries';

export interface PromptFragmentSpec {
  id: string;
  /** Korean label for diagnostics. */
  label: string;
  placement: PromptPlacement;
  /** File (or data) that produces the fragment. */
  source: string;
  limit: number;
  unit: PromptLimitUnit;
  overflow: PromptOverflow;
  /** Shipped content that must fit without a cut (verify-prompt-ledger fails otherwise). */
  shippedMustFit?: boolean;
}

export const PROMPT_FRAGMENTS = [
  { id: 'user_agents_md', label: '개인화 지침 AGENTS.md', placement: 'system', source: 'data/config/AGENTS.md via core/src/config/user-agents-store.ts',
    limit: 6_000, unit: 'chars', overflow: 'digest_noted', shippedMustFit: true },
  { id: 'skill_prompt', label: '스킬 설명서', placement: 'system', source: 'core/src/skills/skill-prompt-shaping.ts',
    limit: 120_000, unit: 'chars', overflow: 'cut_noted', shippedMustFit: true },
  { id: 'org_context_toc', label: '조직 참조 데이터 목차', placement: 'system', source: 'core/src/providers/organization-context-sources.ts',
    limit: 4_000, unit: 'chars', overflow: 'cut_noted' },
  { id: 'org_context_inline', label: '조직 참조 데이터 본문', placement: 'system', source: 'core/src/providers/organization-context-sources.ts',
    limit: 100_000, unit: 'chars', overflow: 'cut_noted' },
  { id: 'agents_md', label: '제품 메모 AGENTS.md', placement: 'system', source: 'AGENTS.md via core/src/agent/agent-product-memory.ts',
    limit: 7_500, unit: 'chars', overflow: 'digest_noted', shippedMustFit: true },
  { id: 'product_api_roots', label: '제품 API 최상위 경로', placement: 'system', source: 'product-facts.json api.roots',
    limit: 40, unit: 'entries', overflow: 'cut_noted', shippedMustFit: true },
  { id: 'product_api_routes', label: '제품 API 경로 예시', placement: 'system', source: 'product-facts.json api.routes',
    limit: 28, unit: 'entries', overflow: 'cut_noted' },
  { id: 'user_memory', label: '사용자 메모리 전체', placement: 'workspace', source: 'core/src/memory/user-memory-store.ts',
    limit: 9_000, unit: 'chars', overflow: 'drop_noted' },
  { id: 'user_memory_section', label: '사용자 메모리 범위 하나', placement: 'workspace', source: 'core/src/memory/user-memory-store.ts',
    limit: 6_000, unit: 'chars', overflow: 'drop_noted' },
  { id: 'user_memory_entries', label: '사용자 메모리 범위당 개수', placement: 'workspace', source: 'core/src/memory/user-memory-store.ts',
    limit: 20, unit: 'entries', overflow: 'drop_noted' },
  { id: 'repo_map', label: '저장소 지도', placement: 'workspace', source: 'core/src/agent/index/repo-map.ts',
    limit: 6_000, unit: 'chars', overflow: 'cut_noted' },
  { id: 'query_hits', label: '요청 검색 결과', placement: 'turn', source: 'core/src/agent/index/agent-workspace-index.ts',
    limit: 3_500, unit: 'chars', overflow: 'cut_noted' },
  { id: 'editor_selection', label: '편집기 선택 영역', placement: 'turn', source: 'core/src/chat/editor-context.ts',
    limit: 2_000, unit: 'chars', overflow: 'cut_noted' },
  { id: 'editor_paths', label: '편집기 @ 경로', placement: 'turn', source: 'core/src/chat/editor-context.ts',
    limit: 24, unit: 'entries', overflow: 'cut_noted' },
  { id: 'history', label: '이전 대화', placement: 'history', source: 'core/src/chat/history-budget.ts (model budget)',
    limit: 0, unit: 'chars', overflow: 'fold_noted' },
  { id: 'history_assistant', label: '이전 답변 하나', placement: 'history', source: 'core/src/chat/history-budget.ts (model budget)',
    limit: 0, unit: 'chars', overflow: 'cut_noted' },
  { id: 'mcp_tool_description', label: 'MCP 도구 설명', placement: 'tools', source: 'core/src/agent/untrusted-content.ts',
    limit: 500, unit: 'chars', overflow: 'cut_noted' },
] as const satisfies readonly PromptFragmentSpec[];

export type PromptFragmentId = (typeof PROMPT_FRAGMENTS)[number]['id'];

const SPEC_BY_ID = new Map<string, PromptFragmentSpec>(PROMPT_FRAGMENTS.map((f) => [f.id, f]));

export function promptFragmentSpec(id: PromptFragmentId): PromptFragmentSpec {
  return SPEC_BY_ID.get(id)!;
}

/** The fragment's limit (chars or entries, see the spec unit). */
export function promptLimit(id: PromptFragmentId): number {
  return promptFragmentSpec(id).limit;
}

/** Marker appended where a `cut_noted` fragment was cut. */
export function promptCutMarker(originalChars: number, limit: number): string {
  return `… (한도 ${limit.toLocaleString('en-US')}자를 넘어 뒤 ${(originalChars - limit).toLocaleString('en-US')}자 생략)`;
}

export interface PromptCutInfo {
  /** Size before the cut (chars or entries per the fragment unit); omitted when the builder stops early. */
  original?: number;
  /** Size kept in the prompt. */
  kept: number;
  /** Optional detail, e.g. the scope or tool server; never prompt text. */
  detail?: string;
}

import { noteCut, noteSource } from '../providers/request-diagnostics.js';
const reportedCuts = new WeakMap<ChatRun, Set<string>>();
let cutListener: ((id: PromptFragmentId, info: PromptCutInfo) => void) | null = null;

/** Test hook: observe every cut report (also outside a run). */
export function setPromptCutListener(listener: ((id: PromptFragmentId, info: PromptCutInfo) => void) | null): void {
  cutListener = listener;
}

/**
 * Report that a fragment was cut. Recorded in the run ledger once per fragment (and detail)
 * per run, since request builders run again every step.
 */
export function reportPromptCut(id: PromptFragmentId, info: PromptCutInfo): void {
  noteCut(id, info.original, info.kept);
  try { cutListener?.(id, info); } catch { /* observers never change the prompt */ }
  const run = currentChatRun();
  if (!run) return;
  let seen = reportedCuts.get(run);
  if (!seen) { seen = new Set(); reportedCuts.set(run, seen); }
  const key = `${id}\u0000${info.detail ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  const spec = promptFragmentSpec(id);
  recordChatRunEvent('prompt_cut', {
    fragment: id,
    unit: spec.unit,
    limit: spec.limit,
    ...(typeof info.original === 'number' ? { original: info.original } : {}),
    kept: info.kept,
    ...(info.detail ? { detail: info.detail.slice(0, 80) } : {}),
  }, run);
}

export const WORKSPACE_CONTEXT_HEAD = '## Workspace context';
export const TURN_CONTEXT_HEAD = '## Turn context';

export interface PromptRequestSizes {
  system: number;
  workspace: number;
  history: number;
  turn: number;
  user: number;
  /** Assistant tool calls and tool results produced inside this run. */
  run: number;
  tools: number;
  total: number;
  messages: number;
  images: number;
}

function contentChars(m: ChatMessage): { chars: number; images: number } {
  const c = m.content as unknown;
  let chars = 0;
  let images = 0;
  if (typeof c === 'string') chars = c.length;
  else if (Array.isArray(c)) {
    for (const part of c as Array<Record<string, unknown>>) {
      if (typeof part?.text === 'string') chars += part.text.length;
      else if (part?.type === 'image_url' || part?.type === 'input_image') images += 1;
    }
  }
  const calls = (m as { tool_calls?: unknown[] }).tool_calls;
  if (Array.isArray(calls) && calls.length) chars += JSON.stringify(calls).length;
  return { chars, images };
}

function textHead(m: ChatMessage): string {
  const c = m.content as unknown;
  if (typeof c === 'string') return c.slice(0, 40);
  if (Array.isArray(c)) {
    const t = (c as Array<Record<string, unknown>>).find((p) => typeof p?.text === 'string');
    return typeof t?.text === 'string' ? t.text.slice(0, 40) : '';
  }
  return '';
}

/**
 * Per-section size of one model request. Sections follow the assembly order in
 * buildAgentMessages: system, Workspace context, history (earlier turns incl. their replayed
 * turn contexts), the current Turn context, the current user message, then run messages.
 */
export function measurePromptRequest(messages: ChatMessage[], tools: unknown[] = []): PromptRequestSizes {
  const out: PromptRequestSizes = { system: 0, workspace: 0, history: 0, turn: 0, user: 0, run: 0, tools: 0, total: 0, messages: messages.length, images: 0 };
  let lastTurn = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user' && textHead(m).startsWith(TURN_CONTEXT_HEAD)) lastTurn = i;
  });
  // Without a turn context the current user message is the last user message before run messages.
  let currentUser = lastTurn >= 0 ? lastTurn + 1 : -1;
  if (currentUser < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') { currentUser = i; break; }
    }
  }
  messages.forEach((m, i) => {
    const { chars, images } = contentChars(m);
    out.images += images;
    if (m.role === 'system') out.system += chars;
    else if (m.role === 'user' && i < currentUser && textHead(m).startsWith(WORKSPACE_CONTEXT_HEAD)) out.workspace += chars;
    else if (i === lastTurn) out.turn += chars;
    else if (i === currentUser) out.user += chars;
    else if (currentUser >= 0 && i > currentUser) out.run += chars;
    else out.history += chars;
  });
  out.tools = tools.length ? JSON.stringify(tools).length : 0;
  out.total = out.system + out.workspace + out.history + out.turn + out.user + out.run + out.tools;
  return out;
}

const requestCounters = new WeakMap<ChatRun, number>();

/** Record the per-section size of one model request in the run ledger (no-op outside a run). */
export function recordPromptRequest(messages: ChatMessage[], tools: unknown[] = [], kind: 'tools' | 'answer' = 'tools'): void {
  const run = currentChatRun();
  try {
    const s = measurePromptRequest(messages, tools);
    noteSource(messages, tools, s);
    if (!run) return;
    const n = (requestCounters.get(run) ?? 0) + 1;
    requestCounters.set(run, n);
    recordChatRunEvent('prompt', { n, kind, ...s }, run);
  } catch { /* size accounting never changes a request */ }
}
