/**
 * Request size accounting for the agent context gate (B50).
 *
 * The gate used to count characters ÷ 4 and ignore tool definitions. Korean text is
 * close to one token per syllable, and large tool catalogs were ~0.8MB, so long runs
 * hit the model window (HTTP 400) while the gate still read < 45%.
 *
 * - Estimate: ASCII ≈ 3 chars/token, other characters ≈ 1.2 tokens each, tool
 *   definitions counted from their JSON.
 * - Calibration: the provider's reported input tokens for the last request correct the
 *   estimate (per model, in-memory).
 * - Learned window: a context-length rejection records the window the provider stated
 *   (or the failed request size) so later requests stay below it.
 */
import type { ChatMessage } from '../providers/openai-compatible.js';
import { chatContentToText } from '../providers/openai-compatible.js';
import { resolveContextBudgets } from '../providers/model-context-limits.js';
import type { ProviderWireApi } from '../providers/types.js';
import { providerErrorStatus } from '../providers/retry-policy.js';

const ASCII_CHARS_PER_TOKEN = 3;
const NON_ASCII_TOKENS_PER_CHAR = 1.2;
/** Role / framing overhead per message. */
const MESSAGE_OVERHEAD_TOKENS = 4;
/** One image part after the 1568px shrink (vision models bill roughly 1-2K tokens each). */
export const IMAGE_PART_TOKENS = 1600;
const MIN_RATIO = 0.25;
const MAX_RATIO = 10;
/** Share of a learned window that requests may use. */
const LEARNED_WINDOW_SHARE = 0.95;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) ascii += 1;
    else if (code >= 0xdc00 && code <= 0xdfff) continue; // low surrogate: counted with its pair
    else other += 1;
  }
  return Math.ceil(ascii / ASCII_CHARS_PER_TOKEN + other * NON_ASCII_TOKENS_PER_CHAR);
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(chatContentToText(message.content));
    if (Array.isArray(message.content)) {
      // chatContentToText renders an image as "[image]"; count its real share instead.
      for (const part of message.content) if (part?.type === 'image_url') total += IMAGE_PART_TOKENS;
    }
    for (const call of message.tool_calls ?? []) {
      total += estimateTextTokens(call.function?.name ?? '') + estimateTextTokens(call.function?.arguments ?? '');
    }
  }
  return total;
}

const toolTokenCache = new WeakMap<object, number>();

/** Tool definitions sent with the request (native tool protocols). Cached per array. */
export function estimateToolsTokens(tools: readonly unknown[] | null | undefined): number {
  if (!tools?.length) return 0;
  const cached = toolTokenCache.get(tools);
  if (cached !== undefined) return cached;
  let tokens = 0;
  try { tokens = estimateTextTokens(JSON.stringify(tools)); } catch { tokens = 0; }
  toolTokenCache.set(tools, tokens);
  return tokens;
}

/** Uncalibrated estimate of one request: messages + tool definitions. */
export function estimateRequestTokens(messages: ChatMessage[], toolTokens = 0): number {
  return estimateMessagesTokens(messages) + Math.max(0, Math.floor(toolTokens));
}

type Calibration = { ratio: number; learnedWindowTokens?: number; updatedAt: number };
const calibrationByModel = new Map<string, Calibration>();
const modelKey = (modelId?: string | null) => (modelId ?? '').trim().toLowerCase() || '(default)';

export function contextCalibrationRatio(modelId?: string | null): number {
  return calibrationByModel.get(modelKey(modelId))?.ratio ?? 1;
}

export function learnedContextWindow(modelId?: string | null): number | undefined {
  return calibrationByModel.get(modelKey(modelId))?.learnedWindowTokens;
}

/** Remember reported input tokens for a request whose uncalibrated estimate is known. */
export function recordContextUsage(input: { modelId?: string | null; estimatedTokens: number; actualTokens: number }): number {
  const key = modelKey(input.modelId);
  const current = calibrationByModel.get(key);
  if (!(input.estimatedTokens > 0) || !(input.actualTokens > 0)) return current?.ratio ?? 1;
  const ratio = Math.min(MAX_RATIO, Math.max(MIN_RATIO, input.actualTokens / input.estimatedTokens));
  calibrationByModel.set(key, { ...current, ratio, updatedAt: Date.now() });
  return ratio;
}

const STATED_WINDOW_RE = /maximum context length is\s+([\d,]{4,})|context (?:length|window)(?: limit)?(?: of| is)?\s+([\d,]{4,})\s*tokens/i;

/**
 * A context-length rejection: remember the provider-stated window, or the failed
 * request's calibrated size when none is stated.
 */
export function noteContextOverflow(input: {
  modelId?: string | null;
  estimatedTokens: number;
  error?: unknown;
}): { learnedWindowTokens: number; ratio: number } {
  const key = modelKey(input.modelId);
  const current = calibrationByModel.get(key) ?? { ratio: 1, updatedAt: 0 };
  const message = input.error instanceof Error ? input.error.message : String(input.error ?? '');
  const m = STATED_WINDOW_RE.exec(message);
  const stated = m ? Number((m[1] ?? m[2]).replace(/,/g, '')) : NaN;
  const failedSize = Math.max(1_024, Math.floor(input.estimatedTokens * current.ratio));
  const learned = Number.isFinite(stated) && stated >= 1_024 ? stated : Math.floor(failedSize * 0.9);
  const learnedWindowTokens = Math.min(current.learnedWindowTokens ?? Infinity, learned);
  calibrationByModel.set(key, { ...current, learnedWindowTokens, updatedAt: Date.now() });
  return { learnedWindowTokens, ratio: current.ratio };
}

export function resetContextCalibration(): void {
  calibrationByModel.clear();
}

/** Input tokens the provider processed. Anthropic Messages reports cache reads/writes separately. */
export function actualInputTokens(
  usage: { prompt_tokens?: number; cached_tokens?: number; cache_write_tokens?: number } | null | undefined,
  wireApi?: ProviderWireApi,
): number {
  if (!usage) return 0;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const prompt = n(usage.prompt_tokens);
  return wireApi === 'messages' ? prompt + n(usage.cached_tokens) + n(usage.cache_write_tokens) : prompt;
}

/**
 * Input budget in tokens: effective window minus the output reservation, capped by a
 * learned window. Never below half of the effective window.
 */
export function resolveInputBudgetTokens(modelId?: string | null): number {
  const budgets = resolveContextBudgets(modelId);
  const effective = budgets.effectiveContextLength;
  const output = budgets.maxOutputTokens && budgets.maxOutputTokens > 0 ? budgets.maxOutputTokens : 0;
  let budget = Math.max(Math.floor(effective * 0.5), effective - output);
  const learned = learnedContextWindow(modelId);
  if (learned) budget = Math.min(budget, Math.floor(learned * LEARNED_WINDOW_SHARE));
  return Math.max(1_024, budget);
}

const OVERFLOW_TEXT_RE = /"(?:category|reason)":"context_length"|context[_ ]length[_ ]exceeded|context.{0,30}(?:length|window)|maximum.{0,30}tokens|prompt is too long|too many (?:input )?tokens|input.{0,20}too long|request entity too large|payload too large/i;

/** Model rejected the request for its size (failure class, not message prose of the user). */
export function isContextOverflowError(err: unknown): boolean {
  const status = providerErrorStatus(err);
  if (status === 413) return true;
  if (status !== undefined && status !== 400) return false;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return OVERFLOW_TEXT_RE.test(message.slice(0, 4_000));
}
