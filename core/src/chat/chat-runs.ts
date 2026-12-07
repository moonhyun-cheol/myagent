import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { beginActiveWork, endActiveWork } from '../system/active-work-registry.js';
import { withLlmUsageContext } from '../providers/llm-usage-log.js';
import { RUN_LIMITS } from '../runtime/limits-ledger.js';

export type ChatRunState = 'running' | 'cancelling' | 'stopped' | 'completed' | 'failed';
export interface ChatRun {
  sessionId: string;
  runId: string;
  state: ChatRunState;
  controller: AbortController;
  partial: string;
  updatedAt: number;
  /** Storage hooks installed only after the user message commits. */
  checkpoint?: (force?: boolean) => void;
  finalizePersistence?: () => void;
  /** When the user requested cancellation (ms epoch). */
  cancelRequestedAt?: number;
  /** Tools currently executing inside this run (parallel calls allowed). */
  activeTools?: Map<number, { name: string; startedAt: number }>;
  diagnostics?: ChatRunDiagnostics;
  diagnosticStart?: number;
  /** Whole-run clock. Recorded only (redesign step 3); no decision reads it yet. */
  clock?: RunClock;
}

export type RunClockRetryKind = 'infra' | 'autoResume' | 'sameStep' | 'provider';
/**
 * One clock per ChatRun: it survives infra retries, auto-resume and same-step retries
 * inside this run (unlike the step loop's per-attempt counters). A user 「이어서」 is a
 * new ChatRun; what the snapshot carried in is kept separately in `carried`.
 */
export interface RunClock {
  readonly startedAt: number;
  /** startedAt + RUN_LIMITS.taskDeadlineMs. Not enforced until redesign step 5. */
  readonly deadlineAt: number;
  steps: number;
  retries: Record<RunClockRetryKind, number>;
  carried?: { steps: number; elapsed_ms: number };
}

export interface RunClockSnapshot {
  elapsed_ms: number;
  deadline_ms: number;
  remaining_ms: number;
  steps: number;
  retries: Record<RunClockRetryKind, number>;
  carried?: { steps: number; elapsed_ms: number };
}

export function createRunClock(now = Date.now(), deadlineMs = RUN_LIMITS.taskDeadlineMs): RunClock {
  return { startedAt: now, deadlineAt: now + deadlineMs, steps: 0,
    retries: { infra: 0, autoResume: 0, sameStep: 0, provider: 0 } };
}

export function noteRunClockStep(run = context.getStore()): void {
  if (run?.clock) run.clock.steps += 1;
}

export function noteRunClockRetry(kind: RunClockRetryKind, run = context.getStore()): void {
  if (run?.clock) run.clock.retries[kind] += 1;
}

/** First snapshot seen by this run wins; later attempts' prior counts include this run. */
export function noteRunClockCarried(steps: number, elapsedMs: number, run = context.getStore()): void {
  if (!run?.clock || run.clock.carried || (steps <= 0 && elapsedMs <= 0)) return;
  run.clock.carried = { steps: Math.max(0, steps), elapsed_ms: Math.max(0, Math.round(elapsedMs)) };
}

export function runClockSnapshot(clock: RunClock, now = Date.now()): RunClockSnapshot {
  const elapsed = Math.max(0, now - clock.startedAt);
  return {
    elapsed_ms: elapsed,
    deadline_ms: clock.deadlineAt - clock.startedAt,
    remaining_ms: clock.deadlineAt - now,
    steps: clock.steps,
    retries: { ...clock.retries },
    ...(clock.carried ? { carried: { ...clock.carried } } : {}),
  };
}

type Phase = 'attempt' | 'step' | 'model' | 'budget-review' | 'resume' | 'provider-retry' | 'tool';
type Timing = { phase: Phase; at_ms: number; elapsed_ms?: number; step?: number; attempt?: number;
  auto_resume?: number; kind?: 'initial' | 'infra-retry' | 'same-step-retry' | 'snapshot' | 'model-directed' | 'time' | 'steps' };

/** Bounded, payload-free observations; never used to make a runtime decision. */
class ChatRunDiagnostics {
  readonly timings: Timing[] = [];
  omitted = 0;
  cleanup?: { elapsed_ms: number; outcome: 'returned' | 'threw' };
  cancellationAt?: number;
  outcome?: 'answer' | 'continuation' | 'agent-failure' | 'refused' | 'stopped';
  endStep?: () => void;

  constructor(readonly started: number) {}

  elapsed(since = this.started): number { return Math.round((performance.now() - since) * 1000) / 1000; }

  mark(phase: Phase, fields?: Omit<Timing, 'phase' | 'at_ms' | 'elapsed_ms'>): Timing | undefined {
    if (this.timings.length >= 512) { this.omitted++; return; }
    const row = { phase, at_ms: this.elapsed(), ...fields };
    this.timings.push(row);
    return row;
  }

  span(phase: Phase, fields?: Parameters<ChatRunDiagnostics['mark']>[1]): (() => void) | undefined {
    const start = performance.now();
    const row = this.mark(phase, fields);
    return row && (() => { row.elapsed_ms ??= this.elapsed(start); });
  }

  closeStep(): void {
    this.endStep?.();
    this.endStep = undefined;
  }
}

/** Only the streaming Workspace Agent opts into this run's pre-enabled observation. */
export function startChatRunDiagnostics(run = context.getStore()): ChatRunDiagnostics | undefined {
  if (!run || run.diagnosticStart === undefined || !chatRunCanPublish(run)) return;
  return run.diagnostics ??= new ChatRunDiagnostics(run.diagnosticStart);
}

function emitChatRunDiagnostics(run: ChatRun): void {
  const diagnostic = run.diagnostics;
  // The registry retains terminal IDs indefinitely. Drop the samples and disarm before logging.
  delete run.diagnosticStart;
  delete run.diagnostics;
  if (!diagnostic) return;
  diagnostic.closeStep();
  try {
    console.info('[chat-run-diagnostic] ' + JSON.stringify({
      runId: run.runId,
      state: run.state,
      outcome: diagnostic.outcome,
      elapsed_ms: diagnostic.elapsed(),
      cleanup: diagnostic.cleanup,
      cancelling_ms: diagnostic.cancellationAt === undefined ? undefined : diagnostic.elapsed(diagnostic.cancellationAt),
      clock: run.clock ? runClockSnapshot(run.clock) : undefined,
      timings: diagnostic.timings,
      omitted: diagnostic.omitted || undefined,
    }));
  } catch { /* diagnostic output cannot change the result of a turn */ }
}

export interface ChatRunStopDetail {
  cancelling_ms?: number;
  active_tools: { name: string; elapsed_ms: number }[];
}

let toolSeq = 0;
/** Record that a tool started inside the current run; call the returned fn when it ends. */
export function trackChatRunTool(name: string, run = context.getStore()): () => void {
  if (!run) return () => {};
  const id = ++toolSeq;
  (run.activeTools ??= new Map()).set(id, { name, startedAt: Date.now() });
  const end = run.diagnostics?.span('tool');
  return () => { run.activeTools?.delete(id); end?.(); };
}

/** Read-only progress for a stop request: what is still running and for how long. */
export function chatRunStopDetail(sessionId: string, runId: string, now = Date.now()): ChatRunStopDetail {
  const run = runs.get(key(sessionId, runId));
  if (!run || run.state !== 'cancelling') return { active_tools: [] };
  return {
    ...(run.cancelRequestedAt ? { cancelling_ms: Math.max(0, now - run.cancelRequestedAt) } : {}),
    active_tools: [...(run.activeTools?.values() ?? [])].map((tool) => ({
      name: tool.name, elapsed_ms: Math.max(0, now - tool.startedAt),
    })),
  };
}

const context = new AsyncLocalStorage<ChatRun>();
const active = new Map<string, ChatRun>();
const runs = new Map<string, ChatRun>();
const key = (sessionId: string, runId: string) => JSON.stringify([sessionId, runId]);
const workKey = (sessionId: string) => `chat:${sessionId}`;
export const validChatRunId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);

export interface ActiveChatRunInfo {
  run_id: string;
  /** running = 작업 중, stopping = 중지 요청 후 마무리 중 */
  state: 'running' | 'stopping';
  cancelling_ms?: number;
  active_tools: { name: string; elapsed_ms: number }[];
}

/** Read-only view of the run that currently holds this session's admission lock. */
export function activeChatRunInfo(sessionId: string, now = Date.now()): ActiveChatRunInfo | null {
  const run = active.get(sessionId);
  if (!run) return null;
  return {
    run_id: run.runId,
    state: run.state === 'cancelling' ? 'stopping' : 'running',
    ...(run.cancelRequestedAt ? { cancelling_ms: Math.max(0, now - run.cancelRequestedAt) } : {}),
    active_tools: [...(run.activeTools?.values() ?? [])].map((tool) => ({
      name: tool.name, elapsed_ms: Math.max(0, now - tool.startedAt),
    })),
  };
}

/** True while any chat/agent turn is in flight (update idle gate: session alive). */
export function hasActiveChatRuns(): boolean {
  return active.size > 0;
}

export function listActiveChatSessionIds(): string[] {
  return [...active.keys()];
}

export class ChatRunConflict extends Error {
  constructor(public readonly code: string) { super(code); }
}

// Retain terminal IDs (including cancel-before-start tombstones) for the process
// lifetime: forgetting a cancelled ID could admit an arbitrarily delayed POST.
// Refuse new IDs at capacity instead of silently reviving old work.
function reserve(run: ChatRun): void {
  if (runs.size >= 100_000) throw new ChatRunConflict('CHAT_RUN_CAPACITY');
  runs.set(key(run.sessionId, run.runId), run);
}

export function currentChatRun(): ChatRun | undefined { return context.getStore(); }
export function chatRunCanPublish(run = context.getStore()): boolean {
  return !run || (run.state === 'running' && !run.controller.signal.aborted && active.get(run.sessionId) === run);
}
export function assertChatRunWritable(sessionId?: string): void {
  const run = context.getStore();
  if (run && ((!chatRunCanPublish(run)) || (sessionId !== undefined && run.sessionId !== sessionId))) {
    throw new DOMException('Chat run stopped or superseded', 'AbortError');
  }
}

export function beginChatRun(sessionId: string, runId: string, signal?: AbortSignal): ChatRun {
  if (!validChatRunId(runId)) throw new ChatRunConflict('INVALID_RUN_ID');
  if (runs.has(key(sessionId, runId))) throw new ChatRunConflict('CHAT_RUN_ALREADY_USED');
  if (active.has(sessionId)) throw new ChatRunConflict('CHAT_RUN_BUSY');
  const now = Date.now();
  const run: ChatRun = { sessionId, runId, state: 'running', controller: new AbortController(), partial: '', updatedAt: now,
    clock: createRunClock(now) };
  if (process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS === '1') run.diagnosticStart = performance.now();
  reserve(run);
  active.set(sessionId, run);
  beginActiveWork(workKey(sessionId), `chat run ${runId}`);
  if (signal?.aborted) cancelChatRun(sessionId, runId);
  return run;
}

export function cancelChatRun(sessionId: string, runId: string): ChatRunState {
  if (!validChatRunId(runId)) throw new ChatRunConflict('INVALID_RUN_ID');
  let run = runs.get(key(sessionId, runId));
  if (!run) {
    // Cancellation may overtake the stream request. Never cancel by session only.
    run = { sessionId, runId, state: 'stopped', controller: new AbortController(), partial: '', updatedAt: Date.now() };
    run.controller.abort();
    reserve(run);
  } else if (run.state === 'running') {
    run.state = 'cancelling';
    run.updatedAt = Date.now();
    run.cancelRequestedAt = run.updatedAt;
    if (run.diagnostics) run.diagnostics.cancellationAt = performance.now();
    run.controller.abort();
  }
  return run.state;
}

export async function executeChatRun<T>(
  run: ChatRun,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
  onStopped: (run: ChatRun) => void,
): Promise<T | undefined> {
  const abort = () => { cancelChatRun(run.sessionId, run.runId); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let failed = false;
  try {
    // Usage log: every AI call made while answering this question (agent steps, plain chat, images,
    // videos, approval reviews, embeddings) carries the same turn id as the stored messages' run_id.
    return await context.run(run, () => withLlmUsageContext({ sessionId: run.sessionId, turnId: run.runId, turnLink: {} }, async () => {
      assertChatRunWritable(run.sessionId);
      return work(run.controller.signal);
    }));
  } catch (error) {
    if (!run.controller.signal.aborted) { failed = true; throw error; }
    return undefined;
  } finally {
    signal?.removeEventListener('abort', abort);
    // Keep admission locked until execution AND stopped-record persistence finish.
    // This callback is deliberately outside the cancelled async context.
    const cleanupStart = run.diagnostics && (run.finalizePersistence || run.controller.signal.aborted)
      ? performance.now() : undefined;
    let cleanupThrew = false;
    try {
      try {
        if (run.controller.signal.aborted) onStopped(run);
      } finally { run.finalizePersistence?.(); }
    } catch (error) {
      cleanupThrew = true;
      failed = true;
      throw error;
    } finally {
      // A disk error must propagate, but must not permanently lock chat admission.
      run.state = run.controller.signal.aborted ? 'stopped' : failed ? 'failed' : 'completed';
      run.updatedAt = Date.now();
      run.partial = '';
      delete run.checkpoint;
      delete run.finalizePersistence;
      run.activeTools?.clear();
      if (active.get(run.sessionId) === run) {
        active.delete(run.sessionId);
        endActiveWork(workKey(run.sessionId));
      }
      if (run.diagnostics && cleanupStart !== undefined) {
        run.diagnostics.cleanup = { elapsed_ms: run.diagnostics.elapsed(cleanupStart), outcome: cleanupThrew ? 'threw' : 'returned' };
      }
      emitChatRunDiagnostics(run);
    }
  }
}
