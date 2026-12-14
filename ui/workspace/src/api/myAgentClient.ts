/** MY Agent API client — Vite proxies these to :10200 */

import { confirmDialog } from '../lib/confirmDialog';
import { dismissUserNotification, showUserNotification } from '../lib/userNotifications';
import { durableRemoveItem, durableSetItem } from '../lib/durableUiState';

const SESSION_KEY = 'my-agent-workspace-session';
const LEGACY_SESSION_KEY = 'cqr-workspace-session';
const PINNED_KEY = 'my-agent-workspace-pinned-sessions';
const LEGACY_PINNED_KEY = 'cqr-workspace-pinned-sessions';
// 서버 프로토콜이 전환될 때까지 유지하는 유일한 레거시 제품명 경계입니다.
const SESSION_HEADER = 'X-CQR-Session';

/** Sticky, single-step tool approval — no backdrop/Esc/Enter shortcuts. */
type ToolApprovalAccess = 'operation' | 'external_read' | 'external_write' | 'network' | 'remote_exec';

async function askToolApprovalDecision(
  summary: string,
  danger: boolean,
  details?: {
    access?: ToolApprovalAccess;
    targets?: string[];
    expires?: 'once' | 'run';
    /** Which conversation asked — several chats may wait for approval at once. */
    sessionTitle?: string;
    /** Debug mode: the agent asks the user to reproduce; same card, different wording. */
    kind?: 'repro' | 'budget-steps' | 'budget-time';
    timeoutMs?: number;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const sticky = {
    allowBackdropDismiss: false,
    allowEscapeDismiss: false,
    allowEnterConfirm: false,
    autoFocusConfirm: false,
  } as const;

  const accessLabel = details?.access === 'external_read'
    ? '워크스페이스 외부 읽기'
    : details?.access === 'external_write'
      ? '워크스페이스 외부 쓰기'
      : details?.access === 'network'
        ? '외부 네트워크 접근'
        : details?.access === 'remote_exec'
          ? '원격 서버 명령 실행'
          : '도구 실행';
  const targetText = details?.targets?.length
    ? `\n\n대상:\n${details.targets.slice(0, 5).map((target) => `• ${target}`).join('\n')}`
    : '';
  const expiryText = details?.expires === 'run'
    ? '\n\n허용 범위: 현재 작업이 끝날 때까지 해당 위치의 읽기만 허용'
    : '\n\n허용 범위: 이번 실행 1회';
  const repro = details?.kind === 'repro';
  const budgetTitle = details?.kind === 'budget-time' ? '작업 시간 점검'
    : details?.kind === 'budget-steps' ? '단계 예산 연장' : undefined;
  const reproMinutes = details?.timeoutMs ? Math.round(details.timeoutMs / 60_000) : 0;
  const approvalMessage = repro
    ? `${summary}\n\n재현을 마친 뒤 「재현 완료」를 눌러 주세요. 기록은 앱이 직접 읽습니다.${reproMinutes ? `\n${reproMinutes}분 안에 누르지 않으면 취소됩니다.` : ''}`
    : budgetTitle ? `${summary}\n\n계속하지 않으면 이번 작업을 여기서 멈춥니다.`
      : `${accessLabel}\n\n${summary}${targetText}${expiryText}`;
  const sessionTitle = details?.sessionTitle?.trim();
  const context = sessionTitle ? `대화: ${sessionTitle}` : undefined;
  const notificationId = showUserNotification({
    kind: 'approval',
    title: budgetTitle ?? (repro ? '재현이 필요합니다' : danger ? '위험 작업 승인이 필요합니다' : '승인이 필요합니다'),
    message: context ? `${context}\n${summary}` : summary,
    persistent: true,
    actionLabel: '검토하기',
    system: 'always',
  });
  try {
    return await confirmDialog({
      signal,
      title: budgetTitle ?? (repro ? '재현 요청' : danger ? '위험 작업 승인' : '접근 승인'),
      message: `${danger ? '[위험] ' : ''}${approvalMessage}`,
      context,
      danger,
      confirmLabel: budgetTitle ? (details?.kind === 'budget-time' ? '계속 진행' : '단계 늘리기') : repro ? '재현 완료' : '승인',
      cancelLabel: budgetTitle ? '여기서 멈추기' : repro ? '취소' : '거절',
      presentation: 'approval',
      ...sticky,
    });
  } finally {
    dismissUserNotification(notificationId);
  }
}

export type ChatApiMode =
  | 'chat'
  | 'web_dev'
  | 'image_gen'
  | 'deep_research'
  | string;

export interface SessionSummary {
  id: string;
  title: string;
  updated_at: string;
  message_count: number;
  project_id?: string | null;
  workspace_project_id?: string | null;
  preferred_model?: string;
  effective_preferred_model?: string;
  allowed_paths?: string[];
  archived?: boolean;
}

export interface ApplicationNotice {
  kind: 'continuation' | 'failure' | 'debug';
  /** Machine reason from core; title/message are display text only. */
  reason?: ApplicationNoticeReason;
  title: string;
  message: string;
  model?: string;
  elapsedMs?: number;
  step?: number;
}

export const APPLICATION_NOTICE_REASONS = [
  'resume_cap', 'step_limit', 'task_deadline', 'host_limit', 'model_no_answer', 'stopped_by_rule',
] as const;
export type ApplicationNoticeReason = typeof APPLICATION_NOTICE_REASONS[number];

/** Why the server stopped a run: the stop button, the whole-task deadline, or app exit. */
export type RunStopReason = 'user' | 'deadline' | 'shutdown';

/** Structured run state the server announces at the start of a stream. */
export interface RunStateEvent {
  state: 'running';
  startedAt?: number;
  deadlineAt?: number;
}

export interface SessionMessage {
  role: 'user' | 'assistant';
  run_id?: string;
  reply_to_run_id?: string;
  status?: 'completed' | 'stopped';
  content: string;
  at: string;
  model?: string;
  /** Composer selection, kept after `model` is rewritten to the provider id. */
  selected_model?: string;
  mode?: string;
  image_urls?: string[];
  /** Provider async video job (job id + status) for retrieve-without-regenerate. */
  video_job?: { job_id: string; status: VideoJobRef['status']; error?: string };
  /** Normalized public reasoning/work log tied to this exact assistant response. */
  reasoning?: {
    version: 1;
    format: 'public_summary';
    content: string;
    model?: string;
  };
  /** Persisted public model work log received through SSE `thought` events. */
  thought?: string;
  workspace_behavior?: WorkspaceBehavior;
  plan_constraints_locked?: boolean;
  /** Plan reply already handed off to this Build conversation. */
  plan_built_session_id?: string;
  tool_activity?: import('../types').ToolActivity[];
  /** Interleaved response/tool order (CQR_PA #6); absent on legacy messages. */
  work_timeline?: import('../types').WorkTimelineItem[];
  attachments?: { id: string; name: string; mime: string; url: string }[];
  /** Host/application notice, never model-authored chat content. */
  application_notice?: ApplicationNotice;
  /** Provider-reported token usage (and billed USD for image/video replies) for this assistant response. */
  usage?: { input_tokens?: number; output_tokens?: number; cost_usd?: number };
}

export interface SessionRecord {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: SessionMessage[];
  /** Server-side run still holding this conversation (absent when idle). */
  active_run?: SessionActiveRun;
  project_id?: string | null;
  /** Per-conversation execution binding; independent of tree membership. */
  workspace_project_id?: string | null;
  workspace_binding_explicit?: boolean;
  preferred_model?: string;
  effective_preferred_model?: string;
  allowed_paths?: string[];
  execution_policy?: ExecutionPolicy;
  /** 작업 → 할 일 → 고정 지침, stored on the conversation record. */
  pinned_instructions?: string[];
  /** Present only for `fetchSession(id, { recent })`: cursor for older messages. */
  messages_page?: SessionMessagesCursor;
  /** Stored size of this conversation (absent on older cores). */
  storage?: ConversationStorage | null;
}

/** Stored size of one conversation; `large` and `threshold_bytes` come from the core limits ledger. */
export interface ConversationStorage {
  bytes: number;
  threshold_bytes: number;
  large: boolean;
  largest_message_bytes: number;
}

export interface SessionMessagesCursor {
  has_more: boolean;
  /** Exclusive sequence cursor for `GET /sessions/:id/messages?before=`. */
  next_before: number | null;
}

export interface SessionActiveRun {
  run_id: string;
  /** running = 작업 중, stopping = 중지 요청 후 마무리 중 */
  state: 'running' | 'stopping';
  cancelling_ms?: number;
  active_tools: { name: string; elapsed_ms: number }[];
  /** Uncommitted in-flight assistant reply; never part of `messages`. */
  draft?: SessionMessage;
  /** N7: last progress line, run clock and the approval card the run waits on. */
  status?: string;
  started_at?: number;
  deadline_at?: number;
  pending_approval?: PendingRunApproval;
}

/** An approval card of a run this view does not stream (reopened mid-run). */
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
  expires_at: number;
}

/** Live runs on the server (chat, scheduled, API) — a reloaded view re-adopts its chat runs. */
export async function fetchActiveChatRuns(): Promise<Array<{ session_id: string; run_id: string; kind: string }>> {
  const res = await fetch('/system/runs/active', { cache: 'no-store' });
  if (!res.ok) throw new Error(`실행 중 작업 조회 실패 (${res.status})`);
  const data = await res.json().catch(() => ({})) as { runs?: unknown };
  if (!Array.isArray(data.runs)) return [];
  return data.runs.flatMap((row) => {
    const r = row as { session_id?: unknown; run_id?: unknown; kind?: unknown };
    return typeof r.session_id === 'string' && typeof r.run_id === 'string'
      ? [{ session_id: r.session_id, run_id: r.run_id, kind: typeof r.kind === 'string' ? r.kind : 'chat' }]
      : [];
  });
}

/**
 * Show the card of a run this view reopened (N7) and send the answer. Same card and wording as
 * the stream path; closes shortly before the server stops waiting. Returns the status line.
 */
export async function answerPendingRunApproval(card: PendingRunApproval, signal?: AbortSignal): Promise<string> {
  const access = ['operation', 'external_read', 'external_write', 'network', 'remote_exec'].includes(String(card.access))
    ? card.access as ToolApprovalAccess : undefined;
  const budgetKind = card.tool === 'step_budget'
    ? (card.budget_trigger === 'time' ? 'budget-time' as const : 'budget-steps' as const) : undefined;
  const kind = budgetKind ?? (card.kind === 'repro' ? 'repro' as const : undefined);
  const remaining = Math.max(0, card.expires_at - Date.now());
  const ctl = new AbortController();
  const forward = () => ctl.abort();
  signal?.addEventListener('abort', forward, { once: true });
  let timedOut = false;
  const timer = window.setTimeout(() => { timedOut = true; ctl.abort(); }, Math.max(1_000, remaining - 2_000));
  let approved = false;
  try {
    approved = await askToolApprovalDecision(card.summary || card.tool, Boolean(card.danger), {
      access, targets: card.targets, expires: card.expires === 'run' || card.expires === 'once' ? card.expires : undefined,
      sessionTitle: card.session_title, kind, timeoutMs: remaining || undefined,
    }, ctl.signal);
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', forward);
  }
  if (signal?.aborted) return '';
  const ack = await fetch('/chat/tool-approval', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: card.id, approved }),
  }).catch(() => null);
  const expired = timedOut || ack?.status === 404;
  if (kind === 'repro') return expired ? '재현 대기 시간이 지나 취소됨' : approved ? '재현 완료 · 기록 분석 중…' : '재현 취소됨';
  if (budgetKind) return expired ? '점검 응답 시간이 지났습니다' : approved ? '계속 진행합니다…' : '여기서 멈춥니다';
  return expired ? '승인 대기 시간이 지나 거절됨' : approved ? '승인됨 · 계속…' : '거절됨';
}

export type ReasoningLevel = 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AgentAutopilotMode = 'auto' | 'on' | 'off';
export type ApprovalLevel = 'ask' | 'delegate' | 'autopilot';
export type WorkspaceBehavior = 'agent' | 'plan' | 'ask' | 'debug';
export interface ExecutionPolicy {
  reasoning: ReasoningLevel;
  autopilot: AgentAutopilotMode;
  approval: ApprovalLevel;
  workspace_behavior?: WorkspaceBehavior;
}
export interface EffectiveExecutionPolicy {
  reasoning: string | null;
  autopilot: boolean;
  approval: ApprovalLevel;
}

export interface SkillListItem {
  id: string;
  label: string;
  mode: string;
  source: 'bundled' | 'user' | 'organization';
  editable: boolean;
  removable?: boolean;
  install_kind?: 'prompt' | 'package';
  description?: string;
  file_count?: number;
  feature?: string;
  selectable?: boolean;
  selector_group?: string;
  selector_order?: number;
  anchors_ko?: string[];
  anchors_en?: string[];
}

export interface ProviderPublic {
  id: string;
  name: string;
  kind?: string;
  configured: boolean;
  key_hint?: string;
  wire_api: 'responses' | 'messages' | 'chat_completions';
  wire_api_confirmed: boolean;
  tool_protocol: 'native' | 'text';
  tool_protocol_confirmed: boolean;
  secret_storage: 'local_encrypted';
  secret_backend?: 'windows-dpapi' | 'macos-keychain' | 'memory-test';
  base_url?: string;
  model_id?: string;
  default_model?: string;
  custom?: boolean;
  user_defined?: boolean;
  compatibility?: 'openai' | 'anthropic';
  is_default?: boolean;
  note?: string;
}

export interface AutomationTaskTrigger {
  type: 'time' | 'sequence' | 'on_action' | 'condition' | 'manual';
  config: Record<string, unknown>;
}

export interface AutomationTask {
  id: string;
  name: string;
  description: string;
  instruction: string;
  triggers: AutomationTaskTrigger[];
  enabled: boolean;
  next_run_at: string | null;
  misfire_policy: 'skip' | 'run_once';
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
}

export type AutomationTaskInput = Pick<AutomationTask, 'name' | 'description' | 'instruction' | 'triggers' | 'enabled' | 'misfire_policy'>;

export type AutomationScheduleMode = 'manual' | 'recurring' | 'once';

export interface AutomationRun {
  id: string;
  task_id: string;
  source: 'scheduled' | 'manual' | 'action';
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  outcome?: 'success' | 'warning' | 'failed' | 'blocked' | null;
  started_at: string | null;
  finished_at: string | null;
  result_text: string | null;
  error: string | null;
  created_at: string;
}

export function buildAutomationTriggers(input: {
  mode: AutomationScheduleMode;
  dailyTime?: string;
  weekdays?: number[];
  onceAt?: string;
}): AutomationTaskTrigger[] {
  if (input.mode === 'manual') return [{ type: 'manual', config: {} }];
  if (input.mode === 'once') {
    const at = input.onceAt?.trim();
    if (!at) throw new Error('한 번 실행 시각을 선택하세요.');
    const parsed = new Date(at);
    if (Number.isNaN(parsed.getTime())) throw new Error('실행 시각 형식이 올바르지 않습니다.');
    if (parsed.getTime() <= Date.now()) throw new Error('실행 시각은 현재 이후여야 합니다.');
    return [{ type: 'time', config: { at: parsed.toISOString() } }];
  }
  const dailyTime = input.dailyTime?.trim() ?? '';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) throw new Error('실행 시각을 HH:MM 형식으로 입력하세요.');
  const weekdays = (input.weekdays ?? []).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7);
  if (weekdays.length === 0) throw new Error('반복 요일을 하나 이상 선택하세요.');
  return [{ type: 'time', config: { daily_time: dailyTime, weekdays } }];
}

export async function listAutomationTasks(): Promise<AutomationTask[]> {
  const res = await fetch('/automations/tasks', { cache: 'no-store' });
  if (!res.ok) throw new Error(`자동화 작업을 불러오지 못했습니다. (${res.status})`);
  const payload = await res.json() as { tasks?: AutomationTask[] };
  return Array.isArray(payload.tasks) ? payload.tasks : [];
}

export async function saveAutomationTask(input: AutomationTaskInput, id?: string): Promise<AutomationTask> {
  const res = await fetch(id ? `/automations/tasks/${encodeURIComponent(id)}` : '/automations/tasks', {
    method: id ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`자동화 작업을 저장하지 못했습니다. (${res.status})`);
  return res.json() as Promise<AutomationTask>;
}

export async function setAutomationTaskEnabled(id: string, enabled: boolean): Promise<AutomationTask> {
  const res = await fetch(`/automations/tasks/${encodeURIComponent(id)}/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error(`자동화 작업 상태를 변경하지 못했습니다. (${res.status})`);
  return res.json() as Promise<AutomationTask>;
}

export async function runAutomationTask(id: string): Promise<void> {
  const res = await fetch(`/automations/tasks/${encodeURIComponent(id)}/run`, { method: 'POST' });
  if (!res.ok) throw new Error(`자동화 작업을 실행하지 못했습니다. (${res.status})`);
}

export async function deleteAutomationTask(id: string): Promise<void> {
  const res = await fetch(`/automations/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`자동화 작업을 삭제하지 못했습니다. (${res.status})`);
}

/**
 * Cancel a queued run, or stop a running one (core answers 202 `stopping`: the run ends as
 * 'cancelled' with the stop reason once it has finished stopping).
 */
export async function cancelAutomationRun(id: string): Promise<'cancelled' | 'stopping'> {
  const res = await fetch(`/automations/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
  if (res.status === 409) throw new Error('이미 종료된 실행은 취소할 수 없습니다.');
  if (!res.ok) throw new Error(`자동화 실행을 취소하지 못했습니다. (${res.status})`);
  return res.status === 202 ? 'stopping' : 'cancelled';
}

export async function clearAutomationFeed(scope: 'read' | 'all' = 'read'): Promise<number> {
  const res = await fetch(`/automations/feed?scope=${encodeURIComponent(scope)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`자동화 뉴스피드를 정리하지 못했습니다. (${res.status})`);
  const payload = await res.json() as { removed?: number };
  return typeof payload.removed === 'number' ? payload.removed : 0;
}

export async function markAutomationFeedRead(): Promise<number> {
  const res = await fetch('/automations/feed/read', { method: 'POST' });
  if (!res.ok) throw new Error(`자동화 알림을 읽음 처리하지 못했습니다. (${res.status})`);
  const payload = await res.json() as { marked?: number };
  return typeof payload.marked === 'number' ? payload.marked : 0;
}

export async function listAutomationRuns(limit = 50): Promise<AutomationRun[]> {
  const res = await fetch(`/automations/runs?limit=${encodeURIComponent(String(limit))}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`자동화 실행 기록을 불러오지 못했습니다. (${res.status})`);
  const payload = await res.json() as { runs?: AutomationRun[] };
  return Array.isArray(payload.runs) ? payload.runs : [];
}

export interface AutomationFeedAttachment {
  name: string;
  path?: string;
  mime?: string;
  size?: number;
  browser_url?: string;
}

export interface AutomationFeedItem {
  id: string;
  kind: 'result' | 'error' | 'status';
  outcome?: 'success' | 'warning' | 'failed' | 'blocked';
  /** 상태 알림 세부 사유(건너뜀/만료/중단). */
  status_reason?: 'skipped_offline' | 'expired_offline' | 'interrupted';
  scheduled_at?: string;
  title: string;
  message: string;
  attachments: AutomationFeedAttachment[];
  created_at: string;
  read_at: string | null;
}

export async function listAutomationFeed(limit = 30): Promise<AutomationFeedItem[]> {
  const res = await fetch(`/automations/feed?limit=${encodeURIComponent(String(limit))}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`자동화 자료를 불러오지 못했습니다. (${res.status})`);
  const payload = await res.json() as { items?: AutomationFeedItem[] };
  return Array.isArray(payload.items) ? payload.items : [];
}

/** Unread result/error count for the dock badge (no feed payload). */
export async function countAutomationFeedUnread(): Promise<number> {
  const res = await fetch('/automations/feed/unread-count', { cache: 'no-store' });
  if (!res.ok) throw new Error(`자동화 알림 수를 불러오지 못했습니다. (${res.status})`);
  const payload = await res.json() as { unread?: number };
  return typeof payload.unread === 'number' ? payload.unread : 0;
}

export function getStoredSessionId(): string | null {
  const stored = localStorage.getItem(SESSION_KEY);
  if (stored) return stored;
  const legacy = localStorage.getItem(LEGACY_SESSION_KEY);
  if (legacy) durableSetItem(SESSION_KEY, legacy);
  return legacy;
}

export function setStoredSessionId(id: string): void {
  durableSetItem(SESSION_KEY, id);
  localStorage.removeItem(LEGACY_SESSION_KEY);
}

export function clearStoredSessionId(): void {
  durableRemoveItem(SESSION_KEY);
  localStorage.removeItem(LEGACY_SESSION_KEY);
}

export function getPinnedSessionIds(): string[] {
  try {
    const stored = localStorage.getItem(PINNED_KEY);
    const legacy = stored === null ? localStorage.getItem(LEGACY_PINNED_KEY) : null;
    if (legacy !== null) durableSetItem(PINNED_KEY, legacy);
    const raw = JSON.parse(stored ?? legacy ?? '[]');
    return Array.isArray(raw) ? raw.map(String) : [];
  } catch {
    return [];
  }
}

export function setPinnedSessionIds(ids: string[]): void {
  durableSetItem(PINNED_KEY, JSON.stringify(ids));
  localStorage.removeItem(LEGACY_PINNED_KEY);
}

export interface StreamHandlers {
  isCurrent?: () => boolean;
  onToolActivity?: (row: import('../types').ToolActivity) => void;
  onStatus?: (text: string) => void;
  /** Structured run state (`run_state`): the server accepted the run and its whole-task clock. */
  onRunState?: (state: RunStateEvent) => void;
  /** `reset`: first text of a later agent step — replaces the previous step's text (N7). */
  onToken?: (text: string, reset?: boolean) => void;
  onContentReplace?: (text: string) => void;
  onImage?: (url: string) => void;
  /** Provider video job stored with the reply (「결과 다시 받기」 when pending). */
  onVideoJob?: (job: VideoJobRef) => void;
  onCode?: (label: string, text: string) => void;
  /** Workspace disk mutate paths from code agent (Preview「코드」auto-open). */
  onWorkspaceMutate?: (paths: string[]) => void;
  onThought?: (text: string) => void;
  onToolComplete?: (event: { tool: string; ok: boolean; durationMs: number }) => void;
  onExecutionPolicy?: (policy: {
    requested: ExecutionPolicy;
    effective: EffectiveExecutionPolicy;
  }) => void;
  /** Context budget snapshot from history compress (ChatPane gauge). */
  onContextBudget?: (snap: {
    usedChars?: number;
    budgetChars?: number;
    contextLength?: number;
    effectiveContextLength?: number;
    compressed?: boolean;
    fallback128k?: boolean;
    modelId?: string | null;
    foldedTurns?: number;
  }) => void;
  onDone?: (info: {
    model?: string;
    mode?: string;
    mutatedPaths?: string[];
    checkpointId?: string;
    planConstraintsLocked?: boolean;
    /** Server saved this reply as a Plan reply (Build may be offered). */
    planBuildOffer?: boolean;
    lastProcessedTokens?: number;
    usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
    applicationNotice?: ApplicationNotice;
    /** Terminal `stopped` event: the run ended by a stop, not by an answer. */
    stopped?: boolean;
    stopReason?: RunStopReason;
    /** Reason text for system stops (deadline / app exit). */
    stopNotice?: string;
  }) => void;
  onError?: (message: string) => void;
  signal?: AbortSignal;
}

function parseUsageEvent(raw: unknown): { inputTokens?: number; outputTokens?: number; costUsd?: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const out: { inputTokens?: number; outputTokens?: number; costUsd?: number } = {};
  if (typeof record.input_tokens === 'number') out.inputTokens = record.input_tokens;
  if (typeof record.output_tokens === 'number') out.outputTokens = record.output_tokens;
  if (typeof record.cost_usd === 'number' && Number.isFinite(record.cost_usd)) out.costUsd = record.cost_usd;
  return out.inputTokens === undefined && out.outputTokens === undefined && out.costUsd === undefined ? undefined : out;
}

export interface PickerModel {
  id: string;
  label: string;
  access_mode?: 'auto' | 'managed' | 'byok' | 'local';
  provider_id?: string;
  reasoning_capability?: {
    supported_efforts: Array<Exclude<ReasoningLevel, 'auto'>>;
    auto_behavior: 'app_resolved' | 'omit';
    source: 'family' | 'fallback' | 'openrouter';
  };
  chat_capability?: { tools?: boolean; input_modalities?: string[] };
  /** Provider input/output price tier. For `auto`: the resolved model. */
  cost_tier?: 'ultra_premium' | 'premium' | 'standard' | 'unknown';
  /** `video` = catalog video model (not a language model). */
  category?: string;
  /** Image/video option contract from core (provider descriptors + data labels/defaults). */
  media_options?: MediaOptionsContract;
}

export type MediaOptionValue = string | number | boolean;
export interface MediaOptionSpec {
  name: string;
  type: 'enum' | 'range' | 'integer' | 'boolean' | 'text';
  values?: (string | number)[];
  min?: number;
  max?: number;
  label?: string;
}
export interface MediaOptionsContract {
  kind: 'image' | 'video';
  source: 'openrouter' | 'declared';
  options: MediaOptionSpec[];
  defaults?: Record<string, MediaOptionValue>;
  references?: { min: number; max: number };
  frame_images?: string[];
  pricing_skus?: Record<string, string>;
}

export async function fetchModelPicker(refreshRemote = false): Promise<{
  models: PickerModel[];
  default_id?: string;
  remote_errors?: Record<string, string>;
  premium_model_ids: string[];
  ultra_premium_model_ids: string[];
  pricing_warming: boolean;
}> {
  const res = await fetch(`/models/picker${refreshRemote ? '?refresh=1' : ''}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`모델 목록을 불러오지 못했습니다 (${res.status})`);
  const data = await res.json();
  const raw = Array.isArray(data.options)
    ? data.options
    : Array.isArray(data.models)
      ? data.models
      : Array.isArray(data.items)
        ? data.items
        : [];
  const models: PickerModel[] = raw
    .map(
      (m: {
        id?: string;
        value?: string;
        label?: string;
        name?: string;
        access_mode?: 'auto' | 'managed' | 'byok' | 'local';
        provider_id?: string;
        reasoning_capability?: PickerModel['reasoning_capability'];
        chat_capability?: PickerModel['chat_capability'];
        cost_tier?: PickerModel['cost_tier'];
        category?: string;
        media_options?: MediaOptionsContract;
      }) => ({
        id: String(m.value ?? m.id ?? ''),
        label: String(m.label ?? m.name ?? m.value ?? m.id ?? ''),
        access_mode: m.access_mode,
        provider_id: m.provider_id,
        reasoning_capability: m.reasoning_capability,
        chat_capability: m.chat_capability,
        cost_tier: m.cost_tier,
        category: m.category,
        ...(m.media_options && Array.isArray(m.media_options.options) ? { media_options: m.media_options } : {}),
      }),
    )
    .filter((m: PickerModel) => m.id);
  const hintDefault =
    data.mode_hints?.chat?.value ??
    data.mode_hints?.web_dev?.value ??
    models.find((m) => m.id !== 'auto')?.id;
  return {
    models,
    default_id: data.default_id ?? data.default ?? hintDefault,
    remote_errors: data.remote_model_errors,
    premium_model_ids: Array.isArray(data.premium_model_ids) ? data.premium_model_ids.map(String) : [],
    ultra_premium_model_ids: Array.isArray(data.ultra_premium_model_ids) ? data.ultra_premium_model_ids.map(String) : [],
    pricing_warming: data.pricing_warming === true,
  };
}

export async function fetchLicense(): Promise<{ mode: string; features: string[] }> {
  const res = await fetch('/license/status');
  if (!res.ok) throw new Error(`라이선스 확인 실패 (${res.status})`);
  const data = await res.json();
  return {
    mode: data.mode ?? 'unknown',
    features: data.features ?? [],
  };
}

export interface AgentHealthPayload {
  ok: boolean;
  product: string;
  version: string;
  cqr_root: string;
  port: number;
}

export async function fetchAgentHealth(): Promise<AgentHealthPayload> {
  const res = await fetch('/health', { cache: 'no-store' });
  if (!res.ok) throw new Error(`상태 확인 실패 (${res.status})`);
  const data = (await res.json()) as AgentHealthPayload;
  if (!data.cqr_root?.trim()) throw new Error('설치 폴더 경로를 확인하지 못했습니다.');
  return data;
}

export interface SetupStatusPayload {
  needs_license: boolean;
  license_mode: string;
  org_id?: string;
  activation_mode: 'central' | 'none';
  activation_server_url?: string | null;
  activation_error?: string | null;
}

export async function fetchSetupStatus(): Promise<SetupStatusPayload> {
  const res = await fetch('/setup/status');
  if (!res.ok) throw new Error(`설정 상태 확인 실패 (${res.status})`);
  return (await res.json()) as SetupStatusPayload;
}

export interface OptionalRuntimeCatalogFeature {
  id: string;
  label: string;
  summary: string;
  detail?: string;
}

export interface OptionalRuntimeStatusItem {
  id: string;
  label: string;
  summary: string;
  detail?: string;
  size_hint?: string;
  selected: boolean;
  installed: boolean;
  missing_markers: string[];
}

export interface OptionalRuntimesPayload {
  busy: boolean;
  readerExternal: boolean;
  readerBroken: boolean;
  catalog: {
    core_features: OptionalRuntimeCatalogFeature[];
    license_features: OptionalRuntimeCatalogFeature[];
    later_streams: OptionalRuntimeCatalogFeature[];
    optional_runtimes: OptionalRuntimeCatalogFeature[];
  };
  selection: { selected: string[]; skipped: string[] };
  optionals: OptionalRuntimeStatusItem[];
}

export async function fetchOptionalRuntimes(): Promise<OptionalRuntimesPayload> {
  const res = await fetch('/setup/optional-runtimes');
  if (!res.ok) throw new Error(`기능 목록을 불러오지 못했습니다 (${res.status})`);
  return (await res.json()) as OptionalRuntimesPayload;
}

export interface OptionalRuntimeInstallResult {
  ok: boolean;
  installed: string[];
  failed?: { id: string; label: string; reason: string }[];
  log: string;
}

export async function installOptionalRuntimes(ids: string[]): Promise<OptionalRuntimeInstallResult> {
  const res = await fetch('/setup/optional-runtimes/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, confirmed: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `기능 설치 실패 (${res.status})`);
  return data as OptionalRuntimeInstallResult;
}

export async function ensureSession(): Promise<string> {
  const existing = localStorage.getItem(SESSION_KEY);
  if (existing) {
    const check = await fetch(`/sessions/${encodeURIComponent(existing)}`);
    if (check.ok) return existing;
    durableRemoveItem(SESSION_KEY);
  }
  return createSession();
}

/** `projectId` is the sidebar location (workspace root, folder, or project); null = 개인 작업. */
export async function createSession(projectId: string | null = null): Promise<string> {
  return (await createSessionRecord(projectId)).rec.id;
}

/**
 * POST /sessions returns the same public record as GET /sessions/:id plus the containing
 * workspace root id, so starting a chat needs one round trip instead of three.
 */
export async function createSessionRecord(
  projectId: string | null = null,
): Promise<{ rec: SessionRecord; workspaceRootProjectId: string | null }> {
  const res = await fetch('/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project_id: projectId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(data.message || data.error || '대화를 준비하지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }
  durableSetItem(SESSION_KEY, data.id);
  const { workspace_root_project_id: rootId, ...rec } = data as SessionRecord & { workspace_root_project_id?: string | null };
  // Older cores omit the field: fall back to the tree lookup.
  const workspaceRootProjectId = rootId === undefined ? await resolveWorkspaceRootProjectId(projectId) : rootId;
  return { rec: rec as SessionRecord, workspaceRootProjectId };
}

export async function importSession(session: unknown, projectId: string | null = null): Promise<SessionSummary> {
  const res = await fetch('/sessions/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, project_id: projectId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw new Error(data.message || data.error || '세션 가져오기 실패');
  durableSetItem(SESSION_KEY, data.id);
  return data as SessionSummary;
}

export type ProjectKind = 'workspace_root' | 'folder' | 'project';
export type ProjectColor = 'gray' | 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'pink';

export interface WorkspaceNode {
  id: string;
  title: string;
  kind: ProjectKind;
  parent_id?: string | null;
  folder_path?: string | null;
  color?: ProjectColor | null;
  preferred_model?: string | null;
  allowed_paths?: string[];
  sessions: SessionSummary[];
  children: WorkspaceNode[];
  session_count: number;
}

export interface WorkspaceTreePayload {
  dev_workspace_root: string | null;
  active_workspace_project_id: string | null;
  workspace_trees: WorkspaceNode[];
  projects: Array<{
    id: string;
    title: string;
    kind?: ProjectKind;
    color?: ProjectColor | null;
    preferred_model?: string | null;
    allowed_paths?: string[];
    sessions: SessionSummary[];
    session_count: number;
  }>;
  standalone_sessions: SessionSummary[];
  archived_sessions?: SessionSummary[];
}

export async function resolveWorkspaceRootProjectId(projectId: string | null): Promise<string | null> {
  if (!projectId) return null;
  const workspace = await fetchWorkspaceTree();
  const contains = (node: WorkspaceNode): boolean =>
    node.id === projectId || node.children.some(contains);
  return workspace.workspace_trees.find(contains)?.id ?? null;
}

export interface FsBrowseResult {
  path: string | null;
  parent: string | null;
  entries: Array<{ name: string; path: string }>;
}

export async function fetchWorkspaceTree(): Promise<WorkspaceTreePayload> {
  const res = await fetch(`/workspace?_=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`워크스페이스 로드 실패 (${res.status})`);
  return (await res.json()) as WorkspaceTreePayload;
}

export async function createProject(body: {
  title: string;
  kind?: 'folder' | 'project';
  parent_id?: string | null;
}): Promise<{ id: string; title: string; kind?: ProjectKind }> {
  const res = await fetch('/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로젝트 생성 실패 (${res.status})`);
  return data;
}

export async function updateProject(id: string, body: { title?: string; color?: ProjectColor | null }): Promise<void> {
  const res = await fetch(`/projects/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로젝트 수정 실패 (${res.status})`);
}

export async function updateProjectColor(id: string, color: ProjectColor | null): Promise<void> {
  return updateProject(id, { color });
}

/** lift = chats/knowledge move one level up (default); delete = remove chats permanently. */
export async function deleteProject(id: string, mode: 'lift' | 'delete' = 'lift'): Promise<void> {
  const res = await fetch(`/projects/${encodeURIComponent(id)}?mode=${mode}`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `삭제 실패 (${res.status})`);
}

export interface ProjectDeletePreview {
  sessions: number;
  memories: number;
  folders: number;
  target: { id: string; title: string } | null;
}

export async function fetchProjectDeletePreview(id: string): Promise<ProjectDeletePreview> {
  const res = await fetch(`/projects/${encodeURIComponent(id)}/delete-preview`, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `삭제 확인 실패 (${res.status})`);
  return data as ProjectDeletePreview;
}

export type UserMemoryScope = 'global' | 'project' | 'session';

export interface UserMemoryEntry {
  id: string;
  scope: UserMemoryScope;
  project_id?: string | null;
  session_id?: string | null;
  text: string;
  source: 'user' | 'auto';
  enabled: boolean;
  status?: 'active' | 'pending' | 'rejected';
  reason?: string | null;
  source_session_id?: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at?: string | null;
  archived_at?: string | null;
  origin_project_id?: string | null;
  origin_project_title?: string | null;
}

export async function listUserMemory(
  projectId?: string | null,
  sessionId?: string | null,
): Promise<{ global: UserMemoryEntry[]; project: UserMemoryEntry[]; session: UserMemoryEntry[]; archived: UserMemoryEntry[] }> {
  const params = new URLSearchParams();
  if (projectId) params.set('project_id', projectId);
  if (sessionId) params.set('session_id', sessionId);
  const q = params.size ? `?${params.toString()}` : '';
  const res = await fetch(`/memory${q}`, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 로드 실패 (${res.status})`);
  return data as { global: UserMemoryEntry[]; project: UserMemoryEntry[]; session: UserMemoryEntry[]; archived: UserMemoryEntry[] };
}

export async function restoreUserMemory(id: string, target: { scope: 'project' | 'session'; id: string }): Promise<void> {
  const res = await fetch(`/memory/${encodeURIComponent(id)}/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(target),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 복원 실패 (${res.status})`);
}

export async function addUserMemory(body: {
  scope: UserMemoryScope;
  project_id?: string | null;
  session_id?: string | null;
  text: string;
}): Promise<UserMemoryEntry> {
  const res = await fetch('/memory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 추가 실패 (${res.status})`);
  return data as UserMemoryEntry;
}

export async function updateUserMemory(
  id: string,
  patch: { text?: string; enabled?: boolean },
): Promise<void> {
  const res = await fetch(`/memory/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 수정 실패 (${res.status})`);
}

export async function batchUserMemory(body: {
  ids: string[];
  action: 'enable' | 'disable' | 'delete' | 'move';
  project_id?: string | null;
  session_id?: string | null;
  target_scope?: UserMemoryScope;
}): Promise<{ changed: number }> {
  const res = await fetch('/memory/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 일괄 작업 실패 (${res.status})`);
  return data;
}

export async function deleteUserMemory(id: string): Promise<void> {
  const res = await fetch(`/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 삭제 실패 (${res.status})`);
}

export async function approveUserMemory(id: string, patch: { text?: string } = {}): Promise<UserMemoryEntry> {
  const res = await fetch(`/memory/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 승인 실패 (${res.status})`);
  return data as UserMemoryEntry;
}

export async function rejectUserMemory(id: string): Promise<UserMemoryEntry> {
  const res = await fetch(`/memory/${encodeURIComponent(id)}/reject`, { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `메모리 거절 실패 (${res.status})`);
  return data as UserMemoryEntry;
}

export async function updateProjectScopeSettings(
  id: string,
  patch: { preferred_model?: string | null; allowed_paths?: string[] },
): Promise<WorkspaceNode> {
  const res = await fetch(`/projects/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `설정 저장 실패 (${res.status})`);
  return data as WorkspaceNode;
}

export async function updateSessionScopeSettings(
  id: string,
  patch: { preferred_model?: string | null; allowed_paths?: string[] },
): Promise<SessionSummary> {
  const res = await fetch(`/sessions/${encodeURIComponent(id)}/scope-settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `설정 저장 실패 (${res.status})`);
  return data as SessionSummary;
}

export async function setDevWorkspace(root: string): Promise<{
  ok?: boolean;
  active_workspace_project_id?: string;
  message?: string;
}> {
  const res = await fetch('/config/dev-workspace', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dev_workspace_root: root }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `작업 폴더 저장 실패 (${res.status})`);
  return data;
}

export async function browseFs(path?: string): Promise<FsBrowseResult> {
  const q = path ? `?path=${encodeURIComponent(path)}` : '';
  const res = await fetch(`/fs/browse${q}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `폴더 탐색 실패 (${res.status})`);
  return data as FsBrowseResult;
}

export async function listSessions(): Promise<SessionSummary[]> {
  const res = await fetch('/sessions');
  if (!res.ok) throw new Error(`대화 목록을 불러오지 못했습니다 (${res.status})`);
  const data = await res.json();
  return (data.sessions ?? []) as SessionSummary[];
}

export interface SessionTodoItem {
  id: string;
  text: string;
  status: 'pending' | 'doing' | 'done' | 'blocked';
  authoredBy?: 'model';
}

export async function fetchSessionTodos(id: string, signal?: AbortSignal): Promise<SessionTodoItem[]> {
  const res = await fetch(`/sessions/${encodeURIComponent(id)}/todos`, { signal, cache: 'no-store' });
  if (!res.ok) throw new Error(`TODO 조회 실패 (${res.status})`);
  const data = await res.json();
  if (data.sessionId !== id || !Array.isArray(data.todos)) throw new Error('잘못된 TODO 응답');
  return data.todos;
}

/** Full record, or with `recent` only the newest N messages plus `messages_page`. */
export async function fetchSession(id: string, opts?: { recent?: number }): Promise<SessionRecord> {
  const q = opts?.recent ? `?recent=${opts.recent}` : '';
  const res = await fetch(`/sessions/${encodeURIComponent(id)}${q}`);
  if (!res.ok) throw new Error(`대화를 불러오지 못했습니다 (${res.status})`);
  return (await res.json()) as SessionRecord;
}

/** Messages older than the `before` cursor (oldest→newest within the page). */
export async function fetchSessionMessagesPage(
  id: string,
  before: number,
  limit = 40,
): Promise<{ messages: SessionMessage[] } & SessionMessagesCursor> {
  const res = await fetch(
    `/sessions/${encodeURIComponent(id)}/messages?limit=${limit}&before=${before}`,
    { cache: 'no-store' },
  );
  if (!res.ok) throw new Error(`이전 대화 로드 실패 (${res.status})`);
  const data = await res.json();
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    has_more: data.has_more === true,
    next_before: typeof data.next_before === 'number' ? data.next_before : null,
  };
}

/** Newest committed messages plus the live run (if any) — a cheap poll for long conversations. */
export async function fetchSessionTail(
  id: string,
  limit = 1,
): Promise<{ messages: SessionMessage[]; active_run?: SessionRecord['active_run'] }> {
  const res = await fetch(`/sessions/${encodeURIComponent(id)}/messages?limit=${limit}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`대화를 불러오지 못했습니다 (${res.status})`);
  const data = await res.json();
  return { messages: Array.isArray(data.messages) ? data.messages : [], ...(data.active_run ? { active_run: data.active_run } : {}) };
}

export interface VideoJobRef {
  jobId: string;
  status: 'pending' | 'failed' | 'completed';
  error?: string;
}

export function toVideoJobRef(raw: unknown): VideoJobRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { job_id?: unknown; status?: unknown; error?: unknown };
  const jobId = typeof r.job_id === 'string' ? r.job_id : '';
  const status = r.status === 'pending' || r.status === 'failed' || r.status === 'completed' ? r.status : null;
  if (!jobId || !status) return null;
  return { jobId, status, ...(typeof r.error === 'string' && r.error ? { error: r.error } : {}) };
}

export interface RetrieveVideoJobResult {
  state: 'completed' | 'pending' | 'failed';
  job: VideoJobRef | null;
  mediaUrls: string[];
  content?: string;
}

/** 「결과 다시 받기」: status check + download of an existing job. Never starts a new generation. */
export async function retrieveVideoJob(sessionId: string, jobId: string): Promise<RetrieveVideoJobResult> {
  const res = await fetch(
    `/sessions/${encodeURIComponent(sessionId)}/video-jobs/${encodeURIComponent(jobId)}/retrieve`,
    { method: 'POST', cache: 'no-store' },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `결과 다시 받기 실패 (${res.status})`);
  const media = Array.isArray(data.media) ? (data.media as { url?: unknown }[]) : [];
  return {
    state: data.state === 'completed' || data.state === 'failed' ? data.state : 'pending',
    job: toVideoJobRef(data.video_job),
    mediaUrls: media.map((m) => (typeof m.url === 'string' ? m.url : '')).filter(Boolean),
    ...(typeof data.content === 'string' ? { content: data.content } : {}),
  };
}

export async function setSessionProject(
  sessionId: string,
  projectId: string | null,
): Promise<SessionRecord> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project_id: projectId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로젝트 이동 실패 (${res.status})`);
  return data as SessionRecord;
}

/** 고정 지침 live on the conversation record in core (sessions.sqlite). */
export async function fetchSessionPinnedInstructions(sessionId: string): Promise<string[]> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/pinned-instructions`, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `고정 지침 불러오기 실패 (${res.status})`);
  return Array.isArray(data.items) ? data.items.filter((item: unknown): item is string => typeof item === 'string') : [];
}

/** Returns the list core actually stored (trimmed, de-duplicated, max 12 × 500 chars). */
export async function saveSessionPinnedInstructions(sessionId: string, items: string[]): Promise<string[]> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/pinned-instructions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `고정 지침 저장 실패 (${res.status})`);
  return Array.isArray(data.items) ? data.items.filter((item: unknown): item is string => typeof item === 'string') : [];
}

export async function setSessionPreferredModel(
  sessionId: string,
  model: string,
): Promise<SessionRecord> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/preferred-model`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `선호 모델 저장 실패 (${res.status})`);
  return data as SessionRecord;
}

/**
 * Plan → Build: new Agent conversation (same folder) with its own model / reasoning.
 * The server carries only the PLAN block and the Locked P0; `build_message` is sent as
 * the first message of the new conversation.
 */
export type PlanBuildPreview =
  | { status: 'ready' | 'incomplete'; missingFields: string[]; reformatMessage: string }
  | { status: 'missing'; missingFields: string[]; reformatMessage: string }
  | { status: 'not_buildable'; message: string };

/** Dry-run of the handoff: is there a full PLAN block to carry into the Build chat? */
export async function fetchPlanBuildPreview(sessionId: string): Promise<PlanBuildPreview> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/plan-build-handoff`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `PLAN 확인 실패 (${res.status})`);
  if (data.status === 'not_buildable') {
    return { status: 'not_buildable', message: String(data.message ?? 'Build할 수 있는 PLAN 답변이 없습니다.') };
  }
  const missingFields = Array.isArray(data.missing_fields) ? data.missing_fields.map(String) : [];
  const reformatMessage = String(data.reformat_message ?? '');
  const status = data.status === 'missing' || data.status === 'incomplete' ? data.status : 'ready';
  return { status, missingFields, reformatMessage };
}

export async function createPlanBuildHandoff(
  sessionId: string,
  body: { model: string; reasoning: ReasoningLevel },
): Promise<{
  rec: SessionRecord;
  workspaceRootProjectId: string | null;
  buildMessage: string;
  planConstraintsLocked: boolean;
}> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/plan-build-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.session?.id || typeof data.build_message !== 'string') {
    throw new Error(data.message || data.error || `Build 대화 만들기 실패 (${res.status})`);
  }
  const { workspace_root_project_id: rootId, ...rec } = data.session as SessionRecord & {
    workspace_root_project_id?: string | null;
  };
  return {
    rec: rec as SessionRecord,
    workspaceRootProjectId: rootId ?? null,
    buildMessage: data.build_message,
    planConstraintsLocked: data.plan_constraints_locked === true,
  };
}

export async function summarizeSession(
  sessionId: string,
  options: { createSession?: boolean; model?: string } = {},
): Promise<{ summary: string; session_id: string | null }> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/summary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      create_session: options.createSession === true,
      model: options.model || 'auto',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `대화 요약 실패 (${res.status})`);
  return {
    summary: String(data.summary ?? ''),
    session_id: typeof data.session_id === 'string' ? data.session_id : null,
  };
}

export function parseConversationStorage(data: unknown): ConversationStorage | null {
  const d = data as Partial<ConversationStorage> | null;
  if (!d || typeof d.bytes !== 'number' || typeof d.threshold_bytes !== 'number') return null;
  return { bytes: d.bytes, threshold_bytes: d.threshold_bytes, large: d.large === true,
    largest_message_bytes: typeof d.largest_message_bytes === 'number' ? d.largest_message_bytes : 0 };
}

/** Stored size of one conversation (cheap on the server: sizes only). Null on older cores. */
export async function fetchConversationStorage(sessionId: string): Promise<ConversationStorage | null> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/storage`);
  if (!res.ok) return null;
  return parseConversationStorage(await res.json().catch(() => null));
}

/** 「실행 기록 정리」: clip stored tool output of this conversation (refused while a run is active). */
export async function compactConversation(sessionId: string): Promise<{ beforeBytes: number; afterBytes: number; changedRows: number; storage: ConversationStorage | null }> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/compact`, { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `실행 기록 정리 실패 (${res.status})`);
  return {
    beforeBytes: Number(data.before_bytes) || 0,
    afterBytes: Number(data.after_bytes) || 0,
    changedRows: Number(data.changed_rows) || 0,
    storage: parseConversationStorage(data.storage),
  };
}

export async function renameSession(id: string, title: string): Promise<SessionRecord> {
  const res = await fetch(`/sessions/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `세션 이름 변경 실패 (${res.status})`);
  return data as SessionRecord;
}

export async function fetchDefaultModelOverride(): Promise<string> {
  const res = await fetch('/config');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `설정 로드 실패 (${res.status})`);
  return typeof data.default_model === 'string' && data.default_model ? data.default_model : 'auto';
}

export async function saveDefaultModelOverride(value: string): Promise<void> {
  const res = await fetch('/config/default-model', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ default_model: value || 'auto' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `기본 모델 저장 실패 (${res.status})`);
}

export async function deleteSession(id: string): Promise<void> {
  const res = await fetch(`/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`세션 삭제 실패 (${res.status})`);
  if (localStorage.getItem(SESSION_KEY) === id) durableRemoveItem(SESSION_KEY);
}

export async function archiveSession(id: string, archived: boolean): Promise<SessionSummary> {
  const res = await fetch(`/sessions/${encodeURIComponent(id)}/archive`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `세션 보관 처리 실패 (${res.status})`);
  return data as SessionSummary;
}

export interface LocalModelInfo {
  id: string;
  kind: 'llm' | 'image' | string;
  filename: string;
  size_bytes?: number;
  verified_ok?: boolean | null;
}

export interface ModelsDoc {
  models: LocalModelInfo[];
  default_llm_id?: string | null;
  default_image_id?: string | null;
  llama_binary?: { found?: boolean; path?: string };
}

export async function listLocalModels(): Promise<ModelsDoc> {
  const res = await fetch('/models');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `모델 목록 실패 (${res.status})`);
  return data as ModelsDoc;
}

export async function scanLocalModels(): Promise<ModelsDoc> {
  const res = await fetch('/models/scan', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `스캔 실패 (${res.status})`);
  return data as ModelsDoc;
}

export async function setLocalModelDefault(kind: 'llm' | 'image', id: string | null): Promise<ModelsDoc> {
  const res = await fetch('/models/default', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, id }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `기본 모델 설정 실패 (${res.status})`);
  return data as ModelsDoc;
}

export async function verifyLocalModel(id: string): Promise<{ ok?: boolean; message?: string }> {
  const res = await fetch(`/models/${encodeURIComponent(id)}/verify`, { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `검증 실패 (${res.status})`);
  return data;
}

export async function uploadLocalModels(files: FileList | File[]): Promise<unknown> {
  const form = new FormData();
  for (const f of Array.from(files)) form.append('files', f);
  const res = await fetch('/models/upload', { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `업로드 실패 (${res.status})`);
  return data;
}

export async function testProvider(id: string): Promise<{
  ok?: boolean;
  message?: string;
  note?: string;
  latency_ms?: number;
  wire_api?: ProviderPublic['wire_api'];
  tool_protocol?: ProviderPublic['tool_protocol'];
  native_tools_ok?: boolean;
}> {
  const res = await fetch(`/providers/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.note || data.error || `연결 테스트 실패 (${res.status})`);
  return data;
}

export async function fetchLlmRuntimeStatus(): Promise<Record<string, unknown>> {
  const res = await fetch('/runtime/llm-status?fresh=1');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `런타임 상태 실패 (${res.status})`);
  return data as Record<string, unknown>;
}

export interface LlmUsageTotals {
  requests: number;
  failed_requests: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: number;
  billed_cost_usd: number;
  estimated_cost_usd: number;
  unpriced_requests: number;
  cache_savings_usd: number;
  cache_savings_estimated_requests: number;
  cache_write_tokens?: number;
}
export interface LlmUsageCacheRequest {
  started_at: string;
  model: string;
  purpose: string;
  session_id?: string;
  turn_id?: string;
  input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  savings_usd: number;
  estimated: boolean;
}
/** One AI call (작업) inside a question. */
export interface LlmUsageCall {
  started_at: string;
  duration_ms: number;
  model: string;
  purpose: string;
  failed: boolean;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  billed: boolean;
  unpriced: boolean;
  savings_usd: number;
}
/** All AI calls made while answering one question. */
export interface LlmUsageTurn extends LlmUsageTotals {
  turn_id: string;
  session_id?: string;
  started_at: string;
  finished_at: string;
  models: string[];
  purposes: string[];
  session_title?: string;
  question?: string;
  /** N-th user message of its conversation (same basis everywhere; absent when not found). */
  question_no?: number;
  /** Later 「이어서」 runs (resumed this question's stored work) folded into this row. */
  continued_runs?: number;
  calls?: LlmUsageCall[];
  calls_total?: number;
}
/** One conversation (대화방): every call carrying its session id. */
export interface LlmUsageSession extends LlmUsageTotals {
  session_id: string;
  started_at: string;
  last_at: string;
  turn_count: number;
  untracked_requests: number;
  models: string[];
  session_title?: string;
}
export interface LlmUsageDayPoint { tokens: number; cost_usd: number; requests: number }
export interface LlmUsageSummary {
  range: { from: string; to: string; days: number; tz_offset_minutes: number };
  logging_disabled: boolean;
  /** Pre-SQLite dates whose imported totals may differ from the old log files. */
  legacy_mismatch_dates?: string[];
  tracking: LlmUsageTracking;
  totals: LlmUsageTotals;
  models: Array<LlmUsageTotals & { key: string }>;
  providers: Array<LlmUsageTotals & { key: string }>;
  purposes: Array<LlmUsageTotals & { key: string }>;
  daily: Array<{
    date: string;
    models: Record<string, LlmUsageDayPoint>;
    providers: Record<string, LlmUsageDayPoint>;
    purposes: Record<string, LlmUsageDayPoint>;
    /** Keyed by session id; '' = calls outside any conversation. */
    sessions?: Record<string, LlmUsageDayPoint>;
  }>;
  cache_requests?: LlmUsageCacheRequest[];
  cache_requests_total?: number;
  turns?: LlmUsageTurn[];
  turns_total?: number;
  untracked_turn_requests?: number;
  sessions?: LlmUsageSession[];
  sessions_total?: number;
  unsessioned_requests?: number;
}

export interface LlmUsageTracking {
  enabled: boolean;
  first_started_at: string | null;
  periods: Array<{ from: string; to: string | null }>;
}

/** 「비용 추적」 switch. The server marks on/off at its current time; past points are not selectable. */
export async function setLlmUsageTracking(enabled: boolean): Promise<LlmUsageTracking> {
  const res = await fetch('/runtime/llm-usage-tracking', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `비용 추적 설정 실패 (${res.status})`);
  return data.tracking as LlmUsageTracking;
}

export type ProblemSeverity = 'recovered' | 'warn' | 'error';

export interface ProblemHistoryGroup {
  kind: string;
  title: string;
  severity: ProblemSeverity;
  count: number;
  first_at: string;
  last_at: string;
  /** Cause of the latest occurrence, when known. */
  cause?: string;
  advice: string;
  /** Installer download page, when reinstalling is the fix. */
  download_url?: string;
}

export interface ProblemHistory {
  days: number;
  generated_at: string;
  status: 'ok' | 'recovered' | 'attention';
  headline: string;
  groups: ProblemHistoryGroup[];
  recent: Array<{ at: string; kind: string; title: string; severity: ProblemSeverity; detail?: string; cause?: string }>;
  sources_found: number;
}

/** 「문제 해결」: local crash/hang/restart logs summarized by the core. */
export async function fetchProblemHistory(days = 14): Promise<ProblemHistory> {
  const res = await fetch(`/runtime/problem-history?days=${encodeURIComponent(String(days))}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `문제 기록 조회 실패 (${res.status})`);
  return data as ProblemHistory;
}

export type LlmUsageRangeQuery = { days: number | 'all' } | { from: string; to: string };

/** Local llm-usage log aggregation, bucketed by the PC's local date. */
export async function fetchLlmUsageSummary(range: LlmUsageRangeQuery): Promise<LlmUsageSummary> {
  const tz = -new Date().getTimezoneOffset();
  const q = 'from' in range
    ? `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`
    : `days=${encodeURIComponent(String(range.days))}`;
  const res = await fetch(`/runtime/llm-usage-summary?${q}&tz_offset=${tz}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `사용량 조회 실패 (${res.status})`);
  return data as LlmUsageSummary;
}

export async function fetchAppConfig(): Promise<{
  local_only?: boolean;
  dev_workspace_root?: string;
  agent_autopilot?: boolean | null;
  agent_reasoning?: ReasoningLevel;
  approval_delegation?: 'off' | 'safe_local' | 'auto_review';
  approval_reviewer_model?: string;
  approval_card_triage?: boolean;
}> {
  const res = await fetch('/config');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `설정 로드 실패 (${res.status})`);
  return data;
}

export interface CompanyModelSettings {
  source: 'default' | 'personalized';
  selected: string[];
  defaults: string[];
  available: string[];
  featured: string[];
  recent: string[];
  /** High-cost ids, including ultra-premium. */
  premium?: string[];
  ultra_premium?: string[];
  /** Video-generation model ids (search-only; shown with a 동영상 suffix). */
  video?: string[];
  /** Dedicated image-generation model ids. */
  image?: string[];
}

export async function fetchCompanyModelSettings(refreshRemote = false): Promise<CompanyModelSettings> {
  const res = await fetch(`/models/picker${refreshRemote ? '?refresh=1' : ''}`, { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `MY 모델 목록 실패 (${res.status})`);
  if (!data.company_models) throw new Error('MY OpenRouter 연결을 먼저 설정하세요.');
  return data.company_models as CompanyModelSettings;
}

export async function saveCompanyModelSelection(modelIds: string[] | null): Promise<void> {
  const res = await fetch('/models/company-selection', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(modelIds === null ? { reset: true } : { model_ids: modelIds }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `MY 모델 저장 실패 (${res.status})`);
}

export interface WorkspaceCapabilities {
  root?: string;
  mode: 'read_write' | 'read_only' | 'restricted';
  readable: boolean;
  create_delete: boolean;
  tools?: { powershell: boolean; pwsh: boolean; git: boolean };
  office?: { files_present: number; lock_files: string[]; mutation_mode: 'versioned_copy' | 'read_only' };
  issues: Array<{ code: string; message: string }>;
}

export async function fetchWorkspaceCapabilities(): Promise<WorkspaceCapabilities> {
  const res = await fetch('/config/workspace-capabilities');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `작업환경 진단 실패 (${res.status})`);
  return data as WorkspaceCapabilities;
}

export async function setApprovalDelegation(mode: 'off' | 'safe_local' | 'auto_review'): Promise<unknown> {
  const res = await fetch('/config/approval-delegation', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approval_delegation: mode }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `승인 위임 설정 실패 (${res.status})`);
  return data;
}

export interface ApprovalReviewerSettings {
  selected: string;
  default: string;
  card_triage: boolean;
  candidates: Array<{ value: string; label: string; note: string }>;
}

export interface UserAgentsSettings {
  path: string;
  content: string;
  template_content: string;
  is_customized: boolean;
  template_update_available: boolean;
  migrated_from_root: boolean;
  max_chars: number;
}

export async function fetchUserAgentsSettings(): Promise<UserAgentsSettings> {
  const res = await fetch('/config/user-agents', { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `개인화 지침 로드 실패 (${res.status})`);
  return data as UserAgentsSettings;
}

export async function saveUserAgentsSettings(content: string): Promise<UserAgentsSettings> {
  const res = await fetch('/config/user-agents', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `개인화 지침 저장 실패 (${res.status})`);
  return data as UserAgentsSettings;
}

export async function resetUserAgentsSettings(): Promise<UserAgentsSettings> {
  const res = await fetch('/config/user-agents/reset', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `개인화 지침 초기화 실패 (${res.status})`);
  return data as UserAgentsSettings;
}

export async function fetchApprovalReviewer(): Promise<ApprovalReviewerSettings> {
  const res = await fetch('/config/approval-reviewer', { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `판단 모델 설정 로드 실패 (${res.status})`);
  return data as ApprovalReviewerSettings;
}

export async function saveApprovalReviewer(patch: {
  approval_reviewer_model?: string;
  approval_card_triage?: boolean;
}): Promise<unknown> {
  const res = await fetch('/config/approval-reviewer', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `판단 모델 저장 실패 (${res.status})`);
  return data;
}

export async function testApprovalReviewer(model: string): Promise<{
  decision: 'allow' | 'ask_user';
  confidence: number;
  reason: string;
  reviewer: string;
  duration_ms: number;
}> {
  const res = await fetch('/config/approval-reviewer/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approval_reviewer_model: model }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `판단 모델 테스트 실패 (${res.status})`);
  return data;
}

export const AGENT_AUTOPILOT_CHANGED_EVENT = 'my-agent:agent-autopilot-changed';

export function agentAutopilotModeFromConfig(value: boolean | null | undefined): AgentAutopilotMode {
  return value === true ? 'on' : value === false ? 'off' : 'auto';
}

export async function setAgentAutopilot(mode: AgentAutopilotMode): Promise<unknown> {
  const value = mode === 'on' ? true : mode === 'off' ? false : null;
  const res = await fetch('/config/agent-autopilot', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_autopilot: value }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `Autopilot 설정 실패 (${res.status})`);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AGENT_AUTOPILOT_CHANGED_EVENT, { detail: { mode } }));
  }
  return data;
}

export async function setAgentExecutionPreset(): Promise<unknown> {
  const res = await fetch('/config/agent-execution-preset', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ preset: 'delegate' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `나 대신 진행 설정 실패 (${res.status})`);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AGENT_AUTOPILOT_CHANGED_EVENT, { detail: { mode: 'on' } }));
  }
  return data;
}

export async function setAgentReasoning(reasoning: ReasoningLevel): Promise<unknown> {
  const res = await fetch('/config/agent-reasoning', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_reasoning: reasoning }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `추론 기본값 저장 실패 (${res.status})`);
  return data;
}

export async function setSessionExecutionPolicy(
  sessionId: string,
  policy: ExecutionPolicy,
): Promise<SessionRecord> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/execution-policy`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(policy),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `채팅 실행 정책 저장 실패 (${res.status})`);
  return data as SessionRecord;
}

export type SessionWorkspaceTarget = string | null | { folder_path: string };

export async function setSessionWorkspaceProject(
  sessionId: string,
  workspaceProjectId: SessionWorkspaceTarget,
): Promise<SessionRecord> {
  const res = await fetch(`/sessions/${encodeURIComponent(sessionId)}/workspace`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(typeof workspaceProjectId === 'object' && workspaceProjectId !== null
      ? workspaceProjectId : { workspace_project_id: workspaceProjectId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `작업 폴더 연결 실패 (${res.status})`);
  return data as SessionRecord;
}

export async function setLocalOnly(localOnly: boolean): Promise<unknown> {
  const res = await fetch('/config/local-only', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ local_only: localOnly }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `로컬 전용 설정 실패 (${res.status})`);
  return data;
}

export interface WorkspaceFsTreeNode {
  name: string;
  path: string;
  is_dir: boolean;
  children?: WorkspaceFsTreeNode[];
  truncated?: boolean;
}

/** `path` (workspace-relative folder) lazily loads one sub-tree for an expanded folder. */
export async function fetchWorkspaceFsTree(depth = 3, path?: string): Promise<{
  root: string | null;
  tree: WorkspaceFsTreeNode[];
  message?: string;
}> {
  const sessionId = getStoredSessionId();
  const pathParam = path ? `&path=${encodeURIComponent(path)}` : '';
  const res = await fetch(`/fs/workspace-tree?depth=${depth}${pathParam}&_=${Date.now()}`, {
    cache: 'no-store',
    headers: sessionId ? { [SESSION_HEADER]: sessionId } : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `파일 트리 실패 (${res.status})`);
  return data as { root: string | null; tree: WorkspaceFsTreeNode[]; message?: string };
}

export async function openWorkspaceRootInExplorer(): Promise<{ ok: true; root: string }> {
  const sessionId = getStoredSessionId();
  const res = await fetch('/fs/open-workspace-root', {
    method: 'POST',
    headers: sessionId ? { [SESSION_HEADER]: sessionId } : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `탐색기 실행 실패 (${res.status})`);
  return data as { ok: true; root: string };
}

export async function openWorkspacePathInExplorer(relPath: string): Promise<{ ok: true; path: string }> {
  const sessionId = getStoredSessionId();
  const res = await fetch('/fs/open-workspace-path', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
    },
    body: JSON.stringify({ path: relPath }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `경로 열기 실패 (${res.status})`);
  return data as { ok: true; path: string };
}

export async function readWorkspaceFsFile(relPath: string): Promise<{ path: string; content: string }> {
  const sessionId = getStoredSessionId();
  const res = await fetch(`/fs/workspace-file?path=${encodeURIComponent(relPath)}`, {
    headers: sessionId ? { [SESSION_HEADER]: sessionId } : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `파일 읽기 실패 (${res.status})`);
  return data as { path: string; content: string };
}

export async function writeWorkspaceFsFile(relPath: string, content: string): Promise<{ ok: true; path: string }> {
  const sessionId = getStoredSessionId();
  const res = await fetch('/fs/workspace-file', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
    },
    body: JSON.stringify({ path: relPath, content }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `파일 저장 실패 (${res.status})`);
  return data as { ok: true; path: string };
}

export async function renameWorkspaceFsFile(
  relPath: string,
  name: string,
): Promise<{ ok: true; path: string }> {
  const sessionId = getStoredSessionId();
  const res = await fetch('/fs/workspace-file/rename', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
    },
    body: JSON.stringify({ path: relPath, name }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `이름 변경 실패 (${res.status})`);
  return data as { ok: true; path: string };
}

export interface RunTerminalPayload {
  ok: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  command: string;
  cwd: string;
  cancelled?: boolean;
  job_id?: string;
}

export async function runWorkspaceTerminal(
  command: string,
  opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    async?: boolean;
    jobId?: string;
  },
): Promise<RunTerminalPayload> {
  const sessionId = getStoredSessionId();
  const res = await fetch('/fs/run-terminal', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
    },
    body: JSON.stringify({
      command,
      timeout_ms: opts?.timeoutMs ?? 180_000,
      async: opts?.async !== false,
      job_id: opts?.jobId,
    }),
    signal: opts?.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || `터미널 실행 실패 (${res.status})`);
  }
  return data as RunTerminalPayload;
}

export async function listSkills(): Promise<SkillListItem[]> {
  const res = await fetch('/skills');
  if (!res.ok) throw new Error(`스킬 목록 실패 (${res.status})`);
  const data = await res.json();
  return (data.skills ?? []) as SkillListItem[];
}

export async function listSelectableSkills(): Promise<SkillListItem[]> {
  const res = await fetch('/skills/selectable');
  if (!res.ok) throw new Error(`선택 가능한 스킬 목록 실패 (${res.status})`);
  const data = await res.json();
  return (data.skills ?? []) as SkillListItem[];
}

export interface OrganizationModuleStatus {
  installed: {
    id: string;
    version: string;
    update_sequence: number;
    required_core_api: string;
    update_feed_url?: string;
    capabilities: string[];
    components: OrganizationModuleComponent[];
    root: string;
  } | null;
  feed_url?: string | null;
  can_check_remote?: boolean;
  last_modified_backup?: {
    backup_path: string;
    previous_sequence: number;
    new_sequence: number;
    modified_files: string[];
    created_at: string;
  } | null;
}
export interface OrganizationModuleComponent {
  id: string;
  version: string;
}

export interface OrganizationModuleUpdate {
  sequence: number;
  version: string;
  channel: string;
  assetName: string;
  feedUrl: string;
  first_install?: boolean;
}

export async function fetchOrganizationModule(): Promise<OrganizationModuleStatus> {
  const res = await fetch('/organization-module');
  if (!res.ok) throw new Error(`조직 모듈 상태 실패 (${res.status})`);
  return (await res.json()) as OrganizationModuleStatus;
}

export async function checkOrganizationModule(): Promise<OrganizationModuleUpdate | null> {
  const res = await fetch('/organization-module/check', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `조직 모듈 확인 실패 (${res.status})`);
  return (data.update ?? null) as OrganizationModuleUpdate | null;
}

export async function applyOrganizationModule(): Promise<void> {
  const res = await fetch('/organization-module/apply', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `조직 모듈 업데이트 실패 (${res.status})`);
}

export interface OrganizationFeatureStatus {
  id: string;
  installed: boolean;
  enabled: boolean;
  version?: string;
  update_sequence?: number;
  label?: string;
  capabilities: string[];
  refs: string[];
  root?: string;
}

export async function listOrganizationFeatures(): Promise<OrganizationFeatureStatus[]> {
  const res = await fetch('/organization-features');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `추가 기능 목록 실패 (${res.status})`);
  return Array.isArray(data.features) ? (data.features as OrganizationFeatureStatus[]) : [];
}

export async function installOrganizationModule(zipPath: string): Promise<OrganizationModuleStatus['installed']> {
  const res = await fetch('/organization-module/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ zip_path: zipPath }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `회사 팩 설치 실패 (${res.status})`);
  return (data.installed ?? null) as OrganizationModuleStatus['installed'];
}

export async function fetchSkill(id: string): Promise<SkillListItem> {
  const res = await fetch(`/skills/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`스킬 로드 실패 (${res.status})`);
  return (await res.json()) as SkillListItem;
}

export async function createSkill(body: {
  id: string;
  label: string;
  prompt: string;
  anchors_ko?: string[];
  anchors_en?: string[];
}): Promise<SkillListItem> {
  const res = await fetch('/skills', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `스킬 생성 실패 (${res.status})`);
  return data as SkillListItem;
}

export async function updateSkill(
  id: string,
  body: { label?: string; prompt?: string; anchors_ko?: string[]; anchors_en?: string[] },
): Promise<SkillListItem> {
  const res = await fetch(`/skills/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `스킬 수정 실패 (${res.status})`);
  return data as SkillListItem;
}

export async function deleteSkill(id: string): Promise<void> {
  const res = await fetch(`/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `스킬 삭제 실패 (${res.status})`);
}

/** Local agent plugin (tools under data/agent-plugins — not prompt skills). */
export interface AgentPluginListItem {
  id: string;
  name: string;
  enabled: boolean;
  risk: string;
  description?: string;
  runner?: string;
  lab_smoke?: boolean;
}

export interface AgentPluginTemplateItem {
  id: string;
  name: string;
  description: string;
  risk: string;
}

export async function listAgentPlugins(): Promise<{
  plugins: AgentPluginListItem[];
  templates: AgentPluginTemplateItem[];
  lab_smoke_count?: number;
}> {
  const res = await fetch('/agent-plugins');
  if (!res.ok) throw new Error(`플러그인 목록 실패 (${res.status})`);
  const data = await res.json();
  return {
    plugins: (data.plugins ?? []) as AgentPluginListItem[],
    templates: (data.templates ?? []) as AgentPluginTemplateItem[],
    lab_smoke_count: typeof data.lab_smoke_count === 'number' ? data.lab_smoke_count : undefined,
  };
}

export async function listAgentPluginTemplates(): Promise<AgentPluginTemplateItem[]> {
  const res = await fetch('/agent-plugins/templates');
  if (!res.ok) throw new Error(`플러그인 템플릿 목록 실패 (${res.status})`);
  const data = await res.json();
  return (data.templates ?? []) as AgentPluginTemplateItem[];
}

/** Install from tools/plugin-templates/{template_id}. Requires confirm=true. */
export async function installAgentPluginFromTemplate(body: {
  template_id: string;
  id?: string;
  confirm: true;
}): Promise<{ ok: boolean; id?: string; name?: string; error?: string }> {
  const res = await fetch('/agent-plugins', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data.error || data.message || `플러그인 설치 실패 (${res.status})`,
    );
  }
  return data as { ok: boolean; id?: string; name?: string; error?: string };
}

export async function setAgentPluginEnabled(
  id: string,
  body: { enabled: boolean; confirm: true },
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/agent-plugins/${encodeURIComponent(id)}/enabled`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data.error || data.message || `플러그인 켜기/끄기 실패 (${res.status})`,
    );
  }
  return data as { ok: boolean; error?: string };
}

export async function uninstallAgentPlugin(
  id: string,
  body: { confirm: true } = { confirm: true },
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/agent-plugins/${encodeURIComponent(id)}?confirm=1`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `플러그인 삭제 실패 (${res.status})`);
  }
  return data as { ok: boolean; error?: string };
}

export async function purgeLabSmokePlugins(): Promise<{
  ok: boolean;
  removed?: string[];
  count?: number;
  error?: string;
}> {
  const res = await fetch('/agent-plugins/purge-lab-smoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `임시 플러그인 정리에 실패했습니다 (${res.status})`);
  }
  return data as { ok: boolean; removed?: string[]; count?: number; error?: string };
}

export async function listProviders(): Promise<ProviderPublic[]> {
  const res = await fetch('/providers');
  if (!res.ok) throw new Error(`모델 연결 목록을 불러오지 못했습니다 (${res.status})`);
  const data = await res.json();
  return (data.providers ?? []) as ProviderPublic[];
}

export async function saveProviderKey(
  id: string,
  body: {
    api_key: string;
    base_url?: string;
    model_id?: string;
    name?: string;
  },
): Promise<ProviderPublic[]> {
  const res = await fetch(`/providers/${encodeURIComponent(id)}/key`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `키 저장 실패 (${res.status})`);
  return (data.providers ?? []) as ProviderPublic[];
}

export async function createUserProvider(body: {
  name: string;
  base_url: string;
  model_id: string;
  api_key: string;
  compatibility: 'openai' | 'anthropic';
}): Promise<ProviderPublic[]> {
  const res = await fetch('/providers/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `개인 API 추가 실패 (${res.status})`);
  return (data.providers ?? []) as ProviderPublic[];
}

export async function deleteUserProvider(id: string): Promise<ProviderPublic[]> {
  const res = await fetch(`/providers/user/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `개인 API 삭제 실패 (${res.status})`);
  return (data.providers ?? []) as ProviderPublic[];
}

export async function deleteProviderKey(id: string): Promise<ProviderPublic[]> {
  const res = await fetch(`/providers/${encodeURIComponent(id)}/key`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `키 삭제 실패 (${res.status})`);
  return (data.providers ?? []) as ProviderPublic[];
}

export async function setDefaultProvider(id: string | null): Promise<ProviderPublic[]> {
  const res = await fetch('/providers/default', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `기본 프로바이더 설정 실패 (${res.status})`);
  return (data.providers ?? []) as ProviderPublic[];
}

export async function fetchErrorReportStatus(): Promise<{
  configured: boolean;
  enabled: boolean;
  storage?: 'local_jsonl';
  log_path?: string;
}> {
  const res = await fetch('/error-report/status');
  if (!res.ok) throw new Error(`오류 보고 상태 실패 (${res.status})`);
  const data = await res.json();
  return {
    configured: data.configured === true,
    enabled: data.enabled === true,
    storage: data.storage,
    log_path: data.log_path,
  };
}

export async function sendErrorReport(note?: string): Promise<{ ok: boolean; message?: string; report_id?: string; log_path?: string }> {
  const res = await fetch('/error-report/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: note ?? '' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: data.message || data.error || `전송 실패 (${res.status})` };
  }
  return { ok: true, message: data.message ?? '로컬 기록이 저장되었습니다.', report_id: data.report_id, log_path: data.log_path };
}

function parseSseBlocks(buffer: string): { events: unknown[]; rest: string } {
  const parts = buffer.split('\n\n');
  const rest = parts.pop() ?? '';
  const events: unknown[] = [];
  for (const block of parts) {
    const line = block.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    try {
      events.push(JSON.parse(line.slice(5).trim()));
    } catch {
      /* skip */
    }
  }
  return { events, rest };
}

export interface UploadedAttachment {
  id: string;
  name: string;
  mime?: string;
}

export async function uploadAttachments(files: File[], ownerSessionId?: string): Promise<UploadedAttachment[]> {
  if (!files.length) return [];
  const sessionId = ownerSessionId ?? await ensureSession();
  const form = new FormData();
  for (const file of files) form.append('file', file, file.name);
  const res = await fetch('/attachments', {
    method: 'POST',
    headers: { [SESSION_HEADER]: sessionId },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message ?? `업로드 실패 (${data.error ?? res.status})`);
  }
  return (data.attachments ?? []).map((item: { id?: string; name?: string; mime?: string }) => ({
    id: String(item.id ?? ''),
    name: String(item.name ?? 'image'),
    mime: item.mime,
  })).filter((a: UploadedAttachment) => a.id);
}

export async function deleteAttachment(id: string, ownerSessionId?: string): Promise<void> {
  const sessionId = ownerSessionId ?? await ensureSession();
  await fetch(`/attachments/${encodeURIComponent(id)}?session=${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  }).catch(() => {});
}

export class ChatStreamDisconnectedError extends Error {
  constructor(cause?: unknown) {
    super('응답 연결이 끊겼습니다. 서버의 작업 종료를 확인하는 중입니다.', { cause });
  }
}

export async function askDocumentMemo(opts: {
  selection: string;
  question: string;
  documentPath?: string;
  model?: string;
  sessionId?: string;
  signal?: AbortSignal;
}): Promise<{ answer: string; model: string }> {
  const sessionId = opts.sessionId ?? (await ensureSession());
  const res = await fetch('/chat/document-memo', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [SESSION_HEADER]: sessionId,
    },
    signal: opts.signal,
    body: JSON.stringify({
      selection: opts.selection,
      question: opts.question,
      ...(opts.documentPath ? { documentPath: opts.documentPath } : {}),
      ...(opts.model ? { model: opts.model } : {}),
    }),
  });
  const doc = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    answer?: string;
    model?: string;
    message?: string;
    error?: string;
  };
  if (!res.ok || !doc.ok) {
    throw new Error(doc.message || doc.error || `AI 메모 요청 실패 (HTTP ${res.status})`);
  }
  return { answer: String(doc.answer ?? ''), model: String(doc.model ?? '') };
}

export async function streamChat(
  opts: {
    message: string;
    runId?: string;
    mode?: ChatApiMode;
    model?: string;
    execution_policy?: ExecutionPolicy;
    attachments?: string[];
    editor_context?: {
      path: string;
      selection?: string;
      error_snippet?: string;
      paths?: string[];
    };
    /** Explicit session (queue jobs must not use the viewed session). */
    sessionId?: string;
    /** Surfaces such as 문서 AI 메모 must not receive the conversation's 고정 지침. */
    omit_pinned_instructions?: boolean;
    /** Image/video option panel values for this turn (validated by core against the model contract). */
    media_options?: Record<string, MediaOptionValue>;
    media_options_interpret?: boolean;
    media_follow_up_mode?: 'auto' | 'edit' | 'new';
    media_target_url?: string;
  },
  handlers: StreamHandlers,
): Promise<void> {
  const sessionId = opts.sessionId ?? (await ensureSession());
  const body: Record<string, unknown> = {
    message: opts.message,
    runId: opts.runId ?? crypto.randomUUID(),
    model: opts.model ?? 'auto',
    attachments: opts.attachments ?? [],
  };
  if (opts.execution_policy) body.execution_policy = opts.execution_policy;
  if (opts.mode && opts.mode !== 'chat') body.mode = opts.mode;
  if (opts.editor_context) body.editor_context = opts.editor_context;
  if (opts.omit_pinned_instructions) body.omit_pinned_instructions = true;
  if (opts.media_options && Object.keys(opts.media_options).length) body.media_options = opts.media_options;
  if (opts.media_options_interpret) body.media_options_interpret = true;
  if (opts.media_follow_up_mode) body.media_follow_up_mode = opts.media_follow_up_mode;
  if (opts.media_target_url) body.media_target_url = opts.media_target_url;

  const res = await fetch('/chat/stream', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [SESSION_HEADER]: sessionId,
    },
    signal: handlers.signal,
    body: JSON.stringify(body),
  });

  if (res.status === 403) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message ?? '권한 없음');
  }
  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '');
    throw new Error(`채팅 실패 (HTTP ${res.status}) ${errText.slice(0, 120)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminalEvent = false;
  const assertCurrent = () => {
    if (handlers.signal?.aborted || handlers.isCurrent?.() === false) {
      throw new DOMException('Stopped or superseded', 'AbortError');
    }
  };

  try {
  while (true) {
    assertCurrent();
    const { done, value } = await reader.read().catch((cause: unknown) => {
      assertCurrent();
      throw new ChatStreamDisconnectedError(cause);
    });
    assertCurrent();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseSseBlocks(buffer);
    buffer = parsed.rest;
    for (const raw of parsed.events) {
      assertCurrent();
      const evt = raw as Record<string, unknown>;
      if (evt.runId !== undefined && evt.runId !== body.runId) continue;
      const type = evt.type as string;
      if (type === 'status' && typeof evt.text === 'string') handlers.onStatus?.(evt.text);
      else if (type === 'run_state' && evt.state === 'running') {
        handlers.onRunState?.({
          state: 'running',
          ...(typeof evt.started_at === 'number' ? { startedAt: evt.started_at } : {}),
          ...(typeof evt.deadline_at === 'number' ? { deadlineAt: evt.deadline_at } : {}),
        });
      }
      else if (type === 'token' && typeof evt.text === 'string') handlers.onToken?.(evt.text, evt.reset === true);
      else if (type === 'content_replace' && typeof evt.text === 'string') {
        handlers.onContentReplace?.(evt.text);
      } else if (type === 'thought' && typeof evt.text === 'string') handlers.onThought?.(evt.text);
      else if (type === 'tool_activity' && evt.activity && typeof evt.activity === 'object') {
        const row = evt.activity as import('../types').ToolActivity;
        if (typeof row.id === 'string' && typeof row.tool === 'string' && typeof row.output === 'string'
          && typeof row.target === 'string' && Number.isFinite(row.startedAt)
          && ['running', 'success', 'failed', 'cancelled'].includes(row.state)) {
          handlers.onToolActivity?.({ ...row, target: row.target.slice(0, 600) });
        }
      }
      else if (type === 'execution_policy' && evt.requested && evt.effective) {
        handlers.onExecutionPolicy?.({
          requested: evt.requested as unknown as ExecutionPolicy,
          effective: evt.effective as unknown as EffectiveExecutionPolicy,
        });
      }
      else if (type === 'context_budget') {
        const snap = (evt.contextBudget ?? evt) as Record<string, unknown>;
        handlers.onContextBudget?.({
          usedChars: typeof snap.usedChars === 'number' ? snap.usedChars : undefined,
          budgetChars: typeof snap.budgetChars === 'number' ? snap.budgetChars : undefined,
          compressed: Boolean(snap.compressed),
          fallback128k: Boolean(snap.fallback128k),
          modelId: typeof snap.modelId === 'string' ? snap.modelId : null,
          foldedTurns: typeof snap.foldedTurns === 'number' ? snap.foldedTurns : undefined,
        });
      } else if (type === 'code' && typeof evt.text === 'string') {
        handlers.onCode?.(String(evt.label ?? 'code'), evt.text);
      } else if (type === 'workspace_mutate') {
        const raw = Array.isArray(evt.paths) ? evt.paths : [];
        const paths = raw
          .map((p) => String(p ?? '').replace(/\\/g, '/').trim())
          .filter(Boolean);
        if (paths.length) handlers.onWorkspaceMutate?.(paths);
      } else if (type === 'tool_complete' && typeof evt.tool === 'string') {
        handlers.onToolComplete?.({
          tool: evt.tool,
          ok: Boolean(evt.ok),
          durationMs: typeof evt.durationMs === 'number' ? evt.durationMs : 0,
        });
      } else if (type === 'image') {
        const img = evt.image as { url?: string } | undefined;
        if (img?.url) handlers.onImage?.(img.url);
      } else if (type === 'video_job') {
        const job = toVideoJobRef(evt.job);
        if (job) handlers.onVideoJob?.(job);
      } else if (type === 'done') {
        terminalEvent = true;
        const raw = Array.isArray(evt.mutatedPaths) ? evt.mutatedPaths : [];
        const mutatedPaths = raw
          .map((p) => String(p ?? '').replace(/\\/g, '/').trim())
          .filter(Boolean);
        if (mutatedPaths.length) handlers.onWorkspaceMutate?.(mutatedPaths);
        const checkpointId =
          typeof evt.checkpointId === 'string' && evt.checkpointId.trim()
            ? evt.checkpointId.trim()
            : undefined;
        const rawNotice = evt.applicationNotice;
        const noticeRecord = rawNotice && typeof rawNotice === 'object'
          ? rawNotice as Record<string, unknown>
          : undefined;
        const applicationNotice = noticeRecord
          && (noticeRecord.kind === 'continuation' || noticeRecord.kind === 'failure' || noticeRecord.kind === 'debug')
          && typeof noticeRecord.title === 'string'
          && typeof noticeRecord.message === 'string'
          ? {
              kind: noticeRecord.kind,
              ...((APPLICATION_NOTICE_REASONS as readonly unknown[]).includes(noticeRecord.reason)
                ? { reason: noticeRecord.reason as ApplicationNoticeReason }
                : {}),
              title: noticeRecord.title,
              message: noticeRecord.message,
              ...(typeof noticeRecord.model === 'string' ? { model: noticeRecord.model } : {}),
              ...(typeof noticeRecord.elapsedMs === 'number' ? { elapsedMs: noticeRecord.elapsedMs } : {}),
              ...(typeof noticeRecord.step === 'number' ? { step: noticeRecord.step } : {}),
            } satisfies ApplicationNotice
          : undefined;
        handlers.onDone?.({
          model: evt.model as string | undefined,
          mode: evt.mode as string | undefined,
          mutatedPaths: mutatedPaths.length ? mutatedPaths : undefined,
          checkpointId,
          planConstraintsLocked:
            typeof evt.planConstraintsLocked === 'boolean' ? evt.planConstraintsLocked : undefined,
          planBuildOffer: evt.planBuildOffer === true ? true : undefined,
          lastProcessedTokens:
            typeof evt.lastProcessedTokens === 'number' ? evt.lastProcessedTokens : undefined,
          usage: parseUsageEvent(evt.usage),
          applicationNotice,
        });
      } else if (type === 'error') {
        handlers.onError?.(String(evt.message ?? '오류'));
      } else if (type === 'tool_approval' && typeof evt.id === 'string') {
        const summary = String(evt.summary ?? evt.tool ?? '도구 실행');
        const danger = Boolean(evt.danger);
        const access = ['operation', 'external_read', 'external_write', 'network', 'remote_exec'].includes(String(evt.access))
          ? String(evt.access) as ToolApprovalAccess
          : undefined;
        const targets = Array.isArray(evt.targets)
          ? evt.targets.map((target) => String(target ?? '').trim()).filter(Boolean)
          : undefined;
        const expires = evt.expires === 'run' || evt.expires === 'once' ? evt.expires : undefined;
        const sessionTitle = typeof evt.session_title === 'string' ? evt.session_title : undefined;
        let budgetKind: 'budget-time' | 'budget-steps' | undefined;
        if (evt.tool === 'step_budget') {
          budgetKind = evt.budget_trigger === 'time' ? 'budget-time' : 'budget-steps';
          handlers.onStatus?.(budgetKind === 'budget-time' ? '작업 시간 점검 · 응답 대기 중' : '단계 예산 연장 · 응답 대기 중');
        }
        const kind = budgetKind ?? (evt.kind === 'repro' ? 'repro' as const : undefined);
        // Close the dialog (queued or shown) shortly before the server stops waiting,
        // so a late click can never be reported as 「승인됨」 for a request already denied.
        const timeoutMs = typeof evt.timeout_ms === 'number' && evt.timeout_ms > 0 ? evt.timeout_ms : 0;
        const approvalCtl = new AbortController();
        const forwardAbort = () => approvalCtl.abort();
        handlers.signal?.addEventListener('abort', forwardAbort, { once: true });
        if (handlers.signal?.aborted) approvalCtl.abort();
        let timedOut = false;
        const timer = timeoutMs
          ? window.setTimeout(() => { timedOut = true; approvalCtl.abort(); }, Math.max(1_000, timeoutMs - 2_000))
          : undefined;
        let approved = false;
        try {
          approved = await askToolApprovalDecision(
            summary, danger, { access, targets, expires, sessionTitle, kind, timeoutMs: timeoutMs || undefined }, approvalCtl.signal,
          );
        } finally {
          if (timer !== undefined) window.clearTimeout(timer);
          handlers.signal?.removeEventListener('abort', forwardAbort);
        }
        assertCurrent();
        const ack = await fetch('/chat/tool-approval', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: evt.id, approved, runId: body.runId }),
          signal: handlers.signal,
        }).catch(() => null);
        assertCurrent();
        // 404 = the server no longer waits for this id (timed out / run ended).
        const expired = timedOut || ack?.status === 404;
        handlers.onStatus?.(kind === 'repro'
          ? expired ? '재현 대기 시간이 지나 취소됨' : approved ? '재현 완료 · 기록 분석 중…' : '재현 취소됨'
          : budgetKind
            ? expired ? '점검 응답 시간이 지났습니다' : approved ? '계속 진행합니다…' : '여기서 멈춥니다'
            : expired ? '승인 대기 시간이 지나 거절됨' : approved ? '승인됨 · 계속…' : '거절됨');
      } else if (type === 'stopped') {
        terminalEvent = true;
        const stopReason = evt.stop_reason === 'user' || evt.stop_reason === 'deadline' || evt.stop_reason === 'shutdown'
          ? evt.stop_reason as RunStopReason
          : undefined;
        handlers.onDone?.({
          stopped: true,
          ...(stopReason ? { stopReason } : {}),
          ...(stopReason && stopReason !== 'user' && typeof evt.partial === 'string' && evt.partial.trim()
            ? { stopNotice: evt.partial.trim() }
            : {}),
          usage: parseUsageEvent(evt.usage),
        });
      }
    }
  }
  if (!terminalEvent) throw new ChatStreamDisconnectedError();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export interface ChatRunStopProgress {
  state: string;
  cancellingMs?: number;
  activeTools: { name: string; elapsedMs: number }[];
}

/** Explicit run-scoped cancellation. Never release the UI queue on transport abort alone. */
export async function confirmChatRunStopped(
  sessionId: string,
  runId: string,
  opts: {
    timeoutMs?: number;
    intervalMs?: number;
    onPending?: (progress: ChatRunStopProgress) => void;
    /**
     * Called on every refused connection (the local service is not listening). A slow answer
     * (timeout) does not count. The caller decides how many in a row mean "service down".
     */
    onOffline?: () => void;
  } = {},
): Promise<boolean> {
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  const intervalMs = opts.intervalMs ?? 250;
  let lastProgressAt = 0;
  do {
    try {
      const res = await fetch('/chat/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [SESSION_HEADER]: sessionId },
        body: JSON.stringify({ runId }),
        signal: AbortSignal.timeout(3_000),
      });
      const result = await res.json();
      if (res.ok && result.runId === runId && ['stopped', 'completed', 'failed'].includes(result.state)) return true;
      if (res.ok && result.runId === runId && opts.onPending && Date.now() - lastProgressAt >= 1_000) {
        lastProgressAt = Date.now();
        opts.onPending({
          state: String(result.state ?? ''),
          cancellingMs: typeof result.cancelling_ms === 'number' ? result.cancelling_ms : undefined,
          activeTools: Array.isArray(result.active_tools)
            ? result.active_tools
              .filter((tool: unknown): tool is { name: unknown; elapsed_ms: unknown } => !!tool && typeof tool === 'object')
              .map((tool: { name: unknown; elapsed_ms: unknown }) => ({
                name: String(tool.name ?? ''),
                elapsedMs: typeof tool.elapsed_ms === 'number' ? tool.elapsed_ms : 0,
              }))
              .filter((tool: { name: string }) => tool.name)
            : [],
        });
      }
    } catch (err) {
      // Retain ownership and retry; do not assume the server stopped. A refused connection
      // (TypeError) differs from a slow answer (TimeoutError): only the former means "service down".
      if (err instanceof TypeError) opts.onOffline?.();
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  } while (Date.now() < deadline);
  return false;
}

/** Discard agent mutations by restoring auto-checkpoint taken before first mutate. */
export async function rollbackWorkspaceCheckpoint(opts: {
  checkpointId: string;
  sessionId?: string;
  confirm?: boolean;
  /** Partial reject — restore only these paths (or delete if not in snapshot). */
  paths?: string[];
}): Promise<{
  ok: boolean;
  restored?: number;
  deleted?: number;
  deleted_paths?: string[];
  partial?: boolean;
  error?: string;
  message?: string;
}> {
  const sessionId = opts.sessionId ?? (await ensureSession());
  const res = await fetch('/workspace/checkpoint/rollback', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [SESSION_HEADER]: sessionId,
    },
    body: JSON.stringify({
      checkpoint_id: opts.checkpointId,
      session_id: sessionId,
      confirm: opts.confirm !== false,
      ...(opts.paths?.length ? { paths: opts.paths } : {}),
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    restored?: number;
    deleted?: number;
    deleted_paths?: string[];
    partial?: boolean;
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      ok: false,
      error: data.error || `HTTP_${res.status}`,
      message: data.message,
    };
  }
  return {
    ok: data.ok !== false,
    restored: data.restored,
    deleted: data.deleted,
    deleted_paths: data.deleted_paths,
    partial: data.partial,
    error: data.error,
    message: data.message,
  };
}

/** Checkpoint snapshot vs current disk (truncate preview for mutate review). */
export async function fetchCheckpointPreview(opts: {
  checkpointId: string;
  path: string;
  sessionId?: string;
}): Promise<{
  ok: boolean;
  path?: string;
  before?: string | null;
  after?: string | null;
  before_bytes?: number;
  after_bytes?: number;
  changed?: boolean;
  in_checkpoint?: boolean;
  is_new?: boolean;
  diff_lines?: string[];
  diff_added?: number;
  diff_removed?: number;
  diff_truncated?: boolean;
  error?: string;
}> {
  const sessionId = opts.sessionId ?? (await ensureSession());
  const q = new URLSearchParams({
    checkpoint_id: opts.checkpointId,
    path: opts.path,
    session_id: sessionId,
  });
  const res = await fetch(`/workspace/checkpoint/preview?${q}`, {
    headers: { [SESSION_HEADER]: sessionId },
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    return {
      ok: false,
      error: String(data.message || data.error || `HTTP_${res.status}`),
    };
  }
  return data as {
    ok: boolean;
    path?: string;
    before?: string | null;
    after?: string | null;
    before_bytes?: number;
    after_bytes?: number;
    changed?: boolean;
    in_checkpoint?: boolean;
    is_new?: boolean;
    diff_lines?: string[];
    diff_added?: number;
    diff_removed?: number;
    diff_truncated?: boolean;
  };
}

export type ActiveTerminalJob = {
  id: string;
  command: string;
  started_at: number;
  age_ms: number;
  kind: 'agent' | 'ui' | 'other';
};

export async function listActiveRunTerminalJobs(): Promise<{
  ok: boolean;
  jobs: ActiveTerminalJob[];
}> {
  const res = await fetch('/fs/run-terminal/jobs', { cache: 'no-store' });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    jobs?: ActiveTerminalJob[];
  };
  if (!res.ok) return { ok: false, jobs: [] };
  return { ok: data.ok !== false, jobs: Array.isArray(data.jobs) ? data.jobs : [] };
}

/** Cancel long-running shell job (UI async terminal or agent_* session job). */
export async function cancelRunTerminalJob(opts: {
  jobId?: string;
  sessionId?: string;
}): Promise<{ ok: boolean; cancelled: boolean }> {
  const res = await fetch('/fs/run-terminal/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      job_id: opts.jobId,
      session_id: opts.sessionId,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; cancelled?: boolean };
  return { ok: res.ok && data.ok !== false, cancelled: Boolean(data.cancelled) };
}

/** SSH servers (data/config/ssh-servers.json). No key body or passphrase is stored or returned. */
export type SshKeyState = 'ready' | 'locked' | 'missing' | 'invalid' | 'unknown';
/** Server kind: Linux/macOS (posix, default) or Windows (cmd / powershell). */
export type SshShell = 'posix' | 'cmd' | 'powershell';

export type SshEndpoint = { host:string; port:number; type:'lan'|'name'|'tailscale'|'public' };
export interface SshServerItem {
  pairing?: { kind:'host-pair'|'ssh-invite'; hostLabel:string; endpoints:SshEndpoint[]; pairedAt:string; hostId?:string; deviceId?:string; inviteId?:string };
  id: string;
  label: string;
  host: string;
  port: number;
  username: string;
  /** Path of the private key file on this PC. */
  keyPath: string;
  defaultCwd?: string;
  shell?: SshShell;
  encoding?: 'utf8' | 'cp949';
  auth?: 'key' | 'password';
  jumpServerId?: string;
  hostKeySha256?: string;
  trustedAt?: string;
  trusted?: boolean;
  keyState?: SshKeyState;
  /** An encrypted copy of the key passphrase is stored on this PC. */
  remembered?: boolean;
  rememberState?: 'none' | 'stored' | 'unreadable';
  /** A password or key passphrase is needed to unlock (false for a key without passphrase). */
  needsSecret?: boolean;
  /** Deployed by the organization: address, server kind and fingerprint are read-only. */
  managed?: boolean;
  /** Name of the organization feature that deployed a managed connection. */
  managedBy?: string;
}

export class SshPendingInvite extends Error {
  readonly id: string;
  readonly servers: SshServerItem[];
  constructor(message:string,id:string,servers:SshServerItem[]) { super(message); this.id=id; this.servers=servers; }
}

type SshApiBody = {
  id?: string;
  ok?: boolean;
  servers?: SshServerItem[];
  fingerprint?: string;
  trusted?: boolean;
  changed?: boolean;
  message?: string;
  error?: string;
};

async function sshRequest<T = SshApiBody>(path: string, method: 'GET' | 'PUT' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as SshApiBody;
  if (!res.ok) {
    const code = data.error || `HTTP_${res.status}`;
    if (code === 'SSH_INVITE_KEY_NOT_ADDED' && data.id && Array.isArray(data.servers)) throw new SshPendingInvite(data.message || '서버 관리자가 아직 열쇠를 넣지 않았습니다.',data.id,data.servers);
    throw new Error(data.message ? `${code} · ${data.message}` : code);
  }
  return data as T;
}

export interface SshDeviceInfo { device_label:string; key_fp:string; public_key:string; created_at:string }
export interface SshHostState {
  configured:boolean; open:boolean; label:string; defaultCwd:string; port:number; shell:'cmd'|'powershell'; autoStart:boolean;
  endpoints:SshEndpoint[]; hostKeySha256:string; expiresAt:string|null; blockedExternal:number;
  devices:{id:string;label:string;fingerprint:string;lastSeenAt:string}[];
  audit:{time:string;device:string;ip:string;command:string;cwd:string;exitCode:number|null;durationMs:number;result:string}[];
}
export interface SshInviteRecord { invite_id:string; device_label:string; key_fp:string; account:string; issued_at:string; removeCommand:string }
export const getSshSharingStatus = () => sshRequest<{hostConfigured:boolean;hostOpen:boolean;deviceKey:boolean}>('/ssh/status','GET');
export const getSshHost = () => sshRequest<{ status:SshHostState }>('/ssh/host','GET');
export const changeSshHost = (op:'open'|'close'|'settings'|'code'|'devices',body:object={}) => sshRequest<{status:SshHostState;code?:string}>('/ssh/host/'+op,'POST',body);
export const getSshDeviceKey = () => sshRequest<{deviceKey:SshDeviceInfo|null}>('/ssh/device-key','GET');
export const makeSshDeviceCode = (label?:string) => sshRequest<{deviceKey:SshDeviceInfo;code:string}>('/ssh/device-key','POST',{label});
export const useSshCode = (code:string,expectedId?:string) => sshRequest<{kind:'key-request';device_label:string;key_fp:string}|{kind:'host-pair'|'ssh-invite';id:string;servers:SshServerItem[]}>('/ssh/code','POST',{code,expectedId});
export const checkSshCodeLogin = async (id:string) => (await sshRequest<{servers:SshServerItem[]}>('/ssh/code/check','POST',{id})).servers;
export const inspectInviteKey = (keyCode:string) => sshRequest<{device_label:string;key_fp:string}>('/ssh/invites','POST',{step:'inspect',keyCode});
export type SshInviteInput = {serverId:string;keyCode:string;account:string};
export const prepareSshInvite = (input:SshInviteInput) => sshRequest<{invite_id:string;keyLine:string;addCommand:string}>('/ssh/invites','POST',{...input,step:'prepare'});
export const issueSshInvite = (input:SshInviteInput,invite_id:string,installed:boolean) => sshRequest<{code:string}>('/ssh/invites','POST',{...input,step:'issue',invite_id,installed});
export const getSshInvites = (serverId:string) => sshRequest<{invites:SshInviteRecord[]}>('/ssh/invites?serverId='+encodeURIComponent(serverId),'GET');
export const removeSshInvite = (id:string,serverId:string) => sshRequest<{invites:SshInviteRecord[]}>('/ssh/invites/remove','POST',{id,serverId});

const sshServerList = (data: SshApiBody): SshServerItem[] => (Array.isArray(data.servers) ? data.servers : []);

export async function listSshServers(): Promise<SshServerItem[]> {
  return sshServerList(await sshRequest('/ssh/servers', 'GET'));
}

/** Trust and key state are decided by the server; only the editable fields are sent. */
export async function saveSshServers(servers: SshServerItem[]): Promise<SshServerItem[]> {
  // Managed connections are not this PC's servers; their account goes through saveManagedSshAccount.
  const payload = servers.filter((server) => !server.managed).map(({ id, label, host, port, username, keyPath, defaultCwd, encoding, auth, jumpServerId, shell }) => ({
    id, label, host, port, username, keyPath, defaultCwd, encoding, auth, jumpServerId, shell,
  }));
  return sshServerList(await sshRequest('/ssh/servers', 'PUT', { servers: payload }));
}

/** Reads the host key fingerprint only. Nothing is trusted and no key is sent. */
export async function testSshServer(id: string): Promise<{ fingerprint: string; trusted: boolean; changed: boolean }> {
  const data = await sshRequest('/ssh/servers/test', 'POST', { id });
  return { fingerprint: String(data.fingerprint ?? ''), trusted: data.trusted === true, changed: data.changed === true };
}

export async function trustSshServer(id: string, fingerprint: string): Promise<SshServerItem[]> {
  return sshServerList(await sshRequest('/ssh/servers/trust', 'POST', { id, fingerprint }));
}

/**
 * The passphrase is kept in core memory until restart. With `remember`, the core also stores
 * a copy encrypted for this Windows account; the plain value is never written to disk.
 */
export async function unlockSshServer(id: string, passphrase: string, remember = false): Promise<SshServerItem[]> {
  return sshServerList(await sshRequest('/ssh/servers/unlock', 'POST', { id, passphrase, remember }));
}

export async function lockSshServer(id: string) {
  return sshServerList(await sshRequest('/ssh/servers/lock', 'POST', { id }));
}
export async function retrySshRecall(id: string) {
  return sshServerList(await sshRequest('/ssh/servers/retry-recall', 'POST', { id }));
}

/** Deletes the remembered (encrypted) passphrase of this server. */
export async function forgetSshServer(id: string): Promise<SshServerItem[]> {
  return sshServerList(await sshRequest('/ssh/servers/forget', 'POST', { id }));
}

/** Managed connection: this PC's own account (and key file for key auth). Not a secret. */
export async function saveManagedSshAccount(id: string, username: string, keyPath?: string): Promise<SshServerItem[]> {
  return sshServerList(await sshRequest('/ssh/servers/account', 'POST', { id, username, keyPath }));
}

export interface SshKeyCandidate {
  name: string;
  path: string;
}

/** Private key files in ~/.ssh by name and path. The key body is never sent. */
export async function listSshKeyCandidates(): Promise<{ dir: string; candidates: SshKeyCandidate[] }> {
  const data = (await sshRequest('/ssh/key-candidates', 'GET')) as SshApiBody & { dir?: unknown; candidates?: unknown };
  return {
    dir: typeof data.dir === 'string' ? data.dir : '',
    candidates: Array.isArray(data.candidates) ? (data.candidates as SshKeyCandidate[]) : [],
  };
}

/** Team datasets (deployed by the organization) and this PC's operator export. */
export type DatasetStatus = 'ready' | 'stale' | 'no_access' | 'missing' | 'unreachable' | 'invalid' | 'unsupported';

export interface DatasetExportRun {
  at: string;
  ok: boolean;
  rows?: number;
  code?: string;
  message: string;
}

export interface DataConnectionItem {
  id: string;
  label: string;
  description?: string;
  featureLabel?: string;
  sourceKind: string;
  status: DatasetStatus;
  statusLabel: string;
  message: string;
  asOf?: string;
  asOfDisplay?: string;
  rowCount?: number;
  staleAfterHours: number;
  export?: {
    intervalHours: number;
    serverId?: string;
    registration?: {
      serverId: string;
      registeredAt: string;
      commandMatches: boolean;
      lastRun?: DatasetExportRun;
      lastSuccessAt?: string;
    };
  };
}

export interface DataConnectionOverview {
  operatorMode: boolean;
  /** This PC's own SSH servers (managed connections are not counted). */
  sshServerCount: number;
  datasets: DataConnectionItem[];
}

async function datasetRequest(
  path: string,
  method: 'GET' | 'PUT' | 'POST',
  body?: unknown,
): Promise<DataConnectionOverview & { run?: DatasetExportRun }> {
  const res = await fetch(path, {
    method,
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<DataConnectionOverview> & {
    run?: DatasetExportRun;
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    const code = data.error || `HTTP_${res.status}`;
    throw new Error(data.message ? `${code} · ${data.message}` : code);
  }
  return {
    operatorMode: data.operatorMode === true,
    sshServerCount: typeof data.sshServerCount === 'number' ? data.sshServerCount : 0,
    datasets: Array.isArray(data.datasets) ? data.datasets : [],
    ...(data.run ? { run: data.run } : {}),
  };
}

export async function getDataConnections(): Promise<DataConnectionOverview> {
  return datasetRequest('/datasets', 'GET');
}

/** Shows or hides the operator screens (SSH servers, export registration) on this PC. */
export async function setDataOperatorMode(enabled: boolean): Promise<DataConnectionOverview> {
  return datasetRequest('/datasets/operator-mode', 'PUT', { enabled });
}

/** The core accepts the command only when its hash equals the deployed one. */
export async function registerDatasetExport(datasetId: string, serverId: string, command: string): Promise<DataConnectionOverview> {
  return datasetRequest('/datasets/export/register', 'POST', { datasetId, serverId, command });
}

export async function removeDatasetExport(datasetId: string): Promise<DataConnectionOverview> {
  return datasetRequest('/datasets/export/remove', 'POST', { datasetId });
}

export async function runDatasetExport(datasetId: string): Promise<DataConnectionOverview & { run?: DatasetExportRun }> {
  return datasetRequest('/datasets/export/run', 'POST', { datasetId });
}

/** User MCP servers (remote Streamable HTTP — data/config/user-mcp-servers.json). */
export interface UserMcpServerItem {
  id: string;
  url: string;
  authToken?: string;
  authConfigured?: boolean;
  enabled?: boolean;
  /** Tool list in each request: auto (by size) / lazy (search when needed) / eager (all tools). */
  expose?: 'auto' | 'lazy' | 'eager';
}

export async function listUserMcpServers(): Promise<{
  ok: boolean;
  path?: string;
  servers: UserMcpServerItem[];
  note?: string;
}> {
  const res = await fetch('/mcp/servers', { cache: 'no-store' });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    path?: string;
    servers?: UserMcpServerItem[];
    note?: string;
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.message || data.error || `MCP 목록 실패 (${res.status})`);
  }
  return {
    ok: data.ok !== false,
    path: data.path,
    servers: Array.isArray(data.servers) ? data.servers : [],
    note: data.note,
  };
}

export async function saveUserMcpServers(
  servers: UserMcpServerItem[],
): Promise<{ ok: boolean; after?: number }> {
  const res = await fetch('/mcp/servers', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ servers }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    after?: number;
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.message || data.error || `MCP 저장 실패 (${res.status})`);
  }
  return { ok: data.ok !== false, after: data.after };
}

export async function testUserMcpServer(
  id: string,
): Promise<{ ok: boolean; tool_count?: number; tools?: string[]; catalog_bytes?: number; exposure?: 'eager' | 'lazy'; error?: string }> {
  const res = await fetch('/mcp/servers/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    tool_count?: number;
    tools?: string[];
    catalog_bytes?: number;
    exposure?: 'eager' | 'lazy';
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    return {
      ok: false,
      error: data.error || data.message || `HTTP_${res.status}`,
    };
  }
  return {
    ok: data.ok !== false,
    tool_count: data.tool_count,
    tools: data.tools,
    catalog_bytes: data.catalog_bytes,
    exposure: data.exposure,
    error: data.error,
  };
}

export async function importSkillPackage(zipPath: string): Promise<SkillListItem> {
  const res = await fetch('/skills/package', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ zip_path: zipPath }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.message || data.error || `스킬 설치 실패 (${res.status})`) as Error & {
      existingId?: string;
      existingLabel?: string;
    };
    if (typeof data.existing_id === 'string' && data.existing_id) error.existingId = data.existing_id;
    if (typeof data.existing_label === 'string' && data.existing_label) error.existingLabel = data.existing_label;
    throw error;
  }
  return data as SkillListItem;
}

/**
 * Brand work kits (locker/bundled) + local overlay presets — not org module zip.
 * Install-only: package copy + plugin toggles. No runtime skill hints.
 */
export interface AgentProfile {
  id: string;
  label: string;
  description?: string;
  version: 2;
  plugins: { enable: Record<string, boolean> };
  created_at: string;
  updated_at: string;
}

export type ShelfInstallStatus =
  | 'available'
  | 'installed'
  | 'update_available'
  | 'missing_asset';

export interface WorkKitShelf {
  schema_version: 1;
  id: string;
  group: string;
  label: string;
  description?: string;
  pull: Array<'agent-plugins' | 'skills'>;
  plugins: { enable: Record<string, boolean> };
  features?: {
    enable?: Record<string, { required?: boolean }>;
  };
  hints?: { needs_organization_module?: boolean };
  origin: 'locker' | 'bundled' | 'catalog';
  install_status?: ShelfInstallStatus;
  feed_asset_sequence?: number;
}

export interface WorkKitCatalogGroup {
  id: string;
  label: string;
  order: number;
  shelves: WorkKitShelf[];
}

export interface AgentProfileApplied {
  profile_id: string;
  group?: string;
  kit_id?: string;
  origin?: 'locker' | 'bundled' | 'overlay';
  applied_at: string;
}

export interface ProfileApplyResult {
  ok: boolean;
  profile_id: string;
  group?: string;
  kit_id?: string;
  toggled: Array<{ id: string; enabled: boolean }>;
  pulled_plugins?: string[];
  pulled_skills?: string[];
  installed_features?: string[];
  enabled_features?: string[];
  warnings: string[];
}

export interface AppliedWorkKitSummary {
  label: string | null;
  group: string | null;
  kit_id: string | null;
  install_status: ShelfInstallStatus | null;
}

export interface WorkKitCatalogCheckResult {
  feed_url: string | null;
  feed_sequence: number | null;
  cached_sequence: number | null;
  update_available: boolean;
  feed_host?: string | null;
  asset_url_mode?: 'kit_template' | 'update_template' | 'mirrors' | 'github_default';
}

export interface WorkKitCatalogConfig {
  feed_url: string | null;
  feed_configured: boolean;
  feed_host: string | null;
  asset_url_mode: 'kit_template' | 'update_template' | 'mirrors' | 'github_default';
  migration_hint: string;
}

export async function fetchProfiles(): Promise<{
  locker_root: string;
  feed_sequence: number | null;
  groups: WorkKitCatalogGroup[];
  overlays: AgentProfile[];
  /** @deprecated use overlays */
  profiles: AgentProfile[];
  applied: AgentProfileApplied | null;
  applied_kits: AgentProfileApplied[];
  applied_work_kit?: AppliedWorkKitSummary | null;
  can_restore: boolean;
  organization_features: OrganizationFeatureStatus[];
}> {
  const res = await fetch('/profiles');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로필 조회 실패 (${res.status})`);
  const overlays = Array.isArray(data.overlays)
    ? data.overlays
    : Array.isArray(data.profiles)
      ? data.profiles
      : [];
  return {
    locker_root: typeof data.locker_root === 'string' ? data.locker_root : '',
    feed_sequence: typeof data.feed_sequence === 'number' ? data.feed_sequence : null,
    groups: Array.isArray(data.groups) ? data.groups : [],
    overlays,
    profiles: overlays,
    applied: data.applied ?? null,
    applied_kits: Array.isArray(data.applied_kits) ? data.applied_kits : (data.applied ? [data.applied] : []),
    applied_work_kit: data.applied_work_kit ?? null,
    can_restore: data.can_restore === true,
    organization_features: Array.isArray(data.organization_features) ? data.organization_features : [],
  };
}

export async function checkWorkKitCatalog(): Promise<WorkKitCatalogCheckResult> {
  const res = await fetch('/profiles/catalog/check');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `카탈로그 확인 실패 (${res.status})`);
  return data as WorkKitCatalogCheckResult;
}

export async function fetchWorkKitCatalogConfig(): Promise<WorkKitCatalogConfig> {
  const res = await fetch('/profiles/catalog/config');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `카탈로그 설정 조회 실패 (${res.status})`);
  return data as WorkKitCatalogConfig;
}

export async function refreshWorkKitCatalog(feedPath?: string): Promise<{ ok: boolean; sequence: number }> {
  const res = await fetch('/profiles/catalog/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(feedPath ? { feed_path: feedPath } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `카탈로그 동기화 실패 (${res.status})`);
  return { ok: data.ok === true, sequence: Number(data.sequence) || 0 };
}

export async function installWorkKitShelf(group: string, id: string): Promise<{ ok: boolean }> {
  const res = await fetch(`/profiles/shelves/${encodeURIComponent(group)}/${encodeURIComponent(id)}/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `키트 받기 실패 (${res.status})`);
  return { ok: data.ok === true };
}

export async function uninstallWorkKitShelf(group: string, id: string): Promise<{ ok: boolean }> {
  const res = await fetch(`/profiles/shelves/${encodeURIComponent(group)}/${encodeURIComponent(id)}/uninstall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `키트 제거 실패 (${res.status})`);
  return { ok: data.ok === true };
}

export async function saveProfile(
  profile: Partial<AgentProfile> & { id: string },
): Promise<AgentProfile> {
  const res = await fetch('/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로필 저장 실패 (${res.status})`);
  return data as AgentProfile;
}

export async function applyWorkKitProfile(group: string, id: string): Promise<ProfileApplyResult> {
  const res = await fetch('/profiles/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group, id, confirm: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로필 적용 실패 (${res.status})`);
  return data as ProfileApplyResult;
}

export async function unapplyWorkKitProfile(group: string, id: string): Promise<ProfileApplyResult> {
  const res = await fetch('/profiles/unapply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group, id, confirm: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `적용 해제 실패 (${res.status})`);
  return data as ProfileApplyResult;
}

export async function applyProfile(id: string): Promise<ProfileApplyResult> {
  const res = await fetch(`/profiles/${encodeURIComponent(id)}/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로필 적용 실패 (${res.status})`);
  return data as ProfileApplyResult;
}

export async function restoreProfileLastState(): Promise<ProfileApplyResult> {
  const res = await fetch('/profiles/restore-last', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `되돌리기 실패 (${res.status})`);
  return data as ProfileApplyResult;
}

export async function deleteProfile(id: string): Promise<void> {
  const res = await fetch(`/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `프로필 삭제 실패 (${res.status})`);
}

