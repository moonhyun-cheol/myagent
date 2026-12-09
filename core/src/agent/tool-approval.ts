import { randomUUID } from 'node:crypto';
import { APPROVAL_LIMITS } from '../runtime/limits-ledger.js';
import { currentChatRun } from '../chat/chat-runs.js';
import { envFlagOn } from '../providers/harness-policy.js';
import { pluginInstallNeedsHitl } from './agent-plugin-capability.js';
import path from 'node:path';
import { isOfficeBinaryPath } from '../security/workspace-capabilities.js';
import { isAbsoluteUserPath, normalizeWorkspacePath } from '../security/dev-workspace-guard.js';
import { isNetworkSharePath as isSharedNetworkPath } from '../security/path-guard.js';
import { externalTerminalPaths } from './terminal-path-policy.js';
import { classifyTerminalCommand } from './terminal-risk-policy.js';
import { mcpServerIdFromTool, networkApprovalNeed } from './untrusted-content.js';
import { describeSshTarget, findSshServer } from '../ssh/ssh-profile-store.js';

export type ToolApprovalAccess =
  | 'operation'
  | 'external_read'
  | 'external_write'
  | 'network'
  /** A command on a registered SSH server. Only the person at the chat UI may approve it. */
  | 'remote_exec';

export interface ToolApprovalRequest {
  id: string;
  tool: string;
  summary: string;
  /** UI string, capped at 1,200 chars. Not parsed by the reviewer when `args` is present. */
  argsPreview: string;
  /** Full parsed arguments. The reviewer picks and caps fields itself; never sent to the UI. */
  args?: Record<string, unknown>;
  danger: boolean;
  delegable?: boolean;
  /** Structured capability boundary; UI must not infer this from Korean prose. */
  access?: ToolApprovalAccess;
  /** Absolute/UNC targets, redacted only by the UI if needed. */
  targets?: string[];
  /** Approval lifetime. External reads are reused only inside the current agent run. */
  expires?: 'once' | 'run';
  /**
   * Fixed by the terminal risk list (recursive folder delete / DB destruction) or the git tool
   * tiers (push, discarding edits, stash pop/drop). The decision model cannot downgrade it;
   * it may only approve when the user explicitly commanded it.
   */
  fixedSeverity?: 'severe';
  /**
   * Untrusted origins (web / mcp / download / remote_repo) already read in this run. The
   * reviewer treats targets not traceable to the user's request as possibly injected.
   */
  untrustedSourcesInRun?: string[];
  /** Card wording. `repro`: Debug mode asks the user to reproduce (재현 완료 / 취소). */
  kind?: 'repro';
  /** Server wait override; defaults to TOOL_APPROVAL_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * Approval callback result. `true/false` stays valid for older callers; the object form
 * records who approved so model-approved mutations can be snapshotted for rollback.
 */
export type ToolApprovalOutcome =
  | boolean
  | {
    approved: boolean;
    by: 'user' | 'reviewer' | 'policy';
    reviewer?: string;
    /**
     * Rollback snapshot before a mutation. Reviewer approvals always require one (failure
     * cancels the call). `best_effort` (scheduler free pass) tries it, but a failed
     * snapshot does not block execution.
     */
    snapshot?: 'best_effort';
    /**
     * Why the call was not approved: the user rejected it, the card expired (B42), or the
     * decision (approval-policy.ts) refused it outright.
     */
    denyReason?: 'user_rejected' | 'timeout' | 'human_only' | 'no_approval_channel' | 'confirm_required';
  };

export function normalizeToolApprovalOutcome(
  outcome: ToolApprovalOutcome,
): Exclude<ToolApprovalOutcome, boolean> {
  return typeof outcome === 'boolean' ? { approved: outcome, by: 'user' } : outcome;
}

/** UNC / network share (NAS included). Writes there are never delegated to a model. */
export function isNetworkSharePath(candidate: string): boolean {
  return isSharedNetworkPath(candidate);
}

function pathInsideWorkspace(candidate: unknown, workspaceRoot: string): boolean {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const root = normalizeWorkspacePath(workspaceRoot);
  const resolved = isAbsoluteUserPath(candidate)
    ? normalizeWorkspacePath(candidate)
    : path.resolve(root, candidate);
  if (isNetworkSharePath(resolved)) return false;
  const rel = path.relative(root, resolved);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function normalizeToolPath(candidate: unknown, workspaceRoot: string): string | null {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  return isAbsoluteUserPath(candidate)
    ? normalizeWorkspacePath(candidate)
    : path.resolve(normalizeWorkspacePath(workspaceRoot), candidate);
}

/**
 * Folders registered with the conversation/project (`allowedWriteRoots`) count as the
 * workspace for delegation. Network shares never do, even when registered.
 */
export function delegableExtraRoots(extraRoots: readonly string[] | undefined): string[] {
  return (extraRoots ?? [])
    .filter((root) => typeof root === 'string' && root.trim() && !isNetworkSharePath(root))
    .map((root) => normalizeWorkspacePath(root));
}

function pathInsideDelegableRoots(candidate: unknown, workspaceRoot: string, extraRoots: readonly string[]): boolean {
  if (pathInsideWorkspace(candidate, workspaceRoot)) return true;
  if (!extraRoots.length) return false;
  const resolved = normalizeToolPath(candidate, workspaceRoot);
  if (!resolved || isNetworkSharePath(resolved)) return false;
  return extraRoots.some((root) => pathWithinGrant(resolved, root));
}

function extractPatchTextPaths(patch: unknown): string[] {
  if (typeof patch !== 'string') return [];
  const paths: string[] = [];
  for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) {
    paths.push(match[1].trim());
  }
  for (const match of patch.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) {
    paths.push(match[1].trim());
  }
  return paths;
}

export type GitToolTier = 'read' | 'normal' | 'severe';

/**
 * Git builtin tools, same 3 tiers as the terminal list:
 * - read: inspection, index-only (stage / restore staged) and stash push (all reversible);
 * - normal: commit, pull (ff-only), branch create, clean switch, init — decision model judges;
 * - severe: push (leaves the machine), discarding worktree edits, stash pop/drop, dirty switch —
 *   fixed severe, so only a confident explicit user command auto-approves.
 * Returns null for non-git tools.
 */
export function classifyGitToolCall(
  toolName: string,
  args: Record<string, unknown>,
): { tier: GitToolTier; requiresConfirm: boolean; summary: string } | null {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const read = (summary = '') => ({ tier: 'read' as const, requiresConfirm: false, summary });
  switch (toolName) {
    case 'git_status': case 'git_diff': case 'git_log': case 'git_show': case 'git_blame':
    case 'git_history_tree': case 'git_sync_preview': case 'git_fetch': case 'git_stage':
      return read();
    case 'git_branch':
      return args.action === 'create'
        ? { tier: 'normal', requiresConfirm: true, summary: `Git 브랜치 만들기: ${str(args.name) || '?'}` }
        : read();
    case 'git_stash': {
      const action = str(args.action) || 'list';
      if (action === 'pop' || action === 'drop') {
        const index = typeof args.index === 'number' ? args.index : 0;
        return { tier: 'severe', requiresConfirm: true, summary: `Git stash ${action} (보관한 변경 ${action === 'drop' ? '삭제' : '꺼내기'}): stash@{${index}}` };
      }
      return read();
    }
    case 'git_restore': {
      const mode = args.mode === 'staged' || args.mode === 'both' ? args.mode : 'worktree';
      if (mode === 'staged') return read();
      const paths = Array.isArray(args.paths) ? args.paths.map(String).slice(0, 5).join(', ') : '';
      return { tier: 'severe', requiresConfirm: true, summary: `Git restore ${mode} (커밋 안 한 변경 버림): ${paths || '?'}` };
    }
    case 'git_switch': {
      const branch = str(args.branch) || '?';
      return args.force_dirty === true
        ? { tier: 'severe', requiresConfirm: true, summary: `Git 브랜치 전환 (커밋 안 한 변경이 있어도 강제): ${branch}` }
        : { tier: 'normal', requiresConfirm: true, summary: `Git 브랜치 전환: ${branch}${args.create === true ? ' (새로 만들기)' : ''}` };
    }
    case 'git_commit':
      return { tier: 'normal', requiresConfirm: true, summary: `Git 커밋: ${str(args.message).slice(0, 120) || '?'}` };
    case 'git_pull':
      return { tier: 'normal', requiresConfirm: true, summary: `Git pull (ff-only): ${str(args.remote) || 'origin'} ${str(args.branch)}`.trim() };
    case 'git_init':
      return { tier: 'normal', requiresConfirm: true, summary: 'Git 저장소 만들기 (git init)' };
    case 'git_push':
      return { tier: 'severe', requiresConfirm: true, summary: `Git push (원격 저장소에 올림): ${str(args.remote) || 'origin'} ${str(args.branch)}`.trim() };
    default:
      return null;
  }
}

/** Paths a tool will read or mutate. This is structural tool metadata, not NLP intent. */
export function toolPathTargets(
  toolName: string,
  args: Record<string, unknown>,
): { mode: 'read' | 'write' | null; paths: string[] } {
  const one = (value: unknown) => typeof value === 'string' && value.trim() ? [value.trim()] : [];
  if (toolName === 'read_file' || toolName === 'list_directory' || toolName === 'search_files' || toolName === 'image_get' || toolName === 'markitdown_convert') {
    return { mode: 'read', paths: one(args.path ?? '.') };
  }
  if (toolName === 'workspace_checkpoint') {
    return {
      mode: 'read',
      paths: Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string' && Boolean(p.trim())) : [],
    };
  }
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'delete_file') {
    return { mode: 'write', paths: one(args.path) };
  }
  if (toolName === 'rename_file') {
    return { mode: 'write', paths: [...one(args.path), ...one(args.new_path)] };
  }
  if (toolName === 'apply_patch') {
    const paths = [
      ...one(args.path),
      ...extractPatchTextPaths(args.patch),
      ...(Array.isArray(args.files)
        ? args.files.flatMap((row) => {
            if (!row || typeof row !== 'object') return [];
            const file = row as Record<string, unknown>;
            return [...one(file.path), ...one(file.new_path)];
          })
        : []),
    ];
    return { mode: 'write', paths: [...new Set(paths)] };
  }
  return { mode: null, paths: [] };
}

function pathWithinGrant(target: string, grantRoot: string): boolean {
  const rel = path.relative(grantRoot, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function externalReadGrantRoot(_toolName: string, target: string): string {
  // Directory tool targets naturally grant descendants. A direct file read
  // grants only that exact path because a file path has no valid descendants.
  return target;
}

/**
 * Structural delegation boundary. The reviewer owns semantic risk judgment; this
 * function keeps only non-negotiable path/operation security boundaries local.
 */
export function canDelegateToolApproval(
  toolName: string,
  args: Record<string, unknown>,
  workspaceRoot: string,
  /** Registered conversation/project folders (e.g. a local rulebook folder). UNC roots are ignored. */
  allowedWriteRoots?: readonly string[],
): boolean {
  // Remote commands leave this PC and cannot be snapshotted or rolled back: never a
  // model's or a policy's decision, whatever the workspace or approval mode.
  if (toolName === 'ssh_exec') return false;
  const extraRoots = delegableExtraRoots(allowedWriteRoots);
  const inside = (candidate: unknown) => pathInsideDelegableRoots(candidate, workspaceRoot, extraRoots);
  const readOnlyTool = toolName === 'read_file' || toolName === 'list_directory' || toolName === 'search_files' || toolName === 'image_get' || toolName === 'markitdown_convert';
  // NAS / network-share workspaces: a model may never approve a mutation or a
  // terminal command there (the shell would run with the share as cwd).
  if (!readOnlyTool && isNetworkSharePath(workspaceRoot)) return false;
  if (toolName === 'run_terminal') {
    const command = String(args.command ?? '');
    if (/\\\\[^\\\s"']+\\/.test(command)) return false;
    return externalTerminalPaths(command, workspaceRoot, extraRoots).length === 0;
  }
  // Git builtins act on the bound repo only (NAS repos were rejected above). Push is
  // delegable but fixed severe, so the decision model needs an explicit user command.
  const git = classifyGitToolCall(toolName, args);
  if (git) return git.tier !== 'read';
  if (readOnlyTool) {
    const target = toolPathTargets(toolName, args).paths[0];
    return typeof target === 'string' && target.trim().length > 0;
  }
  if (toolName === 'write_file') {
    return inside(args.path) && !isOfficeBinaryPath(String(args.path ?? ''));
  }
  // Workspace file deletes are snapshotted before a model-approved run, so they are
  // reversible and the decision model judges their severity like any other mutation.
  if (toolName === 'delete_file') {
    return inside(args.path);
  }
  if (toolName === 'apply_patch') {
    const patchActions = ['add', 'update', 'delete'];
    if (typeof args.action === 'string' && !patchActions.includes(args.action)) return false;
    if (typeof args.new_path === 'string' && args.new_path.trim()) return false;
    if (Array.isArray(args.files) && args.files.some((row) => {
      if (!row || typeof row !== 'object') return true;
      const file = row as Record<string, unknown>;
      return (typeof file.action === 'string' && !patchActions.includes(file.action))
        || (typeof file.new_path === 'string' && file.new_path.trim().length > 0);
    })) return false;
    let paths = Array.isArray(args.files)
      ? args.files.map((row) => row && typeof row === 'object' ? (row as Record<string, unknown>).path : undefined)
      : typeof args.path === 'string' ? [args.path] : [];
    if (!paths.length && typeof args.patch === 'string') {
      paths = [...args.patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)].map((match) => match[1].trim());
      if (/^\*\*\* (?:Move File:|Move to:)/m.test(args.patch)) return false;
    }
    return paths.length > 0 && paths.every((p) => inside(p) && !isOfficeBinaryPath(String(p ?? '')));
  }
  // Network destinations (unrequested site, first user-MCP call): the reviewer judges
  // whether the destination matches the request and whether arguments carry data out.
  if (toolName === 'browser_navigate' || toolName === 'save_web_asset' || mcpServerIdFromTool(toolName)) return true;
  // Rollback/plugin changes, moves, and every external write (NAS included)
  // deliberately stay outside delegated authority.
  return false;
}

type Pending = {
  resolve: (approved: boolean, reason?: ToolApprovalWaitReason) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** How an approval wait ended. `timeout` = the card expired without an answer. */
export type ToolApprovalWaitReason = 'approved' | 'rejected' | 'timeout' | 'aborted';
export interface ToolApprovalWaitResult {
  approved: boolean;
  reason: ToolApprovalWaitReason;
}

const pending = new Map<string, Pending>();
/** Server-side approval wait; sent to the UI as timeout_ms so the dialog closes in step. */
export const TOOL_APPROVAL_TIMEOUT_MS = APPROVAL_LIMITS.toolApprovalTimeoutMs;
const DEFAULT_TIMEOUT_MS = TOOL_APPROVAL_TIMEOUT_MS;
/** A manual reproduction (login, device, UI flow) takes longer than a yes/no decision. */
export const DEBUG_REPRO_TIMEOUT_MS = APPROVAL_LIMITS.debugReproTimeoutMs;

/** `debug_log_read action=request_repro`: the user, not a model, must confirm the reproduction. */
export function isDebugReproRequest(toolName: string, args: Record<string, unknown>): boolean {
  return toolName === 'debug_log_read' && args.action === 'request_repro';
}

export function createToolApprovalId(): string {
  return randomUUID();
}

/** Wait until UI POSTs /chat/tool-approval or timeout (deny). */
export function waitForToolApproval(
  id: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<boolean> {
  return waitForToolApprovalOutcome(id, opts).then((result) => result.approved);
}

/** Same wait, but keeps why it ended so a timeout is not reported as a rejection (B42). */
export function waitForToolApprovalOutcome(
  id: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<ToolApprovalWaitResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = opts?.signal ?? currentChatRun()?.controller.signal;
  return new Promise((resolve) => {
    const onAbort = () => finish(false, 'aborted');
    const finish = (approved: boolean, reason?: ToolApprovalWaitReason) => {
      const row = pending.get(id);
      if (!row) return;
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(row.timer);
      pending.delete(id);
      if (signal?.aborted) {
        resolve({ approved: false, reason: 'aborted' });
        return;
      }
      resolve({ approved, reason: reason ?? (approved ? 'approved' : 'rejected') });
    };

    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    pending.set(id, { resolve: finish, timer });

    if (signal) {
      if (signal.aborted) {
        finish(false, 'aborted');
        return;
      }
      signal.addEventListener(
        'abort',
        onAbort,
        { once: true },
      );
    }
  });
}

export function resolveToolApproval(id: string, approved: boolean): boolean {
  const row = pending.get(id);
  if (!row) return false;
  // IMPORTANT: do not delete pending here — finish() owns cleanup.
  // Pre-deleting made finish() no-op and left waitForToolApproval hanging forever
  // while the UI already showed "승인됨 · 계속…".
  row.resolve(approved);
  return true;
}

/** N7: true while the server still waits for this card's answer. */
export function isToolApprovalPending(id: string): boolean {
  return pending.has(id);
}

export function countPendingToolApprovals(): number {
  return pending.size;
}

export const DEFAULT_LARGE_WRITE_CHARS = 40_000;
/** apply_patch HITL threshold (higher — patches are hunk-scoped vs full rewrite). */
export const DEFAULT_LARGE_PATCH_CHARS = 80_000;

/** Env-overridable large write threshold (Cursor-like: don't pause mid-edit for normal files). */
export function largeWriteChars(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(String(env.MY_AGENT_HITL_LARGE_WRITE_CHARS ?? '').trim(), 10);
  if (Number.isFinite(n) && n >= 4_000) return Math.min(n, 500_000);
  return DEFAULT_LARGE_WRITE_CHARS;
}

export function largePatchChars(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(String(env.MY_AGENT_HITL_LARGE_PATCH_CHARS ?? '').trim(), 10);
  if (Number.isFinite(n) && n >= 8_000) return Math.min(n, 1_000_000);
  return DEFAULT_LARGE_PATCH_CHARS;
}

/** @deprecated use largeWriteChars() — kept for import compat. */
export const LARGE_WRITE_CHARS = DEFAULT_LARGE_WRITE_CHARS;

/**
 * Read-only / syntax-verify terminals — safe to skip HITL (default on via
 * MY_AGENT_HITL_SAFE_TERMINAL). Rejects shell metacharacters.
 */
export function isSafeVerifyTerminalCommand(cmd: string): boolean {
  const c = String(cmd || '').trim();
  if (!c || c.length > 400) return false;
  if (/[;&|`$><]|\n|\r|&&|\|\|/.test(c)) return false;
  if (/^node\s+(?:--check|-c)\b/i.test(c)) return true;
  if (/^node\s+[^\s]+\.(?:js|mjs|cjs)\b/i.test(c) && /\b--check\b/i.test(c)) return true;
  if (/\bnpx\s+(?:--yes\s+)?tsc\b/i.test(c)) return true;
  if (/\bnpm\s+(?:exec\s+--\s+)?(?:tsc|--prefix\b)/i.test(c) && /\btsc\b/i.test(c)) return true;
  if (/^python(?:3)?\s+-m\s+py_compile\b/i.test(c)) return true;
  if (/^python(?:3)?\s+-c\s+["']import\s+json/i.test(c)) return true;
  return false;
}

export function hitlSafeTerminalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn(env.MY_AGENT_HITL_SAFE_TERMINAL, true);
}

export function needsHumanApproval(
  toolName: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  context?: {
    workspaceRoot?: string;
    allowedWriteRoots?: readonly string[];
    approvedExternalReadRoots?: ReadonlySet<string>;
    /** Latest user request; hosts it names need no navigation card. */
    userMessage?: string;
    /** Run-scoped network grants (`host:` / `mcp:` keys). Never persisted. */
    approvedNetworkGrants?: ReadonlySet<string>;
    /** Install root; resolves the SSH server shown on a remote_exec card. */
    cqrRoot?: string;
  },
): {
  needed: boolean;
  danger: boolean;
  summary: string;
  access?: ToolApprovalAccess;
  targets?: string[];
  grantRoots?: string[];
  expires?: 'once' | 'run';
  fixedSeverity?: 'severe';
} {
  if (isDebugReproRequest(toolName, args)) {
    const steps = String(args.steps ?? '').trim().slice(0, 900);
    return {
      needed: true,
      danger: false,
      access: 'operation',
      expires: 'once',
      summary: steps ? `아래 순서로 재현해 주세요.\n\n${steps}` : '문제를 한 번 재현해 주세요.',
    };
  }
  if (toolName === 'ssh_exec') {
    const serverId = typeof args.server_id === 'string' ? args.server_id.trim() : '';
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    const root = context?.cqrRoot ?? env.MY_AGENT_ROOT?.trim();
    let server: ReturnType<typeof findSshServer> = null;
    try {
      server = root ? findSshServer(root, serverId) : null;
    } catch {
      server = null;
    }
    const serverText = server ? describeSshTarget(server) : `등록되지 않은 서버 (${serverId || '?'})`;
    const cwd = (typeof args.cwd === 'string' && args.cwd.trim()) || server?.defaultCwd || '';
    return {
      needed: true,
      danger: true,
      access: 'remote_exec',
      expires: 'once',
      targets: [
        `서버: ${serverText}`,
        `폴더: ${cwd || '(접속 기본 폴더)'}`,
        `명령: ${command || '?'}`,
      ],
      summary: `원격 서버 명령 실행 (${server?.label ?? (serverId || '?')}): ${command || '?'}`,
    };
  }
  if (toolName === 'scheduler_upsert') {
    const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '새 자동화';
    return {
      needed: true,
      danger: false,
      access: 'operation',
      expires: 'once',
      summary: `개인 자동화 저장: ${name}`,
    };
  }
  if (toolName === 'scheduler_set_state') {
    const action = typeof args.action === 'string' ? args.action : '?';
    const id = typeof args.id === 'string' ? args.id : '?';
    return {
      needed: true,
      danger: action === 'delete',
      access: 'operation',
      expires: 'once',
      summary: `개인 자동화 ${action}: ${id}`,
    };
  }
  if (context?.workspaceRoot) {
    const pathUse = toolPathTargets(toolName, args);
    const allowedRoots = [context.workspaceRoot, ...(context.allowedWriteRoots ?? [])]
      .map((root) => normalizeWorkspacePath(root))
      .filter((root, index, all) => all.indexOf(root) === index);
    const externalTargets = pathUse.paths
      .map((candidate) => normalizeToolPath(candidate, context.workspaceRoot!))
      .filter((target): target is string => Boolean(target))
      .filter((target) => !allowedRoots.some((root) => pathWithinGrant(target, root)));
    if (externalTargets.length > 0 && pathUse.mode === 'write') {
      return {
        needed: true,
        danger: true,
        access: 'external_write',
        targets: externalTargets,
        expires: 'once',
        summary: `워크스페이스 외부 쓰기: ${externalTargets.slice(0, 3).join(', ')}`,
      };
    }
    if (externalTargets.length > 0 && pathUse.mode === 'read') {
      const grants = context.approvedExternalReadRoots ?? new Set<string>();
      const unapproved = externalTargets.filter(
        (target) => ![...grants].some((grant) => pathWithinGrant(target, grant)),
      );
      if (unapproved.length > 0) {
        return {
          needed: true,
          danger: false,
          access: 'external_read',
          targets: unapproved,
          grantRoots: [...new Set(unapproved.map((target) => externalReadGrantRoot(toolName, target)))],
          expires: 'run',
          summary: `워크스페이스 외부 읽기: ${unapproved.slice(0, 3).join(', ')}`,
        };
      }
    }
  }
  const network = networkApprovalNeed(toolName, args, {
    userMessage: context?.userMessage,
    grants: context?.approvedNetworkGrants,
  }, env);
  if (network) {
    return {
      needed: true,
      danger: false,
      access: 'network',
      targets: network.targets,
      grantRoots: network.grantKeys,
      expires: 'run',
      summary: network.summary,
    };
  }
  if (toolName === 'browser_evaluate') {
    return {
      needed: true,
      danger: true,
      access: 'operation',
      expires: 'once',
      summary: '격리 브라우저에서 JavaScript 실행',
    };
  }
  if (toolName === 'workspace_rollback') {
    const id = typeof args.checkpoint_id === 'string' ? args.checkpoint_id : '?';
    return {
      needed: true,
      danger: true,
      summary: `체크포인트 롤백: ${id}`,
    };
  }
  const git = classifyGitToolCall(toolName, args);
  if (git && git.tier !== 'read') {
    // Without confirm=true the tool refuses by itself, so a card would approve nothing.
    if (git.requiresConfirm && args.confirm !== true) return { needed: false, danger: false, summary: '' };
    const severe = git.tier === 'severe';
    return {
      needed: true,
      danger: severe,
      access: 'operation',
      expires: 'once',
      ...(severe ? { fixedSeverity: 'severe' as const } : {}),
      summary: git.summary,
    };
  }
  if (toolName === 'delete_file') {
    const p = typeof args.path === 'string' ? args.path : '?';
    return { needed: true, danger: true, summary: `파일 삭제: ${p}` };
  }
  if (toolName === 'run_terminal') {
    const cmd = typeof args.command === 'string' ? args.command : '?';
    const external = context?.workspaceRoot
      ? externalTerminalPaths(cmd, context.workspaceRoot, delegableExtraRoots(context.allowedWriteRoots)) : [];
    if (!external.length && hitlSafeTerminalEnabled(env) && isSafeVerifyTerminalCommand(cmd)) {
      return { needed: false, danger: false, summary: '' };
    }
    const risk = classifyTerminalCommand(cmd, context?.workspaceRoot ?? '');
    // Always-blocked commands never run, so an approval card would be pointless.
    if (risk.tier === 'blocked') {
      return { needed: false, danger: false, summary: '' };
    }
    const severe = risk.tier === 'severe';
    return {
      needed: true,
      danger: true,
      access: 'operation',
      targets: external.length ? external : undefined,
      expires: 'once',
      ...(severe ? { fixedSeverity: 'severe' as const } : {}),
      summary: severe ? `터미널 실행 (되돌리기 어려움: ${risk.reason}): ${cmd}` : `터미널 실행: ${cmd}`,
    };
  }
  if (toolName === 'write_file') {
    const content = typeof args.content === 'string' ? args.content : '';
    const limit = largeWriteChars(env);
    if (content.length >= limit) {
      const p = typeof args.path === 'string' ? args.path : '?';
      return {
        needed: true,
        danger: false,
        summary: `대용량 파일 쓰기 (${content.length}자≥${limit}): ${p}`,
      };
    }
  }
  if (toolName === 'apply_patch') {
    const raw = JSON.stringify(args);
    const limit = largePatchChars(env);
    if (raw.length >= limit) {
      return { needed: true, danger: false, summary: `대용량 apply_patch (${raw.length}자≥${limit})` };
    }
  }
  // Freeform local plugin install = PC-side code addition → UI Accept when available.
  // Shipped template_id installs remain confirm=true only (no HITL card).
  if (toolName === 'plugin_install') {
    const hitl = pluginInstallNeedsHitl(args);
    if (hitl.needed) return hitl;
  }
  if (toolName === 'plugin_set_enabled') {
    const id = typeof args.id === 'string' ? args.id : '?';
    return {
      needed: true,
      danger: false,
      summary: `플러그인 활성/비활성: ${id}`,
    };
  }
  return { needed: false, danger: false, summary: '', access: 'operation' };
}

export function formatApprovalDenied(
  toolName: string,
  reason: 'user_rejected' | 'timeout' | 'confirm_required' | 'no_approval_channel' | 'human_only',
): string {
  if (reason === 'human_only') {
    return [
      'ERROR: human_only_tool',
      `tool: ${toolName}`,
      'Only the person at the chat UI can approve this tool, and this run has nobody to ask (scheduled or background run).',
      'Do not retry this tool in this run. Tell the user which action needs their approval so they can run it from a chat.',
    ].join('\n');
  }
  if (reason === 'no_approval_channel') {
    return [
      'ERROR: human_approval_required',
      `tool: ${toolName}`,
      'This run has no approval channel (no chat UI Accept/Reject). confirm=true cannot approve it.',
      'Do not retry this tool in this run. Tell the user which action needs approval so they can run it from the chat UI.',
    ].join('\n');
  }
  if (reason === 'confirm_required') {
    return [
      'ERROR: human_approval_required',
      `tool: ${toolName}`,
      'This tool needs user approval. In the chat UI Accept/Reject dialog will appear on stream runs.',
      'If confirm is available, call again with confirm=true only after the user explicitly approved.',
    ].join('\n');
  }
  if (toolName === 'debug_log_read') {
    return [
      'ERROR: reproduction_not_confirmed',
      'The user cancelled the reproduction card or it timed out. Records after the mark are unconfirmed.',
      'Do not open the card again right away. Ask the user in your reply whether they could reproduce it and what happened.',
    ].join('\n');
  }
  return [
    'ERROR: user_rejected_tool',
    `tool: ${toolName}`,
    reason === 'timeout'
      ? 'User did not approve in time. Do not retry the same destructive call unless the user asks.'
      : 'User rejected this tool call. Do not retry unless the user explicitly asks.',
  ].join('\n');
}
