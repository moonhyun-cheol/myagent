/**
 * Limits ledger (redesign B-plan step 3-2): every time and count limit that bounds one chat
 * run, its model calls, approvals, tools and index waits lives here. Original modules keep
 * their exported names but only re-export these values, so behavior and env ranges are
 * unchanged. Each constant's comment below records its purpose and rationale.
 *
 * This file must stay import-free so any module can depend on it without import cycles.
 * Environment overrides are parsed only here.
 */

type Env = NodeJS.ProcessEnv;

const MINUTE_MS = 60_000;

/** 2. One chat run (agent orchestration). */
export const RUN_LIMITS = {
  /** Single logical orchestration safety cap. Provider billing/quota remains authoritative. */
  maxAgentSteps: 100,
  /** Steps granted when the step cap (or a time checkpoint) is reached. */
  stepBudgetExtension: 50,
  /** Automatic grants before the user is asked. */
  stepBudgetMaxAutoGrants: 2,
  /** Wall-time review checkpoint inside one run, even below the step cap. */
  stepBudgetTimeCheckIntervalMs: 30 * MINUTE_MS,
  /** From this run age on, nothing is granted automatically; the user is asked. */
  stepBudgetAutoGrantMaxElapsedMs: 60 * MINUTE_MS,
  /** Step-budget review model call. */
  stepBudgetReviewTimeoutMs: 90_000,
  /**
   * Whole step-budget review, every reviewer candidate included (B43). Candidates are still
   * tried in order; a later one only gets the time left, so one review never waits 3 × 90 s.
   */
  stepBudgetReviewTotalMs: 150_000,
  /** Default resumes of one continuation chain (env MY_AGENT_MAX_CONTINUATION_RESUMES). */
  maxContinuationResumes: 5,
  /** Budget band fractions of the per-run step budget (env MY_AGENT_BUDGET_*_FRACTION). */
  budgetConvergeFraction: 0.7,
  budgetFinalizeFraction: 0.9,
  /**
   * Whole-task deadline of one chat run (120 min, user decision 2026-12-08). Step 5 enforces it:
   * the step loop stops at the next step boundary and keeps a continuation (env MY_AGENT_TASK_DEADLINE_MS).
   */
  taskDeadlineMs: 120 * MINUTE_MS,
  /** A model call or tool still running this long past the deadline is cancelled (env MY_AGENT_TASK_DEADLINE_GRACE_MS). */
  taskDeadlineGraceMs: 5 * MINUTE_MS,
  /** App exit after the user confirmed: wait this long for running chat runs to stop. */
  shutdownConfirmedStopWaitMs: 10_000,
  /** Windows logoff/shutdown and update exit (no prompt possible). */
  shutdownUnattendedStopWaitMs: 3_000,
} as const;

/** 3. Model calls. */
export const PROVIDER_LIMITS = {
  /** One agent model call. */
  agentStepTimeoutMs: 600_000,
  /** Upper bound for the summed waits of one call's retries. */
  retryTotalWaitCapMs: 300_000,
  /** Upper bound for one retry wait. */
  retryMaxSingleDelayMs: 300_000,
  /** Responses rate-limit wait cap. */
  responsesMaxRateLimitDelayMs: 300_000,
  /** Stream stall after output has started (env MY_AGENT_STREAM_IDLE_TIMEOUT_MS). */
  streamIdleTimeoutMs: 120_000,
  /** Stream stall before the first output delta (env MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS). */
  streamFirstOutputIdleTimeoutMs: 300_000,
  /** `toolChoice: required` native-tool probe call. */
  nativeToolProbeTimeoutMs: 30_000,
  /** Model list fetch. */
  modelListFetchTimeoutMs: 20_000,
} as const;

/** 4. Approvals and automatic review. */
export const APPROVAL_LIMITS = {
  /** Server-side approval card wait; sent to the UI as timeout_ms. */
  toolApprovalTimeoutMs: 5 * MINUTE_MS,
  /** Manual reproduction (login, device, UI flow) approval wait. */
  debugReproTimeoutMs: 20 * MINUTE_MS,
  /** Hard ceiling for one approval review, all fallback routes included. */
  autoReviewTotalTimeoutMs: 45_000,
  /** Decision-model latest-version probe. */
  decisionProbeTimeoutMs: 2_500,
  /** One review model call (HTTP and chatCompletion routes). */
  autoReviewCallTimeoutMs: 8_000,
} as const;

/** 5. Tool execution. */
export const TOOL_LIMITS = {
  runTerminalTimeoutMs: 120_000,
  /**
   * After the terminal child exits, wait at most this long for its output pipes to close (B28).
   * A detached grandchild that inherited stdout keeps the pipe open; the command result no
   * longer waits for the whole tool timeout because of it.
   */
  terminalPipeDrainAfterExitMs: 3_000,
  /** Internal helpers (git command default, git init). */
  terminalHelperTimeoutMs: 30_000,
  /** taskkill and the stop watchdog. */
  processKillTimeoutMs: 5_000,
  gitToolTimeoutMs: 180_000,
  runTestsTimeoutMs: 180_000,
  runDiagnosticsTimeoutMs: 120_000,
  searchWalkTimeLimitMs: 8_000,
  ripgrepProbeTimeoutMs: 3_000,
  ripgrepSearchTimeoutMs: 30_000,
  queryHintWalkBudgetMs: 500,
  userMcpToolTimeoutMs: 120_000,
  /** Text of one user MCP tool result kept for the model (UTF-8 bytes, head + tail, B24). */
  userMcpResultTextBytes: 100_000,
  /** A server's tool list is reused this long between tool calls (B24). */
  userMcpToolListCacheMs: 60_000,
  pluginRunnerTimeoutMs: 60_000,
  automatonMcpDefaultTimeoutMs: 3_600_000,
  automatonMcpReconnectAttempts: 3,
  browserNavigationTimeoutMs: 20_000,
  browserActionTimeoutMs: 30_000,
  playwrightMcpTimeoutMs: 120_000,
  visibleBrowserRequestTimeoutMs: 20_000,
  browserVisionMaxSteps: 6,
  browserVisionCallTimeoutMs: 120_000,
  webCrawlPageTimeoutMs: 25_000,
  sshDefaultTimeoutMs: 30_000,
  sshMaxTimeoutMs: 600_000,
  sshConnectTimeoutMs: 15_000,
  /** Idle pooled SSH connection is closed after this. */
  sshIdleConnectionMs: 60_000,
  webAssetFetchTimeoutMs: 30_000,
  datasetReadTimeoutMs: 8_000,
  datasetDefaultRowLimit: 50,
  datasetMaxRowLimit: 200,
} as const;

/** Automaton MCP per-tool overrides of `automatonMcpDefaultTimeoutMs`. */
export const AUTOMATON_TOOL_TIMEOUT_MS: Readonly<Record<string, number>> = Object.freeze({
  amazon_return_manager_direct: 3_600_000,
  downloadtable_ctr: 3_600_000,
  downloadtable_po_review: 3_600_000,
  livesi_base_source: 3_600_000,
  po_bms_workfile: 3_600_000,
  po_prep_adv: 1_800_000,
  return_chi_squared: 7_200_000,
  us_sample_stock_lookup: 1_800_000,
});

/** 6. Index and search. */
export const INDEX_LIMITS = {
  embedPromptSyncBudgetMs: 500,
  embedColdWaitMs: 120_000,
  cloudEmbeddingTimeoutMs: 45_000,
  embedMaxFiles: 800,
  embedMaxChunks: 5_000,
} as const;

/** 7. Stored conversations. */
export const SESSION_LIMITS = {
  /** Stored size (UTF-8 bytes of message rows + continuation state) that shows the large-conversation notice. */
  largeConversationBytes: 10 * 1024 * 1024,
  /** Per tool-activity row output kept in storage; same cap as live rows (MAX_TOOL_ACTIVITY_OUTPUT_CHARS). */
  toolActivityOutputChars: 200_000,
  /** Run ledger (N3): events kept per run; later events are counted (total + per type) on the end row, not stored. */
  runEventsPerRun: 1000,
  /** Run ledger: finished runs older than this are pruned at start. */
  runRetentionDays: 180,
  /** Local agent audit ledger (data/audit): events older than this are deleted (B36). */
  auditRetentionDays: 14,
  /** How often the audit ledger is checked for expired events. */
  auditPruneIntervalMs: 6 * 60 * MINUTE_MS,
} as const;

/** 8. Local HTTP API. */
export const HTTP_LIMITS = {
  /**
   * JSON / text request body read through `readBody` (B35). Multipart uploads and model
   * uploads stream through their own size checks and are not affected.
   */
  jsonBodyMaxBytes: 32 * 1024 * 1024,
} as const;

// ---------------------------------------------------------------------------
// Environment overrides. Each parser keeps the exact semantics of the code it replaced.

function clampedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Infra retries of the same tool plane (0..5, default 2). */
export function toolPlaneInfraRetries(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_TOOL_PLANE_INFRA_RETRIES, 2, 0, 5);
}

/** Whole-task deadline of one chat run (100 ms..24 h, default 120 min). */
export function taskDeadline(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_TASK_DEADLINE_MS, RUN_LIMITS.taskDeadlineMs, 100, 24 * 60 * MINUTE_MS);
}

/** Grace past the deadline before in-flight work is cancelled (0..60 min, default 5 min). */
export function taskDeadlineGrace(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_TASK_DEADLINE_GRACE_MS, RUN_LIMITS.taskDeadlineGraceMs, 0, 60 * MINUTE_MS);
}

/** Silent auto-resume after infra retries (0..4, default 0 = off). */
export function toolPlaneAutoResumes(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_TOOL_PLANE_AUTO_RESUME, 0, 0, 4);
}

/** Resumes of one continuation chain (>= 0, default 5). */
export function continuationResumes(env: Env = process.env): number {
  const raw = Number.parseInt(String(env.MY_AGENT_MAX_CONTINUATION_RESUMES ?? ''), 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : RUN_LIMITS.maxContinuationResumes;
}

/** Consecutive tool failures before the run stops (>= 1, default 6). */
export function consecutiveToolFailures(env: Env = process.env): number {
  const raw = env.MY_AGENT_TOOL_MAX_CONSECUTIVE_FAILURES;
  const n = raw ? Number(raw) : 6;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 6;
}

/** Same tool call repeats before the loop guard blocks (>= 1, default 3). */
export function toolLoopMaxRepeat(env: Env = process.env): number {
  const raw = env.MY_AGENT_TOOL_LOOP_MAX_REPEAT;
  if (!raw) return 3;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}

/** Silent self-fix cycles per run (0..5, default 2). */
export function silentVerifyRetries(env: Env = process.env): number {
  const raw = env.MY_AGENT_VERIFY_MAX_RETRIES;
  if (!raw) return 2;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(5, Math.floor(n)) : 2;
}

function fraction(raw: string | undefined, fallback: number): number {
  const n = Number.parseFloat(String(raw ?? ''));
  // Bands are fractions of the per-run budget; reject anything outside (0,1].
  if (!Number.isFinite(n) || n <= 0 || n > 1) return fallback;
  return n;
}

/** Budget band thresholds; finalize is clamped to be >= converge. */
export function budgetBandFractions(env: Env = process.env): { converge: number; finalize: number } {
  const converge = fraction(env.MY_AGENT_BUDGET_CONVERGE_FRACTION, RUN_LIMITS.budgetConvergeFraction);
  const finalizeRaw = fraction(env.MY_AGENT_BUDGET_FINALIZE_FRACTION, RUN_LIMITS.budgetFinalizeFraction);
  return { converge, finalize: Math.max(converge, finalizeRaw) };
}

/** Soft warn threshold for one step (5 s..600 s, default 120 s). Warns only. */
export function softStepLatencyWarn(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_SOFT_STEP_LATENCY_MS, 120_000, 5_000, 600_000);
}

/** OWUI tool-protocol probe (8 s..180 s, default 25 s). */
export function owuiProbeTimeout(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_OWUI_PROBE_TIMEOUT_MS, 25_000, 8_000, 180_000);
}

/** Retries per model call (0..5, default 3). Honors the older Responses setting. */
export function providerRetries(env: Env = process.env): number {
  const raw = String(env.MY_AGENT_PROVIDER_RETRIES ?? env.MY_AGENT_RESPONSES_RATE_LIMIT_RETRIES ?? '').trim();
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? Math.min(5, Math.max(0, n)) : 3;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** First retry wait: 429 = 30 s, other retryable statuses = 2 s (doubles per attempt). */
export function providerRetryBaseMs(status: number | undefined, env: Env = process.env): number {
  return status === 429
    ? nonNegativeInt(env.MY_AGENT_RESPONSES_RATE_LIMIT_BASE_MS, 30_000)
    : nonNegativeInt(env.MY_AGENT_PROVIDER_RETRY_BASE_MS, 2_000);
}

function idleMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return fallback;
  if (n <= 0) return 0; // 0 disables idle detection
  return Math.min(900_000, Math.max(15_000, Math.floor(n)));
}

/** Stream idle window: longer until the first output delta (15 s..900 s, 0 = off). */
export function streamIdleTimeout(sawOutput: boolean, env: Env = process.env): number {
  return sawOutput
    ? idleMs(env.MY_AGENT_STREAM_IDLE_TIMEOUT_MS, PROVIDER_LIMITS.streamIdleTimeoutMs)
    : idleMs(env.MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS, PROVIDER_LIMITS.streamFirstOutputIdleTimeoutMs);
}

/** Automaton MCP tools/call timeout; MY_AGENT_MCP_TOOL_TIMEOUT_MS (> 0) overrides every tool. */
export function automatonToolTimeout(toolId: string, env: Env = process.env): number {
  const envRaw = env.MY_AGENT_MCP_TOOL_TIMEOUT_MS?.trim();
  if (envRaw) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return AUTOMATON_TOOL_TIMEOUT_MS[toolId] ?? TOOL_LIMITS.automatonMcpDefaultTimeoutMs;
}

/** Run-start index build budget (0..5 s, default 500 ms). */
export function embedPromptSyncBudget(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_EMBED_PROMPT_SYNC_MS, INDEX_LIMITS.embedPromptSyncBudgetMs, 0, 5_000);
}

/** First-question wait for an empty index (0..600 s, default 120 s). */
export function embedColdWait(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_EMBED_COLD_WAIT_MS, INDEX_LIMITS.embedColdWaitMs, 0, 600_000);
}

/** Max indexed files (50..5000, default 800). */
export function embedMaxFileCount(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_EMBED_MAX_FILES, INDEX_LIMITS.embedMaxFiles, 50, 5_000);
}

/** Max indexed chunks (100..30000, default 5000). */
export function embedMaxChunkCount(env: Env = process.env): number {
  return clampedInt(env.MY_AGENT_EMBED_MAX_CHUNKS, INDEX_LIMITS.embedMaxChunks, 100, 30_000);
}
