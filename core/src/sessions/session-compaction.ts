import { clipToolActivityOutput, redactActivityBounded } from '../agent/tool-activity.js';
import { SESSION_LIMITS } from '../runtime/limits-ledger.js';

export interface CompactedMessageBody {
  body: string;
  /** Tool-activity rows whose stored output was shortened. */
  clipped: number;
}

/**
 * Clip stored tool-activity outputs of one message row (JSON text) to the live per-row cap.
 * The newest output is kept behind the usual drop marker; every other field keeps its value
 * and key order. Returns null when nothing changes, so a second pass writes nothing.
 * Rows written before the live cap (B19) could hold tens of MB per tool call.
 */
export function compactMessageBody(
  body: string,
  limit: number = SESSION_LIMITS.toolActivityOutputChars,
): CompactedMessageBody | null {
  // A body no longer than the cap cannot contain an output over it.
  if (body.length <= limit) return null;
  let message: { tool_activity?: unknown } & Record<string, unknown>;
  try { message = JSON.parse(body) as typeof message; } catch { return null; }
  const rows = message?.tool_activity;
  if (!Array.isArray(rows)) return null;
  let clipped = 0;
  const next = rows.map((row: unknown) => {
    const item = row as { output?: unknown } | null;
    if (!item || typeof item.output !== 'string' || item.output.length <= limit) return row;
    const out = clipToolActivityOutput(item.output, redactActivityBounded, limit);
    if (out.output === item.output) return row;
    clipped += 1;
    return { ...item, output: out.output, truncated: true };
  });
  if (!clipped) return null;
  return { body: JSON.stringify({ ...message, tool_activity: next }), clipped };
}

/** True when a Responses replay item list carries inline image data. */
export function replayItemsHaveImages(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  const stack: unknown[] = [...items];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) { stack.push(...value); continue; }
    const rec = value as Record<string, unknown>;
    if (rec.type === 'input_image' || rec.type === 'image_url') return true;
    for (const v of Object.values(rec)) if (v && typeof v === 'object') stack.push(v);
  }
  return false;
}

/**
 * I-3: after a run finished, its client-replay chain cannot be reused by the next question
 * (history replays text only, so the prefix check fails and the chain is rebuilt). A chain
 * that holds images is dropped instead of kept as dead weight. Usage and the tool schema
 * hash stay; returns null when the state has no images (nothing to write).
 */
export function dropReplayImages<T extends { replay_items?: unknown[]; request_contract?: unknown; next_message_index: number; invalidation_reason?: string; updated_at: string }>(
  state: T,
  now = new Date().toISOString(),
): T | null {
  if (!replayItemsHaveImages(state.replay_items)) return null;
  const next = { ...state };
  delete next.replay_items;
  delete next.request_contract;
  next.next_message_index = 0;
  next.invalidation_reason = 'run_finished_images_dropped';
  next.updated_at = now;
  return next;
}
