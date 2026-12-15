import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertChatRunWritable, currentChatRun, stoppedRunNotice, type ChatRun, type RunLedgerSink } from '../chat/chat-runs.js';
import {
  SessionSqliteStore,
  type MessagePage,
  type RunEvent,
  type RunRecord,
  type SessionCompactionResult,
  type SessionStorageBytes,
  type SessionSqliteStoreOptions,
  type SessionStoreStartupTimings,
} from './session-sqlite-store.js';
import { SESSION_LIMITS } from '../runtime/limits-ledger.js';
import { DEFAULT_EXECUTION_POLICY, normalizeExecutionPolicy, type ExecutionPolicy } from '../execution-policy.js';
import type {
  ResponsesContinuationState,
  ResponsesStateMode,
  SessionMessage,
  SessionRecord,
  SessionSummary,
  VideoJobRecord,
} from './types.js';
import { gcDeletedSessionTemp } from './session-temp-gc.js';
import { normalizePinnedInstructions } from './pinned-instructions.js';
import { formatCarriedMediaNote, sanitizeLocalMediaUrls } from './session-media-urls.js';
import { dropReplayImages } from './session-compaction.js';
import {
  pushResponseDelta,
  pushToolMarker,
  sanitizeWorkTimeline,
  type WorkTimelineItem,
} from './work-timeline.js';
import {
  clipToolActivityOutput,
  redactActivity,
  redactActivityBounded,
  type ToolActivity,
} from '../agent/tool-activity.js';

const MAX_IMPORTED_TOOL_ACTIVITY = 500;

/** Portable import: keep finished work-log rows only; local cancel bindings never travel. */
function sanitizeImportedToolActivity(value: unknown): ToolActivity[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ToolActivity[] = [];
  for (const raw of value.slice(0, MAX_IMPORTED_TOOL_ACTIVITY)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id || typeof item.tool !== 'string' || !item.tool) continue;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const state = item.state === 'success' || item.state === 'failed' || item.state === 'cancelled'
      ? item.state
      : 'cancelled';
    const startedAt = num(item.startedAt) ?? 0;
    // Same cap as live rows; keep the most recent output (B26).
    const clipped = clipToolActivityOutput(typeof item.output === 'string' ? item.output : '', redactActivityBounded);
    const finishedAt = num(item.finishedAt);
    const lastOutputAt = num(item.lastOutputAt);
    out.push({
      id: item.id,
      ...(typeof item.activityGroupId === 'string' && item.activityGroupId ? { activityGroupId: item.activityGroupId } : {}),
      tool: item.tool,
      target: typeof item.target === 'string' ? redactActivity(item.target).slice(0, 600) : '',
      state,
      startedAt,
      updatedAt: num(item.updatedAt) ?? startedAt,
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
      output: clipped.output,
      truncated: clipped.truncated || item.truncated === true,
      ...(typeof item.exitCode === 'number' || item.exitCode === null ? { exitCode: item.exitCode as number | null } : {}),
      ...(state === 'failed' && (item.failureKind === 'command_failed' || item.failureKind === 'call_failed')
        ? { failureKind: item.failureKind }
        : {}),
    });
  }
  return out.length ? out : undefined;
}

const MAX_ASSISTANT_THOUGHT_CHARS = 200_000;
const TRUNCATED_THOUGHT_PREFIX = '[이전 작업 로그 일부 생략]\n';

const MAX_SESSION_TITLE_LENGTH = 80;

/** Stop after a paid video job was submitted: polling stops, provider job/billing may not. */
export const VIDEO_STOPPED_NOTICE =
  '동영상 생성을 중지했습니다. 이 앱의 상태 확인만 멈췄고, 공급자 쪽 작업은 계속 진행되어 비용이 청구될 수 있습니다. 「결과 다시 받기」로 새로 생성하지 않고 결과를 받을 수 있습니다.';

export function normalizeSessionTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_TITLE_LENGTH);
}

export class SessionStore {
  private readonly database: SessionSqliteStore;
  /** Work-log deltas collected before the matching assistant message is persisted. */
  private readonly pendingAssistantThought = new Map<string, string>();
  private readonly pendingToolActivity = new Map<string, Map<string, import('../agent/tool-activity.js').ToolActivity>>();
  /** Interleaved response/tool arrival order collected for the streamed turn. */
  private readonly pendingWorkTimeline = new Map<string, WorkTimelineItem[]>();
  /** Accepted provider video job for the in-flight turn; attached even when the run is stopped. */
  private readonly pendingVideoJob = new Map<string, VideoJobRecord>();
  /** Live (unthrottled) draft builders for runs owned by this process, keyed by session. */
  private readonly liveDraftBuilders = new Map<string, { runId: string; build: () => SessionMessage }>();

  constructor(
    private readonly sessionsDir: string,
    private readonly cqrRoot: string,
    private readonly onProjectActivity?: (projectId: string) => void,
    private readonly resolveWorkspaceRoot?: (rec: SessionRecord) => string | null,
    opts?: SessionSqliteStoreOptions,
  ) {
    this.database = new SessionSqliteStore(sessionsDir, cqrRoot, opts);
  }

  /** Constructor phase timings (boot diagnostics). */
  startupTimings(): SessionStoreStartupTimings {
    return { ...this.database.startupTimings };
  }

  /** Today's snapshot off the event loop (used when constructed with deferDailyBackup). */
  runDailyBackupInBackground(): Promise<{ created: boolean; ms: number }> {
    return this.database.runDailyBackupInBackground();
  }

  list(): SessionSummary[] {
    return this.database.list();
  }

  /** Live (non-archived) sessions shown in the workspace tree. */
  listActive(): SessionSummary[] {
    return this.list().filter((s) => !s.archived);
  }

  /** Archived sessions, surfaced only in the 보관함 view (newest first). */
  listArchived(): SessionSummary[] {
    return this.list().filter((s) => s.archived);
  }

  /** Set/clear the archive flag. Reviving (unarchive) bumps recency so auto-archive keeps it visible. */
  setArchived(id: string, archived: boolean): SessionSummary | null {
    const rec = this.load(id);
    if (!rec) return null;
    if (Boolean(rec.archived) === archived) return this.getSummary(rec);
    rec.archived = archived;
    // Archiving preserves ordering; unarchiving revives the session to the top of its group.
    if (!archived) rec.updated_at = new Date().toISOString();
    this.save(rec);
    if (rec.project_id) this.onProjectActivity?.(rec.project_id);
    return this.getSummary(rec);
  }

  /**
   * Auto-archive overflow per group (project_id; null = standalone). Once a group's
   * visible sessions exceed previewLimit + hiddenMax, the oldest overflow is archived
   * so the tree never grows unbounded. Idempotent: no writes once each group fits.
   */
  autoArchive(previewLimit = 5, hiddenMax = 10, active: SessionSummary[] = this.listActive()): number {
    const keep = previewLimit + hiddenMax;
    const groups = new Map<string, SessionSummary[]>();
    for (const summary of active) {
      const key = summary.project_id ?? '';
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(summary);
    }
    let archived = 0;
    for (const list of groups.values()) {
      if (list.length <= keep) continue;
      const overflow = [...list]
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(keep);
      for (const summary of overflow) {
        if (this.setArchived(summary.id, true)) archived++;
      }
    }
    return archived;
  }

  /** Import the portable cqr-pa conversation export as a new local session. */
  importPortable(raw: unknown, projectId: string | null = null, workspaceProjectId: string | null = null): SessionRecord {
    const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const conversation = source.conversation && typeof source.conversation === 'object'
      ? source.conversation as Record<string, unknown>
      : source;
    const rawMessages = Array.isArray(conversation.messages) ? conversation.messages : [];
    const messages: SessionMessage[] = rawMessages
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item): SessionMessage => ({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: typeof item.content === 'string' ? item.content : '',
        at: typeof item.at === 'string' ? item.at : new Date().toISOString(),
        ...(typeof item.mode === 'string' ? { mode: item.mode } : {}),
        ...(typeof item.model === 'string' && item.model.trim() ? { model: item.model } : {}),
        ...(() => {
          const urls = sanitizeLocalMediaUrls(item.image_urls);
          return urls.length ? { image_urls: urls } : {};
        })(),
        ...(() => {
          const rawReasoning = item.reasoning && typeof item.reasoning === 'object'
            ? item.reasoning as Record<string, unknown>
            : null;
          const content = typeof rawReasoning?.content === 'string' && rawReasoning.content.trim()
            ? rawReasoning.content
            : typeof item.thought === 'string' && item.thought.trim()
              ? item.thought
              : '';
          if (!content) return {};
          const reasoningModel = typeof rawReasoning?.model === 'string' && rawReasoning.model.trim()
            ? rawReasoning.model
            : typeof item.model === 'string' && item.model.trim()
              ? item.model
              : undefined;
          return {
            reasoning: {
              version: 1 as const,
              format: 'public_summary' as const,
              content,
              ...(reasoningModel ? { model: reasoningModel } : {}),
            },
          };
        })(),
        ...(() => {
          if (item.role !== 'assistant') return {};
          const toolActivity = sanitizeImportedToolActivity(item.tool_activity);
          const ids = new Set(toolActivity?.map((row) => row.id) ?? []);
          const timeline = sanitizeWorkTimeline(item.work_timeline)
            ?.filter((entry) => entry.kind === 'response' || ids.has(entry.id));
          return {
            ...(toolActivity ? { tool_activity: toolActivity } : {}),
            ...(timeline?.length ? { work_timeline: timeline } : {}),
          };
        })(),
      }))
      .filter((item) => item.content.trim() || (item.image_urls?.length ?? 0) > 0 || (item.tool_activity?.length ?? 0) > 0);
    const title = normalizeSessionTitle(
      typeof conversation.title === 'string' && conversation.title.trim()
        ? conversation.title
        : messages.find((message) => message.role === 'user')?.content ?? '가져온 세션',
    ) || '가져온 세션';
    const now = new Date().toISOString();
    const pinned = normalizePinnedInstructions(conversation.pinned_instructions);
    const rec: SessionRecord = {
      id: randomUUID(), title, created_at: now, updated_at: now, messages,
      project_id: projectId, workspace_project_id: workspaceProjectId,
      ...(pinned ? { pinned_instructions: pinned } : {}),
    };
    this.save(rec);
    return rec;
  }

  loadAll(): SessionRecord[] {
    return this.list().map((summary) => this.load(summary.id)).filter((rec): rec is SessionRecord => rec !== null);
  }

  listStandalone(): SessionSummary[] {
    return this.listActive().filter((s) => !s.project_id);
  }

  /**
   * One list() snapshot partitioned for GET /workspace (auto-archive applied first).
   * The tree used to call list()/listActive() once per helper and once per project,
   * re-reading every session row each time.
   */
  workspaceSnapshot(): {
    active: SessionSummary[];
    archived: SessionSummary[];
    standalone: SessionSummary[];
    byProject: (projectId: string) => SessionSummary[];
  } {
    let all = this.list();
    if (this.autoArchive(5, 10, all.filter((s) => !s.archived)) > 0) all = this.list();
    const active = all.filter((s) => !s.archived);
    const grouped = new Map<string, SessionSummary[]>();
    for (const summary of active) {
      if (!summary.project_id) continue;
      (grouped.get(summary.project_id) ?? grouped.set(summary.project_id, []).get(summary.project_id)!).push(summary);
    }
    return {
      active,
      archived: all.filter((s) => s.archived),
      standalone: active.filter((s) => !s.project_id),
      byProject: (projectId) => {
        const safe = sanitizeId(projectId);
        return safe ? [...(grouped.get(safe) ?? [])] : [];
      },
    };
  }

  listByProject(projectId: string): SessionSummary[] {
    const safe = sanitizeId(projectId);
    if (!safe) return [];
    return this.listActive().filter((s) => s.project_id === safe);
  }

  load(id: string): SessionRecord | null {
    const safe = sanitizeId(id);
    if (!safe) return null;
    const rec = this.database.load(safe);
    if (!rec) return null;
    if (rec.project_id === undefined) rec.project_id = null;
    if (rec.workspace_project_id === undefined) rec.workspace_project_id = null;
    rec.execution_policy = normalizeExecutionPolicy(rec.execution_policy);
    return rec;
  }

  /** Existence check without reading the transcript (B21). Same id rules as `load`. */
  exists(id: string): boolean {
    const safe = sanitizeId(id);
    if (!safe) return false;
    return this.database.exists(safe);
  }

  /**
   * Metadata (title, execution policy, pinned instructions, …) without message rows (B22).
   * Read-only view: never pass it to `save`.
   */
  loadMeta(id: string): Omit<SessionRecord, 'messages'> | null {
    const safe = sanitizeId(id);
    if (!safe) return null;
    const rec = this.database.loadMeta(safe);
    if (!rec) return null;
    if (rec.project_id === undefined) rec.project_id = null;
    if (rec.workspace_project_id === undefined) rec.workspace_project_id = null;
    rec.execution_policy = normalizeExecutionPolicy(rec.execution_policy);
    return rec;
  }

  /** Same as `load`, but only the newest `limit` messages plus a `messages_page` cursor. */
  loadRecent(id: string, limit: number): (SessionRecord & { messages_page: Omit<MessagePage, 'messages'> }) | null {
    const safe = sanitizeId(id);
    if (!safe) return null;
    const rec = this.database.loadRecent(safe, limit);
    if (!rec) return null;
    if (rec.project_id === undefined) rec.project_id = null;
    if (rec.workspace_project_id === undefined) rec.workspace_project_id = null;
    rec.execution_policy = normalizeExecutionPolicy(rec.execution_policy);
    return rec;
  }

  /**
   * Stored size of one conversation and whether it crossed the large-conversation threshold
   * (UI notice). Cheap: sizes only, no message is read or parsed.
   */
  storageInfo(id: string): (SessionStorageBytes & { bytes: number; threshold_bytes: number; large: boolean }) | null {
    const safe = sanitizeId(id);
    if (!safe) return null;
    const size = this.database.storageBytes(safe);
    if (!size) return null;
    const bytes = size.message_bytes + size.state_bytes;
    const threshold = SESSION_LIMITS.largeConversationBytes;
    return { ...size, bytes, threshold_bytes: threshold, large: bytes >= threshold };
  }

  /**
   * 「실행 기록 정리」: clip stored tool-activity output to the live per-row cap. Callers must
   * refuse while a run holds this conversation (its pending rows are written at the end).
   */
  compactToolActivity(id: string): SessionCompactionResult | null {
    const safe = sanitizeId(id);
    if (!safe) return null;
    return this.database.compactToolActivity(safe, SESSION_LIMITS.toolActivityOutputChars);
  }

  /** Run ledger writer handed to the run registry (N3, `setRunLedgerSink`). */
  runLedgerSink(): RunLedgerSink {
    return {
      startRun: (row) => this.database.recordRunStart(row),
      appendEvent: (row) => this.database.appendRunEvent(row),
      endRun: (row) => { this.database.recordRunEnd(row); },
    };
  }

  runRecord(sessionId: string, runId: string): RunRecord | null {
    const safe = sanitizeId(sessionId);
    return safe ? this.database.runRecord(safe, runId) : null;
  }

  /** Recent runs of one conversation, newest first (reads no message). */
  listRuns(sessionId: string, limit = 20): RunRecord[] {
    const safe = sanitizeId(sessionId);
    return safe ? this.database.listRuns(safe, limit) : [];
  }

  runEvents(sessionId: string, runId: string): RunEvent[] {
    const safe = sanitizeId(sessionId);
    return safe ? this.database.runEvents(safe, runId) : [];
  }

  ensure(id: string, opts?: { project_id?: string | null; execution_policy?: ExecutionPolicy }): SessionRecord {
    const existing = this.load(id);
    if (existing) {
      if (opts?.project_id !== undefined && existing.project_id !== opts.project_id) {
        existing.project_id = opts.project_id ? sanitizeId(opts.project_id) : null;
        this.save(existing);
      }
      return existing;
    }
    const now = new Date().toISOString();
    const projectId =
      opts?.project_id === undefined || opts.project_id === null
        ? null
        : sanitizeId(opts.project_id);
    const rec: SessionRecord = {
      id: sanitizeId(id) ?? randomUUID(),
      title: '새 대화',
      created_at: now,
      updated_at: now,
      messages: [],
      project_id: projectId,
      execution_policy: normalizeExecutionPolicy(opts?.execution_policy, DEFAULT_EXECUTION_POLICY),
    };
    this.save(rec);
    return rec;
  }

  setProject(id: string, projectId: string | null): SessionRecord | null {
    const rec = this.load(id);
    if (!rec) return null;
    rec.project_id = projectId ? sanitizeId(projectId) : null;
    // Moving re-derives every scope from the new sidebar location: a folder
    // link or path grant made for the old place must not follow the chat.
    clearLocationOverrides(rec);
    rec.updated_at = new Date().toISOString();
    this.save(rec);
    return rec;
  }

  rename(id: string, title: string): SessionRecord | null {
    const rec = this.load(id);
    if (!rec) return null;
    const next = normalizeSessionTitle(title);
    if (!next) return null;
    rec.title = next;
    rec.updated_at = new Date().toISOString();
    this.save(rec);
    return rec;
  }

  replaceWithSummary(
    id: string,
    summary: string,
    sourceTitle: string,
    mediaUrls: string[] = [],
  ): SessionRecord | null {
    const rec = this.load(id);
    if (!rec) return null;
    const now = new Date().toISOString();
    const carried = sanitizeLocalMediaUrls(mediaUrls);
    const note = formatCarriedMediaNote(carried);
    rec.title = `${sourceTitle.trim().slice(0, 36) || '대화'} · 요약`;
    rec.messages = [{
      role: 'assistant',
      content: `이전 대화 요약\n\n${summary.trim()}${note ? `\n\n${note}` : ''}`,
      at: now,
      model_exclude: false,
      ...(carried.length ? { image_urls: carried } : {}),
    }];
    rec.updated_at = now;
    this.save(rec, { clearResponsesStates: true });
    return rec;
  }

  /** Move every chat (archived included) of one node to another location; null = 개인 작업. */
  moveAllInProject(projectId: string, targetProjectId: string | null): number {
    const safe = sanitizeId(projectId);
    if (!safe) return 0;
    const target = targetProjectId ? sanitizeId(targetProjectId) : null;
    let n = 0;
    for (const s of this.list()) {
      if (s.project_id !== safe) continue;
      const rec = this.load(s.id);
      if (!rec) continue;
      rec.project_id = target;
      clearLocationOverrides(rec);
      this.save(rec);
      n++;
    }
    return n;
  }

  /** @deprecated Use moveAllInProject(id, null). */
  unlinkAllFromProject(projectId: string): number {
    return this.moveAllInProject(projectId, null);
  }

  countInProjects(projectIds: string[]): number {
    const ids = new Set(projectIds.map((id) => sanitizeId(id)).filter(Boolean));
    return this.list().filter((s) => s.project_id && ids.has(s.project_id)).length;
  }

  deleteAllInProject(projectId: string): number {
    const safe = sanitizeId(projectId);
    if (!safe) return 0;
    let n = 0;
    for (const s of this.list()) {
      if (s.project_id !== safe) continue;
      if (this.delete(s.id)) n++;
    }
    return n;
  }

  /** Start collecting the public work log for one streamed assistant turn. */
  beginAssistantThought(id: string): void {
    assertChatRunWritable(id);
    const safe = sanitizeId(id);
    if (!safe) return;
    this.pendingAssistantThought.delete(safe);
    this.pendingToolActivity.delete(safe);
    this.pendingWorkTimeline.delete(safe);
    this.pendingVideoJob.delete(safe);
  }

  /** Redacted display snapshots, attached even when an infra/cancel reply is saved. */
  appendToolActivity(id: string, row: import('../agent/tool-activity.js').ToolActivity): void {
    assertChatRunWritable(id);
    const safe = sanitizeId(id);
    if (!safe) return;
    const rows = this.pendingToolActivity.get(safe) ?? new Map();
    rows.set(row.id, { ...row });
    this.pendingToolActivity.set(safe, rows);
    this.pendingWorkTimeline.set(safe, pushToolMarker(this.pendingWorkTimeline.get(safe) ?? [], row.id));
    currentChatRun()?.checkpoint?.(true);
  }

  /**
   * Remember a provider-accepted video job before the reply exists. Not gated by
   * run writability on purpose: a stop right after submit must still keep the id
   * so the paid job can be retrieved instead of regenerated.
   */
  notePendingVideoJob(id: string, job: VideoJobRecord): void {
    const safe = sanitizeId(id);
    if (!safe) return;
    this.pendingVideoJob.set(safe, { ...job });
  }

  /**
   * Update the message that owns `jobId` after a retrieve attempt (no new generation).
   * Returns null when the session or job is unknown.
   */
  updateVideoJob(
    id: string,
    jobId: string,
    patch: { video_job: VideoJobRecord; content?: string; media?: SessionMessage['media']; usage?: SessionMessage['usage'] },
  ): SessionRecord | null {
    assertChatRunWritable(id);
    const rec = this.load(id);
    if (!rec) return null;
    const index = rec.messages.findIndex((m) => m.role === 'assistant' && m.video_job?.job_id === jobId);
    if (index < 0) return null;
    const prev = rec.messages[index];
    const urls = patch.media?.map((m) => m.url) ?? [];
    rec.messages[index] = {
      ...prev,
      video_job: patch.video_job,
      ...(patch.content ? { content: patch.content } : {}),
      ...(patch.usage ? { usage: patch.usage } : {}),
      ...(urls.length
        ? {
            media: [...(prev.media ?? []), ...(patch.media ?? [])],
            image_urls: [...(prev.image_urls ?? []), ...urls],
            // A recovered result is a real answer again; stopped replies were model-excluded.
            status: 'completed' as const,
            model_exclude: undefined,
          }
        : {}),
    };
    rec.updated_at = new Date().toISOString();
    this.save(rec);
    if (rec.project_id) this.onProjectActivity?.(rec.project_id);
    return rec;
  }

  /** Append an SSE `thought` delta without feeding it back into future model context. */
  appendAssistantThought(id: string, delta: string): void {
    if (currentChatRun()?.controller.signal.aborted) return;
    assertChatRunWritable(id);
    const safe = sanitizeId(id);
    if (!safe || !delta) return;
    const combined = `${this.pendingAssistantThought.get(safe) ?? ''}${delta}`;
    const bounded = combined.length <= MAX_ASSISTANT_THOUGHT_CHARS
      ? combined
      : `${TRUNCATED_THOUGHT_PREFIX}${combined.slice(-(MAX_ASSISTANT_THOUGHT_CHARS - TRUNCATED_THOUGHT_PREFIX.length))}`;
    this.pendingAssistantThought.set(safe, bounded);
    this.pendingWorkTimeline.set(safe, pushResponseDelta(this.pendingWorkTimeline.get(safe) ?? [], delta));
    currentChatRun()?.checkpoint?.();
  }

  private trackAssistantDraft(run: ChatRun, user: SessionMessage): void {
    let lastSaved = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checkpointFailure: unknown;
    const buildDraft = (now: number): SessionMessage => {
      const thought = this.pendingAssistantThought.get(run.sessionId);
      const activities = this.pendingToolActivity.get(run.sessionId);
      const timeline = this.pendingWorkTimeline.get(run.sessionId);
      return {
        role: 'assistant', content: run.partial, at: new Date(now).toISOString(),
        run_id: run.runId, reply_to_run_id: run.runId, mode: user.mode,
        ...(thought ? { reasoning: { version: 1, format: 'public_summary', content: thought } } : {}),
        ...(activities?.size ? { tool_activity: [...activities.values()] } : {}),
        ...(timeline?.length ? { work_timeline: [...timeline] } : {}),
      };
    };
    this.liveDraftBuilders.set(run.sessionId, { runId: run.runId, build: () => buildDraft(Date.now()) });
    run.checkpoint = (force = false) => {
      if (checkpointFailure) throw checkpointFailure;
      const now = Date.now();
      if (!force && now - lastSaved < 1000) {
        if (!timer) {
          timer = setTimeout(() => {
            timer = undefined;
            if (run.controller.signal.aborted) return;
            try { run.checkpoint?.(true); }
            catch (error) {
              checkpointFailure = error;
              console.error('SESSION_DRAFT_CHECKPOINT_FAILED', error);
            }
          }, 1000 - (now - lastSaved));
          timer.unref();
        }
        return;
      }
      if (timer) { clearTimeout(timer); timer = undefined; }
      this.database.checkpointDraft(run.sessionId, run.runId, buildDraft(now));
      lastSaved = now;
    };
    run.finalizePersistence = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      try {
        run.checkpoint?.(true);
        this.database.finishDraft(run.sessionId, run.runId);
      } finally {
        if (this.liveDraftBuilders.get(run.sessionId)?.runId === run.runId) this.liveDraftBuilders.delete(run.sessionId);
        this.pendingAssistantThought.delete(run.sessionId);
        this.pendingToolActivity.delete(run.sessionId);
        this.pendingWorkTimeline.delete(run.sessionId);
      }
    };
  }

  /** Appends one row; the transcript is not read (B22). Returns the updated metadata. */
  append(id: string, message: SessionMessage): Omit<SessionRecord, 'messages'> {
    assertChatRunWritable(id);
    const run = currentChatRun();
    if (run) {
      message = {
        ...message,
        run_id: run.runId,
        ...(message.role === 'assistant' ? { reply_to_run_id: run.runId, status: 'completed' as const } : {}),
      };
    }
    const rec: Omit<SessionRecord, 'messages'> = this.loadMeta(id) ?? this.ensure(id);
    let storedMessage = message;
    if (message.role === 'assistant') {
      const pendingThought = this.pendingAssistantThought.get(rec.id);
      const reasoningContent = message.reasoning?.content || message.thought || pendingThought;
      const { thought: _legacyThought, ...normalizedMessage } = message;
      const activities = this.pendingToolActivity.get(rec.id);
      if (activities?.size) normalizedMessage.tool_activity = [...activities.values()];
      const timeline = this.pendingWorkTimeline.get(rec.id);
      if (timeline?.length) normalizedMessage.work_timeline = timeline;
      const videoJob = this.pendingVideoJob.get(rec.id);
      if (videoJob && !normalizedMessage.video_job) normalizedMessage.video_job = videoJob;
      storedMessage = reasoningContent?.trim()
        ? {
            ...normalizedMessage,
            reasoning: {
              version: 1,
              format: 'public_summary',
              content: reasoningContent,
              ...(message.model ? { model: message.model } : message.reasoning?.model ? { model: message.reasoning.model } : {}),
            },
          }
        : normalizedMessage;
    }
    if (storedMessage.role === 'user' && rec.title === '새 대화') {
      rec.title = storedMessage.content.trim().slice(0, 48) || '새 대화';
    }
    rec.updated_at = new Date().toISOString();
    this.database.append(rec, storedMessage);
    if (storedMessage.role === 'assistant') {
      this.pendingAssistantThought.delete(rec.id);
      this.pendingToolActivity.delete(rec.id);
      this.pendingWorkTimeline.delete(rec.id);
      this.pendingVideoJob.delete(rec.id);
    }
    if (run && storedMessage.role === 'user') this.trackAssistantDraft(run, storedMessage);
    if (rec.project_id) this.onProjectActivity?.(rec.project_id);
    return rec;
  }

  updateMessageContent(id: string, index: number, content: string): SessionRecord | null {
    assertChatRunWritable(id);
    const rec = this.load(id);
    if (!rec) return null;
    if (!Number.isInteger(index) || index < 0 || index >= rec.messages.length) return null;
    const next = content.trim();
    if (!next) return null;
    rec.messages[index] = {
      ...rec.messages[index],
      content: next,
      at: new Date().toISOString(),
    };
    rec.updated_at = new Date().toISOString();
    this.save(rec);
    if (rec.project_id) this.onProjectActivity?.(rec.project_id);
    return rec;
  }

  finalizeStoppedRun(run: ChatRun): void {
    assertChatRunWritable(run.sessionId);
    const rec = this.load(run.sessionId);
    if (!rec || !rec.messages.some((m) => m.role === 'user' && m.run_id === run.runId)) return;
    const replies = rec.messages.filter((m) => m.role === 'assistant' && m.run_id === run.runId);
    // A run stopped by the deadline or app exit says why; the user's own stop stays "(중지됨)".
    const notice = stoppedRunNotice(run.stopReason, run.clock ? run.clock.deadlineAt - run.clock.startedAt : undefined);
    if (replies.length) {
      for (const message of replies) { message.status = 'stopped'; message.model_exclude = true; }
      const last = replies[replies.length - 1];
      if (notice && !last.content.includes(notice)) last.content = [last.content.trim(), notice].filter(Boolean).join('\n\n');
    } else {
      const activities = this.pendingToolActivity.get(rec.id);
      const timeline = this.pendingWorkTimeline.get(rec.id);
      const videoJob = this.pendingVideoJob.get(rec.id);
      const thought = this.pendingAssistantThought.get(rec.id);
      rec.messages.push({
        role: 'assistant',
        // A submitted (paid) video job always keeps the cost/retrieve notice, even with partial text.
        content: (videoJob
          ? [run.partial.trim(), VIDEO_STOPPED_NOTICE, notice]
          : [run.partial.trim(), notice]).filter(Boolean).join('\n\n') || '(중지됨)',
        at: new Date().toISOString(),
        run_id: run.runId,
        reply_to_run_id: run.runId,
        status: 'stopped',
        model_exclude: true,
        ...(thought?.trim() ? { reasoning: { version: 1 as const, format: 'public_summary' as const, content: thought } } : {}),
        ...(activities?.size ? { tool_activity: [...activities.values()] } : {}),
        ...(timeline?.length ? { work_timeline: timeline } : {}),
        ...(videoJob ? { video_job: { ...videoJob, status: 'pending' as const, updated_at: new Date().toISOString() } } : {}),
      });
    }
    rec.updated_at = new Date().toISOString();
    this.save(rec, { clearResponsesStates: true });
    this.pendingAssistantThought.delete(rec.id);
    this.pendingToolActivity.delete(rec.id);
    this.pendingWorkTimeline.delete(rec.id);
    this.pendingVideoJob.delete(rec.id);
  }

  delete(id: string): boolean {
    const safe = sanitizeId(id);
    if (!safe) return false;
    const rec = this.load(safe);
    if (!this.database.delete(safe)) return false;
    this.liveDraftBuilders.delete(safe);
    this.pendingWorkTimeline.delete(safe);
    this.pendingAssistantThought.delete(safe);
    this.pendingToolActivity.delete(safe);
    try {
      const workspaceRoot = rec ? this.resolveWorkspaceRoot?.(rec) ?? null : null;
      gcDeletedSessionTemp(this.cqrRoot, safe, this.loadAll(), workspaceRoot);
    } catch {
      /* session transaction already committed */
    }
    return true;
  }

  historySlice(id: string, end: number, size: number) {
    const safe = sanitizeId(id);
    return safe ? this.database.historySlice(safe, end, size) : { total: 0, start: 0, messages: [] };
  }

  recentMessages(id: string, limit = 20): SessionMessage[] {
    const safe = sanitizeId(id);
    return safe ? this.database.recent(safe, limit) : [];
  }

  /** Like recentMessages, but the window start moves in `step`-message increments. */
  recentMessagesAligned(id: string, limit = 20, step = 6): SessionMessage[] {
    const safe = sanitizeId(id);
    return safe ? this.database.recentAligned(safe, limit, step) : [];
  }

  /**
   * In-flight assistant draft for a live run (not yet a committed message). Runs owned by
   * this process answer from memory (no 1 s checkpoint lag); otherwise the last DB checkpoint.
   */
  liveDraft(id: string, runId: string): SessionMessage | null {
    const safe = sanitizeId(id);
    if (!safe) return null;
    const live = this.liveDraftBuilders.get(safe);
    if (live?.runId === runId) return live.build();
    return this.database.draft(safe, runId);
  }

  messagePage(id: string, limit = 50, before?: number): MessagePage | null {
    const safe = sanitizeId(id);
    return safe ? this.database.page(safe, limit, before) : null;
  }

  /**
   * Title, question text and question number (position among the conversation's user messages)
   * for usage rows keyed by (conversation, run id). Missing ones are skipped.
   */
  questionLabels(pairs: Array<{ sessionId: string; runId: string }>): Map<string, { title?: string; question?: string; no?: number }> {
    const out = new Map<string, { title?: string; question?: string; no?: number }>();
    const sessionIds = [...new Set(pairs.map((p) => sanitizeId(p.sessionId)).filter((id): id is string => Boolean(id)))];
    if (!sessionIds.length) return out;
    const titles = new Map(this.database.list().map((s) => [s.id, s.title]));
    const runIds = [...new Set(pairs.map((p) => p.runId))];
    const questions = new Map(this.database.userQuestions(sessionIds, runIds)
      .map((q) => [`${q.session_id}\u0000${q.run_id}`, q]));
    for (const { sessionId, runId } of pairs) {
      const key = `${sessionId}\u0000${runId}`;
      const title = titles.get(sessionId);
      const q = questions.get(key);
      const question = q?.content;
      const no = Number(q?.question_no);
      if (title !== undefined || q !== undefined) {
        out.set(key, {
          ...(title !== undefined ? { title } : {}),
          ...(question ? { question } : {}),
          ...(Number.isInteger(no) && no > 0 ? { no } : {}),
        });
      }
    }
    return out;
  }

  /** Conversation titles for usage rows (deleted conversations are skipped). */
  sessionTitles(ids: string[]): Map<string, string> {
    const wanted = new Set(ids.map((id) => sanitizeId(id)).filter((id): id is string => Boolean(id)));
    const out = new Map<string, string>();
    if (!wanted.size) return out;
    for (const s of this.database.list()) if (wanted.has(s.id) && typeof s.title === 'string') out.set(s.id, s.title);
    return out;
  }

  setWorkspaceProject(id: string, workspaceProjectId: string | null): SessionRecord | null {
    const rec = this.load(id);
    if (!rec) return null;
    rec.workspace_project_id = workspaceProjectId ? sanitizeId(workspaceProjectId) : null;
    rec.workspace_binding_explicit = true;
    // A different binding must not retain grants/relative bases from the old folder.
    rec.allowed_paths = [];
    // Binding is not conversation activity: preserve ordering within its owner.
    this.save(rec);
    return rec;
  }

  getPinnedInstructions(id: string): string[] {
    return normalizePinnedInstructions(this.loadMeta(id)?.pinned_instructions) ?? [];
  }

  /** Standing instructions are not conversation activity: ordering/auto-archive stay unchanged. */
  setPinnedInstructions(id: string, items: unknown): string[] | null {
    const rec = this.load(id);
    if (!rec) return null;
    const list = normalizePinnedInstructions(items);
    if (list) rec.pinned_instructions = list;
    else delete rec.pinned_instructions;
    this.save(rec);
    return list ?? [];
  }

  setPreferredModel(id: string, model: string): SessionRecord | null {
    const rec = this.load(id);
    if (!rec) return null;
    const normalized = model.trim();
    if (!normalized || normalized.length > 240) return null;
    rec.preferred_model = normalized;
    rec.updated_at = new Date().toISOString();
    this.save(rec);
    return rec;
  }

  setScopeSettings(
    id: string,
    patch: { preferred_model?: string | null; allowed_paths?: string[] },
  ): SessionRecord | null {
    const rec = this.load(id);
    if (!rec) return null;
    if (patch.preferred_model !== undefined) {
      const model = patch.preferred_model?.trim();
      if (model) rec.preferred_model = model.slice(0, 240);
      else delete rec.preferred_model;
    }
    if (patch.allowed_paths !== undefined) {
      const roots = [...new Set(
        patch.allowed_paths
          .map((entry) => String(entry ?? '').trim())
          .filter((entry) => entry && path.isAbsolute(entry))
          .map((entry) => path.resolve(entry)),
      )];
      if (roots.length) rec.allowed_paths = roots;
      else delete rec.allowed_paths;
    }
    rec.updated_at = new Date().toISOString();
    this.save(rec);
    return rec;
  }

  /** Mark the latest Plan reply as handed off to `builtSessionId` (Build offer stays hidden on reload). */
  markPlanBuilt(id: string, builtSessionId: string): boolean {
    const rec = this.load(id);
    const last = rec?.messages[rec.messages.length - 1];
    const target = sanitizeId(builtSessionId);
    if (!rec || !last || last.role !== 'assistant' || !target) return false;
    last.plan_built_session_id = target;
    this.save(rec);
    return true;
  }

  /** Metadata-only write: the transcript is neither read nor rewritten (B22). */
  setExecutionPolicy(id: string, policy: ExecutionPolicy): Omit<SessionRecord, 'messages'> | null {
    const rec = this.loadMeta(id);
    if (!rec) return null;
    assertChatRunWritable(rec.id);
    rec.execution_policy = normalizeExecutionPolicy(policy);
    rec.updated_at = new Date().toISOString();
    if (!this.database.saveMeta(rec)) return null;
    return rec;
  }

  /** Attach provider-reported token usage to the most recent assistant message. */
  setLastAssistantUsage(
    id: string,
    usage: { input_tokens?: number; output_tokens?: number },
  ): boolean {
    const safe = sanitizeId(id);
    if (!safe) return false;
    assertChatRunWritable(safe);
    return this.database.setLastAssistantUsage(safe, usage);
  }

  responsesState(
    id: string,
    providerId: string,
    modelId: string,
    mode: ResponsesStateMode,
    lane = 'chat',
  ): ResponsesContinuationState {
    const safe = sanitizeId(id);
    const current = safe ? this.database.responsesState(safe, lane) : null;
    if (
      current?.version === 1
      && current.provider_id === providerId
      && current.model_id === modelId
      && current.mode === mode
    ) {
      return structuredClone(current);
    }
    return {
      version: 1,
      mode,
      provider_id: providerId,
      model_id: modelId,
      next_message_index: 0,
      updated_at: new Date().toISOString(),
    };
  }

  saveResponsesState(id: string, state: ResponsesContinuationState, lane = 'chat'): void {
    // Called after every model round trip: write one state row, never the transcript.
    const now = new Date().toISOString();
    const safe = sanitizeId(id);
    assertChatRunWritable(safe ?? id);
    if (safe && this.database.saveResponsesState(safe, lane, state, now)) return;
    const rec = this.ensure(id);
    this.database.saveResponsesState(rec.id, lane, state, now);
  }

  /** All continuation lanes of a session (Core-internal; never part of the public record). */
  responsesStates(id: string): Record<string, ResponsesContinuationState> {
    const safe = sanitizeId(id);
    return safe ? this.database.responsesStates(safe) : {};
  }

  /** I-3: drop image-bearing replay chains of lanes whose run finished. Returns lanes changed. */
  dropFinishedReplayImages(id: string, lanes: Iterable<string>): number {
    const safe = sanitizeId(id);
    if (!safe) return 0;
    assertChatRunWritable(safe);
    let changed = 0;
    const now = new Date().toISOString();
    for (const lane of new Set(lanes)) {
      const state = this.database.responsesState(safe, lane);
      const next = state ? dropReplayImages(state, now) : null;
      if (next && this.database.saveResponsesState(safe, lane, next, now)) changed += 1;
    }
    return changed;
  }

  clearResponsesState(id: string, lane?: string): void {
    const safe = sanitizeId(id);
    if (!safe) return;
    assertChatRunWritable(safe);
    this.database.clearResponsesStates(safe, lane, new Date().toISOString());
  }

  /** Public API projection: provider continuation/reasoning items stay inside Core. */
  publicRecord(rec: SessionRecord): Omit<SessionRecord, 'responses_state' | 'responses_states'> {
    const {
      responses_state: _privateResponsesState,
      responses_states: _privateResponsesStates,
      ...publicRecord
    } = rec;
    return publicRecord;
  }

  popLastTurn(id: string): { userText?: string; removed: number } | null {
    const rec = this.load(id);
    if (!rec?.messages.length) return null;
    let removed = 0;
    let userText: string | undefined;
    const last = rec.messages[rec.messages.length - 1];
    if (last.role === 'assistant') {
      rec.messages.pop();
      removed += 1;
    }
    const trailing = rec.messages[rec.messages.length - 1];
    if (trailing?.role === 'user') {
      userText = trailing.content;
      rec.messages.pop();
      removed += 1;
      const prevUser = [...rec.messages].reverse().find((m) => m.role === 'user');
      rec.title = prevUser?.content.trim().slice(0, 48) || '새 대화';
    }
    if (!removed) return null;
    // Undo creates a branch. A provider-side response chain cannot be rewound safely.
    rec.updated_at = new Date().toISOString();
    this.save(rec, { clearResponsesStates: true });
    return { userText, removed };
  }

  /** Compact public projection used by workspace trees and settings responses. */
  getSummary(rec: SessionRecord): SessionSummary {
    return {
      id: rec.id,
      title: rec.title,
      updated_at: rec.updated_at,
      message_count: rec.messages.length,
      project_id: rec.project_id ?? null,
      workspace_project_id: rec.workspace_project_id ?? null,
      preferred_model: rec.preferred_model,
      allowed_paths: rec.allowed_paths ?? [],
      archived: rec.archived === true,
    };
  }

  private save(rec: SessionRecord, opts?: { clearResponsesStates?: boolean }): void {
    assertChatRunWritable(rec.id);
    this.database.save(rec, opts);
  }
}

function sanitizeId(id: string): string | null {
  const s = id.trim().slice(0, 64);
  if (!/^[a-zA-Z0-9_-]+$/.test(s)) return null;
  return s;
}

/** Location is the single scope source after a move: drop per-chat folder links and path grants. */
function clearLocationOverrides(rec: SessionRecord): void {
  rec.workspace_project_id = null;
  delete rec.workspace_binding_explicit;
  delete rec.allowed_paths;
}
