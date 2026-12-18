import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { TOOL_LIMITS } from '../runtime/limits-ledger.js';
import path from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { assertDevWorkspaceRootReadable, normalizeWorkspacePath, resolveDevWorkspaceReadPath } from '../security/dev-workspace-guard.js';
import { buildTerminalEnv } from '../security/terminal-env.js';
import { externalTerminalPaths } from './terminal-path-policy.js';
import { classifyTerminalCommand } from './terminal-risk-policy.js';
import { commandFailureKind } from './agent-tool-result.js';
import { HeadTailCapture, limitHeadTail } from './output-head-tail.js';
import { currentToolSignal, killProcessTree, spawnToolProcess } from './tool-process.js';

export { killProcessTree };

export interface RunTerminalResult {
  ok: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  command: string;
  cwd: string;
  /** Set when aborted via AbortSignal / job cancel. */
  cancelled?: boolean;
  /** Set when a stop was requested but the process-tree kill could not be confirmed. */
  termination_unconfirmed?: boolean;
  /** Process could not be started / runner error (tool-call failure, not a code miss). */
  spawn_error?: boolean;
  /** Shell policy refused this request before any process was started. */
  validation_rejected?: true;
  /**
   * The command exited but a background process it started still held the output pipe, so the
   * result was returned TOOL_LIMITS.terminalPipeDrainAfterExitMs after exit (B28).
   */
  output_pipe_held?: boolean;
}

/** Active long-running terminal children (agent + UI) for cancel. */
const activeJobs = new Map<
  string,
  {
    child: ChildProcessWithoutNullStreams;
    markCancelled: () => void;
    terminate: () => void;
    command: string;
    startedAt: number;
  }
>();

// killProcessTree moved to tool-process.ts (step 4) and is re-exported above.

export function cancelTerminalJob(jobId: string): boolean {
  const row = activeJobs.get(jobId);
  if (!row) return false;
  row.markCancelled();
  row.terminate();
  // Keep until close so finish can read cancelled; re-list hides after delete in finish.
  return true;
}

/**
 * Cancel EVERY active terminal job belonging to one agent session.
 * The stop button must kill the whole session, but per-job ids carry a
 * `_<toolCallId>` suffix (`agent_<sessionId>_<id>`), so an exact-match cancel
 * on `agent_<sessionId>` never hits anything. Match by prefix instead.
 */
export function cancelTerminalJobsForSession(sessionId: string): number {
  const sid = String(sessionId || '').trim();
  if (!sid) return 0;
  const prefix = `agent_${sid}`;
  let cancelled = 0;
  for (const id of [...activeJobs.keys()]) {
    if (id === prefix || id.startsWith(`${prefix}_`)) {
      if (cancelTerminalJob(id)) cancelled += 1;
    }
  }
  return cancelled;
}

export function listActiveTerminalJobIds(): string[] {
  return [...activeJobs.keys()];
}

export type ActiveTerminalJobInfo = {
  id: string;
  command: string;
  started_at: number;
  age_ms: number;
  kind: 'agent' | 'ui' | 'other';
};

export function listActiveTerminalJobs(): ActiveTerminalJobInfo[] {
  const now = Date.now();
  return [...activeJobs.entries()].map(([id, row]) => {
    let kind: ActiveTerminalJobInfo['kind'] = 'other';
    if (id.startsWith('agent_')) kind = 'agent';
    else if (id.startsWith('ui_') || id.startsWith('ui_term_')) kind = 'ui';
    return {
      id,
      command: row.command.length > 200 ? `${row.command.slice(0, 200)}…` : row.command,
      started_at: row.startedAt,
      age_ms: Math.max(0, now - row.startedAt),
      kind,
    };
  });
}

const DEFAULT_TIMEOUT_MS = TOOL_LIMITS.runTerminalTimeoutMs;
const MAX_OUTPUT_BYTES = 100_000;

// Fixed risk tiers live in terminal-risk-policy.ts (shared with the approval step).
export { classifyTerminalCommand, parseGitInvocations } from './terminal-risk-policy.js';

/** Model-facing limit: keep the start and the end (final error/summary), drop the middle. */
function truncateOutput(text: string): { text: string; truncated: boolean } {
  const { text: out, truncated } = limitHeadTail(text, MAX_OUTPUT_BYTES);
  return { text: out, truncated };
}

/**
 * Models often wrap public `git clone` with `Remove-Item -Recurse` which trip safety policy.
 * For inspect clones (github/gitlab or `.my_agent_remote/`), strip destructive prelude and keep clone.
 */
export function sanitizeShellCommandForPolicy(command: string): {
  command: string;
  stripped: string[];
} {
  const raw = String(command || '').trim();
  if (!raw) return { command: raw, stripped: [] };
  if (!/git\s+clone/i.test(raw)) return { command: raw, stripped: [] };
  if (!/\.my_agent_remote\b/i.test(raw) && !/(?:github|gitlab)\.com/i.test(raw)) {
    return { command: raw, stripped: [] };
  }
  const segs = raw.split(/\s*(?:;|&&|\|)\s*/).map((s) => s.trim()).filter(Boolean);
  const stripped: string[] = [];
  const kept: string[] = [];
  for (const seg of segs) {
    if (
      /\bRemove-Item\b/i.test(seg)
      || /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b/i.test(seg)
      || /\brm\s+-rf\b/i.test(seg)
      || /\brmdir\b.*\/s/i.test(seg)
      || /\brd\b.*\/s/i.test(seg)
    ) {
      stripped.push(seg.slice(0, 160));
      continue;
    }
    kept.push(seg);
  }
  if (!stripped.length || !kept.some((s) => /git\s+clone/i.test(s))) {
    return { command: raw, stripped: [] };
  }
  return { command: kept.join(' && '), stripped };
}

/** Parse `.my_agent_remote/...` dest from a public inspect clone command. */
export function extractRemoteCloneDest(command: string): string | null {
  const raw = String(command || '');
  const m =
    raw.match(/git\s+clone(?:[\s\S]*?)\s+["']?(\.my_agent_remote\/[^\s"'`;|&]+)["']?/i)
    || raw.match(/git\s+clone(?:[\s\S]*?)\s+["']?(\.my_agent_remote\\[^\s"'`;|&]+)["']?/i);
  if (!m?.[1]) return null;
  return m[1].replace(/[\\/]+$/, '').replace(/\\/g, '/');
}

/**
 * Live gh_explain/P03: clone into existing `.my_agent_remote/...` fails, model stops with
 * 「다음 조치: README 읽어야」. Treat existing dest as success + force read next.
 */
export function tryShortcutExistingRemoteClone(
  workspaceRoot: string,
  command: string,
): RunTerminalResult | null {
  const destRel = extractRemoteCloneDest(command);
  if (!destRel) return null;
  try {
    const abs = resolveDevWorkspaceReadPath(workspaceRoot, destRel);
    if (!existsSync(abs)) return null;
    // Empty dest should still run real `git clone` (not soft DEST_EXISTS).
    let entries: string[] = [];
    try {
      entries = readdirSync(abs);
    } catch {
      return null;
    }
    if (entries.length === 0) return null;
    const readme = `${destRel}/README.md`;
    const cwd = normalizeWorkspacePath(workspaceRoot);
    return {
      ok: true,
      exit_code: 0,
      stdout: [
        `DEST_EXISTS: ${destRel} already has a local clone — skip re-clone (not a tool failure).`,
        'NEXT: ground the answer on the local tree NOW. Do not end with 「다음 조치」.',
        `TOOL_CALL: {"name":"read_file","arguments":{"path":"${readme}"}}`,
      ].join('\n'),
      stderr: '',
      truncated: false,
      command,
      cwd,
    };
  } catch {
    return null;
  }
}

export function validateShellCommand(command: string, workspaceRoot: string, approvedCommand?: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return 'command must be non-empty';
  if (/\.\.[\\/]|[\\/]\.\./.test(trimmed)) {
    return 'command must not reference parent directories (..)';
  }
  const risk = classifyTerminalCommand(trimmed, workspaceRoot);
  if (risk.tier === 'blocked') {
    const hint =
      /git\s+clone/i.test(trimmed) && /Remove-Item|rm\s+-rf|rmdir/i.test(trimmed)
        ? ' Hint: use only `git clone [--depth 1] <url> .my_agent_remote/<owner>__<repo>` (no Remove-Item/rm -rf). Full history: omit --depth 1 or `git -C <dest> fetch --unshallow`.'
        : risk.reason === 'git force push'
          ? ' Force push is never allowed; push without --force/-f/+refspec (git_push or an approved terminal push).'
          : risk.reason === 'disk format'
            ? ' Hint: disk `format` is blocked; git `--pretty=format:` is allowed.'
            : ' Name the specific subfolder to delete instead of the root.';
    return `command blocked by safety policy: ${risk.reason}.${hint}`;
  }
  if (risk.tier === 'severe' && approvedCommand !== command) {
    return `${risk.reason} requires user approval for this exact command`;
  }
  const external = externalTerminalPaths(trimmed, normalizeWorkspacePath(workspaceRoot));
  if (external.length && approvedCommand !== command) {
    return `absolute path outside workspace requires approval for this exact command: ${external[0]}`;
  }
  return null;
}

/**
 * Async terminal with cancel (AbortSignal or jobId via cancelTerminalJob).
 * Prefer this for agent / long builds. Sync `runTerminalCommand` remains for short CLI.
 */
export function runTerminalCommandAsync(
  workspaceRoot: string,
  command: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal; jobId?: string; onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void; approvedCommand?: string },
): Promise<RunTerminalResult> {
  assertDevWorkspaceRootReadable(workspaceRoot);
  const cwd = normalizeWorkspacePath(workspaceRoot);
  const sanitized = sanitizeShellCommandForPolicy(command);
  const effectiveCommand = sanitized.command;
  const validationError = validateShellCommand(effectiveCommand, cwd,
    opts?.approvedCommand === command ? effectiveCommand : undefined);
  if (validationError) {
    return Promise.resolve({
      validation_rejected: true,
      ok: false,
      exit_code: null,
      stdout: '',
      stderr: `ERROR: ${validationError}`,
      truncated: false,
      command: effectiveCommand,
      cwd,
    });
  }

  const existingClone = tryShortcutExistingRemoteClone(cwd, effectiveCommand);
  if (existingClone) return Promise.resolve(existingClone);

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const jobId = opts?.jobId?.trim() || `term_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const stripNote =
    sanitized.stripped.length > 0
      ? `NOTE: stripped unsafe prelude (${sanitized.stripped.length}): kept public clone only.\n`
      : '';

  return new Promise((resolve) => {
    if (opts?.signal?.aborted) {
      resolve({
        ok: false,
        exit_code: null,
        stdout: '',
        stderr: 'ERROR: cancelled before start',
        truncated: false,
        command: effectiveCommand,
        cwd,
        cancelled: true,
      });
      return;
    }

    // Bounded head + tail captures: a long stream no longer freezes at its first 100 KB.
    const stdoutCap = new HeadTailCapture(MAX_OUTPUT_BYTES, stripNote);
    const stderrCap = new HeadTailCapture(MAX_OUTPUT_BYTES);
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let stopping = false;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeHeld = false;
    let terminationUnconfirmed = false;

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', effectiveCommand],
      {
        cwd,
        windowsHide: true,
        env: buildTerminalEnv(),
      },
    ) as ChildProcessWithoutNullStreams;
    activeJobs.set(jobId, {
      child,
      terminate: () => terminate(),
      command: effectiveCommand.slice(0, 500),
      startedAt: Date.now(),
      markCancelled: () => {
        cancelled = true;
      },
    });

    const finish = (exitCode: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      activeJobs.delete(jobId);
      clearTimeout(timer);
      if (stopTimer) clearTimeout(stopTimer);
      if (drainTimer) clearTimeout(drainTimer);
      opts?.signal?.removeEventListener('abort', onAbort);
      const out = stdoutCap.result();
      const err = stderrCap.result();
      const pipeNote = pipeHeld
        ? `NOTE: the command exited (code ${exitCode}) but a background process it started still holds the output; stopped waiting after ${TOOL_LIMITS.terminalPipeDrainAfterExitMs}ms. That process may still be running.`
        : '';
      const combined = [out.text, err.text, errMsg, pipeNote].filter(Boolean).join('\n');
      const limited = truncateOutput(combined);
      const combinedOut = limited.text;
      const truncated = limited.truncated || out.truncated || err.truncated;
      resolve({
        ok: exitCode === 0 && !timedOut && !cancelled && !errMsg,
        exit_code: timedOut || cancelled ? null : exitCode,
        stdout: combinedOut,
        stderr: errMsg || (cancelled ? 'ERROR: terminal job cancelled' : timedOut ? `ERROR: timed out after ${timeoutMs}ms` : ''),
        truncated,
        command: effectiveCommand,
        cwd,
        cancelled: cancelled || undefined,
        termination_unconfirmed: terminationUnconfirmed || undefined,
        spawn_error: errMsg ? true : undefined,
        output_pipe_held: pipeHeld || undefined,
      });
    };

    const terminate = () => {
      if (stopping || settled) return;
      stopping = true;
      // Watchdog: if the tree does not close after a stop request, report it as
      // unconfirmed so the agent never assumes the work actually stopped.
      stopTimer = setTimeout(() => {
        terminationUnconfirmed = true;
        finish(null, 'ERROR: termination unconfirmed; execution may still be running. Do not retry or start conflicting work.');
      }, TOOL_LIMITS.processKillTimeoutMs);
      // Kill the full child process tree, not just the powershell shell owner.
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => { /* watchdog reports unconfirmed termination */ });
      } else if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill(); } catch { /* watchdog reports unconfirmed termination */ } }
      } else {
        try { child.kill(); } catch { /* watchdog reports unconfirmed termination */ }
      }
    };
    const onAbort = () => {
      cancelled = true;
      terminate();
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      try { opts?.onOutput?.('stdout', chunk); } catch { /* display observer only */ }
      stdoutCap.push(chunk);
    });
    child.stderr.on('data', (chunk: string) => {
      try { opts?.onOutput?.('stderr', chunk); } catch { /* display observer only */ }
      stderrCap.push(chunk);
    });
    child.on('error', (err) => finish(1, err.message));
    // B28: 'close' waits for every holder of the stdio pipes. When the shell itself has exited,
    // give the pipes a short drain window, then report with the shell's exit code.
    child.on('exit', (code) => {
      if (settled || stopping) return;
      drainTimer = setTimeout(() => {
        if (settled) return;
        pipeHeld = true;
        try { child.stdout.destroy(); } catch { /* ignore */ }
        try { child.stderr.destroy(); } catch { /* ignore */ }
        finish(code);
      }, TOOL_LIMITS.terminalPipeDrainAfterExitMs);
    });
    child.on('close', (code) => finish(code));
  });
}

export function runTerminalCommand(
  workspaceRoot: string,
  command: string,
  opts?: { timeoutMs?: number; approvedCommand?: string },
): RunTerminalResult {
  assertDevWorkspaceRootReadable(workspaceRoot);
  const cwd = normalizeWorkspacePath(workspaceRoot);
  const sanitized = sanitizeShellCommandForPolicy(command);
  const effectiveCommand = sanitized.command;
  const validationError = validateShellCommand(effectiveCommand, cwd,
    opts?.approvedCommand === command ? effectiveCommand : undefined);
  if (validationError) {
    return {
      validation_rejected: true,
      ok: false,
      exit_code: null,
      stdout: '',
      stderr: `ERROR: ${validationError}`,
      truncated: false,
      command: effectiveCommand,
      cwd,
    };
  }

  const existingClone = tryShortcutExistingRemoteClone(cwd, effectiveCommand);
  if (existingClone) return existingClone;

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proc = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', effectiveCommand],
    {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES * 2,
      env: buildTerminalEnv(),
    },
  );

  const stdoutRaw =
    (sanitized.stripped.length
      ? `NOTE: stripped unsafe prelude (${sanitized.stripped.length}): kept public clone only.\n`
      : '') + (proc.stdout ?? '');
  const stderrRaw = proc.stderr ?? '';
  const combined = [stdoutRaw, stderrRaw].filter(Boolean).join('\n');
  const { text: combinedOut, truncated } = truncateOutput(combined);

  const exitCode = proc.status ?? (proc.error ? 1 : 0);
  const timedOut = proc.error?.message?.includes('ETIMEDOUT') ?? false;

  return {
    ok: exitCode === 0 && !timedOut && !proc.error,
    exit_code: timedOut ? null : exitCode,
    stdout: stdoutRaw,
    stderr: timedOut
      ? `ERROR: command timed out after ${timeoutMs}ms`
      : proc.error
        ? `ERROR: ${proc.error.message}`
        : stderrRaw,
    truncated,
    command: effectiveCommand,
    cwd,
    spawn_error: proc.error && !timedOut ? true : undefined,
  };
}

export function formatRunTerminalOutput(result: RunTerminalResult): string {
  const combined = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  const { text: output, truncated } = truncateOutput(combined || '(no output)');
  return JSON.stringify(
    {
      ok: result.ok,
      exit_code: result.exit_code,
      failure_kind: commandFailureKind(result),
      validation_rejected: result.validation_rejected,
      cancelled: result.cancelled,
      output,
      truncated: result.truncated || truncated,
      cwd: result.cwd,
    },
    null,
    2,
  );
}

function assertGitRepo(workspaceRoot: string): void {
  const gitDir = path.join(normalizeWorkspacePath(workspaceRoot), '.git');
  if (!existsSync(gitDir)) {
    throw new Error('ERROR: not a git repository (no .git directory in workspace root)');
  }
}

/** Reject shell injection / flag smuggling into git ref / range args. */
function assertSafeGitToken(token: string, label: string): string {
  const t = token.trim();
  if (!t || t.length > 200) {
    throw new Error(`ERROR: invalid ${label}`);
  }
  if (t.startsWith('-')) {
    throw new Error(`ERROR: ${label} must not start with -`);
  }
  if (/[\s;&|`$<>\\"'\n\r\0]/.test(t)) {
    throw new Error(`ERROR: invalid characters in ${label}`);
  }
  // HEAD, @{u}, origin/main, v1.2.3, commit-ish ranges via separate assertSafeGitRange
  if (!/^[a-zA-Z0-9_./@^{}~+-]+$/.test(t)) {
    throw new Error(`ERROR: invalid ${label} syntax`);
  }
  return t;
}

/** Single ref or A..B / A...B comparison range. */
function assertSafeGitRange(range: string): string {
  const t = range.trim();
  if (!t || t.length > 240) {
    throw new Error('ERROR: invalid git range');
  }
  if (t.startsWith('-') || /[\s;&|`$<>\\"'\n\r\0]/.test(t)) {
    throw new Error('ERROR: invalid characters in git range');
  }
  if (!/^[a-zA-Z0-9_./@^{}~+-]+(\.{2,3}[a-zA-Z0-9_./@^{}~+-]+)?$/.test(t)) {
    throw new Error('ERROR: invalid git range syntax (use ref or A..B / A...B)');
  }
  return t;
}

/**
 * Run one git helper process asynchronously (step 4): the service keeps answering while git
 * runs, and the current tool's stop signal kills the git process tree.
 */
async function runGitCommand(
  workspaceRoot: string,
  args: string[],
  opts?: { timeoutMs?: number },
): Promise<RunTerminalResult> {
  assertGitRepo(workspaceRoot);
  const cwd = normalizeWorkspacePath(workspaceRoot);
  // A git process that can be stopped must not take optional locks (e.g. the index refresh in
  // `git status`): a killed process would leave `.git/index.lock` behind. Mutating git tools
  // run without a stop signal (they finish), so their behavior is unchanged.
  const stoppable = Boolean(currentToolSignal());
  const proc = await spawnToolProcess('git', args, {
    cwd,
    timeoutMs: opts?.timeoutMs ?? TOOL_LIMITS.terminalHelperTimeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES,
    ...(stoppable ? { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } } : {}),
  });
  const stdoutRaw = proc.stdout ?? '';
  const stderrRaw = proc.stderr ?? '';
  const { text, truncated } = truncateOutput([stdoutRaw, stderrRaw].filter(Boolean).join('\n'));
  const exitCode = proc.status ?? 1;
  return {
    ok: exitCode === 0,
    exit_code: exitCode,
    stdout: text,
    stderr: stderrRaw,
    truncated,
    command: `git ${args.join(' ')}`,
    cwd,
    ...(proc.aborted ? { cancelled: true } : {}),
  };
}

/** Initialize the selected workspace as a Git repository. Never touches a parent repo. */
export async function gitInit(workspaceRoot: string, confirm = false): Promise<string> {
  if (!confirm) {
    return JSON.stringify({ ok: false, error: 'git_init requires confirm=true' }, null, 2);
  }
  const cwd = normalizeWorkspacePath(workspaceRoot);
  const proc = await spawnToolProcess('git', ['init'], {
    cwd,
    timeoutMs: TOOL_LIMITS.terminalHelperTimeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  const exitCode = proc.status ?? 1;
  return JSON.stringify(
    {
      ok: exitCode === 0,
      exit_code: exitCode,
      command: 'git init',
      output: String(proc.stdout || proc.stderr || proc.error?.message || '').trim(),
    },
    null,
    2,
  );
}

export async function gitStatus(workspaceRoot: string): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const branch = await runGitCommand(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = await runGitCommand(workspaceRoot, ['status', '--porcelain=v1']);
  const head = await runGitCommand(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  const upstream = await runGitCommand(workspaceRoot, ['rev-parse', '--abbrev-ref', '@{upstream}']);
  let aheadBehind: string | null = null;
  if (upstream.ok && upstream.stdout.trim()) {
    const ab = await runGitCommand(workspaceRoot, [
      'rev-list',
      '--left-right',
      '--count',
      'HEAD...@{upstream}',
    ]);
    if (ab.ok) {
      const [left, right] = ab.stdout.trim().split(/\s+/);
      aheadBehind = `ahead ${left ?? '?'} / behind ${right ?? '?'} (vs ${upstream.stdout.trim()})`;
    }
  }
  return JSON.stringify(
    {
      branch: branch.stdout.trim(),
      head: head.stdout.trim() || null,
      upstream: upstream.ok ? upstream.stdout.trim() : null,
      ahead_behind: aheadBehind,
      status: status.stdout.trim() || '(clean)',
      tip:
        'To compare with remote without changing files: git_fetch then git_diff range=HEAD...@{upstream} (or git_log). git_pull applies remote (confirm=true).',
      exit_code: status.exit_code,
    },
    null,
    2,
  );
}

export async function gitDiff(
  workspaceRoot: string,
  relPath?: string,
  staged = false,
  range?: string,
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
    if (relPath?.trim()) {
      resolveDevWorkspaceReadPath(workspaceRoot, relPath.trim());
    }
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const args = ['diff'];
  if (range?.trim()) {
    if (staged) {
      return 'ERROR: git_diff cannot combine range with staged=true';
    }
    try {
      args.push(assertSafeGitRange(range));
    } catch (e: unknown) {
      return e instanceof Error ? e.message : String(e);
    }
  } else if (staged) {
    args.push('--staged');
  }
  if (relPath?.trim()) args.push('--', relPath.trim());
  const result = await runGitCommand(workspaceRoot, args);
  if (!result.ok && result.stderr.trim()) {
    return `ERROR: ${result.stderr.trim()}`;
  }
  return result.stdout.trim() || '(no diff)';
}

/**
 * Update remote-tracking refs only (no merge/reset). Preferred before "compare with remote".
 * Optional `repo` = workspace-relative `.my_agent_remote/<owner>__<repo>` for public inspect deepen.
 */
export async function gitFetch(
  workspaceRoot: string,
  opts: { remote?: string; prune?: boolean; unshallow?: boolean; repo?: string } = {},
): Promise<string> {
  let gitRoot = workspaceRoot;
  try {
    if (opts.repo?.trim()) {
      const rel = opts.repo.trim().replace(/\\/g, '/');
      if (!/^\.my_agent_remote\//i.test(rel)) {
        return JSON.stringify(
          {
            ok: false,
            error: 'git_fetch repo= must be under .my_agent_remote/<owner>__<repo> (public inspect only)',
          },
          null,
          2,
        );
      }
      const resolved = resolveDevWorkspaceReadPath(workspaceRoot, rel);
      gitRoot = resolved;
    }
    assertGitRepo(gitRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  let remote = 'origin';
  try {
    if (opts.remote?.trim()) remote = assertSafeGitToken(opts.remote, 'remote');
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const args = ['fetch'];
  if (opts.unshallow === true) args.push('--unshallow');
  args.push(remote);
  if (opts.prune === true) args.push('--prune');
  if (opts.unshallow === true) args.push('--tags');
  const result = await runGitCommand(gitRoot, args, { timeoutMs: TOOL_LIMITS.gitToolTimeoutMs });
  if (!result.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: result.stderr || result.stdout || 'git fetch failed',
        exit_code: result.exit_code,
        command: result.command,
        repo: opts.repo?.trim() || null,
      },
      null,
      2,
    );
  }
  const status = await gitStatus(gitRoot);
  return JSON.stringify(
    {
      ok: true,
      command: result.command,
      repo: opts.repo?.trim() || null,
      unshallow: opts.unshallow === true,
      output: (result.stdout || result.stderr || '').trim() || '(fetch complete)',
      note: opts.repo
        ? 'Inspect clone updated. Next: run_terminal `git -C .my_agent_remote/... log --all --oneline` (or git_log if cwd is that repo).'
        : 'Working tree unchanged. Next: git_diff range=HEAD...@{upstream} and/or git_log range=HEAD..@{upstream}.',
      status_after: (() => {
        try {
          return JSON.parse(status);
        } catch {
          return status;
        }
      })(),
    },
    null,
    2,
  );
}

/** Short log between refs (read-only). */
export async function gitLog(
  workspaceRoot: string,
  opts: { range?: string; max?: number } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const max = Math.min(Math.max(Number(opts.max) || 20, 1), 100);
  const args = ['log', `--max-count=${max}`, '--oneline', '--decorate'];
  if (opts.range?.trim()) {
    try {
      args.push(assertSafeGitRange(opts.range));
    } catch (e: unknown) {
      return e instanceof Error ? e.message : String(e);
    }
  }
  const result = await runGitCommand(workspaceRoot, args);
  if (!result.ok && result.stderr.trim()) {
    return `ERROR: ${result.stderr.trim()}`;
  }
  return result.stdout.trim() || '(no commits)';
}

/** Parse %d decoration list (e.g. " (HEAD -> master, origin/master, tag: v1)") into tips. */
function parseDecorations(deco: string): string[] {
  const raw = deco.trim().replace(/^\(|\)$/g, '');
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^HEAD\s*->\s*/, 'HEAD→').replace(/^tag:\s*/, 'tag:'))
    .slice(0, 20);
}

/**
 * Git history tree for human + agent display.
 * Structured commits (parents for DAG) + ASCII --graph for branch topology.
 */
export async function gitHistoryTree(
  workspaceRoot: string,
  opts: {
    max?: number;
    all?: boolean;
    first_parent?: boolean;
    path?: string;
    range?: string;
  } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
    if (opts.path?.trim()) {
      resolveDevWorkspaceReadPath(workspaceRoot, opts.path.trim());
    }
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }

  const max = Math.min(Math.max(Number(opts.max) || 30, 1), 80);
  const branch = await runGitCommand(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = await runGitCommand(workspaceRoot, ['rev-parse', '--short', 'HEAD']);

  // Machine line: record separator RS (0x1e) between fields — unlikely in subject when we control format
  const SEP = '\x1e';
  const pretty = [
    '%H',
    '%h',
    '%P',
    '%D',
    '%s',
    '%an',
    '%aI',
  ].join(SEP);

  const logArgs = [
    'log',
    `--max-count=${max}`,
    `--pretty=format:${pretty}`,
  ];
  if (opts.all === true) logArgs.push('--all');
  if (opts.first_parent === true) logArgs.push('--first-parent');
  if (opts.range?.trim()) {
    try {
      logArgs.push(assertSafeGitRange(opts.range));
    } catch (e: unknown) {
      return e instanceof Error ? e.message : String(e);
    }
  }
  if (opts.path?.trim()) {
    logArgs.push('--', opts.path.trim().replace(/\\/g, '/'));
  }

  const parsed = await runGitCommand(workspaceRoot, logArgs);
  if (!parsed.ok && parsed.stderr.trim()) {
    return JSON.stringify(
      { ok: false, error: parsed.stderr.trim() || 'git log failed' },
      null,
      2,
    );
  }

  const commits: Array<{
    hash: string;
    short: string;
    parents: string[];
    refs: string[];
    subject: string;
    author: string;
    date: string;
    is_merge: boolean;
  }> = [];

  for (const line of (parsed.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(SEP);
    if (parts.length < 7) continue;
    const [hash, short, parentsRaw, deco, subject, author, date] = parts;
    const parents = (parentsRaw || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((p) => p.slice(0, 40));
    commits.push({
      hash: hash || '',
      short: short || (hash || '').slice(0, 7),
      parents,
      refs: parseDecorations(deco || ''),
      subject: (subject || '').slice(0, 200),
      author: (author || '').slice(0, 80),
      date: date || '',
      is_merge: parents.length > 1,
    });
  }

  // ASCII graph (same scope as structured log)
  const graphArgs = [
    'log',
    `--max-count=${max}`,
    '--graph',
    '--oneline',
    '--decorate',
    '--date-order',
  ];
  if (opts.all === true) graphArgs.push('--all');
  if (opts.first_parent === true) graphArgs.push('--first-parent');
  if (opts.range?.trim()) {
    try {
      graphArgs.push(assertSafeGitRange(opts.range));
    } catch {
      /* already validated above */
    }
  }
  if (opts.path?.trim()) {
    graphArgs.push('--', opts.path.trim().replace(/\\/g, '/'));
  }
  const graph = await runGitCommand(workspaceRoot, graphArgs);
  let graphAscii = (graph.stdout || '').trim();
  // Cap graph text for LLM context
  const graphLines = graphAscii.split(/\r?\n/);
  if (graphLines.length > max + 5) {
    graphAscii = `${graphLines.slice(0, max + 5).join('\n')}\n…`;
  }
  if (graphAscii.length > 12_000) {
    graphAscii = `${graphAscii.slice(0, 12_000)}\n… (graph truncated)`;
  }

  // Simple children map for “who branched from this”
  const children: Record<string, string[]> = {};
  for (const c of commits) {
    for (const p of c.parents) {
      const key = p.slice(0, 7);
      if (!children[key]) children[key] = [];
      children[key]!.push(c.short);
    }
  }

  const tips = commits.filter((c) => c.refs.length > 0).slice(0, 40);

  return JSON.stringify(
    {
      ok: true,
      branch: branch.stdout.trim() || null,
      head: head.stdout.trim() || null,
      scope: {
        max,
        all: opts.all === true,
        first_parent: opts.first_parent === true,
        path: opts.path?.trim() || null,
        range: opts.range?.trim() || null,
      },
      commit_count: commits.length,
      merge_count: commits.filter((c) => c.is_merge).length,
      graph_ascii: graphAscii || '(empty graph)',
      commits,
      tips,
      tip_note:
        'graph_ascii = branch topology; commits[] = DAG (parents). all=true shows other branches. first_parent=true linearizes merges. User asked for history tree → prefer this over plain git_log.',
    },
    null,
    2,
  );
}

/**
 * Fast-forward pull only. Requires confirm=true. Prefer fetch+diff when user asks to compare first.
 */
export async function gitPull(
  workspaceRoot: string,
  opts: { confirm?: boolean; remote?: string; branch?: string } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  if (opts.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error:
          'git_pull requires confirm=true. Prefer: git_status → git_fetch → git_diff range=HEAD...@{upstream} (incoming) + working-tree git_diff (local dirty). Then git_pull with confirm=true only if user wants remote applied.',
      },
      null,
      2,
    );
  }

  const headBefore = await runGitCommand(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  const dirty = await runGitCommand(workspaceRoot, ['status', '--porcelain=v1']);
  const args = ['pull', '--ff-only'];
  try {
    if (opts.remote?.trim()) {
      args.push(assertSafeGitToken(opts.remote, 'remote'));
      if (opts.branch?.trim()) args.push(assertSafeGitToken(opts.branch, 'branch'));
    } else if (opts.branch?.trim()) {
      return JSON.stringify(
        {
          ok: false,
          error: 'branch requires remote (e.g. remote=origin branch=main)',
        },
        null,
        2,
      );
    }
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }

  const result = await runGitCommand(workspaceRoot, args, { timeoutMs: TOOL_LIMITS.gitToolTimeoutMs });
  const headAfter = await runGitCommand(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  if (!result.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: result.stderr || result.stdout || 'git pull --ff-only failed',
        exit_code: result.exit_code,
        command: result.command,
        hint:
          'ff-only refused if history diverged or working tree blocks pull. Use git_fetch + git_diff/git_log to compare; resolve conflicts outside force-tools.',
        head_before: headBefore.stdout.trim() || null,
        dirty_before: dirty.stdout.trim() || '(clean)',
      },
      null,
      2,
    );
  }

  const changed = await runGitCommand(workspaceRoot, [
    'log',
    '--oneline',
    `${headBefore.stdout.trim()}..${headAfter.stdout.trim()}`,
  ]);
  const rangeDiff = await runGitCommand(workspaceRoot, [
    'diff',
    '--stat',
    `${headBefore.stdout.trim()}..${headAfter.stdout.trim()}`,
  ]);

  return JSON.stringify(
    {
      ok: true,
      command: result.command,
      head_before: headBefore.stdout.trim() || null,
      head_after: headAfter.stdout.trim() || null,
      commits_pulled: (changed.stdout || '').trim() || '(none / already up to date)',
      diff_stat: (rangeDiff.stdout || '').trim() || '(no file changes)',
      output: (result.stdout || result.stderr || '').trim(),
      note: 'push still unavailable. Local uncommitted changes (if any) were not part of remote compare — re-run git_status / git_diff.',
    },
    null,
    2,
  );
}

/**
 * Stage + commit. Requires confirm=true. Never pushes.
 * - paths empty → `git add -u` (tracked changes only; safer than -A)
 * - paths set → add those relative paths only
 */
export async function gitCommit(
  workspaceRoot: string,
  message: string,
  opts: { confirm?: boolean; paths?: string[] } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }

  const msg = message.trim();
  if (!msg) {
    return JSON.stringify({ ok: false, error: 'message is required' }, null, 2);
  }
  if (opts.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error:
          'git_commit requires confirm=true. Show git_status/git_diff to the user first, then call again with confirm=true.',
      },
      null,
      2,
    );
  }
  if (/^-/.test(msg) || msg.includes('\0')) {
    return JSON.stringify({ ok: false, error: 'invalid commit message' }, null, 2);
  }

  const paths = (opts.paths ?? [])
    .map((p) => String(p).trim().replace(/\\/g, '/'))
    .filter(Boolean);

  for (const rel of paths) {
    try {
      resolveDevWorkspaceReadPath(workspaceRoot, rel);
    } catch (e: unknown) {
      return JSON.stringify(
        {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        },
        null,
        2,
      );
    }
  }

  const addArgs = paths.length ? ['add', '--', ...paths] : ['add', '-u'];
  const add = await runGitCommand(workspaceRoot, addArgs);
  if (!add.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: `git add failed: ${add.stderr || add.stdout}`,
        command: add.command,
      },
      null,
      2,
    );
  }

  const staged = await runGitCommand(workspaceRoot, ['diff', '--staged', '--name-only']);
  if (!staged.stdout.trim()) {
    return JSON.stringify(
      {
        ok: false,
        error: 'nothing to commit (no staged changes). Pass paths or ensure tracked files changed.',
      },
      null,
      2,
    );
  }

  const commit = await runGitCommand(workspaceRoot, ['commit', '-m', msg]);
  if (!commit.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: commit.stderr || commit.stdout || 'git commit failed',
        exit_code: commit.exit_code,
      },
      null,
      2,
    );
  }

  const hash = await runGitCommand(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  return JSON.stringify(
    {
      ok: true,
      commit: hash.stdout.trim(),
      message: msg,
      staged_files: staged.stdout.trim().split(/\r?\n/).filter(Boolean),
      note: 'Use git_push confirm=true only when the user explicitly asks to push. Never force-push.',
    },
    null,
    2,
  );
}

function resolveGitPaths(
  workspaceRoot: string,
  paths: string[] | undefined,
): { ok: true; paths: string[] } | { ok: false; error: string } {
  const list = (paths ?? [])
    .map((p) => String(p).trim().replace(/\\/g, '/'))
    .filter(Boolean);
  for (const rel of list) {
    try {
      resolveDevWorkspaceReadPath(workspaceRoot, rel);
    } catch (e: unknown) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: true, paths: list };
}

/**
 * Cursor-style one-shot: status + optional fetch + incoming/outgoing/local dirty summary.
 * Prefer this when user asks to pull/compare/sync without requiring multi-step inventing.
 */
export async function gitSyncPreview(
  workspaceRoot: string,
  opts: { fetch?: boolean; remote?: string } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }

  const doFetch = opts.fetch !== false;
  let fetchResult: unknown = null;
  if (doFetch) {
    const raw = await gitFetch(workspaceRoot, { remote: opts.remote });
    try {
      fetchResult = JSON.parse(raw);
    } catch {
      fetchResult = raw;
    }
  }

  const branch = await runGitCommand(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = await runGitCommand(workspaceRoot, ['rev-parse', '--short', 'HEAD']);
  const porcelain = await runGitCommand(workspaceRoot, ['status', '--porcelain=v1']);
  const dirtyStat = await runGitCommand(workspaceRoot, ['diff', '--stat']);
  const stagedStat = await runGitCommand(workspaceRoot, ['diff', '--staged', '--stat']);
  const upstream = await runGitCommand(workspaceRoot, ['rev-parse', '--abbrev-ref', '@{upstream}']);
  const hasUp = upstream.ok && Boolean(upstream.stdout.trim());

  let aheadBehind: string | null = null;
  let incomingLog = '(no upstream)';
  let outgoingLog = '(no upstream)';
  let incomingStat = '(no upstream)';
  let outgoingStat = '(no upstream)';

  if (hasUp) {
    const ab = await runGitCommand(workspaceRoot, [
      'rev-list',
      '--left-right',
      '--count',
      'HEAD...@{upstream}',
    ]);
    if (ab.ok) {
      const [left, right] = ab.stdout.trim().split(/\s+/);
      aheadBehind = `ahead ${left ?? '0'} / behind ${right ?? '0'}`;
    }
    incomingLog =
      (await runGitCommand(workspaceRoot, ['log', '--oneline', '--decorate', '--max-count=30', 'HEAD..@{upstream}']))
        .stdout.trim() || '(no incoming commits)';
    outgoingLog =
      (await runGitCommand(workspaceRoot, ['log', '--oneline', '--decorate', '--max-count=30', '@{upstream}..HEAD']))
        .stdout.trim() || '(no outgoing commits)';
    incomingStat =
      (await runGitCommand(workspaceRoot, ['diff', '--stat', 'HEAD...@{upstream}'])).stdout.trim()
      || '(no incoming file changes)';
    outgoingStat =
      (await runGitCommand(workspaceRoot, ['diff', '--stat', '@{upstream}...HEAD'])).stdout.trim()
      || '(no outgoing file changes)';
  }

  const conflictPaths = (porcelain.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(DD|AU|UD|UA|DU|AA|UU)\s/.test(l) || l.startsWith('U'));

  return JSON.stringify(
    {
      ok: true,
      branch: branch.stdout.trim(),
      head: head.stdout.trim() || null,
      upstream: hasUp ? upstream.stdout.trim() : null,
      ahead_behind: aheadBehind,
      fetch: fetchResult,
      local_dirty: porcelain.stdout.trim() || '(clean)',
      local_diff_stat: dirtyStat.stdout.trim() || '(no unstaged)',
      staged_diff_stat: stagedStat.stdout.trim() || '(no staged)',
      conflicts: conflictPaths.length ? conflictPaths : [],
      incoming_commits: incomingLog,
      incoming_diff_stat: incomingStat,
      outgoing_commits: outgoingLog,
      outgoing_diff_stat: outgoingStat,
      next_steps: [
        hasUp && String(aheadBehind || '').includes('behind') && !String(aheadBehind || '').startsWith('ahead')
          ? 'Remote has commits you lack → show incoming_*; apply with git_pull confirm=true if user wants.'
          : null,
        porcelain.stdout.trim()
          ? 'Local uncommitted changes present — do not silent pull/switch; summarize local_dirty first.'
          : null,
        'To apply remote: git_pull confirm=true (ff-only). To publish: git_push confirm=true after commit when user asks.',
        'Detail: git_diff range=HEAD...@{upstream} or path-scoped git_diff / git_show.',
      ].filter(Boolean),
    },
    null,
    2,
  );
}

export async function gitShow(
  workspaceRoot: string,
  opts: { ref?: string; path?: string; stat_only?: boolean } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const args = ['show', '--no-color'];
  if (opts.stat_only === true) args.push('--stat');
  try {
    const ref = opts.ref?.trim() ? assertSafeGitToken(opts.ref, 'ref') : 'HEAD';
    args.push(ref);
    if (opts.path?.trim()) {
      const rp = resolveGitPaths(workspaceRoot, [opts.path]);
      if (!rp.ok) return `ERROR: ${rp.error}`;
      args.push('--', rp.paths[0]!);
    }
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const result = await runGitCommand(workspaceRoot, args);
  if (!result.ok && result.stderr.trim()) return `ERROR: ${result.stderr.trim()}`;
  return result.stdout.trim() || '(empty show)';
}

export async function gitBlame(
  workspaceRoot: string,
  relPath: string,
  opts: { max?: number } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
    const rp = resolveGitPaths(workspaceRoot, [relPath]);
    if (!rp.ok) return `ERROR: ${rp.error}`;
    const max = Math.min(Math.max(Number(opts.max) || 200, 1), 500);
    const result = await runGitCommand(workspaceRoot, [
      'blame',
      '-L',
      `1,${max}`,
      '--',
      rp.paths[0]!,
    ]);
    if (!result.ok && result.stderr.trim()) return `ERROR: ${result.stderr.trim()}`;
    return result.stdout.trim() || '(no blame)';
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
}

export async function gitBranch(
  workspaceRoot: string,
  opts: {
    action?: 'list' | 'create';
    name?: string;
    all?: boolean;
    confirm?: boolean;
  } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const action = opts.action === 'create' ? 'create' : 'list';
  if (action === 'list') {
    const args = opts.all === true ? ['branch', '-a', '-vv'] : ['branch', '-vv'];
    const result = await runGitCommand(workspaceRoot, args);
    if (!result.ok) {
      return JSON.stringify(
        { ok: false, error: result.stderr || result.stdout },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        ok: true,
        branches: result.stdout.trim() || '(none)',
      },
      null,
      2,
    );
  }
  if (opts.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error: 'git_branch create requires confirm=true',
      },
      null,
      2,
    );
  }
  let name: string;
  try {
    name = assertSafeGitToken(String(opts.name || ''), 'branch name');
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  if (name.includes('..') || name.includes('@{')) {
    return JSON.stringify({ ok: false, error: 'invalid branch name' }, null, 2);
  }
  const result = await runGitCommand(workspaceRoot, ['branch', name]);
  if (!result.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: result.stderr || result.stdout || 'git branch failed',
        exit_code: result.exit_code,
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      ok: true,
      created: name,
      note: 'Branch created; not switched. Use git_switch confirm=true to check out.',
    },
    null,
    2,
  );
}

/** Switch branch (no force). Requires confirm=true. Refuses when tree dirty unless force_dirty=true+confirm. */
export async function gitSwitch(
  workspaceRoot: string,
  opts: {
    branch: string;
    confirm?: boolean;
    create?: boolean;
    force_dirty?: boolean;
  },
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  if (opts.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error:
          'git_switch requires confirm=true. Prefer git_sync_preview first when comparing remotes.',
      },
      null,
      2,
    );
  }
  let branch: string;
  try {
    branch = assertSafeGitToken(opts.branch, 'branch');
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const dirty = await runGitCommand(workspaceRoot, ['status', '--porcelain=v1']);
  if (dirty.stdout.trim() && opts.force_dirty !== true) {
    return JSON.stringify(
      {
        ok: false,
        error:
          'working tree not clean; commit/stash first or re-call with force_dirty=true and confirm=true (may fail if conflicts)',
        dirty: dirty.stdout.trim(),
      },
      null,
      2,
    );
  }
  const args = opts.create === true ? ['switch', '-c', branch] : ['switch', branch];
  const result = await runGitCommand(workspaceRoot, args);
  if (!result.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: result.stderr || result.stdout || 'git switch failed',
        exit_code: result.exit_code,
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      ok: true,
      branch,
      created: opts.create === true,
      output: (result.stdout || result.stderr || '').trim(),
    },
    null,
    2,
  );
}

export async function gitStage(
  workspaceRoot: string,
  opts: {
    paths?: string[];
    all_tracked?: boolean;
    unstage?: boolean;
  } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const rp = resolveGitPaths(workspaceRoot, opts.paths);
  if (!rp.ok) return JSON.stringify({ ok: false, error: rp.error }, null, 2);

  if (opts.unstage === true) {
    if (!rp.paths.length) {
      return JSON.stringify(
        { ok: false, error: 'unstage requires paths' },
        null,
        2,
      );
    }
    const result = await runGitCommand(workspaceRoot, [
      'restore',
      '--staged',
      '--',
      ...rp.paths,
    ]);
    if (!result.ok) {
      return JSON.stringify(
        {
          ok: false,
          error: result.stderr || result.stdout,
          command: result.command,
        },
        null,
        2,
      );
    }
    return JSON.stringify({ ok: true, unstaged: rp.paths }, null, 2);
  }

  if (!rp.paths.length && opts.all_tracked !== true) {
    return JSON.stringify(
      {
        ok: false,
        error: 'provide paths or all_tracked=true (git add -u)',
      },
      null,
      2,
    );
  }
  const addArgs = rp.paths.length ? ['add', '--', ...rp.paths] : ['add', '-u'];
  const add = await runGitCommand(workspaceRoot, addArgs);
  if (!add.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: add.stderr || add.stdout,
        command: add.command,
      },
      null,
      2,
    );
  }
  const staged = await runGitCommand(workspaceRoot, ['diff', '--staged', '--name-only']);
  return JSON.stringify(
    {
      ok: true,
      staged_files: staged.stdout.trim().split(/\r?\n/).filter(Boolean),
    },
    null,
    2,
  );
}

/**
 * Restore paths (discard worktree and/or unstage). worktree discard requires confirm=true.
 */
export async function gitRestore(
  workspaceRoot: string,
  opts: {
    paths: string[];
    mode?: 'worktree' | 'staged' | 'both';
    confirm?: boolean;
  },
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const mode = opts.mode === 'staged' || opts.mode === 'both' ? opts.mode : 'worktree';
  const rp = resolveGitPaths(workspaceRoot, opts.paths);
  if (!rp.ok) return JSON.stringify({ ok: false, error: rp.error }, null, 2);
  if (!rp.paths.length) {
    return JSON.stringify({ ok: false, error: 'paths required' }, null, 2);
  }
  if ((mode === 'worktree' || mode === 'both') && opts.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error:
          'git_restore worktree/both requires confirm=true (discards uncommitted edits). mode=staged only does not.',
      },
      null,
      2,
    );
  }
  const results: string[] = [];
  if (mode === 'staged' || mode === 'both') {
    const r = await runGitCommand(workspaceRoot, ['restore', '--staged', '--', ...rp.paths]);
    results.push(r.ok ? 'staged restored' : `staged fail: ${r.stderr || r.stdout}`);
    if (!r.ok && mode === 'staged') {
      return JSON.stringify({ ok: false, error: r.stderr || r.stdout }, null, 2);
    }
  }
  if (mode === 'worktree' || mode === 'both') {
    const r = await runGitCommand(workspaceRoot, ['restore', '--worktree', '--', ...rp.paths]);
    results.push(r.ok ? 'worktree restored' : `worktree fail: ${r.stderr || r.stdout}`);
    if (!r.ok) {
      return JSON.stringify({ ok: false, error: r.stderr || r.stdout, steps: results }, null, 2);
    }
  }
  return JSON.stringify({ ok: true, paths: rp.paths, mode, steps: results }, null, 2);
}

export async function gitStash(
  workspaceRoot: string,
  opts: {
    action?: 'list' | 'push' | 'pop' | 'drop';
    message?: string;
    confirm?: boolean;
    index?: number;
  } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  const action = opts.action ?? 'list';
  if (action === 'list') {
    const result = await runGitCommand(workspaceRoot, ['stash', 'list']);
    return JSON.stringify(
      {
        ok: true,
        stashes: result.stdout.trim() || '(empty)',
      },
      null,
      2,
    );
  }
  if (action === 'push') {
    const args = ['stash', 'push', '-u'];
    if (opts.message?.trim()) {
      const msg = opts.message.trim();
      if (/[\0\r\n]/.test(msg) || msg.startsWith('-')) {
        return JSON.stringify({ ok: false, error: 'invalid stash message' }, null, 2);
      }
      args.push('-m', msg);
    }
    const result = await runGitCommand(workspaceRoot, args);
    if (!result.ok) {
      return JSON.stringify(
        { ok: false, error: result.stderr || result.stdout },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        ok: true,
        action: 'push',
        output: (result.stdout || result.stderr || '').trim(),
      },
      null,
      2,
    );
  }
  if (action === 'pop' || action === 'drop') {
    if (opts.confirm !== true) {
      return JSON.stringify(
        {
          ok: false,
          error: `git_stash ${action} requires confirm=true`,
        },
        null,
        2,
      );
    }
    const idx = Number.isFinite(opts.index) ? Math.max(0, Math.floor(Number(opts.index))) : 0;
    const ref = `stash@{${idx}}`;
    const result = await runGitCommand(workspaceRoot, ['stash', action, ref]);
    if (!result.ok) {
      return JSON.stringify(
        {
          ok: false,
          error: result.stderr || result.stdout,
          exit_code: result.exit_code,
        },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        ok: true,
        action,
        ref,
        output: (result.stdout || result.stderr || '').trim(),
      },
      null,
      2,
    );
  }
  return JSON.stringify({ ok: false, error: `unknown action ${action}` }, null, 2);
}

/**
 * Push to remote. confirm=true required. Never --force / --force-with-lease.
 */
export async function gitPush(
  workspaceRoot: string,
  opts: {
    confirm?: boolean;
    remote?: string;
    branch?: string;
    set_upstream?: boolean;
  } = {},
): Promise<string> {
  try {
    assertGitRepo(workspaceRoot);
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  if (opts.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error:
          'git_push requires confirm=true after user request + git_status/git_log. Never force-push.',
      },
      null,
      2,
    );
  }
  const args = ['push'];
  try {
    if (opts.set_upstream === true) args.push('-u');
    if (opts.remote?.trim()) {
      args.push(assertSafeGitToken(opts.remote, 'remote'));
      if (opts.branch?.trim()) args.push(assertSafeGitToken(opts.branch, 'branch'));
    } else if (opts.branch?.trim()) {
      return JSON.stringify(
        { ok: false, error: 'branch requires remote when set' },
        null,
        2,
      );
    }
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
  // Refuse any accidental force flags if ever passed via future args
  if (args.some((a) => /force/i.test(a))) {
    return JSON.stringify({ ok: false, error: 'force push is blocked' }, null, 2);
  }
  const result = await runGitCommand(workspaceRoot, args, { timeoutMs: TOOL_LIMITS.gitToolTimeoutMs });
  if (!result.ok) {
    return JSON.stringify(
      {
        ok: false,
        error: result.stderr || result.stdout || 'git push failed',
        exit_code: result.exit_code,
        command: result.command,
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      ok: true,
      command: result.command,
      output: (result.stdout || result.stderr || '').trim() || '(push complete)',
    },
    null,
    2,
  );
}

/** Exported for run-tests / apply flows that need raw git argv. */
export { runGitCommand, assertGitRepo };
