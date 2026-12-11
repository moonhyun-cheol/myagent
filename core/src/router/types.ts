import type { ExecutionPolicy } from '../execution-policy.js';
import type { ApplicationNotice } from '../sessions/types.js';

export type BuiltinChatMode =
  | 'chat'
  | 'image_gen'
  | 'deep_research'
  | 'web_dev'
  | 'web_landing'
  | 'prompt_master'
  | 'browser_automation'
  | 'browser_agent'
  | 'web_crawl'
  | 'code_agent'
  | 'automaton_direct';

export type ChatMode = BuiltinChatMode | `user:${string}` | `org:${string}`;

export const SKILL_CHAT_MODES: BuiltinChatMode[] = ['web_dev', 'web_landing', 'prompt_master'];

export interface RouteInput {
  message: string;
  explicitMode: ChatMode | null;
  hasAttachments: boolean;
}

export interface RouteDecision {
  mode: ChatMode;
  confidence: number;
  layer: 'explicit' | 'bypass' | 'L1' | 'L2' | 'intent' | 'default';
  matched_tool?: string;
  /** Optional Feature not installed/enabled — orchestrator returns guidance, never LLM. */
  feature_required?: {
    feature_id: string;
    slash: string;
    message: string;
  };
}

/** Workspace UI → 채팅 API — 현재 편집 중 파일 힌트 (경량 컨텍스트) */
export interface EditorContext {
  path: string;
  selection?: string;
  error_snippet?: string;
  /** @ chips — extra workspace paths (files/folders) attached as context. */
  paths?: string[];
}

export interface ChatRequest {
  message: string;
  runId?: string;
  mode?: ChatMode | 'chat';
  attachments?: string[];
  /** Internal execution origin. Background runs are restricted to isolated browser tools. */
  execution_context?: 'interactive' | 'background';
  /** `auto` | `cloud` | registry model id */
  model?: string;
  /** Session-scoped execution policy, snapshotted by the UI when this job is queued. */
  execution_policy?: ExecutionPolicy;
  /** @deprecated web search removed — kept for API compat */
  web_search?: boolean;
  editor_context?: EditorContext;
  /**
   * @deprecated Transition only (one update): older UIs sent 고정 지침 per request. The session
   * record's `pinned_instructions` wins; this is used only when the record has none.
   */
  pinned_instructions?: string[];
  /** True for surfaces that must not receive 고정 지침 (문서 AI 메모). */
  omit_pinned_instructions?: boolean;
  /** Image/video option panel values (names/values from the model's option contract; validated in core). */
  media_options?: Record<string, string | number | boolean>;
  /** Also read option values from the message sentence (optional interpreter). */
  media_options_interpret?: boolean;
  /** Explicit local-session follow-up mode ('edit' | 'new') so the classifier AI is skipped. */
  media_follow_up_mode?: 'auto' | 'edit' | 'new';
  /** Specific generated media URL in this session (`/outputs/images|videos/<session>/<file>`) to continue from. */
  media_target_url?: string;
}

export interface ChatResponse {
  role: 'assistant';
  content: string;
  mode: ChatMode;
  routing: RouteDecision;
  model?: string;
  image?: { url: string; seed?: number };
  images?: { url: string }[];
  research?: { id: string; url: string; title: string };
  web_search?: { applied: boolean; source_count: number };
  /** Workspace paths mutated this code-agent turn (UI Preview auto-open). */
  mutatedPaths?: string[];
  /** Plan mode: locked-constraints extract succeeded (weak UI signal). */
  planConstraintsLocked?: boolean;
  /** Plan reply persisted through the Plan tool plane (Build offer; plain-chat fallbacks never set it). */
  planBuildOffer?: boolean;
  /** Host-side continuation or failure notice surfaced to the workspace UI. */
  applicationNotice?: ApplicationNotice;
  /** Final isolated-browser page that a host UI may promote after background completion. */
  browserHandoff?: { url: string; title: string };
  /** Tokens/billed cost of this reply (image/video modes), forwarded on the SSE `done` event. */
  usage?: { input_tokens?: number; output_tokens?: number; cost_usd?: number };
}
