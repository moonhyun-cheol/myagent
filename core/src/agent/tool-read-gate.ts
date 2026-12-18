import path from 'node:path';
import { patchAction, resolveApplyPatchArgs } from './apply-patch.js';

/** Tracks paths inspected this agent run — mutate tools must touch known paths. */
export class WorkspaceReadGate {
  private readonly files = new Set<string>();
  private readonly dirs = new Set<string>();

  static normalizeRel(rel: string): string {
    const raw = rel.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!raw || raw === '.') return '.';
    const parts = raw.split('/').filter((p) => p && p !== '.');
    const out: string[] = [];
    for (const p of parts) {
      if (p === '..') {
        if (out.length) out.pop();
        continue;
      }
      out.push(p);
    }
    return out.join('/') || '.';
  }

  noteReadFile(rel: string): void {
    const n = WorkspaceReadGate.normalizeRel(rel);
    if (n !== '.') this.files.add(n);
  }

  /** True when this run (or session seed) already marked the path as read. */
  hasReadFile(rel: string): boolean {
    return this.isKnownFile(rel);
  }

  noteListDirectory(rel: string): void {
    this.dirs.add(WorkspaceReadGate.normalizeRel(rel));
  }

  noteWritten(rel: string): void {
    this.noteReadFile(rel);
  }

  private parentDir(rel: string): string {
    const n = WorkspaceReadGate.normalizeRel(rel);
    if (n === '.' || !n.includes('/')) return '.';
    return n.slice(0, n.lastIndexOf('/')) || '.';
  }

  private isKnownFile(rel: string): boolean {
    return this.files.has(WorkspaceReadGate.normalizeRel(rel));
  }

  private isKnownDir(rel: string): boolean {
    return this.dirs.has(WorkspaceReadGate.normalizeRel(rel));
  }

  // A read requested alongside an edit hasn't reached the model yet.
  priorReads(): ReadonlySet<string> { return new Set(this.files); }

  /** Unknown write_file targets may only be created exclusively by the executor. */
  assertCanMutate(toolName: string, args: Record<string, unknown>, prior = this.files as ReadonlySet<string>): string | null {
    if (toolName === 'write_file' || toolName === 'edit_file') {
      const rel = typeof args.path === 'string' ? args.path : '';
      if (!rel.trim()) return null;
      const n = WorkspaceReadGate.normalizeRel(rel);
      if (prior.has(n)) return null;
      if (toolName === 'edit_file') return `ERROR: original_required\nRead ${n} with read_file before submitting edits.`;
      // Directory inspection only permits exclusive creation.
      const parent = this.parentDir(n);
      if (this.isKnownDir(parent) || this.isKnownDir('.')) return null;
      return [
        'ERROR: read_before_write',
        `path: ${n}`,
        'Call read_file on this path first before edit/write.',
        'For a brand-new file, call list_directory on the parent folder first, then write_file.',
      ].join('\n');
    }

    if (toolName === 'delete_file' || toolName === 'rename_file') {
      const rel = typeof args.path === 'string' ? args.path : '';
      if (!rel.trim()) return null;
      const n = WorkspaceReadGate.normalizeRel(rel);
      if (this.isKnownFile(n)) return null;
      return [
        'ERROR: read_before_write',
        `path: ${n}`,
        `Call read_file on this path before ${toolName}.`,
      ].join('\n');
    }

    if (toolName === 'apply_patch') {
      let patches;
      try { patches = resolveApplyPatchArgs(args); }
      catch { return 'ERROR: invalid patch arguments'; }
      const missing: string[] = [];
      for (const patch of patches) {
        const p = WorkspaceReadGate.normalizeRel(patch.path);
        if (patchAction(patch) !== 'add') {
          if (!prior.has(p)) return `ERROR: original_required\nRead ${p} with read_file before submitting edits.`;
        } else if (!this.isKnownDir(this.parentDir(p)) && !this.isKnownDir('.')) missing.push(p);
      }
      if (!missing.length) return null;
      return [
        'ERROR: read_before_write',
        `unread_paths: ${missing.join(', ')}`,
        'Call list_directory on the parent for new files before apply_patch.',
      ].join('\n');
    }

    return null;
  }

  /** Assistant requests alone cannot establish that a path was inspected. */
  observeResult(tool: string, rel: unknown, ok: boolean): void {
    if (!ok) return;
    if (tool === 'list_directory') this.noteListDirectory(typeof rel === 'string' ? rel : '.');
    else if (typeof rel === 'string') {
      if (tool === 'read_file') this.noteReadFile(rel);
      else if (tool === 'write_file' || tool === 'edit_file') this.noteWritten(rel);
    }
  }
}

/** Paths named in a read_before_write ERROR (for Cursor-like auto-read heal). */
export function unreadPathsFromReadBeforeWriteError(err: string): string[] {
  const t = String(err || '');
  if (!/ERROR:\s*read_before_write/i.test(t)) return [];
  const out: string[] = [];
  const multi = t.match(/unread_paths:\s*([^\n]+)/i);
  if (multi?.[1]) {
    for (const p of multi[1].split(/[,，]/)) {
      const n = WorkspaceReadGate.normalizeRel(p.trim());
      if (n && n !== '.') out.push(n);
    }
  }
  const single = t.match(/(?:^|\n)path:\s*(\S+)/i);
  if (single?.[1]) {
    const n = WorkspaceReadGate.normalizeRel(single[1].trim());
    if (n && n !== '.') out.push(n);
  }
  return [...new Set(out)];
}

export function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const doc = JSON.parse(raw || '{}') as unknown;
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function pathPosix(rel: string): string {
  return path.posix.normalize(rel.replace(/\\/g, '/'));
}
