import type { EvidenceRecord } from './agent-evidence-types.js';
import type { SessionActiveTask } from './agent-run-meta.js';
import { normalizeAgentPath } from './agent-grounding.js';

const bookkeeping = new Set([
  'active_task', 'todo_update', 'memory_propose', 'evidence_read', 'task_history_search', 'task_history_detail',
]);
const checks = new Set(['git_diff', 'run_diagnostics', 'run_tests', 'run_terminal']);
const browserAdmin = new Set(['browser_lock', 'browser_unlock', 'browser_targets']);

/** Run-local. Never clear the run-wide change review or read gate on task replacement. */
export class TaskCompletionEvidence {
  private paths = new Set<string>();
  private results = new Map<string, string>();
  private witness?: Pick<EvidenceRecord, 'evidenceId' | 'tool'>;

  setTask(previous: SessionActiveTask | null, next: SessionActiveTask): void {
    if (!previous || previous.status === 'done' || previous.status === 'cancelled' || (previous.workId && previous.workId !== next.workId)) {
      this.paths.clear();
      this.results.clear();
      this.witness = undefined;
    } else if (previous.objective !== next.objective || previous.acceptance !== next.acceptance ||
        JSON.stringify(previous.criteria) !== JSON.stringify(next.criteria) || JSON.stringify(previous.terms ?? []) !== JSON.stringify(next.terms ?? [])) {
      this.results.clear();
      this.witness = undefined;
    }
  }

  observe(record: EvidenceRecord, path: unknown, changes: string[], ok: boolean): void {
    const { tool, evidenceId } = record;
    if (changes.length) {
      this.results.clear();
      for (const changed of changes) this.paths.add(normalizeAgentPath(changed));
      this.witness = undefined;
      return;
    }
    if (bookkeeping.has(tool) || browserAdmin.has(tool)) return;
    const success = ok && record.ok && evidenceId;
    if (!success) {
      // A later failure supersedes earlier checks by this tool, not independent tools.
      for (const [id, name] of this.results) if (name === tool) this.results.delete(id);
    }
    const check = checks.has(tool) || tool.startsWith('browser_') ||
      (tool === 'read_file' && typeof path === 'string' && this.paths.has(normalizeAgentPath(path)));
    if (this.paths.size && !check) return;
    if (success) this.results.set(evidenceId, tool);
    // Keep tool identity, not an inferred claim that e.g. a terminal command tested a UI.
    this.witness = success ? { evidenceId, tool } : undefined;
  }

  link(criteria: string[], ids: unknown): SessionActiveTask['criterionEvidence'] {
    if (!Array.isArray(ids) || ids.length !== criteria.length || criteria.length < 2) return;
    const links = [];
    for (const [i, criterion] of criteria.entries()) {
      const evidenceId = ids[i];
      const tool = typeof evidenceId === 'string' && this.results.get(evidenceId);
      if (!tool || (tool !== 'run_tests' && ids.indexOf(evidenceId) !== i)) return;
      links.push({ criterion, evidenceId, tool });
    }
    return links;
  }

  snapshot() {
    return { mutatedPaths: [...this.paths], witness: this.witness };
  }
}