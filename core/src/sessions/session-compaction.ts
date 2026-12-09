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
