/**
 * Remaining whole-task time for a live run (redesign 7-4).
 * The server announces `deadline_at` in `run_state`; this turns it into a short label.
 * Pure: the caller passes `now`, so the label can be tested without a clock.
 */
export type RunRemainingTone = 'normal' | 'warning' | 'over';

export interface RunRemaining {
  text: string;
  tone: RunRemainingTone;
}

/** Label turns to a warning colour in the last 10 minutes. */
export const RUN_REMAINING_WARNING_MS = 10 * 60_000;

export function formatRunRemaining(deadlineAt: number | undefined, now: number): RunRemaining | null {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt) || !Number.isFinite(now)) return null;
  const left = deadlineAt - now;
  if (left <= 0) return { text: '작업 시간 제한 도달 · 정리 중', tone: 'over' };
  const tone: RunRemainingTone = left <= RUN_REMAINING_WARNING_MS ? 'warning' : 'normal';
  if (left < 60_000) return { text: '남은 작업 시간 1분 미만', tone };
  const totalMinutes = Math.floor(left / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const label = hours > 0 ? (minutes > 0 ? `${hours}시간 ${minutes}분` : `${hours}시간`) : `${minutes}분`;
  return { text: `남은 작업 시간 ${label}`, tone };
}
