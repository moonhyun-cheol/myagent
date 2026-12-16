import type { ExecutionPolicy } from '../execution-policy.js';

export interface PublicReasoningRecord {
  version: 1;
  /** Only provider-exposed reasoning summaries and visible agent work logs are persisted. */
  format: 'public_summary';
  content: string;
  /** Actual model reported for this assistant response. */
  model?: string;
}

/**
 * Why a continuation notice was issued.
 * resume_cap = 「이어서」 count exhausted; step_limit / task_deadline = step budget or 120-minute
 * whole-task limit; host_limit = host execution limit; model_no_answer = final answer missing;
 * stopped_by_rule = a hook or the loop guard stopped the run.
 */
export type ApplicationNoticeReason =
  | 'resume_cap' | 'step_limit' | 'task_deadline' | 'host_limit' | 'model_no_answer' | 'stopped_by_rule';

export interface ApplicationNotice {
  /** `debug` = Debug mode residue fact (leftover temporary instrumentation). */
  kind: 'continuation' | 'failure' | 'debug';
  /** Machine reason for the UI (redesign step 7); the title/message are display text only. */
  reason?: ApplicationNoticeReason;
  title: string;
  message: string;
  /** Actual runtime model; never replace with a synthetic policy label. */
  model?: string;
  /** Cumulative execution time across explicit continuation runs. */
  elapsedMs?: number;
  /** Last completed orchestration step represented by this notice. */
  step?: number;
}

export interface VideoJobRecord {
  job_id: string;
  provider_id: string;
  model_id: string;
  status: 'pending' | 'failed' | 'completed';
  submitted_at: string;
  updated_at: string;
  /** Last failure/poll note (redacted provider text, capped). */
  error?: string;
}

export interface SessionMessage {
  role: 'user' | 'assistant';
  run_id?: string;
  reply_to_run_id?: string;
  status?: 'completed' | 'stopped';
  content: string;
  at: string;
  model?: string;
  /**
   * Composer selection that produced this reply. Kept separately so a provider
   * alias rewrite of `model` does not erase the user's model-switch boundary.
   */
  selected_model?: string;
  mode?: string;
  /** Normalized public reasoning/work log for this exact assistant response. */
  reasoning?: PublicReasoningRecord;
  /** @deprecated Legacy public work-log field; read for backward compatibility only. */
  thought?: string;
  /** Redacted tool execution snapshots, UI-only (not reasoning). */
  tool_activity?: import('../agent/tool-activity.js').ToolActivity[];
  /**
   * Interleaved response/tool order for this assistant turn (CQR_PA #6). Absent
   * on legacy messages, which fall back to `reasoning → tool_activity` display.
   */
  work_timeline?: import('./work-timeline.js').WorkTimelineItem[];
  /** Local `/outputs/images/...` URLs for chat + image_gen restore */
  image_urls?: string[];
  /**
   * Signature-verified generated media (image/video) for this reply. `image_urls`
   * is still written with the same URLs for older readers and carry/import paths.
   */
  media?: import('../media/media-store.js').MediaRecord[];
  /** Prompt actually sent to the image/video model; a later edit request builds on it. */
  media_prompt?: string;
  /**
   * Provider-side async video job behind this reply. Kept so a timed-out,
   * stopped or failed download can be retrieved later without paying for a
   * new generation (`pending` = retrievable).
   */
  video_job?: VideoJobRecord;
  /** Uploaded files owned by the originating chat; no blob URLs or absolute paths. */
  attachments?: { id: string; name: string; mime: string; url: string }[];
  /** Host/application notice rendered separately from model-authored content. */
  application_notice?: ApplicationNotice;
  /** Set on Plan-mode replies so the UI can offer the Build handoff. */
  workspace_behavior?: ExecutionPolicy['workspace_behavior'];
  /** Plan reply: whether locked P0 constraints were extracted. */
  plan_constraints_locked?: boolean;
  plan_execution?: { version: 1; sourceHash: string; heading: string; items: string[] };
  /** Plan reply already handed off to this Build conversation (hides the Build offer). */
  plan_built_session_id?: string;
  /**
   * Provider-reported token usage for this exact assistant response.
   * `input_tokens` maps to the preceding user request, `output_tokens` to this
   * assistant reply. Absent when the provider did not report usage.
   */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    /** Provider-billed USD for this reply (image/video generation); absent when not reported. */
    cost_usd?: number;
  };
  /**
   * When true, UI may still show the message but it must not be fed back to the model.
   * Used for guardrail / hallucination-block notices that would pollute later turns.
   */
  model_exclude?: boolean;
}

export type ResponsesStateMode = 'provider_state' | 'client_replay';

/** Durable continuation state for a Responses-native conversation chain. */
export interface ResponsesContinuationState {
  version: 1;
  mode: ResponsesStateMode;
  provider_id: string;
  model_id: string;
  previous_response_id?: string;
  /** Tool schema represented by this chain. Missing/mismatched hashes invalidate legacy state. */
  tool_schema_hash?: string;
  /** First ChatMessage index not represented by the preceding response chain. */
  next_message_index: number;
  /**
   * Counting basis for next_message_index. 'dynamic' = durable non-system messages
   * only; system and ephemeral context-profile guidance travel via `instructions`.
   * Absent = legacy full-array chain; safely rebuilt in full on next call.
   */
  index_basis?: 'dynamic';
  /** Hashes over the normalized visible prefix and compatible settings; never raw prompts/keys. */
  request_contract?: {
    version: 1;
    settings_hash: string;
    prefix_hash: string;
    prefix_items: number;
    replay_hash?: string;
  };
  invalidation_reason?: string;
  /** Random correlation key for requests carrying this reset, including retries. */
  invalidation_id?: string;
  /** Exact Responses input/output items used when provider-side storage is unavailable. */
  replay_items?: unknown[];
  reasoning_context?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    reasoning_tokens?: number;
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  updated_at: string;
}

export interface SessionRecord {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: SessionMessage[];
  /** null/undefined = 일반(프로젝트 없음) 대화 */
  project_id?: string | null;
  /** Optional per-chat binding to a registered workspace_root project. */
  workspace_project_id?: string | null;
  /** Explicit binding (including null = detached); absent preserves legacy scope inheritance. */
  workspace_binding_explicit?: boolean;
  /** Snapshot copied from PC defaults when the session is created; independent afterwards. */
  execution_policy?: ExecutionPolicy;
  /** Model selected for this conversation. Missing means inherit scope/global defaults. */
  preferred_model?: string;
  /** Absolute roots writable by this conversation; first entry is the relative-path base and every entry is enforced. */
  allowed_paths?: string[];
  /** 작업 → 할 일 → 고정 지침 for this conversation (max 12 × 500 chars). Core injects it every turn. */
  pinned_instructions?: string[];
  /** The active model/provider owns one chain; switching either starts a new chain. */
  responses_state?: ResponsesContinuationState;
  /** Independent chat/agent/MAR lanes; prevents concurrent roles from sharing a chain. */
  responses_states?: Record<string, ResponsesContinuationState>;
  /**
   * When true the session is archived: hidden from the live workspace tree and
   * shown only in the 보관함 view. Auto-set once a group's visible sessions
   * exceed the preview + hidden threshold; still fully loadable by id.
   */
  archived?: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated_at: string;
  message_count: number;
  project_id?: string | null;
  workspace_project_id?: string | null;
  preferred_model?: string;
  allowed_paths?: string[];
  archived?: boolean;
}
