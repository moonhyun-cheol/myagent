export type SchedulerTriggerType = 'time' | 'sequence' | 'on_action' | 'condition' | 'manual';
export type SchedulerMisfirePolicy = 'skip' | 'run_once';
export type SchedulerRunSource = 'scheduled' | 'manual' | 'action';
export type SchedulerRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type SchedulerContentOutcome = 'success' | 'warning' | 'failed' | 'blocked';

export interface SchedulerTrigger {
  type: SchedulerTriggerType;
  config: Record<string, unknown>;
}

export interface PersonalSchedulerTask {
  id: string;
  name: string;
  description: string;
  instruction: string;
  triggers: SchedulerTrigger[];
  enabled: boolean;
  next_run_at: string | null;
  misfire_policy: SchedulerMisfirePolicy;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  /**
   * Absolute workspace folders bound when the task was created. A scheduled run opens its
   * temporary chat with these roots so the tool runtime (run_terminal, files) is available.
   * Empty/absent = plain chat without workspace tools.
   */
  workspace_roots?: string[];
}

export interface SchedulerTaskInput {
  name: string;
  description?: string;
  instruction: string;
  triggers: SchedulerTrigger[];
  enabled?: boolean;
  misfire_policy?: SchedulerMisfirePolicy;
  /** undefined = keep the existing binding on update; [] = unbind. */
  workspace_roots?: string[];
}

export interface SchedulerRun {
  id: string;
  task_id: string;
  source: SchedulerRunSource;
  status: SchedulerRunStatus;
  outcome?: SchedulerContentOutcome | null;
  started_at: string | null;
  finished_at: string | null;
  result_text: string | null;
  error: string | null;
  created_at: string;
}

export interface SchedulerFeedAttachment {
  name: string;
  path?: string;
  mime?: string;
  size?: number;
  /** HTTP(S) page from a completed isolated run; opened only by an explicit user action. */
  browser_url?: string;
}

export interface SchedulerFeedItem {
  id: string;
  run_id: string | null;
  task_id: string;
  kind: 'result' | 'error' | 'status';
  outcome?: SchedulerContentOutcome;
  /**
   * kind=status 세부 사유. skipped_offline=앱이 꺼져 있던 동안 예정 시각이 지나 misfire_policy=skip으로
   * 건너뜀, expired_offline=건너뛴 뒤 남은 예정 실행이 없음(한 번 실행 작업 소멸),
   * interrupted=앱 종료 등으로 실행이 끝나지 못함.
   */
  status_reason?: 'skipped_offline' | 'expired_offline' | 'interrupted';
  /** 건너뛴 실행의 원래 예정 시각. */
  scheduled_at?: string;
  title: string;
  message: string;
  attachments: SchedulerFeedAttachment[];
  created_at: string;
  read_at: string | null;
}

export interface SchedulerExecutionResult {
  status: 'succeeded' | 'cancelled';
  content: string;
  attachments?: SchedulerFeedAttachment[];
}

export interface SchedulerWeeklyQueueItem {
  week_key: string;
  task_id: string;
  available_at: string;
  created_at: string;
  origin_week_key?: string;
}

export interface SchedulerWeeklyQueue {
  week_key: string;
  created_at: string;
  remaining: SchedulerWeeklyQueueItem[];
}

export interface SchedulerWeeklyCompletedItem extends SchedulerWeeklyQueueItem {
  consumed_at: string;
  resolution: 'executed' | 'expired' | 'carried';
  reason: 'claimed' | 'week_changed';
}

export interface SchedulerWeeklyCompletedList {
  week_key: string;
  created_at: string;
  items: SchedulerWeeklyCompletedItem[];
}
