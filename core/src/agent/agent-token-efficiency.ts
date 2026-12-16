import { createHash } from 'node:crypto';
import type { EvidenceRecord } from './agent-evidence-types.js';

/** Static instructions: no per-phase tool filtering or changing prefix guidance. */
export const TOKEN_EFFICIENCY_PRINCIPLES = [
  '## Evidence',
  '- Reuse unchanged evidence where sufficient. Check the relevant original before claims or edits; search hits are leads. Recheck changed or uncertain sources.',
  '- Never omit required manual sections or user constraints to save tokens. Avoid redundant output, not useful investigation. Do not force a mutation for analysis-only requests.',
  '- If checks repeat without progress, target the unresolved question differently or explain the evidence limit. A blocker means an actual barrier, not remaining work.',
] as const;

const EXPLORATION = new Set([
  'read_file', 'list_directory', 'search_files', 'query_repo_map', 'search_embeddings',
]);
// These tools can change files outside an explicit edit target. Reset conservatively.
const MAY_CHANGE_SOURCE = new Set([
  'write_file', 'edit_file', 'apply_patch', 'delete_file', 'rename_file',
  'run_terminal', 'run_tests', 'run_diagnostics', 'workspace_rollback',
  'git_pull', 'git_switch', 'git_restore', 'git_stash', 'plugin_install', 'plugin_set_enabled',
]);
const normalizePath = (value: string): string => value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item)]));
}

type SeenRead = { path: string; sha: string; start: number; end: number };

/** Per-run projection only. Never reuse a reference as the source of another reference. */
export class VisibleReadIndex {
  private originals = new Map<string, { id: string; digest: string }>();

  project(record: EvidenceRecord, output: string, full: string,
    messages: readonly { role: string; content?: unknown }[]): string {
    if (MAY_CHANGE_SOURCE.has(record.tool)) this.originals.clear();
    if (record.tool !== 'read_file' || !record.ok || !record.complete || record.args.fresh
      || output.length < 2048 || !output.startsWith('[read_file meta] ')
      || !full.endsWith('\n' + output)) return full;
    const split = output.indexOf('\n');
    const meta = output.slice(0, split);
    const body = output.slice(split + 1);
    if (body.length < 2048 || !/ complete=true .* cache=(hit|miss) stat=\S+ sha256=[a-f0-9]{64}$/.test(meta)) return full;
    const key = hash(meta.replace(/ cache=(hit|miss)(?= stat=\S+ sha256=\S+$)/, '') + '\n' + body);
    const prior = this.originals.get(key);
    if (prior && messages.some(m => m.role === 'tool' && typeof m.content === 'string'
      && m.content.startsWith(`[evidence id=${prior.id} `) && hash(m.content) === prior.digest)) {
      return `${full.slice(0, full.length - body.length)}[Identical body already above: ${prior.id}. Full result: evidence_read ${record.evidenceId} or fresh=true.]`;
    }
    this.originals.set(key, { id: record.evidenceId, digest: hash(full) });
    if (this.originals.size > 128) this.originals.delete(this.originals.keys().next().value!);
    return full;
  }
}

/** Bounded in-run observation only. Never admits/blocks tools or changes results. */
export class TokenEfficiencyAdvisor {
  private reads: SeenRead[] = [];
  private results = new Set<string>();
  private window: boolean[] = [];
  private calls = 0;
  private lastNoteAt = -12;
  private notes = 0;
  private pending = new Set<'repeated' | 'large'>();

  observe(record: EvidenceRecord, output: string): void {
    this.calls += 1;
    if (MAY_CHANGE_SOURCE.has(record.tool)) {
      this.reads = [];
      this.results.clear();
      this.window = [];
      this.pending.clear();
      return;
    }
    if (!EXPLORATION.has(record.tool)) {
      this.window = [];
      return;
    }
    // Failed, unreturned, or explicitly fresh evidence does not imply redundant work.
    if (!record.ok || !record.complete || record.args.fresh === true) return;
    let repeated = false;
    if (record.tool === 'read_file') {
      // Source sha (not result sha) ignores changing cache hit/miss metadata.
      const meta = output.split('\n', 1)[0];
      const range = meta.match(/^\[read_file meta\].*?\blines=(\d+)-(\d+)\/\d+/);
      const sha = meta.match(/\bsha256=([a-f0-9]{64})\b/)?.[1];
      const sourcePath = record.source?.path ?? record.args.path;
      if (range && sha && typeof sourcePath === 'string') {
        const current: SeenRead = {
          path: normalizePath(sourcePath), sha, start: Number(range[1]), end: Number(range[2]),
        };
        if (current.end < current.start) return;
        repeated = this.reads.some((prior) => prior.path === current.path && prior.sha === sha
          && Math.max(0, Math.min(prior.end, current.end) - Math.max(prior.start, current.start) + 1)
            / (current.end - current.start + 1) >= 0.8);
        this.reads.push(current);
        if (this.reads.length > 128) this.reads.shift();
      }
    } else {
      const args = { ...record.args };
      if (typeof args.path === 'string') args.path = normalizePath(args.path);
      const key = hash(`${record.tool}|${JSON.stringify(canonical(args))}|${record.fingerprint}`);
      repeated = this.results.has(key);
      this.results.add(key);
      if (this.results.size > 128) this.results.delete(this.results.values().next().value!);
    }
    this.window.push(repeated);
    if (this.window.length > 12) this.window.shift();
    if (this.window.filter(Boolean).length >= 2) this.pending.add('repeated');
    if (output.length > 24_000) this.pending.add('large');
  }

  consumeNote(): string | null {
    const reasons = [...this.pending];
    this.pending.clear();
    // At most four short tail notes per run, and at least twelve tool calls apart.
    if (!reasons.length || this.notes >= 4 || this.calls - this.lastNoteAt < 12) return null;
    this.lastNoteAt = this.calls;
    this.notes += 1;
    return [
      'TOKEN_EFFICIENCY_ADVISORY (observation only; no tool/result was blocked or removed):',
      reasons.includes('repeated')
        ? 'Repeated unchanged/overlapping exploration was observed. Check whether it answers a new unknown; reuse available evidence or request missing ranges when sufficient. Rereading for verification/freshness remains allowed; novel read-only work is progress.' : '',
      reasons.includes('large')
        ? 'A large exploration result was observed. Prefer coherent line windows or evidence_read selectors for subsequent calls; do not drop required source or manual content.' : '',
      'You own the next action. No mutation or stopping is required by this advisory.',
    ].filter(Boolean).join('\n');
  }
}
