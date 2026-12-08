import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ChatHandleHooks } from '../chat/chat-orchestrator.js';
import {
  activeChatRunInfo,
  beginChatRun,
  cancelChatRun,
  ChatRunConflict,
  executeChatRun,
  type ChatRun,
  type ChatRunStopReason,
} from '../chat/chat-runs.js';
import type { ChatRequest, ChatResponse } from '../router/types.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { SchedulerExecutor } from './personal-scheduler-runtime.js';
import { buildSchedulerTraceEntries, type SchedulerTraceEntry } from './run-trace.js';
import type { SchedulerDecisionHooks } from './scheduler-decision-hooks.js';
import type { SchedulerExecutionResult } from './types.js';

/** Temporary chat session of one scheduled run (deleted after its trace is written). */
export const schedulerSessionId = (runId: string): string => `automation-${runId}`;

export interface SchedulerChatExecutorDeps {
  handle(req: ChatRequest, sessionId: string, hooks: ChatHandleHooks): Promise<ChatResponse>;
  sessionStore: Pick<SessionStore, 'ensure' | 'setScopeSettings' | 'load' | 'delete' | 'finalizeStoppedRun'>;
  /** Approval / step-budget decisions for an unattended run; `signal` is the run's stop signal. */
  createHooks(input: { sessionId: string; instruction: string; signal: AbortSignal }): SchedulerDecisionHooks;
  writeRunTrace(runId: string, entries: SchedulerTraceEntry[]): void;
}

/** Feed/result text of a scheduled run that was stopped instead of finishing. */
export function schedulerStoppedMessage(reason: ChatRunStopReason | undefined, deadlineMs?: number): string {
  if (reason === 'deadline') {
    const minutes = Math.max(1, Math.round((deadlineMs ?? 0) / 60_000));
    return `작업 시간 제한(${minutes}분)을 넘겨 예약 실행을 중지했습니다. 다음 예약 시각에는 평소대로 실행됩니다.`;
  }
  if (reason === 'shutdown') return 'MY Agent를 종료해 실행 중이던 예약 작업을 중지했습니다.';
  return '실행 중에 사용자가 예약 작업을 중지했습니다.';
}

/**
 * Stop a scheduled run that is already executing, like the chat stop button. Returns false
 * when no such run is in flight (queued runs are cancelled by the scheduler store instead).
 */
export function stopRunningSchedulerRun(runId: string): boolean {
  const sessionId = schedulerSessionId(runId);
  const info = activeChatRunInfo(sessionId);
  if (!info || info.run_id !== runId) return false;
  cancelChatRun(sessionId, runId, 'user');
  return true;
}

/**
 * Scheduled runs go through the run manager (redesign step 6): one ChatRun (kind=automation)
 * per run, so the whole-task deadline, the continuous step budget, the stop button and app exit
 * (stop-all) apply exactly as for a chat turn.
 */
export function createSchedulerChatExecutor(deps: SchedulerChatExecutorDeps): SchedulerExecutor {
  return async (task, run) => {
    const sessionId = schedulerSessionId(run.id);
    const startedAt = Date.now();
    let runError: string | undefined;
    const workspaceEntries: SchedulerTraceEntry[] = [];
    let hooks: SchedulerDecisionHooks | undefined;
    let chatRun: ChatRun;
    try {
      chatRun = beginChatRun(sessionId, run.id, undefined, { kind: 'automation' });
    } catch (error) {
      if (error instanceof ChatRunConflict) throw new Error(`예약 실행을 시작할 수 없습니다 (${error.code}).`);
      throw error;
    }
    try {
      const response = await executeChatRun(chatRun, undefined, async (signal) => {
        hooks = deps.createHooks({ sessionId, instruction: task.instruction, signal });
        // Workspace binding: without roots the temporary chat has no file tools and runs on
        // the web tool pack only (browser, web download, scheduler, task history).
        // A vanished folder fails the run explicitly.
        const boundRoots = task.workspace_roots ?? [];
        if (boundRoots.length) {
          const present = boundRoots.filter((root) => existsSync(root));
          const missing = boundRoots.filter((root) => !existsSync(root));
          workspaceEntries.push({
            type: 'workspace',
            at: new Date().toISOString(),
            roots: present,
            ...(missing.length ? { missing } : {}),
          });
          if (!present.length) {
            throw new Error(`예약 작업에 연결된 작업 폴더를 찾을 수 없습니다: ${missing.join(', ')}`);
          }
          deps.sessionStore.ensure(sessionId);
          deps.sessionStore.setScopeSettings(sessionId, { allowed_paths: present });
        }
        return deps.handle({
          message: task.instruction,
          attachments: [],
          execution_context: 'background',
        }, sessionId, {
          onToolApproval: hooks.onToolApproval,
          onStepBudgetExhausted: hooks.onStepBudgetExhausted,
          signal,
        });
      }, (stopped) => deps.sessionStore.finalizeStoppedRun(stopped));

      if (response === undefined) {
        // Stopped (user, deadline or app exit): a warning outcome with the reason, not a failure.
        const clock = chatRun.clock;
        return {
          status: 'cancelled',
          content: schedulerStoppedMessage(chatRun.stopReason, clock ? clock.deadlineAt - clock.startedAt : undefined),
          attachments: [],
        } satisfies SchedulerExecutionResult;
      }
      const feedAttachments = [
        ...(response.mutatedPaths ?? []).map((filePath) => ({
          name: path.basename(filePath),
          path: filePath,
        })),
        ...(response.images ?? []).map((image, index) => ({
          name: `image-${index + 1}`,
          path: image.url,
        })),
        ...(response.browserHandoff ? [{
          name: response.browserHandoff.title || '백그라운드 브라우저',
          mime: 'application/x-my-agent-browser-handoff',
          browser_url: response.browserHandoff.url,
        }] : []),
      ];
      // Scheduler outcomes are based on the trusted runtime result, not answer wording.
      const notice = response.applicationNotice;
      if (notice?.kind === 'failure' || response.model === 'filter/inlet' || response.model === 'policy/no-workspace') {
        throw new Error(response.content || notice?.message || '예약 실행에 실패했습니다.');
      }
      return {
        status: notice?.kind === 'continuation' ? 'cancelled' : 'succeeded',
        content: response.content,
        attachments: feedAttachments,
      } satisfies SchedulerExecutionResult;
    } catch (error) {
      runError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      // 임시 대화를 지우기 전에 중간 과정(메시지·도구 호출)을 trace.jsonl로 보존한다.
      try {
        const finishedAt = Date.now();
        const entries: SchedulerTraceEntry[] = [
          { type: 'run', event: 'start', at: new Date(startedAt).toISOString() },
          ...workspaceEntries,
          ...buildSchedulerTraceEntries(deps.sessionStore.load(sessionId)?.messages),
          ...(hooks?.decisions ?? []).map((row) => ({ type: 'decision' as const, ...row })),
          {
            type: 'run',
            event: 'end',
            at: new Date(finishedAt).toISOString(),
            ok: runError === undefined,
            ...(runError !== undefined ? { error: runError } : {}),
            ...(chatRun.stopReason ? { stop_reason: chatRun.stopReason } : {}),
            duration_ms: finishedAt - startedAt,
          },
        ];
        deps.writeRunTrace(run.id, entries);
      } catch {
        /* trace 기록 실패가 실행 결과 기록을 막지 않는다 */
      }
      deps.sessionStore.delete(sessionId);
    }
  };
}
