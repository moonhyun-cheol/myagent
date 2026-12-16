/**
 * User memory (알잘딱): global user/computing context + per-project fragment knowledge.
 * Stored as JSON under data/memory/user-memory.json.
 * - global scope: injected into every chat/code session.
 * - project scope: injected only into sessions bound to that project/workspace node.
 * - session scope: injected only into that conversation.
 * Manual entries are user-authored. Model proposals stay pending until approved.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promptLimit, reportPromptCut } from '../agent/prompt-ledger.js';

export type MemoryScope = 'global' | 'project' | 'session';
export type MemorySource = 'user' | 'auto';
/** Absent / 'active' = normal entry; pending/rejected are model proposals. */
export type MemoryLifecycle = 'active' | 'pending' | 'rejected';

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  /** Present when scope === 'project'. */
  project_id?: string | null;
  /** Present when scope === 'session'. */
  session_id?: string | null;
  text: string;
  source: MemorySource;
  enabled: boolean;
  /** Model proposal lifecycle. Missing means active (legacy rows). */
  status?: MemoryLifecycle;
  /** Model rationale for a pending proposal. */
  reason?: string | null;
  /** Session that produced a model proposal. */
  source_session_id?: string | null;
  /** Optional originating message id when known. */
  source_message_id?: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at?: string | null;
  /** Archived entries retain their approval/activation state but never enter prompts. */
  archived_at?: string | null;
  origin_project_id?: string | null;
  origin_project_title?: string | null;
}

export interface MemoryBatchInput {
  ids: string[];
  action: 'enable' | 'disable' | 'delete' | 'move';
  project_id?: string | null;
  session_id?: string | null;
  target_scope?: MemoryScope;
}

interface MemoryIndex {
  version: number;
  entries: MemoryEntry[];
}

export class UserMemoryStoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UserMemoryStoreError';
  }
}

const MAX_TEXT_CHARS = 500;
const MAX_ENTRIES_PER_SCOPE = 100;
/** Limits live in the prompt fragment ledger (N6); every drop is counted in the prompt. */
const PROMPT_MAX_ENTRIES = promptLimit('user_memory_entries');
/** Lives in the stable (cached) workspace context; sized so a full scope is not cut off. */
const PROMPT_MAX_CHARS = promptLimit('user_memory');
/** One scope can never crowd the others out of the prompt budget. */
const PROMPT_SECTION_MAX_CHARS = promptLimit('user_memory_section');

export interface MemoryScopeRef {
  id: string;
  /** Breadcrumb shown in the prompt (e.g. "Root › Folder"). */
  title?: string | null;
}

function normalizeForDedupe(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function lifecycle(entry: MemoryEntry): MemoryLifecycle {
  return entry.status === 'pending' || entry.status === 'rejected' ? entry.status : 'active';
}

function isPromptEligible(entry: MemoryEntry): boolean {
  return !entry.archived_at && entry.enabled && lifecycle(entry) === 'active';
}

export class UserMemoryStore {
  private readonly indexPath: string;

  constructor(memoryDir: string) {
    this.indexPath = path.join(memoryDir, 'user-memory.json');
  }

  list(
    projectId?: string | null,
    sessionId?: string | null,
  ): { global: MemoryEntry[]; project: MemoryEntry[]; session: MemoryEntry[]; archived: MemoryEntry[] } {
    const index = this.loadIndex();
    const archived = index.entries.filter((e) => !!e.archived_at);
    const global = index.entries.filter((e) => !e.archived_at && e.scope === 'global');
    const project = projectId
      ? index.entries.filter((e) => !e.archived_at && e.scope === 'project' && e.project_id === projectId)
      : [];
    const session = sessionId
      ? index.entries.filter((e) => !e.archived_at && e.scope === 'session' && e.session_id === sessionId)
      : [];
    return { global, project, session, archived };
  }

  get(id: string): MemoryEntry | null {
    return this.loadIndex().entries.find((e) => e.id === id) ?? null;
  }

  add(input: {
    scope: MemoryScope;
    project_id?: string | null;
    session_id?: string | null;
    text: string;
    source?: MemorySource;
  }): MemoryEntry {
    const text = (input.text ?? '').trim();
    if (!text) throw new UserMemoryStoreError('EMPTY_TEXT', 'Memory text is required');
    if (text.length > MAX_TEXT_CHARS) {
      throw new UserMemoryStoreError('TEXT_TOO_LONG', `Memory text must be <= ${MAX_TEXT_CHARS} chars`);
    }
    if (input.scope === 'project' && !input.project_id) {
      throw new UserMemoryStoreError('PROJECT_REQUIRED', 'project_id is required for project scope');
    }
    if (input.scope === 'session' && !input.session_id) {
      throw new UserMemoryStoreError('SESSION_REQUIRED', 'session_id is required for session scope');
    }
    const index = this.loadIndex();
    const scopeEntries = index.entries.filter(
      (e) => !e.archived_at && e.scope === input.scope
        && (input.scope !== 'project' || e.project_id === input.project_id)
        && (input.scope !== 'session' || e.session_id === input.session_id),
    );
    // Dedupe: same normalized text in the same scope refreshes instead of duplicating.
    const normalized = normalizeForDedupe(text);
    const existing = scopeEntries.find((e) => normalizeForDedupe(e.text) === normalized);
    if (existing) {
      if (lifecycle(existing) === 'pending' || lifecycle(existing) === 'rejected') {
        throw new UserMemoryStoreError('DUPLICATE_TEXT', '같은 범위에 동일하거나 거절된 후보가 있습니다.');
      }
      existing.updated_at = new Date().toISOString();
      if (!existing.enabled) existing.enabled = true;
      existing.status = 'active';
      this.saveIndex(index);
      return existing;
    }
    if (scopeEntries.length >= MAX_ENTRIES_PER_SCOPE) {
      // Drop the oldest auto entry to make room; manual entries are never evicted silently.
      const oldestAuto = scopeEntries
        .filter((e) => e.source === 'auto' && lifecycle(e) !== 'pending')
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at))[0];
      if (!oldestAuto) {
        throw new UserMemoryStoreError('SCOPE_FULL', `Memory scope is full (max ${MAX_ENTRIES_PER_SCOPE})`);
      }
      index.entries = index.entries.filter((e) => e.id !== oldestAuto.id);
    }
    const now = new Date().toISOString();
    const entry: MemoryEntry = {
      id: randomUUID(),
      scope: input.scope,
      project_id: input.scope === 'project' ? input.project_id : null,
      session_id: input.scope === 'session' ? input.session_id : null,
      text,
      source: input.source ?? 'user',
      enabled: true,
      status: 'active',
      created_at: now,
      updated_at: now,
    };
    index.entries.push(entry);
    this.saveIndex(index);
    return entry;
  }

  /**
   * Model-authored proposal. Never enters the prompt until approve().
   * Rejected / identical active / pending duplicates are suppressed.
   */
  propose(input: {
    scope: MemoryScope;
    project_id?: string | null;
    session_id?: string | null;
    text: string;
    reason?: string | null;
    source_session_id?: string | null;
    source_message_id?: string | null;
  }): MemoryEntry {
    const text = (input.text ?? '').trim();
    if (!text) throw new UserMemoryStoreError('EMPTY_TEXT', 'Memory text is required');
    if (text.length > MAX_TEXT_CHARS) {
      throw new UserMemoryStoreError('TEXT_TOO_LONG', `Memory text must be <= ${MAX_TEXT_CHARS} chars`);
    }
    if (input.scope === 'project' && !input.project_id) {
      throw new UserMemoryStoreError('PROJECT_REQUIRED', 'project_id is required for project scope');
    }
    if (input.scope === 'session' && !input.session_id) {
      throw new UserMemoryStoreError('SESSION_REQUIRED', 'session_id is required for session scope');
    }
    const index = this.loadIndex();
    const scopeEntries = index.entries.filter(
      (e) => !e.archived_at && e.scope === input.scope
        && (input.scope !== 'project' || e.project_id === input.project_id)
        && (input.scope !== 'session' || e.session_id === input.session_id),
    );
    const normalized = normalizeForDedupe(text);
    const clash = scopeEntries.find((e) => normalizeForDedupe(e.text) === normalized);
    if (clash) {
      if (lifecycle(clash) === 'pending') return clash;
      throw new UserMemoryStoreError(
        lifecycle(clash) === 'rejected' ? 'REJECTED_DUPLICATE' : 'DUPLICATE_TEXT',
        lifecycle(clash) === 'rejected'
          ? '거절된 후보와 동일해 재제안하지 않습니다.'
          : '이미 같은 메모리가 있습니다.',
      );
    }
    const pendingCount = scopeEntries.filter((e) => lifecycle(e) === 'pending').length;
    if (pendingCount + scopeEntries.filter((e) => lifecycle(e) === 'active').length >= MAX_ENTRIES_PER_SCOPE) {
      throw new UserMemoryStoreError('SCOPE_FULL', `Memory scope is full (max ${MAX_ENTRIES_PER_SCOPE})`);
    }
    const now = new Date().toISOString();
    const entry: MemoryEntry = {
      id: randomUUID(),
      scope: input.scope,
      project_id: input.scope === 'project' ? input.project_id : null,
      session_id: input.scope === 'session' ? input.session_id : null,
      text,
      source: 'auto',
      enabled: false,
      status: 'pending',
      reason: (input.reason ?? '').trim().slice(0, 300) || null,
      source_session_id: input.source_session_id ?? input.session_id ?? null,
      source_message_id: input.source_message_id ?? null,
      created_at: now,
      updated_at: now,
    };
    index.entries.push(entry);
    this.saveIndex(index);
    return entry;
  }

  approve(id: string, patch: { text?: string } = {}): MemoryEntry | null {
    const index = this.loadIndex();
    const entry = index.entries.find((e) => e.id === id);
    if (!entry || entry.archived_at || lifecycle(entry) !== 'pending') return null;
    if (patch.text !== undefined) {
      const text = patch.text.trim();
      if (!text) throw new UserMemoryStoreError('EMPTY_TEXT', 'Memory text is required');
      if (text.length > MAX_TEXT_CHARS) {
        throw new UserMemoryStoreError('TEXT_TOO_LONG', `Memory text must be <= ${MAX_TEXT_CHARS} chars`);
      }
      const normalized = normalizeForDedupe(text);
      const clash = index.entries.find(
        (e) => e.id !== id
          && e.scope === entry.scope
          && (entry.scope !== 'project' || e.project_id === entry.project_id)
          && (entry.scope !== 'session' || e.session_id === entry.session_id)
          && normalizeForDedupe(e.text) === normalized
          && lifecycle(e) === 'active',
      );
      if (clash) throw new UserMemoryStoreError('DUPLICATE_TEXT', '승인 본문이 기존 메모리와 중복됩니다.');
      entry.text = text;
    }
    const now = new Date().toISOString();
    entry.status = 'active';
    entry.enabled = true;
    entry.updated_at = now;
    entry.reviewed_at = now;
    this.saveIndex(index);
    return entry;
  }

  reject(id: string): MemoryEntry | null {
    const index = this.loadIndex();
    const entry = index.entries.find((e) => e.id === id);
    if (!entry || entry.archived_at || lifecycle(entry) !== 'pending') return null;
    const now = new Date().toISOString();
    entry.status = 'rejected';
    entry.enabled = false;
    entry.updated_at = now;
    entry.reviewed_at = now;
    this.saveIndex(index);
    return entry;
  }

  /** Repair proposals saved by an older runtime under a model-guessed project id. */
  reassignPendingProjectProposals(sourceSessionId: string, projectId: string): number {
    if (!sourceSessionId || !projectId) return 0;
    const index = this.loadIndex();
    const stale = index.entries.filter((entry) =>
      entry.scope === 'project'
      && !entry.archived_at
      && lifecycle(entry) === 'pending'
      && entry.source_session_id === sourceSessionId
      && entry.project_id !== projectId);
    if (!stale.length) return 0;
    const destinationTexts = new Set(index.entries
      .filter((entry) => entry.scope === 'project' && entry.project_id === projectId)
      .map((entry) => normalizeForDedupe(entry.text)));
    let changed = 0;
    for (const entry of stale) {
      if (destinationTexts.has(normalizeForDedupe(entry.text))) continue;
      entry.project_id = projectId;
      entry.updated_at = new Date().toISOString();
      destinationTexts.add(normalizeForDedupe(entry.text));
      changed++;
    }
    if (changed) this.saveIndex(index);
    return changed;
  }

  update(id: string, patch: { text?: string; enabled?: boolean }): MemoryEntry | null {
    const index = this.loadIndex();
    const entry = index.entries.find((e) => e.id === id);
    if (!entry) return null;
    if (entry.archived_at) throw new UserMemoryStoreError('ARCHIVED_LOCKED', '보관 메모리는 먼저 저장 범위를 선택해 복원하세요.');
    if (lifecycle(entry) === 'pending' || lifecycle(entry) === 'rejected') {
      throw new UserMemoryStoreError('PENDING_LOCKED', '승인/거절이 필요한 후보는 일반 수정할 수 없습니다.');
    }
    if (patch.text !== undefined) {
      const text = patch.text.trim();
      if (!text) throw new UserMemoryStoreError('EMPTY_TEXT', 'Memory text is required');
      if (text.length > MAX_TEXT_CHARS) {
        throw new UserMemoryStoreError('TEXT_TOO_LONG', `Memory text must be <= ${MAX_TEXT_CHARS} chars`);
      }
      entry.text = text;
      // User edit promotes an auto capture to a curated entry.
      entry.source = 'user';
    }
    if (patch.enabled !== undefined) entry.enabled = patch.enabled;
    entry.updated_at = new Date().toISOString();
    this.saveIndex(index);
    return entry;
  }

  /** Validate the entire selection before a single write; never copy/delete a move. */
  batch(input: MemoryBatchInput): number {
    if (!input || !Array.isArray(input.ids) || !input.ids.length || input.ids.length > 300
      || input.ids.some((id) => typeof id !== 'string' || !id)
      || !['enable', 'disable', 'delete', 'move'].includes(input.action)) {
      throw new UserMemoryStoreError('INVALID_BATCH', '유효한 항목과 작업을 선택하세요.');
    }
    const ids = new Set(input.ids);
    const index = this.loadIndex();
    const selected = index.entries.filter((e) => ids.has(e.id));
    if (selected.length !== ids.size || selected.some((e) =>
      e.scope === 'project' ? !input.project_id || e.project_id !== input.project_id
        : e.scope === 'session' ? !input.session_id || e.session_id !== input.session_id : e.scope !== 'global')) {
      throw new UserMemoryStoreError('STALE_SELECTION', '선택한 항목이 없거나 현재 범위 밖에 있습니다. 새로고침하세요.');
    }
    if (selected.some((e) => !!e.archived_at)) {
      throw new UserMemoryStoreError('ARCHIVED_LOCKED', '보관 메모리는 개별 복원 또는 영구 삭제로 관리하세요.');
    }
    if (input.action !== 'delete' && selected.some((e) => lifecycle(e) === 'pending' || lifecycle(e) === 'rejected')) {
      throw new UserMemoryStoreError('PENDING_LOCKED', '대기/거절 후보는 승인·거절 또는 삭제로만 처리하세요.');
    }
    if (input.action === 'move') {
      const scope = input.target_scope;
      if (!scope || !['global', 'project', 'session'].includes(scope)
        || (scope === 'project' && !input.project_id) || (scope === 'session' && !input.session_id)) {
        throw new UserMemoryStoreError('INVALID_TARGET', '사용 가능한 저장 범위를 선택하세요.');
      }
      const destination = index.entries.filter((e) => !ids.has(e.id) && e.scope === scope
        && (scope !== 'project' || e.project_id === input.project_id)
        && (scope !== 'session' || e.session_id === input.session_id));
      if (destination.length + selected.length > MAX_ENTRIES_PER_SCOPE) {
        throw new UserMemoryStoreError('SCOPE_FULL', `대상 범위는 최대 ${MAX_ENTRIES_PER_SCOPE}개까지 저장할 수 있습니다.`);
      }
      const texts = new Set(destination.map((e) => normalizeForDedupe(e.text)));
      for (const entry of selected) {
        const text = normalizeForDedupe(entry.text);
        if (texts.has(text)) throw new UserMemoryStoreError('DUPLICATE_TEXT', '대상 범위 또는 선택 항목에 같은 메모리가 있습니다. 중복을 정리한 뒤 이동하세요.');
        texts.add(text);
      }
      for (const entry of selected) {
        entry.scope = scope;
        entry.project_id = scope === 'project' ? input.project_id : null;
        entry.session_id = scope === 'session' ? input.session_id : null;
      }
    }
    if (input.action === 'delete') {
      index.entries = index.entries.filter((e) => !ids.has(e.id));
    } else {
      const now = new Date().toISOString();
      for (const entry of selected) {
        if (input.action !== 'move') entry.enabled = input.action === 'enable';
        entry.updated_at = now;
      }
    }
    this.saveIndex(index);
    return selected.length;
  }

  remove(id: string): boolean {
    const index = this.loadIndex();
    const before = index.entries.length;
    index.entries = index.entries.filter((e) => e.id !== id);
    if (index.entries.length === before) return false;
    this.saveIndex(index);
    return true;
  }

  /**
   * Preserve before deleting a location. Failure must abort the deletion.
   * `at` stamps this archive so `unarchiveProjects` can undo exactly this call.
   */
  archiveProjects(projects: MemoryScopeRef[], at: string = new Date().toISOString()): number {
    const titles = new Map(projects.map((p) => [p.id, p.title ?? p.id]));
    const index = this.loadIndex();
    let changed = 0;
    const now = at;
    for (const entry of index.entries) {
      if (entry.archived_at || entry.scope !== 'project' || !entry.project_id || !titles.has(entry.project_id)) continue;
      entry.origin_project_id ??= entry.project_id;
      entry.origin_project_title ??= titles.get(entry.project_id);
      entry.archived_at = now;
      entry.updated_at = now;
      changed++;
    }
    if (changed) this.saveIndex(index);
    return changed;
  }

  /**
   * Undo one `archiveProjects(projects, at)` call when the deletion it guarded did not
   * complete, so a surviving location keeps its knowledge active. Entries archived by
   * other calls (different stamp) are left alone.
   */
  unarchiveProjects(projectIds: string[], at: string): number {
    if (!projectIds.length || !at) return 0;
    const ids = new Set(projectIds);
    const index = this.loadIndex();
    let changed = 0;
    for (const entry of index.entries) {
      if (entry.archived_at !== at || entry.scope !== 'project' || !entry.project_id || !ids.has(entry.project_id)) continue;
      entry.archived_at = null;
      changed++;
    }
    if (changed) this.saveIndex(index);
    return changed;
  }

  /** Explicit restoration preserves identity, approval and activation state, never globalizes. */
  restore(id: string, target: { scope: 'project' | 'session'; id: string }): MemoryEntry | null {
    if (!target || !['project', 'session'].includes(target.scope) || !target.id?.trim()) {
      throw new UserMemoryStoreError('INVALID_TARGET', '복원할 프로젝트 또는 대화를 선택하세요.');
    }
    const index = this.loadIndex();
    const entry = index.entries.find((e) => e.id === id && !!e.archived_at);
    if (!entry) return null;
    const destination = index.entries.filter((e) => !e.archived_at && e.scope === target.scope
      && (target.scope === 'project' ? e.project_id === target.id : e.session_id === target.id));
    if (destination.length >= MAX_ENTRIES_PER_SCOPE) throw new UserMemoryStoreError('SCOPE_FULL', '대상 메모리 범위가 가득 찼습니다.');
    if (destination.some((e) => normalizeForDedupe(e.text) === normalizeForDedupe(entry.text))) {
      throw new UserMemoryStoreError('DUPLICATE_TEXT', '대상 범위에 같은 메모리가 있습니다.');
    }
    entry.scope = target.scope;
    entry.project_id = target.scope === 'project' ? target.id : null;
    entry.session_id = target.scope === 'session' ? target.id : null;
    entry.archived_at = null;
    entry.updated_at = new Date().toISOString();
    this.saveIndex(index);
    return entry;
  }

  /** Remove project-scope entries only for an explicitly confirmed permanent deletion. */
  removeByProject(projectIds: string[]): number {
    if (!projectIds.length) return 0;
    const ids = new Set(projectIds);
    const index = this.loadIndex();
    const before = index.entries.length;
    index.entries = index.entries.filter(
      (e) => !(!e.archived_at && e.scope === 'project' && e.project_id && ids.has(e.project_id)),
    );
    const removed = before - index.entries.length;
    if (removed > 0) this.saveIndex(index);
    return removed;
  }

  countByProject(projectIds: string[]): number {
    const ids = new Set(projectIds);
    return this.loadIndex().entries.filter((e) => !e.archived_at && e.scope === 'project' && e.project_id && ids.has(e.project_id)).length;
  }

  /** Remove session-scope entries when their conversation is deleted. */
  removeBySession(sessionIds: string[]): number {
    if (!sessionIds.length) return 0;
    const ids = new Set(sessionIds);
    const index = this.loadIndex();
    const before = index.entries.length;
    index.entries = index.entries.filter(
      (e) => !(e.scope === 'session' && e.session_id && ids.has(e.session_id)),
    );
    const removed = before - index.entries.length;
    if (removed > 0) this.saveIndex(index);
    return removed;
  }

  /**
   * @deprecated Regex cue auto-save removed. Model proposals use propose() / memory_propose.
   * Kept as a no-op so older callers cannot silently persist memories.
   */
  autoCapture(_message: string, _projectId?: string | null): MemoryEntry | null {
    return null;
  }

  /**
   * Prompt block for context injection. Empty string when nothing to inject. Pending/rejected never appear.
   * `scopes` is the sidebar location chain, nearest first (current folder → parents → workspace root).
   * Budget goes to the most specific scope first: conversation → current location → parents → global,
   * whole entries only, so a long global list can no longer cut off the location's own knowledge.
   */
  formatForPrompt(
    scopeInput: MemoryScopeRef[] | string | null = [],
    sessionId?: string | null,
    sessionTitle?: string | null,
  ): string {
    const scopes: MemoryScopeRef[] = typeof scopeInput === 'string'
      ? [{ id: scopeInput }]
      : scopeInput ?? [];
    const index = this.loadIndex();
    // Newest first; the entry limit is applied below so dropped entries are counted (N6).
    const pick = (entries: MemoryEntry[]) =>
      entries
        .filter((e) => isPromptEligible(e))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    type Section = { heading: string; entries: MemoryEntry[]; order: number };
    const sections: Section[] = [];
    if (sessionId) {
      sections.push({
        heading: sessionTitle ? `### 대화 메모리: ${sessionTitle}` : '### 대화 메모리',
        entries: pick(index.entries.filter((e) => e.scope === 'session' && e.session_id === sessionId)),
        order: 1_000,
      });
    }
    scopes.forEach((scope, i) => {
      const label = scope.title?.trim();
      sections.push({
        heading: i === 0
          ? (label ? `### 프로젝트 메모리: ${label}` : '### 프로젝트 메모리')
          : (label ? `### 상위 위치 메모리: ${label}` : '### 상위 위치 메모리'),
        entries: pick(index.entries.filter((e) => e.scope === 'project' && e.project_id === scope.id)),
        order: 999 - i,
      });
    });
    sections.push({
      heading: '### 전역 맥락',
      entries: pick(index.entries.filter((e) => e.scope === 'global')),
      order: 0,
    });
    const header = [
      '## 사용자 메모리',
      '저장된 과거 맥락 중 관련 내용만 참고하라. 기억보다 최신 명시적 요청과 현재 확인한 사실을 우선하라. 기억을 실행 승인으로 간주하지 말고, 중요한 충돌이 남으면 사용자에게 확인하라.',
    ];
    let remaining = PROMPT_MAX_CHARS - header.join('\n').length;
    const rendered: Array<{ order: number; text: string }> = [];
    const included = new Set<string>();
    for (const section of sections) {
      if (!section.entries.length) continue;
      const lines = [section.heading];
      let used = section.heading.length + 1;
      const cap = Math.min(PROMPT_SECTION_MAX_CHARS, Math.max(0, remaining));
      let droppedByCount = 0;
      let droppedBySize = 0;
      for (const e of section.entries) {
        if (included.has(e.text)) continue;
        if (lines.length - 1 >= PROMPT_MAX_ENTRIES) { droppedByCount++; continue; }
        const line = `- ${e.text}`;
        if (used + line.length + 1 > cap) { droppedBySize++; continue; }
        lines.push(line);
        included.add(e.text);
        used += line.length + 1;
      }
      const dropped = droppedByCount + droppedBySize;
      const kept = lines.length - 1;
      if (!kept && !dropped) continue;
      if (droppedByCount) reportPromptCut('user_memory_entries', { original: section.entries.length, kept, detail: section.heading });
      if (droppedBySize) {
        reportPromptCut(cap < PROMPT_SECTION_MAX_CHARS ? 'user_memory' : 'user_memory_section',
          { original: section.entries.length, kept, detail: section.heading });
      }
      // A scope left with no room still shows that its entries were dropped (was skipped silently).
      if (dropped) lines.push(`- (분량 제한으로 ${dropped}개 생략)`);
      const text = lines.join('\n');
      remaining -= text.length + 1;
      rendered.push({ order: section.order, text });
    }
    if (!rendered.length) return '';
    // Display general → specific; selection above already protected the specific scopes.
    rendered.sort((a, b) => a.order - b.order);
    return [...header, ...rendered.map((r) => r.text)].join('\n');
  }

  private loadIndex(): MemoryIndex {
    if (!existsSync(this.indexPath)) return { version: 1, entries: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.indexPath, 'utf8')) as MemoryIndex;
      if (!parsed || !Array.isArray(parsed.entries)) throw new Error('Invalid memory index');
      return parsed;
    } catch {
      throw new UserMemoryStoreError('MEMORY_READ_FAILED', '메모리를 읽지 못해 작업을 중단했습니다. 원본 파일을 확인하세요.');
    }
  }

  private saveIndex(index: MemoryIndex): void {
    mkdirSync(path.dirname(this.indexPath), { recursive: true });
    const temporary = `${this.indexPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(index, null, 2), 'utf8');
      renameSync(temporary, this.indexPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

/** Singleton per data dir so callers can reach memory without rewiring constructors. */
const storeCache = new Map<string, UserMemoryStore>();

export function getUserMemoryStore(dataDir: string): UserMemoryStore {
  const key = path.resolve(dataDir).toLowerCase();
  let store = storeCache.get(key);
  if (!store) {
    store = new UserMemoryStore(path.join(dataDir, 'memory'));
    storeCache.set(key, store);
  }
  return store;
}
