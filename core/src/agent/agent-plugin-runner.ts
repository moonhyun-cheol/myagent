/**
 * Execute a local agent plugin (node or powershell) as a subprocess.
 * `runAgentPluginAsync` (step 4) is used by the agent tool path so a plugin run never
 * blocks the local service and stops with the tool's signal; `runAgentPlugin` keeps the
 * synchronous API for existing callers and checks.
 */
import { spawnSync } from 'node:child_process';
import { TOOL_LIMITS } from '../runtime/limits-ledger.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AgentPluginRecord } from './agent-plugin-store.js';
import { auditPluginEvent } from './agent-plugin-store.js';
import { limitHeadTail } from './output-head-tail.js';
import { spawnToolProcess } from './tool-process.js';

const MAX_OUT = 100_000;

function truncate(text: string): string {
  return limitHeadTail(text, MAX_OUT).text;
}

function resolveNodeExe(cqrRoot: string): string | null {
  const portable = path.join(path.resolve(cqrRoot), 'runtime', 'node', 'node.exe');
  if (existsSync(portable)) return portable;
  // same process node
  if (process.execPath && existsSync(process.execPath)) return process.execPath;
  return null;
}

type PluginLaunch = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  timeoutMs: number;
};

/** Validate the plugin and build its launch spec, or return the early JSON result. */
function preparePluginRun(
  cqrRoot: string,
  workspaceRoot: string,
  plugin: AgentPluginRecord,
  args: Record<string, unknown>,
  opts?: { confirm?: boolean },
): PluginLaunch | string {
  const risk = plugin.manifest.risk;
  if ((risk === 'write' || risk === 'network') && opts?.confirm !== true) {
    return JSON.stringify(
      {
        ok: false,
        error: `plugin ${plugin.manifest.name} has risk=${risk}; pass confirm=true after user approval`,
      },
      null,
      2,
    );
  }

  const entry = plugin.manifest.runner.entry;
  const entryPath = path.join(plugin.dir, entry);
  if (!existsSync(entryPath)) {
    return JSON.stringify(
      { ok: false, error: `plugin entry missing: ${entry}` },
      null,
      2,
    );
  }

  // Path sandbox: entry must resolve inside plugin dir
  const resolvedEntry = path.resolve(entryPath);
  const resolvedDir = path.resolve(plugin.dir);
  const rel = path.relative(resolvedDir, resolvedEntry);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return JSON.stringify({ ok: false, error: 'entry escapes plugin directory' }, null, 2);
  }

  const timeoutMs = plugin.manifest.runner.timeout_ms ?? TOOL_LIMITS.pluginRunnerTimeoutMs;
  const payload = JSON.stringify({ arguments: args ?? {} });
  const env = {
    ...process.env,
    MY_AGENT_ROOT: path.resolve(cqrRoot),
    CQR_WORKSPACE_ROOT: path.resolve(workspaceRoot),
    CQR_PLUGIN_ID: plugin.id,
    CQR_PLUGIN_NAME: plugin.manifest.name,
  };

  const kind = plugin.manifest.runner.kind;
  if (kind === 'node') {
    const nodeExe = resolveNodeExe(cqrRoot);
    if (!nodeExe) {
      return JSON.stringify({ ok: false, error: 'Node runtime not found for plugin runner' }, null, 2);
    }
    return { command: nodeExe, args: [resolvedEntry], cwd: resolvedDir, env, input: payload, timeoutMs };
  }
  if (kind === 'powershell') {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolvedEntry],
      cwd: resolvedDir,
      env: { ...env, CQR_PLUGIN_ARGS_JSON: payload },
      input: payload,
      timeoutMs,
    };
  }
  return JSON.stringify({ ok: false, error: `unsupported runner kind: ${kind}` }, null, 2);
}

/** Shared outcome formatting; `timedOut` keeps the original ETIMEDOUT detection. */
function finishPluginRun(
  cqrRoot: string,
  plugin: AgentPluginRecord,
  launch: PluginLaunch,
  proc: { status: number | null; stdout: unknown; stderr: unknown; error?: Error },
  extra?: { aborted?: boolean },
): string {
  const stdout = truncate(String(proc.stdout ?? ''));
  const stderr = truncate(String(proc.stderr ?? ''));
  const timedOut = Boolean(proc.error?.message?.includes('ETIMEDOUT'));
  const exitCode = timedOut ? null : (proc.status ?? 1);
  const ok = exitCode === 0 && !timedOut && !proc.error;

  auditPluginEvent(cqrRoot, {
    event: ok ? 'exec' : 'exec_fail',
    id: plugin.id,
    name: plugin.manifest.name,
    exit_code: exitCode,
  });

  if (!ok) {
    return JSON.stringify(
      {
        ok: false,
        exit_code: exitCode,
        ...(extra?.aborted ? { cancelled: true } : {}),
        error: timedOut
          ? `plugin timed out after ${launch.timeoutMs}ms`
          : extra?.aborted
            ? 'plugin stopped with the run'
            : proc.error?.message || stderr || stdout || 'plugin failed',
        stdout,
        stderr,
      },
      null,
      2,
    );
  }

  return stdout.trim() || JSON.stringify({ ok: true, note: '(no stdout)' });
}

export function runAgentPlugin(
  cqrRoot: string,
  workspaceRoot: string,
  plugin: AgentPluginRecord,
  args: Record<string, unknown>,
  opts?: { confirm?: boolean },
): string {
  const launch = preparePluginRun(cqrRoot, workspaceRoot, plugin, args, opts);
  if (typeof launch === 'string') return launch;
  const proc = spawnSync(launch.command, launch.args, {
    cwd: launch.cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: launch.timeoutMs,
    maxBuffer: MAX_OUT * 2,
    env: launch.env,
    input: launch.input,
  });
  return finishPluginRun(cqrRoot, plugin, launch, proc);
}

/** Async plugin run for the agent tool path (step 4). Same output as runAgentPlugin. */
export async function runAgentPluginAsync(
  cqrRoot: string,
  workspaceRoot: string,
  plugin: AgentPluginRecord,
  args: Record<string, unknown>,
  /** `signal: null` = never stop early (write plugins); omitted = the current tool's signal. */
  opts?: { confirm?: boolean; signal?: AbortSignal | null },
): Promise<string> {
  const launch = preparePluginRun(cqrRoot, workspaceRoot, plugin, args, opts);
  if (typeof launch === 'string') return launch;
  const proc = await spawnToolProcess(launch.command, launch.args, {
    cwd: launch.cwd,
    timeoutMs: launch.timeoutMs,
    maxBuffer: MAX_OUT * 2,
    env: launch.env,
    input: launch.input,
    signal: opts?.signal,
  });
  return finishPluginRun(cqrRoot, plugin, launch, proc, { aborted: proc.aborted });
}
