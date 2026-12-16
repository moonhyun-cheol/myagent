import { createHash, randomUUID } from 'node:crypto';
import { PROVIDER_LIMITS } from '../runtime/limits-ledger.js';
import { currentLlmUsageSessionId, fetchWithUsage } from './llm-usage-log.js';
import { fetchWithDeadline } from './request-deadline.js';
import {
  ProviderHttpError,
  parseRetryAfterHeader,
  providerRetryDelayMs,
  providerRetryLimit,
  withProviderRetry,
} from './retry-policy.js';
import { providerErrorDiagnostics, providerErrorMessageExcerpt } from './provider-error-diagnostics.js';
import { logResponsesBoundary } from './llm-wire-log.js';
import { openRouterMediaBase } from '../models/openrouter-media-catalog.js';
import { openRouterChatCapability } from '../models/openrouter-chat-catalog.js';
import { openRouterReasoningEffort } from './harness-policy.js';
import { ProviderError } from './types.js';
import { readWithIdleTimeout, resolveStreamIdleTimeoutMs } from './stream-idle.js';
import type {
  AgentToolCallPayload,
  ChatCompletionOptions,
  ChatContentPart,
  ChatMessage,
  CompletionResult,
  ToolCompletionResult,
  ToolStreamHandlers,
} from './openai-compatible.js';
import type { ResponsesContinuationState } from '../sessions/types.js';
import {
  collectFromResponsesOutput,
  hasGeneratedMedia,
  mergeGeneratedMedia,
} from '../media/generated-media-extract.js';

export type ResponsesReasoningSummaryPolicy = 'detailed' | 'receive_only' | 'omit';

/**
 * Resolve an explicit Responses summary contract from configured provider/model identity.
 * Unknown and non-OpenAI models omit the request field; returned summaries are still parsed.
 */
export function resolveResponsesReasoningSummaryPolicy(
  providerId: string,
  modelId: string,
): ResponsesReasoningSummaryPolicy {
  const provider = providerId.trim().toLowerCase();
  const model = modelId.trim().toLowerCase();
  const vendor = model.includes('/') ? model.slice(0, model.indexOf('/')) : '';

  if (provider === 'openai' || vendor === 'openai' || model.startsWith('openai:')) return 'detailed';
  if (vendor === 'moonshotai' || vendor === 'moonshot' || /(^|[/:_-])kimi([/:_.-]|$)/.test(model)) {
    return 'receive_only';
  }
  return 'omit';
}

/**
 * Explicit prompt-cache hint for routed models whose upstream caches only on request.
 * OpenAI/DeepSeek/Grok/Gemini 2.5+ cache automatically (implicit), so they get no field.
 * Claude needs opt-in; OpenRouter's Responses API documents top-level `cache_control`
 * as Anthropic automatic caching. Scoped to OpenRouter because other Responses
 * gateways may reject the unknown field. Opt out with MY_AGENT_RESPONSES_CACHE_HINT=0.
 */
export function resolveResponsesPromptCacheHint(
  modelId: string,
  baseUrl?: string,
): Record<string, unknown> | undefined {
  if (/^(0|off|false|no)$/i.test(process.env.MY_AGENT_RESPONSES_CACHE_HINT ?? '')) return undefined;
  let host = '';
  try {
    host = baseUrl ? new URL(baseUrl).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  if (host !== 'openrouter.ai' && !host.endsWith('.openrouter.ai')) return undefined;
  const model = modelId.trim().toLowerCase();
  const vendor = model.includes('/') ? model.slice(0, model.indexOf('/')) : '';
  const name = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  if (vendor === 'anthropic' || /^claude([-_.:]|$)/.test(name)) return { cache_control: { type: 'ephemeral' } };
  return undefined;
}

function isOpenRouterBaseUrl(baseUrl?: string): boolean {
  let host = '';
  try {
    host = baseUrl ? new URL(baseUrl).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
}

/**
 * OpenRouter sticky routing pin. Without it, OpenRouter only sticks to a
 * provider after the first cache hit, so multi-turn agent calls can land on a
 * different upstream and miss its prompt cache. Sent as the `x-session-id`
 * header (not a body field) so the request body, its settings fingerprint and
 * Responses replay contract stay byte-identical. The local session id is
 * hashed so it is never exposed verbatim. Opt out with
 * MY_AGENT_RESPONSES_SESSION_PIN=0.
 */
export function resolveResponsesSessionPin(
  baseUrl: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (/^(0|off|false|no)$/i.test(process.env.MY_AGENT_RESPONSES_SESSION_PIN ?? '')) return undefined;
  const id = sessionId?.trim();
  if (!id || !isOpenRouterBaseUrl(baseUrl)) return undefined;
  return `myagent-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

class ResponsesHttpError extends ProviderHttpError {
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(status, message, retryAfterMs);
    this.name = 'ResponsesHttpError';
  }
}

/**
 * Terminal `response.failed`/`incomplete`/`error` (stream event or HTTP 200 document).
 * `sawOutput` is true when text, reasoning or tool-call items were already received,
 * so a retry could duplicate streamed output and must not happen.
 */
class ResponsesFailedError extends Error {
  constructor(message: string, readonly sawOutput: boolean) {
    super(message);
    this.name = 'ResponsesFailedError';
  }
}

const RATE_LIMIT_FIELD_RE = /"(?:category|reason|code|type)":"rate_limit/i;
const MAX_RATE_LIMIT_DELAY_MS = PROVIDER_LIMITS.responsesMaxRateLimitDelayMs;

/** Rate-limit failures that arrived before any model output (safe to resend the same request). */
export function isRetryableResponsesRateLimit(err: unknown): boolean {
  if (err instanceof ResponsesHttpError) return err.status === 429;
  if (err instanceof ResponsesFailedError) return !err.sawOutput && RATE_LIMIT_FIELD_RE.test(err.message);
  return false;
}

/** Retries per model call (shared retry-policy table; default 3, 0 disables, max 5). */
export function responsesRateLimitRetryLimit(env: NodeJS.ProcessEnv = process.env): number {
  return providerRetryLimit(env);
}

/** Wait before rate-limit retry `attempt` (1-based): 30s, 60s, 120s… or a larger Retry-After, capped at 5 min. */
export function responsesRateLimitDelayMs(
  attempt: number,
  retryAfterMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return Math.min(MAX_RATE_LIMIT_DELAY_MS, providerRetryDelayMs(attempt, 429, retryAfterMs, env));
}

const parseRetryAfterMs = parseRetryAfterHeader;

/**
 * Status that makes this failure retryable before any output (retry-policy table):
 * HTTP errors carry their status; a terminal rate-limit event before output counts as 429.
 */
function responsesRetryStatus(err: unknown): number | undefined {
  if (err instanceof ResponsesHttpError) return err.status;
  if (isRetryableResponsesRateLimit(err)) return 429;
  return undefined;
}

/**
 * Resend only this model call after a retryable provider answer (B48/B51). The failed
 * attempt never advanced Responses state or delivered output, so the request is identical
 * and no tool call or file edit is repeated.
 */
function withRateLimitRetry<T>(opts: ChatCompletionOptions | undefined, operation: () => Promise<T>): Promise<T> {
  return withProviderRetry(opts, () => operation(), responsesRetryStatus);
}

type ResponseReasoningPart = {
  type?: string;
  text?: string;
};

type ResponseOutputItem = {
  type?: string;
  role?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<ResponseReasoningPart | string>;
  summary?: Array<ResponseReasoningPart | string>;
};

type ResponsesDocument = {
  id?: string;
  model?: string;
  output_text?: string;
  output?: ResponseOutputItem[];
  reasoning?: { context?: string };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
  status?: string;
  error?: { message?: string; code?: unknown; type?: unknown; metadata?: { raw?: unknown } };
  detail?: unknown;
};

type PreparedResponseBody = {
  body: Record<string, unknown>;
  requestItems: unknown[];
  fullItems: unknown[];
  settingsHash: string;
};

function fingerprint(value: unknown): string {
  const normalize = (row: unknown): unknown => {
    if (Array.isArray(row)) return row.map(normalize);
    if (row && typeof row === 'object') return Object.fromEntries(
      Object.entries(row).sort(([a], [b]) => a.localeCompare(b)).map(([key, val]) => [key, normalize(val)]),
    );
    return row;
  };
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}

function invalidateResponsesState(opts: ChatCompletionOptions | undefined, reason: string): void {
  const state = opts?.responsesState;
  if (!state) return;
  delete state.previous_response_id;
  delete state.replay_items;
  delete state.request_contract;
  delete state.reasoning_context;
  delete state.usage;
  state.next_message_index = 0;
  state.invalidation_reason = reason;
  state.invalidation_id = randomUUID();
  state.updated_at = new Date().toISOString();
  opts?.onResponsesState?.(structuredClone(state));
}

/** Validate ChatMessage turn pairing before flattening: every assistant tool_calls turn must close before the next non-tool message. */
function validateChatToolTurns(messages: ChatMessage[]): void {
  const turnPending = new Set<string>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role === 'system' || message.ephemeral === true) continue;
    if (message.role === 'tool') {
      const id = message.tool_call_id ?? '';
      if (!id || !turnPending.delete(id)) {
        throw new Error('RESPONSES_TOOL_PAIR_INVALID: orphan/duplicate output');
      }
      continue;
    }
    if (turnPending.size > 0) {
      throw new Error('RESPONSES_TOOL_PAIR_INVALID: unclosed tool call turn before next message');
    }
    if (message.role === 'assistant' && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        if (!call.id || seen.has(call.id)) {
          throw new Error('RESPONSES_TOOL_PAIR_INVALID: duplicate/missing call id');
        }
        seen.add(call.id);
        turnPending.add(call.id);
      }
    }
  }
  if (turnPending.size > 0) {
    throw new Error('RESPONSES_TOOL_PAIR_INVALID: missing tool result; automatic re-execution disabled');
  }
}

/** Validate complete visible history, not just a provider-state delta. Never synthesize results. */
function validateToolPairs(items: unknown[]): void {
  const pending = new Set<string>();
  const seen = new Set<string>();
  let collectingOutputs = false;
  for (const raw of items) {
    const item = raw as { type?: string; role?: string; call_id?: string };
    if (item.type === 'function_call') {
      if (collectingOutputs && pending.size > 0) {
        throw new Error('RESPONSES_TOOL_PAIR_INVALID: interleaved function_call before pending outputs completed');
      }
      if (!item.call_id || seen.has(item.call_id)) throw new Error('RESPONSES_TOOL_PAIR_INVALID: duplicate/missing call id');
      seen.add(item.call_id);
      pending.add(item.call_id);
    } else if (item.type === 'function_call_output') {
      if (!item.call_id || !pending.delete(item.call_id)) throw new Error('RESPONSES_TOOL_PAIR_INVALID: orphan/duplicate output');
      collectingOutputs = pending.size > 0;
    } else if (pending.size > 0 && (collectingOutputs || item.role === 'user')) {
      throw new Error('RESPONSES_TOOL_PAIR_INVALID: turn boundary while tool outputs pending');
    }
  }
  if (pending.size) throw new Error('RESPONSES_TOOL_PAIR_INVALID: missing tool result; automatic re-execution disabled');
}

function alignResponsesStateToolSchema(opts: ChatCompletionOptions | undefined): void {
  const state = opts?.responsesState;
  const currentHash = opts?.promptContext?.tool_schema_hash;
  if (!state || !currentHash || state.tool_schema_hash === currentHash) return;

  const hadCachedChain = Boolean(
    state.previous_response_id
    || state.replay_items?.length
    || state.next_message_index > 0,
  );
  state.tool_schema_hash = currentHash;
  if (hadCachedChain) {
    invalidateResponsesState(opts, 'tool_schema_changed');
  }
  state.updated_at = new Date().toISOString();
  // Persist invalidation before the network request so a failed request cannot
  // resurrect an incompatible provider/replay chain on the next attempt.
  opts?.onResponsesState?.(structuredClone(state));
}

function responseBase(baseUrl: string): string {
  // The endpoint contract is fixed during configuration. Runtime must never
  // rewrite a direct OpenRouter/OpenAI base into the former OWUI passthrough.
  return baseUrl.replace(/\/$/, '');
}

function contentParts(content: ChatMessage['content'], role: ChatMessage['role']): unknown {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content.map((part: ChatContentPart) => {
    if (part.type === 'image_url' && role === 'user') {
      return { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail };
    }
    return { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.type === 'text' ? part.text : '[image]' };
  });
}

/** Convert Chat Completions history into stateless Responses input items. */
export function buildResponsesInput(messages: ChatMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id ?? '',
        output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''),
      });
      continue;
    }
    if (message.content != null && (typeof message.content !== 'string' || message.content.length > 0)) {
      input.push({ role: message.role, content: contentParts(message.content, message.role) });
    }
    for (const call of message.tool_calls ?? []) {
      input.push({
        type: 'function_call',
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
  }
  return input;
}

function responseInstructions(messages: ChatMessage[]): string | undefined {
  const instructions = messages
    // Ephemeral user-tail guidance is native Responses instruction metadata, not
    // a durable conversation item. This keeps continuation chains free of phase notes.
    .filter((message) => message.role === 'system' || message.ephemeral === true)
    .map((message) => typeof message.content === 'string' ? message.content.trim() : '')
    .filter(Boolean)
    .join('\n\n');
  return instructions || undefined;
}

export function buildResponsesTools(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    const row = tool as {
      type?: string;
      function?: { name?: string; description?: string; parameters?: Record<string, unknown>; strict?: boolean };
      name?: string;
      description?: string;
      parameters?: Record<string, unknown>;
      strict?: boolean;
    };
    const fn = row.function ?? row;
    return {
      type: 'function',
      name: fn.name,
      description: fn.description,
      parameters: fn.parameters ?? { type: 'object', properties: {} },
      ...(fn.strict == null ? {} : { strict: fn.strict }),
    };
  });
}

function buildBody(
  model: string,
  messages: ChatMessage[],
  opts: ChatCompletionOptions | undefined,
  tools: unknown[] | undefined,
  boundary: { baseUrl: string; apiKey: string },
): PreparedResponseBody {
  alignResponsesStateToolSchema(opts);
  const state = opts?.responsesState;
  const durableMessages = messages.filter((message) => message.role !== 'system' && message.ephemeral !== true);
  validateChatToolTurns(durableMessages);
  const fullItems = buildResponsesInput(durableMessages);
  validateToolPairs(fullItems);
  const official = Boolean(openRouterMediaBase(boundary.baseUrl));
  const capability = openRouterChatCapability(boundary.baseUrl, model, opts?.catalogRoot);
  if (capability?.tools === false && (tools?.length || (Array.isArray(opts?.extraBody?.tools) && opts.extraBody.tools.length))) {
    throw new ProviderError('MODEL_TOOLS_UNSUPPORTED', `${model} 모델은 도구 사용을 지원하지 않습니다. 작업 모드를 질문으로 바꾸거나 도구를 지원하는 모델을 선택하세요.`);
  }
  if (capability?.input_modalities && !capability.input_modalities.includes('image') && messages.some((message) =>
    message.role === 'user' && message.ephemeral !== true && Array.isArray(message.content)
    && message.content.some((part) => part.type === 'image_url'))) {
    throw new ProviderError('MODEL_IMAGE_INPUT_UNSUPPORTED', `${model} 모델은 이미지 입력을 지원하지 않습니다. 이미지를 제거하거나 이미지 입력을 지원하는 모델을 선택하세요.`);
  }
  const body: Record<string, unknown> = {
    model,
    input: fullItems,
    stream: opts?.stream === true,
    store: state?.mode === 'provider_state',
  };
  const instructions = responseInstructions(messages);
  if (instructions) body.instructions = instructions;
  if (state?.mode === 'client_replay') {
    body.include = ['reasoning.encrypted_content'];
  }
  if (tools?.length) {
    body.tools = buildResponsesTools(tools);
    body.tool_choice = opts?.toolChoice ?? 'auto';
    if (opts?.parallelToolCalls !== undefined) {
      body.parallel_tool_calls = opts.parallelToolCalls;
    }
  }
  // Before extraBody so an explicit provider override still wins.
  const cacheHint = resolveResponsesPromptCacheHint(model, boundary.baseUrl);
  if (cacheHint) Object.assign(body, cacheHint);
  if (opts?.extraBody) Object.assign(body, opts.extraBody);
  delete body.messages;
  delete body.reasoning_effort;
  const requestedEffort = opts?.reasoningEffort?.trim();
  const configured = body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)
    ? body.reasoning as Record<string, unknown>
    : {};
  const reasoning: Record<string, unknown> = {
    ...configured,
    ...(requestedEffort ? { effort: requestedEffort } : {}),
  };
  if (official && 'effort' in reasoning && !openRouterReasoningEffort(
    typeof reasoning.effort === 'string' ? reasoning.effort : null,
    { baseUrl: boundary.baseUrl, modelId: model, root: opts?.catalogRoot },
  )) delete reasoning.effort;
  // Summary generation is a model capability, not a consequence of using the
  // Responses wire protocol. Receive-only/unknown models may still return a
  // summary item, which the response parser preserves without requesting one.
  delete reasoning.summary;
  if (opts?.reasoningSummary === 'detailed' && (!official || capability?.has_reasoning)) reasoning.summary = 'detailed';
  if (!official || Object.keys(reasoning).length) body.reasoning = reasoning;
  else delete body.reasoning;
  // Extra options cannot replace protocol-owned history or storage policy.
  body.input = fullItems;
  body.store = !official && state?.mode === 'provider_state';
  body.stream = opts?.stream === true;
  delete body.previous_response_id;
  const { input: _input, ...settings } = body;
  const settingsHash = fingerprint({
    settings,
    endpoint: boundary.baseUrl.replace(/\/$/, ''),
    account: fingerprint(boundary.apiKey),
    provider: state?.provider_id,
    mode: state?.mode,
  });
  const contract = state?.request_contract;
  const cached = Boolean(state?.previous_response_id || state?.replay_items?.length);
  let reason: string | undefined;
  if (cached) {
    if (contract?.version !== 1) reason = 'legacy_contract';
    else if (contract.settings_hash !== settingsHash) reason = 'settings_changed';
    else if (!Number.isInteger(contract.prefix_items) || contract.prefix_items < 0 || contract.prefix_items > fullItems.length) reason = 'prefix_range';
    else if (contract.prefix_hash !== fingerprint(fullItems.slice(0, contract.prefix_items))) reason = 'prefix_changed';
    else if (state?.mode === 'client_replay' && contract.replay_hash !== fingerprint(state.replay_items)) reason = 'replay_changed';
    else if (state?.mode === 'provider_state' && !state.previous_response_id) reason = 'missing_response_id';
  }
  if (reason) invalidateResponsesState(opts, reason);
  if (cached && !reason && contract && !(official && state?.mode === 'provider_state')) {
    const delta = fullItems.slice(contract.prefix_items);
    body.input = state?.mode === 'client_replay' ? [...(state.replay_items ?? []), ...delta] : delta;
    if (state?.mode === 'client_replay') validateToolPairs(body.input as unknown[]);
    if (state?.mode === 'provider_state') body.previous_response_id = state.previous_response_id;
  }
  return { body, requestItems: body.input as unknown[], fullItems, settingsHash };
}

function usageFrom(doc: ResponsesDocument) {
  return {
    prompt_tokens: doc.usage?.input_tokens,
    completion_tokens: doc.usage?.output_tokens,
    reasoning_tokens: doc.usage?.output_tokens_details?.reasoning_tokens,
    cached_tokens: doc.usage?.input_tokens_details?.cached_tokens,
    cache_write_tokens: doc.usage?.input_tokens_details?.cache_write_tokens,
  };
}

function advanceResponsesState(
  doc: ResponsesDocument,
  messages: ChatMessage[],
  prepared: PreparedResponseBody,
  opts?: ChatCompletionOptions,
  assistant?: ChatMessage,
): void {
  const current = opts?.responsesState;
  if (!current) return;
  if (!doc.id) {
    invalidateResponsesState(opts, 'missing_response_id');
    return;
  }
  const visibleOutput = buildResponsesInput([assistant ?? {
    role: 'assistant', content: outputText(doc) || null, tool_calls: outputToolCalls(doc),
  }]);
  const expectedItems = [...prepared.fullItems, ...visibleOutput];
  const next: ResponsesContinuationState = {
    ...current,
    tool_schema_hash: opts?.promptContext?.tool_schema_hash ?? current.tool_schema_hash,
    previous_response_id: doc.id,
    // The completed response becomes one assistant ChatMessage before the next call.
    // Count only durable non-system messages. Kept for legacy observability,
    // never used to authorize reuse; request_contract validates normalized items.
    next_message_index: messages.filter(
      (message) => message.role !== 'system' && message.ephemeral !== true,
    ).length + 1,
    index_basis: 'dynamic',
    reasoning_context: doc.reasoning?.context ?? current.reasoning_context,
    usage: {
      input_tokens: doc.usage?.input_tokens,
      output_tokens: doc.usage?.output_tokens,
      reasoning_tokens: doc.usage?.output_tokens_details?.reasoning_tokens,
      cached_tokens: doc.usage?.input_tokens_details?.cached_tokens,
      cache_write_tokens: doc.usage?.input_tokens_details?.cache_write_tokens,
    },
    updated_at: new Date().toISOString(),
  };
  if (current.mode === 'client_replay') {
    // Gateways emitting only deltas/output_text cannot supply a complete encrypted replay.
    if (!doc.output?.length) {
      invalidateResponsesState(opts, 'missing_output_items');
      return;
    }
    next.replay_items = [...prepared.requestItems, ...doc.output];
  } else {
    delete next.replay_items;
  }
  next.request_contract = {
    version: 1,
    settings_hash: prepared.settingsHash,
    prefix_items: expectedItems.length,
    prefix_hash: fingerprint(expectedItems),
    ...(next.replay_items ? { replay_hash: fingerprint(next.replay_items) } : {}),
  };
  delete next.invalidation_reason;
  delete current.invalidation_reason;
  delete next.invalidation_id;
  delete current.invalidation_id;
  Object.assign(current, next);
  opts?.onResponsesState?.(structuredClone(next));
}

function outputText(doc: ResponsesDocument): string {
  if (typeof doc.output_text === 'string' && doc.output_text) return doc.output_text;
  const chunks: string[] = [];
  for (const item of doc.output ?? []) {
    if (item.type !== 'message') continue;
    for (const part of item.content ?? []) {
      if (typeof part === 'string') {
        chunks.push(part);
        continue;
      }
      if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
        chunks.push(part.text);
      }
    }
  }
  return chunks.join('');
}

function reasoningPartText(part: ResponseReasoningPart | string): string {
  if (typeof part === 'string') return part.trim();
  if (!part || typeof part !== 'object') return '';
  return typeof part.text === 'string' ? part.text.trim() : '';
}

function outputItemReasoningText(item: ResponseOutputItem): string {
  const summary = (item.summary ?? []).map(reasoningPartText).filter(Boolean).join('\n\n');
  if (summary) return summary;
  return (item.content ?? [])
    .filter((part) => typeof part === 'string' || part.type === 'reasoning_text' || part.type === 'text')
    .map(reasoningPartText)
    .filter(Boolean)
    .join('\n\n');
}

function outputReasoningSummary(doc: ResponsesDocument): string {
  return (doc.output ?? [])
    .filter((item) => item.type === 'reasoning')
    .map(outputItemReasoningText)
    .filter(Boolean)
    .join('\n\n');
}

function outputToolCalls(doc: ResponsesDocument): AgentToolCallPayload[] {
  return (doc.output ?? [])
    .filter((item) => item.type === 'function_call' && item.name)
    .map((item, index) => ({
      id: item.call_id || item.id || `call_${index}_${item.name}`,
      type: 'function' as const,
      function: { name: item.name!, arguments: item.arguments || '{}' },
    }));
}

async function postResponse(
  baseUrl: string,
  apiKey: string,
  body: Record<string, unknown>,
  opts?: ChatCompletionOptions,
): Promise<{ response: Response; url: string }> {
  const url = `${baseUrl.replace(/\/$/, '')}/responses`;
  const serialized = JSON.stringify(body);
  const summary = {
    transport: body.previous_response_id ? 'delta' as const : (opts?.responsesState?.mode === 'client_replay' && opts.responsesState.request_contract && opts.responsesState.replay_items?.length ? 'replay' as const : 'full' as const),
    input_items: (body.input as unknown[]).length,
    serialized_bytes: Buffer.byteLength(serialized),
    invalidation_reason: opts?.responsesState?.invalidation_reason,
  };
  logResponsesBoundary({ phase: 'request', ...summary });
  const sessionPin = opts?.promptCacheMode === 'off'
    ? undefined
    : resolveResponsesSessionPin(baseUrl, opts?.promptCacheSessionId ?? currentLlmUsageSessionId());
  // B45/B37: deadline timer + product fetch waits instead of AbortSignal.any.
  const response = await fetchWithDeadline({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(sessionPin ? { 'x-session-id': sessionPin } : {}),
    },
    body: serialized,
  }, { signal: opts?.signal, timeoutMs: opts?.timeoutMs ?? 300_000 }, (init) => fetchWithUsage(url, init, 1, {
    ...summary, invalidation_id: opts?.responsesState?.invalidation_id,
  }));
  if (!response.ok) {
    let doc: ResponsesDocument = {};
    try { doc = await response.clone().json() as ResponsesDocument; } catch { /* no raw body logging */ }
    logResponsesBoundary({ phase: 'failure', ...summary, status: response.status, ...safeErrorFields(doc, response) });
  }
  return { response, url };
}

// Free-form errors can echo prompts or secrets. Retain bounded protocol identifiers only.
function safeIdentifier(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/.test(value)
    && !/^(sk-|Bearer|eyJ)/i.test(value) ? value : undefined;
}

function safeErrorFields(doc: ResponsesDocument, response?: Response) {
  return providerErrorDiagnostics(doc, response);
}

/** B49: redacted provider description for the failure notice only (never logged). */
function providerMessageSuffix(doc: unknown): string {
  const excerpt = providerErrorMessageExcerpt(doc);
  return excerpt ? ` message=${JSON.stringify(excerpt)}` : '';
}

function assertCompleted(doc: ResponsesDocument, sawOutput = false): void {
  if (doc.error || (doc.status && doc.status !== 'completed')) {
    throw new ResponsesFailedError(
      `RESPONSES_FAILED: status=${safeIdentifier(doc.status) ?? 'error'} ${JSON.stringify(safeErrorFields(doc))}${providerMessageSuffix(doc)}`,
      sawOutput || Boolean(doc.output?.length),
    );
  }
}

async function readDocument(response: Response): Promise<ResponsesDocument> {
  const text = await response.text();
  let doc: ResponsesDocument;
  try {
    doc = JSON.parse(text) as ResponsesDocument;
  } catch {
    throw new ResponsesHttpError(
      response.status,
      `RESPONSES_INVALID_JSON: HTTP ${response.status}; non-JSON/empty body omitted`,
      parseRetryAfterMs(response),
    );
  }
  if (!response.ok) {
    throw new ResponsesHttpError(
      response.status,
      `RESPONSES_HTTP_${response.status}: Provider returned error ${JSON.stringify(safeErrorFields(doc, response))}${providerMessageSuffix(doc)}`,
      parseRetryAfterMs(response),
    );
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('RESPONSES_INVALID_DOCUMENT');
  assertCompleted(doc);
  return doc;
}

async function completionAtImpl(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  opts?: ChatCompletionOptions,
): Promise<CompletionResult> {
  const prepared = buildBody(model, messages, { ...opts, stream: false }, undefined, { baseUrl, apiKey });
  const { response } = await postResponse(baseUrl, apiKey, prepared.body, opts);
  const doc = await readDocument(response);
  const content = outputText(doc);
  const generated = collectFromResponsesOutput(doc.output);
  if (!content && !hasGeneratedMedia(generated)) throw new Error('EMPTY_COMPLETION');
  const reasoning = outputReasoningSummary(doc);
  if (reasoning) opts?.onThought?.(reasoning);
  const usage = usageFrom(doc);
  advanceResponsesState(doc, messages, prepared, opts);
  return {
    content,
    model: doc.model ?? model,
    usage,
    response_id: doc.id,
    ...(hasGeneratedMedia(generated) ? { generated_media: generated } : {}),
  };
}

export async function responsesCompletion(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  opts?: ChatCompletionOptions,
): Promise<CompletionResult> {
  return responsesCompletionAt(responseBase(baseUrl), apiKey, model, messages, opts);
}

type StreamAccumulator = {
  content: string;
  thought: string;
  fallbackThought: string;
  model: string;
  calls: Map<number, AgentToolCallPayload>;
  /** Finished output items that may carry generated images (`image_generation_call`, message parts). */
  mediaItems: ResponseOutputItem[];
  completed?: ResponsesDocument;
};

function applyStreamEvent(raw: string, acc: StreamAccumulator, handlers?: ToolStreamHandlers): void {
  const event = JSON.parse(raw) as Record<string, unknown>;
  const type = String(event.type || '');
  if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
    acc.content += event.delta;
    handlers?.onContent?.(event.delta);
  } else if (/reasoning.*\.delta$/.test(type) && typeof event.delta === 'string') {
    acc.thought += event.delta;
    handlers?.onThought?.(event.delta);
  } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = event.item as ResponseOutputItem | undefined;
    if (type === 'response.output_item.done' && item?.type === 'reasoning') {
      const fallback = outputItemReasoningText(item);
      if (fallback) acc.fallbackThought = [acc.fallbackThought, fallback].filter(Boolean).join('\n\n');
    }
    if (type === 'response.output_item.done' && item && (item.type === 'image_generation_call' || item.type === 'message')) {
      acc.mediaItems.push(item);
    }
    if (item?.type === 'function_call') {
      const index = Number(event.output_index ?? acc.calls.size);
      acc.calls.set(index, {
        id: item.call_id || item.id || `call_${index}`,
        type: 'function',
        function: { name: item.name || '', arguments: item.arguments || '' },
      });
    }
  } else if (type === 'response.function_call_arguments.delta') {
    const index = Number(event.output_index ?? 0);
    const previous = acc.calls.get(index) ?? {
      id: String(event.item_id || `call_${index}`),
      type: 'function' as const,
      function: { name: '', arguments: '' },
    };
    if (typeof event.delta === 'string') previous.function.arguments += event.delta;
    acc.calls.set(index, previous);
  } else if (type === 'response.completed') {
    acc.completed = event.response as ResponsesDocument;
    if (acc.completed?.model) acc.model = acc.completed.model;
  } else if (type === 'response.failed' || type === 'response.incomplete' || type === 'error') {
    const doc = (event.response ?? event) as ResponsesDocument;
    const sawOutput = Boolean(acc.content || acc.thought || acc.fallbackThought || acc.calls.size || acc.mediaItems.length);
    throw new ResponsesFailedError(
      `RESPONSES_FAILED: event=${type} ${JSON.stringify(safeErrorFields(doc))}${providerMessageSuffix(type === 'error' ? { error: event } : doc)}`,
      sawOutput,
    );
  }
}

async function responsesStreamAt(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  tools: unknown[] | undefined,
  handlers: ToolStreamHandlers,
  opts?: ChatCompletionOptions,
): Promise<ToolCompletionResult> {
  const prepared = buildBody(
    model,
    messages,
    { ...opts, stream: true },
    tools,
    { baseUrl, apiKey },
  );
  const { response } = await postResponse(baseUrl, apiKey, prepared.body, opts);
  if (!response.ok) await readDocument(response);
  if (!response.body) throw new Error('NO_RESPONSE_BODY');
  const acc: StreamAccumulator = {
    content: '',
    thought: '',
    fallbackThought: '',
    model,
    calls: new Map(),
    mediaItems: [],
  };
  const reader = response.body.getReader();
  try {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const sawOutput = Boolean(acc.content || acc.thought || acc.calls.size);
    const { done, value } = await readWithIdleTimeout(reader, resolveStreamIdleTimeoutMs(sawOutput));
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
      if (!data || data === '[DONE]') continue;
      applyStreamEvent(data, acc, handlers);
    }
  }
  if (buffer.trim()) {
    const data = buffer.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    if (data && data !== '[DONE]') applyStreamEvent(data, acc, handlers);
  }
  if (!acc.completed) throw new Error('RESPONSES_INCOMPLETE_STREAM: missing response.completed');
  assertCompleted(acc.completed, Boolean(acc.content || acc.thought || acc.calls.size || acc.mediaItems.length));
  const completedCalls = outputToolCalls(acc.completed);
  if (acc.calls.size && !completedCalls.length) {
    throw new Error('RESPONSES_INCONSISTENT_STREAM: terminal response missing streamed tool calls');
  }
  const calls = completedCalls;
  const content = outputText(acc.completed) || acc.content;
  // Gateways may omit large items from the terminal document; streamed items are the fallback.
  const generated = mergeGeneratedMedia(
    collectFromResponsesOutput(acc.completed.output),
    collectFromResponsesOutput(acc.mediaItems),
  );
  if (!acc.thought) {
    const completedThought = acc.completed ? outputReasoningSummary(acc.completed) : '';
    const fallbackThought = completedThought || acc.fallbackThought;
    if (fallbackThought) {
      acc.thought = fallbackThought;
      handlers.onThought?.(fallbackThought);
    }
  }
  if (!content && calls.length === 0 && !hasGeneratedMedia(generated)) throw new Error('EMPTY_COMPLETION');
  if (acc.completed.output?.length) {
    advanceResponsesState(acc.completed, messages, prepared, opts, {
      role: 'assistant', content: content || null, tool_calls: calls,
    });
  } else {
    invalidateResponsesState(opts, 'missing_output_items');
  }
  return {
    content: content || null,
    tool_calls: calls,
    model: acc.model,
    finish_reason: calls.length ? 'tool_calls' : 'stop',
    reasoning: acc.thought || null,
    response_id: acc.completed?.id,
    usage: acc.completed ? usageFrom(acc.completed) : undefined,
    ...(hasGeneratedMedia(generated) ? { generated_media: generated } : {}),
  };
  } finally {
    try { await reader.cancel(); } catch { /* preserve the original error */ }
    reader.releaseLock();
  }
}

export async function responsesCompletionStream(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  onToken: (text: string) => void,
  opts?: ChatCompletionOptions,
): Promise<CompletionResult> {
  const result = await guardedResponses(opts, () => withRateLimitRetry(opts, () => responsesStreamAt(
    responseBase(baseUrl),
    apiKey,
    model,
    messages,
    undefined,
    { onContent: onToken, onThought: opts?.onThought },
    opts,
  )));
  return {
    content: result.content ?? '',
    model: result.model,
    ...(result.generated_media ? { generated_media: result.generated_media } : {}),
  };
}

async function completionWithToolsImpl(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  tools: unknown[],
  opts?: ChatCompletionOptions,
  handlers: ToolStreamHandlers = {},
): Promise<ToolCompletionResult> {
  const base = responseBase(baseUrl);
  if (opts?.stream !== false && (handlers.onContent || handlers.onThought)) {
    return responsesStreamAt(base, apiKey, model, messages, tools, handlers, opts);
  }
  const prepared = buildBody(
    model,
    messages,
    { ...opts, stream: false },
    tools,
    { baseUrl: base, apiKey },
  );
  const { response } = await postResponse(base, apiKey, prepared.body, opts);
  const doc = await readDocument(response);
  const content = outputText(doc) || null;
  const reasoning = outputReasoningSummary(doc);
  if (reasoning) handlers.onThought?.(reasoning);
  const tool_calls = outputToolCalls(doc);
  if (!content && tool_calls.length === 0) throw new Error('EMPTY_COMPLETION');
  advanceResponsesState(doc, messages, prepared, opts);
  return {
    content,
    tool_calls,
    model: doc.model ?? model,
    finish_reason: tool_calls.length ? 'tool_calls' : 'stop',
    reasoning: reasoning || null,
    response_id: doc.id,
    usage: usageFrom(doc),
  };
}

async function guardedResponses<T>(opts: ChatCompletionOptions | undefined, operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    try { invalidateResponsesState(opts, 'request_failed'); }
    catch { throw new AggregateError([error], 'RESPONSES_STATE_PERSIST_FAILED: provider failure; invalidation persistence also failed'); }
    throw error;
  }
}

export async function responsesCompletionAt(
  baseUrl: string, apiKey: string, model: string, messages: ChatMessage[], opts?: ChatCompletionOptions,
): Promise<CompletionResult> {
  return guardedResponses(opts, () => withRateLimitRetry(opts, () => completionAtImpl(baseUrl, apiKey, model, messages, opts)));
}

export async function responsesCompletionWithTools(
  baseUrl: string, apiKey: string, model: string, messages: ChatMessage[], tools: unknown[],
  opts?: ChatCompletionOptions, handlers: ToolStreamHandlers = {},
): Promise<ToolCompletionResult> {
  return guardedResponses(
    opts,
    () => withRateLimitRetry(opts, () => completionWithToolsImpl(baseUrl, apiKey, model, messages, tools, opts, handlers)),
  );
}
