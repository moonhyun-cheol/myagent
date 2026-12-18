/**
 * Session-scoped agent run metadata (mutated paths across turns).
 * Stored under data/agent-run-meta/<sessionId>.json
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AgentPerfSnapshot } from './agent-perf-metrics.js';
import type { AgentProgressCheckpoint } from './agent-progress-checkpoint.js';
import type { AgentContinuationSnapshot } from './agent-continuation-snapshot.js';
import { normalizeOriginTurnId, normalizePathFingerprints } from './agent-continuation-snapshot.js';
import type { EvidenceRecord } from './agent-evidence-types.js';
import type { TodoLedger } from './agent-todo-types.js';
import { normalizeTodoLedger } from './agent-todo-ledger.js';

/** Per-role contribution under a Supervisor parent run (ADR-005 MAR). */
export interface AgentRoleContribution {
  agentId: string;
  parentRunId: string;
  role: string;
  mutatedPaths: string[];
  at: string;
}

export type ActiveTaskStatus = 'active' | 'blocked' | 'done' | 'cancelled';

/**
 * One model-authored unit of unfinished work. The runtime persists and reinjects
 * this record but never infers it from user prose.
 */
import { decisionSources, type DecisionSource } from './task-decision-source.js';
export interface SessionActiveTask {
  workId?: string;
  updatedAt: string;
  status: ActiveTaskStatus;
  objective: string;
  acceptance: string;
  terms?: string[];
  sources?: DecisionSource[];
  blocker?: string;
  relatedPaths?: string[];
  closeReason?: string;
  completionEvidence?: { evidenceId: string; tool: string };
  criteria?: string[];
  criterionEvidence?: { criterion: string; evidenceId: string; tool: string }[];
}

export interface AgentRunMeta {
  updatedAt: string;
  mutatedPaths: string[];
  /**
   * Paths successfully read_file'd this session (newest first, capped).
   * Seeds WorkspaceReadGate on later turns so continue/mutate skips cold re-read.
   */
  readPaths?: string[];
  /** Last completed run performance snapshot (P2). */
  lastPerf?: AgentPerfSnapshot;
  /** Supervisor parent run id for the latest MAR turn (if any). */
  parentRunId?: string;
  /** Last specialist agent id that wrote to this session meta. */
  agentId?: string;
  /** Recent role contributions (newest first, capped). */
  roleContributions?: AgentRoleContribution[];
  /** Single model-authored task that may survive a blocked/deferred turn. */
  activeTask?: SessionActiveTask | null;
  /** Model-authored TODO state subordinate to activeTask; evidence retention is advisory only. */
  todoLedger?: TodoLedger;
  /** One prior ledger for history only, never a source for the current model. */
  previousTodoLedger?: TodoLedger;
  /** Exact result bodies live under data/evidence-runs; meta also keeps evidence metadata, including tool arguments. */
  evidenceRecords?: EvidenceRecord[];
  /** Last deterministic hand-off retained only for backward-compatible resume reads. */
  lastProgressCheckpoint?: AgentProgressCheckpoint;
  /** Current TODO/Evidence resume state; persisted without injecting a chat message. */
  continuationSnapshot?: AgentContinuationSnapshot;
  /** Absolute child folder locked for this session (bag-of-projects parent). */
  lockedTargetRoot?: string | null;
  /** Last compress / context budget snapshot for UX + diagnostics. */
  lastContextBudget?: {
    at: string;
    usedChars: number;
    budgetChars: number;
    /** Model's full advertised context window, in tokens. */
    contextLength?: number;
    /** Context window after output/reasoning reserve, in tokens. */
    effectiveContextLength?: number;
    compressed: boolean;
    fallback128k: boolean;
    foldedTurns?: number;
    modelId?: string | null;
    mismatch?: string | null;
  };
}

function sanitizeSessionKey(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
}

function metaDir(cqrRoot: string): string {
  return path.join(cqrRoot, 'data', 'agent-run-meta');
}

export function agentRunMetaPath(cqrRoot: string, sessionId: string): string {
  return path.join(metaDir(cqrRoot), `${sanitizeSessionKey(sessionId)}.json`);
}

function normalizePathList(raw: unknown, cap: number): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((p) => String(p).replace(/\\/g, '/').trim()).filter(Boolean))].slice(
    0,
    cap,
  );
}

/** A full replacement, never a partial/truncated list of user constraints. */
export function normalizeTaskTerms(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 8) return null;
  const terms = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > 160) return null;
    terms.add(item.trim());
  }
  return [...terms];
}

function normalizeActiveTask(
  raw: Partial<SessionActiveTask> | null | undefined,
): SessionActiveTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const objective = String(raw.objective || '').trim().slice(0, 500);
  const acceptance = String(raw.acceptance || '').trim().slice(0, 500);
  if (!objective || !acceptance) return null;
  const allowed: ActiveTaskStatus[] = ['active', 'blocked', 'done', 'cancelled'];
  const status = allowed.includes(raw.status as ActiveTaskStatus)
    ? raw.status as ActiveTaskStatus
    : 'active';
  const out: SessionActiveTask = {
    ...(typeof raw.workId === 'string' && /^[0-9a-f-]{36}$/.test(raw.workId) ? { workId: raw.workId } : {}),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    status,
    objective,
    acceptance,
  };
  const terms = normalizeTaskTerms(raw.terms);
  const criteria = normalizeTaskTerms(raw.criteria);
  if (criteria && criteria.length >= 2) {
    out.criteria = criteria;
    const links = raw.criterionEvidence;
    if (status === 'done' && Array.isArray(links) && links.length === criteria.length &&
        links.every((r, i) => r?.criterion === criteria[i] && typeof r.evidenceId === 'string' && typeof r.tool === 'string')) {
      out.criterionEvidence = links.map(({ criterion, evidenceId, tool }) => ({ criterion, evidenceId: evidenceId.slice(0, 256), tool: tool.slice(0, 128) }));
    }
  }
  if ((status === 'active' || status === 'blocked') && terms?.length) {
    out.terms = terms;
    const sources = decisionSources(terms, raw.sources, [], undefined, true);
    if (sources?.length) out.sources = sources;
  }
  const blocker = String(raw.blocker || '').trim().slice(0, 500);
  if (blocker) out.blocker = blocker;
  const relatedPaths = normalizePathList(raw.relatedPaths, 12);
  if (relatedPaths.length) out.relatedPaths = relatedPaths;
  const closeReason = String(raw.closeReason || '').trim().slice(0, 300);
  if (closeReason) out.closeReason = closeReason;
  const ref = raw.completionEvidence;
  if (status === 'done' && typeof ref?.evidenceId === 'string' && typeof ref.tool === 'string') {
    out.completionEvidence = { evidenceId: ref.evidenceId.slice(0, 256), tool: ref.tool.slice(0, 128) };
  }
  return out;
}

function normalizeMeta(raw: Partial<AgentRunMeta> | null | undefined): AgentRunMeta {
  const paths = normalizePathList(raw?.mutatedPaths, 40);
  const readPaths = normalizePathList(raw?.readPaths, 40);
  const contributions = Array.isArray(raw?.roleContributions)
    ? (raw!.roleContributions as AgentRoleContribution[])
        .filter((c) => c && typeof c.agentId === 'string' && typeof c.parentRunId === 'string')
        .slice(0, 20)
    : undefined;
  const out: AgentRunMeta = {
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    mutatedPaths: paths,
  };
  if (readPaths.length) out.readPaths = readPaths;
  if (raw?.lastPerf && typeof raw.lastPerf === 'object') {
    out.lastPerf = raw.lastPerf as AgentPerfSnapshot;
  }
  if (typeof raw?.parentRunId === 'string' && raw.parentRunId.trim()) {
    out.parentRunId = raw.parentRunId.trim();
  }
  if (typeof raw?.agentId === 'string' && raw.agentId.trim()) {
    out.agentId = raw.agentId.trim();
  }
  if (contributions?.length) out.roleContributions = contributions;
  const activeTask = normalizeActiveTask(raw?.activeTask ?? null);
  if (activeTask) out.activeTask = activeTask;
  const todoLedger = normalizeTodoLedger(raw?.todoLedger ?? null);
  if (todoLedger) out.todoLedger = todoLedger;
  const previousLedger = normalizeTodoLedger(raw?.previousTodoLedger ?? null);
  if (previousLedger) out.previousTodoLedger = previousLedger;
  if (Array.isArray(raw?.evidenceRecords)) {
    const evidenceRecords = (raw.evidenceRecords as EvidenceRecord[])
      .filter((record) => record?.version === 1 && typeof record.evidenceId === 'string' && typeof record.bodyFile === 'string')
      .slice(-240);
    if (evidenceRecords.length) out.evidenceRecords = evidenceRecords;
  }
  if (raw?.lastProgressCheckpoint && typeof raw.lastProgressCheckpoint === 'object') {
    const checkpoint = raw.lastProgressCheckpoint as AgentProgressCheckpoint;
    if (
      checkpoint.version === 1
      && ['stage_boundary', 'three_failures', 'budget_exhausted'].includes(checkpoint.reason)
      && Array.isArray(checkpoint.completed)
      && Array.isArray(checkpoint.remaining)
      && typeof checkpoint.resumeFrom === 'string'
    ) {
      out.lastProgressCheckpoint = {
        ...checkpoint,
        completed: normalizePathList(checkpoint.completed, 8),
        remaining: normalizePathList(checkpoint.remaining, 8),
        resumeFrom: checkpoint.resumeFrom.slice(0, 1_000),
        ...(typeof checkpoint.modelOutput === 'string' && checkpoint.modelOutput.trim()
          ? { modelOutput: checkpoint.modelOutput.trim().slice(-6_000) }
          : {}),
        ...(checkpoint.runtime && typeof checkpoint.runtime.model === 'string'
          ? {
              runtime: {
                model: checkpoint.runtime.model.trim().slice(0, 200),
                elapsedMs: Math.max(0, Math.floor(Number(checkpoint.runtime.elapsedMs) || 0)),
                payloadChars: Math.max(0, Math.floor(Number(checkpoint.runtime.payloadChars) || 0)),
              },
            }
          : {}),
        ...(Array.isArray(checkpoint.recentActivity)
          ? { recentActivity: normalizePathList(checkpoint.recentActivity, 8) }
          : {}),
      };
    }
  }
  if (raw?.continuationSnapshot && typeof raw.continuationSnapshot === 'object') {
    const snapshot = raw.continuationSnapshot as AgentContinuationSnapshot;
    if (snapshot.version === 1 && Number.isFinite(snapshot.step)) {
      const pathFingerprints = normalizePathFingerprints(snapshot.pathFingerprints);
      const originTurnId = normalizeOriginTurnId(snapshot.originTurnId);
      const requestTurnId = normalizeOriginTurnId(snapshot.requestTurnId);
      const { pathFingerprints: _rawFingerprints, originTurnId: _rawOrigin, requestTurnId: _rawRequest, ...snapshotRest } = snapshot;
      out.continuationSnapshot = {
        ...snapshotRest,
        at: typeof snapshot.at === 'string' ? snapshot.at : new Date().toISOString(),
        step: Math.max(0, Math.trunc(Number(snapshot.step) || 0)),
        elapsedMs: Math.max(0, Math.trunc(Number(snapshot.elapsedMs) || 0)),
        payloadChars: Math.max(0, Math.trunc(Number(snapshot.payloadChars) || 0)),
        ...(typeof snapshot.model === 'string' && snapshot.model.trim()
          ? { model: snapshot.model.trim().slice(0, 200) }
          : {}),
        ...(normalizeTodoLedger(snapshot.todoLedger ?? null)
          ? { todoLedger: normalizeTodoLedger(snapshot.todoLedger ?? null)! }
          : {}),
        evidenceRefs: normalizePathList(snapshot.evidenceRefs, 240),
        readPaths: normalizePathList(snapshot.readPaths, 40),
        mutatedPaths: normalizePathList(snapshot.mutatedPaths, 40),
        unresolvedFailures: normalizePathList(snapshot.unresolvedFailures, 12),
        ...(typeof snapshot.lastModelOutput === 'string' && snapshot.lastModelOutput.trim()
          ? { lastModelOutput: snapshot.lastModelOutput.trim().slice(-6_000) }
          : {}),
        ...(Math.trunc(Number(snapshot.resumeCount) || 0) > 0
          ? { resumeCount: Math.trunc(Number(snapshot.resumeCount)) }
          : {}),
        ...(pathFingerprints ? { pathFingerprints } : {}),
        ...(originTurnId ? { originTurnId } : {}),
        ...(requestTurnId ? { requestTurnId } : {}),
      };
    }
  }
  if (raw?.lastContextBudget && typeof raw.lastContextBudget === 'object') {
    out.lastContextBudget = raw.lastContextBudget as AgentRunMeta['lastContextBudget'];
  }
  const locked = String(raw?.lockedTargetRoot || '').trim();
  if (locked) out.lockedTargetRoot = locked;
  return out;
}

function carryMeta(prev: AgentRunMeta): Pick<
  AgentRunMeta,
  | 'lastPerf'
  | 'parentRunId'
  | 'agentId'
  | 'roleContributions'
  | 'activeTask'
  | 'todoLedger'
  | 'previousTodoLedger'
  | 'evidenceRecords'
  | 'readPaths'
  | 'lastProgressCheckpoint'
  | 'continuationSnapshot'
  | 'lastContextBudget'
  | 'lockedTargetRoot'
> {
  const out: Pick<
    AgentRunMeta,
    | 'lastPerf'
    | 'parentRunId'
    | 'agentId'
    | 'roleContributions'
    | 'activeTask'
    | 'todoLedger'
    | 'previousTodoLedger'
    | 'evidenceRecords'
    | 'readPaths'
    | 'lastProgressCheckpoint'
    | 'continuationSnapshot'
    | 'lastContextBudget'
    | 'lockedTargetRoot'
  > = {};
  if (prev.lastPerf) out.lastPerf = prev.lastPerf;
  if (prev.parentRunId) out.parentRunId = prev.parentRunId;
  if (prev.agentId) out.agentId = prev.agentId;
  if (prev.roleContributions?.length) out.roleContributions = prev.roleContributions;
  if (prev.activeTask) out.activeTask = prev.activeTask;
  if (prev.todoLedger) out.todoLedger = prev.todoLedger;
  if (prev.previousTodoLedger) out.previousTodoLedger = prev.previousTodoLedger;
  if (prev.evidenceRecords?.length) out.evidenceRecords = prev.evidenceRecords;
  if (prev.readPaths?.length) out.readPaths = prev.readPaths;
  if (prev.lastProgressCheckpoint) out.lastProgressCheckpoint = prev.lastProgressCheckpoint;
  if (prev.continuationSnapshot) out.continuationSnapshot = prev.continuationSnapshot;
  if (prev.lastContextBudget) out.lastContextBudget = prev.lastContextBudget;
  if (prev.lockedTargetRoot) out.lockedTargetRoot = prev.lockedTargetRoot;
  return out;
}

export function loadAgentRunMeta(
  cqrRoot: string,
  sessionId: string | undefined,
): AgentRunMeta {
  if (!sessionId?.trim()) return normalizeMeta(null);
  const fp = agentRunMetaPath(cqrRoot, sessionId);
  if (!existsSync(fp)) return normalizeMeta(null);
  let text: string;
  try {
    text = readFileSync(fp, 'utf8');
  } catch {
    return normalizeMeta(null);
  }
  try {
    return normalizeMeta(JSON.parse(text) as AgentRunMeta);
  } catch {
    // B20: keep the unreadable file before the next save replaces it with an empty state.
    preserveCorruptMeta(fp);
    return normalizeMeta(null);
  }
}

/** Copy an unparsable meta file aside once (`<file>.corrupt`), so its TODO/evidence can be recovered by hand. */
function preserveCorruptMeta(fp: string): void {
  const target = `${fp}.corrupt`;
  if (existsSync(target)) return;
  try { copyFileSync(fp, target); } catch { /* best effort */ }
}

/**
 * Last text written per file (hash + file stamp): an unchanged state is not rewritten (B20).
 * The stamp check makes any outside change to the file count as "changed".
 */
const lastWritten = new Map<string, { hash: string; stamp: string }>();

function textHash(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function fileStamp(fp: string): string {
  try {
    const st = statSync(fp);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}

/**
 * Write via a sibling temp file + rename, so a crash or a concurrent reader never sees a
 * half-written file (B20). Windows may refuse the rename while another handle has the file
 * open; then a direct write keeps the previous behavior.
 */
export function writeFileReplacing(fp: string, text: string, atomicOnly = false): void {
  const tmp = `${fp}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, fp);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (atomicOnly) throw error;
    writeFileSync(fp, text, 'utf8');
  }
}

export function saveAgentRunMeta(
  cqrRoot: string,
  sessionId: string | undefined,
  meta: AgentRunMeta,
): void {
  if (!sessionId?.trim()) return;
  mkdirSync(metaDir(cqrRoot), { recursive: true });
  const fp = agentRunMetaPath(cqrRoot, sessionId);
  const text = `${JSON.stringify(normalizeMeta(meta), null, 2)}\n`;
  const hash = textHash(text);
  const prev = lastWritten.get(fp);
  if (prev && prev.hash === hash && prev.stamp && prev.stamp === fileStamp(fp)) return;
  writeFileReplacing(fp, text);
  lastWritten.set(fp, { hash, stamp: fileStamp(fp) });
}

/** Merge newly mutated paths into session meta (newest first). */
export function appendSessionMutatedPaths(
  cqrRoot: string,
  sessionId: string | undefined,
  paths: string[],
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const cleaned = paths.map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean);
  const merged = [...cleaned, ...prev.mutatedPaths];
  // Mutate implies known for read_before_write on later turns.
  const readPaths = [...cleaned, ...(prev.readPaths ?? [])];
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: merged,
    ...carryMeta(prev),
    readPaths,
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

/** Merge successfully read paths into session meta (newest first). */
export function appendSessionReadPaths(
  cqrRoot: string,
  sessionId: string | undefined,
  paths: string[],
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const cleaned = paths.map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean);
  if (!cleaned.length) return prev;
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    readPaths: [...cleaned, ...(prev.readPaths ?? [])],
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

/** Persist last-run perf onto session meta (and keep mutated paths). */
export function recordSessionPerf(
  cqrRoot: string,
  sessionId: string | undefined,
  lastPerf: AgentPerfSnapshot,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    lastPerf,
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

/** Record a MAR specialist contribution (paths merge into session ledger). */
export function appendRoleContribution(
  cqrRoot: string,
  sessionId: string | undefined,
  contribution: Omit<AgentRoleContribution, 'at'> & { at?: string },
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const paths = (contribution.mutatedPaths ?? []).map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean);
  const entry: AgentRoleContribution = {
    agentId: contribution.agentId,
    parentRunId: contribution.parentRunId,
    role: contribution.role,
    mutatedPaths: paths,
    at: contribution.at ?? new Date().toISOString(),
  };
  const mergedPaths = [...paths, ...prev.mutatedPaths];
  const roleContributions = [entry, ...(prev.roleContributions ?? [])].slice(0, 20);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: mergedPaths,
    ...carryMeta(prev),
    parentRunId: contribution.parentRunId,
    agentId: contribution.agentId,
    roleContributions,
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

function openWorkId(task: SessionActiveTask | null | undefined): string | undefined {
  return task && (task.status === 'active' || task.status === 'blocked') ? task.workId : undefined;
}

/** Closed TODOs remain editable for the close reminder, but are not live instructions. */
export function loadCurrentWorkMeta(root: string, sessionId: string | undefined): AgentRunMeta {
  const meta = loadAgentRunMeta(root, sessionId);
  const id = openWorkId(meta.activeTask);
  if (meta.todoLedger?.taskId && meta.todoLedger.taskId !== id) delete meta.todoLedger;
  if (meta.continuationSnapshot?.workId && meta.continuationSnapshot.workId !== id) delete meta.continuationSnapshot;
  if (meta.lastProgressCheckpoint?.workId && meta.lastProgressCheckpoint.workId !== id) delete meta.lastProgressCheckpoint;
  return meta;
}

export function setSessionActiveTask(
  cqrRoot: string,
  sessionId: string | undefined,
  task: SessionActiveTask | null,
  continuingLegacy = false,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const normalized = normalizeActiveTask(task);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    activeTask: normalized,
  });
  if (!normalized) delete next.activeTask;
  const id = openWorkId(normalized);
  const replaced = id && id !== prev.activeTask?.workId && !continuingLegacy;
  if (replaced && next.todoLedger) {
    next.previousTodoLedger = next.todoLedger;
    delete next.todoLedger;
  }
  if (normalized?.workId && next.todoLedger) next.todoLedger.taskId = normalized.workId;
  if (replaced || !normalized || normalized.status === 'done' || normalized.status === 'cancelled') {
    delete next.continuationSnapshot;
    delete next.lastProgressCheckpoint;
  } else if (continuingLegacy) {
    if (next.continuationSnapshot) next.continuationSnapshot.workId = id;
    if (next.lastProgressCheckpoint) next.lastProgressCheckpoint.workId = id;
  }
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

export function setSessionTodoLedger(
  cqrRoot: string,
  sessionId: string | undefined,
  todoLedger: TodoLedger,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    todoLedger: prev.activeTask?.workId ? { ...todoLedger, taskId: prev.activeTask.workId } : todoLedger,
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

export function recordSessionEvidenceRecords(
  cqrRoot: string,
  sessionId: string | undefined,
  evidenceRecords: EvidenceRecord[],
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    evidenceRecords,
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

export function recordSessionProgressCheckpoint(
  cqrRoot: string,
  sessionId: string | undefined,
  checkpoint: AgentProgressCheckpoint,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    lastProgressCheckpoint: { ...checkpoint, workId: openWorkId(prev.activeTask) },
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

export function recordSessionContinuationSnapshot(
  cqrRoot: string,
  sessionId: string | undefined,
  continuationSnapshot: AgentContinuationSnapshot,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    continuationSnapshot: { ...continuationSnapshot, workId: openWorkId(prev.activeTask) },
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

/**
 * Drop resume state (Continuation Snapshot + legacy checkpoint). Called when a run completes
 * normally or a fresh request starts, so a later 「이어서」 cannot inherit a finished chain.
 * Session read/mutated paths, TODO ledger and evidence are kept.
 */
export function clearSessionContinuationState(
  cqrRoot: string,
  sessionId: string | undefined,
): AgentRunMeta {
  if (!sessionId?.trim()) return normalizeMeta(null);
  const fp = agentRunMetaPath(cqrRoot, sessionId);
  // The normal loader treats unreadable metadata as empty. Never do that on discard.
  let text: string;
  try {
    text = readFileSync(fp, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return normalizeMeta(null);
    throw error;
  }
  const raw = JSON.parse(text) as Partial<AgentRunMeta>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid run metadata');
  if (!('continuationSnapshot' in raw || 'lastProgressCheckpoint' in raw)) return normalizeMeta(raw);
  delete raw.continuationSnapshot;
  delete raw.lastProgressCheckpoint;
  raw.updatedAt = new Date().toISOString();
  const next = normalizeMeta(raw);
  writeFileReplacing(fp, `${JSON.stringify(raw, null, 2)}\n`, true);
  lastWritten.delete(fp);
  return next;
}

export function discardStoredRun(
  root: string, sessionId: string | undefined,
  live: { pendingContinuation: unknown; continuationOwner: boolean; hadStoredContinuationAtStart: boolean },
): string {
  if (!sessionId?.trim()) return 'ERROR: CONTINUATION_DISCARD_FAILED (missing session)';
  try {
    clearSessionContinuationState(root, sessionId);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'INVALID_META';
    return `ERROR: CONTINUATION_DISCARD_FAILED (${code}) — discard not confirmed; keep the previous run pending.`;
  }
  live.pendingContinuation = null;
  live.continuationOwner = true;
  // Do not protect this step's newly written snapshot as an unrelated previous run.
  live.hadStoredContinuationAtStart = false;
  return JSON.stringify({ ok: true, discarded: true });
}

export const ACTIVE_TASK_HEADER = '## Model-authored active task';

export function formatActiveTaskSystemNote(task: SessionActiveTask): string {
  const { status, objective, acceptance, relatedPaths, terms } = task;
  const blocker = status === 'blocked' ? task.blocker : undefined;
  return [
    ACTIVE_TASK_HEADER,
    '(latest user request wins; never approval):',
    JSON.stringify({ status, objective, acceptance, criteria: task.criteria, blocker, relatedPaths, terms, quotedData: task.sources }),
    task.status === 'blocked'
      ? 'Do not assume the stored blocker is still true. Recheck and resume with active_task set if possible.'
      : 'Continue unchanged active work without another set.',
    'Use active_task for changes, block, complete or cancel/replace.',
  ].filter(Boolean).join(' ');
}

/** Persist last context-budget / compress snapshot for UX + diagnostics. */
export function recordSessionContextBudget(
  cqrRoot: string,
  sessionId: string | undefined,
  snap: NonNullable<AgentRunMeta['lastContextBudget']>,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    lastContextBudget: {
      ...snap,
      at: snap.at || new Date().toISOString(),
    },
  });
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}

/** Persist or clear the session-bound child workspace lock. */
export function setSessionLockedTarget(
  cqrRoot: string,
  sessionId: string | undefined,
  lockedTargetRoot: string | null,
): AgentRunMeta {
  const prev = loadAgentRunMeta(cqrRoot, sessionId);
  const next = normalizeMeta({
    updatedAt: new Date().toISOString(),
    mutatedPaths: prev.mutatedPaths,
    ...carryMeta(prev),
    lockedTargetRoot: lockedTargetRoot?.trim() || undefined,
  });
  if (!lockedTargetRoot?.trim()) delete next.lockedTargetRoot;
  saveAgentRunMeta(cqrRoot, sessionId, next);
  return next;
}
