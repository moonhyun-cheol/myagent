import path from 'node:path';
import { openRouterMediaBase } from '../models/openrouter-media-catalog.js';
import { refreshOpenRouterChatCatalog } from '../models/openrouter-chat-catalog.js';
import { resolveResponsesReasoningSummaryPolicy } from '../providers/responses-compatible.js';
import { currentLlmUsageTurnId, markLlmUsageTurnContinues } from '../providers/llm-usage-log.js';
import type { ChatMessage, ToolCompletionResult } from '../providers/openai-compatible.js';
import { pendingNote } from './pending-effect.js';
import {
  clientToolProtocolCacheKey,
  peekedClientToolProtocolReason,
  clearClientToolProtocol,
  rememberClientToolProtocol,
  chatContentToText,
} from '../providers/openai-compatible.js';
import {
  loadHarnessPolicy,
  resolveCodeReasoningEffortForModel,
  resolveCodeOwuiProtocolMode,
} from '../providers/harness-policy.js';
import { applyHistoryContentBudget } from '../chat/history-budget.js';
import { buildSessionHistoryBudgetOpts } from '../chat/session-history-budget.js';
import { throwIfAborted } from '../chat/abort.js';
import { ProviderError } from '../providers/types.js';
import {
  getCodeAgentToolsByPack,
  getCodeAgentToolsByPackAsync,
  getCodeAgentToolNamesFromTools,
  executeAgentTool,
  normalizeToolCall,
  parseClientToolCalls,
  enrichClientToolCalls,
  contentLooksLikeToolMimic,
  toolStatusLabel,
  type AgentToolCall,
  type AgentToolContext,
} from './tools.js';
import { WorkspaceReadGate, parseToolArgs } from './tool-read-gate.js';
import {
  appendClientToolProtocol,
  isCodeAgentLlmProvider,
  prefersClientToolProtocol,
} from './agent-tool-protocol.js';
import {
  formatAgentPhaseStatus,
  awaitWithWaitStatus,
} from './agent-status-report.js';
import {
  completeAgentStepClientProtocol,
  completeAgentAnswerStep,
  completeAgentStepWithProtocol,
  type AgentToolProtocol,
} from './agent-llm-step.js';
import { packEnforcesToolAllowlist, packIncludesBrowser } from './agent-tool-pack.js';
import {
  formatAutopilotSystemNote,
  resolveAutopilotEnabled,
} from './agent-autopilot.js';
import {
  diagnosticsEvidenceStatus,
  type DiagnosticsEvidenceStatus,
} from './agent-outcome-gate.js';
import {
  appendSessionMutatedPaths,
  appendSessionReadPaths,
  clearSessionContinuationState,
  discardStoredRun,

  loadCurrentWorkMeta as loadAgentRunMeta,
  recordSessionPerf,
  recordSessionEvidenceRecords,
  recordSessionContinuationSnapshot,
} from './agent-run-meta.js';
import {
  CONTINUATION_UNSAVED_NOTICE,
  carriedResumeCountOnReplace,
  continuationPersistStatus,
  flushLiveSessionProgress,
  formatPendingContinuationTurnNote,
  formatSessionContinuitySystemNote,
  isContinuationExpired,
  persistInterruptedAgentProgress,
  resolveContinuationResume,
  seedReadGateFromSession,
  selectPendingContinuation,
  shouldUseSessionContinuity,
} from './agent-session-continuity.js';
import { buildTaskLedgerTopicManifest } from './task-ledger.js';
import {
  collectPerfEnv,
  hostFromBaseUrl,
  writePerfJsonl,
  inferEarlyExitReason,
  summarizeResponsesPerfState,
  type AgentPerfSnapshot,
} from './agent-perf-metrics.js';
import { calculateLlmUsageCost } from './llm-usage-cost.js';
import { attachAgentUsage } from './agent-usage-carry.js';
import { runAgentStepLoop } from './agent-run-step-loop.js';
import type { AgentRunStepState } from './agent-run-step-state.js';
import { AgentEvidenceStore, formatPriorEvidenceTurnNote } from './agent-evidence-store.js';
import { untrustedSourceForCall } from './untrusted-content.js';
import { formatTodoLedgerTurnNote, formatTodoLifecycleSystemNote } from './agent-todo-ledger.js';
import { appendTurnContext } from './agent-context-assembler.js';
import { lastTurnContextIndex } from './agent-context-assembler.js';
import { saveTurnContextRecord, turnContextKey } from './agent-turn-context-store.js';
import {
  detectModelSwitch,
  formatModelSwitchTurnNote,
  formatResumeModelSwitchLine,
  sameModelRef,
} from '../chat/model-switch.js';
import {
  buildAgentContinuationSnapshot,
  fingerprintWorkspacePaths,
  partitionPathsByFingerprint,
} from './agent-continuation-snapshot.js';
import { isAgentExecutionLimit } from './agent-failure-plane.js';
import { mergeDebugResidueNotice, scanDebugResidue } from './agent-debug-residue.js';
import {
  formatLockedConstraintsSystemNote,
  resolveLockedConstraintsForTurn,
} from './agent-locked-constraints.js';
import { resolveScopedProductMemory } from './agent-product-memory.js';
import { formatMultimodalSystemNote } from './agent-multimodal.js';
import {
  formatToolSelfCorrection,
  isRecoverableToolFailure,
  MAX_SELF_CORRECTION_STREAK,
  toolOutputAlreadyHasCorrection,
} from './tool-self-correction.js';
import { assertDevWorkspaceRootReadable, normalizeWorkspacePath } from '../security/dev-workspace-guard.js';
import { PlaywrightSession } from '../browser/playwright-session.js';
import { applyToolSchemaCompat } from './tool-schema-compat.js';
import {
  createToolLoopGuard,
  formatLoopGuardStop,
  formatLoopGuardUserMessage,
} from './tool-loop-guard.js';
import {
  createToolApprovalId,
  formatApprovalDenied,
  needsHumanApproval,
} from './tool-approval.js';
import {
  createDefaultAgentHooks,
  isHookStop,
  mergeAgentHooks,
} from './agent-hooks.js';
import {
  applyChatStreamFilter,
  sanitizeHistoryForModel,
  scrubAgentChannelLeak,
  looksLikeTruncatedAssistantReply,
} from '../chat/chat-filters.js';
import {
  maxSilentVerifyRetries,
} from './verify-loop.js';
import { behaviorAllowsAutopilot, resolveBehaviorToolPack } from './agent-runtime-facts.js';
import {
  clearOldCheckpoints,
  createWorkspaceCheckpoint,
} from './agent-checkpoint.js';
import {
  appendAgentAuditEvent,
  createAuditLedgerHooks,
  loadAuditShipPolicy,
  shipAgentAuditQueue,
} from './agent-audit-ledger.js';
import type { CodeAgentOptions, CodeAgentResult } from './agent-run-types.js';
import { MAX_AGENT_STEPS } from './agent-run-types.js';
import {
  buildAgentMessages,
  collectAutoCheckpointPaths,
  estimateChatPayloadChars,
  extractToolCodeSnippet,
  lastSuccessfulReadPath,
  messagesHadToolRole,
  pushToolResultMessage,
  trimSnippet,
  workspaceSnapshot,
} from './agent-run-helpers.js';
import { EMBED_COLD_BUILD_STATUS, prepareColdEmbeddingIndex } from './index/public.js';

import { TaskCompletionEvidence } from './task-completion-evidence.js';

export async function runCodeAgent(opts: CodeAgentOptions): Promise<CodeAgentResult> {
  const allowNas = opts.nasWriteConsent === true;
  assertDevWorkspaceRootReadable(opts.workspaceRoot);
  const guard = { allowNas };

  const workspaceBehavior = opts.workspaceBehavior ?? 'agent';
  const autopilot = behaviorAllowsAutopilot(workspaceBehavior, opts.cqrRoot)
    && resolveAutopilotEnabled(
      process.env,
      typeof opts.autopilot === 'boolean' ? opts.autopilot : null,
      opts.userMessage,
      { codeSession: true },
    );
  const fileAccess = opts.fileAccess ?? 'workspace';
  const toolPack = fileAccess === 'none'
    ? 'web'
    : opts.forceToolPack ?? resolveBehaviorToolPack(workspaceBehavior, opts.cqrRoot, 'files+browser');
  let agentTools = await getCodeAgentToolsByPackAsync(opts.cqrRoot, toolPack, { workspaceBehavior });
  let toolNames = getCodeAgentToolNamesFromTools(agentTools);
  // No-folder chats run in an app scratch dir under cqrRoot: never treat it as self-workspace.
  const scopedMemory = fileAccess === 'none'
    ? { selfWorkspace: false, promptBlock: '' }
    : resolveScopedProductMemory(opts.cqrRoot, opts.workspaceRoot);
  const selfWorkspace = scopedMemory.selfWorkspace;

  const resolved = opts.providerStore.resolveProvider(opts.providerId, opts.modelId);
  if (!resolved) {
    throw new ProviderError('PROVIDER_NOT_CONFIGURED', `${opts.providerId} is not configured.`);
  }
  if (!isCodeAgentLlmProvider(opts.providerId, resolved.def)) {
    throw new ProviderError(
      'PROVIDER_NOT_SUPPORTED',
      'Code agent requires company OpenRouter or a personal OpenAI-compatible API (Models).',
    );
  }

  const { secret, modelId, baseUrl, def, wireApi, toolProtocol: configuredToolProtocol } = resolved;
  // Transport is fixed before the loop; no request-time protocol negotiation or fallback.
  opts.wireApi = wireApi;

  // Resolve the final model before setting request options. Certain compatible
  // Responses aliases (for example GPT Astra) require explicit reasoning even
  // when the session setting is Auto.
  if (opts.reasoningEffort === undefined || (opts.reasoningEffort === null && !openRouterMediaBase(baseUrl))) {
    if (!secret.api_key.startsWith('stub:')) await refreshOpenRouterChatCatalog(baseUrl, opts.cqrRoot);
    opts.reasoningEffort = resolveCodeReasoningEffortForModel(process.env, { modelId, baseUrl, root: opts.cqrRoot });
  }

  if (wireApi === 'responses') {
    opts.reasoningSummary = resolveResponsesReasoningSummaryPolicy(opts.providerId, modelId);
    const mode = opts.providerId === 'openai' && !openRouterMediaBase(baseUrl) ? 'provider_state' as const : 'client_replay' as const;
    const lane = 'agent:primary';
    const binding = opts.responsesStateFactory?.(lane, opts.providerId, modelId, mode);
    // Each MAR role owns a distinct durable lane. Sharing previous_response_id across
    // concurrent roles would cross-contaminate reasoning and tool outputs.
    opts.responsesState = binding?.state ?? {
      version: 1,
      mode,
      provider_id: opts.providerId,
      model_id: modelId,
      next_message_index: 0,
      updated_at: new Date().toISOString(),
    };
    opts.onResponsesState = binding?.onUpdate;
  } else {
    opts.reasoningSummary = undefined;
    opts.responsesState = undefined;
    opts.onResponsesState = undefined;
  }
  const protocolCacheKey = clientToolProtocolCacheKey(opts.providerId, baseUrl, modelId);
  const nativeToolsLocked = wireApi !== 'chat_completions' || configuredToolProtocol === 'native';
  opts.nativeToolsLocked = nativeToolsLocked;
  const stickyClientReason = nativeToolsLocked
    ? null
    : peekedClientToolProtocolReason(protocolCacheKey);
  // Do not infer a required edit from wording. Actual tool calls and disk evidence own completion.
  const ideEditRequest = false;
  // Provider/model configuration owns native vs TEXT. Confirmed native never
  // demotes in-run; legacy TEXT providers remain TEXT.
  let toolProtocol: AgentToolProtocol = nativeToolsLocked
    ? 'api'
    : configuredToolProtocol === 'text' || prefersClientToolProtocol(opts.providerId, def) || stickyClientReason
      ? 'client'
      : 'api';
  const harness = loadHarnessPolicy();
  const codeOwuiProtocolMode = resolveCodeOwuiProtocolMode();
  const preferApiForIdeEdit = false; // absorbed into MY_AGENT_CODE_OWUI_PROTOCOL=probe|api
  const isOwui = opts.providerId === 'custom' || def.custom === true;
  const apiToolsTimeoutMs =
    !nativeToolsLocked && isOwui && codeOwuiProtocolMode === 'probe'
      ? harness.owuiProbeTimeoutMs
      : undefined;
  const runStartedAt = Date.now();
  let llmRoundTrips = 0;
  let toolCallCount = 0;
  let llmCompletionMs = 0;
  const llmTrace: NonNullable<AgentPerfSnapshot['llm_trace']> = [];
  const toolTrace: NonNullable<AgentPerfSnapshot['tool_trace']> = [];
  const approvalTrace: NonNullable<AgentPerfSnapshot['approval_trace']> = [];
  const approvedExternalReadRoots = new Set<string>();
  for (const root of opts.preapprovedReadRoots ?? []) {
    if (typeof root === 'string' && root.trim()) approvedExternalReadRoots.add(normalizeWorkspacePath(root));
  }
  const approvedNetworkGrants = new Set<string>();
  let approvalWaitMs = 0;
  const llmUsage: NonNullable<AgentPerfSnapshot['usage']> = {
    prompt_tokens: 0,
    completion_tokens: 0,
    reasoning_tokens: 0,
    cached_tokens: 0,
    cache_write_tokens: 0,
  };

  /** Cumulative agent log → SSE `thought` so UI always shows why steps ran/blocked. */
  const thoughtLog: string[] = [];
  const pushThought = (line: string) => {
    const text = applyChatStreamFilter(line.trim());
    if (!text) return;
    thoughtLog.push(text);
  };
  const reportStatus = (text: string) => {
    opts.onStatus?.(text);
    pushThought(text);
  };

  const auditLedger = createAuditLedgerHooks(opts.cqrRoot, opts.sessionId);
  const hooks = mergeAgentHooks(
    createDefaultAgentHooks((event) => {
      if (event.type === 'hook_stop') reportStatus(`hook:stop ${event.phase}: ${event.reason}`);
    }),
    {
      beforeRun: () => {
        auditLedger.beforeRun();
      },
      afterRun: async (result) => {
        auditLedger.afterRun(result);
        const policy = loadAuditShipPolicy(opts.cqrRoot);
        void shipAgentAuditQueue(opts.cqrRoot, policy);
      },
      beforeTool: (ctx) => {
        auditLedger.beforeTool(ctx);
      },
      afterTool: (ctx) => {
        auditLedger.afterTool(ctx);
      },
    },
    opts.hooks,
  );

  let lastModel = `${def.name}/${modelId}`;
  let lockedConstraints = resolveLockedConstraintsForTurn({
    cqrRoot: opts.cqrRoot,
    sessionId: opts.sessionId,
    userMessage: opts.userMessage,
  });
  const mutatedPathsThisRun = new Set<string>();
  let browserSession: PlaywrightSession | null = null;
  let isolatedBrowserSession: PlaywrightSession | null = null;
  const getIsolatedBrowserSession = async (): Promise<PlaywrightSession | null> => {
    if (browserSession) return browserSession;
    if (isolatedBrowserSession) return isolatedBrowserSession;
    try {
      isolatedBrowserSession = await PlaywrightSession.open({
        cqrRoot: opts.cqrRoot,
        headless: opts.playwrightHeadless !== false,
        urlGuard: { allowLocalhost: opts.playwrightAllowLocalhost === true },
        signal: opts.signal,
      });
      return isolatedBrowserSession;
    } catch {
      return null;
    }
  };
  /** Filled before step loop so `finish` reads live counters (not prepare-time copies). */
  let stepState: AgentRunStepState | null = null;
  let finished = false;
  const persistLiveSessionMeta = (): void => {
    // Mid-run / interrupt must still leave continuity breadcrumbs for 「이어서」.
    const live = stepState;
    flushLiveSessionProgress({
      cqrRoot: opts.cqrRoot,
      sessionId: opts.sessionId,
      mutatedPaths: [...(live?.mutatedPathsThisRun ?? mutatedPathsThisRun)],
      readPaths: [...(live?.successfulReadsThisRun ?? [])],
    });
  };
  const finish = async (result: CodeAgentResult): Promise<CodeAgentResult> => {
    finished = true;
    const live = stepState;
    const paths = live?.mutatedPathsThisRun ?? mutatedPathsThisRun;
    const pathList = [...paths];
    if (paths.size) {
      appendSessionMutatedPaths(opts.cqrRoot, opts.sessionId, pathList);
    }
    const readList = [...(live?.successfulReadsThisRun ?? [])];
    if (readList.length) {
      appendSessionReadPaths(opts.cqrRoot, opts.sessionId, readList);
    }
    // Remove exact channel envelope markers only. The model owns the meaning,
    // wording, paragraph structure, and diagnostic details of its final answer.
    const finalContent = scrubAgentChannelLeak(String(result.content ?? ''));
    const browserHandoff = opts.browserRouting === 'background'
      ? await browserSession?.handoffState().catch(() => null) ?? null
      : null;
    // Debug mode: report leftover @myagent-debug markers as a host fact (never blocks).
    let applicationNotice = result.applicationNotice;
    if (workspaceBehavior === 'debug') {
      try {
        const sessionPaths = loadAgentRunMeta(opts.cqrRoot, opts.sessionId).mutatedPaths ?? [];
        const residue = scanDebugResidue(opts.workspaceRoot, [...pathList, ...sessionPaths]);
        applicationNotice = mergeDebugResidueNotice(applicationNotice, residue);
      } catch {
        /* residue report is best-effort */
      }
    }
    result = {
      ...result,
      ...(applicationNotice ? { applicationNotice } : {}),
      content: finalContent,
      mutatedPaths: pathList,
      checkpointId: live?.lastAutoCheckpointId ?? result.checkpointId ?? null,
      diagnostics: live?.evidenceDiagOk ?? null,
      verifyWitness: live?.verifyWitness ?? null,
      ...(browserHandoff ? { browserHandoff } : {}),
    };
    const wallMs = Date.now() - runStartedAt;
    const liveToolTrace = live?.toolTrace ?? toolTrace;
    const liveApprovalWaitMs = live?.approvalWaitMs ?? approvalWaitMs;
    const accountedMs = (live?.llmCompletionMs ?? llmCompletionMs)
      + liveToolTrace.reduce((sum, row) => sum + row.duration_ms, 0)
      + liveApprovalWaitMs;
    const finalUsage = live?.llmUsage ?? llmUsage;
    const finalModelId = live?.modelId ?? modelId;
    const perf: AgentPerfSnapshot = {
      at: new Date().toISOString(),
      wall_ms: wallMs,
      llm_round_trips: live?.llmRoundTrips ?? llmRoundTrips,
      tool_calls: live?.toolCallCount ?? toolCallCount,
      llm_completion_ms: (live?.llmCompletionMs ?? llmCompletionMs) || undefined,
      approval_wait_ms: liveApprovalWaitMs || undefined,
      orchestration_ms: Math.max(0, wallMs - accountedMs),
      first_tool_ms: live?.firstToolMs,
      autopilot_force_count: live?.autopilotEmptyAfterMutate ?? 0,
      mutated_count: pathList.length,
      steps: result.steps,
      early_exit_reason: inferEarlyExitReason({
        content: result.content,
        mutatedCount: pathList.length,
        aborted: Boolean(opts.signal?.aborted),
        diagnostics: live?.evidenceDiagOk ?? null,
        claimsIncomplete: /(?:부분|미완료|미검증|not\s+complete|incomplete)/i.test(result.content),
      }),
      llm_trace: live?.llmTrace?.length ? live.llmTrace : undefined,
      tool_trace: live?.toolTrace?.length ? live.toolTrace : undefined,
      approval_trace: live?.approvalTrace?.length ? live.approvalTrace : undefined,
      responses_state: summarizeResponsesPerfState(live?.opts.responsesState ?? opts.responsesState),
      usage: finalUsage,
      cost: calculateLlmUsageCost(finalUsage, finalModelId, process.env, opts.providerId),
      env: collectPerfEnv({
        modelId: finalModelId,
        providerId: opts.providerId,
        baseUrlHost: hostFromBaseUrl(live?.baseUrl ?? baseUrl),
        protocol: live?.toolProtocol ?? toolProtocol,
        tool_protocol: live?.toolProtocol ?? toolProtocol,
        wire_api: wireApi,
        reasoning_effort: opts.reasoningEffort ?? null,
        autopilot,
        owui_protocol: codeOwuiProtocolMode,
      }),
    };
    try {
      recordSessionPerf(opts.cqrRoot, opts.sessionId, perf);
      writePerfJsonl(opts.cqrRoot, perf);
    } catch {
      /* perf logging must not fail the run */
    }
    hooks.onEvent?.({ type: 'run_end', content: result.content, steps: result.steps });
    await hooks.afterRun?.(result);
    return result;
  };
  const beforeRun = await hooks.beforeRun?.();
  if (isHookStop(beforeRun)) {
    return finish({ content: `Agent stopped: ${beforeRun.reason}`, model: lastModel, steps: 0 });
  }
  hooks.onEvent?.({ type: 'run_start' });

  if (stickyClientReason && toolProtocol === 'client') {
    // Sticky after a real failure — reason visible for ops/debug (not "API 도구 없음" spam).
    reportStatus(
      `텍스트 도구 호출 모드로 전환됨 (${String(stickyClientReason).slice(0, 80)})`,
    );
  } else if (
    (def.custom || opts.providerId === 'custom')
    && toolProtocol === 'client'
  ) {
    // First-step UX: status only before LLM stream (multi-file often 30–70s silent).
    reportStatus('텍스트 도구 호출 대기 중…');
  }
  reportStatus(`에이전트 실행 중${autopilot ? ' · Autopilot' : ''}`);
  // Workspace scope is a developer diagnostic, not user-facing progress.
  // External folders (normal user projects) skip CQR product memory / ui-target-map;
  // record it in the audit ledger only so ordinary users never see internal jargon.
  appendAgentAuditEvent(opts.cqrRoot, {
    type: 'turn_decision',
    sessionId: opts.sessionId,
    detail: selfWorkspace
      ? 'model_directed_single_agent;workspace_scope=self'
      : 'model_directed_single_agent;workspace_scope=external(product_memory_skipped)',
  });

  let thoughtBuf = '';
  let answerBuf = '';
  // Thought passthrough: 발행 지점은 매번 미발행 suffix(델타)만 그대로 내보낸다.
  // NOTE: 스텝 루프는 stepState.thoughtBuf를 갱신하므로 반드시 live state를 읽어야 한다
  // (기존 코드는 스테일 지역변수 thoughtBuf를 읽어 추론이 유실/중복되는 버그가 있었음).
  let publishedThought = '';
  let publishedAnyThought = false;
  const publishThoughtPanel = () => {
    const raw = stepState ? stepState.thoughtBuf : thoughtBuf;
    if (!raw) return;
    let prefix = '';
    if (!raw.startsWith(publishedThought)) {
      // 새 스텝에서 버퍼가 리셋됨 — 이전 스텝 출력과 구분만 하고 내용은 그대로 전달.
      publishedThought = '';
      if (publishedAnyThought) prefix = '\n\n';
    }
    const delta = raw.slice(publishedThought.length);
    if (!delta) return;
    publishedThought = raw;
    publishedAnyThought = true;
    opts.onThought?.(prefix + delta);
  };

  // First question in a never-indexed folder: wait (event loop stays free) for the index so
  // the prompt gets embedding hints; the UI shows a notice while EMBED_COLD_BUILD_STATUS is current.
  if (fileAccess !== 'none') {
    try {
      const cold = await prepareColdEmbeddingIndex(opts.workspaceRoot, {
        cqrRoot: opts.cqrRoot,
        signal: opts.signal,
        onWaitStart: () => reportStatus(EMBED_COLD_BUILD_STATUS),
      });
      if (cold) {
        const secs = Math.max(1, Math.round(cold.elapsedMs / 1000));
        reportStatus(cold.outcome === 'built'
          ? `프로젝트 준비 완료 · ${secs}초`
          : cold.outcome === 'timeout'
            ? `프로젝트 준비 시간 초과 · ${secs}초 (백그라운드에서 계속 진행합니다)`
            : '프로젝트 준비 취소');
      }
    } catch {
      /* no index only means no embedding hint this turn */
    }
  }

  const foldedUsers: Array<{ position: number; text: string }> = [];
  let messages = buildAgentMessages(
    opts,
    guard,
    toolNames,
    toolProtocol === 'client',
    scopedMemory.promptBlock,
    selfWorkspace,
    foldedUsers,
  );
  let sysInsertAt = 1;
  const sessionMetaForGate = loadAgentRunMeta(opts.cqrRoot, opts.sessionId);
  const activeTask = sessionMetaForGate.activeTask
    && (sessionMetaForGate.activeTask.status === 'active' || sessionMetaForGate.activeTask.status === 'blocked')
    ? sessionMetaForGate.activeTask
    : null;
  const sessionReadPaths = sessionMetaForGate.readPaths ?? [];
  // Auto-resume at run start is host-owned only (same-turn infra retry). User wording is
  // never classified: stored state stays pending and the model resumes/discards it.
  const sessionContinuity = shouldUseSessionContinuity({
    readPaths: sessionReadPaths,
    mutatedPaths: sessionMetaForGate.mutatedPaths,
    hasProgressCheckpoint: Boolean(sessionMetaForGate.lastProgressCheckpoint),
    hasContinuationSnapshot: Boolean(sessionMetaForGate.continuationSnapshot),
    force: opts.continuationRetry === true,
  });
  const continuationSnapshot = sessionContinuity
    ? sessionMetaForGate.continuationSnapshot
    : undefined;
  const continuationCheckpoint = sessionContinuity && !continuationSnapshot
    ? sessionMetaForGate.lastProgressCheckpoint
    : undefined;
  let pendingContinuation = sessionContinuity ? null : selectPendingContinuation(sessionMetaForGate);
  if (
    !sessionContinuity
    && !pendingContinuation
    && (sessionMetaForGate.continuationSnapshot || sessionMetaForGate.lastProgressCheckpoint)
    && isContinuationExpired(
      sessionMetaForGate.continuationSnapshot?.at ?? sessionMetaForGate.lastProgressCheckpoint?.at,
    )
  ) {
    // Expired resume state is dropped; unexpired state stays pending for the model.
    try {
      clearSessionContinuationState(opts.cqrRoot, opts.sessionId);
    } catch {
      /* meta best-effort */
    }
  }
  const continuationResume = resolveContinuationResume({
    hasSnapshot: Boolean(continuationSnapshot || continuationCheckpoint),
    snapshotResumeCount: continuationSnapshot?.resumeCount,
    retry: opts.continuationRetry === true,
  });
  if (continuationResume.exhausted) {
    // Keep the snapshot (and its resumeCount) so another 「이어서」 stays exhausted.
    // Clearing here reset the counter to 0 and made the cap bypassable; a fresh request
    // still clears it through the non-continuity branch above.
    reportStatus(`이어가기 한도 도달 (${continuationResume.max}회)`);
    return finish({
      content: '',
      model: continuationSnapshot?.model ?? lastModel,
      steps: 0,
      applicationNotice: {
        kind: 'continuation',
        reason: 'resume_cap',
        title: '이어가기 한도 도달',
        message: `같은 작업을 ${continuationResume.max}회 이어서 진행했습니다. 범위를 좁혀 새 요청으로 다시 시작해 주세요. 읽거나 수정한 파일 기록과 TODO는 유지됩니다.`,
        model: continuationSnapshot?.model ?? lastModel,
        elapsedMs: continuationSnapshot?.elapsedMs,
        step: continuationSnapshot?.step,
      },
    });
  }
  // Autopilot follows the execution policy only; continuing a run does not change it.
  if (autopilot) {
    messages.splice(sysInsertAt, 0, {
      role: 'system',
      content: formatAutopilotSystemNote(),
    });
    sysInsertAt += 1;
    pushThought('Autopilot ON — 다음 조치로 끊지 않고 이 실행에서 닫기');
  }
  // Turn-varying notes go to the turn context message (user role, just before the
  // request); only static policy stays in the system prefix so prompt caches hit.
  if (activeTask) {

    pushThought(`Active task · ${activeTask.status} · ${activeTask.objective.slice(0, 72)}`);
    reportStatus(`진행 과제 · ${activeTask.objective.slice(0, 60)}`);
  }
  if (toolNames.includes('todo_update') && toolNames.includes('evidence_read')) {
    messages.splice(sysInsertAt, 0, {
      role: 'system',
      content: formatTodoLifecycleSystemNote(),
    });
    sysInsertAt += 1;
  }
  const workSections: string[] = [];
  const appendWorkSection = (text: string) => {
    if (!text.trim()) return;
    workSections.push(text.trim());
    appendTurnContext(messages, text);
  };
  appendWorkSection(formatTodoLedgerTurnNote(sessionMetaForGate.todoLedger));
  // Tool results are not replayed across turns; list what is stored so the model can
  // reopen it with evidence_read instead of repeating the same discovery.
  const priorEvidenceNote = formatPriorEvidenceTurnNote(sessionMetaForGate.evidenceRecords);
  if (priorEvidenceNote && toolNames.includes('evidence_read')) appendTurnContext(messages, priorEvidenceNote);
  const taskTopicManifest = buildTaskLedgerTopicManifest(opts.cqrRoot, {
    sessionId: opts.sessionId,
    workspaceRoot: opts.workspaceRoot,
  });
  if (taskTopicManifest) appendTurnContext(messages, taskTopicManifest);
  // Seed read_before_write only from this continuation chain's paths, and only for files
  // whose disk fingerprint is unchanged since the snapshot. Anything edited meanwhile
  // (user, git, another chat) must be re-read before write/delete.
  const continuitySeedSelection = sessionContinuity
    ? partitionPathsByFingerprint(
        opts.workspaceRoot,
        continuationSnapshot
          ? [...continuationSnapshot.mutatedPaths, ...continuationSnapshot.readPaths]
          : [],
        continuationSnapshot?.pathFingerprints,
      )
    : { unchanged: [] as string[], changed: [] as string[] };
  if (sessionContinuity) {
    appendWorkSection(formatSessionContinuitySystemNote({
      readPaths: sessionReadPaths,
      mutatedPaths: sessionMetaForGate.mutatedPaths,
      continuationSnapshot,
      progressCheckpoint: continuationCheckpoint,
      seededPaths: continuitySeedSelection.unchanged,
      stalePaths: continuitySeedSelection.changed,
    }));
    pushThought(
      `Session continuity — readGate 시드 ${continuitySeedSelection.unchanged.length}개`
        + (continuitySeedSelection.changed.length ? ` · 변경/미확인 ${continuitySeedSelection.changed.length}개 재읽기 필요` : ''),
    );
    reportStatus('이전 작업 맥락 연결 · 확인된 파일 상태 재사용');
  }
  const modelSwitch = detectModelSwitch(opts.history ?? [], lastModel);
  if (modelSwitch) {
    appendTurnContext(messages, formatModelSwitchTurnNote(modelSwitch));
    pushThought(`모델 변경 감지: ${modelSwitch.previous} → ${modelSwitch.current}`);
  }
  if (pendingContinuation && !sessionContinuity) {
    const snapModel = pendingContinuation.snapshot?.model;
    const resumeLine = !modelSwitch && snapModel && !sameModelRef(snapModel, lastModel)
      ? `\n${formatResumeModelSwitchLine(snapModel, lastModel)}`
      : '';
    appendWorkSection(`${formatPendingContinuationTurnNote(pendingContinuation)}${resumeLine}`);
    pushThought('미완료 이전 실행 있음 — 이어갈지는 모델이 결정 (resume_run / discard_run)');
  }
  const lockedNote = formatLockedConstraintsSystemNote(lockedConstraints);
  if (lockedNote) {
    messages.splice(sysInsertAt, 0, {
      role: 'system',
      content: lockedNote,
    });
    sysInsertAt += 1;
    pushThought(
      `P0 제약 · mode=${lockedConstraints?.mode ?? 'unknown'} · kind=${lockedConstraints?.artifactKind ?? lockedConstraints?.artifact?.artifactKind ?? 'unknown'}`,
    );
  }
  if (opts.extraSystemNotes?.length) {
    for (const note of opts.extraSystemNotes) {
      if (!note.trim()) continue;
      messages.splice(sysInsertAt, 0, {
        role: 'system',
        content: note,
      });
      sysInsertAt += 1;
    }
  }
  // Record the exact first-request turn context + user content so the next question can
  // replay them and extend this request's prefix (provider prompt cache hit).
  {
    const ctxAt = lastTurnContextIndex(messages);
    const ctx = ctxAt >= 0 ? messages[ctxAt] : undefined;
    const lastUser = messages[messages.length - 1];
    if (ctx && typeof ctx.content === 'string' && lastUser?.role === 'user') {
      saveTurnContextRecord(opts.cqrRoot, opts.sessionId, {
        key: turnContextKey(opts.history?.[opts.history.length - 1]?.at, opts.userMessage ?? ''),
        context: ctx.content,
        // Image turns carry an array; keep the text part (attachment-wrapped message) so
        // replay does not drop same-turn document context. Images stay catalog-only.
        ...(typeof lastUser.content === 'string'
          ? { user: lastUser.content }
          : Array.isArray(lastUser.content)
            ? (() => {
                const text = lastUser.content
                  .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
                  .filter(Boolean)
                  .join('\n\n');
                return text ? { user: text } : {};
              })()
            : {}),
      });
    }
  }
  const toolsUsedThisRun = new Set<string>();
  const successfulReadsThisRun = new Set<string>();
  const readBodiesFetchedThisRun = new Set<string>();
  let readBeforeWriteAutoHeals = 0;
  let steps = 0;
  // Background runs own a dedicated Chromium up front (handoff state at finish). Interactive
  // runs reach the user's WebView2 only through the shell pipe; their isolated Chromium is
  // launched lazily by getIsolatedBrowserSession on first use.
  if (packIncludesBrowser(toolPack) && opts.browserRouting === 'background') {
    try {
      browserSession = await PlaywrightSession.open({
        cqrRoot: opts.cqrRoot,
        headless: opts.playwrightHeadless !== false,
        urlGuard: { allowLocalhost: opts.playwrightAllowLocalhost === true },
        signal: opts.signal,
      });
    } catch {
      browserSession = null;
    }
  }
  const unknownEffects = pendingNote(opts);
  if (unknownEffects) appendTurnContext(messages, unknownEffects);
  const evidenceStore = new AgentEvidenceStore({
    cqrRoot: opts.cqrRoot,
    sessionId: opts.sessionId,
    records: sessionMetaForGate.evidenceRecords,
    onRecordsChanged: (records) => recordSessionEvidenceRecords(opts.cqrRoot, opts.sessionId, records),
  });
  // After saving the cacheable replay context: page IDs belong only to this run.
  if (opts.olderHistory && toolNames.includes('evidence_read')) {
    const { olderHistoryNote } = await import('./prior-turn-pages.js');
    appendTurnContext(messages, olderHistoryNote(evidenceStore, opts.olderHistory));
  }
  if (foldedUsers.length) {
    const { foldedUserNote } = await import('./prior-turn-pages.js');
    appendTurnContext(messages, foldedUserNote(evidenceStore, foldedUsers));
    foldedUsers.length = 0;
  }
  const toolCtx: AgentToolContext = {
    onToolActivity: opts.onToolActivity,
    browserSession,
    getIsolatedBrowserSession,
    cqrRoot: opts.cqrRoot,
    sessionId: opts.sessionId,
    memoryProjectId: opts.memoryProjectId,
    evidenceStore,
    allowLocalhost: opts.playwrightAllowLocalhost,
    browserRouting: opts.browserRouting,
    signal: opts.signal,
    workspaceBehavior,
    fileAccess,
    ...(packEnforcesToolAllowlist(toolPack) ? { allowedToolNames: new Set(toolNames) } : {}),
    taskEvidence: new TaskCompletionEvidence(),
    decisionTurn: opts.decisionTurn,
    onWorkBoundary: (closed) => {
      const live = stepState;
      if (!live) return;
      live.workClosed = closed;
      live.resumeCount = carriedResumeCountOnReplace(live.resumeCount, live.pendingContinuation?.snapshot?.resumeCount);
      live.pendingContinuation = null;
      live.continuationOwner = true;
      live.hadStoredContinuationAtStart = false;
      // Strip only sections we appended to the current turn, never historical messages.
      const at = lastTurnContextIndex(live.messages);
      if (at < 0) return;
      const message = live.messages[at];
      let content = String(message.content);
      for (const section of workSections.splice(0)) {
        const pos = content.lastIndexOf('\n\n' + section);
        if (pos >= 0) content = content.slice(0, pos) + content.slice(pos + 2 + section.length);
      }
      if (content !== message.content) live.messages[at] = { ...message, content };
    },
    onContinuationDecision: (action) => decideContinuation(action),
  };
  // Model-decided resume/discard of a stored run (active_task resume_run / discard_run).
  const decideContinuation = (action: 'resume' | 'discard'): string => {
    const live = stepState;
    const pending = live?.pendingContinuation ?? null;
    if (!live || !pending) {
      return 'ERROR: NO_PENDING_RUN — there is no stored unfinished run to resume or discard (already resumed, discarded, or replaced by this run\'s mutations).';
    }
    if (action === 'discard') {
      const result = discardStoredRun(opts.cqrRoot, opts.sessionId, live);
      if (!live.pendingContinuation) pushThought('이전 미완료 실행 폐기 (discard_run)');
      return result;
    }
    const snap = pending.snapshot;
    const cp = pending.checkpoint;
    const resume = resolveContinuationResume({
      hasSnapshot: true,
      snapshotResumeCount: snap?.resumeCount,
      retry: false,
    });
    if (resume.exhausted) {
      // Keep the stored run and its counter so another resume stays exhausted.
      reportStatus(`이어가기 한도 도달 (${resume.max}회)`);
      return `ERROR: CONTINUATION_RESUME_LIMIT — this run was already resumed ${resume.max} times. Do not continue it; tell the user to restart with a narrower new request (TODO and file history are kept).`;
    }
    const split = partitionPathsByFingerprint(
      opts.workspaceRoot,
      snap ? [...snap.mutatedPaths, ...snap.readPaths] : [],
      snap?.pathFingerprints,
    );
    for (const p of seedReadGateFromSession(live.readGate, split.unchanged)) {
      live.successfulReadsThisRun.add(p);
    }
    live.resumeCount = resume.resumeCount;
    live.priorSteps = Math.max(0, snap?.step ?? cp?.step ?? 0);
    live.priorElapsedMs = Math.max(0, snap?.elapsedMs ?? cp?.runtime?.elapsedMs ?? 0);
    // Usage page: this question's calls are shown inside the question that started the chain.
    live.originTurnId = snap?.originTurnId;
    markLlmUsageTurnContinues(snap?.originTurnId, snap?.requestTurnId);
    live.pendingContinuation = null;
    live.continuationOwner = true;
    pushThought(
      `이전 실행 이어감 (resume ${resume.resumeCount}/${resume.max}) · readGate 시드 ${split.unchanged.length}개`
        + (split.changed.length ? ` · 재읽기 필요 ${split.changed.length}개` : ''),
    );
    reportStatus('이전 중단 지점부터 이어서 진행');
    const note = formatSessionContinuitySystemNote({
      readPaths: snap?.readPaths ?? [],
      mutatedPaths: snap?.mutatedPaths ?? [],
      continuationSnapshot: snap,
      progressCheckpoint: cp,
      seededPaths: split.unchanged,
      stalePaths: split.changed,
    });
    const snapModel = snap?.model;
    // Skip when the turn-context model-switch note already covered this pair.
    if (snapModel && !modelSwitch && !sameModelRef(snapModel, lastModel)) {
      return `${note}\n${formatResumeModelSwitchLine(snapModel, lastModel)}`;
    }
    return note;
  };
  const readGate = new WorkspaceReadGate();
  if (sessionContinuity && continuitySeedSelection.unchanged.length) {
    const seeded = seedReadGateFromSession(readGate, continuitySeedSelection.unchanged);
    for (const p of seeded) successfulReadsThisRun.add(p);
  }
  let autoCheckpointTaken = false;
  let lastAutoCheckpointId: string | null = null;
  let silentVerifyAttempts = 0;
  const maxVerify = maxSilentVerifyRetries();
  let selfCorrectionStreak = 0;
  let writeFailStreak = 0;
  let mutatedOkRun = false;
  let planDeferRetries = 0;
  let autopilotEmptyAfterMutate = 0;
  let ideEditNudgeCount = 0;
  let targetMissNudgeCount = 0;
  let evidenceDiagOk: DiagnosticsEvidenceStatus = null;
  let ranVerifyCommand = false;
  let emptyRetrievalPending = false;
  let approxMutationLines = 0;
  let verifyWitness: import('./agent-claim-gates.js').VerifyWitness | null = null;

  const sessionMutatedPaths = sessionMetaForGate.mutatedPaths;
  // Cumulative display count only. Every run (including a resume) gets a fresh
  // MAX_AGENT_STEPS budget; the chain is bounded by resolveContinuationResume instead.
  const priorSteps = Math.max(0, continuationSnapshot?.step ?? continuationCheckpoint?.step ?? 0);
  const state: AgentRunStepState = {
    opts,
    guard,
    steps,
    thoughtBuf,
    answerBuf,
    thoughtLog,
    messages,
    toolProtocol,
    nativeToolsLocked,
    stickyClientReason,
    preferApiForIdeEdit,
    def,
    baseUrl,
    secret,
    modelId,
    protocolCacheKey,
    toolNames,
    agentTools,
    toolPack,
    autopilot,
    priorSteps,
    resumeCount: continuationResume.resumeCount,
    originTurnId: sessionContinuity ? continuationSnapshot?.originTurnId : undefined,
    pendingContinuation,
    continuationOwner: !pendingContinuation,
    hadStoredContinuationAtStart: Boolean(pendingContinuation) || sessionContinuity,
    selfWorkspace,
    reportStatus,
    pushThought,
    publishThoughtPanel,
    finish,
    persistLiveSessionMeta,
    hooks,
    lastModel: continuationSnapshot?.model ?? continuationCheckpoint?.runtime?.model ?? lastModel,
    lastModelOutput: continuationSnapshot?.lastModelOutput ?? continuationCheckpoint?.modelOutput ?? '',
    lockedConstraints,
    mutatedPathsThisRun,
    runStartedAt,
    priorElapsedMs: Math.max(
      0,
      continuationSnapshot?.elapsedMs ?? continuationCheckpoint?.runtime?.elapsedMs ?? 0,
    ),
    firstToolMs: undefined,
    llmRoundTrips,
    toolCallCount,
    llmCompletionMs,
    llmTrace,
    toolTrace,
    approvalWaitMs,
    approvalTrace,
    approvedExternalReadRoots,
    approvedNetworkGrants,
    // Evidence from earlier turns is re-projected into context, so its origins count too.
    untrustedSourcesSeen: new Set(
      evidenceStore.list()
        .map((record) => untrustedSourceForCall(record.tool, record.args))
        .filter((source): source is NonNullable<typeof source> => source !== null),
    ),
    llmUsage,
    browserSession,
    toolCtx,
    evidenceStore,
    readGate,
    autoCheckpointTaken,
    lastAutoCheckpointId,
    silentVerifyAttempts,
    maxVerify,
    selfCorrectionStreak,
    writeFailStreak,
    mutatedOkRun,
    planDeferRetries,
    autopilotEmptyAfterMutate,
    ideEditNudgeCount,
    targetMissNudgeCount,
    evidenceDiagOk,
    ranVerifyCommand,
    emptyRetrievalPending,
    approxMutationLines,
    verifyWitness,

    sessionMutatedPaths,
    toolsUsedThisRun,
    successfulReadsThisRun,
    readBodiesFetchedThisRun,
    readBeforeWriteAutoHeals,
    ideEditRequest,
    apiToolsTimeoutMs,
  };
  stepState = state;
  if (sessionContinuity) markLlmUsageTurnContinues(continuationSnapshot?.originTurnId, continuationSnapshot?.requestTurnId);

  try {
    return await runAgentStepLoop(state);
  } catch (e: unknown) {
    // Compatibility path for an upstream host execution-limit error. This app
    // no longer reserves a smaller physical-request allowance below the single
    // logical MAX_AGENT_STEPS cap.
    if (!finished && stepState && isAgentExecutionLimit(e)) {
      const live = stepState;
      if (!live.continuationOwner && live.mutatedPathsThisRun.size > 0) {
        live.resumeCount = carriedResumeCountOnReplace(
          live.resumeCount,
          live.pendingContinuation?.snapshot?.resumeCount,
        );
        live.continuationOwner = true;
        live.pendingContinuation = null;
      }
      const ownsContinuation = live.continuationOwner && !live.workClosed;
      const meta = loadAgentRunMeta(opts.cqrRoot, opts.sessionId);
      const recentFailures = live.toolTrace
        .filter((entry) => !entry.ok)
        .slice(-3)
        .map((entry) => `${entry.name}: ${entry.failure_type ?? `step ${entry.step}`}`);
      const snapshot = buildAgentContinuationSnapshot({
        step: live.priorSteps + live.steps,
        resumeCount: live.resumeCount,
        originTurnId: live.originTurnId ?? currentLlmUsageTurnId(),
        requestTurnId: currentLlmUsageTurnId(),
        readPaths: [...live.successfulReadsThisRun],
        mutatedPaths: [...live.mutatedPathsThisRun, ...live.sessionMutatedPaths],
        unresolvedFailures: recentFailures,
        verifyWitness: live.verifyWitness,
        todoLedger: meta.todoLedger,
        evidenceRefs: live.evidenceStore.list().map((record) => record.evidenceId),
        lastModelOutput: live.lastModelOutput || live.answerBuf.trim()
          || meta.continuationSnapshot?.lastModelOutput
          || meta.lastProgressCheckpoint?.modelOutput,
        model: live.lastModel
          || meta.continuationSnapshot?.model
          || meta.lastProgressCheckpoint?.runtime?.model,
        elapsedMs: live.priorElapsedMs + (Date.now() - live.runStartedAt),
        payloadChars: estimateChatPayloadChars(live.messages),
        pathFingerprints: fingerprintWorkspacePaths(opts.workspaceRoot, [
          ...live.mutatedPathsThisRun,
          ...live.successfulReadsThisRun,
        ]),
      });
      // A side run that neither resumed nor mutated must not overwrite the stored run.
      if (ownsContinuation) recordSessionContinuationSnapshot(opts.cqrRoot, opts.sessionId, snapshot);
      persistLiveSessionMeta();
      reportStatus(continuationPersistStatus(ownsContinuation, '실행 단계 한도 도달 · 작업 재개 상태 저장'));
      return await finish({
        content: snapshot.lastModelOutput || '',
        model: snapshot.model ?? live.lastModel,
        steps: live.steps,
        applicationNotice: {
          kind: 'continuation',
          reason: 'host_limit',
          title: '단계 한도 도달 · 일시 정지',
          message: ownsContinuation
            ? `지금까지 총 ${snapshot.step}단계를 진행하고 재개 상태를 저장했습니다. 같은 대화에서 「이어서 진행」으로 계속할 수 있습니다.`
            : `지금까지 총 ${snapshot.step}단계를 진행했습니다. ${CONTINUATION_UNSAVED_NOTICE}`,
          model: snapshot.model ?? live.lastModel,
          elapsedMs: snapshot.elapsedMs,
          step: snapshot.step,
        },
      });
    }
    // 504 / abort / throw often skip finish() — flush live paths + resume Exit Gate
    // so 「이어서」 has accurate continuity for any task, not just the last feature.
    if (!finished) {
      try {
        persistInterruptedAgentProgress({
          cqrRoot: opts.cqrRoot,
          sessionId: opts.sessionId,
          mutatedPaths: [...(stepState?.mutatedPathsThisRun ?? mutatedPathsThisRun)],
          readPaths: [...(stepState?.successfulReadsThisRun ?? [])],
          userMessage: opts.userMessage,
        });
      } catch {
        /* meta best-effort */
      }
    }
    // finish() was skipped: carry this attempt's token usage on the error so the
    // orchestrator can persist/show it for failed or stopped runs.
    if (!finished) attachAgentUsage(e, stepState?.llmUsage ?? llmUsage);
    throw e;
  } finally {
    // Belt-and-suspenders: AbortSignal may race close; kill long run_terminal jobs.
    // Per-job ids are `agent_<sessionId>_<toolCallId>`, so cancel the whole
    // session by prefix (an exact `agent_<sessionId>` match never hits).
    try {
      const { cancelTerminalJobsForSession } = await import('./run-terminal.js');
      if (opts.sessionId) cancelTerminalJobsForSession(opts.sessionId);
    } catch {
      /* ignore */
    }
    const isolatedToClose = isolatedBrowserSession as PlaywrightSession | null;
    await isolatedToClose?.close();
    if (isolatedToClose !== browserSession) await browserSession?.close();
  }
}
