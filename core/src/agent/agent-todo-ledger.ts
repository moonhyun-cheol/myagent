import type { EvidenceRecord } from './agent-evidence-types.js';
import type {
  RetainHint,
  TodoItem,
  TodoLedger,
  TodoLedgerUpdate,
  TodoStatus,
  TodoWorkingNote,
} from './agent-todo-types.js';

const TODO_STATUSES = new Set<TodoStatus>(['pending', 'doing', 'done', 'blocked']);

function text(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeTodo(raw: Partial<TodoItem>): TodoItem | null {
  const id = text(raw.id, 80);
  const body = text(raw.text, 500);
  if (!id || !body) return null;
  const status = TODO_STATUSES.has(raw.status as TodoStatus) ? raw.status as TodoStatus : 'pending';
  const evidenceRefs = Array.isArray(raw.evidenceRefs)
    ? [...new Set(raw.evidenceRefs.map((ref) => text(ref, 200)).filter(Boolean))].slice(0, 24)
    : [];
  const acceptance = text(raw.acceptance, 500);
  const nextAction = text(raw.nextAction, 500);
  return {
    id,
    text: body,
    status,
    evidenceRefs,
    authoredBy: 'model',
    ...(acceptance ? { acceptance } : {}),
    ...(nextAction ? { nextAction } : {}),
  };
}

function normalizeRetain(raw: Partial<RetainHint>, evidenceIds?: Set<string>): RetainHint | null {
  const evidenceId = text(raw.evidenceId, 160);
  if (!evidenceId || (evidenceIds && !evidenceIds.has(evidenceId))) return null;
  const form = raw.form === 'exact' || raw.form === 'digest' || raw.form === 'reference'
    ? raw.form
    : 'reference';
  const todoId = text(raw.todoId, 80);
  const reason = text(raw.reason, 300);
  const lines = raw.selector?.lines
    ?.map((range) => ({ start: Math.max(1, Math.trunc(range.start)), end: Math.max(1, Math.trunc(range.end)) }))
    .filter((range) => range.end >= range.start)
    .slice(0, 12);
  const keys = raw.selector?.keys?.map((key) => text(key, 120)).filter(Boolean).slice(0, 24);
  return {
    evidenceId,
    form,
    ...(todoId ? { todoId } : {}),
    ...(lines?.length || keys?.length ? { selector: { ...(lines?.length ? { lines } : {}), ...(keys?.length ? { keys } : {}) } } : {}),
    ...(reason ? { reason } : {}),
  };
}

function normalizeNote(raw: Partial<TodoWorkingNote>): TodoWorkingNote | null {
  const body = text(raw.text, 1_000);
  if (!body) return null;
  const todoId = text(raw.todoId, 80);
  const supports = Array.isArray(raw.supports)
    ? [...new Set(raw.supports.map((ref) => text(ref, 200)).filter(Boolean))].slice(0, 24)
    : [];
  return { text: body, supports, ...(todoId ? { todoId } : {}) };
}

export function normalizeTodoLedger(raw: Partial<TodoLedger> | null | undefined): TodoLedger | null {
  if (!raw || typeof raw !== 'object') return null;
  const todos = Array.isArray(raw.todos) ? raw.todos.map(normalizeTodo).filter((item): item is TodoItem => Boolean(item)) : [];
  if (!todos.length) return null;
  const retainEvidence = Array.isArray(raw.retainEvidence)
    ? raw.retainEvidence.map((hint) => normalizeRetain(hint)).filter((hint): hint is RetainHint => Boolean(hint))
    : [];
  const workingNotes = Array.isArray(raw.workingNotes)
    ? raw.workingNotes.map(normalizeNote).filter((note): note is TodoWorkingNote => Boolean(note))
    : [];
  const taskId = text(raw.taskId, 120);
  return {
    version: 1,
    todos: todos.slice(0, 80),
    retainEvidence: retainEvidence.slice(0, 120),
    workingNotes: workingNotes.slice(0, 120),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    ...(taskId ? { taskId } : {}),
  };
}

/** Omitted TODOs survive updates; omitted evidence is only demoted to reference, never deleted. */
export function mergeTodoLedgerUpdate(
  current: TodoLedger | null | undefined,
  update: TodoLedgerUpdate,
  evidenceRecords: EvidenceRecord[],
): TodoLedger {
  const byId = new Map((current?.todos ?? []).map((todo) => [todo.id, todo]));
  for (const candidate of update.todos ?? []) {
    const todo = normalizeTodo(candidate);
    if (todo) byId.set(todo.id, todo);
  }
  const evidenceIds = new Set(evidenceRecords.map((record) => record.evidenceId));
  const retainEvidence = (update.retainEvidence ?? [])
    .map((hint) => normalizeRetain(hint, evidenceIds))
    .filter((hint): hint is RetainHint => Boolean(hint));
  const workingNotes = (update.workingNotes ?? [])
    .map(normalizeNote)
    .filter((note): note is TodoWorkingNote => Boolean(note));
  return {
    version: 1,
    ...(current?.taskId ? { taskId: current.taskId } : {}),
    todos: [...byId.values()].slice(0, 80),
    retainEvidence: retainEvidence.slice(0, 120),
    workingNotes: workingNotes.slice(0, 120),
    updatedAt: new Date().toISOString(),
  };
}

export function evidenceProjectionForm(
  record: EvidenceRecord,
  ledger: TodoLedger | null | undefined,
): 'exact' | 'digest' | 'reference' {
  if (!record.observedByModel) return 'exact';
  return ledger?.retainEvidence.find((hint) => hint.evidenceId === record.evidenceId)?.form ?? 'reference';
}

/**
 * Static guidance only. The ledger itself changes on every todo_update, so it must
 * never live in the cacheable system prefix (one ledger edit used to invalidate the
 * whole provider prompt cache mid-run). See formatTodoLedgerTurnNote.
 */
export function formatTodoLifecycleSystemNote(_ledger?: TodoLedger | null): string {
  return [
    '## TODO · Evidence lifecycle',
    'For multi-step work, update todo_update after first large evidence, before changing exploration to mutation, on TODO/conflict changes, and before interruption/resume.',
    'Declare only retainEvidence (exact/digest/reference). You cannot delete evidence; unspecified observed evidence remains retrievable by evidence_read reference.',
    'The current ledger is given in the turn context at run start; each todo_update result returns the updated ledger.',
  ].join('\n');
}

const TURN_NOTE_DONE_ID_MAX = 40;

function isOpenTodo(todo: TodoItem): boolean {
  return todo.status !== 'done';
}

/** Open (pending/doing/blocked) items, in ledger order. */
export function openTodoItems(ledger?: TodoLedger | null): TodoItem[] {
  return (ledger?.todos ?? []).filter(isOpenTodo);
}

/**
 * Ledger snapshot for the per-turn context message (dynamic, outside the system prefix).
 * Every turn context is replayed verbatim with later questions (prompt cache prefix), so
 * done items are listed by id only: their text/evidence stay in the stored ledger, which
 * todo_update merges into (omitted items are kept) and returns in full.
 */
export function formatTodoLedgerTurnNote(ledger?: TodoLedger | null): string {
  if (!ledger) return '';
  const open = openTodoItems(ledger);
  const done = ledger.todos.filter((todo) => !isOpenTodo(todo));
  const doneIds = new Set(done.map((todo) => todo.id));
  const lines = ['### TODO ledger (turn start)'];
  if (!ledger.todos.length) lines.push('(no TODO items)');
  if (open.length) {
    lines.push(`Open (${open.length}):`);
    for (const todo of open) {
      lines.push([
        `- [${todo.status}] ${todo.id}: ${todo.text}`,
        todo.acceptance ? `acceptance: ${todo.acceptance}` : '',
        todo.nextAction ? `next: ${todo.nextAction}` : '',
        todo.evidenceRefs.length ? `evidence: ${todo.evidenceRefs.join(', ')}` : '',
      ].filter(Boolean).join(' | '));
    }
  }
  if (done.length) {
    const shown = done.slice(-TURN_NOTE_DONE_ID_MAX).map((todo) => todo.id);
    const hidden = done.length - shown.length;
    lines.push(`Done (${done.length}): ${hidden > 0 ? `(${hidden} older) ` : ''}${shown.join(', ')}`);
  }
  const retain = ledger.retainEvidence.filter((hint) => !hint.todoId || !doneIds.has(hint.todoId));
  if (retain.length) {
    lines.push('Retained evidence:');
    for (const hint of retain) {
      lines.push(`- ${hint.evidenceId} (${hint.form}${hint.todoId ? `, ${hint.todoId}` : ''})${hint.reason ? ` ${hint.reason}` : ''}`);
    }
  }
  const notes = ledger.workingNotes.filter((note) => !note.todoId || !doneIds.has(note.todoId));
  if (notes.length) {
    lines.push('Working notes:');
    for (const note of notes) {
      lines.push(`- ${note.todoId ? `[${note.todoId}] ` : ''}${note.text}${note.supports.length ? ` (supports: ${note.supports.join(', ')})` : ''}`);
    }
  }
  const hiddenNotes = ledger.workingNotes.length - notes.length + ledger.retainEvidence.length - retain.length;
  if (hiddenNotes > 0) lines.push(`(${hiddenNotes} notes/retain hints of done items not shown)`);
  return lines.join('\n');
}
