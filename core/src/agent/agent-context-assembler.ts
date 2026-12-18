import type { ChatMessage } from '../providers/openai-compatible.js';
import { ACTIVE_TASK_HEADER, formatActiveTaskSystemNote } from './agent-run-meta.js';
import { chatContentToText } from '../providers/openai-compatible.js';
import type { AgentEvidenceStore } from './agent-evidence-store.js';
import { rememberPrior } from './prior-turn-pages.js';
import { formatEvidenceEnvelope } from './agent-evidence-store.js';
import type { EvidenceRecord } from './agent-evidence-types.js';
import {
  contextCalibrationRatio,
  estimateMessagesTokens,
  estimateTextTokens,
  resolveInputBudgetTokens,
} from './agent-context-usage.js';
import { evidenceProjectionForm } from './agent-todo-ledger.js';
import type { RetainHint, TodoLedger } from './agent-todo-types.js';

export type AgentContextPhase = 'plan' | 'work' | 'retry' | 'final';
export type AgentContextAction = 'unchanged' | 'selective_rebuild' | 'full_rebuild';

export interface AgentContextAssemblyInput {
  phase: AgentContextPhase;
  messages: ChatMessage[];
  userMessage: string;
  todoLedger?: TodoLedger | null;
  activeTask?: import('./agent-run-meta.js').SessionActiveTask | null;
  pendingEffects?: string;
  evidenceStore: AgentEvidenceStore;
  canReadPrior?: boolean;
  modelId?: string | null;
  recentRoundTrips?: number;
  /** Resume and other lifecycle boundaries rebuild even when the raw payload is small. */
  forceRebuild?: boolean;
  /** Estimated tokens of the tool definitions sent with this request (native tools). */
  toolTokens?: number;
}

export interface AgentContextAssemblyResult {
  messages: ChatMessage[];
  action: AgentContextAction;
  usedChars: number;
  /** Character figure equivalent to the token budget for this payload's language mix. */
  budgetChars: number;
  /** Share of the input budget (calibrated tokens incl. tool definitions) before assembly. */
  utilization: number;
  /** Uncalibrated estimate of the returned request (messages + tools). */
  rawTokens: number;
  /** Calibrated estimate of the returned request. */
  usedTokens: number;
  budgetTokens: number;
  calibrationRatio: number;
  projectedEvidenceIds: string[];
  requestDiagnostic?: { source: 'marked' | 'legacy' | 'text-only'; index: number; images: number; tokens: number };
}

// Process-local identity: survives object spread but never enters the JSON wire payload.
import { requestKey } from '../providers/request-diagnostics.js';
type RequestMessage = ChatMessage & { [requestKey]?: true };
export function currentRequestMessage(content: ChatMessage['content']): RequestMessage {
  return { role: 'user', content, [requestKey]: true };
}
function isCurrentRequest(message: RequestMessage): boolean {
  return message[requestKey] === true;
}


const CONTEXT_VIEW_PREFIX = '## Runtime context view';
// Run-only page handles must not change the replayable context or become user history.
const pageKey = Symbol('runPages');
function isPageNotice(message: ChatMessage & { [pageKey]?: true }): boolean {
  return message[pageKey] === true;
}
export function insertPageNotice(messages: ChatMessage[], sections: string[]): void {
  const text = sections.filter(s => s.trim()).join('\n\n');
  if (!text) return;
  const at = messages.findIndex(isCurrentRequest);
  const notice = { role: 'user' as const, [pageKey]: true,
    content: `Runtime update (not a user request):\n${text}` };
  messages.splice(at >= 0 ? at : Math.max(0, messages.length - 1), 0, notice);
}
/**
 * Per-turn dynamic context (query-dependent workspace snapshot, active task, TODO
 * ledger, topic manifest, continuity). Lives as one user-role message right before
 * the current request so the system prefix stays byte-identical across turns/steps
 * and provider prompt caches keep hitting.
 */
export const TURN_CONTEXT_PREFIX = '## Turn context';
/** Question-independent workspace overview, sent once before history (cache-stable). */
export const WORKSPACE_CONTEXT_PREFIX = '## Workspace context';

export function formatWorkspaceContextMessage(body: string): string {
  return [
    `${WORKSPACE_CONTEXT_PREFIX} (runtime-provided, stable across this conversation; discovery only — read concrete files before file-content claims)`,
    body.trim(),
  ].join('\n\n');
}

export function isWorkspaceContextMessage(message: ChatMessage): boolean {
  return !isCurrentRequest(message) && message.role === 'user'
    && typeof message.content === 'string'
    && message.content.startsWith(WORKSPACE_CONTEXT_PREFIX);
}

export function isTurnContextMessage(message: ChatMessage): boolean {
  return !isCurrentRequest(message) && message.role === 'user'
    && typeof message.content === 'string'
    && message.content.startsWith(TURN_CONTEXT_PREFIX);
}

/** The current request's turn context is the last one; earlier ones are replayed history. */
export function lastTurnContextIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isTurnContextMessage(messages[i])) return i;
  }
  return -1;
}

const TURN_END = '\n\n[End of runtime context]';

export function formatTurnContextMessage(sections: string[]): ChatMessage | null {
  const body = sections.map((section) => section.trim()).filter(Boolean);
  if (!body.length) return null;
  return {
    role: 'user',
    content: [
      `${TURN_CONTEXT_PREFIX} (runtime-provided for this request; not written by the user)`,
      ...body,
    ].join('\n\n') + TURN_END,
  };
}

/** Append a section to the turn context message; create it before the last user message if absent. */
export function appendTurnContext(messages: ChatMessage[], section: string): void {
  const text = section.trim();
  if (!text) return;
  // Last one: earlier turns' contexts are replayed verbatim in history for prompt caching.
  const existing = lastTurnContextIndex(messages);
  if (existing >= 0) {
    const current = messages[existing];
    const original = String(current.content);
    const body = original.endsWith(TURN_END) ? original.slice(0, -TURN_END.length) : original;
    messages[existing] = { ...current, content: `${body}\n\n${text}${TURN_END}` };
    return;
  }
  const created = formatTurnContextMessage([text]);
  if (!created) return;
  let at = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      at = i;
      break;
    }
  }
  messages.splice(at, 0, created);
}
/**
 * Share of the input budget that triggers a rebuild (B50: real tokens incl. tool
 * definitions, calibrated with provider usage; the old char/4 gate used 0.60 / 0.75).
 */
const REBUILD_TRIGGER = 0.80;
const FULL_REBUILD_AT = 0.85;
/**
 * Share the whole rebuilt request may occupy. It must stay well below REBUILD_TRIGGER:
 * a view that lands above the trigger is rebuilt again on the very next step, which
 * rewrites the request tail every step and voids the provider prompt cache.
 */
const REBUILD_TARGET = 0.45;
const RETRY_REBUILD_TARGET = 0.40;
/**
 * Minimum variable evidence window above fixed overhead (F) when F is already large,
 * capped well below REBUILD_TRIGGER (0.80) so rebuilds do not thrash every step.
 */
const MIN_VARIABLE_EVIDENCE_SHARE = 0.15;
const MAX_REBUILD_CEILING = 0.68;
/** Evidence references are bounded too: long runs accumulate hundreds of records. */
const REFERENCE_SHARE = 0.08;
const COMPACT_REFERENCE_SHARE = 0.04;

function payloadChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += chatContentToText(message.content).length;
    for (const call of message.tool_calls ?? []) {
      total += call.function.name.length + call.function.arguments.length;
    }
  }
  return total;
}

// Add only to the live context, after the history/cache snapshot is saved. A tool
// may replace or close the task between two requests in the same run.
// Only in-run messages created here are deltas. Never classify user text by its wording.
const runtimeDeltas = new WeakMap<ChatMessage, 'task' | 'done' | 'pending'>();
const taskOwners = new WeakMap<ChatMessage, string>();

function refreshRuntime(input: AgentContextAssemblyInput, compact: boolean): ChatMessage[] {
  const { activeTask, pendingEffects } = input;
  const oldPending = input.messages.find(m => runtimeDeltas.get(m) === 'pending');
  // Remove all deltas together before locating the original request on rebuild.
  let messages = compact ? input.messages.filter(m => !runtimeDeltas.has(m)) : input.messages;
  const task = activeTask && (activeTask.status === 'active' || activeTask.status === 'blocked')
    ? formatActiveTaskSystemNote(activeTask) : '';
  const pending = 'Pending executions:';
  const baseline = messages[lastTurnContextIndex(messages)];
  const hasLine = (header: string) => String(baseline?.content ?? '').includes('\n\n' + header + ' ');
  const previous = messages.find(m => runtimeDeltas.get(m) === 'task') ?? baseline;
  const id = activeTask?.workId;
  const finished = !compact && activeTask?.status === 'done' && id && previous && taskOwners.get(previous) === id;
  const append = (kind: 'task' | 'done' | 'pending', text: string) => {
    const note: ChatMessage = { role: 'user', content: `Runtime update (not a user request):\n${text}` };
    runtimeDeltas.set(note, kind);
    messages = [...messages, note];
    return note;
  };
  const canAppend = !compact && messages.some(m => m.role === 'tool');
  const sync = (kind: 'task' | 'pending', header: string, text: string) => {
    const old = messages.find(m => runtimeDeltas.get(m) === kind);
    if (!compact && old && old.content === `Runtime update (not a user request):\n${text}`
        && (kind !== 'task' || taskOwners.get(old) === id)) return old;
    if (old) messages = messages.filter(m => m !== old);
    if (text && canAppend && !hasLine(header)) return append(kind, text);
    messages = refreshRuntimeLine(messages, header, text);
    return undefined;
  };
  const closed = messages.find(m => runtimeDeltas.get(m) === 'done');
  if (closed && !finished) messages = messages.filter(m => m !== closed);
  if (finished && !closed) append('done', 'Task completed. No active task. The preceding task note is obsolete; do not resume it.');
  const slot = finished ? previous : sync('task', ACTIVE_TASK_HEADER, task);
  if (pendingEffects !== undefined || (compact && oldPending)) {
    sync('pending', pending, pendingEffects === undefined ? String(oldPending?.content).split('\n').slice(1).join('\n')
      : pendingEffects ? `${pending} ${pendingEffects}` : '');
  }
  const owner = slot && runtimeDeltas.has(slot) ? slot : messages[lastTurnContextIndex(messages)];
  if (id && owner && (task || finished)) taskOwners.set(owner, id);
  return messages;
}

function refreshRuntimeLine(messages: ChatMessage[], header: string, text: string): ChatMessage[] {
  const prefix = '\n\n' + header + ' ';
  const at = lastTurnContextIndex(messages);
  const current = at >= 0 ? String(messages[at].content) : '';
  const start = current.lastIndexOf(prefix);
  const line = text ? '\n\n' + text : '';
  if (start < 0 && !line) return messages;
  const next = messages.slice();
  if (start < 0) appendTurnContext(next, line);
  else {
    const end = current.indexOf('\n', start + prefix.length);
    const content = current.slice(0, start) + line + (end < 0 ? '' : current.slice(end));
    if (content === current) return messages;
    next[at] = { ...messages[at], content };
  }
  return next;
}


function evidenceReference(record: EvidenceRecord, note?: string): string {
  return [
    `[evidence reference id=${record.evidenceId} tool=${record.tool} ok=${record.ok} complete=${record.complete}]`,
    record.source?.path ? `source=${record.source.path}` : '',
    `bytes=${record.bytes} sha256=${record.fingerprint}`,
    record.coverage?.returnedRanges?.length
      ? `returnedRanges=${JSON.stringify(record.coverage.returnedRanges)}`
      : '',
    note ?? 'Exact body remains in Evidence Store; call evidence_read when exact text is needed.',
  ].filter(Boolean).join('\n');
}

function compactEvidenceReference(record: EvidenceRecord): string {
  return `[evidence reference id=${record.evidenceId} tool=${record.tool} ok=${record.ok}${record.source?.path ? ` source=${record.source.path}` : ''}]`;
}

function matchingRetainHint(record: EvidenceRecord, ledger?: TodoLedger | null): RetainHint | undefined {
  return ledger?.retainEvidence.find((hint) => hint.evidenceId === record.evidenceId);
}

function runtimeMustRetain(record: EvidenceRecord): boolean {
  return !record.ok
    || /^(?:write_file|edit_file|apply_patch|delete_file|rename_file|run_tests|run_diagnostics|browser_)/.test(record.tool);
}

function selectedEvidenceBody(
  record: EvidenceRecord,
  store: AgentEvidenceStore,
  hint?: RetainHint,
): string {
  try {
    return store.read({
      evidenceId: record.evidenceId,
      ...(hint?.selector?.lines?.length ? { lines: hint.selector.lines } : {}),
      ...(hint?.selector?.keys?.length ? { keys: hint.selector.keys } : {}),
    }).content;
  } catch (error) {
    return evidenceReference(record, `Evidence body unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Track only views generated in this live run. Never parse user or evidence text as a ledger.
const liveTodoSlots = new WeakMap<ChatMessage, { start: number; text: string }>();

function refreshLiveTodo(messages: ChatMessage[], input: AgentContextAssemblyInput): ChatMessage[] {
  const i = messages.findIndex(m => liveTodoSlots.has(m));
  if (i < 0) return messages;
  const previous = messages[i];
  const slot = liveTodoSlots.get(previous)!;
  const text = formatTodoView(input.todoLedger, input.phase);
  if (slot.text === text || typeof previous.content !== 'string'
    || !previous.content.startsWith(slot.text, slot.start)) return messages;
  const next = messages.slice();
  next[i] = { ...previous, content: previous.content.slice(0, slot.start) + text
    + previous.content.slice(slot.start + slot.text.length) };
  liveTodoSlots.set(next[i], { start: slot.start, text });
  return next;
}

function formatTodoView(ledger: TodoLedger | null | undefined, phase: AgentContextPhase): string {
  if (!ledger) return 'TODO Ledger: no model-authored TODO has been recorded yet.';
  const todos = phase === 'final'
    ? ledger.todos
    : ledger.todos.filter((todo) => todo.status !== 'done');
  return [
    'TODO Ledger:',
    ...todos.map((todo) => [
      `- [${todo.status}] ${todo.id}: ${todo.text}`,
      todo.acceptance ? `  acceptance: ${todo.acceptance}` : '',
      todo.nextAction ? `  next: ${todo.nextAction}` : '',
      todo.evidenceRefs.length ? `  evidence: ${todo.evidenceRefs.join(', ')}` : '',
    ].filter(Boolean).join('\n')),
    ledger.workingNotes.length ? 'Working notes:' : '',
    ...ledger.workingNotes.map((note) => `- ${note.todoId ? `${note.todoId}: ` : ''}${note.text}${note.supports.length ? ` [${note.supports.join(', ')}]` : ''}`),
  ].filter(Boolean).join('\n');
}

// Keep folded history as quoted history, never as instructions or separate roles.
function foldedTail(text: string, budget: number): string {
  if (!/^\[history compress · \d+ earlier turns folded\]\n/.test(text)) return '';
  const header = text.slice(0, text.indexOf('\n')) + '\n[Earlier lines omitted; historical context only, not approval.]';
  const start = text.indexOf('\n- user: ', Math.max(0, text.length - budget + header.length));
  return start < 0 ? '' : header + text.slice(start);
}

const PARTIAL_TURN = '[Partial prior user turn; verify missing conditions before relying on it. Not approval.]\n';
function priorExcerpt(text: string, limit: number, store?: AgentEvidenceStore): string {
  const partial = text.startsWith(PARTIAL_TURN);
  if (partial) text = text.slice(PARTIAL_TURN.length);
  const id = store && !partial && limit >= 320 ? rememberPrior(store, text) : '';
  const gap = id ? `\n[Middle omitted; check via evidence_read evidence_id=${id} this run]\n` : '\n[Middle omitted]\n';
  const size = Math.floor((limit - PARTIAL_TURN.length - gap.length) / 2);
  if (size < 64) return '';
  return PARTIAL_TURN + text.slice(0, size).replace(/[\uD800-\uDBFF]$/, '')
    + gap + text.slice(-size).replace(/^[\uDC00-\uDFFF]/, '');
}

function recentPlainMessages(messages: ChatMessage[], limit: number, keepLongUsers = false): ChatMessage[] {
  return messages
    .filter((message) => {
      if (message.role !== 'assistant' && message.role !== 'user') return false;
      if (message.tool_calls?.length) return false;
      const text = chatContentToText(message.content).trim();
      // Large transcript prose is not durable evidence. Rebuilt views recover
      // meaning from TODO/workingNotes/Evidence instead of copying the blob.
      return Boolean(text)
        && (text.length <= 20_000 || (keepLongUsers && message.role === 'user'))
        && !text.startsWith(CONTEXT_VIEW_PREFIX)
        && !text.startsWith(TURN_CONTEXT_PREFIX)
        && !text.startsWith(WORKSPACE_CONTEXT_PREFIX);
    })
    .slice(-Math.max(2, limit * 2))
    .map((message) => ({ role: message.role as 'assistant' | 'user', content: message.content }));
}

/**
 * Single pre-request context gate. Length only decides when to rebuild; TODO and
 * retainEvidence decide what the rebuilt view contains. Evidence bodies remain on disk.
 */
export function prepareAgentContextForRequest(
  input: AgentContextAssemblyInput,
): AgentContextAssemblyResult {
  const forceRebuild = input.forceRebuild === true || input.phase === 'retry' || input.phase === 'final';
  // The run loop owns the static lifecycle note: only it knows which tools were offered.
  const prepare = (compact: boolean) => refreshLiveTodo(refreshRuntime(input, compact), input);
  let refreshed = prepare(forceRebuild);
  const budgetTokens = resolveInputBudgetTokens(input.modelId);
  const ratio = contextCalibrationRatio(input.modelId);
  const toolTokens = Math.max(0, Math.floor(input.toolTokens ?? 0));
  const tok = (text: string) => estimateTextTokens(text) * ratio;
  const requestTokens = (messages: ChatMessage[]) => estimateMessagesTokens(messages) + toolTokens;
  const usedChars = payloadChars(refreshed);
  const inputRawTokens = requestTokens(refreshed);
  const utilization = (inputRawTokens * ratio) / budgetTokens;
  const charsPerToken = usedChars / Math.max(1, (inputRawTokens - toolTokens) * ratio);
  const budgetChars = Math.max(4_096, Math.round(budgetTokens * charsPerToken));
  if (!forceRebuild && utilization < REBUILD_TRIGGER) {
    return {
      messages: refreshed,
      action: 'unchanged',
      usedChars,
      budgetChars,
      utilization,
      rawTokens: inputRawTokens,
      usedTokens: Math.round(inputRawTokens * ratio),
      budgetTokens,
      calibrationRatio: ratio,
      projectedEvidenceIds: [],
    };
  }

  const action: AgentContextAction = forceRebuild || utilization >= FULL_REBUILD_AT
    ? 'full_rebuild'
    : 'selective_rebuild';
  if (!forceRebuild) refreshed = prepare(true);
  const systemMessages = refreshed.filter((message) => message.role === 'system');
  const turnContextAt = lastTurnContextIndex(refreshed);
  const turnContext = turnContextAt >= 0 ? refreshed[turnContextAt] : undefined;
  const workspaceContext = refreshed.find(isWorkspaceContextMessage);
  // Split BEFORE filtering long prose. A later runtime notice is not the user's request.
  let at = refreshed.findIndex(isCurrentRequest);
  const marked = at >= 0;
  if (!marked) {
    for (let i = refreshed.length - 1; i >= 0; i--) {
      const m = refreshed[i];
      if (m.role === 'user' && chatContentToText(m.content).trim() === input.userMessage.trim()) {
        at = i;
        break;
      }
    }
  }
  const request = marked ? refreshed[at] : currentRequestMessage(at < 0 ? input.userMessage : refreshed[at].content);
  const rounds = input.recentRoundTrips ?? 3;
  const prior = at < 0 ? refreshed : refreshed.slice(0, at);
  const historyLimit = 4_000;
  const store = input.canReadPrior ? input.evidenceStore : undefined;
  const pages = prior.filter(isPageNotice);
  const plain = recentPlainMessages(prior.filter(m => !isPageNotice(m)), Infinity, true);
  const history = plain.slice(-Math.max(2, rounds * 2)).map(m => {
    if (m.role !== 'user') return m;
    const text = chatContentToText(m.content);
    if (text.length <= 20_000) return m;
    return { ...m, content: foldedTail(text, 2_000) || priorExcerpt(text, historyLimit, store) };
  });
  // Retain older user decisions in chronological order, not as new system policy.
  // Never skip a newer correction to reintroduce a shorter, superseded request.
  const older = plain.slice(0, -history.length);
  const partialInWindow = history.some(m => m.role === 'user'
    && typeof m.content === 'string' && m.content.startsWith(PARTIAL_TURN));
  let remaining = partialInWindow ? 0 : historyLimit;
  let newer: ChatMessage['content'] | undefined;
  // Allow short turns between the recent window and the folded summary.
  let includedFold = false;
  for (let i = older.length - 1, count = 0; i >= 0 && remaining > 0; i--) {
    const m = older[i];
    if (m.role !== 'user' || m.content === newer) continue;
    newer = m.content;
    const text = chatContentToText(m.content);
    const folded = /^\[history compress · \d+ earlier turns folded\]\n/.test(text);
    if (folded ? includedFold : count >= 48) break;
    const available = folded ? Math.min(remaining, 2_000) : remaining;
    const content = text.length <= available ? text
      : folded ? foldedTail(text, available) : priorExcerpt(text, available, store);
    if (!content) break;
    history.unshift({ ...m, content });
    if (content.startsWith(PARTIAL_TURN)) break;
    remaining -= content.length;
    if (folded) includedFold = true;
    else count++;
  }
  const followup = at < 0 ? [] : recentPlainMessages(refreshed.slice(at + 1), rounds);
  const requestTokensOnly = estimateMessagesTokens([request]);
  const records = input.evidenceStore.list();
  const newestRequiredIds = new Set(
    records.filter(runtimeMustRetain).slice(-12).map((record) => record.evidenceId),
  );
  const todoView = formatTodoView(input.todoLedger, input.phase);
  const baseTargetTokens = Math.floor(
    budgetTokens * (input.phase === 'retry' ? RETRY_REBUILD_TARGET : REBUILD_TARGET),
  );
  // Everything the rebuilt request carries counts, not only the evidence bodies —
  // including the tool definitions sent next to the messages (B50).
  const fixedFloorTokens = (
    estimateMessagesTokens(systemMessages)
    + (workspaceContext ? estimateMessagesTokens([workspaceContext]) : 0)
    + (turnContext ? estimateMessagesTokens([turnContext]) : 0)
    + (pages.length ? estimateMessagesTokens(pages) : 0)
    + requestTokensOnly
    + estimateMessagesTokens(history)
    + estimateMessagesTokens(followup)
    + estimateTextTokens(todoView)
    + toolTokens
  ) * ratio;
  let projectedTokens = fixedFloorTokens;
  const targetTokens = Math.max(
    baseTargetTokens,
    Math.min(
      Math.floor(budgetTokens * MAX_REBUILD_CEILING),
      Math.ceil(fixedFloorTokens + budgetTokens * MIN_VARIABLE_EVIDENCE_SHARE),
    ),
  );

  const blockById = new Map<string, string>();
  const exactCandidates: EvidenceRecord[] = [];
  const referenceCandidates: Array<{ record: EvidenceRecord; text: string }> = [];
  for (const record of records) {
    const requestedForm = evidenceProjectionForm(record, input.todoLedger);
    const exactRequired = !record.observedByModel
      || requestedForm === 'exact'
      || newestRequiredIds.has(record.evidenceId);
    if (exactRequired) {
      exactCandidates.push(record);
    } else if (requestedForm === 'digest') {
      // formatTodoView already includes every note and its support IDs exactly once.
      referenceCandidates.push({
        record,
        text: evidenceReference(
          record,
          'Digest requested; use linked working notes or evidence_read before a source-sensitive decision.',
        ),
      });
    } else {
      referenceCandidates.push({ record, text: evidenceReference(record) });
    }
  }

  // References: newest keep the full form, older ones degrade to one line, the
  // oldest are only counted. Ids stay valid for evidence_read either way.
  const referenceBudget = Math.floor(budgetTokens * REFERENCE_SHARE);
  const compactBudget = Math.floor(budgetTokens * COMPACT_REFERENCE_SHARE);
  let referenceTokens = 0;
  let compactTokens = 0;
  let referenceTier: 'full' | 'compact' | 'omitted' = 'full';
  let omittedReferences = 0;
  for (let i = referenceCandidates.length - 1; i >= 0; i -= 1) {
    const { record, text } = referenceCandidates[i];
    if (referenceTier === 'full') {
      const size = tok(text);
      if (referenceTokens + size <= referenceBudget) {
        blockById.set(record.evidenceId, text);
        referenceTokens += size;
        continue;
      }
      referenceTier = 'compact';
    }
    if (referenceTier === 'compact') {
      const compact = compactEvidenceReference(record);
      const size = tok(compact);
      if (compactTokens + size <= compactBudget) {
        blockById.set(record.evidenceId, compact);
        compactTokens += size;
        continue;
      }
      referenceTier = 'omitted';
    }
    omittedReferences += 1;
  }
  projectedTokens += referenceTokens + compactTokens;

  // Exact bodies: results the model has not seen yet come first, then newest first,
  // so a long run keeps its latest failures/mutations instead of its oldest ones.
  const unseen = exactCandidates.filter((record) => !record.observedByModel);
  const seenNewestFirst = exactCandidates.filter((record) => record.observedByModel).reverse();
  // Reserve each required reference first; upgrading it replaces that cost.
  const required = [...unseen, ...seenNewestFirst].map(record => {
    const fallback = evidenceReference(record,
      'selection_required: exact evidence exceeds this request admission budget; call evidence_read with a selector.',
    );
    const reserved = tok(`\n\n${fallback}`);
    projectedTokens += reserved;
    return { record, fallback, reserved };
  });
  for (const { record, fallback, reserved } of required) {
    const hint = matchingRetainHint(record, input.todoLedger);
    const exact = formatEvidenceEnvelope(record, selectedEvidenceBody(record, input.evidenceStore, hint));
    const delta = tok(`\n\n${exact}`) - reserved;
    if (delta <= 0 || projectedTokens + delta <= targetTokens) {
      blockById.set(record.evidenceId, exact);
      projectedTokens += delta;
    } else {
      blockById.set(record.evidenceId, fallback);
    }
  }

  // Emit in record order so consecutive views share as long a prefix as possible.
  const evidenceBlocks: string[] = [];
  const projectedEvidenceIds: string[] = [];
  for (const record of records) {
    const block = blockById.get(record.evidenceId);
    if (!block) continue;
    evidenceBlocks.push(block);
    projectedEvidenceIds.push(record.evidenceId);
  }

  // No utilization figure here: it changed on every rebuild (cache break) and read
  // like a spending budget to the model. The UI status line reports it instead.
  const contextView = [
    CONTEXT_VIEW_PREFIX,
    `phase=${input.phase} action=${action}`,
    'This view is rebuilt from durable TODO and Evidence records. References are not deletions.',
    todoView,
    evidenceBlocks.length ? 'Evidence projection:' : 'Evidence projection: none',
    ...(omittedReferences
      ? [`${omittedReferences} older evidence record(s) are not listed in this view; their ids remain valid for evidence_read.`]
      : []),
    ...evidenceBlocks,
  ].join('\n\n');
  const viewMessage: ChatMessage = { role: 'user', content: contextView };
  liveTodoSlots.set(viewMessage, { start: contextView.indexOf(todoView), text: todoView });
  const messages: ChatMessage[] = [
    ...systemMessages,
    ...(workspaceContext ? [workspaceContext] : []),
    ...history,
    viewMessage,
    ...(turnContext ? [turnContext] : []),
    ...pages,
    request,
    ...followup,
  ];
  const rawTokens = requestTokens(messages);
  return {
    messages,
    action,
    usedChars: payloadChars(messages),
    budgetChars,
    utilization,
    rawTokens,
    usedTokens: Math.round(rawTokens * ratio),
    budgetTokens,
    calibrationRatio: ratio,
    projectedEvidenceIds,
    requestDiagnostic: {
      source: marked ? 'marked' : at >= 0 ? 'legacy' : 'text-only',
      index: messages.indexOf(request),
      images: Array.isArray(request.content) ? request.content.filter(p => p.type === 'image_url').length : 0,
      tokens: requestTokensOnly,
    },
  };
}
