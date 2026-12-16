import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentEvidenceStore } from './agent-evidence-store.js';
import { isMutatingAgentTool } from './verify-loop.js';
import { executionStatus } from './agent-tool-result.js';

type Scope = { cqrRoot: string; sessionId?: string; workspaceRoot: string };
type Entry = { id: string; tool: string; at: string; target?: string; parent?: string };
function location(s: Scope, value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return;
  const absolute = path.resolve(s.workspaceRoot, value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}
const tracked = new Set(['run_terminal','run_tests','run_diagnostics','ssh_exec','mcp_call','scheduler_upsert','scheduler_set_state','workspace_rollback','git_push','git_restore','git_pull','git_switch','browser_click','browser_press_key','browser_evaluate','browser_drag','browser_fill','browser_select']);
const checks = new Set(['read_file','list_directory','git_status','git_log','git_show','git_diff','git_branch','browser_snapshot','browser_read_text','browser_screenshot','scheduler_list','scheduler_feed','dataset_query','run_terminal','ssh_exec','mcp_call']);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function folder(s: Scope) {
  return path.join(s.cqrRoot, 'data', 'agent-pending', hash(JSON.stringify([s.sessionId, path.resolve(s.workspaceRoot)])));
}
function files(s: Scope) {
  try { return readdirSync(folder(s)).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).map(f => path.join(folder(s), f)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
}
function read(file: string): Entry {
  const {id,tool,at,target,parent} = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[\w.-]+$/.test(tool) || new Date(at).toISOString() !== at) throw Error('INVALID_PENDING_RECORD');
  if (target !== undefined || parent !== undefined) {
    if (![target,parent].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) throw Error('INVALID_PENDING_TARGET');
  }
  return {id,tool,at,target,parent};
}
function guidance(...entries: Entry[]) {
  const rows = entries.map(({id,tool,at,target}) => JSON.stringify({id,tool,at,check:target ? 'read same file or list parent if absent' : undefined}));
  return `OUTCOME_UNKNOWN ${rows.join(' ')}. Check current state before any equivalent action. If confirmed, active_task reconcile with pending_id, reason (observed state), proofs=[fresh check evidence ID]. Do not repeat completed effects. If uncertain, ask. Not approval.`;
}
export function pendingNote(s: Scope) {
  if (!s.sessionId) return '';
  try {
    const all = files(s);
    const valid: Entry[] = [];
    for (const file of all) {
      try { valid.push(read(file)); } catch { /* Keep unreadable markers on disk. */ }
    }
    if (!all.length) return '';
    valid.sort((a,b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    const shown = valid.slice(0,8);
    return `total=${all.length} omitted=${all.length-shown.length} unreadable=${all.length-valid.length} ${guidance(...shown)}`;
  } catch { return 'Pending execution records unreadable. Check state before retrying prior actions.'; }
}
// A marker is independent of resumable work: discarding a snapshot cannot undo an external effect.
export function beginEffect(s: Scope, tool: string, args: Record<string, unknown>) {
  if (!s.sessionId || !(isMutatingAgentTool(tool) || tracked.has(tool) || tool.startsWith('mcp_') ||
    (tool === 'git_branch' && args.action === 'create') || (tool === 'git_stash' && args.action !== 'list'))) return;
  const key = JSON.stringify([tool, args], (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  const file = path.join(folder(s), hash(key) + '.json');
  const target = ['write_file','edit_file','delete_file','apply_patch'].includes(tool) && !args.files && !args.patch
    ? location(s,args.path) : undefined;
  const entry: Entry = { id: randomUUID(), tool, at: new Date().toISOString(),
    ...(target && { target:hash(target), parent:hash(path.dirname(target)) }) };
  mkdirSync(folder(s), { recursive: true });
  try { writeFileSync(file, JSON.stringify(entry), { flag: 'wx', flush: true }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return { blocked: `ERROR: NOT_EXECUTED ${guidance(read(file))}` };
  }
  return { finish(persisted: boolean, output: string, status = executionStatus(tool, output)) {
    if (!persisted || status === 'unknown') return guidance(entry);
    try {
      if (read(file).id === entry.id) unlinkSync(file);
    } catch { return guidance(entry); }
    return '';
  }};
}
export function reconcileEffect(s: Scope, store: AgentEvidenceStore, args: Record<string, unknown>) {
  if (!s.sessionId || typeof args.reason !== 'string' || !args.reason.trim() || !Array.isArray(args.proofs) || args.proofs.length !== 1) return 'ERROR: require reason and one fresh check';
  const proof = store.list().find(r => r.evidenceId === (args.proofs as unknown[])[0]);
  for (const file of files(s)) {
    let entry: Entry;
    try { entry = read(file); } catch { continue; }
    if (entry.id !== args.pending_id) continue;
    if (!proof?.ok || proof.runId !== store.runId || proof.sessionId !== s.sessionId || proof.at <= entry.at || !checks.has(proof.tool) || (proof.tool === 'git_branch' && proof.args?.action === 'create')) return 'ERROR: need a new successful state check for this execution';
    if (entry.target) {
      const checked = location(s,proof.args?.path ?? (proof.tool === 'list_directory' ? '.' : undefined));
      const expected = proof.tool === 'read_file' ? entry.target : proof.tool === 'list_directory' ? entry.parent : undefined;
      if (!checked || hash(checked) !== expected) return 'ERROR: read the same file or list its parent if absent';
    }
    unlinkSync(file);
    return JSON.stringify({ ok:true, reconciled:entry.id, evidenceId:proof.evidenceId, approval:false });
  }
  return 'ERROR: unknown pending execution';
}
