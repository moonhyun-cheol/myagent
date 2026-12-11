import type { ProviderStore } from './provider-store.js';
import {
  chatCompletion,
  chatCompletionStreamOrStub,
  type ChatContentPart,
  type ChatMessage,
} from './openai-compatible.js';
import { resolveResponsesReasoningSummaryPolicy } from './responses-compatible.js';
import { harnessCompletionExtras } from './harness-policy.js';
import { refreshOpenRouterChatCatalog } from '../models/openrouter-chat-catalog.js';
import { openRouterMediaBase } from '../models/openrouter-media-catalog.js';
import type { SessionMessage } from '../sessions/types.js';
import type { SessionStore } from '../sessions/session-store.js';
import { ProviderError } from './types.js';
import {
  wrapUserMessageWithContext,
  workspaceSystemInstruction,
  defaultChatSystemInstruction,
} from '../chat/chat-context.js';
import { loadUserAgentsPromptBlock } from '../config/user-agents-store.js';

interface ChatUsageResult {
  content: string;
  model: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  generated_media?: import('../media/generated-media-extract.js').GeneratedMedia;
}

function mapChatUsage(
  usage?: import('./openai-compatible.js').CompletionUsage,
): { input_tokens?: number; output_tokens?: number } | undefined {
  if (!usage) return undefined;
  const out: { input_tokens?: number; output_tokens?: number } = {};
  if (typeof usage.prompt_tokens === 'number') out.input_tokens = usage.prompt_tokens;
  if (typeof usage.completion_tokens === 'number') out.output_tokens = usage.completion_tokens;
  return out.input_tokens === undefined && out.output_tokens === undefined ? undefined : out;
}

export class CloudChatService {
  constructor(
    private readonly store: ProviderStore,
    private readonly sessions?: SessionStore,
    private readonly cqrRoot?: string,
  ) {}

  private responsesOptions(
    providerId: string,
    modelId: string,
    wireApi: import('./types.js').ProviderWireApi,
    sessionId?: string,
    baseUrl?: string,
  ) {
    if (wireApi !== 'responses') return {};
    const reasoningSummary = resolveResponsesReasoningSummaryPolicy(providerId, modelId);
    if (!sessionId) return { reasoningSummary };
    if (!this.sessions) return { reasoningSummary, promptCacheSessionId: sessionId };
    // Direct OpenAI has a known provider-side response store. Gateways replay exact
    // encrypted reasoning/output items unless their stateful capability is configured later.
    const mode = providerId === 'openai' && !openRouterMediaBase(baseUrl) ? 'provider_state' as const : 'client_replay' as const;
    const responsesState = this.sessions.responsesState(sessionId, providerId, modelId, mode);
    return {
      reasoningSummary,
      promptCacheSessionId: sessionId,
      responsesState,
      onResponsesState: (state: import('../sessions/types.js').ResponsesContinuationState) => {
        this.sessions?.saveResponsesState(sessionId, state);
      },
    };
  }

  buildMessages(
    userMessage: string,
    attachmentContext: string | undefined,
    history: SessionMessage[],
    systemPrompt?: string,
    hasWorkspaceContext = false,
    imageDataUrls: string[] = [],
    opts?: { skipDefaultSystemInstruction?: boolean },
  ): ChatMessage[] {
    const messages: ChatMessage[] = [];
    const sysParts: string[] = [];
    if (!opts?.skipDefaultSystemInstruction) {
      const layer1 = loadUserAgentsPromptBlock(this.cqrRoot);
      if (layer1) sysParts.push(layer1);
      sysParts.push(defaultChatSystemInstruction());
    }
    if (hasWorkspaceContext) sysParts.push(workspaceSystemInstruction());
    if (systemPrompt?.trim()) sysParts.push(systemPrompt.trim());
    if (sysParts.length) {
      messages.push({ role: 'system', content: sysParts.join('\n\n') });
    }
    for (const m of history) {
      if (m.role === 'user' || m.role === 'assistant') {
        messages.push({ role: m.role, content: m.content });
      }
    }
    const text = wrapUserMessageWithContext(userMessage, attachmentContext);
    if (imageDataUrls.length) {
      const parts: ChatContentPart[] = [{ type: 'text', text }];
      for (const url of imageDataUrls) {
        parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      }
      messages.push({ role: 'user', content: parts });
    } else {
      messages.push({ role: 'user', content: text });
    }
    return messages;
  }

  async complete(
    providerId: string,
    userMessage: string,
    attachmentContext: string | undefined,
    history: SessionMessage[] = [],
    systemPrompt?: string,
    opts?: {
      modelId?: string;
      timeoutMs?: number;
      hasWorkspaceContext?: boolean;
      signal?: AbortSignal;
      imageDataUrls?: string[];
      sessionId?: string;
      reasoningEffort?: string | null;
      onThought?: (text: string) => void;
      skipDefaultSystemInstruction?: boolean;
    },
  ): Promise<ChatUsageResult> {
    return this.completeAt(providerId, userMessage, attachmentContext, history, systemPrompt, opts);
  }

  async completeStream(
    providerId: string,
    userMessage: string,
    attachmentContext: string | undefined,
    history: SessionMessage[],
    onToken: (text: string) => void,
    systemPrompt?: string,
    opts?: {
      modelId?: string;
      timeoutMs?: number;
      hasWorkspaceContext?: boolean;
      signal?: AbortSignal;
      imageDataUrls?: string[];
      sessionId?: string;
      reasoningEffort?: string | null;
      onThought?: (text: string) => void;
      skipDefaultSystemInstruction?: boolean;
    },
  ): Promise<ChatUsageResult> {
    return this.completeStreamAt(
      providerId,
      userMessage,
      attachmentContext,
      history,
      onToken,
      systemPrompt,
      opts,
    );
  }

  private async completeAt(
    providerId: string,
    userMessage: string,
    attachmentContext: string | undefined,
    history: SessionMessage[],
    systemPrompt?: string,
    opts?: {
      modelId?: string;
      timeoutMs?: number;
      hasWorkspaceContext?: boolean;
      signal?: AbortSignal;
      imageDataUrls?: string[];
      sessionId?: string;
      reasoningEffort?: string | null;
      onThought?: (text: string) => void;
      skipDefaultSystemInstruction?: boolean;
    },
  ): Promise<ChatUsageResult> {
    const resolved = this.store.resolveProvider(providerId, opts?.modelId);
    if (!resolved) {
      throw new ProviderError('PROVIDER_NOT_CONFIGURED', `${providerId} API 키가 등록되지 않았습니다.`);
    }

    const { secret, modelId, baseUrl, def, wireApi } = resolved;
    if (secret.api_key.startsWith('stub:')) {
      return {
        content: `[stub cloud · ${def.name} · ${modelId}]\n${userMessage}`,
        model: `${def.name}/${modelId}`,
      };
    }
    const messages = this.buildMessages(
      userMessage,
      attachmentContext,
      history,
      systemPrompt,
      Boolean(opts?.hasWorkspaceContext),
      opts?.imageDataUrls ?? [],
      { skipDefaultSystemInstruction: opts?.skipDefaultSystemInstruction },
    );

    await refreshOpenRouterChatCatalog(baseUrl, this.cqrRoot);
    const result = await chatCompletion(baseUrl, secret.api_key, modelId, messages, {
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      wireApi,
      catalogRoot: this.cqrRoot,
      ...this.responsesOptions(providerId, modelId, wireApi, opts?.sessionId, baseUrl),
      ...harnessCompletionExtras(process.env, { providerId, modelId, baseUrl, root: this.cqrRoot }),
      ...(opts?.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts?.onThought ? { onThought: opts.onThought } : {}),
    });
    return {
      content: result.content,
      model: `${def.name}/${result.model}`,
      usage: mapChatUsage(result.usage),
      ...(result.generated_media ? { generated_media: result.generated_media } : {}),
    };
  }

  private async completeStreamAt(
    providerId: string,
    userMessage: string,
    attachmentContext: string | undefined,
    history: SessionMessage[],
    onToken: (text: string) => void,
    systemPrompt?: string,
    opts?: {
      modelId?: string;
      timeoutMs?: number;
      hasWorkspaceContext?: boolean;
      signal?: AbortSignal;
      imageDataUrls?: string[];
      sessionId?: string;
      reasoningEffort?: string | null;
      onThought?: (text: string) => void;
      skipDefaultSystemInstruction?: boolean;
    },
  ): Promise<ChatUsageResult> {
    const resolved = this.store.resolveProvider(providerId, opts?.modelId);
    if (!resolved) {
      throw new ProviderError('PROVIDER_NOT_CONFIGURED', `${providerId} API 키가 등록되지 않았습니다.`);
    }

    const { secret, modelId, baseUrl, def, wireApi } = resolved;
    const enrichedSystemPrompt = systemPrompt;
    const messages = this.buildMessages(
      userMessage,
      attachmentContext,
      history,
      enrichedSystemPrompt,
      Boolean(opts?.hasWorkspaceContext),
      opts?.imageDataUrls ?? [],
      { skipDefaultSystemInstruction: opts?.skipDefaultSystemInstruction },
    );

    if (!secret.api_key.startsWith('stub:')) await refreshOpenRouterChatCatalog(baseUrl, this.cqrRoot);
    const result = await chatCompletionStreamOrStub(
      baseUrl,
      secret.api_key,
      modelId,
      messages,
      onToken,
      {
        signal: opts?.signal,
        wireApi,
        catalogRoot: this.cqrRoot,
        ...this.responsesOptions(providerId, modelId, wireApi, opts?.sessionId, baseUrl),
        ...harnessCompletionExtras(process.env, { providerId, modelId, baseUrl, root: this.cqrRoot }),
        ...(opts?.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts?.onThought ? { onThought: opts.onThought } : {}),
      },
    );
    return {
      content: result.content,
      model: `${def.name}/${result.model}`,
      usage: mapChatUsage(result.usage),
      ...(result.generated_media ? { generated_media: result.generated_media } : {}),
    };
  }
}
