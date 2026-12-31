import type { SessionStore } from '../sessions/session-store.js';
import { resolveContextBudgets } from '../providers/model-context-limits.js';
import { sanitizeHistoryForModel } from './chat-filters.js';

export function agentHistoryWindow(store: Pick<SessionStore, 'historySlice'>, id: string, model = '', env = process.env) {
  const { historyTurns, historyCompressChars } = resolveContextBudgets(model, env);
  const fixed = Boolean(env.MY_AGENT_HISTORY_TURNS?.trim());
  const cap = fixed ? historyTurns : Math.min(160, historyTurns * 4);
  const tail = store.historySlice(id, -1, cap);
  // Current request is sent separately. Keep the normal recent allocation even for
  // long texts; the existing replay-aware compressor still owns the final budget.
  const candidates = tail.messages.slice(0, -1);
  let from = candidates.length;
  let cost = 0;
  while (from > 0) {
    const next = candidates[from - 1].content.length + 16;
    if (candidates.length - from >= historyTurns - 1 && cost + next > historyCompressChars) break;
    cost += next;
    from--;
  }
  // Keep cache prefixes stable for short runs of turns without losing a 20-row block.
  const slack = candidates.length - from - (historyTurns - 1);
  if (slack > 0) from += Math.min(slack, (4 - (tail.start + from) % 4) % 4);
  const count = tail.start + from;
  const history = sanitizeHistoryForModel(candidates.slice(from));
  const olderHistory = !count || fixed ? undefined : {
    count,
    read(end: number) {
      if (!Number.isSafeInteger(end) || end < 1 || end > count) return;
      const page = store.historySlice(id, end, 12);
      if (page.total !== tail.total) return;
      return page.messages.flatMap((m, i) => {
        if (m.role !== 'user' && m.role !== 'assistant') return [];
        const [visible] = sanitizeHistoryForModel([m]);
        return visible ? [{ position: page.start + i + 1, role: m.role, text: visible.content }] : [];
      });
    },
  };
  const current = tail.messages.at(-1);
  const prior = candidates.at(-1);
  const decisionTurn = current?.role === 'user' ? {
    userPosition: tail.total, user: current.content,
    proposal: prior?.role === 'assistant' && history.at(-1)?.content === prior.content ? prior.content : undefined,
  } : undefined;
  return { history, olderHistory, decisionTurn };
}
