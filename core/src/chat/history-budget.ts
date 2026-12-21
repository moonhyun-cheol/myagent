import { createHash } from 'node:crypto';
import { loadHarnessPolicy } from '../providers/harness-policy.js';
import { reportPromptCut } from '../agent/prompt-ledger.js';
import {
  buildContextBudgetSnapshot,
  resolveContextBudgets,
  type BudgetDebitOpts,
  type ContextBudgetSnapshot,
} from '../providers/model-context-limits.js';

export type CompressTelemetry = {
  foldedTurns: number;
  charsBefore: number;
  charsAfter: number;
  modelId: string | null;
  contextLength: number;
  effectiveContextLength: number;
  budgetScale: number;
  usedFallback128k: boolean;
  compressed: boolean;
  pinnedFactCount: number;
};

export type FoldNoteStore = {
  load(key: string): StoredFoldNote | null;
  save(key: string, sig: string, content: string, count?: number): void;
};

/** `count` = folded head length; lets the next request keep the same boundary. */
export type StoredFoldNote = { sig: string; content: string; count?: number };

export type HistoryBudgetOpts = {
  modelId?: string | null;
  pinnedFacts?: string[];
  debit?: BudgetDebitOpts;
  /**
   * Reuse the same note while folded messages, format and pinned facts match.
   */
  foldNoteKey?: string;
  /** Durable fold-note store so the reused note survives an app restart. */
  foldNoteStore?: FoldNoteStore;
  olderHistory?: import('../agent/prior-turn-pages.js').OlderHistory;
  onCompress?: (t: CompressTelemetry) => void;
  onSnapshot?: (s: ContextBudgetSnapshot) => void;
};

/** Default turn window for chat + code-agent (overridable via MY_AGENT_HISTORY_TURNS + model scale). */
export function getHistoryTurns(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HistoryBudgetOpts,
): number {
  if (opts?.modelId) return resolveContextBudgets(opts.modelId, env, opts.debit).historyTurns;
  return loadHarnessPolicy(env).historyTurns;
}

export function getHistoryAssistantMaxChars(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HistoryBudgetOpts,
): number {
  if (opts?.modelId) {
    return resolveContextBudgets(opts.modelId, env, opts.debit).historyAssistantMaxChars;
  }
  return loadHarnessPolicy(env).historyAssistantMaxChars;
}

type ReplayMessage = { role: string; content: string; model_context?: string; model_user?: string; model_image_note?: string };

function totalHistoryChars(messages: ReplayMessage[]): number {
  let n = 0;
  for (const m of messages) {
    // Match buildAgentMessages: replay replaces (not supplements) the saved user text.
    const replay = m.role === 'user' && typeof m.model_context === 'string';
    const text = replay && typeof m.model_user === 'string' ? m.model_user : String(m.content ?? '');
    if (replay) n += m.model_context!.length;
    if (m.role === 'user' && m.model_image_note) {
      n += m.model_image_note.length + (text.trim() ? text.length + 2 : 0);
    } else n += text.length;
  }
  return n;
}

/**
 * Fold boundary granularity. The fold note heads the history, so a boundary that
 * moved on every turn rewrote the whole cached prefix. Folding in fixed steps keeps
 * the note byte-identical for several turns so provider prompt caches can hit.
 */
export const HISTORY_FOLD_STEP = 20;

const FOLD_NOTE_CACHE_MAX = 200;
const foldNoteCache = new Map<string, StoredFoldNote>();

function foldSignature(head: Array<{ role: string; content: string }>, pinned: string[]): string {
  const h = createHash('sha256');
  h.update(JSON.stringify(['head-tail-v1', pinned]));
  h.update(String(head.length));
  for (const m of head) {
    h.update('\u0000');
    h.update(m.role);
    h.update('\u0001');
    h.update(String(m.content ?? ''));
  }
  return h.digest('hex');
}

function rememberFoldNote(key: string, sig: string, content: string, count?: number): void {
  foldNoteCache.delete(key);
  foldNoteCache.set(key, { sig, content, count });
  while (foldNoteCache.size > FOLD_NOTE_CACHE_MAX) {
    const oldest = foldNoteCache.keys().next().value;
    if (oldest === undefined) break;
    foldNoteCache.delete(oldest);
  }
}

function headTail(text: string, limit: number, marker: string): string {
  const tail = Math.floor((limit - marker.length) * 0.4);
  return text.slice(0, limit - marker.length - tail).replace(/[\uD800-\uDBFF]$/, '')
    + marker + text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
}

export const FOLDED_USER_MAX_CHARS = 200;
function excerptForRole(role: string, content: string): string {
  const c = String(content || '').replace(/\s+/g, ' ').trim();
  // Assistant share was 120: too short to keep the conclusion of an earlier answer.
  const max = role === 'user' ? FOLDED_USER_MAX_CHARS : role === 'assistant' ? 400 : 80;
  if (c.length <= max) return c;
  return headTail(c, max, ' […] ');
}

function normalizePinnedFacts(facts: string[] | undefined): string[] {
  if (!Array.isArray(facts)) return [];
  return [...new Set(facts.map((f) => String(f || '').trim()).filter(Boolean))].slice(0, 24);
}

/**
 * Deterministic history compress: when total chars exceed budget, fold older
 * user/assistant turns into one compact note; keep recent N verbatim.
 * Pinned facts always appear at the top of the fold note.
 * Does not write back to SessionStore — request-scoped only.
 */
export function applyHistoryContextCompress<T extends { role: string; content: string }>(
  messages: T[],
  env: NodeJS.ProcessEnv = process.env,
  opts?: HistoryBudgetOpts,
): T[] {
  if (!messages.length) return messages;
  const pinned = normalizePinnedFacts(opts?.pinnedFacts);
  const budgets = opts?.modelId
    ? resolveContextBudgets(opts.modelId, env, opts.debit)
    : {
        historyKeepRecent: loadHarnessPolicy(env).historyKeepRecent,
        historyCompressChars: loadHarnessPolicy(env).historyCompressChars,
        contextLength: 128_000,
        effectiveContextLength: 120_000,
        scale: 1,
        limitsFallback: true,
      };
  const keepRecent = budgets.historyKeepRecent;
  const compressChars = budgets.historyCompressChars;
  const charsBefore = totalHistoryChars(messages);

  const emit = (compressed: boolean, foldedTurns: number, out: T[]) => {
    const charsAfter = totalHistoryChars(out);
    const telemetry: CompressTelemetry = {
      foldedTurns,
      charsBefore,
      charsAfter,
      modelId: opts?.modelId ?? null,
      contextLength: budgets.contextLength ?? 128_000,
      effectiveContextLength: budgets.effectiveContextLength ?? budgets.contextLength ?? 128_000,
      budgetScale: budgets.scale ?? 1,
      usedFallback128k: Boolean(budgets.limitsFallback),
      compressed,
      pinnedFactCount: pinned.length,
    };
    opts?.onCompress?.(telemetry);
    opts?.onSnapshot?.(
      buildContextBudgetSnapshot({
        modelId: opts?.modelId,
        usedChars: charsAfter,
        compressed,
        foldedTurns,
        debit: opts?.debit,
        env,
      }),
    );
  };

  if (charsBefore <= compressChars || messages.length <= keepRecent) {
    emit(false, 0, messages);
    return messages;
  }

  // Sticky boundary: while the previously folded head is unchanged and the recent tail
  // still fits the budget, keep the same fold. Recomputing it every request moved the
  // boundary by one question each time (the note heads the history, so cache read 0).
  const stickyKey = opts?.foldNoteKey;
  if (stickyKey) {
    const fits = (n: StoredFoldNote | null | undefined): n is StoredFoldNote & { count: number } => {
      const count = n?.count;
      if (!n || typeof count !== 'number' || !Number.isInteger(count)) return false;
      if (count < 1 || count > messages.length - keepRecent) return false;
      if (messages.length - count > keepRecent + HISTORY_FOLD_STEP) return false;
      if (totalHistoryChars(messages.slice(count)) > compressChars) return false;
      return foldSignature(messages.slice(0, count), pinned) === n.sig;
    };
    let prior: StoredFoldNote | null | undefined = foldNoteCache.get(stickyKey);
    if (!fits(prior) && opts.foldNoteStore) {
      try {
        prior = opts.foldNoteStore.load(stickyKey);
      } catch {
        prior = null;
      }
    }
    if (fits(prior)) {
      rememberFoldNote(stickyKey, prior.sig, prior.content, prior.count);
      const out = [{ role: 'user', content: prior.content } as T, ...messages.slice(prior.count)];
      emit(true, prior.count, out);
      return out;
    }
  }

  const rawFold = messages.length - keepRecent;
  // Never round into the protected recent window. Grow the fold if alignment
  // alone would leave an oversized tail; the sticky boundary handles later growth.
  let foldCount = rawFold >= HISTORY_FOLD_STEP
    ? Math.floor(rawFold / HISTORY_FOLD_STEP) * HISTORY_FOLD_STEP
    : rawFold;
  if (foldCount < rawFold && totalHistoryChars(messages.slice(foldCount)) > compressChars) {
    foldCount = rawFold;
  }
  const head = messages.slice(0, foldCount);
  const tail = messages.slice(foldCount);
  // A saturated recent window can slide by one exchange. Verify the displaced
  // pair against the saved note, without changing current-window source indices.
  const older = opts?.olderHistory;
  const previous = stickyKey && older && older.count >= 2 ? foldNoteCache.get(stickyKey) : undefined;
  if (older && previous?.count === foldCount && foldCount > 2) {
    let pair: ReturnType<typeof older.read> = undefined;
    try { pair = older.read(older.count)?.slice(-2); } catch { /* optional history unavailable */ }
    if (pair?.length === 2 && pair[0].position === older.count - 1 && pair[1].position === older.count
      && pair.every(m => m.role === 'user' || m.role === 'assistant') && pair[0].role !== pair[1].role) {
      const restored = pair.map(({ role, text }) => ({ role, content: text }));
      const extra = head.slice(-2);
      if (foldSignature([...restored, ...head.slice(0, -2)], pinned) === previous.sig
        && extra.every(m => (m.role === 'user' || m.role === 'assistant') && m.content.trim())) {
        // Only the two new excerpts follow the verified note. Never expand the replay tail.
        const addition = ['[history compress · 2 earlier turns folded]',
          ...extra.map(m => `- ${m.role}: ${excerptForRole(m.role, m.content)}`)].join('\n');
        const out = [{ role: 'user', content: previous.content } as T, { role: 'user', content: addition } as T, ...tail];
        emit(true, foldCount, out);
        return out;
      }
    }
  }
  const sig = opts?.foldNoteKey ? foldSignature(head, pinned) : '';
  let cachedNote = opts?.foldNoteKey ? foldNoteCache.get(opts.foldNoteKey) : undefined;
  if (opts?.foldNoteKey && (!cachedNote || cachedNote.sig !== sig) && opts.foldNoteStore) {
    try {
      const stored = opts.foldNoteStore.load(opts.foldNoteKey);
      if (stored && stored.sig === sig) {
        cachedNote = stored;
        rememberFoldNote(opts.foldNoteKey, stored.sig, stored.content);
      }
    } catch {
      /* store is best-effort */
    }
  }
  if (cachedNote && cachedNote.sig === sig) {
    if (opts?.foldNoteKey && cachedNote.count !== head.length) {
      rememberFoldNote(opts.foldNoteKey, cachedNote.sig, cachedNote.content, head.length);
      try {
        opts.foldNoteStore?.save(opts.foldNoteKey, cachedNote.sig, cachedNote.content, head.length);
      } catch {
        /* store is best-effort */
      }
    }
    const out = [{ role: 'user', content: cachedNote.content } as T, ...tail];
    emit(true, head.length, out);
    return out;
  }
  const lines: string[] = [
    `[history compress · ${head.length} earlier turns folded]`,
  ];
  if (pinned.length) {
    lines.push('[pinned facts]');
    for (const f of pinned) lines.push(`- ${f}`);
  }
  for (const m of head) {
    if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system') continue;
    const ex = excerptForRole(m.role, m.content);
    if (!ex) continue;
    lines.push(`- ${m.role}: ${ex}`);
  }
  if (lines.length <= 1) {
    emit(false, 0, messages);
    return messages;
  }

  const note = {
    role: 'user',
    content: lines.join('\n'),
  } as T;
  if (opts?.foldNoteKey) {
    rememberFoldNote(opts.foldNoteKey, sig, note.content, head.length);
    try {
      opts.foldNoteStore?.save(opts.foldNoteKey, sig, note.content, head.length);
    } catch {
      /* store is best-effort */
    }
  }
  const out = [note, ...tail];
  emit(true, head.length, out);
  return out;
}

/**
 * Cap long assistant turns so failed TOOL_CALL dumps do not crowd out the current task.
 * Runs deterministic compress first, then assistant truncate.
 */
export function applyHistoryContentBudget<T extends { role: string; content: string }>(
  messages: T[],
  env: NodeJS.ProcessEnv = process.env,
  opts?: HistoryBudgetOpts,
): T[] {
  const compressed = applyHistoryContextCompress(messages, env, opts);
  if (compressed !== messages) reportPromptCut('history', { original: messages.length, kept: compressed.length });
  const maxChars = getHistoryAssistantMaxChars(env, opts);
  let cutAssistant = 0;
  const out = compressed.map((m) => {
    if (m.role !== 'assistant') return m;
    const c = m.content ?? '';
    if (c.length <= maxChars) return m;
    cutAssistant += 1;
    return {
      ...m,
      content: headTail(c, maxChars, `\n…(history truncated ${c.length}→${maxChars} chars)…\n`),
    };
  });
  if (cutAssistant) reportPromptCut('history_assistant', { kept: maxChars, detail: `${cutAssistant} messages` });
  return out;
}

export type { ContextBudgetSnapshot, BudgetDebitOpts };
