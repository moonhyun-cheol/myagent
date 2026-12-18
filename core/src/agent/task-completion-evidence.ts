import type { EvidenceRecord } from './agent-evidence-types.js';
import type { SessionActiveTask } from './agent-run-meta.js';
import { normalizeAgentPath } from './agent-grounding.js';

const bookkeeping = new Set([
  'active_task', 'todo_update', 'memory_propose', 'evidence_read', 'task_history_search', 'task_history_detail',
]);
const checks = new Set(['git_diff', 'run_diagnostics', 'run_tests', 'run_terminal']);
// These can support a criterion but cannot verify a changed file.
const workOnly = new Set(['dataset_query', 'git_log', 'git_status', 'mcp_call']);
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

  observe(record: EvidenceRecord, path: unknown, changes: string[], ok: boolean, notExecuted = false): void {
    const { tool, evidenceId } = record;
    if (changes.length) {
      // Only the external dataset snapshot is independent of workspace edits.
      for (const [id, name] of this.results) if (name !== 'dataset_query') this.results.delete(id);
      for (const changed of changes) this.paths.add(normalizeAgentPath(changed));
      this.witness = undefined;
      return;
    }
    // A confirmed non-execution neither supplies proof nor supersedes a check.
    if (notExecuted || bookkeeping.has(tool) || browserAdmin.has(tool)) return;
    const success = ok && record.ok && evidenceId;
    if (!success) {
      // A later failure supersedes earlier checks by this tool, not independent tools.
      for (const [id, name] of this.results) if (name === tool) this.results.delete(id);
    }
    const check = checks.has(tool) || tool.startsWith('browser_') ||
      (tool === 'read_file' && typeof path === 'string' && this.paths.has(normalizeAgentPath(path)));
    if (this.paths.size && !check) {
      if (success && workOnly.has(tool)) this.results.set(evidenceId, tool);
      return;
    }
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

  snapshot(links?: SessionActiveTask['criterionEvidence']) {
    // After edits only post-edit checks and workOnly results are linkable.
    const selected = links?.slice().reverse().find(link => !this.paths.size || !workOnly.has(link.tool));
    const witness = selected ? { evidenceId: selected.evidenceId, tool: selected.tool } : this.witness;
    return { mutatedPaths: [...this.paths], witness };
  }
}