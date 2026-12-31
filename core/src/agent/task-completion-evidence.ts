import { createHash } from 'node:crypto';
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
  private criteria: string[] = [];
  private analyses = new Map<string, { index: number; digest: string }>();
  // Diagnostic only: no outputs, paths or commands; never a source of proof.
  private invalidated = new Map<string, string>();
  private invalidate(id: string, reason: string): void {
    this.results.delete(id);
    this.analyses.delete(id);
    if (this.witness?.evidenceId === id) this.witness = undefined;
    this.invalidated.set(id, reason);
    if (this.invalidated.size > 128) this.invalidated.delete(this.invalidated.keys().next().value!);
  }
  private witness?: Pick<EvidenceRecord, 'evidenceId' | 'tool'>;

  setTask(previous: SessionActiveTask | null, next: SessionActiveTask): void {
    this.criteria = [...(next.criteria ?? [])];
    if (!previous || previous.status === 'done' || previous.status === 'cancelled' || (previous.workId && previous.workId !== next.workId)) {
      this.paths.clear();
      this.analyses.clear();
      this.results.clear();
      this.invalidated.clear();
      this.witness = undefined;
    } else if (previous.objective !== next.objective || previous.acceptance !== next.acceptance ||
        JSON.stringify(previous.criteria) !== JSON.stringify(next.criteria) || JSON.stringify(previous.terms ?? []) !== JSON.stringify(next.terms ?? [])) {
      this.analyses.clear();
      this.results.clear();
      this.invalidated.clear();
      this.witness = undefined;
    }
  }

  observe(record: EvidenceRecord, path: unknown, changes: string[], ok: boolean, notExecuted = false,
      analysis?: { criterion: unknown; command: unknown }, newReport = false): void {
    const { tool, evidenceId } = record;
    if (changes.length) {
      // Explicit, exclusive-create research output only. No exception for scripts or overwrites.
      const report = newReport && ok && record.ok && !notExecuted && tool === 'write_file' &&
        changes.length === 1 && typeof path === 'string' && /\.(?:md|markdown|txt)$/i.test(path) &&
        normalizeAgentPath(path) === normalizeAgentPath(changes[0]);
      for (const [id, name] of this.results) {
        if (name !== 'dataset_query' && !(report && this.analyses.has(id))) this.invalidate(id, 'predates a workspace edit');
      }
      for (const changed of changes) this.paths.add(normalizeAgentPath(changed));
      this.witness = undefined;
      return;
    }
    // A confirmed non-execution neither supplies proof nor supersedes a check.
    if (notExecuted || bookkeeping.has(tool) || browserAdmin.has(tool)) return;
    const success = ok && record.ok && evidenceId;
    // Only explicitly scoped research before any tracked edit. Command equality
    // can veto separation, but different command strings never establish it.
    const index = analysis?.criterion;
    const scope = tool === 'run_terminal' && !this.paths.size && this.criteria.length >= 2 &&
      typeof index === 'number' && Number.isInteger(index) && index >= 1 && index <= this.criteria.length &&
      typeof analysis?.command === 'string' && analysis.command.trim()
      ? { index, digest: createHash('sha256').update(analysis.command.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex') }
      : undefined;
    if (scope && success) this.analyses.set(evidenceId, scope);
    if (!success) {
      for (const [id, name] of this.results) {
        if (name !== tool) continue;
        const prior = this.analyses.get(id);
        if (scope && prior && prior.index !== scope.index && prior.digest !== scope.digest) continue;
        this.invalidate(id, 'superseded by a later unsuccessful result from the same tool');
      }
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
    return this.resolveLinks(criteria, ids).links;
  }

  resolveLinks(criteria: string[], ids: unknown): { links?: SessionActiveTask['criterionEvidence']; issue?: string } {
    if (!Array.isArray(ids) || ids.length !== criteria.length || criteria.length < 2)
      return { issue: `Expected ${criteria.length} proof IDs in criteria order.` };
    const links = [];
    for (const [i, criterion] of criteria.entries()) {
      const evidenceId = ids[i];
      const tool = typeof evidenceId === 'string' && this.results.get(evidenceId);
      if (!tool) return { issue: `Proof #${i + 1}: ${this.invalidated.get(evidenceId) ?? 'not eligible in this task/run'}.` };
      const analysis = this.analyses.get(evidenceId);
      if (analysis && (analysis.index !== i + 1 || criterion !== this.criteria[i]))
        return { issue: `Proof #${i + 1}: scoped to criterion #${analysis.index}.` };
      if (tool !== 'run_tests' && ids.indexOf(evidenceId) !== i)
        return { issue: `Proof #${i + 1}: duplicate. Only run_tests covering multiple criteria may repeat.` };
      links.push({ criterion, evidenceId, tool });
    }
    return { links };
  }

  snapshot(links?: SessionActiveTask['criterionEvidence']) {
    // Retained pre-report analyses support their criteria, never the post-write check.
    const selected = links?.slice().reverse().find(link => !this.paths.size ||
      (!workOnly.has(link.tool) && !this.analyses.has(link.evidenceId)));
    const witness = selected ? { evidenceId: selected.evidenceId, tool: selected.tool } : this.witness;
    return { mutatedPaths: [...this.paths], witness };
  }
}
