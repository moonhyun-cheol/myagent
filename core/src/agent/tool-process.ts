/**
 * Redesign step 4: shared async runner for tool helper processes (git, rg, sidecars, plugins).
 *
 * `spawnSync` froze the whole local service (stop button, other chats, /health) for as long
 * as the helper ran. `spawnToolProcess` returns the same shape as `spawnSync` with
 * `encoding: 'utf8'` (status / stdout / stderr / error) but runs asynchronously, honours
 * the timeout from the limits ledger, caps output like `maxBuffer`, and kills the whole
 * process tree when the tool's AbortSignal fires.
 *
 * The signal reaches helpers through `runWithToolSignal` (set once in executeAgentTool), so
 * deep helpers such as the 17 git tools need no extra parameter.
 *
 * Imports only node built-ins and the limits ledger (no import cycles).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { TOOL_LIMITS } from '../runtime/limits-ledger.js';

/**
 * Kill a spawned child AND its descendant process tree.
 * `child.kill()` only signals the direct child (e.g. powershell.exe); the real
 * work (npm/node/vite/tsc/git/python) runs as grandchildren that survive as
 * orphans. On Windows we use `taskkill /T /F`; on POSIX we signal the process
 * group (requires the child to be spawned detached). Always falls back to
 * `child.kill()`.
 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child) return;
  const pid = child.pid;
  if (pid && process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: TOOL_LIMITS.processKillTimeoutMs });
      return;
    } catch {
      /* fall through to direct kill */
    }
  } else if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      /* fall through to direct kill */
    }
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}

/**
 * Non-blocking tree kill for tool helpers: same targets as killProcessTree, but taskkill
 * runs as its own async process so stopping a tool never freezes the service (~150ms+).
 */
function killProcessTreeAsync(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { child.kill(); } catch { /* ignore */ } });
      killer.unref();
      return;
    } catch {
      /* fall through to direct kill */
    }
  } else if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      /* fall through to direct kill */
    }
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}

interface ToolRunContext {
  signal?: AbortSignal;
  /** Whole-task deadline (ms epoch) from the chat run's RunClock. Not enforced until step 5. */
  deadlineAt?: number;
}

const toolSignalStore = new AsyncLocalStorage<ToolRunContext>();

/**
 * Run `fn` with `signal` as the current tool's stop signal (inherited by awaited helpers).
 * `deadlineAt` is the step-4-5 channel for the run deadline; helpers may read it with
 * `currentToolDeadline()`. Step 5 enforces the deadline through the run's stop signal
 * (executeChatRun cancels at deadline + grace), so interruptible tools stop on `signal`;
 * non-interruptible writes keep their own limits and run to completion. Tool timeouts are
 * deliberately not shortened here: a cut-short git/write tool would leave partial state.
 */
export function runWithToolSignal<T>(signal: AbortSignal | undefined, fn: () => T, deadlineAt?: number): T {
  return toolSignalStore.run({ signal, deadlineAt }, fn);
}

/** Stop signal of the tool currently executing in this async context, if any. */
export function currentToolSignal(): AbortSignal | undefined {
  return toolSignalStore.getStore()?.signal;
}

/** Run deadline (ms epoch) of the tool currently executing, if the chat run has a clock. */
export function currentToolDeadline(): number | undefined {
  return toolSignalStore.getStore()?.deadlineAt;
}

export interface ToolProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Same meaning as spawnSync `timeout`; omitted = no time limit. */
  timeoutMs?: number;
  /** Same meaning as spawnSync `maxBuffer` (per stream). Default 1 MiB like spawnSync. */
  maxBuffer?: number;
  /** Explicit stop signal; defaults to currentToolSignal(). `null` = never stop early. */
  signal?: AbortSignal | null;
  /** Written to stdin, which is then closed (spawnSync `input`). */
  input?: string;
  /** Same as spawnSync `shell` (needed for Windows .cmd shims). */
  shell?: boolean;
}

/** spawnSync-compatible result (`encoding: 'utf8'`) plus why the process ended early. */
export interface ToolProcessResult {
  pid?: number;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Set like spawnSync: spawn failure (ENOENT…), ETIMEDOUT, ENOBUFS, or ABORT_ERR. */
  error?: Error & { code?: string };
  timedOut: boolean;
  aborted: boolean;
  /** A stream passed maxBuffer; output is cut at the cap (spawnSync ENOBUFS). */
  truncated: boolean;
  /** Stopped early, but the process did not report exit within the kill grace period. */
  terminationUnconfirmed?: boolean;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** Async replacement for `spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ... })`. */
export function spawnToolProcess(
  command: string,
  args: readonly string[],
  opts: ToolProcessOptions = {},
): Promise<ToolProcessResult> {
  const signal = opts.signal === null ? undefined : (opts.signal ?? currentToolSignal());
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const label = [command, ...args].join(' ');
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        status: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true, truncated: false,
        error: codedError('ABORT_ERR', `${label}: aborted before start`),
      });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        shell: opts.shell === true,
        // POSIX: own process group so killProcessTree can signal descendants.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      const err = (e instanceof Error ? e : new Error(String(e))) as Error & { code?: string };
      resolve({ status: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, truncated: false, error: err });
      return;
    }
    const out: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let error: (Error & { code?: string }) | undefined;
    let settled = false;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const stop = (why: 'timeout' | 'abort' | 'buffer') => {
      if (settled || stopped) return;
      stopped = true;
      if (why === 'timeout') {
        timedOut = true;
        error ??= codedError('ETIMEDOUT', `${label}: timed out after ${opts.timeoutMs}ms`);
      } else if (why === 'abort') {
        aborted = true;
        error ??= codedError('ABORT_ERR', `${label}: aborted`);
      } else {
        truncated = true;
        error ??= codedError('ENOBUFS', `${label}: output exceeded maxBuffer (${maxBuffer} bytes)`);
      }
      killProcessTreeAsync(child);
      // Do not wait forever for an exit that a stuck tree never reports.
      graceTimer = setTimeout(() => finish(null, null, true), TOOL_LIMITS.processKillTimeoutMs);
    };
    const onAbort = () => stop('abort');
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (status: number | null, sig: NodeJS.Signals | null, unconfirmed = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (stopped) {
        // A grandchild that survived the kill can keep the pipes open; do not wait for it.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolve({
        pid: child.pid,
        // spawnSync reports status null when it killed the child (timeout / maxBuffer).
        status: timedOut || aborted || truncated ? null : status,
        signal: sig,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        ...(error ? { error } : {}),
        timedOut,
        aborted,
        truncated,
        ...(unconfirmed ? { terminationUnconfirmed: true } : {}),
      });
    };

    const collect = (chunks: Buffer[], getBytes: () => number, setBytes: (n: number) => void) => (chunk: Buffer) => {
      const used = getBytes();
      if (used >= maxBuffer) return;
      const room = maxBuffer - used;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      setBytes(used + part.length);
      if (chunk.length > room) stop('buffer');
    };
    child.stdout?.on('data', collect(out, () => outBytes, (n) => { outBytes = n; }));
    child.stderr?.on('data', collect(errChunks, () => errBytes, (n) => { errBytes = n; }));
    child.on('error', (e: Error & { code?: string }) => {
      error ??= e;
      // A spawn failure never emits 'close' when no process was created.
      if (child.pid === undefined) finish(null, null);
    });
    // Normal end: 'close' (all output flushed). Stopped early: 'exit' is enough.
    child.on('exit', (code, sig) => { if (stopped) finish(code, sig); });
    child.on('close', (code, sig) => finish(code, sig));

    if (opts.timeoutMs && opts.timeoutMs > 0) timer = setTimeout(() => stop('timeout'), opts.timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      child.stdin?.on('error', () => { /* child may exit before reading stdin */ });
      child.stdin?.end(opts.input ?? '');
    } catch {
      /* ignore */
    }
  });
}

/** Yield to the event loop (lets timers, other requests and the stop signal run). */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Wait for `work`, but return `{ abandoned: true }` as soon as `signal` fires.
 * Used for read / external tools that cannot be stopped from the inside: the caller
 * reports "stopped" right away while the detached work finishes (or fails) on its own.
 */
export async function settleOnAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ value: T; abandoned?: undefined } | { abandoned: true }> {
  if (!signal) return { value: await work };
  if (signal.aborted) {
    work.catch(() => { /* detached work: ignore its outcome */ });
    return { abandoned: true };
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<{ abandoned: true }>((resolve) => {
    onAbort = () => resolve({ abandoned: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const winner = await Promise.race([work.then((value) => ({ value })), aborted]);
    if ('abandoned' in winner && winner.abandoned) work.catch(() => { /* detached work */ });
    return winner;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
