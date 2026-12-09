import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { beginActiveWork, endActiveWork } from '../system/active-work-registry.js';
import { withLlmUsageContext } from '../providers/llm-usage-log.js';
import { SESSION_LIMITS, taskDeadline, taskDeadlineGrace } from '../runtime/limits-ledger.js';

export type ChatRunState = 'running' | 'cancelling' | 'stopped' | 'completed' | 'failed';
/**
 * What the turn produced, separate from how the run ended: an agent failure or a refusal is
 * answered inside a run that still completes normally.
 */
export type ChatRunResult = 'answer' | 'continuation' | 'agent-failure' | 'refused' | 'stopped';
/** Payload-free run ledger events (N3). Data holds names, counts, reasons and times only. */
export type RunLedgerEventType = 'tool_start' | 'tool_end' | 'cancel' | 'retry' | 'approval' | 'budget' | 'limit_stop' | 'policy'
  /** N6: per-section size of one model request / a prompt fragment cut at its limit. */
  | 'prompt' | 'prompt_cut'
  /** N7: the screen's stream connection closed while the run kept going. */
  | 'stream';

/**
 * Durable run ledger (N3): one start row, append-only events, exactly one end row per run.
 * The session store implements it; the API server installs it at start. A write error is
 * logged once and never changes the run.
 */
export interface RunLedgerSink {
  startRun(row: { session_id: string; run_id: string; kind: string; started_at: string }): void;
  appendEvent(row: { session_id: string; run_id: string; seq: number; at: string; type: string; data?: Record<string, unknown> }): void;
  endRun(row: { session_id: string; run_id: string; ended_at: string; state: string; stop_reason?: string; result?: string;
    body?: Record<string, unknown> }): void;
}
let ledgerSink: RunLedgerSink | null = null;
let ledgerWarned = false;

export function setRunLedgerSink(sink: RunLedgerSink | null): void {
  ledgerSink = sink;
}

function ledgerWrite(write: (sink: RunLedgerSink) => void): void {
  const sink = ledgerSink;
  if (!sink) return;
  try { write(sink); } catch (error) {
    if (ledgerWarned) return;
    ledgerWarned = true;
    try { console.warn(`[run-ledger] write failed (further errors suppressed): ${error instanceof Error ? error.message : String(error)}`); }
    catch { /* logging cannot change a run */ }
  }
}
/** Why a run was stopped: the user's stop button, the whole-task deadline, or app exit. */
export type ChatRunStopReason = 'user' | 'deadline' | 'shutdown';
/** Who started the run: a chat turn, a scheduled task, or another HTTP API path. */
export type ChatRunKind = 'chat' | 'automation' | 'api';
export interface ChatRun {
  sessionId: string;
  runId: string;
  kind?: ChatRunKind;
  state: ChatRunState;
  controller: AbortController;
  partial: string;
  updatedAt: number;
  /** Storage hooks installed only after the user message commits. */
  checkpoint?: (force?: boolean) => void;
  finalizePersistence?: () => void;
  /** When the user requested cancellation (ms epoch). */
  cancelRequestedAt?: number;
  /** First cancellation reason wins. */
  stopReason?: ChatRunStopReason;
  /** Resolves after execution, stopped-record persistence and admission release. */
  settled?: Promise<void>;
  settle?: () => void;
  /** Tools currently executing inside this run (parallel calls allowed). */
  activeTools?: Map<number, { name: string; startedAt: number }>;
  diagnostics?: ChatRunDiagnostics;
  diagnosticStart?: number;
  /** Whole-run clock (redesign step 3); step 5 enforces its deadline and keeps the step budget on it. */
  clock?: RunClock;
  /** Run ledger counters; present only for runs admitted by beginChatRun. */
  ledger?: { seq: number; dropped: number; droppedByType: Partial<Record<RunLedgerEventType, number>> };
  result?: ChatRunResult;
  /** Short error of a failed run (name + message, bounded). */
  error?: string;
  /** N7: last progress line sent to the screen, for a view that reopens mid-run. */
  lastStatus?: string;
  /** N7: approval card the run waits on (sent as `tool_approval`), for a reopened view. */
  pendingApproval?: PendingRunApproval;
}

/** The card fields a reopened view needs to ask the same question (no tool arguments beyond the preview). */
export interface PendingRunApproval {
  id: string;
  tool: string;
  summary: string;
  kind?: string;
  danger?: boolean;
  access?: string;
  targets?: string[];
  expires?: string;
  budget_trigger?: string;
  session_title?: string;
  timeout_ms?: number;
  /** ms epoch when the server stops waiting. */
  expires_at: number;
}

export type RunClockRetryKind = 'infra' | 'autoResume' | 'sameStep' | 'provider';
/** Step budget of one ChatRun, shared by every attempt (infra retry, auto-resume) of that run. */
export interface RunStepBudget {
  stepLimit: number;
  extensions: number;
  autoGrants: number;
  /** Next wall-time review, measured from RunClock.startedAt. */
  nextTimeCheckMs: number;
}
/**
 * One clock per ChatRun: it survives infra retries, auto-resume and same-step retries
 * inside this run. A user 「이어서」 is a new ChatRun with a fresh deadline and budget;
 * what the snapshot carried in is kept separately in `carried`.
 */
export interface RunClock {
  readonly startedAt: number;
  /** startedAt + task deadline: the step loop stops at the next step boundary. */
  readonly deadlineAt: number;
  /** deadlineAt + grace: in-flight model calls and tools are cancelled (reason=deadline). */
  readonly hardStopAt: number;
  steps: number;
  retries: Record<RunClockRetryKind, number>;
  carried?: { steps: number; elapsed_ms: number };
  budget?: RunStepBudget;
}

export interface RunClockSnapshot {
  elapsed_ms: number;
  deadline_ms: number;
  remaining_ms: number;
  steps: number;
  retries: Record<RunClockRetryKind, number>;
  carried?: { steps: number; elapsed_ms: number };
}

export function createRunClock(now = Date.now(), deadlineMs = taskDeadline(), graceMs = taskDeadlineGrace()): RunClock {
  return { startedAt: now, deadlineAt: now + deadlineMs, hardStopAt: now + deadlineMs + graceMs, steps: 0,
    retries: { infra: 0, autoResume: 0, sameStep: 0, provider: 0 } };
}

/** The step budget of the current ChatRun (created on first use); undefined outside a run. */
export function runStepBudget(init: () => RunStepBudget, run = context.getStore()): RunStepBudget | undefined {
  if (!run?.clock) return undefined;
  return run.clock.budget ??= init();
}

/** True once the current ChatRun is past its whole-task deadline. */
export function runDeadlineReached(run = context.getStore(), now = Date.now()): boolean {
  return Boolean(run?.clock && now >= run.clock.deadlineAt);
}

/** Text appended to a run stopped by the system (not by the user's stop button). */
export function stoppedRunNotice(reason: ChatRunStopReason | undefined, deadlineMs?: number): string {
  const resume = '같은 대화에서 「이어서 진행」이라고 보내면 이어갈 수 있습니다.';
  if (reason === 'deadline') {
    const minutes = Math.max(1, Math.round((deadlineMs ?? taskDeadline()) / 60_000));
    return `> 멈춘 이유: 작업 전체 시간 제한(${minutes}분)을 넘겨 실행 중이던 작업을 중지했습니다. ${resume}`;
  }
  if (reason === 'shutdown') return `> 멈춘 이유: MY Agent를 종료해 작업을 중지했습니다. ${resume}`;
  return '';
}

export function noteRunClockStep(run = context.getStore()): void {
  if (run?.clock) run.clock.steps += 1;
}

export function noteRunClockRetry(kind: RunClockRetryKind, run = context.getStore()): void {
  if (run?.clock) run.clock.retries[kind] += 1;
  recordChatRunEvent('retry', { kind }, run);
}

/** Append one ledger event to the current run (no-op outside a run; capped per run). */
export function recordChatRunEvent(type: RunLedgerEventType, data?: Record<string, unknown>, run = context.getStore()): void {
  const counters = run?.ledger;
  if (!run || !counters) return;
  if (counters.seq >= SESSION_LIMITS.runEventsPerRun) {
    counters.dropped += 1;
    counters.droppedByType[type] = (counters.droppedByType[type] ?? 0) + 1;
    return;
  }
  const seq = ++counters.seq;
  ledgerWrite((sink) => sink.appendEvent({ session_id: run.sessionId, run_id: run.runId, seq, at: new Date().toISOString(), type,
    ...(data ? { data } : {}) }));
}

/** Record what the turn produced (also the diagnostic outcome when diagnostics are on). */
export function noteChatRunResult(result: ChatRunResult, run = context.getStore()): void {
  if (!run) return;
  run.result = result;
  if (run.diagnostics) run.diagnostics.outcome = result;
}

function shortError(error: unknown): string {
  const e = error as { name?: unknown; message?: unknown; code?: unknown } | null;
  const name = typeof e?.name === 'string' ? e.name : 'Error';
  const code = typeof e?.code === 'string' || typeof e?.code === 'number' ? ` [${String(e.code)}]` : '';
  const message = typeof e?.message === 'string' ? e.message : String(error);
  return `${name}${code}: ${message}`.replace(/\s+/g, ' ').slice(0, 300);
}

function ledgerEnd(run: ChatRun): void {
  if (!run.ledger) return;
  const clock = run.clock ? runClockSnapshot(run.clock, run.updatedAt) : undefined;
  const body: Record<string, unknown> = {
    ...(clock ? { elapsed_ms: clock.elapsed_ms, deadline_ms: clock.deadline_ms, steps: clock.steps, retries: clock.retries,
      ...(clock.carried ? { carried: clock.carried } : {}) } : {}),
    ...(run.cancelRequestedAt ? { cancelling_ms: Math.max(0, run.updatedAt - run.cancelRequestedAt) } : {}),
    ...(run.error ? { error: run.error } : {}),
    events: run.ledger.seq,
    ...(run.ledger.dropped ? { events_dropped: run.ledger.dropped, events_dropped_by_type: { ...run.ledger.droppedByType } } : {}),
  };
  ledgerWrite((sink) => sink.endRun({ session_id: run.sessionId, run_id: run.runId, ended_at: new Date(run.updatedAt).toISOString(),
    state: run.state, ...(run.stopReason ? { stop_reason: run.stopReason } : {}), ...(run.result ? { result: run.result } : {}), body }));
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
      stop_reason: run.stopReason,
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
/**
 * Record that a tool started inside the current run; call the returned fn when it ends, with
 * the structured outcome when known (`ok` / `command_failed` / `call_failed` / `stopped` / `error`).
 */
export function trackChatRunTool(name: string, run = context.getStore()): (outcome?: string) => void {
  if (!run) return () => {};
  const id = ++toolSeq;
  const startedAt = Date.now();
  (run.activeTools ??= new Map()).set(id, { name, startedAt });
  const end = run.diagnostics?.span('tool');
  recordChatRunEvent('tool_start', { tool: name }, run);
  let ended = false;
  return (outcome?: string) => {
    if (ended) return;
    ended = true;
    run.activeTools?.delete(id);
    end?.();
    recordChatRunEvent('tool_end', { tool: name, ms: Math.max(0, Date.now() - startedAt), ...(outcome ? { outcome } : {}) }, run);
  };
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
  /** N7: last progress line, run clock and the open approval card (callers filter answered cards). */
  status?: string;
  started_at?: number;
  deadline_at?: number;
  pending_approval?: PendingRunApproval;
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
    ...(run.lastStatus ? { status: run.lastStatus } : {}),
    ...(run.clock ? { started_at: run.clock.startedAt, deadline_at: run.clock.deadlineAt } : {}),
    ...(run.pendingApproval && run.pendingApproval.expires_at > now ? { pending_approval: { ...run.pendingApproval } } : {}),
  };
}

/**
 * N7: the screen's stream closed but the run goes on (reload, window recovery, transport loss).
 * Recorded once per run; a reopened view follows it through GET /sessions/:id.
 */
export function noteChatRunStreamDetached(run: ChatRun): void {
  if (run.state !== 'running' || run.controller.signal.aborted) return;
  recordChatRunEvent('stream', { state: 'detached' }, run);
}

/** True while any chat/agent turn is in flight (update idle gate: session alive). */
export function hasActiveChatRuns(): boolean {
  return active.size > 0;
}

export function listActiveChatSessionIds(): string[] {
  return [...active.keys()];
}

export interface ActiveChatRunRow { session_id: string; run_id: string; kind: ChatRunKind }
/** Every run holding an admission lock, with its kind (shell exit prompt, /system/runs/active). */
export function listActiveChatRuns(): ActiveChatRunRow[] {
  return [...active.values()].map((run) => ({ session_id: run.sessionId, run_id: run.runId, kind: run.kind ?? 'chat' }));
}

/**
 * A timeout signal that also fires when the current ChatRun is stopped (stop button, deadline,
 * app exit). Outside a run it is the plain timeout.
 */
export function runBoundTimeoutSignal(timeoutMs: number, run = context.getStore()): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return run ? AbortSignal.any([timeout, run.controller.signal]) : timeout;
}

/** The current ChatRun's stop signal (undefined outside a run). */
export function currentRunSignal(run = context.getStore()): AbortSignal | undefined {
  return run?.controller.signal;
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

export function beginChatRun(sessionId: string, runId: string, signal?: AbortSignal, opts?: { kind?: ChatRunKind }): ChatRun {
  if (!validChatRunId(runId)) throw new ChatRunConflict('INVALID_RUN_ID');
  if (runs.has(key(sessionId, runId))) throw new ChatRunConflict('CHAT_RUN_ALREADY_USED');
  if (active.has(sessionId)) throw new ChatRunConflict('CHAT_RUN_BUSY');
  const now = Date.now();
  const run: ChatRun = { sessionId, runId, kind: opts?.kind ?? 'chat', state: 'running', controller: new AbortController(), partial: '',
    updatedAt: now, clock: createRunClock(now) };
  run.settled = new Promise<void>((resolve) => { run.settle = resolve; });
  if (process.env.MY_AGENT_CHAT_RUN_DIAGNOSTICS === '1') run.diagnosticStart = performance.now();
  reserve(run);
  active.set(sessionId, run);
  beginActiveWork(workKey(sessionId), `chat run ${runId}`);
  run.ledger = { seq: 0, dropped: 0, droppedByType: {} };
  ledgerWrite((sink) => sink.startRun({ session_id: sessionId, run_id: runId, kind: run.kind ?? 'chat',
    started_at: new Date(now).toISOString() }));
  if (signal?.aborted) cancelChatRun(sessionId, runId);
  return run;
}

export function cancelChatRun(sessionId: string, runId: string, reason: ChatRunStopReason = 'user'): ChatRunState {
  if (!validChatRunId(runId)) throw new ChatRunConflict('INVALID_RUN_ID');
  let run = runs.get(key(sessionId, runId));
  if (!run) {
    // Cancellation may overtake the stream request. Never cancel by session only.
    run = { sessionId, runId, state: 'stopped', controller: new AbortController(), partial: '', updatedAt: Date.now(), stopReason: reason };
    run.controller.abort();
    reserve(run);
  } else if (run.state === 'running') {
    run.state = 'cancelling';
    run.updatedAt = Date.now();
    run.cancelRequestedAt = run.updatedAt;
    run.stopReason = reason;
    if (run.diagnostics) run.diagnostics.cancellationAt = performance.now();
    run.controller.abort();
    recordChatRunEvent('cancel', { reason }, run);
  }
  return run.state;
}

export interface StopAllChatRunsResult {
  /** Sessions whose run finished stopping (stopped record saved, admission released) in time. */
  stopped: string[];
  /** Sessions still finishing when the wait ended (e.g. a write tool running to completion). */
  unconfirmed: string[];
}

/** Stop every active run like the stop button, then wait up to `waitMs` for them to settle. */
export async function stopAllChatRuns(opts: { reason: ChatRunStopReason; waitMs: number }): Promise<StopAllChatRunsResult> {
  const targets = [...active.values()];
  for (const run of targets) cancelChatRun(run.sessionId, run.runId, opts.reason);
  const settled = new Set<ChatRun>();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(targets.map((run) => (run.settled ?? Promise.resolve()).then(() => { settled.add(run); }))),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, opts.waitMs)); }),
  ]);
  if (timer) clearTimeout(timer);
  return {
    stopped: targets.filter((run) => settled.has(run)).map((run) => run.sessionId),
    unconfirmed: targets.filter((run) => !settled.has(run)).map((run) => run.sessionId),
  };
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
  // Whole-task deadline: the step loop stops itself at the deadline; whatever is still in
  // flight after the grace period (a hung model call, a slow tool) is cancelled here.
  const hardStop = run.clock
    ? setTimeout(() => { cancelChatRun(run.sessionId, run.runId, 'deadline'); }, Math.max(0, run.clock.hardStopAt - Date.now()))
    : undefined;
  hardStop?.unref?.();
  let failed = false;
  try {
    // Usage log: every AI call made while answering this question (agent steps, plain chat, images,
    // videos, approval reviews, embeddings) carries the same turn id as the stored messages' run_id.
    return await context.run(run, () => withLlmUsageContext({ sessionId: run.sessionId, turnId: run.runId, turnLink: {} }, async () => {
      assertChatRunWritable(run.sessionId);
      return work(run.controller.signal);
    }));
  } catch (error) {
    if (!run.controller.signal.aborted) { failed = true; run.error = shortError(error); throw error; }
    return undefined;
  } finally {
    signal?.removeEventListener('abort', abort);
    if (hardStop) clearTimeout(hardStop);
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
      run.error ??= shortError(error);
      throw error;
    } finally {
      // A disk error must propagate, but must not permanently lock chat admission.
      run.state = run.controller.signal.aborted ? 'stopped' : failed ? 'failed' : 'completed';
      run.updatedAt = Date.now();
      run.partial = '';
      delete run.pendingApproval;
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
      // Every ending (completed, failed, stopped by user / deadline / shutdown) is written once here.
      ledgerEnd(run);
      emitChatRunDiagnostics(run);
      run.settle?.();
    }
  }
}
