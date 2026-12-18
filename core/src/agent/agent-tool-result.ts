/**
 * Strip runtime message envelopes (`<untrusted_content>`, `[evidence id=...]`, `[tool=...]`)
 * added when storing tool outputs in `ChatMessage[]`, leaving the underlying tool payload.
 */
export function unwrapToolResultEnvelope(output: string): string {
  let text = String(output ?? '').trim();
  for (let pass = 0; pass < 4; pass += 1) {
    if (text.startsWith('<untrusted_content')) {
      const firstNl = text.indexOf('\n');
      if (firstNl < 0) break;
      let inner = text.slice(firstNl + 1).trim();
      if (inner.endsWith('</untrusted_content>')) {
        inner = inner.slice(0, -'</untrusted_content>'.length).trim();
      }
      if (inner.startsWith('[') && inner.includes('가져온 데이터입니다')) {
        const bannerNl = inner.indexOf('\n');
        if (bannerNl >= 0) inner = inner.slice(bannerNl + 1).trim();
      }
      text = inner;
      continue;
    }
    if (text.startsWith('[evidence ') || text.startsWith('[tool=')) {
      const nl = text.indexOf('\n');
      if (nl < 0) break;
      const header = text.slice(0, nl).trim();
      if (!header.endsWith(']')) break;
      text = text.slice(nl + 1).trim();
      continue;
    }
    break;
  }
  return text;
}

/**
 * Canonical success check for agent tool output.
 * Several built-ins return structured JSON rather than an `ERROR:` prefix.
 */
export function agentToolOutputOk(output: string): boolean {
  const text = unwrapToolResultEnvelope(output);
  if (!text) return true;
  if (text.startsWith('ERROR:')) return false;
  if (!text.startsWith('{')) return true;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.ok === false) return false;
    if (typeof parsed.exit_code === 'number' && parsed.exit_code !== 0) return false;
    if (parsed.ok !== true && parsed.error) return false;
  } catch {
    // Non-JSON tool output is judged by the explicit error markers above.
  }
  return true;
}

/**
 * Command tools whose process actually ran (call OK) but exited non-zero.
 * That is a code/test/build miss, not a tool-invocation failure.
 */
export const COMMAND_RESULT_TOOLS = new Set(['run_terminal', 'run_tests', 'run_diagnostics']);

export type CommandFailureKind = 'command_failed' | 'call_failed';

/** Structured kind for a finished command result (undefined when ok). */
export function commandFailureKind(result: {
  ok: boolean;
  exit_code: number | null;
  cancelled?: boolean;
  termination_unconfirmed?: boolean;
  spawn_error?: boolean;
}): CommandFailureKind | undefined {
  if (result.ok) return undefined;
  if (
    typeof result.exit_code === 'number'
    && result.exit_code !== 0
    && !result.cancelled
    && !result.termination_unconfirmed
    && !result.spawn_error
  ) {
    return 'command_failed';
  }
  return 'call_failed';
}

/** True only when a command tool reported `failure_kind: "command_failed"`. */
export function isCommandFailureOutput(toolName: string, output: string): boolean {
  if (!COMMAND_RESULT_TOOLS.has(toolName)) return false;
  const text = unwrapToolResultEnvelope(output);
  if (!text.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return parsed.failure_kind === 'command_failed' && parsed.cancelled !== true;
  } catch {
    return false;
  }
}

/** Tools whose success payload is arbitrary text (file body, hits, diffs). */
const BODY_RESULT_TOOLS = new Set([
  'read_file', 'search_files', 'list_directory', 'query_repo_map', 'search_embeddings',
  'evidence_read', 'git_show', 'git_diff', 'git_log', 'git_blame', 'git_history_tree',
  'markitdown_convert', 'task_history_search', 'task_history_detail', 'debug_log_read',
  'org_context_read', 'dataset_query', 'browser_read_text', 'browser_snapshot',
]);

/**
 * Successful body payloads may contain words like "not found" / `"ok": false`
 * (source code, search hits). Never re-label them as call failures.
 */
export function isBodyToolSuccess(toolName: string, output: string): boolean {
  // User MCP results are server-authored text (e.g. "adb binary was not found" inside a
  // successful status report); only the structured `ok:false` from isError counts as failure.
  return (BODY_RESULT_TOOLS.has(toolName) || toolName.startsWith('mcp_')) && agentToolOutputOk(output);
}

// SSH state describes transport completion, not command success.
export function executionStatus(tool: string, output: string): 'success' | 'failed' | 'unknown' | 'not_executed' {
  const text = output.trim();
  if (/^ERROR: NOT_EXECUTED\b/.test(text)) return 'not_executed';
  if (!text || /^ERROR:.*(?:timeout|timed out|aborted|stopped|connection reset)/i.test(text)) return 'unknown';
  let result;
  try { result = JSON.parse(text); } catch { /* plain text */ }
  if (result?.spawn_error) return 'not_executed';
  if (result?.cancelled || result?.termination_unconfirmed || result?.timedOut || result?.timed_out
    || result?.failure_kind === 'timeout') return 'unknown';
  if (result?.ok === false && result.exit_code === null) {
    return tool === 'run_terminal' && result.validation_rejected === true ? 'not_executed' : 'unknown';
  }
  if (tool === 'ssh_exec' && !text.startsWith('ERROR:')) {
    if (result?.state !== 'ok' || !Number.isInteger(result.exitCode)) return 'unknown';
    if (result.exitCode !== 0) return 'failed';
  }
  return agentToolOutputOk(output) ? 'success' : 'failed';
}

export type AgentToolOutcome = 'ok' | 'command_failed' | 'call_failed';

/** ok / command ran but failed (code miss) / tool call itself failed. */
export function classifyAgentToolOutcome(toolName: string, output: string): AgentToolOutcome {
  if (toolName === 'ssh_exec') return executionStatus(toolName, output) === 'success' ? 'ok' : 'call_failed';
  if (agentToolOutputOk(output)) return 'ok';
  return isCommandFailureOutput(toolName, output) ? 'command_failed' : 'call_failed';
}

export type AgentToolFailureType =
  | 'not_found'
  | 'permission_denied'
  | 'workspace_guard'
  | 'approval_required'
  | 'approval_rejected'
  | 'timeout'
  | 'command_exit_nonzero'
  | 'diagnostics_skipped'
  | 'syntax_error'
  | 'tool_call_failed'
  | 'invalid_arguments'
  | 'tool_failed';

export interface AgentToolResultSummary {
  ok: boolean;
  failure_type?: AgentToolFailureType;
  exit_code?: number;
  skipped?: boolean;
  weak?: boolean;
}

/** Privacy-safe failure taxonomy: no output, paths, command, or arguments. */
export function summarizeAgentToolResult(output: string): AgentToolResultSummary {
  const text = unwrapToolResultEnvelope(output);
  const lower = text.toLowerCase();
  let parsed: Record<string, unknown> | null = null;
  if (text.startsWith('{')) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  const embeddedExit = text.match(/["']?exit_code["']?\s*[:=]\s*(-?\d+)/i)?.[1];
  const exitCode = typeof parsed?.exit_code === 'number'
    ? parsed.exit_code
    : embeddedExit != null ? Number.parseInt(embeddedExit, 10) : undefined;
  const skipped = parsed?.skipped === true || /["']?skipped["']?\s*[:=]\s*true/i.test(text);
  const weak = parsed?.weak === true || /["']?weak["']?\s*[:=]\s*true/i.test(text) || skipped;
  if (agentToolOutputOk(text)) return { ok: true, exit_code: exitCode, skipped, weak };
  // Command output (stderr/stdout) may contain "not found" etc.; trust the structured kind.
  if (parsed?.failure_kind === 'command_failed') {
    return { ok: false, failure_type: 'command_exit_nonzero', exit_code: exitCode, skipped, weak };
  }

  const failure_type: AgentToolFailureType =
    skipped ? 'diagnostics_skipped'
      : /human_approval_required|approval.*required|confirm_required/.test(lower) ? 'approval_required'
        : /user_rejected|approval.*reject|거절/.test(lower) ? 'approval_rejected'
          : /permission denied|access is denied|unauthorized|eacces|eperm|권한/.test(lower) ? 'permission_denied'
            : /outside.*workspace|workspace.*guard|path.*blocked|허용.*경로|워크스페이스.*밖/.test(lower) ? 'workspace_guard'
              : /not found|enoent|does not exist|찾을 수 없|없습니다/.test(lower) ? 'not_found'
                : /timed?\s*out|timeout|시간.*초과/.test(lower) ? 'timeout'
                  : /syntax_broken|syntaxerror|parse error|문법/.test(lower) ? 'syntax_error'
                    : /invalid.*arg|argument.*required|인자/.test(lower) ? 'invalid_arguments'
                      : exitCode != null && exitCode !== 0 ? 'command_exit_nonzero'
                        : /tool_call_failed/.test(lower) ? 'tool_call_failed'
                          : 'tool_failed';
  return { ok: false, failure_type, exit_code: exitCode, skipped, weak };
}
