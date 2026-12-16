import type { ProviderStore } from '../providers/provider-store.js';
import { PROVIDER_LIMITS, RUN_LIMITS } from '../runtime/limits-ledger.js';
import type { SessionMessage } from '../sessions/types.js';
import type { ToolApprovalOutcome, ToolApprovalRequest } from './tool-approval.js';
import type { AgentRuntimeHooks } from './agent-hooks.js';
import type { AgentToolPack } from './agent-tool-pack.js';
import type { WorkspaceBehavior } from '../execution-policy.js';
import type { ProviderWireApi } from '../providers/types.js';
import type { ResponsesContinuationState } from '../sessions/types.js';

/** Single logical orchestration safety cap. Provider billing/quota remains authoritative. */
export const MAX_AGENT_STEPS = RUN_LIMITS.maxAgentSteps;
export const AGENT_STEP_TIMEOUT_MS = PROVIDER_LIMITS.agentStepTimeoutMs;

export interface CodeAgentCallbacks {
  onToolActivity?: (row: import('./tool-activity.js').ToolActivity) => void;
  onThought?: (text: string) => void;
  /** Model answer text as it streams. `reset`: first text of a later step (replaces the previous step's). */
  onAnswer?: (delta: string, meta?: { reset?: boolean }) => void;
  onCode?: (snippet: { label: string; text: string }) => void;
  /**
   * Workspace disk mutate paths (edit_file / write_file / apply_patch / delete_file).
   * Fired after a successful mutate so UI can open Preview「코드」tabs (Cursor-like).
   */
  onWorkspaceMutate?: (paths: string[]) => void;
  onStatus?: (text: string) => void;
  /** Host/UI lifecycle signal based on an executed tool, not message keywords. */
  onToolComplete?: (event: { tool: string; ok: boolean; durationMs: number }) => void;
  /**
   * Stream UI Accept/Reject. If omitted, approval-gated tools are denied: the model's own
   * `confirm=true` is an intent flag, never an approval (no human can see the call).
   */
  onToolApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalOutcome>;
  /**
   * Trusted in-process harnesses only (fixtures/lab scripts that drive the loop without a
   * UI): accept the model's `confirm=true` as approval when onToolApproval is omitted.
   * Never set from an HTTP request path.
   */
  allowHeadlessConfirm?: boolean;
  /**
   * Per-run step cap reached. The host reviews the run and may grant extra steps
   * (A안: auto under 「나 대신 승인」/Autopilot up to 2 times, otherwise ask the user).
   * Omitted = stop at the cap as before.
   */
  onStepBudgetExhausted?: import('./step-budget-review.js').StepBudgetExhaustedHandler;
}

export interface CodeAgentOptions extends CodeAgentCallbacks {
  workspaceRoot: string;
  userMessage: string;
  systemPrompt?: string;
  history?: SessionMessage[];
  decisionTurn?: import('./task-decision-source.js').DecisionTurn;
  olderHistory?: import('./prior-turn-pages.js').OlderHistory;
  providerId: string;
  /** Resolved once from provider/model configuration before the first LLM step. */
  wireApi?: ProviderWireApi;
  /** Configuration-time native tools decision. When true, runtime fallback to TEXT is forbidden. */
  nativeToolsLocked?: boolean;
  /** Explicit Responses summary contract resolved from provider/model identity. */
  reasoningSummary?: import('../providers/responses-compatible.js').ResponsesReasoningSummaryPolicy;
  /** One native Responses chain per agent run; MAR roles must not share this object. */
  responsesState?: ResponsesContinuationState;
  onResponsesState?: (state: ResponsesContinuationState) => void;
  responsesStateFactory?: (
    lane: string,
    providerId: string,
    modelId: string,
    mode: import('../sessions/types.js').ResponsesStateMode,
  ) => {
    state: ResponsesContinuationState;
    onUpdate: (state: ResponsesContinuationState) => void;
  };
  modelId?: string;
  /** Effective session-scoped reasoning effort. null means provider/model managed. */
  reasoningEffort?: string | null;
  providerStore: ProviderStore;
  signal?: AbortSignal;
  nasWriteConsent?: boolean;
  /** Optional write roots inherited by the exact conversation scope. */
  allowedWriteRoots?: string[];
  workspaceContext?: string;
  /**
   * Question-independent workspace overview (memory, tree, repo map). Sent once as the
   * "## Workspace context" message before history so earlier turns do not replay it.
   */
  stableWorkspaceContext?: string;
  /** Text extracted from attachments (logs, code, docs). */
  attachmentContext?: string;
  cqrRoot: string;
  sessionId?: string;
  /** Authoritative project/workspace id for project-scoped memory proposals. */
  memoryProjectId?: string | null;
  playwrightHeadless?: boolean;
  playwrightAllowLocalhost?: boolean;
  /** Browser routing boundary. Background runs cannot address shell-owned visible tabs. */
  browserRouting?: 'interactive' | 'background';
  /** Optional extra lifecycle hooks (merged with defaults). */
  hooks?: AgentRuntimeHooks;
  /** Image attachments as data URLs — multimodal LLM + UI-target vision. */
  imageDataUrls?: string[];
  /** Force tool pack instead of message heuristic. */
  forceToolPack?: AgentToolPack;
  /**
   * 'none' = no bound work folder: workspaceRoot is an app scratch dir, the web tool pack
   * is enforced, and file-index context (tree/repo map/retrieval) is skipped.
   */
  fileAccess?: 'workspace' | 'none';
  /** Plan/Ask/Agent/Debug workspace behavior from the session execution policy. */
  workspaceBehavior?: WorkspaceBehavior;
  /** Extra system notes prepended after skill prompt. */
  extraSystemNotes?: string[];
  /**
   * Read-only paths outside the workspace the run may read without an external-read card
   * (the selected skill's own reference files / package folder). Never write grants.
   */
  preapprovedReadRoots?: string[];
  /** Autopilot: continuous tool loop (no mid-task 「다음 조치」 stops). */
  autopilot?: boolean;
  /**
   * Host retry / auto-resume of the same user turn. Resumes stored progress regardless of
   * message wording and does not count as a user 「이어서」 resume.
   */
  continuationRetry?: boolean;
}

export interface CodeAgentResult {
  content: string;
  model: string;
  steps: number;
  /** Paths mutated during this run. */
  mutatedPaths?: string[];
  /** Auto checkpoint before first mutate — UI Reject restores this. */
  checkpointId?: string | null;
  /** Diagnostics evidence from an explicit diagnostics tool call. */
  diagnostics?: import('./agent-outcome-gate.js').DiagnosticsEvidenceStatus;
  /** Verify witness from this run. */
  verifyWitness?: import('./agent-claim-gates.js').VerifyWitness | null;
  /** Final HTTP(S) page from an isolated browser run, suitable for explicit UI promotion. */
  browserHandoff?: { url: string; title: string };
  /** Host/application notice kept separate from model-authored content. */
  applicationNotice?: import('../sessions/types.js').ApplicationNotice;
}
