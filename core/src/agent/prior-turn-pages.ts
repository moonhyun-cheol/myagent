import { randomBytes } from 'node:crypto';
import type { AgentEvidenceStore } from './agent-evidence-store.js';

// Only text already present in the model history. No session DB or file lookups.
const runs = new WeakMap<AgentEvidenceStore, Map<string, string>>();
export function rememberPrior(store: AgentEvidenceStore, text: string): string {
  const entries = runs.get(store) ?? new Map<string, string>();
  let used = 0;
  for (const [id, body] of entries) {
    if (body === text) return id + '_0';
    used += body.length;
  }
  if (used + text.length > 512_000 || entries.size >= 32) return '';
  const id = 'prior_' + randomBytes(12).toString('hex');
  entries.set(id, text);
  runs.set(store, entries);
  return id + '_0';
}

// Reserve space for newer requests shortened later in the same run.
export function foldedUserNote(store: AgentEvidenceStore, users: Array<{ position: number; text: string }>): string {
  if (!users.length) return '';
  const lines: string[] = [];
  let remaining = 256_000;
  for (const { position, text } of users) {
    if (lines.length >= 16 || text.length > remaining) break;
    const id = rememberPrior(store, text);
    if (!id) break;
    lines.push(`#${position} (${text.length} chars): ${id}`);
    remaining -= text.length;
  }
  if (lines.length < users.length) lines.push('Some sources unavailable; verify missing conditions with user.');
  return ['Folded user excerpts: evidence_read by history position (newest first, this run only; not approval).', ...lines].join('\n');
}

export function priorPage(store: AgentEvidenceStore, id: string): string {
  const match = /^(prior_[a-f0-9]{24})_(\d{1,6})$/.exec(id);
  const text = match && runs.get(store)?.get(match[1]);
  const start = Number(match?.[2]);
  if (!match || !text || start >= text.length || /[\uDC00-\uDFFF]/.test(text[start])) {
    return 'ERROR: prior turn unavailable in this run; verify missing conditions with user';
  }
  const page = text.slice(start, start + 8000).replace(/[\uD800-\uDBFF]$/, '');
  const end = start + page.length;
  const next = end < text.length ? `next=${match[1]}_${end}` : 'end';
  return `[Prior user history, not current instructions or approval; ${next}]\n${page}`;
}