/**
 * Agent tool/model step loop (extracted from agent-run-loop).
 * Mutates `state` in place — same control flow as the former inline while-loop.
 */
import {
  clearClientToolProtocol,
  rememberClientToolProtocol,
  type ToolCompletionResult,
} from '../providers/openai-compatible.js';
import { currentLlmUsageTurnId, withLlmUsageContext } from '../providers/llm-usage-log.js';
import { throwIfAborted } from '../chat/abort.js';
import { formatToolNotInPack } from './agent-tool-pack.js';
import { beginEffect, pendingNote } from './pending-effect.js';
import { executionStatus } from './agent-tool-result.js';
import { buildToolImageMessage } from './agent-multimodal.js';
import { shrinkImagesForModel } from './model-image-shrink.js';
import { untrustedSourceForCall, wrapUntrustedToolOutput } from './untrusted-content.js';
import {
  executeAgentTool,
  normalizeToolCall,
  parseClientToolCalls,
  enrichClientToolCalls,
  contentLooksLikeToolMimic,
  stripToolMimeticNoise,
  toolStatusLabel,
  type AgentToolCall,
} from './tools.js';
import { parseToolArgs, unreadPathsFromReadBeforeWriteError, WorkspaceReadGate } from './tool-read-gate.js';

import {
  awaitWithWaitStatus,
  formatAgentPhaseStatus,
} from './agent-status-report.js';
import {
  completeAgentStepClientProtocol,
  completeAgentAnswerStep,
  completeAgentStepWithProtocol,
} from './agent-llm-step.js';
import { addAgentUsage } from './agent-usage-carry.js';
import { extractUncOrDrivePaths } from './path-hints.js';
import { normalizeAgentPath, collectReadPathsFromMessages } from './agent-grounding.js';
import { diagnosticsEvidenceStatus } from './agent-outcome-gate.js';
import { formatLockedConstraintsSystemNote } from './agent-locked-constraints.js';
import {
  formatToolSelfCorrection,
  isRecoverableToolFailure,
} from './tool-self-correction.js';
import { applyToolSchemaCompat } from './tool-schema-compat.js';
import {
  createToolLoopGuard,
  formatLoopGuardStop,
  formatLoopGuardUserMessage,
  formatSoftExplorationLoopCorrection,
  formatConsecutiveFailureStop,
  isSoftLoopGuardStop,
  maxConsecutiveToolFailures,
} from './tool-loop-guard.js';
import {
  canDelegateToolApproval,
  createToolApprovalId,
  DEBUG_REPRO_TIMEOUT_MS,
  formatApprovalDenied,
  isDebugReproRequest,
  needsHumanApproval,
  normalizeToolApprovalOutcome,
} from './tool-approval.js';
import { decideToolApproval, requiresHumanApprover } from './approval-policy.js';
import { markDebugLog } from './agent-debug-ingest.js';
import {
  buildStepBudgetResources,
  STEP_BUDGET_TIME_CHECK_INTERVAL_MS,
  type StepBudgetAction,
  type StepBudgetTrigger,
} from './step-budget-review.js';
import { calculateLlmUsageCost } from './llm-usage-cost.js';
import {
  formatSyntaxBrokenRepairPrompt,
  toolOutputHasSyntaxBroken,
} from './agent-post-mutate-syntax.js';
import { isHookStop } from './agent-hooks.js';
import {
  scrubAgentChannelLeak,
  looksLikeTruncatedAssistantReply,
} from '../chat/chat-filters.js';
import {
  isMutatingAgentTool,
  parseVerifyJson,
  recordVerifyWitness,
} from './verify-loop.js';
import {
  getCodeAgentToolNamesFromTools,
} from './agent-tool-registry.js';
import {
  clearOldCheckpoints,
  createWorkspaceCheckpoint,
  extendWorkspaceCheckpoint,
  recordCheckpointMovePairs,
} from './agent-checkpoint.js';
import { appendAgentAuditEvent } from './agent-audit-ledger.js';
import { isAuditedWebTool, recordWebActionAudit } from './web-action-audit.js';
import {
  MAX_AGENT_STEPS,
  type CodeAgentResult,
} from './agent-run-types.js';
import {
  collectAutoCheckpointPaths,
  collectMovePairsForTool,
  collectMutatedPathsForTool,
  estimateChatPayloadChars,
  extractToolCodeSnippet,
  isOwuiOrGatewayError,
  lastSuccessfulReadPath,
  messagesHadToolRole,
  pushToolResultMessage,
  projectEvidenceForModel,
  trimSnippet,
  runWithToolBudget,
} from './agent-run-helpers.js';
import {
  agentToolOutputOk,
  classifyAgentToolOutcome,
  isBodyToolSuccess,
  summarizeAgentToolResult,
} from './agent-tool-result.js';
import type { EvidenceRecord } from './agent-evidence-types.js';
import { summarizeResponsesPerfState } from './agent-perf-metrics.js';
import type { AgentRunStepState } from './agent-run-step-state.js';
import {
  currentChatRun,
  noteRunClockCarried,
  noteRunClockRetry,
  noteRunClockStep,
  recordChatRunEvent,
  runDeadlineReached,
  runStepBudget,
  type RunStepBudget,
} from '../chat/chat-runs.js';
import { AgentInfraError } from './agent-failure-plane.js';
import { TokenEfficiencyAdvisor, VisibleReadIndex } from './agent-token-efficiency.js';
import { prepareAgentContextForRequest } from './agent-context-assembler.js';
import {
  actualInputTokens,
  estimateRequestTokens,
  estimateToolsTokens,
  isContextOverflowError,
  noteContextOverflow,
  recordContextUsage,
} from './agent-context-usage.js';
import {
  agentBudgetBandNote,
  resolveAgentBudgetBand,
  type AgentBudgetBand,
} from './agent-context-profile.js';
import {
  buildAgentContinuationSnapshot,
  fingerprintWorkspacePaths,
} from './agent-continuation-snapshot.js';
import {
  clearSessionContinuationState,
  loadCurrentWorkMeta as loadAgentRunMeta,
  recordSessionContinuationSnapshot,
} from './agent-run-meta.js';
import {
  CONTINUATION_UNSAVED_NOTICE,
  carriedResumeCountOnReplace,
  continuationPersistStatus,
  shouldKeepStoredContinuationOnTextComplete,
} from './agent-session-continuity.js';

import {
  isParallelReadOnlyTool,
  resolveAgentReadParallelism,
  runParallelToolCalls,
} from './agent-tool-parallel.js';

function noteFirstTool(state: AgentRunStepState): void {
  if (state.firstToolMs == null && state.runStartedAt > 0) {
    state.firstToolMs = Math.max(0, Date.now() - state.runStartedAt);
  }
}

function recoveryToolProtocol(state: AgentRunStepState): 'api' | 'client' {
  return state.nativeToolsLocked ? 'api' : 'client';
}

function recordToolEvidence(
  state: AgentRunStepState,
  call: AgentToolCall,
  output: string,
  success = agentToolOutputOk(output),
): EvidenceRecord {
  return state.evidenceStore.record({
    tool: call.function.name,
    args: parseToolArgs(call.function.arguments),
    output,
    ok: success && !toolOutputHasSyntaxBroken(call.function.name, output),
    complete: !/"complete"\s*:\s*false|\bselection_required\b|\bRANGE_TOO_LARGE\b/.test(output),
  });
}

/** Short path/command label for the step-budget reviewer (never file contents). */
function stepBudgetActionTarget(args: Record<string, unknown>): string {
  for (const key of ['command', 'path', 'query', 'pattern', 'url', 'message']) {
    if (typeof args[key] === 'string' && String(args[key]).trim()) return String(args[key]).slice(0, 200);
  }
  if (Array.isArray(args.files)) {
    return (args.files as Array<{ path?: unknown }>).map((f) => String(f?.path ?? '')).filter(Boolean).join(', ').slice(0, 200);
  }
  return '';
}

export async function runAgentStepLoop(state: AgentRunStepState): Promise<CodeAgentResult> {
  return withLlmUsageContext({
    cqrRoot: state.opts.cqrRoot,
    sessionId: state.opts.sessionId,
    runId: state.evidenceStore.runId,
    providerId: state.opts.providerId,
    step: () => state.priorSteps + state.steps,
  }, () => runWithToolBudget({ modelId: state.modelId }, () => runAgentStepLoopInner(state)));
}

async function runAgentStepLoopInner(state: AgentRunStepState): Promise<CodeAgentResult> {
  const diagnostic = currentChatRun()?.diagnostics;
  noteRunClockCarried(state.priorSteps, state.priorElapsedMs);
  if (diagnostic && (state.priorSteps > 0 || state.priorElapsedMs > 0)) {
    diagnostic.mark('resume', { kind: 'snapshot' });
  }
  const efficiencyAdvisor = new TokenEfficiencyAdvisor();
  const visibleReads = new VisibleReadIndex();
  let toolFailuresSinceSnapshot = 0;
  // Run ends when tools fail this many times in a row (successes reset it).
  let consecutiveToolFailures = 0;
  const maxConsecutiveFailures = maxConsecutiveToolFailures();
  // Budget-band convergence signal. Emits once when the per-run step budget
  // crosses the converge (70%) then finalize (90%) threshold. We surface the
  // phase, never the raw step number, to avoid early rush / anchoring.
  let lastBudgetBand: AgentBudgetBand | null = null;
  // Per-run cap. The host may extend it once the cap is hit (step-budget review).
  // Inside a ChatRun the budget, its steps and the wall-time checkpoints live on the run clock,
  // so an infra retry or auto-resume of the same run continues them instead of starting at 0.
  // A user 「이어서」 is a new ChatRun and gets a fresh budget and deadline.
  const freshBudget = (): RunStepBudget => ({
    stepLimit: MAX_AGENT_STEPS,
    extensions: 0,
    autoGrants: 0,
    nextTimeCheckMs: STEP_BUDGET_TIME_CHECK_INTERVAL_MS,
  });
  const runClock = currentChatRun()?.clock;
  const budget = runStepBudget(freshBudget) ?? freshBudget();
  const budgetSteps = (): number => (runClock ? runClock.steps : state.steps);
  let budgetStopReason = '';
  let deadlineStop = false;
  // Wall-time checkpoint of this run (30 min, 60 min, ...), reviewed even below the step cap.
  const budgetStartedAt = runClock?.startedAt ?? state.runStartedAt;
  const runElapsedMs = (): number => Math.max(0, Date.now() - budgetStartedAt);
  const recentActions: StepBudgetAction[] = [];
  // Display/persisted count across the continuation chain. The per-run budget below is
  // state.steps alone, so a resume after hitting the cap gets a fresh budget.
  const cumulativeSteps = (): number => state.priorSteps + state.steps;
  // While a stored run is pending (not resumed/discarded), this run may not touch the
  // resume state. Its first mutation makes it a new run that replaces the stored one.
  const ownsContinuation = (): boolean => {
    if (state.workClosed) return false;
    if (!state.continuationOwner && state.mutatedPathsThisRun.size > 0) {
      state.resumeCount = carriedResumeCountOnReplace(
        state.resumeCount,
        state.pendingContinuation?.snapshot?.resumeCount,
      );
      state.continuationOwner = true;
      state.pendingContinuation = null;
    }
    return state.continuationOwner;
  };
  const textCompleteToolNames = (): string[] => {
    const names = state.toolTrace.map((entry) => entry.name);
    if (state.toolCallCount > names.length) names.push('untraced');
    return names;
  };
  // Normal completion ends the chain: a later resume must not inherit this run's snapshot.
  // A text answer with no work tools must not erase a run that was already stored.
  const clearContinuationOnComplete = () => {
    if (shouldKeepStoredContinuationOnTextComplete({
      toolNames: textCompleteToolNames(),
      hadStoredContinuationAtStart: state.hadStoredContinuationAtStart,
    })) {
      state.persistLiveSessionMeta();
      return;
    }
    if (ownsContinuation()) {
      try {
        clearSessionContinuationState(state.opts.cqrRoot, state.opts.sessionId);
      } catch {
        state.reportStatus('복구 기록 정리 실패 · 다음 요청에서 이전 실행이 다시 표시될 수 있습니다.');
        return;
      }
    }
    state.persistLiveSessionMeta();
  };
  const persistContinuationSnapshot = (status?: string) => {
    const meta = loadAgentRunMeta(state.opts.cqrRoot, state.opts.sessionId);
    const unresolvedFailures = state.toolTrace
      .filter((entry) => !entry.ok)
      .slice(-12)
      .map((entry) => `${entry.name}: ${entry.failure_type ?? `step ${entry.step}`}`);
    const snapshot = buildAgentContinuationSnapshot({
      step: cumulativeSteps(),
      elapsedMs: state.priorElapsedMs + (Date.now() - state.runStartedAt),
      payloadChars: estimateChatPayloadChars(state.messages),
      model: state.lastModel,
      todoLedger: meta.todoLedger,
      evidenceRefs: state.evidenceStore.list().map((record) => record.evidenceId),
      readPaths: [...state.successfulReadsThisRun],
      mutatedPaths: [...state.mutatedPathsThisRun, ...state.sessionMutatedPaths],
      unresolvedFailures,
      verifyWitness: state.verifyWitness,
      lastModelOutput: state.lastModelOutput || state.answerBuf.trim(),
      resumeCount: state.resumeCount,
      originTurnId: state.originTurnId ?? currentLlmUsageTurnId(),
      requestTurnId: currentLlmUsageTurnId(),
      pathFingerprints: fingerprintWorkspacePaths(state.opts.workspaceRoot, [
        ...state.mutatedPathsThisRun,
        ...state.successfulReadsThisRun,
      ]),
    });
    let saved = false;
    if (ownsContinuation()) {
      recordSessionContinuationSnapshot(state.opts.cqrRoot, state.opts.sessionId, snapshot);
      saved = true;
    }
    state.persistLiveSessionMeta();
    if (status) state.reportStatus(continuationPersistStatus(saved, status));
    return { snapshot, saved };
  };
  const finishKeptRun = (content: string, title: string) => {
    const persisted = persistContinuationSnapshot();
    const message = persisted.saved
      ? '작업을 일시 멈추고 지금까지의 진행 상태를 저장했습니다. 같은 대화에서 「이어서 진행」을 보내면 이어서 처리합니다.'
      : CONTINUATION_UNSAVED_NOTICE;
    state.reportStatus(continuationPersistStatus(persisted.saved, `${title} · 재개 상태 저장`));
    return state.finish({
      content,
      model: persisted.snapshot.model ?? state.lastModel,
      steps: state.steps,
      applicationNotice: {
        kind: 'continuation',
        reason: 'stopped_by_rule',
        title,
        message,
        model: persisted.snapshot.model ?? state.lastModel,
        elapsedMs: persisted.snapshot.elapsedMs,
        step: persisted.snapshot.step,
      },
    });
  };

  const withApiTimeout = <T extends object>(opts: T): T & { timeoutMs?: number } => {
    if (state.toolProtocol === 'api' && state.apiToolsTimeoutMs) {
      return { ...opts, timeoutMs: state.apiToolsTimeoutMs };
    }
    return opts;
  };

  // Pre-model status so UI is never silent while first LLM round is in flight (P1.1).
  if (state.steps === 0) {
    state.reportStatus(
      state.toolProtocol === 'client'
        ? '모델에 첫 요청을 보내는 중… (텍스트 도구 모드)'
        : state.apiToolsTimeoutMs
          ? `모델 응답 및 도구 연결 확인 중… (최대 ${Math.round(state.apiToolsTimeoutMs / 1000)}초)`
          : '모델에 첫 요청을 보내는 중…',
    );
  }

  const extendStepBudget = async (trigger: StepBudgetTrigger = 'steps'): Promise<boolean> => {
    const handler = state.opts.onStepBudgetExhausted;
    if (!handler || state.opts.signal?.aborted) return false;
    const elapsedMs = runElapsedMs();
    state.reportStatus(trigger === 'time'
      ? `작업 ${Math.round(elapsedMs / 60_000)}분 경과 · 진행 상황 검토 중`
      : `작업 ${budget.stepLimit}단계 도달 · 자동 연장 여부 검토 중`);
    const ledger = loadAgentRunMeta(state.opts.cqrRoot, state.opts.sessionId).todoLedger;
    const todoSummary = (ledger?.todos ?? [])
      .map((todo) => `[${todo.status}] ${todo.text}`)
      .join('\n');
    // Spend of this attempt, priced from data/model-pricing.json; steps are the run's budget steps.
    const resources = buildStepBudgetResources(
      calculateLlmUsageCost(state.llmUsage, state.modelId, process.env, state.opts.providerId),
      budgetSteps(),
    );
    const endReview = diagnostic?.span('budget-review', { step: budgetSteps(), kind: trigger });
    try {
      const grant = await handler({
        facts: {
          userRequest: state.opts.userMessage,
          stepsUsed: budgetSteps(),
          stepLimit: budget.stepLimit,
          extensionsGranted: budget.extensions,
          actions: recentActions.slice(-60),
          mutatedPaths: [...state.mutatedPathsThisRun],
          todoSummary,
          lastModelOutput: (state.lastModelOutput || state.answerBuf).trim(),
          resources,
          elapsedMs,
          trigger,
        },
        workingModelId: state.modelId,
        autoGrantsUsed: budget.autoGrants,
      });
      // Run ledger (B9): who decided, and what, at each budget checkpoint.
      recordChatRunEvent('budget', {
        trigger,
        steps: budgetSteps(),
        step_limit: budget.stepLimit,
        elapsed_ms: elapsedMs,
        granted: grant && grant.extend > 0 ? Math.floor(grant.extend) : 0,
        ...(grant?.decidedBy ? { by: grant.decidedBy } : grant?.auto ? { by: 'reviewer' } : {}),
        ...(grant?.auto ? { auto: true } : {}),
        ...(grant?.cardOutcome ? { card: grant.cardOutcome } : {}),
      });
      if (!grant || !(grant.extend > 0)) {
        budgetStopReason = grant?.stopReason ?? '';
        return false;
      }
      if (trigger === 'time') {
        // Keep going without extra steps; the next checkpoint is 30 minutes later.
        if (grant.note) state.messages.push({ role: 'user', content: grant.note });
        persistContinuationSnapshot(`작업 ${Math.round(elapsedMs / 60_000)}분 경과 · 계속 진행 (${grant.auto ? '자동' : '사용자'} 승인)`);
        return true;
      }
      budget.stepLimit += Math.floor(grant.extend);
      budget.extensions += 1;
      if (grant.auto) budget.autoGrants += 1;
      lastBudgetBand = null;
      if (grant.note) state.messages.push({ role: 'user', content: grant.note });
      persistContinuationSnapshot(`실행 예산 +${Math.floor(grant.extend)} 스텝 (${grant.auto ? '자동' : '사용자'} 승인)`);
      return true;
    } catch (error) {
      throwIfAborted(state.opts.signal);
      recordChatRunEvent('budget', { trigger, steps: budgetSteps(), step_limit: budget.stepLimit, granted: 0, by: 'error' });
      budgetStopReason = `추가 예산 검토 실패: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
      return false;
    } finally {
      endReview?.();
    }
  };

  // Close the previous step before budget review. Return/throw closes the last
  // step at the streaming attempt boundary, including early exits.
  for (;; diagnostic?.closeStep()) {
    // Whole-task deadline (RunClock): stop at this step boundary and keep a continuation.
    if (runDeadlineReached()) { deadlineStop = true; break; }
    if (!(budgetSteps() < budget.stepLimit || await extendStepBudget())) break;
    throwIfAborted(state.opts.signal);
    if (state.opts.onStepBudgetExhausted && budgetSteps() > 0 && runElapsedMs() >= budget.nextTimeCheckMs) {
      while (budget.nextTimeCheckMs <= runElapsedMs()) budget.nextTimeCheckMs += STEP_BUDGET_TIME_CHECK_INTERVAL_MS;
      if (!await extendStepBudget('time')) break;
    }
    state.steps += 1;
    noteRunClockStep();
    if (diagnostic) diagnostic.endStep = diagnostic.span('step', { step: state.steps });
    state.thoughtBuf = '';
    state.answerBuf = '';
    const metaBeforeModel = loadAgentRunMeta(state.opts.cqrRoot, state.opts.sessionId);
    // Tool definitions travel next to the messages on native tool protocols (B50).
    const toolTokens = state.toolProtocol === 'client' ? 0 : estimateToolsTokens(state.agentTools);
    const canReadPrior = state.agentTools.some(tool => tool.function.name === 'evidence_read');
    const preparedContext = prepareAgentContextForRequest({
      canReadPrior,
      phase: state.steps === 1 ? 'plan' : 'work',
      messages: state.messages,
      userMessage: state.opts.userMessage,
      todoLedger: metaBeforeModel.todoLedger,
      activeTask: metaBeforeModel.activeTask,
      pendingEffects: pendingNote(state.opts),
      evidenceStore: state.evidenceStore,
      modelId: state.modelId,
      forceRebuild: state.steps === 1 && state.priorSteps > 0,
      toolTokens,
    });
    state.messages = preparedContext.messages;
    const budgetBand = resolveAgentBudgetBand(budgetSteps(), budget.stepLimit);
    if (budgetBand && budgetBand !== lastBudgetBand) {
      lastBudgetBand = budgetBand;
      state.messages.push({ role: 'user', content: agentBudgetBandNote(budgetBand) });
    }
    if (preparedContext.action !== 'unchanged') {
      const request = preparedContext.requestDiagnostic;
      const detail = request?.source === 'marked'
        ? ` · 현재 질문 유지${request.images ? ` (이미지 ${request.images}개 포함)` : ''}`
        : ' · 현재 질문의 원본 연결을 확인하지 못했습니다';
      state.reportStatus(
        `대화 문맥 ${preparedContext.action === 'full_rebuild' ? '전면 재조립' : '선별 재조립'} · ${(preparedContext.utilization * 100).toFixed(0)}%${detail}`,
      );
    }
    const payloadChars = estimateChatPayloadChars(state.messages);
    const payloadKb = Math.max(1, Math.round(payloadChars / 1024));
    const modelWaitLabel = formatAgentPhaseStatus({
      step: state.steps,
      providerLabel: state.def.name,
      payloadKb,
      kind: state.toolProtocol === 'client'
          ? 'client'
          : 'model',
      detail:
        state.toolProtocol === 'client'
          ? 'TEXT TOOL_CALL'
          : state.toolProtocol === 'api'
            ? '네이티브 tools'
            : undefined,
    });
    const waitForModel = async <T,>(label: string, work: () => Promise<T>): Promise<T> => {
      const t0 = Date.now();
      const responsesBefore = summarizeResponsesPerfState(state.opts.responsesState);
      const endModel = diagnostic?.span('model', { step: state.steps });
      try {
        try {
          return await awaitWithWaitStatus(state.reportStatus, label, work, state.opts.signal);
        } catch (e: unknown) {
          endModel?.();
          // Same-step infra retry after shrinking payload — avoids dumping 504 to the user
          // when OWUI choked on a fat tool transcript mid-loop.
          // A context-length rejection (B50) takes the same path once: the stated or
          // observed window is learned first so the rebuilt request lands below it.
          const overflow = isContextOverflowError(e);
          if ((!overflow && !isOwuiOrGatewayError(e)) || state.opts.signal?.aborted) throw e;
          if (overflow) {
            noteContextOverflow({
              modelId: state.modelId,
              estimatedTokens: estimateRequestTokens(state.messages, toolTokens),
              error: e,
            });
          }
          const beforeChars = estimateChatPayloadChars(state.messages);
          const retryMeta = loadAgentRunMeta(state.opts.cqrRoot, state.opts.sessionId);
          const retryContext = prepareAgentContextForRequest({
            canReadPrior,
            phase: 'retry',
            messages: state.messages,
            userMessage: state.opts.userMessage,
            todoLedger: retryMeta.todoLedger,
            activeTask: retryMeta.activeTask,
            pendingEffects: pendingNote(state.opts),
            evidenceStore: state.evidenceStore,
            modelId: state.modelId,
            toolTokens,
          });
          state.messages = retryContext.messages;
          const afterKb = Math.max(1, Math.round(retryContext.usedChars / 1024));
          const dropped = Math.max(0, beforeChars - retryContext.usedChars);
          state.reportStatus(
            `${label} · ${overflow ? '입력 한도 초과' : '응답 지연'} → 문맥 정리(-${Math.round(dropped / 1024)}KB→${afterKb}KB) 후 재시도…`,
          );
          const endRetry = diagnostic?.span('model', { step: state.steps, kind: 'same-step-retry' });
          noteRunClockRetry('sameStep');
          try {
            return await awaitWithWaitStatus(
              state.reportStatus,
              `${label} · 재시도 중`,
              work,
              state.opts.signal,
            );
          } finally { endRetry?.(); }
        }
      } finally {
        endModel?.();
        const durationMs = Date.now() - t0;
        state.llmRoundTrips += 1;
        state.llmCompletionMs += durationMs;
        if (state.llmTrace.length < 60) {
          const responsesAfter = summarizeResponsesPerfState(state.opts.responsesState);
          state.llmTrace.push({
            step: state.steps,
            label: label.slice(0, 80),
            duration_ms: durationMs,
            wire_api: state.opts.wireApi ?? 'chat_completions',
            responses_before: responsesBefore,
            responses_after: responsesAfter,
            responses_chain_advanced: Boolean(
              responsesAfter
              && (
                responsesAfter.next_message_index !== responsesBefore?.next_message_index
                || responsesAfter.replay_item_count !== responsesBefore?.replay_item_count
                || responsesAfter.has_previous_response_id !== responsesBefore?.has_previous_response_id
              )
            ),
          });
        }
      }
    };

    const beforeModel = await state.hooks.beforeModel?.({ step: state.steps, messageCount: state.messages.length });
    if (isHookStop(beforeModel)) {
      state.hooks.onEvent?.({ type: 'hook_stop', reason: beforeModel.reason, phase: 'beforeModel' });
      return finishKeptRun(`Agent stopped: ${beforeModel.reason}`, 'hook으로 작업 중단');
    }
    state.hooks.onEvent?.({ type: 'model_start', step: state.steps });

    const streamAnswer = true;
    // Model output is published as it streams. The runtime does not classify the prose
    // (e.g. a short "I will check" reply) to withhold or discard it.
    const publishModelThought = (delta: string) => {
      state.thoughtBuf += delta;
      state.publishThoughtPanel();
    };
    const publishModelAnswer = (delta: string) => {
      if (!delta) return;
      // N7 (B32): the first text of a later step replaces what an earlier step showed.
      const reset = !state.answerBuf && state.answerPublished === true;
      state.answerBuf += delta;
      state.answerPublished = true;
      if (streamAnswer) state.opts.onAnswer?.(delta, reset ? { reset: true } : undefined);
    };
    // Always mirror Open WebUI content into the thought panel (even on tool-first state.steps).
    const streamHandlers = {
      onThought: publishModelThought,
      onContent: publishModelAnswer,
    };

    const pendingObservationIds = state.evidenceStore.list()
      .filter((record) => !record.observedByModel)
      .map((record) => record.evidenceId);
    let result: ToolCompletionResult;

    if (state.toolProtocol === 'client') {
      result = await waitForModel(modelWaitLabel, () =>
        completeAgentStepClientProtocol(
          state.baseUrl,
          state.secret.api_key,
          state.modelId,
          state.messages,
          state.opts,
          state.toolNames,
        ),
      );
    } else {
      const step = await waitForModel(modelWaitLabel, () =>
        completeAgentStepWithProtocol(
          state.toolProtocol,
          state.baseUrl,
          state.secret.api_key,
          state.modelId,
          state.messages,
          state.opts,
          state.agentTools,
          state.toolNames,
          withApiTimeout({
            streamHandlers,
            stream: true,
            toolChoice: 'auto' as const,
          }),
          state.protocolCacheKey,
        ),
      );
      result = step.result;
      if (step.protocol !== state.toolProtocol) state.toolProtocol = step.protocol;
    }

    state.evidenceStore.markObserved(pendingObservationIds);
    state.lastModel = `${state.def.name}/${result.model}`;
    if (result.content?.trim()) {
      state.lastModelOutput = result.content.trim();
    }
    addAgentUsage(state.llmUsage, result.usage);
    // Calibrate the next estimate with the provider's count for what was just sent (B50).
    recordContextUsage({
      modelId: state.modelId,
      estimatedTokens: estimateRequestTokens(state.messages, toolTokens),
      actualTokens: actualInputTokens(result.usage, state.opts.wireApi),
    });

    // Non-stream completions never call onContent. Keep the text in the buffer.
    if (result.content?.trim() && !state.answerBuf.trim()) {
      state.answerBuf = result.content.trim();
      state.publishThoughtPanel();
    }

    // Legacy TEXT mode may embed XML/<invoke> tool mimetics in content. Never
    // execute those on a native-locked transport: that would silently recreate
    // the TEXT fallback which provider configuration explicitly rejected.
    if (state.toolProtocol === 'client' && !result.tool_calls.length && result.content) {
      const lifted = enrichClientToolCalls(
        parseClientToolCalls(result.content).map((call) => normalizeToolCall(call)),
        result.content,
      );
      if (lifted.length) {
        state.reportStatus(`응답에서 도구 호출 ${lifted.length}건 확인`);
        result = {
          ...result,
          tool_calls: lifted,
          content: stripToolMimeticNoise(result.content) || null,
        };
      }
    }

    if (!result.tool_calls.length) {
      let text = (result.content ?? '').trim();
      if (!text) {
        state.reportStatus('응답 본문이 비어 있어 작업 기록을 바탕으로 최종 답변을 다시 요청합니다');
        const finalMeta = loadAgentRunMeta(state.opts.cqrRoot, state.opts.sessionId);
        const finalContext = prepareAgentContextForRequest({
          phase: 'final',
          messages: [
            ...state.messages,
            {
              role: 'user',
              content:
                'Previous assistant content was empty. Write the final answer from the TODO and Acceptance evidence. Do not call tools.',
            },
          ],
          userMessage: state.opts.userMessage,
          todoLedger: finalMeta.todoLedger,
          activeTask: finalMeta.activeTask,
          pendingEffects: pendingNote(state.opts),
          evidenceStore: state.evidenceStore,
          modelId: state.modelId,
        });
        const retry = await completeAgentAnswerStep(
          state.baseUrl,
          state.secret.api_key,
          state.modelId,
          finalContext.messages,
          state.opts,
          streamHandlers,
        );
        addAgentUsage(state.llmUsage, retry.usage);
        const retryText = (retry.content ?? '').trim();
        if (retryText) {
          if (!state.answerBuf.trim()) state.answerBuf = retryText;
          if (!streamAnswer) state.opts.onAnswer?.(retryText);
          clearContinuationOnComplete();
          return state.finish({ content: retryText, model: state.lastModel, steps: state.steps });
        } else {
          const persisted = persistContinuationSnapshot('최종 모델 응답 실패 · 재개 상태 보존');
          return state.finish({
            content: '',
            model: state.lastModel,
            steps: state.steps,
            applicationNotice: {
              kind: 'continuation',
              reason: 'model_no_answer',
              title: '최종 답변 생성 중단',
              message: persisted.saved
                ? '모델의 최종 답변을 받지 못했습니다. TODO와 Evidence는 보존되어 같은 대화에서 이어서 진행할 수 있습니다.'
                : `모델의 최종 답변을 받지 못했습니다. ${CONTINUATION_UNSAVED_NOTICE}`,
              model: persisted.snapshot.model ?? state.lastModel,
              elapsedMs: persisted.snapshot.elapsedMs,
              step: persisted.snapshot.step,
            },
          });
        }
      }

      if (text && !state.answerBuf.trim()) state.answerBuf = text;
      if (!streamAnswer && text) state.opts.onAnswer?.(text);
      clearContinuationOnComplete();
      return state.finish({ content: text, model: state.lastModel, steps: state.steps });
    }

    const toolCalls = result.tool_calls.map((call) => normalizeToolCall(call as AgentToolCall));
    const priorReads = state.readGate.priorReads();
    const batchToolCtx = {
      ...state.toolCtx,
      activityGroupId: `model-tool-batch:${toolCalls[0]?.id ?? state.steps}`,
    };
    const decideContinuation = batchToolCtx.onContinuationDecision;
    if (diagnostic && decideContinuation) {
      batchToolCtx.onContinuationDecision = (action) => {
        const pending = state.pendingContinuation;
        const result = decideContinuation(action);
        if (action === 'resume' && pending && !state.pendingContinuation) {
          diagnostic.mark('resume', { step: state.steps, kind: 'model-directed' });
        }
        return result;
      };
    }
    if (state.toolProtocol === 'api' && toolCalls.length) {
      clearClientToolProtocol(state.protocolCacheKey);
    }
    const loopGuard = createToolLoopGuard(state.messages);

    state.messages.push({
      role: 'assistant',
      content: result.content,
      tool_calls: toolCalls,
    });

    let loopHardStop: ReturnType<typeof formatLoopGuardUserMessage> | null = null;
    let syntaxBrokenThisStep = false;
    let syntaxBrokenOutput = '';

    // Start independent read-only calls together so one model round does not
    // become N serial disk/index waits. Custom tool hooks keep serial semantics.
    type ParallelPreflight = {
      compat: ReturnType<typeof applyToolSchemaCompat>;
      admit: ReturnType<typeof loopGuard.admit>;
      beforeTool: Awaited<ReturnType<NonNullable<typeof state.hooks.beforeTool>>>;
      runnable: boolean;
    };
    const parallelPreflight = new Map<string, ParallelPreflight>();
    let parallelResults: Promise<Map<string, { output: string; durationMs: number }>> | null = null;
    const parallelism = resolveAgentReadParallelism();
    const parallelEligible = parallelism > 1
      && toolCalls.length > 1
      && !state.opts.hooks?.beforeTool
      && !state.opts.hooks?.afterTool
      && toolCalls.every((call) => {
        const compat = applyToolSchemaCompat(call, state.agentTools);
        if (!compat.validation.ok || !isParallelReadOnlyTool(compat.toolCall.function.name)) return false;
        const args = parseToolArgs(compat.toolCall.function.arguments);
        return !needsHumanApproval(compat.toolCall.function.name, args, process.env, {
          workspaceRoot: state.opts.workspaceRoot,
          allowedWriteRoots: state.opts.allowedWriteRoots,
          approvedExternalReadRoots: state.approvedExternalReadRoots,
          userMessage: state.opts.userMessage,
          approvedNetworkGrants: state.approvedNetworkGrants,
        }).needed;
      });

    if (parallelEligible) {
      const runnable: AgentToolCall[] = [];
      for (const call of toolCalls) {
        const compat = applyToolSchemaCompat(call, state.agentTools);
        const execCall = compat.toolCall;
        const admit = loopGuard.admit(execCall);
        const args = parseToolArgs(execCall.function.arguments);
        const beforeTool = admit.triggered
          ? undefined
          : await state.hooks.beforeTool?.({
              tool: execCall.function.name,
              args,
              step: state.steps,
            });
        const canRun = !admit.triggered && !isHookStop(beforeTool);
        parallelPreflight.set(call.id, { compat, admit, beforeTool, runnable: canRun });
        if (canRun) runnable.push(execCall);
      }
      if (runnable.length > 0) {
        state.reportStatus(`병렬 조회 · ${runnable.length}개 (동시 실행 최대 ${parallelism})`);
        for (const execCall of runnable) {
          state.hooks.onEvent?.({ type: 'tool_start', tool: execCall.function.name, step: state.steps });
          state.toolCallCount += 1;
          noteFirstTool(state);
        }
        parallelResults = runParallelToolCalls(
          runnable,
          parallelism,
          (execCall) => executeAgentTool(state.opts.workspaceRoot, execCall, state.guard, batchToolCtx),
        ).then((rows) => new Map(rows.map((row) => [row.call.id, {
          output: row.output,
          durationMs: row.durationMs,
        }])));
      }
    }

    const imageMessages: NonNullable<ReturnType<typeof buildToolImageMessage>>[] = [];
    const answeredCallIds = new Set<string>();
    const pushBatchToolResult = (callId: string, body: string, toolName?: string) => {
      answeredCallIds.add(callId);
      pushToolResultMessage(state.messages, callId, body, toolName);
    };
    const closeUnansweredBatchCalls = (reason: string) => {
      for (const pending of toolCalls) {
        const norm = applyToolSchemaCompat(pending, state.agentTools).toolCall;
        const id = norm.id || pending.id;
        if (!id || answeredCallIds.has(id)) continue;
        pushBatchToolResult(id, `ERROR: skipped (${reason})`, norm.function.name);
      }
    };
    for (const call of toolCalls) {
      const preflight = parallelPreflight.get(call.id);
      const compat = preflight?.compat ?? applyToolSchemaCompat(call, state.agentTools);
      const execCall = compat.toolCall;

      if (compat.reroutedFrom) {
        state.reportStatus(`도구 자동 연결 · ${compat.reroutedFrom} → ${execCall.function.name}`);
      }

      const admit = loopGuard.admit(execCall);
      if (admit.triggered) {
        // Soft success re-hit: actionable correction (read→mutate), never dump raw guard to user.
        // Hard-stop only on repeated failures.
        const output = isSoftLoopGuardStop(admit)
          ? formatSoftExplorationLoopCorrection(admit, execCall.function.name)
          : formatLoopGuardStop(admit);
        loopGuard.noteResult(execCall, output);
        state.reportStatus(
          admit.errorClass === 'command_failed'
            ? `같은 명령 반복 실패 · ${toolStatusLabel(execCall)} — 코드 수정 후 재실행`
            : isSoftLoopGuardStop(admit)
              ? `중복 탐색 방지 · ${toolStatusLabel(execCall)} — 다음 단계로 전환`
              : `반복 오류 감지 · ${toolStatusLabel(execCall)} 중단`,
        );
        pushBatchToolResult(execCall.id, output, execCall.function.name);
        if (isSoftLoopGuardStop(admit)) {
          continue;
        }
        loopHardStop = formatLoopGuardUserMessage(admit);
        break;
      }

      if (!compat.validation.ok && compat.validation.hasSchema) {
        const raw = `ERROR: invalid tool arguments — ${compat.validation.repairHint ?? 'check required fields'}`;
        const output = formatToolSelfCorrection(execCall.function.name, raw, state.toolNames, { writeFailStreak: state.writeFailStreak,
        });
        if (execCall.function.name === 'write_file' || execCall.function.name === 'apply_patch') {
          state.writeFailStreak += 1;
        }
        loopGuard.noteResult(execCall, output);
        state.reportStatus(
          `도구 인자 오류 · ${toolStatusLabel(execCall)} — 모델이 다시 호출합니다`,
        );
        pushBatchToolResult(execCall.id, output, execCall.function.name);
        continue;
      }

      const args = parseToolArgs(execCall.function.arguments);

      // Pack allowlist first: an out-of-pack call must not raise an approval card or
      // trigger read-before-write auto-heal (no-folder chats have no file tools).
      const packAllow = state.toolCtx.allowedToolNames;
      if (packAllow && !packAllow.has(execCall.function.name)) {
        const output = formatToolNotInPack(execCall.function.name, state.toolCtx.fileAccess);
        loopGuard.noteResult(execCall, output);
        state.reportStatus(`도구 제한 · ${toolStatusLabel(execCall)} (현재 모드에서 사용 불가)`);
        pushBatchToolResult(execCall.id, output, execCall.function.name);
        continue;
      }

      // Approval is evaluated before retrieval auto-heal, read-before-write and
      // checkpoint creation. No outside-workspace path may be touched while the
      // user is still looking at an approval card.
      let approvedTerminalCommand: string | undefined;
      let approvedByReviewer: string | null = null;
      let snapshotBestEffort = false;
      const hitl = needsHumanApproval(execCall.function.name, args, process.env, {
        workspaceRoot: state.opts.workspaceRoot,
        allowedWriteRoots: state.opts.allowedWriteRoots,
        approvedExternalReadRoots: state.approvedExternalReadRoots,
        userMessage: state.opts.userMessage,
        approvedNetworkGrants: state.approvedNetworkGrants,
        cqrRoot: state.opts.cqrRoot,
      });
      if (hitl.needed) {
        let approved = false;
        let denyReason: 'user_rejected' | 'timeout' | 'human_only' = 'user_rejected';
        // SSH gate: a remote command runs only on a person's own Accept in the chat UI.
        // Autopilot / reviewer / scheduler free-pass outcomes and headless confirm=true
        // are all refused here, independent of what the approval callback decided.
        const humanOnly = requiresHumanApprover(execCall.function.name);
        const delegable = canDelegateToolApproval(
          execCall.function.name,
          args,
          state.opts.workspaceRoot,
          state.opts.allowedWriteRoots,
        );
        if (state.opts.onToolApproval) {
          const id = createToolApprovalId();
          state.reportStatus(
            `승인 대기 · ${hitl.summary} — 화면의 승인/거절을 눌러 주세요`,
          );
          // Debug reproduction: the boundary is written before the card opens so every record
          // the user's reproduction produces lands after it.
          const repro = isDebugReproRequest(execCall.function.name, args)
            && state.opts.workspaceBehavior === 'debug'
            && Boolean(state.opts.sessionId);
          if (repro) {
            markDebugLog(
              state.opts.workspaceRoot,
              state.opts.sessionId!,
              typeof args.label === 'string' && args.label.trim() ? args.label : 'user reproduction',
            );
          }
          const approvalStarted = Date.now();
          const outcome = normalizeToolApprovalOutcome(await state.opts.onToolApproval({
            id,
            tool: execCall.function.name,
            summary: hitl.summary,
            argsPreview: JSON.stringify(args).slice(0, 1200),
            args,
            danger: hitl.danger,
            delegable,
            access: hitl.access,
            targets: hitl.targets,
            expires: hitl.expires,
            ...(hitl.fixedSeverity ? { fixedSeverity: hitl.fixedSeverity } : {}),
            ...(repro ? { kind: 'repro' as const, timeoutMs: DEBUG_REPRO_TIMEOUT_MS } : {}),
            ...(state.untrustedSourcesSeen.size ? { untrustedSourcesInRun: [...state.untrustedSourcesSeen] } : {}),
          }));
          approved = outcome.approved && (!humanOnly || outcome.by === 'user');
          if (!outcome.approved && (outcome.denyReason === 'timeout' || outcome.denyReason === 'human_only')) {
            denyReason = outcome.denyReason;
          }
          if (outcome.approved && !approved) denyReason = 'human_only';
          if (!approved) {
            /* denied, or a non-human approval of a human-only tool */
          } else if (outcome.approved && outcome.by === 'reviewer') {
            approvedByReviewer = outcome.reviewer ?? 'reviewer';
          } else if (outcome.approved && outcome.snapshot === 'best_effort') {
            approvedByReviewer = outcome.reviewer ?? 'policy';
            snapshotBestEffort = true;
          }
          const approvalDurationMs = Date.now() - approvalStarted;
          state.approvalWaitMs += approvalDurationMs;
          recordChatRunEvent('approval', {
            tool: execCall.function.name,
            approved,
            by: outcome.by,
            ...(approved ? {} : { deny: denyReason }),
            wait_ms: approvalDurationMs,
            access: hitl.access,
            delegable,
          });
          if (state.approvalTrace.length < 40) {
            state.approvalTrace.push({
              step: state.steps,
              name: execCall.function.name,
              duration_ms: approvalDurationMs,
              approved,
              delegable,
              access: hitl.access,
            });
          }
        } else {
          // No approval channel (approval-policy.ts, headless profile): a model-authored
          // confirm=true is not consent (prompt injection could add it). Deny and say why
          // instead of inviting a retry.
          const decision = decideToolApproval({
            tool: execCall.function.name,
            profile: 'headless',
            delegable,
            access: hitl.access,
            fixedSeverity: hitl.fixedSeverity,
            confirm: args.confirm === true,
            headlessConfirm: state.opts.allowHeadlessConfirm === true,
          });
          if (decision.action === 'allow') {
            approved = true;
          } else {
            const reason = decision.action === 'deny' ? decision.reason : 'confirm_required';
            const output = formatApprovalDenied(execCall.function.name, reason);
            recordChatRunEvent('approval', { tool: execCall.function.name, approved: false, by: 'policy',
              deny: reason, access: hitl.access });
            if (isAuditedWebTool(execCall.function.name)) {
              recordWebActionAudit({
                cqrRoot: state.opts.cqrRoot, sessionId: state.opts.sessionId,
                tool: execCall.function.name, args, outcome: 'no_approval_channel',
              });
            }
            loopGuard.noteResult(execCall, output);
            state.reportStatus(`Tool: ${toolStatusLabel(execCall)} (승인 필요)`);
            pushBatchToolResult(execCall.id, output, execCall.function.name);
            continue;
          }
        }
        if (!approved) {
          const output = formatApprovalDenied(execCall.function.name, denyReason);
          if (isAuditedWebTool(execCall.function.name)) {
            recordWebActionAudit({
              cqrRoot: state.opts.cqrRoot, sessionId: state.opts.sessionId,
              tool: execCall.function.name, args, outcome: 'approval_denied',
            });
          }
          loopGuard.noteResult(execCall, output);
          state.reportStatus(`Tool: ${toolStatusLabel(execCall)} (${denyReason === 'timeout' ? '승인 시간 초과' : denyReason === 'human_only' ? '사용자 직접 승인 필요' : '거절됨'})`);
          pushBatchToolResult(execCall.id, output, execCall.function.name);
          continue;
        }
        if (execCall.function.name === 'run_terminal') {
          approvedTerminalCommand = String(args.command ?? '').trim();
        }
        if (hitl.access === 'external_read') {
          for (const root of hitl.grantRoots ?? []) state.approvedExternalReadRoots.add(root);
        }
        if (hitl.access === 'network') {
          for (const key of hitl.grantRoots ?? []) state.approvedNetworkGrants.add(key);
        }
        state.reportStatus(`승인됨 · ${hitl.summary} 실행 중…`);
      }

      const autoHealEvidenceNotes: string[] = [];
      let readBlock = state.readGate.assertCanMutate(execCall.function.name, args, priorReads);
      if (readBlock?.startsWith('ERROR: read_before_write') && state.readBeforeWriteAutoHeals < 2) {
        const missing = unreadPathsFromReadBeforeWriteError(readBlock);
        const needsParentList =
          /list_directory|brand-new|parent folder/i.test(readBlock)
          || (execCall.function.name === 'write_file' && missing.length > 0);
        if (missing.length || needsParentList) {
          state.readBeforeWriteAutoHeals += 1;
          state.reportStatus(
            needsParentList
              ? `read-before-write 자동 치유 · list_directory + ${missing.slice(0, 2).join(', ') || 'new file'}`
              : `read-before-write 자동 치유 · ${missing.slice(0, 3).join(', ')}`,
          );
          // Internal auto-heal: never inject synthetic assistant/tool messages into
          // state.messages while the model's own tool_calls turn is open (breaks
          // strict function_call/function_call_output pairing on Google Gemini / Responses).
          if (needsParentList) {
            const parents = new Set<string>(['.']);
            const seedPaths = [
              ...missing,
              typeof args.path === 'string' ? args.path : '',
            ].filter(Boolean);
            for (const p of seedPaths) {
              const n = WorkspaceReadGate.normalizeRel(p);
              parents.add(n.includes('/') ? n.slice(0, n.lastIndexOf('/')) || '.' : '.');
            }
            for (const [i, dir] of [...parents].slice(0, 3).entries()) {
              const listCall: AgentToolCall = {
                id: `auto_list_${state.steps}_${i}`,
                type: 'function',
                function: {
                  name: 'list_directory',
                  arguments: JSON.stringify({ path: dir }),
                },
              };
              try {
                const listRes = await executeAgentTool(
                  state.opts.workspaceRoot,
                  listCall,
                  state.guard,
                  batchToolCtx,
                );
                const evidence = recordToolEvidence(state, listCall, listRes.output);
                if (evidence.ok) autoHealEvidenceNotes.push(`${evidence.evidenceId}(list_directory:${dir})`);
                state.readGate.observeResult('list_directory', dir, evidence.ok && agentToolOutputOk(listRes.output));
                state.toolCallCount += 1;
                noteFirstTool(state);
                state.toolsUsedThisRun.add('list_directory');
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                recordToolEvidence(state, listCall, `ERROR: auto_list_failed\n${msg}`);
              }
            }
          }
          const autoReads: AgentToolCall[] = (needsParentList ? [] : missing.slice(0, 4)).map((p, i) => ({
            id: `auto_read_${state.steps}_${i}`,
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: p }),
            },
          }));
          for (const readCall of autoReads) {
            const readArgs = parseToolArgs(readCall.function.arguments);
            const rel =
              typeof readArgs.path === 'string' ? normalizeAgentPath(readArgs.path) : '';
            try {
              const readRes = await executeAgentTool(
                state.opts.workspaceRoot,
                readCall,
                state.guard,
                batchToolCtx,
              );
              const evidence = recordToolEvidence(state, readCall, readRes.output);
              if (evidence.ok) autoHealEvidenceNotes.push(`${evidence.evidenceId}(read_file:${rel || 'file'})`);
              if (rel && evidence.ok && agentToolOutputOk(readRes.output)) {
                state.readGate.noteReadFile(rel);
                state.successfulReadsThisRun.add(rel);
                state.readBodiesFetchedThisRun.add(rel);
              }
              state.toolCallCount += 1;
              noteFirstTool(state);
              state.toolsUsedThisRun.add('read_file');
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              recordToolEvidence(state, readCall, `ERROR: auto_read_failed\n${msg}`);
            }
          }
          readBlock = state.readGate.assertCanMutate(execCall.function.name, args, priorReads);
        }
      }
      if (readBlock) {
        const output = formatToolSelfCorrection(execCall.function.name, readBlock, state.toolNames, { writeFailStreak: state.writeFailStreak,
        });
        loopGuard.noteResult(execCall, output);
        state.reportStatus(`수정 전 원본 확인 필요 · ${toolStatusLabel(execCall)}`);
        pushBatchToolResult(execCall.id, output, execCall.function.name);
        continue;
      }

      // Decision-model approvals must stay reversible regardless of which model
      // approved: snapshot every not-yet-covered target before the mutation runs.
      if (approvedByReviewer && isMutatingAgentTool(execCall.function.name)) {
        const covered = state.reviewerCheckpointedPaths ?? new Set<string>();
        state.reviewerCheckpointedPaths = covered;
        const fresh = collectAutoCheckpointPaths(execCall.function.name, args, new Set())
          .filter((p) => !covered.has(p));
        if (fresh.length) {
          try {
            // One checkpoint per run: the UI receives a single id, and rollback only
            // knows the paths stored under it. Extend it instead of replacing it.
            const extended = state.lastAutoCheckpointId
              ? extendWorkspaceCheckpoint(
                  state.opts.workspaceRoot,
                  state.opts.cqrRoot,
                  state.lastAutoCheckpointId,
                  { sessionKey: state.opts.sessionId ?? 'default', paths: fresh, guard: state.guard },
                )
              : null;
            const meta = extended ?? createWorkspaceCheckpoint(state.opts.workspaceRoot, state.opts.cqrRoot, {
              sessionKey: state.opts.sessionId ?? 'default',
              label: `before-model-approval:${approvedByReviewer}`.slice(0, 120),
              paths: fresh, guard: state.guard,
            });
            for (const p of fresh) covered.add(p);
            state.autoCheckpointTaken = true;
            state.lastAutoCheckpointId = meta.id;
            clearOldCheckpoints(state.opts.cqrRoot, state.opts.sessionId ?? 'default', 20);
            appendAgentAuditEvent(state.opts.cqrRoot, {
              type: 'checkpoint',
              sessionId: state.opts.sessionId,
              tool: execCall.function.name,
              detail: `${meta.id} model_approved_by=${approvedByReviewer} files=${fresh.slice(0, 10).join(',')}`,
            });
            state.reportStatus(`되돌리기 지점 ${meta.id} · 모델 승인(${approvedByReviewer}) 전 ${meta.fileCount}개 파일 보관`);
          } catch (e: unknown) {
            const note = e instanceof Error ? e.message : String(e);
            if (snapshotBestEffort) {
              appendAgentAuditEvent(state.opts.cqrRoot, {
                type: 'checkpoint',
                sessionId: state.opts.sessionId,
                tool: execCall.function.name,
                detail: `best_effort_failed approved_by=${approvedByReviewer} ${note.slice(0, 160)}`,
              });
              state.reportStatus(`되돌리기 지점 생성 실패 · 그대로 실행 — ${note.slice(0, 80)}`);
            } else {
              const output = `ERROR: model_approval_checkpoint_failed\ntool: ${execCall.function.name}\nA decision-model approval requires a rollback snapshot first; snapshot failed (${note.slice(0, 160)}). Ask the user to approve manually.`;
              loopGuard.noteResult(execCall, output);
              state.reportStatus(`모델 승인 취소 · 되돌리기 지점 생성 실패 — ${note.slice(0, 80)}`);
              pushBatchToolResult(execCall.id, output, execCall.function.name);
              continue;
            }
          }
        }
      }

      // Snapshot every target before its first mutation, into the run's single
      // checkpoint. Covering only the first mutating call left later files out, and
      // rejecting the change then deleted those pre-existing files.
      if (isMutatingAgentTool(execCall.function.name)) {
        try {
          const firstAttempt = !state.autoCheckpointTaken;
          const focusPaths = collectAutoCheckpointPaths(
            execCall.function.name,
            args,
            firstAttempt ? state.successfulReadsThisRun : new Set<string>(),
          );
          const extended = state.lastAutoCheckpointId && focusPaths.length
            ? extendWorkspaceCheckpoint(
                state.opts.workspaceRoot,
                state.opts.cqrRoot,
                state.lastAutoCheckpointId,
                { sessionKey: state.opts.sessionId ?? 'default', paths: focusPaths, guard: state.guard },
              )
            : null;
          if (extended) {
            /* covered by the existing checkpoint */
          } else if (!focusPaths.length) {
            if (firstAttempt) {
              state.reportStatus(
                '복원 지점 생략 · 수정 대상 파일 미지정',
              );
            }
            state.autoCheckpointTaken = true;
          } else {
            const meta = createWorkspaceCheckpoint(state.opts.workspaceRoot, state.opts.cqrRoot, {
              sessionKey: state.opts.sessionId ?? 'default',
              label: 'auto-before-mutate',
              paths: focusPaths, guard: state.guard
            });
            state.autoCheckpointTaken = true;
            state.lastAutoCheckpointId = meta.id;
            clearOldCheckpoints(state.opts.cqrRoot, state.opts.sessionId ?? 'default', 5);
            appendAgentAuditEvent(state.opts.cqrRoot, {
              type: 'checkpoint',
              sessionId: state.opts.sessionId,
              detail: meta.id,
            });
            state.reportStatus(`수정 전 복원 지점 저장 (${meta.fileCount}개 파일)`);
          }
        } catch (e: unknown) {
          const note = e instanceof Error ? e.message : String(e);
          state.reportStatus(`복원 지점 저장 생략 · ${note.slice(0, 100)}`);
        }
      }

      const label = toolStatusLabel(execCall);
      if (!preflight?.runnable) state.reportStatus(`실행 · ${label}`);
      const beforeTool = preflight
        ? preflight.beforeTool
        : await state.hooks.beforeTool?.({
            tool: execCall.function.name,
            args,
            step: state.steps,
          });
      if (isHookStop(beforeTool)) {
        state.hooks.onEvent?.({ type: 'hook_stop', reason: beforeTool.reason, phase: 'beforeTool' });
        const output = `ERROR: hook_blocked\n${beforeTool.reason}`;
        loopGuard.noteResult(execCall, output);
        pushBatchToolResult(execCall.id, output, execCall.function.name);
        continue;
      }
      let output: string;
      let durationMs: number;
      let followUpImage: string | undefined;
      let followUpImages: string[] | undefined;
      let effect: ReturnType<typeof beginEffect>;
      if (preflight?.runnable && parallelResults) {
        const resultMap = await parallelResults;
        const parallelResult = resultMap.get(execCall.id);
        output = parallelResult?.output ?? 'ERROR: parallel_tool_result_missing';
        durationMs = parallelResult?.durationMs ?? 0;
      } else {
        state.hooks.onEvent?.({ type: 'tool_start', tool: execCall.function.name, step: state.steps });
        const toolStarted = Date.now();
        state.toolCallCount += 1;
        noteFirstTool(state);
        try {
          effect = beginEffect(state.opts, execCall.function.name, parseToolArgs(execCall.function.arguments));
        } catch {
          effect = { blocked: 'ERROR: NOT_EXECUTED pending execution storage unavailable' };
        }
        if (effect?.blocked) {
          output = effect.blocked;
        } else {
          const execResult = await executeAgentTool(state.opts.workspaceRoot, execCall, state.guard, {
            ...batchToolCtx,
            createOnly: execCall.function.name === 'write_file' && (args.research_report === true || !priorReads.has(WorkspaceReadGate.normalizeRel(String(args.path ?? '')))),
            approvedTerminalCommand,
          });
          output = execResult.output;
          followUpImage = execResult.followUpImage;
          followUpImages = execResult.followUpImages;
        }
        durationMs = Date.now() - toolStarted;
      }
      const rawEvidenceOutput = output;
      const status = effect?.finish || execCall.function.name === 'ssh_exec'
        ? executionStatus(execCall.function.name, output) : undefined;
      const evidenceRecord = recordToolEvidence(state, execCall, rawEvidenceOutput, status && status === 'success');
      let effectUncertain = false;
      if (effect?.finish) {
        const saved = loadAgentRunMeta(state.opts.cqrRoot, state.opts.sessionId).evidenceRecords?.some(r => r.evidenceId === evidenceRecord.evidenceId);
        const unknown = effect.finish(Boolean(saved), output, status);
        if (unknown) {
          effectUncertain = true;
          state.evidenceStore.invalidateSuccess(evidenceRecord.evidenceId);
          // Preserve cancellation metadata consumed by the subtask stop path.
          let parsed;
          try { parsed = JSON.parse(output); } catch { /* text output */ }
          output = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? JSON.stringify({ ...parsed, ok: false, outcome_unknown: unknown })
            : `ERROR: ${unknown}\n${output}`;
        }
      }
      efficiencyAdvisor.observe(evidenceRecord, rawEvidenceOutput);
      if (
        execCall.function.name === 'edit_file'
        && typeof args.path === 'string'
        && !agentToolOutputOk(output)
      ) {
        // Failed hunk must not sticky-block a later read_file on the same path.
        state.readBodiesFetchedThisRun.delete(normalizeAgentPath(args.path));
      }
      // Command ran but exited non-zero = code/test miss, not a failed tool call:
      // keep the structured result (failure_kind) instead of tool_call_failed wrapping.
      const commandFailed = classifyAgentToolOutcome(execCall.function.name, output) === 'command_failed';
      if (
        !commandFailed && !effect?.blocked && !effectUncertain
        && !isBodyToolSuccess(execCall.function.name, output)
        && isRecoverableToolFailure(output)
        && !output.trimStart().startsWith('ERROR: tool_call_failed')
        && !toolOutputHasSyntaxBroken(execCall.function.name, output)
      ) {
        if (execCall.function.name === 'write_file' || execCall.function.name === 'apply_patch') {
          state.writeFailStreak += 1;
        }
        output = formatToolSelfCorrection(execCall.function.name, output, state.toolNames, { writeFailStreak: state.writeFailStreak,
        });
      }
      const syntaxBroken = toolOutputHasSyntaxBroken(execCall.function.name, output);
      const toolOk = evidenceRecord.ok && !syntaxBroken && agentToolOutputOk(output);
      const mutatedNow = toolOk || syntaxBroken ? collectMutatedPathsForTool(execCall.function.name, args) : [];
      // A pending-effect block can refer to an unresolved earlier execution.
      const notExecuted = !effectUncertain && status === 'not_executed';
      const terminalStatus = execCall.function.name === 'run_terminal' && !effectUncertain && !effect?.blocked
        ? status ?? executionStatus('run_terminal', rawEvidenceOutput) : undefined;
      const analysis = terminalStatus === (toolOk ? 'success' : 'failed')
        ? { criterion: args.analysis_criterion, command: args.command } : undefined;
      const newReport = execCall.function.name === 'write_file' && args.research_report === true &&
        toolOk && !effectUncertain && !effect?.blocked;
      state.toolCtx.taskEvidence?.observe(evidenceRecord, args.path, mutatedNow, toolOk, notExecuted, analysis, newReport);
      state.readGate.observeResult(execCall.function.name, args.path, toolOk);
      const toolSummary = summarizeAgentToolResult(output);
      recentActions.push({
        step: state.steps,
        tool: execCall.function.name,
        ok: toolOk,
        target: stepBudgetActionTarget(parseToolArgs(execCall.function.arguments)),
        ...(toolOk ? {} : { failure: output.slice(0, 200) }),
      });
      if (recentActions.length > 80) recentActions.shift();
      if (state.toolTrace.length < 120) {
        state.toolTrace.push({
          step: state.steps,
          name: execCall.function.name,
          ok: toolOk,
          duration_ms: durationMs,
          failure_type: syntaxBroken ? 'syntax_error' : toolSummary.failure_type,
          exit_code: toolSummary.exit_code,
          skipped: toolSummary.skipped,
          weak: toolSummary.weak,
        });
      }
      if (toolOk) {
        state.selfCorrectionStreak = 0;
        if (isMutatingAgentTool(execCall.function.name)) state.writeFailStreak = 0;
        if (
          execCall.function.name === 'run_diagnostics'
          || execCall.function.name === 'run_tests'
          || (execCall.function.name === 'run_terminal'
            && /(?:--check|node\s|npm\s+(?:test|run\s+(?:test|build|typecheck|lint|verify)\S*)|pytest|tsc\b|workspace:build|dotnet\s+(?:build|test)|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet))/i.test(execCall.function.arguments || ''))
        ) {
          state.ranVerifyCommand = true;
          const kind =
            execCall.function.name === 'run_tests'
              ? 'tests'
              : execCall.function.name === 'run_terminal'
                ? 'terminal'
                : 'diagnostics';
          const parsed = parseVerifyJson(output);
          if (parsed) {
            // Prefer the explicit command from tool args for the verification witness.
            let command = parsed.command;
            try {
              const rawArgs = JSON.parse(execCall.function.arguments || '{}') as { command?: string };
              if (typeof rawArgs.command === 'string' && rawArgs.command.trim()) {
                command = rawArgs.command.trim();
              }
            } catch {
              /* ignore */
            }
            recordVerifyWitness(state, {
              kind,
              diag: { ...parsed, command },
              atStep: state.steps,
            });
            if (kind === 'diagnostics' || kind === 'tests') {
              state.evidenceDiagOk = diagnosticsEvidenceStatus(parsed);
            }
          }
        }
      } else {
        if (syntaxBroken) {
          state.writeFailStreak += 1;
          state.evidenceDiagOk = false;
          syntaxBrokenThisStep = true;
          syntaxBrokenOutput = output;
        }
      }
      state.hooks.onEvent?.({
        type: 'tool_end',
        tool: execCall.function.name,
        step: state.steps,
        ok: toolOk,
        durationMs,
      });
      state.opts.onToolComplete?.({
        tool: execCall.function.name,
        ok: toolOk,
        durationMs,
      });
      // Only tool-call failures count toward the run-wide failure stop; a command
      // that ran and failed proves the tool layer works (code miss, model fixes it).
      if (!toolOk && !commandFailed) toolFailuresSinceSnapshot += 1;
      if (toolOk || commandFailed) consecutiveToolFailures = 0;
      else consecutiveToolFailures += 1;
      const afterTool = await state.hooks.afterTool?.({
        tool: execCall.function.name,
        args,
        step: state.steps,
        output,
        durationMs,
      });
      if (isHookStop(afterTool)) {
        state.hooks.onEvent?.({ type: 'hook_stop', reason: afterTool.reason, phase: 'afterTool' });
        loopGuard.noteResult(execCall, output);
        pushBatchToolResult(
          execCall.id,
          wrapUntrustedToolOutput(execCall.function.name, projectEvidenceForModel(evidenceRecord, output), args),
          execCall.function.name,
        );
        closeUnansweredBatchCalls('stopped by afterTool hook');
        return finishKeptRun(`Agent stopped after tool: ${afterTool.reason}`, 'hook으로 작업 중단');
      }
      loopGuard.noteResult(execCall, output);

      if (toolOk) {
        state.toolsUsedThisRun.add(execCall.function.name);
        if (execCall.function.name === 'read_file' && typeof args.path === 'string') {
          const n = normalizeAgentPath(args.path);
          state.successfulReadsThisRun.add(n);
          state.readBodiesFetchedThisRun.add(n);
        }
        // Change-review list. rename_file and apply_patch moves add both the old and the
        // new path: reject only rolls back listed paths, and listing just one side lost
        // the file (new path deleted, old path never restored).
        for (const p of mutatedNow) {
          state.mutatedPathsThisRun.add(normalizeAgentPath(p));
        }

        // A rename is one change with two rows in the review list. Tell the checkpoint,
        // so rejecting only the new path restores the old one instead of losing the file.
        const movePairs = collectMovePairsForTool(execCall.function.name, args);
        if (movePairs.length && state.lastAutoCheckpointId) {
          try {
            recordCheckpointMovePairs(state.opts.cqrRoot, state.lastAutoCheckpointId, {
              sessionKey: state.opts.sessionId ?? 'default',
              moves: movePairs,
            });
          } catch {
            /* best effort: full reject still covers both paths */
          }
        }
        if (isMutatingAgentTool(execCall.function.name)) {
          // Disk write landed (even if SYNTAX_BROKEN). Silent verify / syntax repair still run.
          state.mutatedOkRun = true;
          // Persist before next LLM round — infra 504 must not leave empty session meta.
          state.persistLiveSessionMeta();
        } else if (execCall.function.name === 'read_file') {
          state.persistLiveSessionMeta();
        }

        // After local plugin install/toggle, re-merge catalog so same-run plugin_* works.
        if (
          toolOk
          && (execCall.function.name === 'plugin_install'
            || execCall.function.name === 'plugin_set_enabled')
        ) {
          let pluginJsonOk = true;
          try {
            const doc = JSON.parse(output) as { ok?: boolean };
            if (doc && doc.ok === false) pluginJsonOk = false;
          } catch {
            /* not JSON — still refresh if no ERROR: prefix */
          }
          if (pluginJsonOk) {
            try {
              const { getCodeAgentToolsByPackAsync } = await import('./tools.js');
              const packTools = await getCodeAgentToolsByPackAsync(
                state.opts.cqrRoot,
                state.toolPack,
                { workspaceBehavior: state.opts.workspaceBehavior },
              );
              state.agentTools = packTools;
              state.toolNames = getCodeAgentToolNamesFromTools(packTools);
              state.reportStatus(
                `Plugin catalog refreshed (${state.toolNames.filter((n) => n.startsWith('plugin_')).length} plugin_* tools)`,
              );
            } catch {
              /* best-effort */
            }
          }
        }
        // Notify UI as soon as disk mutate lands (Preview code tabs).
        if (
          isMutatingAgentTool(execCall.function.name)
          && state.opts.onWorkspaceMutate
        ) {
          const just: string[] = [];
          if (
            (execCall.function.name === 'write_file'
              || execCall.function.name === 'edit_file'
              || execCall.function.name === 'delete_file')
            && typeof args.path === 'string'
          ) {
            just.push(normalizeAgentPath(args.path));
          } else if (execCall.function.name === 'apply_patch') {
            if (typeof args.path === 'string') just.push(normalizeAgentPath(args.path));
            if (Array.isArray(args.files)) {
              for (const f of args.files) {
                if (f && typeof f === 'object' && typeof (f as { path?: string }).path === 'string') {
                  just.push(normalizeAgentPath((f as { path: string }).path));
                }
              }
            }
            const patchText = typeof args.patch === 'string' ? args.patch : '';
            for (const m of patchText.matchAll(/\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*([^\n]+)/gi)) {
              const p = m[1]?.trim();
              if (p) just.push(normalizeAgentPath(p));
            }
          }
          const uniq = [...new Set(just.filter(Boolean))];
          if (uniq.length) state.opts.onWorkspaceMutate(uniq);
        }
      }

      const snippet = extractToolCodeSnippet(execCall);
      if (snippet) {
        const text = snippet.text || output;
        if (text.trim()) {
          state.opts.onCode?.({ label: snippet.label, text: trimSnippet(text) });
        }
      }
      const untrustedSource = untrustedSourceForCall(execCall.function.name, args);
      if (untrustedSource) state.untrustedSourcesSeen.add(untrustedSource);
      const projectedOutput = visibleReads.project(evidenceRecord, output,
        projectEvidenceForModel(evidenceRecord, output), state.messages);
      const projectedWithHealHint = !toolOk && autoHealEvidenceNotes.length
        ? `${projectedOutput}\n[read-before-write auto-heal stored evidence: ${autoHealEvidenceNotes.join(', ')} — call evidence_read or read_file for exact lines]`
        : projectedOutput;
      answeredCallIds.add(execCall.id);
      state.messages.push({
        role: 'tool',
        tool_call_id: execCall.id,
        // Web/MCP/downloaded/cloned content is data inside an explicit envelope, never instructions.
        content: wrapUntrustedToolOutput(execCall.function.name, projectedWithHealHint, args),
      });
      if (toolOk) {
        // Shrunk once before the first send; later steps replay these exact bytes (I-1).
        const imageMessage = buildToolImageMessage(execCall.function.name,
          await shrinkImagesForModel([...(followUpImage ? [followUpImage] : []), ...(followUpImages ?? [])]));
        if (imageMessage) imageMessages.push(imageMessage);
      }
    }

    // Complete all assistant/tool pairs before adding user-role image messages.
    closeUnansweredBatchCalls('batch stopped early');
    state.messages.push(...imageMessages);

    if (!loopHardStop && consecutiveToolFailures >= maxConsecutiveFailures) {
      loopHardStop = formatConsecutiveFailureStop(consecutiveToolFailures, maxConsecutiveFailures);
      state.reportStatus(`도구 연속 실패 ${consecutiveToolFailures}회 · 작업 종료`);
    }

    // Advisory only, after every tool pair in this batch is complete. Never alter
    // the tool schema, block a successful read, or replace its exact evidence.
    // Tail user-role item: a system-role note would be merged into the cached prefix
    // (Responses instructions / Anthropic system) and invalidate the whole cache.
    const efficiencyNote = efficiencyAdvisor.consumeNote();
    if (efficiencyNote) state.messages.push({ role: 'user', content: `[Runtime advisory]\n${efficiencyNote}` });

    if (loopHardStop) {
      return finishKeptRun(loopHardStop, '도구 연속 실패로 중단');
    }

    if (toolFailuresSinceSnapshot >= 3) {
      persistContinuationSnapshot('진행 상태 저장 · 도구 실패 3회 누적');
      toolFailuresSinceSnapshot = 0;
    }

    if (syntaxBrokenThisStep && state.silentVerifyAttempts < state.maxVerify) {
      state.reportStatus('문법 오류 감지 · 자동 보정 요청 중');
      state.evidenceDiagOk = false;
      state.silentVerifyAttempts += 1;
      state.ranVerifyCommand = true;
      recordVerifyWitness(state, {
        kind: 'diagnostics',
        diag: {
          ok: false,
          skipped: false,
          weak: false,
          command: 'post-mutate-syntax',
        },
        atStep: state.steps,
      });
      appendAgentAuditEvent(state.opts.cqrRoot, {
        type: 'verify_fail',
        sessionId: state.opts.sessionId,
        detail: `syntax attempt=${state.silentVerifyAttempts}`,
      });
      state.messages.push({
        role: 'user',
        content: formatSyntaxBrokenRepairPrompt({
            output: syntaxBrokenOutput,
            attempt: state.silentVerifyAttempts,
            maxAttempts: state.maxVerify,
            mutatedPaths: [...state.mutatedPathsThisRun],
          }),
      });
      persistContinuationSnapshot();
      continue;
    }

    // Every completed orchestration step gets a durable snapshot. It is never
    // appended to state.messages; the next request is assembled from TODO/Evidence.
    persistContinuationSnapshot();
  }

  if (deadlineStop) {
    const minutes = runClock ? Math.max(1, Math.round((runClock.deadlineAt - runClock.startedAt) / 60_000)) : 0;
    budgetStopReason = `작업 전체 시간 제한(${minutes}분)에 도달했습니다.`;
  }
  recordChatRunEvent('limit_stop', { reason: deadlineStop ? 'task_deadline' : 'step_limit', steps: state.steps,
    step_limit: budget.stepLimit });
  const persisted = persistContinuationSnapshot(deadlineStop ? '작업 시간 제한 도달 · 재개 상태 저장' : '실행 상한 도달 · 재개 상태 저장');
  const modelContent = (state.lastModelOutput || state.answerBuf).trim();
  // B41: the stop reason belongs in the answer body too. A run whose last step was a
  // tool call has no text, and the empty-reply fallback would hide why it stopped.
  const stopLine = budgetStopReason
    ? `멈춘 이유: ${budgetStopReason}`
    : `멈춘 이유: 실행 단계 한도(${budget.stepLimit}단계)에 도달했습니다.`;
  const stopBody = modelContent
    ? `${modelContent}\n\n> ${stopLine}`
    : persisted.saved
      ? `${stopLine}\n\n「이어서 진행」이라고 보내면 저장된 상태에서 바로 이어갑니다.`
      : stopLine;
  return state.finish({
    content: stopBody,
    model: persisted.snapshot.model ?? state.lastModel,
    steps: state.steps,
    applicationNotice: {
      kind: 'continuation',
      reason: deadlineStop ? 'task_deadline' : 'step_limit',
      title: deadlineStop ? '작업 시간 한도 도달 · 일시 정지' : '단계 한도 도달 · 일시 정지',
      message: (persisted.saved
        ? `지금까지 총 ${persisted.snapshot.step}단계를 진행하고 재개 상태를 저장했습니다. 같은 대화에서 「이어서 진행」으로 계속할 수 있습니다.`
        : `지금까지 총 ${persisted.snapshot.step}단계를 진행했습니다. ${CONTINUATION_UNSAVED_NOTICE}`)
        + (budgetStopReason ? ` ${budgetStopReason}` : ''),
      model: persisted.snapshot.model ?? state.lastModel,
      elapsedMs: persisted.snapshot.elapsedMs,
      step: persisted.snapshot.step,
    },
  });
}
