/**
 * Tool execution for the code agent (split from tools.ts).
 */
import { randomUUID as newWorkId } from 'node:crypto';
import { searchWorkspaceNames } from './workspace-search.js';
import {
  editWorkspaceFile,
  listWorkspaceDirectory,
  searchWorkspaceFilesAsync,
  writeWorkspaceFile,
} from './dev-workspace-fs.js';
import { formatEmptyRetrievalHint, formatToolSelfCorrection } from './tool-self-correction.js';
import { isMutatingAgentTool } from './verify-loop.js';
import { decisionSources } from './task-decision-source.js';
import { formatToolNotInPack } from './agent-tool-pack.js';
import { extractPathsFromUserMessage } from './agent-outcome-gate.js';
import { reconcileEffect } from './pending-effect.js';
import {
  formatRunTerminalOutput,
  gitBlame,
  gitBranch,
  gitCommit,
  gitDiff,
  gitFetch,
  gitLog,
  gitHistoryTree,
  gitInit,
  gitPull,
  gitPush,
  gitRestore,
  gitShow,
  gitStage,
  gitStash,
  gitStatus,
  gitSwitch,
  gitSyncPreview,
  runTerminalCommandAsync,
} from './run-terminal.js';
import { remoteGitInspect } from './remote-git-inspect.js';
import { markDebugLog, readDebugLog } from './agent-debug-ingest.js';
import { runAstGrepSidecarAsync, runRepomixSidecarAsync } from '../sidecars/cli-search-sidecars.js';
import { runMarkitdownSidecarAsync } from '../sidecars/markitdown-sidecar.js';
import {
  listPersistedOrganizationContextDocs,
  queryOrganizationContextDoc,
  readPersistedOrganizationContextDoc,
} from '../providers/organization-context-cache.js';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  formatPluginListJson,
  getAgentPluginByToolName,
  installAgentPlugin,
  installAgentPluginFromTemplate,
  listEnabledPluginToolDefinitions,
  scaffoldAgentPlugin,
  setAgentPluginEnabled,
} from './agent-plugin-store.js';
import { runAgentPluginAsync } from './agent-plugin-runner.js';
import { callUserMcpToolWithImages, runLazyMcpHelper } from './user-mcp.js';
import { LAZY_MCP_HELPER_NAMES, unwrapLazyMcpCall } from './mcp-lazy-catalog.js';
import { readToolImage, toolImageFromBase64 } from './tool-image.js';
import { resolveDevWorkspaceReadPath } from '../security/dev-workspace-guard.js';
import { runWorkspaceTestsAsync, runWorkspaceDiagnosticsAsync } from './run-verification-async.js';
import {
  createWorkspaceCheckpoint,
  listWorkspaceCheckpoints,
  rollbackWorkspaceCheckpoint,
} from './agent-checkpoint.js';
import {
  applyFilePatches,
  deleteWorkspaceFile,
  formatApplyPatchOutput,
  renameWorkspaceFile,
  resolveApplyPatchArgs,
} from './apply-patch.js';
import {
  queryRepoMap,
  searchEmbeddingIndexAsync,
} from './index/public.js';
import { BROWSER_AGENT_TOOLS, CODE_AGENT_TOOLS } from './agent-tool-definitions.js';
import { isPlaceholderNavUrl } from '../browser/browser-service.js';
import { getVisibleBrowserBridge, visibleBrowserConnected } from '../browser/visible-browser-bridge.js';
import { assertAllowedBrowserUrl, visibleBlockedOutput } from '../browser/url-guard.js';
import { isAuditedWebTool, recordWebActionAudit } from './web-action-audit.js';
import { saveWebAsset } from '../sessions/save-web-asset.js';
import { AttachmentService } from '../attachments/attachment-service.js';
import {
  CONVERSATION_IMAGE_MAX_BYTES,
  GENERATED_IMAGE_ID_PREFIX,
  generatedImageFileOfId,
  validateConversationImage,
} from './conversation-image-catalog.js';
import { safeSessionSegment } from '../media/generated-media-persist.js';
import { isOfficeBinaryPath, normalizeWindowsPermissionError } from '../security/workspace-capabilities.js';
import { appendPostMutateSyntaxCheckAsync } from './agent-post-mutate-syntax.js';
import {
  loadAgentRunMeta,
  normalizeTaskTerms,
  setSessionActiveTask,
  setSessionTodoLedger,
  type SessionActiveTask,
} from './agent-run-meta.js';
import { mergeTodoLedgerUpdate, openTodoItems } from './agent-todo-ledger.js';
import type { TodoLedgerUpdate } from './agent-todo-types.js';
import { normalizeToolCall, parseToolArgs } from './agent-tool-normalize.js';
import type { AgentToolCall, AgentToolContext } from './agent-tool-types.js';
import {
  getTaskLedgerDetail,
  searchTaskLedger,
  type TaskLedgerDetailSection,
  type TaskLedgerStatus,
} from './task-ledger.js';
import {
  formatBareModuleReadBlock,
  isBlockedBareModuleRead,
} from './agent-bare-module-guard.js';
import {
  invalidateWorkspaceReadCache,
  readWorkspaceFileThroughCache,
} from './agent-read-through-cache.js';
import { createToolActivity } from './tool-activity.js';
import { registerToolExecution } from './tool-execution-cancel.js';
import { randomUUID } from 'node:crypto';
import { getPersonalSchedulerRuntime } from '../scheduler/runtime-registry.js';
import { assertChatRunWritable, currentChatRun, trackChatRunTool } from '../chat/chat-runs.js';
import { classifyAgentToolOutcome } from './agent-tool-result.js';
import { runWithToolSignal, settleOnAbort } from './tool-process.js';
import { throwIfAborted } from '../chat/abort.js';
import type { SchedulerTaskInput } from '../scheduler/types.js';
import { getUserMemoryStore, UserMemoryStoreError } from '../memory/user-memory-store.js';
import type { MemoryScope } from '../memory/user-memory-store.js';
import { execSshCommand, listSshServerSummaries, SshError } from '../ssh/ssh-service.js';
import { runDatasetQueryTool } from '../datasets/dataset-source.js';
import { describeOfficeStructure, supportsOfficeStructure } from '../attachments/office-structure.js';
import { convertCoreDocument, isCoreConvertedDocument } from '../attachments/document-convert.js';

function availableToolNames(cqrRoot?: string): string[] {
  const base = [...CODE_AGENT_TOOLS, ...BROWSER_AGENT_TOOLS].map((t) => t.function.name);
  if (!cqrRoot) return base;
  try {
    const pluginNames = listEnabledPluginToolDefinitions(cqrRoot).map((t) => t.function.name);
    return [...base, ...pluginNames.filter((n) => !base.includes(n))];
  } catch {
    return base;
  }
}

/**
 * Step 4: tools whose helper processes must run to completion even when the chat is stopped
 * (file writes, git state changes, fetches that update refs). Read tools stop immediately.
 */
const WAIT_ON_STOP_TOOLS = new Set([
  'write_file', 'edit_file', 'apply_patch', 'delete_file', 'rename_file',
  'git_init', 'git_pull', 'git_commit', 'git_branch', 'git_switch', 'git_stage', 'git_restore',
  'git_stash', 'git_push', 'git_fetch', 'git_sync_preview', 'remote_git_inspect',
  'workspace_checkpoint', 'workspace_rollback',
]);

/**
 * Step 4-4: read / external tools whose work cannot always be stopped from the inside
 * (remote MCP servers, browser sessions). When the chat is stopped they return "stopped"
 * immediately instead of waiting; the detached call may still finish on its own, which the
 * result reports as `termination_unconfirmed`. File / git writers are never in this set.
 */
function returnsImmediatelyOnStop(name: string): boolean {
  return !WAIT_ON_STOP_TOOLS.has(name) && (name.startsWith('mcp_') || name.startsWith('browser_'));
}

function stoppedBeforeToolFinished(name: string): string {
  return JSON.stringify({
    ok: false,
    cancelled: true,
    reason: 'chat_stopped',
    termination_unconfirmed: true,
    tool: name,
    guidance: 'The chat was stopped before this tool finished. It may still complete in the background; '
      + 'do not assume it ran or did not run. Check its effect before repeating it.',
  });
}

function appendPostMutateGates(
  workspaceRoot: string,
  paths: string[],
  output: string,
): Promise<string> {
  return appendPostMutateSyntaxCheckAsync(workspaceRoot, paths, output);
}

/** Optional multi-tab id for visible-browser tools; undefined targets the active/default tab. */
function visibleTabId(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.tab_id === 'string' ? args.tab_id.trim() : '';
  return raw || undefined;
}

function assertVisibleBrowserAllowed(ctx?: AgentToolContext): void {
  if (ctx?.browserRouting === 'background') {
    throw new Error('BACKGROUND_VISIBLE_BROWSER_FORBIDDEN');
  }
}

function browserExecutionTarget(
  args: Record<string, unknown>,
  ctx?: AgentToolContext,
): 'visible' | 'isolated' {
  if (args.target === 'visible' || args.target === 'isolated') return args.target;
  return ctx?.browserRouting === 'background' || !visibleBrowserConnected() ? 'isolated' : 'visible';
}

async function isolatedBrowserSession(
  args: Record<string, unknown>,
  ctx?: AgentToolContext,
) {
  // Every non-visible action uses a separate Chromium (never the user's WebView2 over CDP).
  if (ctx?.getIsolatedBrowserSession) return ctx.getIsolatedBrowserSession();
  return ctx?.browserSession ?? null;
}

/** Separate Chromium session for extended browser tools (after the visible route was not chosen). */
async function isolatedOnlyBrowserSession(
  _name: string,
  args: Record<string, unknown>,
  ctx?: AgentToolContext,
) {
  const session = await isolatedBrowserSession({ ...args, target: 'isolated' }, ctx);
  if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
  return session;
}

/** Copy only present string/number/boolean element-target args into a shell payload. */
function pickVisibleArgs(args: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' ? value.trim() !== '' : typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Extended browser tools on the user-visible WebView2 (shell pipe). Returns null when the call
 * routes to the separate Chromium instead.
 */
async function runVisibleExtendedBrowserTool(
  action: string,
  args: Record<string, unknown>,
  ctx: AgentToolContext | undefined,
  payload: Record<string, unknown>,
  label: string,
): Promise<{ label: string; output: string } | null> {
  if (browserExecutionTarget(args, ctx) !== 'visible') return null;
  assertVisibleBrowserAllowed(ctx);
  const bridge = getVisibleBrowserBridge();
  if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
  const tabId = visibleTabId(args);
  await ensureVisibleLock(args, ctx, bridge, tabId);
  const result = await bridge.request(action, withVisibleTab(args, payload));
  const blocked = visibleBlockedOutput(result, ctx?.allowLocalhost === true);
  if (blocked) return { label: `${label} visible blocked`, output: blocked };
  return { label: `${label} visible`, output: JSON.stringify(result, null, 2) };
}

const VISIBLE_ELEMENT_KEYS = ['snapshot_id', 'ref', 'selector'];

async function ensureVisibleLock(
  args: Record<string, unknown>,
  ctx: AgentToolContext | undefined,
  bridge: NonNullable<ReturnType<typeof getVisibleBrowserBridge>>,
  tabId?: string,
): Promise<void> {
  const owner = ctx?.sessionId ?? 'default';
  if (args.target === 'visible') {
    bridge.assertLockedBy(ctx?.sessionId ?? 'default', tabId);
    return;
  }
  const lease = bridge.lockFor(owner, tabId);
  try {
    await bridge.request('tab.control.acquire', { tab_id: lease.tab_id, owner });
  } catch (error) {
    bridge.unlockFor(owner, lease.tab_id);
    throw error;
  }
}

const VISIBLE_BROWSER_TAKEN_OVER = 'VISIBLE_BROWSER_CONTROL_TAKEN_OVER';

/**
 * The user pressed 「제어 가져오기」. The shell refuses every agent action and re-acquire
 * until the user hands the tab back, so drop our core lease and tell the model to stop.
 */
function visibleBrowserTakenOverOutput(
  args: Record<string, unknown>,
  ctx?: AgentToolContext,
): string {
  const tabId = visibleTabId(args);
  try {
    getVisibleBrowserBridge()?.unlockFor(ctx?.sessionId ?? 'default', tabId);
  } catch {
    // Another session owns the core lease; leave it untouched.
  }
  return JSON.stringify({
    ok: false,
    error: VISIBLE_BROWSER_TAKEN_OVER,
    tab_id: tabId ?? 'main',
    user_control: true,
    guidance: '사용자가 이 브라우저의 제어권을 가져갔습니다. 사용자가 웹 탭에서 「에이전트에 다시 맡기기」를 누르기 전에는 '
      + 'visible 브라우저를 조작하지 마세요. 재시도하거나 다른 탭·browser_lock으로 우회하지 말고, 지금까지의 결과를 정리해 사용자에게 알리세요.',
  }, null, 2);
}

/** Merge an optional tab_id into a shell request payload without adding empty keys. */
function withVisibleTab(
  args: Record<string, unknown>,
  payload: Record<string, unknown> = {},
): Record<string, unknown> {
  const tabId = visibleTabId(args);
  return tabId ? { ...payload, tab_id: tabId } : payload;
}

export async function executeAgentTool(
  workspaceRoot: string,
  call: AgentToolCall,
  guard: import('../security/dev-workspace-guard.js').WorkspaceGuardOptions = {},
  ctx?: AgentToolContext,
): Promise<{ output: string; label: string; followUpImage?: string; followUpImages?: string[] }> {
  assertChatRunWritable();
  throwIfAborted(ctx?.signal);
  // Direct callers (outside the step loop) get the same mcp_call → real tool mapping.
  const normalized = normalizeToolCall(unwrapLazyMcpCall(normalizeToolCall(call), ctx?.cqrRoot));
  const id = randomUUID();
  const cancellable = ['run_terminal', 'run_tests', 'run_diagnostics'].includes(normalized.function.name) && !!ctx?.sessionId;
  const activity = createToolActivity(id, normalized.function.name,
    parseToolArgs(normalized.function.arguments), ctx?.onToolActivity,
    cancellable ? ctx?.sessionId : undefined, ctx?.activityGroupId);
  const execution = cancellable ? registerToolExecution(id, ctx!.sessionId!, ctx?.signal, () => activity.requestCancel()) : undefined;
  const signal = execution?.signal ?? ctx?.signal;
  const untrack = trackChatRunTool(normalized.function.name);
  // Run ledger (N3): structured outcome of this call, recorded when it ends.
  let ledgerOutcome: string | undefined;
  const webAudit = ctx?.cqrRoot && isAuditedWebTool(normalized.function.name)
    ? (() => {
        const auditArgs = parseToolArgs(normalized.function.arguments);
        return {
          cqrRoot: ctx.cqrRoot!,
          sessionId: ctx.sessionId,
          tool: normalized.function.name,
          args: auditArgs,
          resolvedBrowserTarget: normalized.function.name.startsWith('browser_')
            ? browserExecutionTarget(auditArgs, ctx)
            : undefined,
          startedAt: Date.now(),
        };
      })()
    : null;
  try {
    // Step 4: helpers that spawn processes (git, rg, sidecars, plugins) read this signal.
    // Tools that change files or git state are never killed halfway; they finish.
    const helperSignal = WAIT_ON_STOP_TOOLS.has(normalized.function.name) ? undefined : signal;
    const work = runWithToolSignal(helperSignal, () => executeAgentToolInner(workspaceRoot, normalized, guard, {
      ...ctx, signal, onOutput: (stream, chunk) => activity.output(stream, chunk),
    }), currentChatRun()?.clock?.deadlineAt);
    const settled = returnsImmediatelyOnStop(normalized.function.name)
      ? await settleOnAbort(work, signal)
      : { value: await work };
    if (settled.abandoned) {
      const output = stoppedBeforeToolFinished(normalized.function.name);
      if (webAudit) {
        recordWebActionAudit({ ...webAudit, output, durationMs: Date.now() - webAudit.startedAt });
      }
      activity.finish(output, true);
      ledgerOutcome = 'stopped';
      return { label: normalized.function.name, output };
    }
    const result = settled.value;
    ledgerOutcome = signal?.aborted ? 'stopped' : classifyAgentToolOutcome(normalized.function.name, result.output);
    if (webAudit) {
      recordWebActionAudit({ ...webAudit, output: result.output, durationMs: Date.now() - webAudit.startedAt });
    }
    activity.finish(result.output, signal?.aborted);
    if (execution?.signal.aborted && !ctx?.signal?.aborted) {
      let raw: Record<string, unknown> = {};
      try { raw = JSON.parse(result.output); } catch { /* retain plain output below */ }
      return { ...result, output: JSON.stringify({ ...raw, ok: false, cancelled: true, reason: 'user_cancelled_subtask',
        result: result.output, guidance: raw.termination_unconfirmed
          ? 'Termination could not be confirmed. Do not retry or start conflicting work. Tell the user and investigate safely.'
          : 'Only this execution was stopped by the user. Continue the chat using this result. Do not repeat the same command without user approval. Existing side effects are not rolled back.' }) };
    }
    return result;
  } catch (error) {
    if (webAudit) {
      recordWebActionAudit({ ...webAudit, outcome: 'error', durationMs: Date.now() - webAudit.startedAt });
    }
    activity.finish('ERROR: execution failed', signal?.aborted);
    ledgerOutcome = signal?.aborted ? 'stopped' : 'error';
    throw error;
  } finally {
    untrack(ledgerOutcome);
    execution?.dispose();
  }
}

async function executeAgentToolInner(
  workspaceRoot: string,
  call: AgentToolCall,
  guard: import('../security/dev-workspace-guard.js').WorkspaceGuardOptions = {},
  ctx?: AgentToolContext,
): Promise<{ output: string; label: string; followUpImage?: string; followUpImages?: string[] }> {
  const normalized = normalizeToolCall(call);
  const args = parseToolArgs(normalized.function.arguments);
  const name = normalized.function.name;

  if (ctx?.allowedToolNames && !ctx.allowedToolNames.has(name)) {
    return { label: name, output: formatToolNotInPack(name, ctx.fileAccess) };
  }

  if (
    ctx?.workspaceBehavior === 'plan' &&
    (isMutatingAgentTool(name) || name === 'scheduler_upsert' || name === 'scheduler_set_state')
  ) {
    return {
      label: name,
      output: 'ERROR: WORKSPACE_BEHAVIOR_READ_ONLY — Plan mode forbids mutating tools. Switch to Agent mode to edit files.',
    };
  }

  try {
    switch (name) {
      case 'scheduler_list': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const runtime = getPersonalSchedulerRuntime(ctx.cqrRoot);
        if (!runtime) throw new Error('Personal scheduler is not running with the Core API');
        const tasks = runtime.service.listTasks();
        return {
          label: `scheduler tasks (${tasks.length})`,
          output: JSON.stringify({
            count: tasks.length,
            tasks,
            weekly_queue: runtime.service.getWeeklyQueue(),
          }),
        };
      }
      case 'scheduler_feed': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const runtime = getPersonalSchedulerRuntime(ctx.cqrRoot);
        if (!runtime) throw new Error('Personal scheduler is not running with the Core API');
        const items = runtime.service.listFeed(Number(args.limit ?? 20));
        return {
          label: `scheduler feed (${items.length})`,
          output: JSON.stringify({ count: items.length, items }),
        };
      }
      case 'scheduler_upsert': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const runtime = getPersonalSchedulerRuntime(ctx.cqrRoot);
        if (!runtime) throw new Error('Personal scheduler is not running with the Core API');
        // Bind the creating chat's workspace so the unattended run gets the tool runtime.
        const sessionRoots = ctx.sessionId ? runtime.resolveSessionWorkspaceRoots?.(ctx.sessionId) ?? [] : [];
        // No-folder chats run in an app scratch dir; never bind it as the task's work folder.
        const workspaceRoots = sessionRoots.length
          ? sessionRoots
          : workspaceRoot && ctx.fileAccess !== 'none' ? [workspaceRoot] : [];
        const task = runtime.service.saveTask({
          name: String(args.name ?? ''),
          description: String(args.description ?? ''),
          instruction: String(args.instruction ?? ''),
          triggers: args.triggers as SchedulerTaskInput['triggers'],
          enabled: args.enabled !== false,
          misfire_policy: args.misfire_policy === 'run_once' ? 'run_once' : 'skip',
          workspace_roots: workspaceRoots,
        }, typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined);
        return { label: `scheduler saved (${task.name})`, output: JSON.stringify({ ok: true, task }) };
      }
      case 'scheduler_set_state': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const runtime = getPersonalSchedulerRuntime(ctx.cqrRoot);
        if (!runtime) throw new Error('Personal scheduler is not running with the Core API');
        const id = String(args.id ?? '').trim();
        const action = String(args.action ?? '').trim();
        if (!id) throw new Error('id is required');
        if (action === 'enable') {
          const task = runtime.service.setEnabled(id, true);
          return { label: `scheduler enabled (${task.name})`, output: JSON.stringify({ ok: true, task }) };
        }
        if (action === 'pause') {
          const task = runtime.service.setEnabled(id, false);
          return { label: `scheduler paused (${task.name})`, output: JSON.stringify({ ok: true, task }) };
        }
        if (action === 'delete') {
          return { label: 'scheduler deleted', output: JSON.stringify({ ok: true, deleted: runtime.service.deleteTask(id) }) };
        }
        if (action === 'run_now') {
          const run = runtime.runNow(id);
          return { label: 'scheduler run queued', output: JSON.stringify({ ok: true, run }) };
        }
        throw new Error(`Unsupported scheduler action: ${action}`);
      }
      case 'active_task': {
        if (!ctx?.cqrRoot || !ctx.sessionId) {
          return { label: 'active task', output: 'ERROR: active_task requires a session context' };
        }
        const action = String(args.action || '').trim();
        if (action === 'reconcile') {
          return { label: 'check pending execution', output: ctx.evidenceStore
            ? reconcileEffect({ cqrRoot: ctx.cqrRoot, sessionId: ctx.sessionId, workspaceRoot }, ctx.evidenceStore, args)
            : 'ERROR: evidence unavailable' };
        }
        if (action === 'resume_run' || action === 'discard_run') {
          if (!ctx.onContinuationDecision) {
            return { label: 'active task', output: `ERROR: active_task ${action} is unavailable in this run` };
          }
          const output = ctx.onContinuationDecision(action === 'resume_run' ? 'resume' : 'discard');
          return {
            label: action === 'resume_run' ? 'previous run resumed' : 'previous run discarded',
            output,
          };
        }
        const previous = loadAgentRunMeta(ctx.cqrRoot, ctx.sessionId).activeTask ?? null;
        // Closing a task does not close its TODOs (they are model-authored). Name the open
        // ones so the model marks finished items done instead of replaying them every turn.
        const openTodoReminder = (): Record<string, unknown> => {
          const open = openTodoItems(loadAgentRunMeta(ctx.cqrRoot!, ctx.sessionId!).todoLedger);
          if (!open.length) return {};
          return {
            openTodos: open.map((todo) => `${todo.id} (${todo.status})`),
            todoNote: open.every(todo => todo.status === 'blocked')
              ? 'All remaining items are already blocked. No update needed unless their status or next action changed.'
              : 'Open items remain saved. Use todo_update only for changed items: mark finished ones done or newly blocked ones blocked. Do not resubmit unchanged items.',
          };
        };
        if (action === 'set') {
          const objective = String(args.objective || '').trim();
          const acceptance = String(args.acceptance || '').trim();
          if (!objective || !acceptance) {
            return { label: 'active task', output: 'ERROR: active_task set requires objective and acceptance' };
          }
          const open = previous?.status === 'active' || previous?.status === 'blocked' ? previous : null;
          const relation = args.relation;
          if (relation != null && relation !== 'new' && relation !== 'continue') {
            return { label: 'active task', output: 'ERROR: invalid task relation; task unchanged' };
          }
          if (relation === 'continue' && !open) {
            return { label: 'active task', output: 'ERROR: no open task to continue; set a new task' };
          }
          const parent = relation === 'continue' || (relation == null && open?.objective === objective) ? open : null;
          const omitted = args.criteria == null || (Array.isArray(args.criteria) && args.criteria.length === 0);
          const criteria = omitted ? parent?.criteria : normalizeTaskTerms(args.criteria);
          if (!omitted && (!Array.isArray(args.criteria) || !criteria || criteria.length < 2 || criteria.length !== args.criteria.length)) {
            return { label: 'active task', output: 'ERROR: supply 2-8 distinct criteria (160 chars each) or omit; task unchanged' };
          }
          const terms = args.terms == null
            ? parent?.terms ?? []
            : normalizeTaskTerms(args.terms);
          if (!terms) return { label: 'active task', output: 'ERROR: terms must be up to 8 nonempty strings of at most 160 characters each; task unchanged' };
          let issue = '';
          const sources = decisionSources(terms, args.sources, parent?.sources ?? [], ctx.decisionTurn, false, message => { issue = message; });
          if (!sources) return { label: 'active task', output: `ERROR: sources: ${issue}. Omit unavailable citations; task unchanged.` };
          const task: SessionActiveTask = {
            workId: parent?.workId ?? newWorkId(),
            criteria: criteria ?? undefined,
            updatedAt: new Date().toISOString(),
            status: 'active',
            ...(terms.length ? { terms } : {}),
            ...(sources.length ? { sources } : {}),
            objective,
            acceptance,
            relatedPaths: Array.isArray(args.related_paths)
              ? args.related_paths.map((p) => String(p)).filter(Boolean)
              : parent?.relatedPaths,
          };
          setSessionActiveTask(ctx.cqrRoot, ctx.sessionId, task, !!parent && !parent.workId);
          if (!parent) ctx.onWorkBoundary?.(false);
          ctx.taskEvidence?.setTask(parent, task);
          return { label: 'active task set', output: JSON.stringify({ ok: true, activeTask: task }) };
        }
        if (!previous) {
          return { label: 'active task', output: `ERROR: active_task ${action || '(empty)'} requires an existing task` };
        }
        if (action === 'block') {
          if (previous.status === 'done' || previous.status === 'cancelled') {
            return { label: 'active task', output: 'ERROR: cannot block a closed task' };
          }
          const blocker = String(args.blocker || '').trim();
          if (!blocker) return { label: 'active task', output: 'ERROR: active_task block requires blocker' };
          const task: SessionActiveTask = {
            ...previous,
            updatedAt: new Date().toISOString(),
            status: 'blocked',
            blocker,
          };
          setSessionActiveTask(ctx.cqrRoot, ctx.sessionId, task);
          return { label: 'active task blocked', output: JSON.stringify({ ok: true, activeTask: task }) };
        }
        if (action === 'complete') {
          if (previous.status === 'cancelled' || previous.status === 'done') {
            return { label: 'active task completion rejected', output: 'ERROR: task already closed; set a new task before completing more work' };
          }
          const completionReason = String(args.reason || '').trim();
          // File changes still need a check after the change. Work that changed no files in
          // this run (analysis, terminal/browser/database work, checking earlier changes) had
          // no way to close before and stayed reinjected every turn.
          const resolution = previous.criteria && ctx.taskEvidence?.resolveLinks(previous.criteria, args.proofs);
          const links = resolution?.links;
          if (previous.criteria && !links) {
            return { label: 'active task completion rejected', output: `ERROR: ACTIVE_TASK_COMPLETION_REQUIRES_PROOFS — ${resolution?.issue ?? 'Task evidence unavailable.'} Use eligible successful IDs from this task/run in criteria order. Reuse relevant valid checks before rechecking. Do not repeat side effects.` };
          }
          const evidence = ctx.taskEvidence?.snapshot(links);
          const mutated = (evidence?.mutatedPaths.length ?? 0) > 0;
          const witness = evidence?.witness;
          if (mutated && !witness) {
            return {
              label: 'active task completion rejected',
              output: 'ERROR: ACTIVE_TASK_COMPLETION_REQUIRES_VERIFICATION — files changed in this run but no outcome check ran after the change. Run a relevant check after the last change (read back a changed file, git_diff, diagnostics, tests, terminal, or browser), then call complete again. The task stays active; this is not a blocker.',
            };
          }
          if (!mutated && (!completionReason || !witness)) {
            return {
              label: 'active task completion rejected',
              output: 'ERROR: ACTIVE_TASK_COMPLETION_REQUIRES_EVIDENCE — this run changed no files. To complete non-file work or work checked in this run, run the check first and pass reason with the outcome and its evidence. If work remains, keep the task active and continue; this is not a blocker.',
            };
          }

          const task: SessionActiveTask = {
            ...previous,
            updatedAt: new Date().toISOString(),
            status: 'done',
            criterionEvidence: links,
            sources: undefined,
            terms: undefined,
            blocker: undefined,
            closeReason: completionReason || 'Post-change check recorded',
            completionEvidence: witness,
            relatedPaths: mutated ? evidence!.mutatedPaths : previous.relatedPaths,
          };
          setSessionActiveTask(ctx.cqrRoot, ctx.sessionId, task);
          ctx.onWorkBoundary?.(true);
          return { label: 'active task complete', output: JSON.stringify({ ok: true, activeTask: task, ...openTodoReminder() }) };
        }
        if (action === 'cancel') {
          if (previous.status === 'done' || previous.status === 'cancelled') {
            return { label: 'active task', output: 'ERROR: cannot cancel a closed task' };
          }
          const reason = String(args.reason || '').trim();
          if (!reason) return { label: 'active task', output: 'ERROR: active_task cancel requires reason' };
          const task: SessionActiveTask = {
            ...previous,
            updatedAt: new Date().toISOString(),
            status: 'cancelled',
            sources: undefined,
            terms: undefined,
            blocker: undefined,
            closeReason: reason,
          };
          setSessionActiveTask(ctx.cqrRoot, ctx.sessionId, task);
          ctx.onWorkBoundary?.(true);
          return { label: 'active task cancelled', output: JSON.stringify({ ok: true, activeTask: task, ...openTodoReminder() }) };
        }
        return { label: 'active task', output: `ERROR: unsupported active_task action: ${action}` };
      }
      case 'todo_update': {
        if (!ctx?.cqrRoot || !ctx.sessionId) {
          return { label: 'todo update', output: 'ERROR: todo_update requires a session context' };
        }
        const meta = loadAgentRunMeta(ctx.cqrRoot, ctx.sessionId);
        const update: TodoLedgerUpdate = {
          todos: Array.isArray(args.todos) ? args.todos as TodoLedgerUpdate['todos'] : [],
          retainEvidence: Array.isArray(args.retainEvidence) ? args.retainEvidence as TodoLedgerUpdate['retainEvidence'] : [],
          workingNotes: Array.isArray(args.workingNotes) ? args.workingNotes as TodoLedgerUpdate['workingNotes'] : [],
        };
        const ledger = mergeTodoLedgerUpdate(meta.todoLedger, update, meta.evidenceRecords ?? []);
        setSessionTodoLedger(ctx.cqrRoot, ctx.sessionId, ledger);
        const ids = new Set(update.todos?.map(item => String(item?.id ?? '').trim()));
        return { label: 'todo ledger updated', output: JSON.stringify({
          ok: true, updated: ledger.todos.filter(item => ids.has(item.id)).map(({ id, status }) => ({ id, status })),
          total: ledger.todos.length, open: openTodoItems(ledger).length,
          retained: ledger.retainEvidence.length, notes: ledger.workingNotes.length,
        }) };
      }
      case 'memory_propose': {
        if (!ctx?.cqrRoot || !ctx.sessionId) {
          return { label: 'memory propose', output: 'ERROR: memory_propose requires a session context' };
        }
        const scopeRaw = String(args.scope ?? '').trim();
        const scope: MemoryScope = scopeRaw === 'project' || scopeRaw === 'session' ? scopeRaw : 'global';
        const text = String(args.text ?? '').trim();
        const reason = String(args.reason ?? '').trim();
        const projectId = scope === 'project' ? ctx.memoryProjectId?.trim() || '' : '';
        try {
          const store = getUserMemoryStore(path.join(ctx.cqrRoot, 'data'));
          if (scope === 'project' && projectId) {
            store.reassignPendingProjectProposals(ctx.sessionId, projectId);
          }
          const entry = store.propose({
            text,
            scope,
            project_id: scope === 'project' ? projectId || null : null,
            session_id: scope === 'session' ? ctx.sessionId : null,
            reason: reason || null,
            source_session_id: ctx.sessionId,
          });
          return {
            label: 'memory proposed',
            output: JSON.stringify({
              ok: true,
              pending: true,
              id: entry.id,
              scope: entry.scope,
              project_id: entry.project_id ?? null,
              status: entry.status,
              guidance: 'Candidate saved as pending. It will not enter prompts until the user approves it in 메모리 관리.',
            }),
          };
        } catch (e: unknown) {
          if (e instanceof UserMemoryStoreError) {
            return { label: 'memory propose', output: JSON.stringify({ ok: false, error: e.code, message: e.message }) };
          }
          throw e;
        }
      }
      case 'evidence_read': {
        if (!ctx?.evidenceStore) {
          return { label: 'evidence read', output: 'ERROR: evidence_read requires an agent evidence context' };
        }
        const evidenceId = String(args.evidence_id ?? '').trim();
        if (evidenceId.startsWith('prior_')) {
          const { priorPage } = await import('./prior-turn-pages.js');
          return { label: 'prior chat history', output: priorPage(ctx.evidenceStore, evidenceId) };
        }
        if (!evidenceId) return { label: 'evidence read', output: 'ERROR: evidence_id is required' };
        const lines = Array.isArray(args.lines)
          ? args.lines
              .filter((line) => line && typeof line === 'object')
              .map((line) => ({
                start: Number((line as { start?: unknown }).start),
                end: Number((line as { end?: unknown }).end),
              }))
          : undefined;
        const result = ctx.evidenceStore.read({ evidenceId, ...(lines?.length ? { lines } : {}) });
        return {
          label: `evidence ${evidenceId}`,
          output: [
            `[evidence_read meta] id=${evidenceId} complete=${result.record.complete} bytes=${Buffer.byteLength(result.content, 'utf8')} sha256=${result.record.fingerprint}`,
            result.content,
          ].join('\n'),
        };
      }
      case 'task_history_search': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const query = String(args.query ?? '').trim();
        if (!query) throw new Error('query is required');
        const results = searchTaskLedger(ctx.cqrRoot, {
          query,
          limit: Number(args.limit ?? 5),
          sessionId: args.session_id ? String(args.session_id) : undefined,
          workspaceRoot: args.workspace_root ? String(args.workspace_root) : undefined,
          status: args.status ? String(args.status) as TaskLedgerStatus : undefined,
        });
        return { label: `task history search (${results.length})`, output: JSON.stringify({ query, count: results.length, results }) };
      }
      case 'task_history_detail': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const taskId = String(args.task_id ?? '').trim();
        if (!taskId) throw new Error('task_id is required');
        const section = String(args.section ?? 'summary') as TaskLedgerDetailSection;
        const detail = getTaskLedgerDetail(ctx.cqrRoot, taskId, section);
        if (!detail) throw new Error(`Task history not found: ${taskId}`);
        return { label: `task history detail (${section})`, output: JSON.stringify({ section, detail }) };
      }
      case 'list_directory': {
        const rel = typeof args.path === 'string' ? args.path : '.';
        const listed = listWorkspaceDirectory(workspaceRoot, rel, guard);
        return {
          label: `list ${listed.path}`,
          output: JSON.stringify(listed, null, 2),
        };
      }
      case 'read_file': {
        const rel = String(args.path ?? '');
        if (isOfficeBinaryPath(rel)) {
          return { label: `read ${rel}`, output: 'ERROR: OFFICE_BINARY_REQUIRES_DOCUMENT_TOOL\nExcel/PowerPoint 파일은 UTF-8 텍스트로 읽지 않습니다. Office 전용 추출 또는 승인된 버전 복사 워크플로를 사용하세요.' };
        }
        if (isBlockedBareModuleRead(workspaceRoot, rel)) {
          return {
            label: `read ${rel}`,
            output: formatBareModuleReadBlock(rel),
          };
        }
        const read = readWorkspaceFileThroughCache({
          cqrRoot: ctx?.cqrRoot,
          workspaceRoot,
          relPath: rel,
          guard,
          fresh: args.fresh === true,
          startLine: typeof args.start_line === 'number' ? args.start_line : undefined,
          endLine: typeof args.end_line === 'number' ? args.end_line : undefined,
        });
        const bytes = Buffer.byteLength(read.text, 'utf8');
        if (read.status !== 'exact') {
          return {
            label: `read ${rel}`,
            output: JSON.stringify({
              status: read.status === 'range_too_large' ? 'RANGE_TOO_LARGE' : 'selection_required',
              path: rel,
              complete: false,
              bytes: 0,
              totalLines: read.total_lines,
              returnedRanges: read.returned_ranges,
              omittedRanges: read.omitted_ranges,
              suggestedMaxLines: read.suggested_max_lines,
              outline: read.outline ?? [],
              fingerprint: read.content_sha256,
              message: read.status === 'range_too_large'
                ? 'Requested range is too large to return completely. Request smaller start_line/end_line ranges.'
                : 'Source is too large for a complete default response. Select a complete range with start_line/end_line.',
            }, null, 2),
          };
        }
        const meta = [
          '[read_file meta]',
          `path=${rel}`,
          `lines=${read.start_line}-${read.end_line}/${read.total_lines}`,
          `bytes=${bytes}`,
          `complete=${read.complete}`,
          `returnedRanges=${JSON.stringify(read.returned_ranges)}`,
          `omittedRanges=${JSON.stringify(read.omitted_ranges)}`,
          `cache=${read.cache}`,
          `stat=${read.stat_fingerprint.slice(0, 16)}`,
          `sha256=${read.content_sha256}`,
        ].join(' ') + '\n';
        return { label: `read ${rel}`, output: meta + read.text };
      }
      case 'write_file': {
        const rel = String(args.path ?? '');
        if (isOfficeBinaryPath(rel)) {
          return { label: `write ${rel}`, output: 'ERROR: OFFICE_BINARY_REQUIRES_DOCUMENT_TOOL\n텍스트 쓰기로 Office 파일을 덮어쓸 수 없습니다. 원본을 보존하고 새 버전 파일로 생성하세요.' };
        }
        const content = String(args.content ?? '');
        if (!content.trim()) {
          return {
            label: `write ${rel}`,
            output:
              'ERROR: write_file requires non-empty "content" in TOOL_CALL arguments. '
              + 'Include the full file body as a JSON string (use \\n for newlines), '
              + 'or add a fenced code block after the TOOL_CALL line.',
          };
        }
        try {
          writeWorkspaceFile(workspaceRoot, rel, content, guard, ctx?.createOnly);
        } catch (error) {
          if (!ctx?.createOnly || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          return { label: `write ${rel}`, output: `ERROR: original_required\n${rel} already exists. Read it with read_file before overwriting.` };
        }
        invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, rel);
        return {
          label: `write ${rel}`,
          output: await appendPostMutateGates(
            workspaceRoot,
            [rel],
            `Wrote ${rel} (${content.length} chars)`,
          ),
        };
      }
      case 'edit_file': {
        const rel = String(args.path ?? '');
        if (isOfficeBinaryPath(rel)) {
          return { label: `edit ${rel}`, output: 'ERROR: OFFICE_BINARY_REQUIRES_DOCUMENT_TOOL\n텍스트 편집으로 Office 파일을 수정할 수 없습니다. 원본을 보존하고 새 버전 파일로 생성하세요.' };
        }
        const oldText = String(args.old_text ?? '');
        const newText = String(args.new_text ?? '');
        const fullContent = String(args.content ?? '');
        const replaceAll = args.replace_all === true;
        if (!oldText && (newText || fullContent)) {
          const content = newText || fullContent;
          writeWorkspaceFile(workspaceRoot, rel, content, guard);
          invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, rel);
          return {
            label: `write ${rel}`,
            output: await appendPostMutateGates(
              workspaceRoot,
              [rel],
              `Wrote ${rel} (${content.length} chars)`,
            ),
          };
        }
        const result = editWorkspaceFile(
          workspaceRoot,
          rel,
          oldText,
          newText,
          guard,
          replaceAll,
        );
        const body = JSON.stringify(result);
        if (result.ok) invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, rel);
        return {
          label: `edit ${rel}`,
          output: result.ok
            ? await appendPostMutateGates(workspaceRoot, [rel], body)
            : `ERROR: edit_file_failed path=${rel}\n${body}`,
        };
      }
      case 'apply_patch': {
        const patches = resolveApplyPatchArgs(args);
        if (!patches.length) {
          return {
            label: 'apply_patch',
            output:
              'ERROR: apply_patch requires "patch" text, or "files" array, or path+edits.\n'
              + 'Format constraints: unique old_text with ≥2 context lines; atomic multi-file.\n'
              + 'Example:\n*** Begin Patch\n*** Update File: a.ts\n@@\n context\n-old\n+new\n*** End Patch',
          };
        }
        if (patches.some((patch) => isOfficeBinaryPath(patch.path) || (patch.new_path && isOfficeBinaryPath(patch.new_path)))) {
          return { label: 'apply_patch', output: 'ERROR: OFFICE_BINARY_REQUIRES_DOCUMENT_TOOL\napply_patch로 Office 바이너리를 변경할 수 없습니다. 새 버전 파일 생성 워크플로를 사용하세요.' };
        }
        const result = applyFilePatches(workspaceRoot, patches, guard);
        const body = formatApplyPatchOutput(result);
        if (!result.ok) {
          return { label: 'apply_patch', output: `ERROR: apply_patch_failed\n${body}` };
        }
        for (const applied of result.applied) {
          invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, applied.path);
        }
        const paths = result.applied
          .filter((a) => a.action !== 'delete')
          .map((a) => a.path);
        return {
          label: 'apply_patch',
          output: await appendPostMutateGates(workspaceRoot, paths, body),
        };
      }
      case 'delete_file': {
        const rel = String(args.path ?? '');
        const result = deleteWorkspaceFile(workspaceRoot, rel, guard);
        invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, rel);
        return { label: `delete ${rel}`, output: JSON.stringify(result) };
      }
      case 'rename_file': {
        const rel = String(args.path ?? '');
        const dest = String(args.new_path ?? args.to ?? '');
        const result = renameWorkspaceFile(workspaceRoot, rel, dest, guard);
        invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, rel);
        invalidateWorkspaceReadCache(ctx?.cqrRoot, workspaceRoot, dest);
        return { label: `rename ${rel}`, output: JSON.stringify(result) };
      }
      case 'search_files': {
        const query = String(args.query ?? '');
        const rel = typeof args.path === 'string' ? args.path : '.';
        const regex = args.regex === true;
        let found: Awaited<ReturnType<typeof searchWorkspaceFilesAsync>>;
        try {
          const target = args.target ?? 'content';
          if (target !== 'content') {
            if ((target !== 'file_name' && target !== 'folder_name') || regex || !query.trim()) {
              return { label: 'search', output: JSON.stringify({ ok: false, error: 'Use content, file_name or folder_name. Names require a nonempty literal query without regex.' }) };
            }
            const result = await searchWorkspaceNames(workspaceRoot, rel, query, target, ctx?.signal);
            return { label: `${target} "${query}"`, output: JSON.stringify(result) };
          }
          found = await searchWorkspaceFilesAsync(workspaceRoot, query, rel, guard, { regex, signal: ctx?.signal });
        } catch (error) {
          if ((error as { code?: unknown })?.code === 'SEARCH_ABORTED') {
            return { label: `search "${query}"`, output: JSON.stringify({
              ok: false, cancelled: true, error: 'SEARCH_CANCELLED', message: 'Search was stopped before it finished.',
            }) };
          }
          if ((error as { code?: unknown })?.code !== 'INVALID_REGEX') throw error;
          return { label: `search "${query}"`, output: JSON.stringify({
            ok: false, error: 'INVALID_REGEX', message: (error as Error).message,
          }) };
        }
        const { hits, status } = found;
        // Complete searches keep the plain hit array; partial ones say so (B15/B16).
        if (!status.indexPartial && !status.walkTimedOut) {
          return { label: `search "${query}"`, output: JSON.stringify(hits, null, 2) };
        }
        return { label: `search "${query}"`, output: JSON.stringify({
          ok: true,
          partial: true,
          ...(status.indexPartial ? { index_partial: true } : {}),
          ...(status.walkTimedOut ? { walk_timed_out: true } : {}),
          note: status.walkTimedOut
            ? 'Search stopped at its time limit; files not reached were not searched. Narrow `path` or the query.'
            : 'The token index covers only part of the workspace; remaining files were searched by a full walk.',
          hits,
        }, null, 2) };
      }
      case 'query_repo_map': {
        const query = String(args.query ?? '');
        const kind = typeof args.kind === 'string' ? args.kind : undefined;
        const maxResults =
          typeof args.max_results === 'number'
            ? args.max_results
            : typeof args.maxResults === 'number'
              ? args.maxResults
              : undefined;
        const hits = queryRepoMap(workspaceRoot, query, {
          kind: kind as
            | 'class'
            | 'function'
            | 'method'
            | 'type'
            | 'const'
            | 'interface'
            | 'enum'
            | undefined,
          maxResults,
        });
        let output = JSON.stringify({
          query,
          count: hits.length,
          authority: 'candidate_only',
          verify_with: 'read_file',
          hits,
        }, null, 2);
        if (!hits.length) {
          output += `\n\n${formatEmptyRetrievalHint(
            'query_repo_map',
            query,
            extractPathsFromUserMessage(query, 4),
          )}`;
        }
        return {
          label: `repo_map "${query}"`,
          output,
        };
      }
      case 'search_embeddings': {
        const query = String(args.query ?? '');
        const maxResults =
          typeof args.max_results === 'number'
            ? args.max_results
            : typeof args.maxResults === 'number'
              ? args.maxResults
              : 8;
        const result = await searchEmbeddingIndexAsync(workspaceRoot, query, {
          maxHits: maxResults,
          cqrRoot: ctx?.cqrRoot,
        });
        let output = JSON.stringify(
          {
            query,
            count: result.hits.length,
            engine: result.engine,
            fallback: result.fallback === true,
            authority: 'candidate_only',
            verify_with: 'read_file',
            hits: result.hits,
          },
          null,
          2,
        );
        if (!result.hits.length) {
          output += `\n\n${formatEmptyRetrievalHint(
            'search_embeddings',
            query,
            extractPathsFromUserMessage(query, 4),
          )}`;
        }
        return {
          label: `embed "${query}"`,
          output,
        };
      }
      case 'run_terminal': {
        const command = String(args.command ?? '').trim();
        if (/https?:\/\/[^\s]*대상|example\.com|--target\s*=\s*https?:\/\/[^\s]*(대상|example\.com|placeholder)/i.test(command)) {
          return {
            label: `run ${command.slice(0, 60)}`,
            output:
              'ERROR: Placeholder URL blocked. Do not run tests against https://대상-주소 / example.com. Use a real local or production URL, or skip remote HTTPS verification.',
          };
        }
        const run = await runTerminalCommandAsync(workspaceRoot, command, {
          approvedCommand: ctx?.approvedTerminalCommand,
          signal: ctx?.signal,
          onOutput: ctx?.onOutput,
          jobId: ctx?.sessionId ? `agent_${ctx.sessionId}_${normalized.id}` : undefined,
        });
        return {
          label: `run ${command.slice(0, 60)}`,
          output: formatRunTerminalOutput(run),
        };
      }
      case 'run_tests': {
        const command = typeof args.command === 'string' ? args.command : undefined;
        const output = await runWorkspaceTestsAsync(workspaceRoot, { command, signal: ctx?.signal, onOutput: ctx?.onOutput,
          jobId: ctx?.sessionId ? `agent_${ctx.sessionId}_${normalized.id}` : undefined });
        return { label: 'run_tests', output };
      }
      case 'run_diagnostics': {
        const command = typeof args.command === 'string' ? args.command : undefined;
        let changedPaths: string[] | undefined;
        if (ctx?.cqrRoot && ctx.sessionId) {
          const meta = loadAgentRunMeta(ctx.cqrRoot, ctx.sessionId);
          if (meta?.mutatedPaths?.length) changedPaths = meta.mutatedPaths;
        }
        const output = await runWorkspaceDiagnosticsAsync(workspaceRoot, { command, changedPaths, signal: ctx?.signal, onOutput: ctx?.onOutput,
          jobId: ctx?.sessionId ? `agent_${ctx.sessionId}_${normalized.id}` : undefined });
        return { label: 'run_diagnostics', output };
      }
      case 'workspace_checkpoint': {
        const cqrRoot = ctx?.cqrRoot;
        if (!cqrRoot) {
          return {
            label: 'workspace_checkpoint',
            output: 'ERROR: cqrRoot missing — cannot store checkpoint',
          };
        }
        const label = typeof args.label === 'string' ? args.label : undefined;
        const paths = Array.isArray(args.paths)
          ? args.paths.map((p) => String(p)).filter((p) => p.trim())
          : [];
        if (!paths.length) {
          return {
            label: 'workspace_checkpoint',
            output:
              'ERROR: paths required — list the files you will edit (full-tree snapshot is disabled to avoid multi-minute lag). Example: paths=["ui/workspace/src/components/EditorPane.tsx"]',
          };
        }
        const meta = createWorkspaceCheckpoint(workspaceRoot, cqrRoot, {
          sessionKey: ctx?.sessionId ?? 'default',
          label,
          paths,
          guard,
        });
        return {
          label: `checkpoint ${meta.id}`,
          output: JSON.stringify(meta, null, 2),
        };
      }
      case 'workspace_rollback': {
        const cqrRoot = ctx?.cqrRoot;
        if (!cqrRoot) {
          return {
            label: 'workspace_rollback',
            output: 'ERROR: cqrRoot missing — cannot rollback',
          };
        }
        const checkpointId = String(args.checkpoint_id ?? args.id ?? '').trim();
        const confirm = args.confirm === true;
        const sessionKey = ctx?.sessionId ?? 'default';
        const paths = Array.isArray(args.paths)
          ? args.paths.map((p) => String(p)).filter((p) => p.trim())
          : [];
        // Auto checkpoints are never shown to the model, so an unknown or empty id
        // answers with the ids this conversation can roll back to.
        const known = listWorkspaceCheckpoints(cqrRoot, sessionKey);
        if (!known.some((m) => m.id === checkpointId)) {
          return {
            label: 'workspace_rollback',
            output: JSON.stringify(
              {
                ok: false,
                error: checkpointId
                  ? `checkpoint not found: ${checkpointId}`
                  : 'checkpoint_id required',
                available_checkpoints: known
                  .slice(-5)
                  .reverse()
                  .map((m) => ({
                    id: m.id,
                    created_at: m.createdAt,
                    label: m.label,
                    stored_files: m.fileCount,
                    created_paths: (m.absentPaths ?? []).length,
                  })),
                hint: 'Pick an id from available_checkpoints (newest first) and call again.',
              },
              null,
              2,
            ),
          };
        }
        // No paths: undo the whole checkpoint, including files created after it.
        // With paths: undo only those (a renamed file brings its other path along).
        const output = rollbackWorkspaceCheckpoint(workspaceRoot, cqrRoot, checkpointId, {
          sessionKey,
          confirm,
          guard,
          ...(paths.length ? { paths } : { removeCreated: true }),
        });
        return { label: `rollback ${checkpointId}`, output };
      }
      case 'git_status': {
        const output = await gitStatus(workspaceRoot);
        return { label: 'git status', output };
      }
      case 'git_init': {
        const output = await gitInit(workspaceRoot, args.confirm === true);
        return { label: 'git init', output };
      }
      case 'git_sync_preview': {
        const fetch = args.fetch === false ? false : true;
        const remote = typeof args.remote === 'string' ? args.remote : undefined;
        const output = await gitSyncPreview(workspaceRoot, { fetch, remote });
        return { label: 'git sync preview', output };
      }
      case 'git_diff': {
        const rel = typeof args.path === 'string' ? args.path : undefined;
        const staged = args.staged === true;
        const range = typeof args.range === 'string' ? args.range : undefined;
        const output = await gitDiff(workspaceRoot, rel, staged, range);
        return {
          label: range ? `git diff ${range}` : rel ? `git diff ${rel}` : 'git diff',
          output,
        };
      }
      case 'git_log': {
        const range = typeof args.range === 'string' ? args.range : undefined;
        const max = typeof args.max === 'number' ? args.max : undefined;
        const output = await gitLog(workspaceRoot, { range, max });
        return { label: range ? `git log ${range}` : 'git log', output };
      }
      case 'debug_log_read': {
        if (ctx?.workspaceBehavior !== 'debug') {
          return { label: 'debug log', output: 'ERROR: debug_log_read is available only in Debug mode' };
        }
        if (!ctx.sessionId) {
          return { label: 'debug log', output: 'ERROR: debug_log_read requires a session context' };
        }
        if (args.action === 'mark') {
          const label = typeof args.label === 'string' ? args.label : undefined;
          const r = markDebugLog(workspaceRoot, ctx.sessionId, label);
          return {
            label: 'debug log mark',
            output: `[debug_log_read mark] file=${r.file} mark_ts=${new Date(r.mark_ts).toISOString()} records_before=${r.records_before} — reproduce now; action=read returns only records after this mark.`,
          };
        }
        if (args.action === 'request_repro') {
          // Reached only after the user pressed 재현 완료; the mark was written before the card.
          const body = readDebugLog(workspaceRoot, ctx.sessionId, {
            since: 'mark',
            contains: typeof args.contains === 'string' ? args.contains : undefined,
            max: typeof args.max === 'number' ? args.max : undefined,
          });
          return {
            label: 'debug repro',
            output: `[debug_log_read repro] user confirmed the reproduction is done; records below are from it.\n${body}`,
          };
        }
        const output = readDebugLog(workspaceRoot, ctx.sessionId, {
          since: args.since === 'all' ? 'all' : 'mark',
          contains: typeof args.contains === 'string' ? args.contains : undefined,
          skip: typeof args.skip === 'number' ? args.skip : undefined,
          max: typeof args.max === 'number' ? args.max : undefined,
        });
        return { label: 'debug log read', output };
      }
      case 'remote_git_inspect': {
        const action =
          typeof args.action === 'string' ? args.action : undefined;
        const repo = typeof args.repo === 'string' ? args.repo : undefined;
        const url = typeof args.url === 'string' ? args.url : undefined;
        const max = typeof args.max === 'number' ? args.max : undefined;
        const output = await remoteGitInspect(workspaceRoot, {
          action: action as 'ensure_full' | 'unshallow' | 'log' | 'count' | 'status' | undefined,
          repo,
          url,
          max,
        });
        return { label: `remote_git_inspect ${action || 'ensure_full'}`, output };
      }
      case 'repomix_pack': {
        const extra = Array.isArray(args.args) ? args.args.map(String) : undefined;
        const result = await runRepomixSidecarAsync({ workspaceRoot, args: extra });
        return { label: 'repomix_pack', output: JSON.stringify(result, null, 2) };
      }
      case 'ast_grep_search': {
        const pattern = String(args.pattern ?? '').trim();
        if (!pattern) {
          return {
            label: 'ast_grep_search',
            output: JSON.stringify({ ok: false, error: 'pattern required' }),
          };
        }
        const lang = typeof args.lang === 'string' ? args.lang : undefined;
        const result = await runAstGrepSidecarAsync({ workspaceRoot, pattern, lang });
        return { label: 'ast_grep_search', output: JSON.stringify(result, null, 2) };
      }
      case 'markitdown_convert': {
        const rel = String(args.path ?? '').trim();
        if (!rel) {
          return {
            label: 'markitdown_convert',
            output: JSON.stringify({ ok: false, error: 'path required' }),
          };
        }
        const abs = resolveDevWorkspaceReadPath(workspaceRoot, rel);
        if (!existsSync(abs)) {
          return {
            label: 'markitdown_convert',
            output: JSON.stringify({ ok: false, error: 'FILE_NOT_FOUND', path: abs }),
          };
        }
        const startChar = typeof args.start_char === 'number' ? args.start_char : undefined;
        const maxChars = typeof args.max_chars === 'number' ? args.max_chars : undefined;
        // Word/PDF are read by Core (the bundled MarkItDown has no docx/pdf extras).
        const result = isCoreConvertedDocument(abs)
          ? await convertCoreDocument(abs, { startChar, maxChars })
          : await runMarkitdownSidecarAsync({ filePath: abs, cqrRoot: ctx?.cqrRoot, startChar, maxChars });
        // First page only: formulas / hidden sheets / headers that markdown drops.
        let structure: string | null = null;
        if (!startChar && supportsOfficeStructure(abs)) {
          try {
            structure = await describeOfficeStructure(readFileSync(abs), abs);
          } catch {
            structure = null;
          }
        }
        const payload = structure ? { ...result, structure } : result;
        return { label: 'markitdown_convert', output: JSON.stringify(payload, null, 2) };
      }
      case 'git_history_tree': {
        const max = typeof args.max === 'number' ? args.max : undefined;
        const all = args.all === true;
        const first_parent = args.first_parent === true;
        const pathArg = typeof args.path === 'string' ? args.path : undefined;
        const range = typeof args.range === 'string' ? args.range : undefined;
        const output = await gitHistoryTree(workspaceRoot, {
          max,
          all,
          first_parent,
          path: pathArg,
          range,
        });
        return { label: 'git history tree', output };
      }
      case 'git_show': {
        const ref = typeof args.ref === 'string' ? args.ref : undefined;
        const pathArg = typeof args.path === 'string' ? args.path : undefined;
        const stat_only = args.stat_only === true;
        const output = await gitShow(workspaceRoot, { ref, path: pathArg, stat_only });
        return { label: `git show ${ref ?? 'HEAD'}`, output };
      }
      case 'git_blame': {
        const pathArg = String(args.path ?? '');
        const max = typeof args.max === 'number' ? args.max : undefined;
        const output = await gitBlame(workspaceRoot, pathArg, { max });
        return { label: `git blame ${pathArg}`, output };
      }
      case 'git_branch': {
        const action = typeof args.action === 'string' ? (args.action as 'list' | 'create') : undefined;
        const name = typeof args.name === 'string' ? args.name : undefined;
        const all = args.all === true;
        const confirm = args.confirm === true;
        const output = await gitBranch(workspaceRoot, { action, name, all, confirm });
        return { label: action === 'create' ? 'git branch create' : 'git branch', output };
      }
      case 'git_switch': {
        const branch = String(args.branch ?? '');
        const confirm = args.confirm === true;
        const create = args.create === true;
        const force_dirty = args.force_dirty === true;
        const output = await gitSwitch(workspaceRoot, { branch, confirm, create, force_dirty });
        return { label: `git switch ${branch}`, output };
      }
      case 'git_stage': {
        const paths = Array.isArray(args.paths) ? args.paths.map((p) => String(p)) : undefined;
        const all_tracked = args.all_tracked === true;
        const unstage = args.unstage === true;
        const output = await gitStage(workspaceRoot, { paths, all_tracked, unstage });
        return { label: unstage ? 'git unstage' : 'git stage', output };
      }
      case 'git_restore': {
        const paths = Array.isArray(args.paths) ? args.paths.map((p) => String(p)) : [];
        const mode =
          args.mode === 'staged' || args.mode === 'both' || args.mode === 'worktree'
            ? args.mode
            : 'worktree';
        const confirm = args.confirm === true;
        const output = await gitRestore(workspaceRoot, { paths, mode, confirm });
        return { label: 'git restore', output };
      }
      case 'git_stash': {
        const action =
          args.action === 'push' || args.action === 'pop' || args.action === 'drop' || args.action === 'list'
            ? args.action
            : 'list';
        const message = typeof args.message === 'string' ? args.message : undefined;
        const confirm = args.confirm === true;
        const index = typeof args.index === 'number' ? args.index : undefined;
        const output = await gitStash(workspaceRoot, { action, message, confirm, index });
        return { label: `git stash ${action}`, output };
      }
      case 'git_fetch': {
        const remote = typeof args.remote === 'string' ? args.remote : undefined;
        const prune = args.prune === true;
        const unshallow = args.unshallow === true;
        const repo = typeof args.repo === 'string' ? args.repo : undefined;
        const output = await gitFetch(workspaceRoot, { remote, prune, unshallow, repo });
        return { label: unshallow ? 'git fetch --unshallow' : 'git fetch', output };
      }
      case 'git_pull': {
        const confirm = args.confirm === true;
        const remote = typeof args.remote === 'string' ? args.remote : undefined;
        const branch = typeof args.branch === 'string' ? args.branch : undefined;
        const output = await gitPull(workspaceRoot, { confirm, remote, branch });
        return { label: 'git pull', output };
      }
      case 'git_push': {
        const confirm = args.confirm === true;
        const remote = typeof args.remote === 'string' ? args.remote : undefined;
        const branch = typeof args.branch === 'string' ? args.branch : undefined;
        const set_upstream = args.set_upstream === true;
        const output = await gitPush(workspaceRoot, { confirm, remote, branch, set_upstream });
        return { label: 'git push', output };
      }
      case 'git_commit': {
        const message = String(args.message ?? '');
        const confirm = args.confirm === true;
        const paths = Array.isArray(args.paths)
          ? args.paths.map((p) => String(p))
          : undefined;
        const output = await gitCommit(workspaceRoot, message, { confirm, paths });
        return { label: 'git commit', output };
      }
      case 'plugin_list': {
        const cqrRoot = ctx?.cqrRoot;
        if (!cqrRoot) {
          return {
            label: 'plugin_list',
            output: JSON.stringify({ ok: false, error: 'cqrRoot missing' }, null, 2),
          };
        }
        return { label: 'plugin list', output: formatPluginListJson(cqrRoot) };
      }
      case 'plugin_scaffold': {
        const id = typeof args.id === 'string' ? args.id : undefined;
        const purpose = typeof args.purpose === 'string' ? args.purpose : undefined;
        const risk =
          args.risk === 'write' || args.risk === 'network' || args.risk === 'read'
            ? args.risk
            : undefined;
        return {
          label: 'plugin scaffold',
          output: scaffoldAgentPlugin({ id, purpose, risk }),
        };
      }
      case 'plugin_install': {
        const cqrRoot = ctx?.cqrRoot;
        if (!cqrRoot) {
          return {
            label: 'plugin_install',
            output: JSON.stringify({ ok: false, error: 'cqrRoot missing' }, null, 2),
          };
        }
        const template_id = typeof args.template_id === 'string' ? args.template_id : undefined;
        if (template_id) {
          const output = installAgentPluginFromTemplate(cqrRoot, {
            template_id,
            id: typeof args.id === 'string' ? args.id : undefined,
            confirm: args.confirm === true,
          });
          return { label: 'plugin install', output };
        }
        const toolJson =
          typeof args.tool_json === 'string'
            ? args.tool_json
            : args.tool_json && typeof args.tool_json === 'object'
              ? (args.tool_json as Record<string, unknown>)
              : undefined;
        const output = installAgentPlugin(cqrRoot, {
          id: String(args.id ?? ''),
          confirm: args.confirm === true,
          tool_json: toolJson,
          run_source: typeof args.run_source === 'string' ? args.run_source : '',
          created_by: 'agent',
        });
        return { label: 'plugin install', output };
      }
      case 'plugin_set_enabled': {
        const cqrRoot = ctx?.cqrRoot;
        if (!cqrRoot) {
          return {
            label: 'plugin_set_enabled',
            output: JSON.stringify({ ok: false, error: 'cqrRoot missing' }, null, 2),
          };
        }
        const output = setAgentPluginEnabled(cqrRoot, {
          id: String(args.id ?? ''),
          enabled: args.enabled === true,
          confirm: args.confirm === true,
        });
        return { label: 'plugin set_enabled', output };
      }
      case 'ssh_list_servers': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const servers = await listSshServerSummaries(ctx.cqrRoot);
        return {
          label: `ssh servers (${servers.length})`,
          output: JSON.stringify({
            count: servers.length,
            servers,
            ...(servers.length ? {} : { note: 'No SSH server is registered. The user adds one in Settings > SSH 서버.' }),
          }),
        };
      }
      case 'ssh_exec': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        // v1: folder-bound Agent chats only. Approval itself is enforced by the step loop.
        if (ctx.fileAccess === 'none' || ctx.workspaceBehavior === 'plan') {
          return { label: 'ssh_exec', output: 'ERROR: SSH_NOT_AVAILABLE — ssh_exec runs only in an Agent-mode chat bound to a work folder.' };
        }
        const serverId = String(args.server_id ?? '').trim();
        const command = String(args.command ?? '').trim();
        const label = `ssh ${serverId || '?'}: ${command.slice(0, 80)}`;
        try {
          const result = await execSshCommand(ctx.cqrRoot, {
            serverId,
            command,
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
            signal: ctx.signal,
            onOutput: ctx.onOutput,
          });
          return { label, output: JSON.stringify({ ...result, ok: result.state === 'ok' && result.exitCode === 0 }) };
        } catch (error) {
          if (error instanceof SshError) return { label, output: `ERROR: ${error.code} — ${error.message}` };
          throw error;
        }
      }
      case 'dataset_query': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        // Read-only: deployed definitions + shared-folder snapshot; no path, network or SSH.
        return runDatasetQueryTool(ctx.cqrRoot, args);
      }
      case 'org_context_read': {
        if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
        const sourceId = typeof args.source_id === 'string' ? args.source_id.trim().toLowerCase() : '';
        if (!sourceId) {
          const sources = listPersistedOrganizationContextDocs(ctx.cqrRoot);
          return {
            label: 'org_context_read (list)',
            output: JSON.stringify({
              ok: true,
              sources,
              note: sources.length
                ? 'Pass source_id with query or start_line/end_line to inspect a reference document.'
                : 'No organization reference documents are cached in this environment.',
            }, null, 2),
          };
        }
        const doc = readPersistedOrganizationContextDoc(ctx.cqrRoot, sourceId);
        if (!doc) {
          const available = listPersistedOrganizationContextDocs(ctx.cqrRoot).map((s) => s.id);
          return {
            label: `org_context_read ${sourceId}`,
            output: JSON.stringify({
              ok: false,
              error: `Unknown or uncached source_id: ${sourceId}`,
              available_sources: available,
            }, null, 2),
          };
        }
        const result = queryOrganizationContextDoc(doc.meta, doc.content, {
          query: typeof args.query === 'string' ? args.query : undefined,
          start_line: typeof args.start_line === 'number' ? args.start_line : undefined,
          end_line: typeof args.end_line === 'number' ? args.end_line : undefined,
          max_lines: typeof args.max_lines === 'number' ? args.max_lines : undefined,
        });
        const qLabel = typeof args.query === 'string' && args.query.trim()
          ? `${sourceId} "${args.query.trim().slice(0, 32)}"`
          : Number.isFinite(args.start_line)
            ? `${sourceId} L${args.start_line}-${args.end_line ?? ''}`
            : sourceId;
        return {
          label: `org_context_read ${qLabel}`,
          output: JSON.stringify(result, null, 2),
        };
      }
      case 'save_web_asset': {
        const cqrRoot = ctx?.cqrRoot;
        const sessionId = ctx?.sessionId;
        if (!cqrRoot || !sessionId) {
          return {
            label: 'save_web_asset',
            output: JSON.stringify({ ok: false, error: 'session context missing' }, null, 2),
          };
        }
        const result = await saveWebAsset({
          cqrRoot,
          sessionId,
          sourceUrl: String(args.url ?? ''),
          filename: typeof args.filename === 'string' ? args.filename : undefined,
          allowLocalhost: ctx.allowLocalhost === true,
        });
        return { label: `save_web_asset ${result.url ?? result.error ?? ''}`, output: JSON.stringify({ ...result,
          ...(result.ok ? { image_guidance: '이미지는 아직 시각 입력으로 전달되지 않았습니다. 이미지라면 image_get에 반환된 path를 넣어 조회하세요.' } : {}),
        }, null, 2) };
      }
      case 'image_get': {
        const input = String(args.path ?? '');
        const image = readToolImage(workspaceRoot, input, ctx);
        return { label: `image_get ${input}`, output: JSON.stringify({ ok: true, path: input,
          note: '이미지를 다음 모델 요청의 시각 입력으로 전달합니다. 이미지 미지원 모델에서는 지원 모델로 변경하세요.' }), followUpImage: image };
      }
      case 'conversation_image_get': {
        const cqrRoot = ctx?.cqrRoot;
        const sessionId = ctx?.sessionId;
        if (!cqrRoot || !sessionId) {
          return {
            label: 'conversation_image_get',
            output: JSON.stringify({ ok: false, error: 'session context missing' }, null, 2),
          };
        }
        const attachmentId = String(args.attachment_id ?? '').trim();
        if (!attachmentId) {
          return {
            label: 'conversation_image_get',
            output: JSON.stringify({ ok: false, error: 'attachment_id required' }, null, 2),
          };
        }
        const generatedFile = generatedImageFileOfId(attachmentId);
        if (attachmentId.startsWith(GENERATED_IMAGE_ID_PREFIX)) {
          // Generated images live in this session's output folder only; other sessions are not reachable.
          const segment = safeSessionSegment(sessionId);
          const abs = generatedFile ? path.join(cqrRoot, 'data', 'outputs', 'images', segment, generatedFile) : '';
          let bytes: Buffer | null = null;
          try { bytes = abs ? readFileSync(abs) : null; } catch { bytes = null; }
          const ext = generatedFile?.split('.').pop()?.toLowerCase() ?? '';
          const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
          const validation = validateConversationImage(bytes ? { mime, size_bytes: bytes.length } : null, CONVERSATION_IMAGE_MAX_BYTES);
          if (!bytes || !validation.ok) {
            return {
              label: `conversation_image_get ${validation.reason ?? 'missing'}`,
              output: JSON.stringify(
                { ok: false, attachment_id: attachmentId, reason: validation.reason ?? 'missing', error: validation.detail ?? 'generated image not found in this session' },
                null,
                2,
              ),
            };
          }
          return {
            label: `conversation_image_get ${generatedFile}`,
            output: JSON.stringify(
              {
                ok: true,
                attachment_id: attachmentId,
                filename: generatedFile,
                mime,
                size_bytes: bytes.length,
                generated: true,
                note: 'Generated image is attached to your next step as a multimodal image.',
              },
              null,
              2,
            ),
            followUpImage: `data:${mime};base64,${bytes.toString('base64')}`,
          };
        }
        const svc = new AttachmentService(
          path.join(cqrRoot, 'data', 'attachments'),
          cqrRoot,
          CONVERSATION_IMAGE_MAX_BYTES,
        );
        // Session-scoped lookup: a null record means missing or foreign to this session.
        const rec = svc.get(attachmentId, sessionId);
        const validation = validateConversationImage(rec, CONVERSATION_IMAGE_MAX_BYTES);
        if (!validation.ok || !rec) {
          return {
            label: `conversation_image_get ${validation.reason ?? 'rejected'}`,
            output: JSON.stringify(
              { ok: false, attachment_id: attachmentId, reason: validation.reason, error: validation.detail },
              null,
              2,
            ),
          };
        }
        const bytes = svc.readBytes(attachmentId, sessionId);
        if (!bytes) {
          return {
            label: 'conversation_image_get missing',
            output: JSON.stringify(
              { ok: false, attachment_id: attachmentId, reason: 'missing', error: 'attachment bytes unavailable' },
              null,
              2,
            ),
          };
        }
        const dataUrl = `data:${rec.mime};base64,${bytes.toString('base64')}`;
        return {
          label: `conversation_image_get ${rec.original_name}`,
          output: JSON.stringify(
            {
              ok: true,
              attachment_id: attachmentId,
              filename: rec.original_name,
              mime: rec.mime,
              size_bytes: rec.size_bytes,
              note: 'Original image is attached to your next step as a multimodal image.',
            },
            null,
            2,
          ),
          followUpImage: dataUrl,
        };
      }
      case 'browser_targets': {
        const bridge = getVisibleBrowserBridge();
        let visible: Record<string, unknown> = {
          id: 'visible-browser', kind: 'visible', connected: false, available: false,
        };
        if (bridge?.isConnected()) {
          try {
            visible = await bridge.request('targets');
          } catch (error) {
            visible = {
              id: 'visible-browser', kind: 'visible', available: false,
              ...bridge.status(), error: error instanceof Error ? error.message : String(error),
            };
          }
        }
        const isolated = {
          id: 'isolated-browser', kind: 'isolated', connected: Boolean(ctx?.browserSession),
          available: Boolean(ctx?.browserSession || ctx?.getIsolatedBrowserSession),
        };
        return { label: 'browser targets', output: JSON.stringify({ targets: [visible, isolated] }, null, 2) };
      }
      case 'browser_lock': {
        assertVisibleBrowserAllowed(ctx);
        if (args.target !== 'visible') throw new Error('BROWSER_LOCK_TARGET_MUST_BE_VISIBLE');
        const bridge = getVisibleBrowserBridge();
        if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
        const tabId = visibleTabId(args);
        const owner = ctx?.sessionId ?? 'default';
        const lease = bridge.lockFor(owner, tabId);
        try {
          await bridge.request('tab.control.acquire', { tab_id: lease.tab_id, owner });
        } catch (error) {
          bridge.unlockFor(owner, lease.tab_id);
          throw error;
        }
        return { label: 'browser lock visible', output: JSON.stringify(lease, null, 2) };
      }
      case 'browser_unlock': {
        assertVisibleBrowserAllowed(ctx);
        if (args.target !== 'visible') throw new Error('BROWSER_UNLOCK_TARGET_MUST_BE_VISIBLE');
        const bridge = getVisibleBrowserBridge();
        if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
        const tabId = visibleTabId(args);
        const owner = ctx?.sessionId ?? 'default';
        const resolvedTabId = tabId ?? 'main';
        await bridge.request('tab.control.release', { tab_id: resolvedTabId, owner });
        return { label: 'browser unlock visible', output: JSON.stringify(bridge.unlockFor(owner, resolvedTabId), null, 2) };
      }
      case 'browser_snapshot': {
        const target = browserExecutionTarget(args, ctx);
        if (target === 'visible') {
          assertVisibleBrowserAllowed(ctx);
          const bridge = getVisibleBrowserBridge();
          if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
          const snapshot = await bridge.request('snapshot', withVisibleTab(args));
          const blockedSnapshot = visibleBlockedOutput(snapshot, ctx?.allowLocalhost === true);
          if (blockedSnapshot) return { label: 'browser snapshot visible blocked', output: blockedSnapshot };
          return { label: 'browser snapshot visible', output: JSON.stringify(snapshot, null, 2) };
        }
        const session = await isolatedBrowserSession(args, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const snapshot = await session.snapshot();
        return { label: 'browser snapshot isolated', output: JSON.stringify(snapshot, null, 2) };
      }
      case 'browser_navigate': {
        const target = browserExecutionTarget(args, ctx);
        const url = String(args.url ?? '');
        if (isPlaceholderNavUrl(url)) {
          return {
            label: `navigate ${url}`,
            output: 'ERROR: Placeholder URL blocked (대상-주소 / example.com). Navigate only to local HTTP or a real production URL.',
          };
        }
        if (target === 'visible') {
          assertVisibleBrowserAllowed(ctx);
          const bridge = getVisibleBrowserBridge();
          if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
          const tabId = visibleTabId(args);
          await ensureVisibleLock(args, ctx, bridge, tabId);
          const parsed = assertAllowedBrowserUrl(url, { allowLocalhost: ctx?.allowLocalhost === true });
          const result = await bridge.request('navigate', withVisibleTab(args, { url: parsed.toString() }));
          const blockedNav = visibleBlockedOutput(result, ctx?.allowLocalhost === true);
          if (blockedNav) return { label: `navigate visible blocked ${url}`, output: blockedNav };
          return { label: `navigate visible ${url}`, output: JSON.stringify(result, null, 2) };
        }
        const session = await isolatedBrowserSession(args, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const nav = await session.navigate(url);
        return { label: `navigate isolated ${url}`, output: JSON.stringify(nav, null, 2) };
      }
      case 'browser_screenshot': {
        const target = browserExecutionTarget(args, ctx);
        if (target === 'visible') {
          assertVisibleBrowserAllowed(ctx);
          const bridge = getVisibleBrowserBridge();
          if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
          if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
          const result = await bridge.request('screenshot', withVisibleTab(args));
          const blockedShot = visibleBlockedOutput(result, ctx?.allowLocalhost === true);
          if (blockedShot) return { label: 'screenshot visible blocked', output: blockedShot };
          const image = typeof result.image_base64 === 'string' ? result.image_base64 : '';
          if (!image) throw new Error('VISIBLE_BROWSER_SCREENSHOT_EMPTY');
          const sid = (ctx.sessionId?.trim() || 'session').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'session';
          const requested = typeof args.path === 'string' ? path.basename(args.path) : '';
          const filename = requested || `screenshot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
          const dir = path.join(ctx.cqrRoot, 'data', 'outputs', 'browser', sid);
          mkdirSync(dir, { recursive: true });
          const absolute = path.join(dir, filename.toLowerCase().endsWith('.png') ? filename : `${filename}.png`);
          writeFileSync(absolute, Buffer.from(image, 'base64'));
          const relative = path.relative(ctx.cqrRoot, absolute).split(path.sep).join('/');
          const shot = { path: absolute, relative, url: `/${relative}`, page_url: result.url };
          try {
            return { label: `screenshot ${relative}`, output: JSON.stringify({ ...shot, image_attached: true }, null, 2),
              followUpImage: toolImageFromBase64(image, 'image/png') };
          } catch (error) {
            return { label: `screenshot ${relative}`, output: JSON.stringify({ ...shot, image_attached: false,
              image_error: error instanceof Error ? error.message : String(error),
              guidance: '파일은 저장됐지만 시각 입력은 전달되지 않았습니다. 이미지를 축소한 뒤 image_get으로 조회하세요.' }, null, 2) };
          }
        }
        const session = await isolatedBrowserSession(args, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const rel = typeof args.path === 'string' ? args.path : undefined;
        const shot = await session.screenshot(workspaceRoot, rel, ctx?.sessionId, guard);
        try {
          return { label: `screenshot ${shot.relative}`, output: JSON.stringify({ ...shot, image_attached: true }, null, 2),
            followUpImage: readToolImage(workspaceRoot, shot.path, ctx) };
        } catch (error) {
          return { label: `screenshot ${shot.relative}`, output: JSON.stringify({ ...shot, image_attached: false,
            image_error: error instanceof Error ? error.message : String(error),
            guidance: '파일은 저장됐지만 시각 입력은 전달되지 않았습니다. 이미지를 축소한 뒤 image_get으로 조회하세요.' }, null, 2) };
        }
      }
      case 'browser_click': {
        const target = browserExecutionTarget(args, ctx);
        if (target === 'visible') {
          assertVisibleBrowserAllowed(ctx);
          const bridge = getVisibleBrowserBridge();
          if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
          const tabId = visibleTabId(args);
          await ensureVisibleLock(args, ctx, bridge, tabId);
          const result = await bridge.request('click', withVisibleTab(args, {
            snapshot_id: String(args.snapshot_id ?? ''), ref: String(args.ref ?? ''),
          }));
          const blockedClick = visibleBlockedOutput(result, ctx?.allowLocalhost === true);
          if (blockedClick) return { label: `click visible blocked ${String(args.ref ?? '')}`, output: blockedClick };
          return { label: `click visible ${String(args.ref ?? '')}`, output: JSON.stringify(result, null, 2) };
        }
        const session = await isolatedBrowserSession(args, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const selector = String(args.selector ?? '');
        if (!selector) throw new Error('BROWSER_SELECTOR_REQUIRED');
        return { label: `click isolated ${selector}`, output: await session.click(selector) };
      }
      case 'browser_drag': {
        const target = browserExecutionTarget(args, ctx);
        const targetPosition = args.target_position === 'before' || args.target_position === 'after'
          ? args.target_position
          : 'center';
        if (target === 'visible') {
          assertVisibleBrowserAllowed(ctx);
          const bridge = getVisibleBrowserBridge();
          if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
          const tabId = visibleTabId(args);
          await ensureVisibleLock(args, ctx, bridge, tabId);
          const result = await bridge.request('drag', withVisibleTab(args, {
            snapshot_id: String(args.snapshot_id ?? ''),
            source_ref: String(args.source_ref ?? ''),
            target_ref: String(args.target_ref ?? ''),
            target_position: targetPosition,
          }));
          const blockedDrag = visibleBlockedOutput(result, ctx?.allowLocalhost === true);
          if (blockedDrag) return { label: 'drag visible blocked', output: blockedDrag };
          return {
            label: `drag visible ${String(args.source_ref ?? '')} -> ${String(args.target_ref ?? '')}`,
            output: JSON.stringify(result, null, 2),
          };
        }
        const session = await isolatedBrowserSession(args, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const sourceSelector = String(args.source_selector ?? '');
        const targetSelector = String(args.target_selector ?? '');
        if (!sourceSelector || !targetSelector) throw new Error('BROWSER_DRAG_SELECTORS_REQUIRED');
        return {
          label: `drag isolated ${sourceSelector} -> ${targetSelector}`,
          output: await session.drag(sourceSelector, targetSelector),
        };
      }
      case 'browser_fill': {
        const target = browserExecutionTarget(args, ctx);
        const value = String(args.value ?? '');
        if (target === 'visible') {
          assertVisibleBrowserAllowed(ctx);
          const bridge = getVisibleBrowserBridge();
          if (!bridge?.isConnected()) throw new Error('VISIBLE_BROWSER_NOT_CONNECTED');
          const tabId = visibleTabId(args);
          await ensureVisibleLock(args, ctx, bridge, tabId);
          const result = await bridge.request('fill', withVisibleTab(args, {
            snapshot_id: String(args.snapshot_id ?? ''), ref: String(args.ref ?? ''), value,
          }));
          const blockedFill = visibleBlockedOutput(result, ctx?.allowLocalhost === true);
          if (blockedFill) return { label: `fill visible blocked ${String(args.ref ?? '')}`, output: blockedFill };
          return { label: `fill visible ${String(args.ref ?? '')}`, output: JSON.stringify(result, null, 2) };
        }
        const session = await isolatedBrowserSession(args, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const selector = String(args.selector ?? '');
        if (!selector) throw new Error('BROWSER_SELECTOR_REQUIRED');
        return { label: `fill isolated ${selector}`, output: await session.fill(selector, value) };
      }
      case 'browser_evaluate': {
        if (args.target === 'visible') throw new Error('VISIBLE_BROWSER_RAW_EVALUATE_FORBIDDEN');
        const session = await isolatedBrowserSession({ ...args, target: 'isolated' }, ctx);
        if (!session) throw new Error('ISOLATED_BROWSER_NOT_AVAILABLE');
        const expression = String(args.expression ?? '');
        const result = await session.evaluate(expression);
        return { label: 'evaluate isolated', output: result };
      }
      case 'browser_scroll': {
        const direction = String(args.direction ?? 'down');
        if (!['up', 'down', 'to-element', 'to-text'].includes(direction)) throw new Error('BROWSER_SCROLL_DIRECTION_INVALID');
        const visible = await runVisibleExtendedBrowserTool('scroll', args, ctx,
          { direction, ...pickVisibleArgs(args, ['amount', 'text', ...VISIBLE_ELEMENT_KEYS]) }, `scroll ${direction}`);
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const output = await session.scroll({
          direction: direction as 'up' | 'down' | 'to-element' | 'to-text',
          amount: typeof args.amount === 'number' ? args.amount : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
        });
        return { label: `scroll isolated ${direction}`, output };
      }
      case 'browser_wait': {
        const state = ['attached', 'visible', 'hidden', 'detached'].includes(String(args.state))
          ? args.state as 'attached' | 'visible' | 'hidden' | 'detached'
          : undefined;
        const visible = await runVisibleExtendedBrowserTool('wait', args, ctx,
          pickVisibleArgs(args, ['selector', 'url', 'state', 'timeout_ms']), 'wait');
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const output = await session.waitFor({
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          state,
          timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
        });
        return { label: 'wait isolated', output };
      }
      case 'browser_press_key': {
        const key = String(args.key ?? '');
        if (!key.trim()) throw new Error('BROWSER_KEY_REQUIRED');
        const visible = await runVisibleExtendedBrowserTool('press_key', args, ctx,
          { key, ...pickVisibleArgs(args, VISIBLE_ELEMENT_KEYS) }, `press ${key}`);
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const output = await session.pressKey(key, typeof args.selector === 'string' ? args.selector : undefined);
        return { label: `press isolated ${key}`, output };
      }
      case 'browser_select': {
        const visible = await runVisibleExtendedBrowserTool('select', args, ctx,
          { value: String(args.value ?? ''), ...pickVisibleArgs(args, VISIBLE_ELEMENT_KEYS) }, 'select');
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const selector = String(args.selector ?? '');
        if (!selector) throw new Error('BROWSER_SELECTOR_REQUIRED');
        return { label: `select isolated ${selector}`, output: await session.select(selector, String(args.value ?? '')) };
      }
      case 'browser_history': {
        const action = args.action === 'forward' || args.action === 'reload' ? args.action : 'back';
        const visible = await runVisibleExtendedBrowserTool('history', args, ctx, { action }, `history ${action}`);
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const result = await session.history(action);
        return { label: `history isolated ${action}`, output: JSON.stringify(result, null, 2) };
      }
      case 'browser_find': {
        const visible = await runVisibleExtendedBrowserTool('find', args, ctx, { text: String(args.text ?? '') }, 'find');
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const result = await session.findInPage(String(args.text ?? ''));
        return { label: 'find isolated', output: JSON.stringify(result, null, 2) };
      }
      case 'browser_read_text': {
        const mode = args.mode === 'table' ? 'table' : 'text';
        const visible = await runVisibleExtendedBrowserTool('read_text', args, ctx,
          { mode, ...pickVisibleArgs(args, VISIBLE_ELEMENT_KEYS) }, `read_text ${mode}`);
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const output = await session.readText(typeof args.selector === 'string' ? args.selector : undefined, mode);
        return { label: `read_text isolated ${mode}`, output };
      }
      case 'browser_console_logs': {
        const visible = await runVisibleExtendedBrowserTool('console_logs', args, ctx,
          { clear: args.clear === true }, 'console_logs');
        if (visible) return visible;
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const entries = session.getConsoleLogs(args.clear === true);
        return { label: `console_logs isolated ${entries.length}`, output: JSON.stringify({ entries }, null, 2) };
      }
      case 'browser_download': {
        if (browserExecutionTarget(args, ctx) === 'visible') {
          if (!ctx?.cqrRoot) throw new Error('CQR root is unavailable');
          const sid = (ctx.sessionId?.trim() || 'session').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'session';
          const downloadDir = path.join(ctx.cqrRoot, 'data', 'outputs', 'browser', sid, 'downloads');
          const visible = await runVisibleExtendedBrowserTool('download', args, ctx,
            { download_dir: downloadDir, ...pickVisibleArgs(args, VISIBLE_ELEMENT_KEYS) }, 'download');
          if (visible) return visible;
        }
        const session = await isolatedOnlyBrowserSession(name, args, ctx);
        const selector = String(args.selector ?? '');
        if (!selector) throw new Error('BROWSER_SELECTOR_REQUIRED');
        const saved = await session.download(selector, ctx?.sessionId);
        return { label: `download isolated ${saved.relative}`, output: JSON.stringify(saved, null, 2) };
      }
      default: {
        if (LAZY_MCP_HELPER_NAMES.has(name) && ctx?.cqrRoot) {
          return { label: name, output: await runLazyMcpHelper(ctx.cqrRoot, name, args as Record<string, unknown>) };
        }
        if (name.startsWith('mcp_') && ctx?.cqrRoot) {
          const result = await callUserMcpToolWithImages(
            ctx.cqrRoot,
            name,
            args as Record<string, unknown>,
            { signal: ctx.signal },
          );
          return { label: name, ...result };
        }
        if (name.startsWith('plugin_') && ctx?.cqrRoot) {
          const rec = getAgentPluginByToolName(ctx.cqrRoot, name);
          if (rec) {
            const confirm = args.confirm === true;
            // Read / network plugins stop with the run; write plugins always finish (step 4).
            const output = await runAgentPluginAsync(
              ctx.cqrRoot,
              workspaceRoot,
              rec,
              args as Record<string, unknown>,
              { confirm, ...(rec.manifest.risk === 'write' ? { signal: null } : {}) },
            );
            return { label: name, output };
          }
        }
        const available = availableToolNames(ctx?.cqrRoot);
        const raw = [
          `Unknown tool: ${call.function.name}`,
          `Available tools: ${available.join(', ')}`,
        ].join('\n');
        return {
          label: name,
          output: formatToolSelfCorrection(call.function.name, raw, available),
        };
      }
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (name.startsWith('browser_') && msg.startsWith(VISIBLE_BROWSER_TAKEN_OVER)) {
      return { label: name, output: visibleBrowserTakenOverOutput(args, ctx) };
    }
    const permission = normalizeWindowsPermissionError(e);
    const available = availableToolNames(ctx?.cqrRoot);
    return {
      label: name,
      output: formatToolSelfCorrection(
        name,
        permission ? `ERROR: ${permission.code}\n${permission.message}` : `ERROR: ${msg}`,
        available,
      ),
    };
  }
}

