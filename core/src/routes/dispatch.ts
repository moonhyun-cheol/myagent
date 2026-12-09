import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, readFileSync, existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { loadAgentRunMeta } from '../agent/agent-run-meta.js';
import { handleDebugIngestRequest } from '../agent/agent-debug-ingest.js';
import { assertPathUnder } from '../security/path-guard.js';
import { SecurityError } from '../security/errors.js';
import { assertDevWorkspaceRoot } from '../security/dev-workspace-guard.js';
import { probeWorkspaceCapabilities } from '../security/workspace-capabilities.js';
import { hasNasWriteConsent, buildNasWriteConsent } from '../security/nas-write-consent.js';
import { browseDirectories, buildWorkspaceUiTree, readWorkspaceFile, statWorkspaceRawMedia, writeWorkspaceFile } from '../agent/dev-workspace-fs.js';
import {
  cancelTerminalJob,
  cancelTerminalJobsForSession,
  listActiveTerminalJobIds,
  listActiveTerminalJobs,
  runTerminalCommand,
  runTerminalCommandAsync,
} from '../agent/run-terminal.js';
import { rollbackWorkspaceCheckpoint, previewCheckpointDiff } from '../agent/agent-checkpoint.js';
import { documentRoute } from '../documents/document-route.js';
import { cleanupSessionDocuments } from '../documents/document-store.js';
import {
  formatUserMcpServersJson,
  loadUserMcpConfig,
  probeUserMcpServer,
  saveUserMcpConfig,
  type UserMcpServerConfig,
} from '../agent/user-mcp.js';
import { loadUserOverrides, saveUserOverrides, isProviderAllowedLocalOnly } from '../config/user-overrides.js';
import { deviceKeyCode, deviceKeyInfo, ensureDeviceKey, renameDeviceKey } from '../ssh/ssh-app-keys.js';
import { decodeCode } from '../ssh/ssh-codes.js';
import { InviteKeyNotAdded, checkAppKeyLogin, createInvite, listInvites, previewInvite, removeInviteRecord, useConnectionCode } from '../ssh/ssh-pairing.js';
import { closeSshHost, createSshHostCode, getSshHostStatus, openSshHost, renameSshHostDevice, revokeSshHostDevice, updateSshHostSettings } from '../ssh/ssh-host-server.js';
import {
  assertSshRowAction,
  listSshKeyCandidates,
  saveManagedSshAccount,
  saveSshServers,
  SshProfileError,
  SSH_SERVERS_REL_PATH,
} from '../ssh/ssh-profile-store.js';
import {
  forgetSshKey,
  retrySshRecall,
  listSshServerViews,
  lockSshKey,
  probeSshFingerprint,
  SshError,
  trustProbedSshFingerprint,
  unlockSshKey,
} from '../ssh/ssh-service.js';
import { DatasetError, saveDataConnectionSettings } from '../datasets/dataset-catalog.js';
import {
  dataConnectionOverview,
  registerDatasetExport,
  removeDatasetExport,
  runDatasetExport,
} from '../datasets/dataset-export.js';
import {
  applyUiStatePatch,
  loadUiState,
  uiStatePath,
  UiStateError,
  validateUiStatePatch,
} from '../config/ui-state-store.js';
import { loadDeployDefaults } from '../config/deploy-defaults.js';
import {
  AgentProfileError,
  applyAgentProfile,
  applyWorkKit,
  deleteAgentProfile,
  listWorkKitProfileCatalog,
  restoreAgentProfileLastState,
  saveAgentProfile,
  summarizeAppliedWorkKit,
  unapplyWorkKit,
  type AgentProfile,
} from '../config/agent-profile-store.js';
import type { ModelKind } from '../models/types.js';
import { buildModelPicker, invalidateRemoteModelCache } from '../models/model-picker.js';
import { testConnection, testNativeToolConnection, listRemoteModels } from '../providers/openai-compatible.js';
import { summarizeLlmUsage, setLlmUsageTracking } from '../providers/llm-usage-summary.js';
import { recoverPendingCostBackfills } from '../providers/llm-usage-log.js';
import { curateRemoteModels, resolveDefaultOwuiModel } from '../providers/remote-model-curate.js';
import { ProviderError } from '../providers/types.js';
import type { ProviderWireApi } from '../providers/types.js';
import {
  requiresNativeTools,
  selectWireApiAtConfiguration,
  wireApiLabel,
} from '../providers/provider-wire-api.js';
import { quickVerifyGguf, deepVerifyWithServer } from '../inference/llama-backend.js';
import { probePlaywright } from '../browser/playwright-probe.js';
import { browserNavigateViaMcp, browserScreenshotViaMcp, getPlaywrightMcpDiagnostics } from '../browser/playwright-mcp-bridge.js';
import { parseChatRequest } from '../chat/chat-orchestrator.js';
import { resolveWorkspaceRootForMediaRequest, resolveWorkspaceRootForSession } from '../chat/session-context.js';
import { validateScopeAllowedPaths } from '../sessions/scope-path-validation.js';
import { clientAbortSignal } from '../chat/abort.js';
import {
  activeChatRunInfo,
  beginChatRun,
  cancelChatRun,
  chatRunStopDetail,
  executeChatRun,
  ChatRunConflict,
  listActiveChatRuns,
  listActiveChatSessionIds,
  stopAllChatRuns,
  validChatRunId,
} from '../chat/chat-runs.js';
import { stopRunningSchedulerRun } from '../scheduler/scheduler-chat-executor.js';
import { RUN_LIMITS } from '../runtime/limits-ledger.js';
import { sseEvent, sseStopped } from '../chat/sse.js';
import { ProjectStoreError } from '../projects/project-store.js';
import { getUserMemoryStore, UserMemoryStoreError } from '../memory/user-memory-store.js';
import { parseMultipart } from '../attachments/multipart.js';
import { inlineContentDisposition } from '../attachments/types.js';
import { getErrorReportPublicConfig, sendErrorReportNow } from '../support/error-report-service.js';
import { evaluateUpdateGate } from '../system/update-gate.js';
import { evaluateWorkEnvironmentPending } from '../system/work-environment-pending.js';
import { setMutateReviewPending, setWorkspaceBusy, uiBusySnapshot } from '../system/ui-busy-state.js';
import type { ErrorReportSettings } from '../config/user-overrides.js';
import { computeMachineId } from '../license/machine-id.js';
import {
  listAllSkills,
  listSelectableSkills,
  isBundledSkillId,
  getSkillSystemPromptByMode,
} from '../skills/skill-registry.js';
import { UserSkillError } from '../skills/user-skill-store.js';
import { scanSkillPromptSize, scanSkillPromptSizes } from '../skills/skill-size-scan.js';
import {
  installAgentPlugin,
  installAgentPluginFromTemplate,
  listAgentPlugins,
  listPluginTemplates,
  purgeLabSmokePlugins,
  setAgentPluginEnabled,
  uninstallAgentPlugin,
  isLabSmokePluginId,
  ensureShippedProductPlugins,
} from '../agent/agent-plugin-store.js';
import {
  describeOrganizationModuleStatus,
  installOrganizationModule,
  OrganizationModuleError,
} from '../updates/organization-module-installer.js';
import {
  applyOrganizationModuleUpdate,
  checkOrganizationModuleUpdate,
} from '../updates/organization-module-feed.js';
import {
  disableOrganizationFeature,
  enableOrganizationFeature,
  getOrganizationFeatureStatus,
  installOrganizationFeatureFromZip,
  listOrganizationFeatures,
  OrganizationFeatureError,
  removeOrganizationFeature,
} from '../features/organization-feature-manager.js';
import {
  checkWorkKitCatalogUpdateRemote,
  describeWorkKitCatalogConfig,
  installWorkKitShelf,
  refreshWorkKitCatalog,
  uninstallWorkKitShelf,
  WorkKitCatalogError,
} from '../updates/work-kit-catalog-feed.js';
import { getAutomatonDiagnostics } from '../automaton/adapter.js';
import {
  collectLlmRuntimeStatus,
  compactLlmRuntimeStatus,
  peekLlmRuntimeStatus,
  refreshLlmRuntimeStatusInBackground,
} from '../runtime/llm-runtime-status.js';
import { loadProblemHistory } from '../runtime/problem-history.js';
import type { ApiContext } from '../http/api-context.js';
import { listContextLimitMismatches } from '../providers/model-context-limits.js';
import { listRecentSoftCostWarns } from '../agent/agent-perf-metrics.js';
import { softRpmLimit, softStepLatencyWarnMs } from '../providers/harness-policy.js';
import { sendJson, readBody, sessionFromReq } from '../http/json.js';
import { publicAttachment } from '../http/attachment-dto.js';
import { resolveToolApproval } from '../agent/tool-approval.js';
import {
  APPROVAL_REVIEWER_CANDIDATES,
  APPROVAL_REVIEWER_DEFAULT,
  parseApprovalReviewerPreference,
  reviewToolApproval,
} from '../agent/approval-auto-review.js';
import { summarizeAgentAuditLedger, formatAuditSummaryBrief } from '../agent/agent-audit-ledger.js';
import { availableVideoModels } from '../video/video-models.js';
import { collectSessionMediaUrls } from '../sessions/session-media-urls.js';
import {
  defaultExecutionPolicyFromConfig,
  normalizeExecutionPolicy,
  type ReasoningLevel,
} from '../execution-policy.js';

const UI_ASSET_TYPES: Record<string, string> = {
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

function sendUiAsset(res: ServerResponse, filePath: string): void {
  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': UI_ASSET_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control':
      ext === '.css' || ext === '.js' || ext === '.html'
        ? 'no-store, no-cache, must-revalidate'
        : 'no-cache',
  });
  res.end(readFileSync(filePath));
}

function sendWorkspaceIndex(res: ServerResponse, workspaceUiDir: string, appVersion: string): void {
  const indexPath = path.join(workspaceUiDir, 'index.html');
  let assetV = appVersion;
  try {
    assetV = `${appVersion}-${statSync(indexPath).mtimeMs}`;
  } catch {
    /* ignore */
  }
  // Never version-query JS: lazy chunks import the entry as `./index-<hash>.js` without a query,
  // so `index-<hash>.js?v=…` would be a different ES module record and the whole app would boot
  // a second time (first document/mermaid open reset the UI). Hashed names already bust caches.
  const html = readFileSync(indexPath, 'utf8')
    .replace(/(src|href)="(\/assets\/[^"]+)"/g, (whole, attr: string, url: string) =>
      /\.m?js$/i.test(url) ? whole : `${attr}="${url}?v=${encodeURIComponent(assetV)}"`,
    );
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
  });
  res.end(html);
}

function looksLikeApiPath(pathname: string): boolean {
  const roots = [
    '/chat',
    '/sessions',
    '/models',
    '/license',
    '/config',
    '/providers',
    '/attachments',
    '/skills',
    '/agent-plugins',
    '/mcp',
    '/ssh',
    '/datasets',
    '/generate',
    '/outputs',
    '/admin',
    '/health',
    '/system',
    '/automations',
    '/memory',
    '/profiles',
    '/fs',
    '/setup',
    '/browser',
    '/automaton',
    '/projects',
    '/workspace',
    '/error-report',
    '/organization-module',
    '/organization-features',
    '/debug',
    '/assets/',
  ];
  return roots.some((p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(p));
}

function isRemovedUiPath(pathname: string): boolean {
  return pathname === '/legacy'
    || pathname.startsWith('/legacy/')
    || pathname === '/ui'
    || pathname.startsWith('/ui/')
    || pathname === '/launcher'
    || pathname.startsWith('/launcher/');
}

export async function dispatchApiRequest(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<void> {
  const {
    cqrRoot,
    paths,
    port,
    appVersion,
    workspaceUiDir,
    userConfigPath,
    license,
    getOverrides,
    attachments,
    modelRegistry,
    modelUpload,
    providerStore,
    projectStore,
    userSkillStore,
    sessionStore,
    setup,
    llamaBinary,
    imageOut,
    orchestrator,
    personalScheduler,
    personalSchedulerRuntime,
  } = ctx;

  const workspaceRootForRequest = (): string | null => {
    const sessionId = sessionFromReq(req);
    if (sessionId) {
      // A request tied to a conversation receives filesystem access only from
      // that conversation's project-tree membership. Standalone conversations
      // must never inherit the PC-wide default workspace.
      return resolveWorkspaceRootForSession(sessionStore, projectStore, sessionId);
    }
    return loadUserOverrides(userConfigPath).dev_workspace_root?.trim() || null;
  };

      if (await handleDebugIngestRequest(req, res, url.pathname, method)) return;

      if (method === 'GET' && url.pathname === '/health') {
        let distMtimeMs = 0;
        try {
          distMtimeMs = statSync(path.join(cqrRoot, 'core', 'dist', 'main.js')).mtimeMs;
        } catch {
          /* ignore */
        }
        // Liveness probe: never wait on OpenRouter here (shell probes use a 2s timeout).
        // Report the last cached status and refresh it in the background.
        const llm = peekLlmRuntimeStatus();
        refreshLlmRuntimeStatusInBackground(providerStore, userConfigPath);
        const workspaceReady =
          Boolean(workspaceUiDir)
          && existsSync(path.join(workspaceUiDir, 'index.html'));
        return sendJson(res, 200, {
          ok: true,
          product: 'MY Agent',
          version: appVersion,
          cqr_root: cqrRoot,
          port,
          dist_mtime_ms: distMtimeMs,
          ui: 'workspace',
          ui_ready: workspaceReady,
          llm_runtime: llm ? compactLlmRuntimeStatus(llm) : null,
        });
      }

      if (method === 'GET' && url.pathname === '/system/update-gate') {
        return sendJson(res, 200, evaluateUpdateGate({
          license,
          personalScheduler,
          personalSchedulerRuntime,
        }));
      }

      // Shell exit (redesign step 5/6): how many runs are live (chat, scheduled, other API
      // paths), and stop them all before exit.
      if (method === 'GET' && url.pathname === '/system/runs/active') {
        const rows = listActiveChatRuns();
        const kinds = { chat: 0, automation: 0, api: 0 };
        for (const row of rows) kinds[row.kind] += 1;
        return sendJson(res, 200, { count: rows.length, sessions: rows.map((row) => row.session_id), kinds });
      }

      if (method === 'POST' && url.pathname === '/system/runs/stop-all') {
        const raw = await readBody(req);
        const body = (raw.trim() ? JSON.parse(raw) : {}) as { wait_ms?: unknown };
        const requested = typeof body.wait_ms === 'number' && Number.isFinite(body.wait_ms) ? body.wait_ms : RUN_LIMITS.shutdownConfirmedStopWaitMs;
        const waitMs = Math.min(RUN_LIMITS.shutdownConfirmedStopWaitMs, Math.max(0, Math.floor(requested)));
        return sendJson(res, 200, await stopAllChatRuns({ reason: 'shutdown', waitMs }));
      }

      if (method === 'GET' && url.pathname === '/system/work-environment/pending') {
        license.assertFeature('chat');
        return sendJson(res, 200, await evaluateWorkEnvironmentPending(cqrRoot));
      }

      if (method === 'POST' && url.pathname === '/system/ui-busy') {
        const body = JSON.parse(await readBody(req)) as {
          mutate_review_pending?: boolean;
          workspace_busy?: boolean;
        };
        if (typeof body.mutate_review_pending === 'boolean') {
          setMutateReviewPending(body.mutate_review_pending);
        }
        if (typeof body.workspace_busy === 'boolean') {
          setWorkspaceBusy(body.workspace_busy);
        }
        return sendJson(res, 200, uiBusySnapshot());
      }

      if (method === 'GET' && url.pathname === '/automations/tasks') {
        license.assertFeature('chat');
        return sendJson(res, 200, { tasks: personalScheduler.listTasks() });
      }

      if (method === 'POST' && url.pathname === '/automations/tasks') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as Parameters<typeof personalScheduler.saveTask>[0];
        return sendJson(res, 201, personalScheduler.saveTask(body));
      }

      if (method === 'GET' && url.pathname === '/automations/runs') {
        license.assertFeature('chat');
        return sendJson(res, 200, {
          runs: personalScheduler.listRuns(Number(url.searchParams.get('limit') ?? 50)),
        });
      }

      if (method === 'GET' && url.pathname === '/automations/feed') {
        license.assertFeature('chat');
        return sendJson(res, 200, {
          items: personalScheduler.listFeed(Number(url.searchParams.get('limit') ?? 50)),
        });
      }

      // Dock badge poll: a single number instead of cloning the feed list every 10s.
      if (method === 'GET' && url.pathname === '/automations/feed/unread-count') {
        license.assertFeature('chat');
        return sendJson(res, 200, { unread: personalScheduler.countUnreadFeed() });
      }

      if (method === 'DELETE' && url.pathname === '/automations/feed') {
        license.assertWritable();
        license.assertFeature('chat');
        const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'read';
        return sendJson(res, 200, { removed: personalScheduler.clearFeed(scope) });
      }

      if (method === 'POST' && url.pathname === '/automations/feed/read') {
        license.assertWritable();
        license.assertFeature('chat');
        return sendJson(res, 200, { marked: personalScheduler.markFeedRead() });
      }

      const automationRunCancelMatch = url.pathname.match(/^\/automations\/runs\/([^/]+)\/cancel$/);
      if (method === 'POST' && automationRunCancelMatch) {
        license.assertWritable();
        license.assertFeature('chat');
        const result = personalScheduler.cancelRun(decodeURIComponent(automationRunCancelMatch[1]));
        if (result.ok) return sendJson(res, 200, result.run);
        if (result.reason === 'not_found') return sendJson(res, 404, { error: 'scheduler_run_not_found' });
        // Already executing: stop it like the chat stop button; the run then finishes as
        // 'cancelled' (warning) with the stop reason once the executor returns.
        const runningId = decodeURIComponent(automationRunCancelMatch[1]);
        if (stopRunningSchedulerRun(runningId)) return sendJson(res, 202, { id: runningId, status: 'running', stopping: true });
        return sendJson(res, 409, { error: 'scheduler_run_not_cancellable' });
      }

      if (method === 'GET' && url.pathname === '/automations/queue') {
        license.assertFeature('chat');
        const weekKey = url.searchParams.get('week')?.trim() || undefined;
        return sendJson(res, 200, { queue: personalScheduler.getWeeklyQueue(weekKey) });
      }

      if (method === 'POST' && url.pathname === '/automations/events') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { action?: string };
        const action = String(body.action ?? '').trim();
        if (!action) throw new Error('action is required');
        return sendJson(res, 202, { runs: personalSchedulerRuntime.emitAction(action) });
      }

      const automationRunMatch = url.pathname.match(/^\/automations\/tasks\/([^/]+)\/run$/);
      if (method === 'POST' && automationRunMatch) {
        license.assertWritable();
        license.assertFeature('chat');
        const run = personalSchedulerRuntime.runNow(decodeURIComponent(automationRunMatch[1]));
        return sendJson(res, 202, run);
      }

      const automationStateMatch = url.pathname.match(/^\/automations\/tasks\/([^/]+)\/state$/);
      if (method === 'POST' && automationStateMatch) {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
        if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean');
        const task = personalScheduler.setEnabled(
          decodeURIComponent(automationStateMatch[1]),
          body.enabled,
        );
        return sendJson(res, 200, task);
      }

      const automationTaskMatch = url.pathname.match(/^\/automations\/tasks\/([^/]+)$/);
      if (automationTaskMatch) {
        const taskId = decodeURIComponent(automationTaskMatch[1]);
        if (method === 'GET') {
          license.assertFeature('chat');
          const task = personalScheduler.getTask(taskId);
          return sendJson(res, task ? 200 : 404, task ?? { error: 'scheduler_task_not_found' });
        }
        if (method === 'PATCH') {
          license.assertWritable();
          license.assertFeature('chat');
          const body = JSON.parse(await readBody(req)) as Parameters<typeof personalScheduler.saveTask>[0];
          return sendJson(res, 200, personalScheduler.saveTask(body, taskId));
        }
        if (method === 'DELETE') {
          license.assertWritable();
          license.assertFeature('chat');
          return sendJson(res, 200, { deleted: personalScheduler.deleteTask(taskId) });
        }
      }

      if (method === 'GET' && url.pathname === '/runtime/llm-status') {
        const fresh = url.searchParams.get('fresh') === '1';
        const llm = await collectLlmRuntimeStatus(providerStore, userConfigPath, { fresh });
        return sendJson(res, 200, llm);
      }

      if (method === 'GET' && url.pathname === '/runtime/llm-usage-summary') {
        const daysParam = url.searchParams.get('days') ?? '30';
        const days = daysParam === 'all' ? 'all' : Number(daysParam);
        const tzOffsetMinutes = Number(url.searchParams.get('tz_offset') ?? 0);
        const from = url.searchParams.get('from') ?? undefined;
        const to = url.searchParams.get('to') ?? undefined;
        // Costs whose delayed lookup was cut off (app closed) are fetched in the background; next load shows them.
        void recoverPendingCostBackfills({
          cqrRoot,
          authFor: (providerId, host) => {
            const ids = [...new Set([...(providerId ? [providerId] : []), ...providerStore.getConfiguredIds()])];
            for (const pid of ids) {
              const secret = providerStore.getSecret(pid);
              const base = secret?.base_url || providerStore.getDefinition(pid)?.base_url;
              try {
                if (secret?.api_key && base && new URL(base).host.toLowerCase() === host) return `Bearer ${secret.api_key}`;
              } catch { /* invalid base URL */ }
            }
            return null;
          },
        }).catch(() => 0);
        const usage = summarizeLlmUsage({ cqrRoot, days, from, to, tzOffsetMinutes });
        // Per-question rows get the conversation title and question text (local store, read-only).
        try {
          const labels = sessionStore.questionLabels(usage.turns
            .filter((t) => t.session_id).map((t) => ({ sessionId: t.session_id!, runId: t.turn_id })));
          for (const t of usage.turns) {
            const label = t.session_id ? labels.get(`${t.session_id}\u0000${t.turn_id}`) : undefined;
            if (label?.title !== undefined) t.session_title = label.title;
            if (label?.question) t.question = label.question;
            if (label?.no) t.question_no = label.no;
          }
        } catch { /* labels are optional */ }
        try {
          const titles = sessionStore.sessionTitles(usage.sessions.map((s) => s.session_id));
          for (const s of usage.sessions) {
            const title = titles.get(s.session_id);
            if (title !== undefined) s.session_title = title;
          }
        } catch { /* titles are optional */ }
        return sendJson(res, 200, usage);
      }

      // 「비용 추적」 switch: { enabled: boolean } only — the server clock marks on/off (no past points).
      if (method === 'POST' && url.pathname === '/runtime/llm-usage-tracking') {
        const body = JSON.parse((await readBody(req)) || '{}') as { enabled?: unknown };
        if (typeof body.enabled !== 'boolean') {
          return sendJson(res, 400, { error: 'INVALID_TRACKING', message: 'enabled(true/false)만 받습니다.' });
        }
        return sendJson(res, 200, { tracking: setLlmUsageTracking(cqrRoot, body.enabled) });
      }

      // 「문제 해결」: shell/API crash·hang·restart logs summarized in plain language (local files only).
      if (method === 'GET' && url.pathname === '/runtime/problem-history') {
        const days = Number(url.searchParams.get('days') ?? '14');
        return sendJson(res, 200, loadProblemHistory(cqrRoot, { days: Number.isFinite(days) ? days : 14 }));
      }

      if (method === 'GET' && url.pathname === '/license/status') {
        return sendJson(res, 200, license.getStatus());
      }

      if (method === 'GET' && url.pathname === '/license/features') {
        const s = license.getStatus();
        return sendJson(res, s.mode === 'full' ? 200 : 403, {
          features: s.features,
          mode: s.mode,
        });
      }

      if (method === 'GET' && url.pathname === '/admin/diagnostics') {
        const setupSt = setup.getStatus();
        const lic = license.getStatus();
        const logFiles: { name: string; size: number; mtime: string }[] = [];
        if (existsSync(paths.logsDir)) {
          for (const name of readdirSync(paths.logsDir)) {
            const fp = path.join(paths.logsDir, name);
            try {
              const st = statSync(fp);
              if (st.isFile()) {
                logFiles.push({ name, size: st.size, mtime: st.mtime.toISOString() });
              }
            } catch {
              /* skip */
            }
          }
          logFiles.sort((a, b) => b.mtime.localeCompare(a.mtime));
        }
        const nodeEmbedded = existsSync(path.join(cqrRoot, 'runtime', 'node', 'node.exe'));
        const configured = providerStore.getConfiguredIds();
        const automaton = await getAutomatonDiagnostics(loadDeployDefaults(cqrRoot).live_automaton_root);
        const playwright = probePlaywright(cqrRoot);
        const playwrightMcp = await getPlaywrightMcpDiagnostics(cqrRoot);
        const llmRuntime = await collectLlmRuntimeStatus(providerStore, userConfigPath, { fresh: true });
        const agentAudit = summarizeAgentAuditLedger(cqrRoot, { maxLines: 2000 });
        const modelIdsForMismatch: string[] = [];
        const runtimeModels = (llmRuntime as { models?: Array<{ id?: string }> })?.models;
        if (Array.isArray(runtimeModels)) {
          for (const m of runtimeModels) {
            if (m?.id) modelIdsForMismatch.push(String(m.id));
          }
        }
        const pickerDefault = (llmRuntime as { default_model?: string })?.default_model;
        if (pickerDefault) modelIdsForMismatch.push(String(pickerDefault));
        const contextMismatches = listContextLimitMismatches([...new Set(modelIdsForMismatch)].slice(0, 40));
        let skillsSize: unknown;
        try {
          skillsSize = scanSkillPromptSizes(cqrRoot);
        } catch (e) {
          skillsSize = { error: e instanceof Error ? e.message : String(e) };
        }
        return sendJson(res, 200, {
          product: 'MY Agent',
          version: appVersion,
          cqr_root: cqrRoot,
          port,
          node_embedded: nodeEmbedded,
          llama_binary: llamaBinary,
          license: lic,
          setup: setupSt,
          config: getOverrides(),
          providers_configured: configured,
          automaton_mcp: automaton,
          playwright,
          playwright_mcp: playwrightMcp,
          llm_runtime: llmRuntime,
          context_budget: {
            soft_rpm: softRpmLimit(),
            soft_step_latency_ms: softStepLatencyWarnMs(),
            soft_cost_warns: listRecentSoftCostWarns(),
            context_limit_mismatches: contextMismatches,
          },
          agent_audit: {
            brief: formatAuditSummaryBrief(agentAudit),
            ...agentAudit,
          },
          skills_size: skillsSize,
          deploy_parity: {
            all_skill_features: (
              [
                'web_dev',
                'browser_automation',
                'image_generation',
                'deep_research',
              ] as const
            ).every((f) => lic.features?.includes(f)),
            ready_for_full_features: lic.mode === 'full',
          },
          logs: logFiles.slice(0, 20),
        });
      }

      if (method === 'GET' && url.pathname === '/config/error-report') {
        license.assertFeature('manager');
        return sendJson(res, 200, getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir));
      }

      if (method === 'PUT' && url.pathname === '/config/error-report') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as ErrorReportSettings;
        const current = getOverrides();
        const nextReport: ErrorReportSettings = {
          ...(current.error_report ?? {}),
          enabled: body.enabled === true,
        };
        const next = saveUserOverrides(userConfigPath, { error_report: nextReport }, cqrRoot);
        return sendJson(res, 200, {
          ...getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir),
          error_report: next.error_report,
        });
      }

      if (method === 'PUT' && url.pathname === '/error-report/preferences') {
        license.assertWritable();
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
        const nextReport: ErrorReportSettings = {
          enabled: body.enabled === true,
        };
        saveUserOverrides(userConfigPath, { error_report: nextReport }, cqrRoot);
        return sendJson(res, 200, getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir));
      }

      if (method === 'POST' && url.pathname === '/config/error-report/test') {
        license.assertWritable();
        license.assertFeature('manager');
        const result = await sendErrorReportNow(
          cqrRoot,
          paths.dataDir,
          paths.vaultDir,
          {
            subject: 'MY Agent 로컬 오류 기록 테스트',
            summary: '오류 보고 화면에서 생성한 로컬 기록 테스트입니다.',
            mode: 'test',
          },
          true,
        );
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === 'GET' && url.pathname === '/error-report/status') {
        const pub = getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir);
        return sendJson(res, 200, pub);
      }

      if (method === 'POST' && url.pathname === '/error-report/send') {
        const body = JSON.parse(await readBody(req)) as { note?: string };
        const note = (body.note ?? '').trim();
        const result = await sendErrorReportNow(
          cqrRoot,
          paths.dataDir,
          paths.vaultDir,
          {
            subject: 'MY Agent 수동 오류 기록',
            summary: note || '사용자가 UI의 오류 기록 버튼으로 저장했습니다.',
            mode: 'manual',
          },
          true,
        );
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === 'GET' && url.pathname === '/config') {
        return sendJson(res, 200, getOverrides());
      }

      if (method === 'PUT' && url.pathname === '/config/default-model') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { default_model?: unknown };
        const defaultModel = typeof body.default_model === 'string'
          ? body.default_model.trim() || 'auto'
          : 'auto';
        const next = saveUserOverrides(userConfigPath, { default_model: defaultModel }, cqrRoot);
        return sendJson(res, 200, next);
      }

      if (method === 'PUT' && url.pathname === '/config/local-only') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { local_only?: boolean };
        const next = saveUserOverrides(userConfigPath, { local_only: body.local_only === true }, cqrRoot);
        return sendJson(res, 200, next);
      }

      if (method === 'PUT' && url.pathname === '/config/agent-autopilot') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { agent_autopilot?: boolean | null };
        const agentAutopilot = body.agent_autopilot === true
          ? true
          : body.agent_autopilot === false ? false : null;
        const next = saveUserOverrides(
          userConfigPath,
          { agent_autopilot: agentAutopilot },
          cqrRoot,
        );
        return sendJson(res, 200, next);
      }

      if (method === 'PUT' && url.pathname === '/config/agent-execution-preset') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { preset?: string };
        if (body.preset !== 'delegate') {
          return sendJson(res, 400, { error: 'INVALID_PRESET', message: '지원하지 않는 에이전트 실행 프리셋입니다.' });
        }
        const root = getOverrides().dev_workspace_root?.trim();
        if (!root) return sendJson(res, 409, { error: 'NO_WORKSPACE', message: '나 대신 진행을 사용하려면 작업 폴더를 먼저 선택하세요.' });
        const capabilities = probeWorkspaceCapabilities(root);
        if (capabilities.mode !== 'read_write') {
          return sendJson(res, 409, { error: 'WORKSPACE_NOT_WRITABLE', message: capabilities.issues[0]?.message ?? '작업 폴더에 쓰기 권한이 없습니다.', capabilities });
        }
        const next = saveUserOverrides(
          userConfigPath,
          { agent_autopilot: true, approval_delegation: 'auto_review' },
          cqrRoot,
        );
        return sendJson(res, 200, next);
      }

      if (method === 'PUT' && url.pathname === '/config/agent-reasoning') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { agent_reasoning?: ReasoningLevel };
        const reasoning = normalizeExecutionPolicy({ reasoning: body.agent_reasoning }).reasoning;
        const next = saveUserOverrides(userConfigPath, { agent_reasoning: reasoning }, cqrRoot);
        return sendJson(res, 200, next);
      }

      if (method === 'PUT' && url.pathname === '/config/approval-delegation') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { approval_delegation?: string };
        const mode = body.approval_delegation === 'auto_review'
          ? 'auto_review'
          : body.approval_delegation === 'safe_local' ? 'safe_local' : 'off';
        if (mode !== 'off') {
          const root = getOverrides().dev_workspace_root?.trim();
          if (!root) return sendJson(res, 409, { error: 'NO_WORKSPACE', message: '승인 위임 전에 작업 폴더를 선택하세요.' });
          const capabilities = probeWorkspaceCapabilities(root);
          if (capabilities.mode !== 'read_write') {
            return sendJson(res, 409, { error: 'WORKSPACE_NOT_WRITABLE', message: capabilities.issues[0]?.message ?? '작업 폴더에 쓰기 권한이 없습니다.', capabilities });
          }
        }
        const next = saveUserOverrides(userConfigPath, { approval_delegation: mode }, cqrRoot);
        return sendJson(res, 200, next);
      }

      if (method === 'GET' && url.pathname === '/config/approval-reviewer') {
        const o = getOverrides();
        return sendJson(res, 200, {
          selected: o.approval_reviewer_model?.trim() || APPROVAL_REVIEWER_DEFAULT,
          default: APPROVAL_REVIEWER_DEFAULT,
          card_triage: o.approval_card_triage === true,
          candidates: APPROVAL_REVIEWER_CANDIDATES,
        });
      }

      if (method === 'PUT' && url.pathname === '/config/approval-reviewer') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { approval_reviewer_model?: unknown; approval_card_triage?: unknown };
        const patch: { approval_reviewer_model?: string; approval_card_triage?: boolean } = {};
        if ('approval_reviewer_model' in body) {
          const raw = typeof body.approval_reviewer_model === 'string' ? body.approval_reviewer_model.trim() : '';
          if (raw && !parseApprovalReviewerPreference(raw)) {
            return sendJson(res, 400, { error: 'INVALID_REVIEWER', message: '판단 모델은 provider:{id}@{model} 형식이어야 합니다.' });
          }
          // Empty or the default value = revert to the product default reviewer.
          patch.approval_reviewer_model = raw && raw !== APPROVAL_REVIEWER_DEFAULT ? raw : undefined;
        }
        if ('approval_card_triage' in body) patch.approval_card_triage = body.approval_card_triage === true;
        const next = saveUserOverrides(userConfigPath, patch, cqrRoot);
        return sendJson(res, 200, next);
      }

      if (method === 'POST' && url.pathname === '/config/approval-reviewer/test') {
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { approval_reviewer_model?: unknown };
        const preference = typeof body.approval_reviewer_model === 'string' && body.approval_reviewer_model.trim()
          ? body.approval_reviewer_model.trim()
          : getOverrides().approval_reviewer_model?.trim() || APPROVAL_REVIEWER_DEFAULT;
        const route = parseApprovalReviewerPreference(preference);
        if (!route) return sendJson(res, 400, { error: 'INVALID_REVIEWER', message: '판단 모델 형식이 올바르지 않습니다.' });
        const started = Date.now();
        const result = await reviewToolApproval({
          providerStore,
          cqrRoot,
          sessionId: 'approval-reviewer-test',
          providerId: route.providerId,
          modelId: route.modelId,
          noFallback: true,
          mode: 'delegate',
          userMessage: 'README.md 오탈자를 고쳐줘',
          request: {
            id: 'approval-reviewer-test',
            tool: 'apply_patch',
            summary: '대용량 apply_patch: README.md',
            argsPreview: JSON.stringify({ path: 'README.md', edits: [{ old_text: 'teh', new_text: 'the' }] }),
            danger: false,
            delegable: true,
          },
        });
        return sendJson(res, 200, { ...result, model: preference, duration_ms: Date.now() - started });
      }

      if (method === 'GET' && url.pathname === '/config/workspace-capabilities') {
        const root = getOverrides().dev_workspace_root?.trim();
        if (!root) return sendJson(res, 200, { mode: 'restricted', readable: false, create_delete: false, issues: [{ code: 'NO_WORKSPACE', message: '작업 폴더를 먼저 선택하세요.' }] });
        return sendJson(res, 200, probeWorkspaceCapabilities(root));
      }

      if (method === 'PUT' && url.pathname === '/config/dev-workspace') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { dev_workspace_root?: string };
        const root = (body.dev_workspace_root ?? '').trim();
        if (!root) {
          const next = saveUserOverrides(userConfigPath, { dev_workspace_root: undefined }, cqrRoot);
          return sendJson(res, 200, { ...next, active_workspace_project_id: null });
        }
        const overrides = getOverrides();
        const allowNas = hasNasWriteConsent(overrides);
        try {
          assertDevWorkspaceRoot(root, { allowNas });
        } catch (e: unknown) {
          if (e instanceof SecurityError && e.code === 'NAS_CONSENT_REQUIRED') {
            return sendJson(res, 403, { error: e.code, message: e.message });
          }
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'INVALID_DEV_WORKSPACE', message: msg });
        }
        const workspaceProject = projectStore.upsertWorkspaceRoot(root);
        const next = saveUserOverrides(userConfigPath, { dev_workspace_root: root }, cqrRoot);
        return sendJson(res, 200, {
          ...next,
          active_workspace_project_id: workspaceProject.id,
          workspace_root_project_id: workspaceProject.id,
        });
      }

      if (method === 'GET' && url.pathname === '/config/nas-consent') {
        const consent = getOverrides().nas_write_consent;
        return sendJson(res, 200, {
          enabled: consent?.enabled === true,
          approved_at: consent?.approved_at ?? null,
          approved_by: consent?.approved_by ?? null,
        });
      }

      if (method === 'PUT' && url.pathname === '/config/nas-consent') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
        const enabled = body.enabled === true;
        const next = saveUserOverrides(
          userConfigPath,
          { nas_write_consent: buildNasWriteConsent(enabled) },
          cqrRoot,
        );
        const consent = next.nas_write_consent;
        return sendJson(res, 200, {
          enabled: consent?.enabled === true,
          approved_at: consent?.approved_at ?? null,
          approved_by: consent?.approved_by ?? null,
        });
      }

      if (method === 'GET' && url.pathname === '/fs/browse') {
        license.assertFeature('manager');
        const requested = url.searchParams.get('path') ?? undefined;
        try {
          const result = browseDirectories(requested);
          return sendJson(res, 200, result);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'BROWSE_FAILED', message: msg });
        }
      }

      if (method === 'GET' && url.pathname === '/fs/workspace-tree') {
        license.assertFeature('chat');
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 200, { root: null, tree: [], message: '작업 폴더가 설정되지 않았습니다.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const depth = Math.min(5, Math.max(1, Number(url.searchParams.get('depth') ?? 3) || 3));
          // Optional sub-folder for lazy expansion. The agent read guard accepts absolute paths, so
          // this UI endpoint must itself stay relative to the workspace root.
          const relPath = (url.searchParams.get('path') ?? '').trim().replace(/\\/g, '/') || '.';
          if (/^(?:[A-Za-z]:|\/)/.test(relPath) || relPath.split('/').includes('..')) {
            return sendJson(res, 400, { error: 'TREE_PATH_OUTSIDE_ROOT', message: '작업 폴더 안의 상대 경로만 열 수 있습니다.', root, tree: [] });
          }
          const result = buildWorkspaceUiTree(root, relPath, { maxDepth: depth, allowNas });
          return sendJson(res, 200, result);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'TREE_FAILED', message: msg, root, tree: [] });
        }
      }

      if (method === 'POST' && url.pathname === '/fs/open-workspace-root') {
        license.assertFeature('chat');
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          if (!existsSync(root) || !statSync(root).isDirectory()) {
            return sendJson(res, 404, { error: 'WORKSPACE_NOT_FOUND', message: '연결된 작업 폴더를 찾을 수 없습니다.' });
          }
          const command = process.platform === 'win32'
            ? 'explorer.exe'
            : process.platform === 'darwin' ? 'open' : 'xdg-open';
          const child = spawn(command, [root], {
            detached: true,
            stdio: 'ignore',
          });
          await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
          });
          child.unref();
          return sendJson(res, 200, { ok: true, root });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'OPEN_WORKSPACE_FAILED', message: msg });
        }
      }

      if (method === 'POST' && url.pathname === '/fs/open-workspace-path') {
        license.assertFeature('chat');
        let body: { path?: string };
        try {
          body = JSON.parse(await readBody(req)) as { path?: string };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const rel = String(body.path ?? '').trim();
        if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED', message: '경로를 입력하세요.' });
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const target = path.resolve(root, rel);
          assertPathUnder(root, target);
          if (!existsSync(target)) {
            return sendJson(res, 404, { error: 'WORKSPACE_PATH_NOT_FOUND', message: '작업 경로를 찾을 수 없습니다.' });
          }
          const targetIsDirectory = statSync(target).isDirectory();
          const command = process.platform === 'win32'
            ? 'explorer.exe'
            : process.platform === 'darwin' ? 'open' : 'xdg-open';
          const args = process.platform === 'win32' && !targetIsDirectory
            ? [`/select,${target}`]
            : [target];
          const child = spawn(command, args, {
            detached: true,
            stdio: 'ignore',
          });
          await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
          });
          child.unref();
          return sendJson(res, 200, { ok: true, path: rel });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'OPEN_WORKSPACE_PATH_FAILED', message: msg });
        }
      }

      if (method === 'GET' && url.pathname === '/fs/workspace-file') {
        license.assertFeature('chat');
        const rel = (url.searchParams.get('path') ?? '').trim();
        if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const content = readWorkspaceFile(root, rel, { allowNas });
          return sendJson(res, 200, { path: rel, content });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'READ_FAILED', message: msg });
        }
      }

      if (method === 'GET' && url.pathname === '/fs/workspace-raw') {
        license.assertFeature('chat');
        const rel = (url.searchParams.get('path') ?? '').trim();
        if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
        const overrides = loadUserOverrides(userConfigPath);
        // <img>/<video> cannot send the session header, so `?session=` names the conversation.
        // Either form limits the read to that conversation's root; 개인 작업 has none.
        const root = resolveWorkspaceRootForMediaRequest(
          sessionStore,
          projectStore,
          sessionFromReq(req) || url.searchParams.get('session'),
          overrides.dev_workspace_root,
        );
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const media = statWorkspaceRawMedia(root, rel, { allowNas });
          const total = media.size;
          const headers: Record<string, string | number> = {
            'Content-Type': media.mimeType,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=60',
            'X-Content-Type-Options': 'nosniff',
          };
          if (media.ext === '.svg') {
            headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
          }
          // <video> seeking needs byte ranges; stream instead of buffering the whole file.
          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
          const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
          let start = 0;
          let end = total - 1;
          let partial = false;
          if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
            if (rangeMatch[1]) {
              start = Number(rangeMatch[1]);
              end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), total - 1) : total - 1;
            } else {
              start = Math.max(0, total - Number(rangeMatch[2]));
            }
            if (start > end || start >= total) {
              res.writeHead(416, { 'Content-Range': `bytes */${total}` });
              res.end();
              return;
            }
            partial = true;
            headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
          }
          headers['Content-Length'] = total === 0 ? 0 : end - start + 1;
          res.writeHead(partial ? 206 : 200, headers);
          if (total === 0) {
            res.end();
            return;
          }
          const stream = createReadStream(media.absPath, { start, end });
          stream.on('error', () => res.destroy());
          stream.pipe(res);
          return;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          const notFound = (e as NodeJS.ErrnoException | null)?.code === 'ENOENT';
          return sendJson(res, notFound ? 404 : 400, { error: notFound ? 'NOT_FOUND' : 'READ_RAW_FAILED', message: msg });
        }
      }

      if (method === 'PUT' && url.pathname === '/fs/workspace-file') {
        license.assertWritable();
        license.assertFeature('chat');
        let body: { path?: string; content?: string };
        try {
          body = JSON.parse(await readBody(req)) as { path?: string; content?: string };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const rel = String(body.path ?? '').trim();
        if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
        if (typeof body.content !== 'string') {
          return sendJson(res, 400, { error: 'CONTENT_REQUIRED', message: 'content must be a string' });
        }
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          writeWorkspaceFile(root, rel, body.content, { allowNas });
          return sendJson(res, 200, { ok: true, path: rel });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'WRITE_FAILED', message: msg });
        }
      }

      if (method === 'POST' && url.pathname === '/fs/workspace-file/rename') {
        license.assertWritable();
        license.assertFeature('chat');
        let body: { path?: string; name?: string };
        try {
          body = JSON.parse(await readBody(req)) as { path?: string; name?: string };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const rel = String(body.path ?? '').trim();
        const name = String(body.name ?? '').trim();
        if (!rel) return sendJson(res, 400, { error: 'PATH_REQUIRED' });
        if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
          return sendJson(res, 400, { error: 'INVALID_NAME', message: '파일명만 입력하세요.' });
        }
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const source = path.resolve(root, rel);
          const target = path.resolve(path.dirname(source), name);
          assertPathUnder(root, source);
          assertPathUnder(root, target);
          if (!existsSync(source) || !statSync(source).isFile()) {
            return sendJson(res, 404, { error: 'NOT_FOUND', message: '파일을 찾을 수 없습니다.' });
          }
          if (existsSync(target)) {
            return sendJson(res, 409, { error: 'TARGET_EXISTS', message: '같은 이름의 파일이 이미 있습니다.' });
          }
          renameSync(source, target);
          const nextPath = path.relative(root, target).split(path.sep).join('/');
          return sendJson(res, 200, { ok: true, path: nextPath });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'RENAME_FAILED', message: msg });
        }
      }

      if (method === 'POST' && url.pathname === '/fs/run-terminal') {
        license.assertFeature('chat');
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        let body: {
          command?: string;
          timeout_ms?: number;
          async?: boolean;
          job_id?: string;
        };
        try {
          body = JSON.parse(await readBody(req)) as {
            command?: string;
            timeout_ms?: number;
            async?: boolean;
            job_id?: string;
          };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const command = String(body.command ?? '').trim();
        if (!command) {
          return sendJson(res, 400, { error: 'COMMAND_REQUIRED', message: 'command is required' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const timeoutMs = Math.min(
            180_000,
            Math.max(1_000, Number(body.timeout_ms ?? 60_000) || 60_000),
          );
          if (body.async === true) {
            const jobId =
              String(body.job_id ?? '').trim()
              || `ui_${sessionFromReq(req) || 'default'}_${Date.now()}`;
            const signal = req.aborted
              ? AbortSignal.abort()
              : undefined;
            // Client disconnect does not always abort long PowerShell — UI should POST cancel.
            const result = await runTerminalCommandAsync(root, command, {
              timeoutMs,
              jobId,
              signal,
            });
            return sendJson(res, 200, { ...result, job_id: jobId });
          }
          const result = runTerminalCommand(root, command, { timeoutMs });
          return sendJson(res, 200, result);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'TERMINAL_FAILED', message: msg });
        }
      }

      if (method === 'POST' && url.pathname === '/fs/tool-execution/cancel') {
        license.assertFeature('chat');
        let cancelBody: { id?: string; session_id?: string };
        try {
          cancelBody = JSON.parse(await readBody(req)) as { id?: string; session_id?: string };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        if (!cancelBody || typeof cancelBody.id !== 'string' || typeof cancelBody.session_id !== 'string') {
          return sendJson(res, 400, { error: 'INVALID_CANCEL_TARGET' });
        }
        const { cancelToolExecution } = await import('../agent/tool-execution-cancel.js');
        const accepted = cancelToolExecution(cancelBody.id, cancelBody.session_id);
        return sendJson(res, accepted ? 202 : 409, { ok: accepted, requested: accepted });
      }

      if (method === 'POST' && url.pathname === '/fs/run-terminal/cancel') {
        license.assertFeature('chat');
        let body: { job_id?: string; session_id?: string };
        try {
          body = JSON.parse(await readBody(req)) as { job_id?: string; session_id?: string };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const jobId = String(body.job_id ?? '').trim();
        const sessionId = String(body.session_id ?? '').trim();
        let cancelled = false;
        if (jobId) cancelled = cancelTerminalJob(jobId) || cancelled;
        // Stop button = whole session: job ids are `agent_<sessionId>_<toolCallId>`,
        // so exact-match on `agent_<sessionId>` never hits. Cancel by session prefix.
        if (sessionId) cancelled = cancelTerminalJobsForSession(sessionId) > 0 || cancelled;
        return sendJson(res, 200, {
          ok: true,
          cancelled,
          active: listActiveTerminalJobIds(),
          jobs: listActiveTerminalJobs(),
        });
      }

      if (method === 'GET' && url.pathname === '/fs/run-terminal/jobs') {
        license.assertFeature('chat');
        return sendJson(res, 200, {
          ok: true,
          active: listActiveTerminalJobIds(),
          jobs: listActiveTerminalJobs(),
        });
      }

      if (url.pathname === '/workspace/documents' || url.pathname.startsWith('/workspace/documents/')) {
        license.assertFeature('chat');
        await documentRoute(
          req,
          res,
          url,
          method,
          (id) => Boolean(sessionStore.load(id)),
          undefined,
          {
            projectForSession: (id) => sessionStore.list().find((s) => s.id === id)?.project_id ?? null,
            workspaceRootForSession: (id) => resolveWorkspaceRootForSession(sessionStore, projectStore, id),
            sessions: () => sessionStore.list().map((s) => ({ id: s.id, title: s.title })),
            attachments: (session) => attachments.listSession(session).map((item) => ({
              id: item.id,
              name: item.name,
            })),
            attachment: (session, id) => {
              const record = attachments.get(id, session);
              if (!record || record.size_bytes > 20_000_000) return null;
              const bytes = attachments.readBytes(id, session);
              return bytes
                ? { id, name: record.original_name, mime: record.mime, bytes }
                : null;
            },
          },
        );
        return;
      }

      if (method === 'POST' && url.pathname === '/workspace/checkpoint/rollback') {
        license.assertWritable();
        license.assertFeature('chat');
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        let body: {
          checkpoint_id?: string;
          confirm?: boolean;
          session_id?: string;
          paths?: string[];
        };
        try {
          body = JSON.parse(await readBody(req)) as {
            checkpoint_id?: string;
            confirm?: boolean;
            session_id?: string;
            paths?: string[];
          };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const checkpointId = String(body.checkpoint_id ?? '').trim();
        if (!checkpointId) {
          return sendJson(res, 400, { error: 'CHECKPOINT_REQUIRED', message: 'checkpoint_id required' });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const raw = rollbackWorkspaceCheckpoint(root, cqrRoot, checkpointId, {
            sessionKey: String(body.session_id ?? sessionFromReq(req) ?? 'default').trim() || 'default',
            confirm: body.confirm === true,
            guard: { allowNas },
            paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
          });
          const doc = JSON.parse(raw) as { ok?: boolean };
          return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'ROLLBACK_FAILED', message: msg });
        }
      }

      if (method === 'GET' && url.pathname === '/workspace/checkpoint/preview') {
        license.assertFeature('chat');
        const overrides = loadUserOverrides(userConfigPath);
        const root = workspaceRootForRequest();
        if (!root) {
          return sendJson(res, 400, { error: 'NO_DEV_WORKSPACE', message: '작업 폴더를 먼저 연결하세요.' });
        }
        const checkpointId = String(url.searchParams.get('checkpoint_id') ?? '').trim();
        const rel = String(url.searchParams.get('path') ?? '').trim();
        const sessionId = String(
          url.searchParams.get('session_id') ?? sessionFromReq(req) ?? 'default',
        ).trim() || 'default';
        if (!checkpointId || !rel) {
          return sendJson(res, 400, {
            error: 'ARGS_REQUIRED',
            message: 'checkpoint_id and path query required',
          });
        }
        try {
          const allowNas = hasNasWriteConsent(overrides);
          assertDevWorkspaceRoot(root, { allowNas });
          const raw = previewCheckpointDiff(root, cqrRoot, checkpointId, rel, {
            sessionKey: sessionId,
            guard: { allowNas },
          });
          const doc = JSON.parse(raw) as { ok?: boolean };
          return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { error: 'PREVIEW_FAILED', message: msg });
        }
      }

      // --- User MCP servers (remote Streamable HTTP; data/config/user-mcp-servers.json) ---
      if (method === 'GET' && url.pathname === '/mcp/servers') {
        license.assertFeature('chat');
        return sendJson(res, 200, JSON.parse(formatUserMcpServersJson(cqrRoot)));
      }

      if (method === 'PUT' && url.pathname === '/mcp/servers') {
        license.assertWritable();
        license.assertFeature('chat');
        let body: { servers?: UserMcpServerConfig[] };
        try {
          body = JSON.parse(await readBody(req)) as { servers?: UserMcpServerConfig[] };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const servers = Array.isArray(body.servers) ? body.servers : null;
        if (!servers) {
          return sendJson(res, 400, { error: 'SERVERS_REQUIRED', message: 'servers array required' });
        }
        const prev = loadUserMcpConfig(cqrRoot);
        const mergedServers = servers.map((server) => {
          const previous = prev.servers.find((item) => item.id === server.id);
          return {
            ...server,
            authToken: server.authToken?.trim() || previous?.authToken,
          };
        });
        saveUserMcpConfig(cqrRoot, { version: 3, servers: mergedServers });
        return sendJson(res, 200, {
          ok: true,
          before: prev.servers.length,
          after: servers.length,
          path: 'data/config/user-mcp-servers.json',
        });
      }

      if (method === 'POST' && url.pathname === '/mcp/servers/test') {
        license.assertFeature('chat');
        let body: { id?: string };
        try {
          body = JSON.parse(await readBody(req)) as { id?: string };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const result = await probeUserMcpServer(cqrRoot, String(body.id ?? ''));
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // --- SSH servers (data/config/ssh-servers.json holds no secret; a remembered key passphrase
      //     is DPAPI ciphertext in data/config/ssh-key-secrets.json and is never returned) ---
      if (method === 'GET' && url.pathname === '/ssh/servers') {
        license.assertFeature('chat');
        return sendJson(res, 200, {
          ok: true,
          path: SSH_SERVERS_REL_PATH,
          servers: await listSshServerViews(cqrRoot),
        });
      }

      const sharingRead = ['/ssh/status','/ssh/host','/ssh/device-key','/ssh/invites'];
      const sharingPost = ['/ssh/host/open','/ssh/host/close','/ssh/host/settings','/ssh/host/code','/ssh/host/devices','/ssh/device-key','/ssh/code','/ssh/code/check','/ssh/invites','/ssh/invites/remove'];
      if ((method === 'GET' && sharingRead.includes(url.pathname)) || (method === 'POST' && sharingPost.includes(url.pathname))) {
        if (method === 'POST') license.assertWritable();
        license.assertFeature('chat');
        res.setHeader('Cache-Control','no-store');
        const reply = (data:object) => sendJson(res,200,{ok:true,...data});
        try {
          if (method === 'GET') {
            if (url.pathname === '/ssh/invites') return reply({ invites:listInvites(cqrRoot,url.searchParams.get('serverId') ?? '') });
            if (url.pathname === '/ssh/device-key') return reply({ deviceKey:deviceKeyInfo(cqrRoot) });
            const status = getSshHostStatus(cqrRoot);
            return reply(url.pathname === '/ssh/host' ? { status } : { hostConfigured:status.configured,hostOpen:status.open,deviceKey:Boolean(deviceKeyInfo(cqrRoot)) });
          }
          let b:Record<string,unknown>;
          try { b = JSON.parse(await readBody(req)); if (!b || typeof b !== 'object' || Array.isArray(b)) throw Error(); }
          catch { return sendJson(res,400,{error:'INVALID_JSON',message:'JSON body required'}); }
          const id = String(b.id ?? '');
          switch (url.pathname) {
            case '/ssh/host/open': return reply({ status:await openSshHost(cqrRoot) });
            case '/ssh/host/close': return reply({ status:await closeSshHost(cqrRoot) });
            case '/ssh/host/settings': return reply({ status:await updateSshHostSettings(cqrRoot,b) });
            case '/ssh/host/code': return reply(createSshHostCode(cqrRoot));
            case '/ssh/host/devices': {
              if (!id || (b.action !== 'rename' && b.action !== 'revoke')) throw new SshError('SSH_HOST_DEVICE_UNKNOWN','목록에서 기기와 동작을 고르세요.');
              return reply({ status:b.action === 'rename' ? renameSshHostDevice(cqrRoot,id,b.label) : revokeSshHostDevice(cqrRoot,id) });
            }
            case '/ssh/device-key': {
              const deviceKey = b.label === undefined ? await ensureDeviceKey(cqrRoot) : await renameDeviceKey(cqrRoot,b.label);
              return reply({ deviceKey,code:deviceKeyCode(deviceKey) });
            }
            case '/ssh/code': {
              const result = await useConnectionCode(cqrRoot,b.code,typeof b.expectedId === 'string' ? b.expectedId : undefined);
              return reply(result.kind === 'key-request' ? result : {...result,servers:await listSshServerViews(cqrRoot)});
            }
            case '/ssh/code/check': return reply({...await checkAppKeyLogin(cqrRoot,id),servers:await listSshServerViews(cqrRoot)});
            case '/ssh/invites': {
              if (b.step === 'inspect') {
                const key = decodeCode(b.keyCode); if (key.kind !== 'key-request') throw new SshError('SSH_CODE_INVALID','팀원이 보낸 열쇠 코드를 넣으세요.');
                return reply({ device_label:key.device_label,key_fp:key.key_fp });
              }
              const input = { serverId:String(b.serverId ?? ''),keyCode:b.keyCode,account:b.account,defaultCwd:b.defaultCwd };
              if (b.step === 'prepare') return reply(previewInvite(cqrRoot,input));
              if (b.step !== 'issue' || b.installed !== true || typeof b.invite_id !== 'string' || !b.invite_id) throw new SshError('SSH_INVITE_NOT_ALLOWED','서버에 열쇠를 넣은 뒤 확인하세요.');
              return reply(createInvite(cqrRoot,input,b.invite_id));
            }
            case '/ssh/invites/remove': removeInviteRecord(cqrRoot,id); return reply({ invites:listInvites(cqrRoot,String(b.serverId ?? '')) });
          }
        } catch (e) {
          if (e instanceof InviteKeyNotAdded) return sendJson(res,400,{ok:false,error:e.code,message:e.message,id:e.serverId,servers:await listSshServerViews(cqrRoot)});
          if (e instanceof SshError || e instanceof SshProfileError) return sendJson(res,400,{ok:false,error:e.code,message:e.message});
          throw e;
        }
      }

      // File names and paths of private keys in ~/.ssh; the key body is never read out.
      if (method === 'GET' && url.pathname === '/ssh/key-candidates') {
        license.assertFeature('chat');
        return sendJson(res, 200, { ok: true, ...listSshKeyCandidates() });
      }

      if (url.pathname.startsWith('/ssh/servers') && (method === 'PUT' || method === 'POST')) {
        if (url.pathname === '/ssh/servers' ? method !== 'PUT' : method !== 'POST') {
          return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED', message: 'unsupported method' });
        }
        const action = url.pathname.slice('/ssh/servers'.length);
        if (!['', '/test', '/trust', '/unlock', '/forget', '/lock', '/retry-recall', '/account'].includes(action)) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: 'unknown ssh route' });
        }
        // The connection test only reads the host key; everything else changes state.
        if (action !== '/test') license.assertWritable();
        license.assertFeature('chat');
        let body: {
          servers?: unknown;
          id?: unknown;
          fingerprint?: unknown;
          passphrase?: unknown;
          remember?: unknown;
          username?: unknown;
          keyPath?: unknown;
        };
        try {
          body = JSON.parse(await readBody(req)) as typeof body;
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const id = String(body.id ?? '').trim();
        try {
          assertSshRowAction(cqrRoot,id,action);
          if (action === '') {
            if (!Array.isArray(body.servers)) {
              return sendJson(res, 400, { error: 'SERVERS_REQUIRED', message: 'servers array required' });
            }
            const saved = saveSshServers(cqrRoot, body.servers);
            for (const changedId of saved.keyChangedIds) lockSshKey(cqrRoot, changedId);
            return sendJson(res, 200, {
              ok: true,
              after: saved.doc.servers.length,
              path: SSH_SERVERS_REL_PATH,
              servers: await listSshServerViews(cqrRoot),
            });
          }
          if (action === '/test') {
            return sendJson(res, 200, { ok: true, ...(await probeSshFingerprint(cqrRoot, id)) });
          }
          if (action === '/trust') {
            trustProbedSshFingerprint(cqrRoot, id, String(body.fingerprint ?? ''));
            return sendJson(res, 200, { ok: true, servers: await listSshServerViews(cqrRoot) });
          }
          // Managed connection: this PC's own account. A new account drops the old secret.
          if (action === '/account') {
            const saved = saveManagedSshAccount(cqrRoot, id, { username: body.username, keyPath: body.keyPath });
            if (saved.changed) lockSshKey(cqrRoot, id);
            return sendJson(res, 200, { ok: true, servers: await listSshServerViews(cqrRoot) });
          }
          if (action === '/lock' || action === '/retry-recall' || action === '/forget') {
            if (action === '/lock') lockSshKey(cqrRoot, id);
            else if (action === '/retry-recall') await retrySshRecall(cqrRoot, id);
            else forgetSshKey(cqrRoot, id);
            return sendJson(res, 200, { ok: true, servers: await listSshServerViews(cqrRoot) });
          }
          await unlockSshKey(cqrRoot, id, typeof body.passphrase === 'string' ? body.passphrase : '', body.remember === true);
          return sendJson(res, 200, { ok: true, servers: await listSshServerViews(cqrRoot) });
        } catch (error) {
          if (error instanceof SshError || error instanceof SshProfileError) {
            return sendJson(res, 400, { ok: false, error: error.code, message: error.message });
          }
          throw error;
        }
      }

      // --- Team datasets: deployed definitions (no secret), v1 shared-folder snapshots, and the
      //     operator PC's fixed export (hash-pinned command over the existing SSH service) ---
      if (method === 'GET' && url.pathname === '/datasets') {
        license.assertFeature('chat');
        return sendJson(res, 200, { ok: true, ...(await dataConnectionOverview(cqrRoot)) });
      }

      if (method === 'PUT' && url.pathname === '/datasets/operator-mode') {
        license.assertWritable();
        license.assertFeature('chat');
        let body: { enabled?: unknown };
        try {
          body = JSON.parse(await readBody(req)) as typeof body;
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        saveDataConnectionSettings(cqrRoot, { operatorMode: body.enabled === true });
        return sendJson(res, 200, { ok: true, ...(await dataConnectionOverview(cqrRoot)) });
      }

      if (method === 'POST' && url.pathname.startsWith('/datasets/export/')) {
        const action = url.pathname.slice('/datasets/export/'.length);
        if (!['register', 'remove', 'run'].includes(action)) {
          return sendJson(res, 404, { error: 'NOT_FOUND', message: 'unknown dataset export route' });
        }
        license.assertWritable();
        license.assertFeature('chat');
        let body: { datasetId?: unknown; serverId?: unknown; command?: unknown };
        try {
          body = JSON.parse(await readBody(req)) as typeof body;
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        try {
          if (action === 'register') {
            registerDatasetExport(cqrRoot, body);
          } else if (action === 'remove') {
            removeDatasetExport(cqrRoot, body.datasetId);
          } else {
            const run = await runDatasetExport(cqrRoot, body.datasetId);
            return sendJson(res, 200, { ok: true, run, ...(await dataConnectionOverview(cqrRoot)) });
          }
          return sendJson(res, 200, { ok: true, ...(await dataConnectionOverview(cqrRoot)) });
        } catch (error) {
          if (error instanceof DatasetError || error instanceof SshProfileError || error instanceof SshError) {
            return sendJson(res, 400, { ok: false, error: error.code, message: error.message });
          }
          throw error;
        }
      }

      if (method === 'GET' && url.pathname === '/setup/status') {
        return sendJson(res, 200, setup.getStatus());
      }

      if (method === 'GET' && url.pathname === '/setup/machine-id') {
        const st = setup.getStatus();
        return sendJson(res, 200, {
          windows_user: st.windows_user,
          machine_id: computeMachineId(cqrRoot),
        });
      }

      if (method === 'GET' && url.pathname === '/setup/windows-user') {
        const st = setup.getStatus();
        return sendJson(res, 200, { windows_user: st.windows_user });
      }

      if (method === 'POST' && url.pathname === '/setup/activate') {
        const result = await setup.tryCentralActivation();
        setup.syncProviderRegistry();
        await setup.ensureOpenClawAdapter();
        const st = setup.getStatus();
        if (!result.activated && st.activation_error) {
          return sendJson(res, 502, {
            error: 'ACTIVATION_FAILED',
            message: st.activation_error,
            activation_server_url: st.activation_server_url,
          });
        }
        return sendJson(res, 200, { ok: true, ...result, status: st });
      }

      if (method === 'POST' && url.pathname === '/setup/import-bundle') {
        license.assertFeature('manager');
        const overwrite = url.searchParams.get('overwrite') === '1';
        let raw = '';
        const ct = req.headers['content-type'] ?? '';
        if (ct.includes('multipart/form-data')) {
          const files = await parseMultipart(req);
          const file = files.find(
            (f) => f.fieldName === 'bundle' || f.filename.endsWith('.enc'),
          );
          if (!file) return sendJson(res, 400, { error: 'FILE_MISSING' });
          raw = file.data.toString('utf8');
        } else {
          const body = JSON.parse(await readBody(req)) as { bundle?: string };
          raw = body.bundle ?? '';
        }
        if (!raw.trim()) return sendJson(res, 400, { error: 'BUNDLE_EMPTY' });
        const result = setup.importBundle(raw, { overwrite });
        return sendJson(res, 200, result);
      }

      const workspaceReady =
        Boolean(workspaceUiDir)
        && existsSync(path.join(workspaceUiDir, 'index.html'));

      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!workspaceReady) {
          return sendJson(res, 503, {
            error: 'WORKSPACE_UI_NOT_BUILT',
            message: 'Primary workspace UI is unavailable. Run npm run workspace:build.',
          });
        }
        return sendWorkspaceIndex(res, workspaceUiDir, appVersion);
      }

      if (method === 'GET' && workspaceReady && url.pathname.startsWith('/assets/')) {
        const filePath = path.join(workspaceUiDir, url.pathname.slice(1));
        assertPathUnder(workspaceUiDir, filePath);
        if (!existsSync(filePath)) {
          return sendJson(res, 404, { error: 'Not found' });
        }
        return sendUiAsset(res, filePath);
      }

      // Workspace SPA fallback (non-API GETs). Removed UI paths stay 404.
      if (
        method === 'GET'
        && workspaceReady
        && !url.pathname.startsWith('/api')
        && !looksLikeApiPath(url.pathname)
        && !isRemovedUiPath(url.pathname)
        && !path.extname(url.pathname)
      ) {
        return sendWorkspaceIndex(res, workspaceUiDir, appVersion);
      }

      const attachMatch = url.pathname.match(/^\/attachments\/([^/]+)$/);
      if (attachMatch) {
        const id = attachMatch[1];
        const session = url.searchParams.get('session') ?? undefined;

        if (method === 'GET') {
          const rec = attachments.get(id, session);
          if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
          const bytes = attachments.readBytes(id, session);
          if (!bytes) return sendJson(res, 404, { error: 'NOT_FOUND' });
          res.writeHead(200, {
            'Content-Type': rec.mime,
            'Content-Disposition': inlineContentDisposition(rec.original_name),
          });
          res.end(bytes);
          return;
        }

        if (method === 'DELETE') {
          license.assertWritable();
          const ok = attachments.delete(id, session);
          return sendJson(res, ok ? 200 : 404, { ok });
        }
      }

      if (method === 'POST' && url.pathname === '/attachments') {
        license.assertWritable();
        const session = sessionFromReq(req);
        const saved = await attachments.uploadFromRequest(req, session);
        return sendJson(res, 201, { attachments: saved.map(publicAttachment) });
      }

      if (method === 'GET' && url.pathname === '/attachments') {
        const session = url.searchParams.get('session');
        if (!session || !/^[a-zA-Z0-9_-]+$/.test(session) || !sessionStore.load(session)) {
          return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
        }
        return sendJson(res, 200, { attachments: attachments.listSession(session) });
      }

      if (method === 'GET' && url.pathname === '/models/picker') {
        const payload = await buildModelPicker(modelRegistry, getOverrides(), providerStore, {
          refreshRemote: url.searchParams.get('refresh') === '1',
          videoModels: availableVideoModels(cqrRoot),
          cqrRoot,
        });
        return sendJson(res, 200, payload);
      }

      // WebView preferences mirrored to data/ so a changed API port (new localStorage origin)
      // does not reset pins, the active chat, or app preferences.
      if (method === 'GET' && url.pathname === '/config/ui-state') {
        const doc = loadUiState(uiStatePath(userConfigPath));
        return sendJson(res, 200, { entries: doc.entries, removed: doc.removed, updated_at: doc.updated_at ?? null });
      }

      if (method === 'PUT' && url.pathname === '/config/ui-state') {
        let patch;
        try {
          patch = validateUiStatePatch(JSON.parse(await readBody(req)));
        } catch (err) {
          if (err instanceof UiStateError) return sendJson(res, 400, { error: err.code, message: err.message });
          return sendJson(res, 400, { error: 'UI_STATE_BODY_INVALID', message: 'JSON body required.' });
        }
        const doc = applyUiStatePatch(uiStatePath(userConfigPath), patch, cqrRoot);
        return sendJson(res, 200, { ok: true, updated_at: doc.updated_at ?? null });
      }

      if (method === 'PUT' && url.pathname === '/models/company-selection') {
        license.assertWritable();
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { model_ids?: unknown; reset?: boolean };
        if (body.reset === true) {
          const next = saveUserOverrides(userConfigPath, { company_model_ids: undefined }, cqrRoot);
          return sendJson(res, 200, { ok: true, company_model_ids: next.company_model_ids ?? null });
        }
        if (!Array.isArray(body.model_ids)) {
          return sendJson(res, 400, { error: 'MODEL_IDS_REQUIRED', message: 'MY 모델 목록을 선택하세요.' });
        }
        const modelIds = [...new Set(body.model_ids.map(String).map((id) => id.trim()).filter(Boolean))];
        if (modelIds.length === 0 || modelIds.length > 40 || modelIds.some((id) => id.length > 256)) {
          return sendJson(res, 400, {
            error: 'MODEL_SELECTION_INVALID',
            message: 'MY 모델은 1개 이상 40개 이하로 선택하세요.',
          });
        }
        const next = saveUserOverrides(userConfigPath, { company_model_ids: modelIds }, cqrRoot);
        return sendJson(res, 200, { ok: true, company_model_ids: next.company_model_ids });
      }

      if (method === 'GET' && url.pathname === '/providers') {
        return sendJson(res, 200, { providers: providerStore.listPublic() });
      }

      if (method === 'POST' && url.pathname === '/providers/user') {
        license.assertWritable();
        license.assertFeature('manager');
        const ovr = getOverrides();
        if (ovr.local_only) {
          return sendJson(res, 403, {
            error: 'LOCAL_ONLY_BLOCKED',
            message: '로컬 전용 모드에서는 개인 클라우드 API를 추가할 수 없습니다.',
          });
        }
        const body = JSON.parse(await readBody(req)) as {
          name?: string;
          base_url?: string;
          model_id?: string;
          api_key?: string;
          compatibility?: 'openai' | 'anthropic';
        };
        try {
          const providers = providerStore.createUserProvider({
            name: body.name ?? 'Personal API',
            base_url: body.base_url ?? '',
            model_id: body.model_id ?? '',
            api_key: body.api_key ?? '',
            compatibility: body.compatibility as 'openai' | 'anthropic',
          });
          return sendJson(res, 200, { providers });
        } catch (e: unknown) {
          if (e instanceof ProviderError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      const providerUserDelete = url.pathname.match(/^\/providers\/user\/([^/]+)$/);
      if (method === 'DELETE' && providerUserDelete) {
        license.assertWritable();
        license.assertFeature('manager');
        try {
          const providers = providerStore.deleteUserProvider(decodeURIComponent(providerUserDelete[1]));
          return sendJson(res, 200, { providers });
        } catch (e: unknown) {
          if (e instanceof ProviderError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      const providerKeyMatch = url.pathname.match(/^\/providers\/([^/]+)\/key$/);
      if (providerKeyMatch) {
        const providerId = providerKeyMatch[1];
        if (method === 'PUT') {
          license.assertWritable();
          license.assertFeature('manager');
          const ovr = getOverrides();
          if (ovr.local_only && !isProviderAllowedLocalOnly(providerId, providerStore.listDefinitions())) {
            return sendJson(res, 403, {
              error: 'LOCAL_ONLY_BLOCKED',
              message: '로컬 전용 모드에서는 로컬 전용으로 표시된 프로바이더만 등록할 수 있습니다.',
            });
          }
          const body = JSON.parse(await readBody(req)) as {
            api_key: string;
            base_url?: string;
            model_id?: string;
            name?: string;
          };
          try {
            const providers = providerStore.saveKey(providerId, body.api_key, {
              base_url: body.base_url,
              model_id: body.model_id,
              name: body.name,
            });
            const def = providerStore.getDefinition(providerId);
            if (def?.custom || def?.user_defined) {
              invalidateRemoteModelCache(providerId);
            }
            return sendJson(res, 200, { providers });
          } catch (e: unknown) {
            if (e instanceof ProviderError) {
              return sendJson(res, 400, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
        if (method === 'DELETE') {
          license.assertWritable();
          license.assertFeature('manager');
          try {
            const providers = providerStore.deleteKey(providerId);
            return sendJson(res, 200, { providers });
          } catch (e: unknown) {
            if (e instanceof ProviderError) {
              return sendJson(res, 400, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
      }

      const providerTestMatch = url.pathname.match(/^\/providers\/([^/]+)\/test$/);
      if (method === 'POST' && providerTestMatch) {
        license.assertFeature('manager');
        const providerId = providerTestMatch[1];
        const def = providerStore.getDefinition(providerId);
        if (!def) {
          return sendJson(res, 404, {
            provider_id: providerId,
            ok: false,
            error: 'PROVIDER_UNKNOWN',
            note: 'Unknown provider',
          });
        }
        const secret = providerStore.getSecret(providerId);
        let testBody: {
          api_key?: string;
          base_url?: string;
          model_id?: string;
        } = {};
        try {
          const raw = await readBody(req);
          if (raw.trim()) testBody = JSON.parse(raw) as typeof testBody;
        } catch {
          return sendJson(res, 400, {
            provider_id: providerId,
            ok: false,
            note: 'Invalid test request body',
            error: 'BAD_REQUEST',
          });
        }

        const apiKey = testBody.api_key?.trim() || secret?.api_key || '';
        const baseUrl = (
          providerId === 'custom'
            ? def.base_url
            : testBody.base_url?.trim() || secret?.base_url || def?.base_url || ''
        ).replace(/\/$/, '');
        let modelId =
          testBody.model_id?.trim() || secret?.model_id?.trim() || def?.default_model || '';
        let listErr: string | null = null;
        let listedModels: string[] = [];

        if (def?.custom && apiKey && baseUrl) {
          try {
            listedModels = await listRemoteModels(baseUrl, apiKey);
            const curated = curateRemoteModels(listedModels);
            if (!modelId) {
              modelId =
                resolveDefaultOwuiModel(listedModels) ?? curated[0]?.id ?? listedModels[0] ?? '';
            }
          } catch (e: unknown) {
            listErr = e instanceof Error ? e.message : String(e);
          }
        }

        if (!apiKey || !baseUrl || !modelId) {
          const note =
            listErr ??
            (listedModels.length === 0 && def?.custom
              ? 'Remote model list is empty. Save settings, then retry. Check the company OpenRouter API key.'
              : 'API key, Base URL, or Model ID is missing.');
          return sendJson(res, 502, {
            provider_id: providerId,
            ok: false,
            note,
            models_count: listedModels.length,
            error: 'PROVIDER_NOT_CONFIGURED',
          });
        }

        const selection = await selectWireApiAtConfiguration(
          { ...def, base_url: baseUrl },
          modelId,
          secret?.wire_api,
          (candidate) => testConnection(baseUrl, apiKey, modelId, candidate),
        );
        const { result, selected: selectedWireApi, attempts } = selection;
        const nativeProbe =
          result.ok && selectedWireApi && def.kind === 'openai_compatible'
            ? await testNativeToolConnection(baseUrl, apiKey, modelId, selectedWireApi)
            : null;
        const nativeRequired = selectedWireApi ? requiresNativeTools(selectedWireApi) : false;
        const selectedToolProtocol = nativeRequired || nativeProbe?.ok ? 'native' as const : 'text' as const;
        if (result.ok && selectedWireApi && nativeRequired && !nativeProbe?.ok) {
          return sendJson(res, 502, {
            provider_id: providerId,
            ok: false,
            error: 'NATIVE_TOOLS_REQUIRED',
            note: `${wireApiLabel(selectedWireApi)} 연결은 됐지만 네이티브 function tools가 지원되지 않습니다: ${nativeProbe?.note ?? 'probe unavailable'}`,
            models_count: def?.custom ? listedModels.length : undefined,
            models_count_shown: def?.custom ? curateRemoteModels(listedModels).length : undefined,
            chat_base_url: result.chat_base_url,
            wire_api: selectedWireApi,
            tool_protocol: 'native',
            native_tools_ok: false,
            configuration_attempts: attempts.length > 1 ? attempts : undefined,
          });
        }
        if (
          result.ok
          && selectedWireApi
          && (
            secret?.wire_api !== selectedWireApi
            || secret?.tool_protocol !== selectedToolProtocol
          )
        ) {
          providerStore.saveKey(providerId, '', {
            base_url: baseUrl,
            model_id: modelId,
            wire_api: selectedWireApi,
            tool_protocol: selectedToolProtocol,
          });
        }
        let modelsCount = listedModels.length;
        let modelsShown = def?.custom ? curateRemoteModels(listedModels).length : listedModels.length;
        let note = result.note;
        if (def?.custom && result.ok) {
          if (modelsCount === 0) {
            try {
              listedModels = await listRemoteModels(baseUrl, apiKey);
              modelsCount = listedModels.length;
              modelsShown = curateRemoteModels(listedModels).length;
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e);
              note = `OK · chat works, model list failed: ${msg.slice(0, 120)}`;
            }
          }
          if (modelsCount > 0) {
            note = `${result.note} · 원격 ${modelsCount}개 → 표시 ${modelsShown}개`;
          } else if (result.ok && !note.includes('model list failed')) {
            note = 'OK · chat works but 0 models listed';
          }
        }
        if (result.ok && nativeProbe) {
          note = nativeProbe.ok
            ? `${note} · 네이티브 tools 고정`
            : `${note} · Chat Completions TEXT tools 호환 모드 (${nativeProbe.note})`;
        }
        return sendJson(res, result.ok ? 200 : 502, {
          provider_id: providerId,
          ok: result.ok,
          note,
          models_count: def?.custom ? modelsCount : undefined,
          models_count_shown: def?.custom ? modelsShown : undefined,
          chat_base_url: result.chat_base_url,
          wire_api: selectedWireApi,
          tool_protocol: selectedToolProtocol,
          native_tools_ok: nativeProbe?.ok ?? false,
          configuration_attempts: attempts.length > 1 ? attempts : undefined,
        });
      }

      if (method === 'PUT' && url.pathname === '/providers/default') {
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { id: string | null };
        const providers = providerStore.setDefault(body.id ?? null);
        return sendJson(res, 200, { providers });
      }

      if (method === 'GET' && url.pathname === '/models') {
        const kind = url.searchParams.get('kind') as ModelKind | null;
        const doc = modelRegistry.load();
        let list = doc.models;
        if (kind === 'llm' || kind === 'image') list = list.filter((m) => m.kind === kind);
        return sendJson(res, 200, {
          ...doc,
          models: list,
          llama_binary: llamaBinary,
        });
      }

      if (method === 'GET' && url.pathname === '/models/runtime') {
        return sendJson(res, 200, { llama_binary: llamaBinary });
      }

      if (method === 'POST' && url.pathname === '/models/upload') {
        license.assertWritable();
        license.assertFeature('manager');
        license.assertFeature('local_models');
        const result = await modelUpload.uploadFromRequest(req);
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && url.pathname === '/models/scan') {
        license.assertFeature('manager');
        license.assertFeature('local_models');
        const doc = modelRegistry.scan();
        return sendJson(res, 200, doc);
      }

      if (method === 'PUT' && url.pathname === '/models/default') {
        license.assertFeature('manager');
        const body = JSON.parse(await readBody(req)) as { kind: ModelKind; id: string | null };
        if (body.kind !== 'llm' && body.kind !== 'image') {
          return sendJson(res, 400, { error: 'INVALID_KIND' });
        }
        try {
          const doc = modelRegistry.setDefault(body.kind, body.id);
          return sendJson(res, 200, doc);
        } catch {
          return sendJson(res, 404, { error: 'MODEL_NOT_FOUND' });
        }
      }

      const verifyModelMatch = url.pathname.match(/^\/models\/([^/]+)\/verify$/);
      if (method === 'POST' && verifyModelMatch) {
        license.assertFeature('manager');
        license.assertFeature('local_models');
        const id = verifyModelMatch[1];
        const m = modelRegistry.getById(id);
        if (!m) return sendJson(res, 404, { error: 'MODEL_NOT_FOUND' });
        if (m.kind !== 'llm') {
          return sendJson(res, 400, { error: 'VERIFY_LLM_ONLY' });
        }
        const deep = url.searchParams.get('deep') === '1';
        let result: { ok: boolean; note: string };
        if (deep && llamaBinary.found && llamaBinary.path) {
          result = await deepVerifyWithServer(m.path, llamaBinary.path);
        } else {
          result = quickVerifyGguf(m.path);
          if (result.ok && !llamaBinary.found) {
            result = { ok: true, note: 'GGUF_OK_BINARY_MISSING' };
          }
        }
        const doc = modelRegistry.updateVerification(id, result.ok, result.note);
        return sendJson(res, 200, { id, ...result, registry: doc });
      }

      const imgOutMatch = url.pathname.match(/^\/outputs\/images\/([^/]+)\/([^/]+)$/);
      if (method === 'GET' && imgOutMatch) {
        const [, session, file] = imgOutMatch;
        const fp = orchestrator.getImagePath(session, file);
        if (!fp) return sendJson(res, 404, { error: 'NOT_FOUND' });
        assertPathUnder(imageOut, fp);
        const ext = path.extname(file).toLowerCase();
        const mime =
          ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.gif'
                ? 'image/gif'
                : 'image/png';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(readFileSync(fp));
        return;
      }

      const browserOutMatch = url.pathname.match(/^\/outputs\/browser\/([^/]+)\/([^/]+)$/);
      const videoOutMatch = url.pathname.match(/^\/outputs\/videos\/([^/]+)\/([^/]+)$/);
      if (method === 'GET' && videoOutMatch) {
        const [, session, file] = videoOutMatch;
        const fp = orchestrator.getVideoPath(session, file);
        if (!fp) return sendJson(res, 404, { error: 'NOT_FOUND' });
        assertPathUnder(path.join(path.dirname(imageOut), 'videos'), fp);
        const videoType = fp.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';
        const size = statSync(fp).size;
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
        if (range && (range[1] || range[2])) {
          const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
          if (start >= size || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            'Content-Type': videoType,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Content-Length': end - start + 1,
          });
          res.end(readFileSync(fp).subarray(start, end + 1));
          return;
        }
        res.writeHead(200, { 'Content-Type': videoType, 'Accept-Ranges': 'bytes', 'Content-Length': size });
        res.end(readFileSync(fp));
        return;
      }

      if (method === 'GET' && browserOutMatch) {
        const [, folder, file] = browserOutMatch;
        const fp = orchestrator.getBrowserScreenshotPath(folder, file);
        if (!fp) return sendJson(res, 404, { error: 'NOT_FOUND' });
        assertPathUnder(path.join(cqrRoot, 'data', 'outputs', 'browser'), fp);
        const ext = path.extname(file).toLowerCase();
        const mime =
          ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.gif'
                ? 'image/gif'
                : 'image/png';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(readFileSync(fp));
        return;
      }

      const automationOutMatch = url.pathname.match(/^\/outputs\/automations\/([^/]+)\/(result\.md|trace\.jsonl)$/);
      if (method === 'GET' && automationOutMatch) {
        const [, runId, file] = automationOutMatch;
        if (!/^[0-9a-f-]{36}$/i.test(runId)) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const automationOut = path.join(cqrRoot, 'data', 'outputs', 'automations');
        const fp = path.join(automationOut, runId, file);
        if (!existsSync(fp)) return sendJson(res, 404, { error: 'NOT_FOUND' });
        assertPathUnder(automationOut, fp);
        const isTrace = file === 'trace.jsonl';
        res.writeHead(200, {
          'Content-Type': isTrace ? 'application/x-ndjson; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${isTrace ? 'automation-trace.jsonl' : 'automation-result.md'}"`,
          'Content-Length': statSync(fp).size,
        });
        res.end(readFileSync(fp));
        return;
      }

      const crawlOutMatch = url.pathname.match(/^\/outputs\/crawl\/([^/]+)\/([^/]+)\.md$/);
      if (method === 'GET' && crawlOutMatch) {
        const [, session, file] = crawlOutMatch;
        const fp = path.join(cqrRoot, 'data', 'outputs', 'crawl', session, file);
        if (!existsSync(fp)) return sendJson(res, 404, { error: 'NOT_FOUND' });
        assertPathUnder(path.join(cqrRoot, 'data', 'outputs', 'crawl'), fp);
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end(readFileSync(fp, 'utf8'));
        return;
      }

      const resOutMatch = url.pathname.match(/^\/outputs\/research\/([^/]+)\/([^/]+)\.md$/);
      if (method === 'GET' && resOutMatch) {
        const [, session, id] = resOutMatch;
        const md = orchestrator.getResearchMarkdown(session, id);
        if (!md) return sendJson(res, 404, { error: 'NOT_FOUND' });
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end(md);
        return;
      }

      const webOutMatch = url.pathname.match(/^\/outputs\/web\/([^/]+)\/([^/]+)$/);
      if (method === 'GET' && webOutMatch) {
        const [, session, file] = webOutMatch;
        const safeFile = path.basename(file);
        if (!session || safeFile !== file) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const fp = path.join(cqrRoot, 'data', 'outputs', 'web', session, safeFile);
        if (!existsSync(fp)) return sendJson(res, 404, { error: 'NOT_FOUND' });
        assertPathUnder(path.join(cqrRoot, 'data', 'outputs', 'web'), fp);
        const ext = path.extname(file).toLowerCase();
        const mime =
          ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.gif'
                ? 'image/gif'
                : ext === '.png'
                  ? 'image/png'
                  : ext === '.md'
                    ? 'text/markdown; charset=utf-8'
                    : ext === '.json'
                      ? 'application/json; charset=utf-8'
                      : ext === '.pdf'
                        ? 'application/pdf'
                        : ext === '.txt' || ext === '.html' || ext === '.htm' || ext === '.csv'
                          ? 'text/plain; charset=utf-8'
                          : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(readFileSync(fp));
        return;
      }

      if (method === 'GET' && url.pathname === '/workspace') {
        license.assertFeature('chat');
        // Roll oldest overflow into 보관함 before building the visible tree; one session
        // list read serves every section below.
        const snapshot = sessionStore.workspaceSnapshot();
        const sessions = snapshot.active;
        const overrides = loadUserOverrides(userConfigPath);
        const devRoot = overrides.dev_workspace_root?.trim() || null;
        if (devRoot) {
          try {
            projectStore.upsertWorkspaceRoot(devRoot);
          } catch {
            /* invalid path in config — omit from active */
          }
        }
        const workspace_trees = projectStore
          .listWorkspaceRoots()
          .map((r) => projectStore.buildNodeTree(r.id, sessions))
          .filter((n): n is NonNullable<typeof n> => n !== null);
        let active_workspace_project_id: string | null = null;
        if (devRoot) {
          const active = projectStore.findByFolderPath(devRoot);
          active_workspace_project_id = active?.id ?? null;
        }
        const active_tree =
          (active_workspace_project_id
            ? workspace_trees.find((t) => t.id === active_workspace_project_id)
            : null) ??
          workspace_trees[0] ??
          null;
        const projects = projectStore.listGeneral(sessions).map((p) => ({
          ...p,
          sessions: snapshot.byProject(p.id),
        }));
        return sendJson(res, 200, {
          dev_workspace_root: devRoot,
          active_workspace_project_id,
          workspace_root_project_id: active_workspace_project_id,
          workspace_tree: active_tree,
          workspace_trees,
          move_targets: projectStore.listMoveTargets(),
          projects,
          standalone_sessions: snapshot.standalone,
          archived_sessions: snapshot.archived,
        });
      }

      if (method === 'GET' && url.pathname === '/projects') {
        license.assertFeature('chat');
        const sessions = sessionStore.list();
        return sendJson(res, 200, { projects: projectStore.list(sessions) });
      }

      const projectMatch = url.pathname.match(/^\/projects\/([^/]+)$/);
      const projectDeletePreviewMatch = url.pathname.match(/^\/projects\/([^/]+)\/delete-preview$/);
      if (projectDeletePreviewMatch && method === 'GET') {
        license.assertFeature('chat');
        const pid = projectDeletePreviewMatch[1];
        const rec = projectStore.get(pid);
        if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const allIds = [rec.id, ...projectStore.collectDescendantIds(rec.id)];
        const parent = rec.parent_id ? projectStore.get(rec.parent_id) : null;
        let memories = 0;
        try {
          memories = getUserMemoryStore(path.dirname(path.dirname(userConfigPath))).countByProject(allIds);
        } catch {
          memories = 0;
        }
        return sendJson(res, 200, {
          sessions: sessionStore.countInProjects(allIds),
          memories,
          folders: allIds.length - 1,
          target: parent ? { id: parent.id, title: projectStore.pathLabel(parent.id) } : null,
        });
      }
      if (projectMatch) {
        const pid = projectMatch[1];
        if (method === 'PUT') {
          license.assertWritable();
          license.assertFeature('chat');
          const body = JSON.parse(await readBody(req)) as {
            title?: string;
            color?: 'gray' | 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'pink' | null;
            preferred_model?: string | null;
            allowed_paths?: string[];
          };
          let rec = body.title !== undefined ? projectStore.rename(pid, body.title) : projectStore.get(pid);
          if (rec && body.color !== undefined) rec = projectStore.setColor(pid, body.color);
          if (rec && (body.preferred_model !== undefined || body.allowed_paths !== undefined)) {
            rec = projectStore.setScopeSettings(pid, {
              ...(body.preferred_model !== undefined ? { preferred_model: body.preferred_model } : {}),
              ...(body.allowed_paths !== undefined ? { allowed_paths: body.allowed_paths } : {}),
            });
          }
          if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
          return sendJson(res, 200, rec);
        }
        if (method === 'DELETE') {
          license.assertWritable();
          license.assertFeature('chat');
          const rec = projectStore.get(pid);
          if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
          if (!projectStore.isDeletable(pid)) {
            return sendJson(res, 404, { error: 'NOT_FOUND' });
          }
          // Lift preserves chats and archives knowledge without automatically broadening its scope.
          const hardDelete = url.searchParams.get('mode') === 'delete';
          const descendantIds = projectStore.collectDescendantIds(pid);
          const allIds = [pid, ...descendantIds];
          const parent = rec.parent_id ? projectStore.get(rec.parent_id) : null;
          const liftTarget = parent?.id ?? null;
          const memoryStore = getUserMemoryStore(path.dirname(path.dirname(userConfigPath)));
          // Persist memories first; never swallow a preservation failure after deleting the location.
          const archivedAt = new Date().toISOString();
          if (!hardDelete) {
            memoryStore.archiveProjects(allIds.map((id) => ({ id, title: projectStore.pathLabel(id) })), archivedAt);
          } else {
            // Fail closed before anything is deleted when the memory store cannot be read.
            memoryStore.countByProject(allIds);
          }
          let ok = false;
          try {
            if (!hardDelete) {
              for (const id of allIds) sessionStore.moveAllInProject(id, liftTarget);
            } else {
              for (const id of allIds) sessionStore.deleteAllInProject(id);
            }
            ok = projectStore.delete(pid);
          } finally {
            // The location survived: its knowledge must stay active, not sit in the archive.
            if (!ok && !hardDelete) {
              try {
                memoryStore.unarchiveProjects(allIds, archivedAt);
              } catch {
                /* the original failure is the one to report */
              }
            }
          }
          let memoryCleanupFailed = false;
          if (ok && hardDelete) {
            try {
              memoryStore.removeByProject(allIds);
            } catch {
              // The project is already gone; report success and flag the leftover entries.
              memoryCleanupFailed = true;
            }
          }
          if (ok && projectStore.resolveKind(rec) === 'workspace_root' && rec.folder_path) {
            const overrides = loadUserOverrides(userConfigPath);
            const active = overrides.dev_workspace_root?.trim();
            if (active && path.resolve(active) === path.resolve(rec.folder_path)) {
              saveUserOverrides(userConfigPath, { dev_workspace_root: undefined }, cqrRoot);
            }
          }
          return sendJson(res, ok ? 200 : 404, { ok, ...(memoryCleanupFailed ? { memory_cleanup_failed: true } : {}) });
        }
      }

      if (method === 'POST' && url.pathname === '/projects') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as {
            title?: string;
            kind?: 'folder' | 'project';
            parent_id?: string | null;
          };
          const rec = projectStore.create({
            title: body.title,
            kind: body.kind ?? 'project',
            parent_id: body.parent_id ?? null,
          });
          return sendJson(res, 201, rec);
        } catch (e: unknown) {
          if (e instanceof ProjectStoreError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'GET' && url.pathname === '/organization-module') {
        return sendJson(res, 200, describeOrganizationModuleStatus(cqrRoot));
      }

      if (method === 'GET' && url.pathname === '/organization-features') {
        return sendJson(res, 200, { features: listOrganizationFeatures(cqrRoot) });
      }

      if (method === 'POST' && url.pathname === '/organization-features/install') {
        license.assertWritable();
        try {
          const body = JSON.parse(await readBody(req)) as {
            zip_path?: string;
            enable?: boolean;
            confirm?: boolean;
          };
          if (body.confirm !== true) {
            return sendJson(res, 400, {
              error: 'FEATURE_CONFIRM_REQUIRED',
              message: 'install에는 confirm=true가 필요합니다.',
            });
          }
          const zipPath = String(body.zip_path ?? '').trim();
          if (!zipPath) {
            return sendJson(res, 400, { error: 'FEATURE_ZIP_REQUIRED', message: 'zip_path가 필요합니다.' });
          }
          const installed = installOrganizationFeatureFromZip(cqrRoot, zipPath, {
            enable: body.enable === true,
          });
          return sendJson(res, 200, {
            ok: true,
            feature: installed.feature,
            root: installed.root,
            enabled: installed.enabled,
          });
        } catch (e: unknown) {
          if (e instanceof OrganizationFeatureError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      {
        const enableMatch = url.pathname.match(
          /^\/organization-features\/([a-z][a-z0-9_.-]{0,96})\/enable$/,
        );
        if (method === 'POST' && enableMatch) {
          license.assertWritable();
          try {
            const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
            const status = enableOrganizationFeature(cqrRoot, enableMatch[1], {
              confirm: body.confirm,
            });
            return sendJson(res, 200, { ok: true, feature: status });
          } catch (e: unknown) {
            if (e instanceof OrganizationFeatureError) {
              return sendJson(res, 400, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
        const disableMatch = url.pathname.match(
          /^\/organization-features\/([a-z][a-z0-9_.-]{0,96})\/disable$/,
        );
        if (method === 'POST' && disableMatch) {
          license.assertWritable();
          try {
            const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
            const status = disableOrganizationFeature(cqrRoot, disableMatch[1], {
              confirm: body.confirm,
            });
            return sendJson(res, 200, { ok: true, feature: status });
          } catch (e: unknown) {
            if (e instanceof OrganizationFeatureError) {
              return sendJson(res, 400, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
        const featureMatch = url.pathname.match(/^\/organization-features\/([a-z][a-z0-9_.-]{0,96})$/);
        if (method === 'GET' && featureMatch) {
          const status = getOrganizationFeatureStatus(cqrRoot, featureMatch[1]);
          if (!status) return sendJson(res, 404, { error: 'FEATURE_NOT_FOUND' });
          return sendJson(res, 200, status);
        }
        if (method === 'DELETE' && featureMatch) {
          license.assertWritable();
          try {
            const body = JSON.parse(await readBody(req).catch(() => '{}')) as {
              confirm?: boolean;
              force?: boolean;
            };
            const result = removeOrganizationFeature(cqrRoot, featureMatch[1], {
              confirm: body.confirm === true,
              force: body.force === true,
            });
            return sendJson(res, 200, result);
          } catch (e: unknown) {
            if (e instanceof OrganizationFeatureError) {
              return sendJson(res, 400, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
      }

      if (method === 'POST' && url.pathname === '/organization-module/check') {
        try {
          const update = await checkOrganizationModuleUpdate(cqrRoot);
          return sendJson(res, 200, { update });
        } catch (e: unknown) {
          if (e instanceof OrganizationModuleError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/organization-module/apply') {
        try {
          const installed = await applyOrganizationModuleUpdate(cqrRoot);
          return sendJson(res, 200, { installed });
        } catch (e: unknown) {
          if (e instanceof OrganizationModuleError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/organization-module/install') {
        try {
          const body = JSON.parse(await readBody(req)) as { zip_path?: string };
          if (!body.zip_path?.trim()) {
            return sendJson(res, 400, {
              error: 'MODULE_ZIP_PATH_REQUIRED',
              message: '회사 팩 ZIP 파일 경로를 입력하세요.',
            });
          }
          const result = installOrganizationModule({
            cqrRoot,
            zipPath: body.zip_path.trim().replace(/^"|"$/g, ''),
          });
          return sendJson(res, 201, { installed: result.installed });
        } catch (e: unknown) {
          if (e instanceof OrganizationModuleError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      // ---- User memory: global, project, and conversation fragments ----
      if (url.pathname === '/memory' || url.pathname.startsWith('/memory/')) {
        license.assertFeature('chat');
        const memoryStore = getUserMemoryStore(path.dirname(path.dirname(userConfigPath)));
        try {
          if (method === 'GET' && url.pathname === '/memory') {
            const projectId = url.searchParams.get('project_id');
            const sessionId = url.searchParams.get('session_id');
            return sendJson(res, 200, memoryStore.list(projectId || null, sessionId || null));
          }
          if (method === 'POST' && url.pathname === '/memory') {
            license.assertWritable();
            const body = JSON.parse(await readBody(req)) as {
              scope?: 'global' | 'project' | 'session';
              project_id?: string | null;
              session_id?: string | null;
              text?: string;
            };
            const scope = body.scope === 'session'
              ? 'session'
              : body.scope === 'project'
                ? 'project'
                : 'global';
            const entry = memoryStore.add({
              scope,
              project_id: body.project_id ?? null,
              session_id: body.session_id ?? null,
              text: body.text ?? '',
              source: 'user',
            });
            return sendJson(res, 201, entry);
          }
          if (method === 'POST' && url.pathname === '/memory/batch') {
            license.assertWritable();
            const body = JSON.parse(await readBody(req));
            return sendJson(res, 200, { changed: memoryStore.batch(body) });
          }
          const restoreMemoryMatch = url.pathname.match(/^\/memory\/([^/]+)\/restore$/);
          if (restoreMemoryMatch && method === 'POST') {
            license.assertWritable();
            const body = JSON.parse(await readBody(req)) as { scope?: string; id?: string };
            if (typeof body.id !== 'string' || (body.scope !== 'project' && body.scope !== 'session')
              || (body.scope === 'project' ? projectStore.get(body.id)?.id !== body.id : sessionStore.load(body.id)?.id !== body.id)) {
              return sendJson(res, 400, { error: 'INVALID_TARGET', message: '현재 존재하는 프로젝트 또는 대화를 선택하세요.' });
            }
            const entry = memoryStore.restore(decodeURIComponent(restoreMemoryMatch[1]), { scope: body.scope, id: body.id });
            return sendJson(res, entry ? 200 : 404, entry ?? { error: 'NOT_FOUND' });
          }
          const memoryActionMatch = url.pathname.match(/^\/memory\/([^/]+)\/(approve|reject)$/);
          if (memoryActionMatch && method === 'POST') {
            license.assertWritable();
            const memoryId = decodeURIComponent(memoryActionMatch[1]);
            const action = memoryActionMatch[2];
            if (action === 'approve') {
              const raw = await readBody(req);
              const body = (raw.trim() ? JSON.parse(raw) : {}) as { text?: string };
              const entry = memoryStore.approve(memoryId, { text: body.text });
              if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
              return sendJson(res, 200, entry);
            }
            const entry = memoryStore.reject(memoryId);
            if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
            return sendJson(res, 200, entry);
          }
          const memoryMatch = url.pathname.match(/^\/memory\/([^/]+)$/);
          if (memoryMatch) {
            const memoryId = decodeURIComponent(memoryMatch[1]);
            if (method === 'PUT') {
              license.assertWritable();
              const body = JSON.parse(await readBody(req)) as { text?: string; enabled?: boolean };
              const entry = memoryStore.update(memoryId, { text: body.text, enabled: body.enabled });
              if (!entry) return sendJson(res, 404, { error: 'NOT_FOUND' });
              return sendJson(res, 200, entry);
            }
            if (method === 'DELETE') {
              license.assertWritable();
              const ok = memoryStore.remove(memoryId);
              return sendJson(res, ok ? 200 : 404, { ok });
            }
          }
        } catch (e: unknown) {
          if (e instanceof UserMemoryStoreError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
        return sendJson(res, 404, { error: 'NOT_FOUND' });
      }

      if (method === 'GET' && url.pathname === '/skills') {
        license.assertFeature('chat');
        return sendJson(res, 200, {
          skills: listAllSkills(cqrRoot),
          capabilities: {},
        });
      }

      if (method === 'GET' && url.pathname === '/skills/selectable') {
        license.assertFeature('chat');
        return sendJson(res, 200, { skills: listSelectableSkills(cqrRoot) });
      }

      if (method === 'POST' && url.pathname === '/skills') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as {
            id: string;
            label: string;
            prompt: string;
            anchors_ko?: string[];
            anchors_en?: string[];
          };
          if (isBundledSkillId(body.id)) {
            return sendJson(res, 403, { error: 'BUNDLED_SKILL_ID' });
          }
          const rec = userSkillStore.create(body);
          return sendJson(res, 201, rec);
        } catch (e: unknown) {
          if (e instanceof UserSkillError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/skills/package') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as { zip_path?: string };
          if (!body.zip_path?.trim()) {
            return sendJson(res, 400, { error: 'SKILL_ZIP_PATH_REQUIRED', message: 'ZIP 파일 경로를 입력하세요.' });
          }
          const rec = userSkillStore.installPackage(body.zip_path, isBundledSkillId);
          let sizeReport: ReturnType<typeof scanSkillPromptSize> = null;
          try {
            sizeReport = scanSkillPromptSize(`user:${rec.id}`, cqrRoot);
          } catch {
            sizeReport = null;
          }
          return sendJson(res, 201, {
            ...rec,
            mode: `user:${rec.id}`,
            source: 'user',
            editable: false,
            removable: true,
            ...(sizeReport ? { size_report: sizeReport } : {}),
          });
        } catch (e: unknown) {
          if (e instanceof UserSkillError) {
            return sendJson(res, 400, {
              error: e.code,
              message: e.message,
              ...(e.existing ? { existing_id: e.existing.id, existing_label: e.existing.label } : {}),
            });
          }
          throw e;
        }
      }
      const skillMatch = url.pathname.match(/^\/skills\/([^/]+)$/);
      if (skillMatch) {
        const skillId = decodeURIComponent(skillMatch[1]);
        if (method === 'GET') {
          license.assertFeature('chat');
          if (isBundledSkillId(skillId)) {
            const bundled = listAllSkills(cqrRoot).find((s) => s.id === skillId);
            if (!bundled) return sendJson(res, 404, { error: 'NOT_FOUND' });
            const prompt = getSkillSystemPromptByMode(bundled.mode, cqrRoot);
            return sendJson(res, 200, { ...bundled, prompt: prompt ?? '' });
          }
          const rec = userSkillStore.get(skillId);
          if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
          return sendJson(res, 200, {
            id: rec.id,
            label: rec.label,
            mode: `user:${rec.id}`,
            source: 'user',
            editable: rec.install_kind !== 'package',
            removable: true,
            install_kind: rec.install_kind ?? 'prompt',
            description: rec.description,
            file_count: rec.file_count,
            anchors_ko: rec.anchors_ko,
            anchors_en: rec.anchors_en,
            prompt: rec.prompt,
            created_at: rec.created_at,
            updated_at: rec.updated_at,
          });
        }
        if (method === 'PUT') {
          license.assertWritable();
          license.assertFeature('chat');
          if (isBundledSkillId(skillId)) {
            return sendJson(res, 403, { error: 'BUNDLED_SKILL_READONLY' });
          }
          try {
            const body = JSON.parse(await readBody(req)) as {
              label?: string;
              prompt?: string;
              anchors_ko?: string[];
              anchors_en?: string[];
            };
            const rec = userSkillStore.update(skillId, body);
            return sendJson(res, 200, rec);
          } catch (e: unknown) {
            if (e instanceof UserSkillError) {
              return sendJson(res, 400, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
        if (method === 'DELETE') {
          license.assertWritable();
          license.assertFeature('chat');
          if (isBundledSkillId(skillId)) {
            return sendJson(res, 403, { error: 'BUNDLED_SKILL_READONLY' });
          }
          const ok = userSkillStore.delete(skillId);
          return sendJson(res, ok ? 200 : 404, { ok });
        }
      }

      if (method === 'POST' && url.pathname === '/skills') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as {
            id: string;
            label: string;
            prompt: string;
            anchors_ko?: string[];
            anchors_en?: string[];
          };
          if (isBundledSkillId(body.id)) {
            return sendJson(res, 403, { error: 'BUNDLED_SKILL_ID' });
          }
          const rec = userSkillStore.create(body);
          return sendJson(res, 201, rec);
        } catch (e: unknown) {
          if (e instanceof UserSkillError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      // --- Work kits / profiles (locker shelves + local overlays; not org module) ---
      if (method === 'GET' && url.pathname === '/profiles/catalog/config') {
        license.assertFeature('chat');
        return sendJson(res, 200, describeWorkKitCatalogConfig(cqrRoot));
      }

      if (method === 'GET' && url.pathname === '/profiles/catalog/check') {
        license.assertFeature('chat');
        try {
          const result = await checkWorkKitCatalogUpdateRemote(cqrRoot);
          return sendJson(res, 200, result);
        } catch (e: unknown) {
          if (e instanceof WorkKitCatalogError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/profiles/catalog/refresh') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as { feed_path?: string };
          const feed = await refreshWorkKitCatalog(cqrRoot, {
            feedPath: body.feed_path,
          });
          return sendJson(res, 200, {
            ok: true,
            sequence: feed.sequence,
            channel: feed.channel,
            group_count: feed.groups.length,
          });
        } catch (e: unknown) {
          if (e instanceof WorkKitCatalogError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      {
        const installMatch = url.pathname.match(
          /^\/profiles\/shelves\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9_-]{0,63})\/install$/,
        );
        if (method === 'POST' && installMatch) {
          license.assertWritable();
          license.assertFeature('chat');
          try {
            const body = JSON.parse(await readBody(req)) as { feed_path?: string; meta_only?: boolean };
            const result = await installWorkKitShelf(cqrRoot, installMatch[1], installMatch[2], {
              feedPath: body.feed_path,
              forceMetaOnly: body.meta_only === true,
            });
            return sendJson(res, 200, { ok: true, ...result });
          } catch (e: unknown) {
            if (e instanceof WorkKitCatalogError) {
              const status = e.code === 'KIT_NOT_IN_CATALOG' ? 404 : 400;
              return sendJson(res, status, { error: e.code, message: e.message });
            }
            throw e;
          }
        }

        const uninstallMatch = url.pathname.match(
          /^\/profiles\/shelves\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9_-]{0,63})\/uninstall$/,
        );
        if (method === 'POST' && uninstallMatch) {
          license.assertWritable();
          license.assertFeature('chat');
          const removed = uninstallWorkKitShelf(cqrRoot, uninstallMatch[1], uninstallMatch[2]);
          if (!removed) {
            return sendJson(res, 404, { error: 'KIT_NOT_INSTALLED', message: '설치된 키트가 없습니다.' });
          }
          return sendJson(res, 200, { ok: true, group: uninstallMatch[1], id: uninstallMatch[2] });
        }
      }

      if (method === 'GET' && url.pathname === '/profiles') {
        license.assertFeature('chat');
        return sendJson(res, 200, {
          ...listWorkKitProfileCatalog(cqrRoot),
          applied_work_kit: summarizeAppliedWorkKit(cqrRoot),
          organization_features: listOrganizationFeatures(cqrRoot),
        });
      }

      if (method === 'POST' && url.pathname === '/profiles') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as Partial<AgentProfile> & { id: string };
          const rec = saveAgentProfile(cqrRoot, body);
          return sendJson(res, 201, rec);
        } catch (e: unknown) {
          if (e instanceof AgentProfileError) {
            return sendJson(res, 400, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/profiles/apply') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as {
            group?: string;
            id?: string;
            confirm?: boolean;
          };
          const result = applyWorkKit(cqrRoot, {
            group: String(body.group ?? ''),
            id: String(body.id ?? ''),
            confirm: body.confirm,
          });
          return sendJson(res, 200, result);
        } catch (e: unknown) {
          if (e instanceof AgentProfileError) {
            const status = e.code === 'PROFILE_NOT_FOUND' || e.code === 'PROFILE_NOT_INSTALLED'
              ? 404
              : 400;
            return sendJson(res, status, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/profiles/unapply') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as {
            group?: string;
            id?: string;
            confirm?: boolean;
          };
          const result = unapplyWorkKit(cqrRoot, {
            group: String(body.group ?? ''),
            id: String(body.id ?? ''),
            confirm: body.confirm,
          });
          return sendJson(res, 200, result);
        } catch (e: unknown) {
          if (e instanceof AgentProfileError) {
            const status = e.code === 'PROFILE_NOT_APPLIED' || e.code === 'PROFILE_NOT_FOUND'
              ? 404
              : 400;
            return sendJson(res, status, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      if (method === 'POST' && url.pathname === '/profiles/restore-last') {
        license.assertWritable();
        license.assertFeature('chat');
        try {
          const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
          return sendJson(res, 200, restoreAgentProfileLastState(cqrRoot, body));
        } catch (e: unknown) {
          if (e instanceof AgentProfileError) {
            const status = e.code === 'PROFILE_NO_LAST_STATE' ? 404 : 400;
            return sendJson(res, status, { error: e.code, message: e.message });
          }
          throw e;
        }
      }

      {
        const applyMatch = url.pathname.match(/^\/profiles\/([a-z0-9][a-z0-9_-]{0,63})\/apply$/);
        if (method === 'POST' && applyMatch) {
          license.assertWritable();
          license.assertFeature('chat');
          try {
            const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
            const result = applyAgentProfile(cqrRoot, {
              id: applyMatch[1],
              confirm: body.confirm,
            });
            return sendJson(res, 200, result);
          } catch (e: unknown) {
            if (e instanceof AgentProfileError) {
              const status = e.code === 'PROFILE_NOT_FOUND' ? 404 : 400;
              return sendJson(res, status, { error: e.code, message: e.message });
            }
            throw e;
          }
        }
        const delMatch = url.pathname.match(/^\/profiles\/([a-z0-9][a-z0-9_-]{0,63})$/);
        if (method === 'DELETE' && delMatch) {
          license.assertWritable();
          license.assertFeature('chat');
          const removed = deleteAgentProfile(cqrRoot, delMatch[1]);
          if (!removed) return sendJson(res, 404, { error: 'PROFILE_NOT_FOUND' });
          return sendJson(res, 200, { ok: true, id: delMatch[1] });
        }
      }

      // --- Local agent plugins (data/agent-plugins) ---
      if (method === 'GET' && url.pathname === '/agent-plugins') {
        license.assertFeature('chat');
        ensureShippedProductPlugins(cqrRoot);
        const plugins = listAgentPlugins(cqrRoot, { useCache: false }).map((p) => ({
          id: p.id,
          name: p.manifest.name,
          enabled: p.enabled,
          risk: p.manifest.risk,
          description: p.manifest.description,
          runner: p.manifest.runner.kind,
          lab_smoke: isLabSmokePluginId(p.id),
        }));
        return sendJson(res, 200, {
          plugins,
          templates: listPluginTemplates(cqrRoot, { forUi: true }),
          lab_smoke_count: plugins.filter((p) => p.lab_smoke).length,
        });
      }

      if (method === 'GET' && url.pathname === '/agent-plugins/templates') {
        license.assertFeature('chat');
        ensureShippedProductPlugins(cqrRoot);
        return sendJson(res, 200, { templates: listPluginTemplates(cqrRoot, { forUi: true }) });
      }

      if (method === 'POST' && url.pathname === '/agent-plugins/purge-lab-smoke') {
        license.assertWritable();
        license.assertFeature('chat');
        let body: { confirm?: boolean };
        try {
          body = JSON.parse(await readBody(req)) as { confirm?: boolean };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON', message: 'JSON body required' });
        }
        const raw = purgeLabSmokePlugins(cqrRoot, { confirm: body.confirm === true });
        const doc = JSON.parse(raw) as { ok?: boolean };
        return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
      }

      if (method === 'POST' && url.pathname === '/agent-plugins') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as {
          id?: string;
          confirm?: boolean;
          tool_json?: string | Record<string, unknown>;
          run_source?: string;
          template_id?: string;
        };
        if (body.template_id) {
          const raw = installAgentPluginFromTemplate(cqrRoot, {
            template_id: body.template_id,
            id: body.id,
            confirm: body.confirm === true,
          });
          const doc = JSON.parse(raw) as { ok?: boolean };
          return sendJson(res, doc.ok ? 201 : 400, JSON.parse(raw));
        }
        const raw = installAgentPlugin(cqrRoot, {
          id: String(body.id ?? ''),
          confirm: body.confirm === true,
          tool_json: body.tool_json,
          run_source: body.run_source,
          created_by: 'user',
        });
        const doc = JSON.parse(raw) as { ok?: boolean };
        return sendJson(res, doc.ok ? 201 : 400, JSON.parse(raw));
      }

      const pluginEnableMatch = url.pathname.match(/^\/agent-plugins\/([^/]+)\/enabled$/);
      if (pluginEnableMatch && method === 'POST') {
        license.assertWritable();
        license.assertFeature('chat');
        const pluginId = decodeURIComponent(pluginEnableMatch[1]);
        const body = JSON.parse(await readBody(req)) as {
          enabled?: boolean;
          confirm?: boolean;
        };
        const raw = setAgentPluginEnabled(cqrRoot, {
          id: pluginId,
          enabled: body.enabled === true,
          confirm: body.confirm === true,
        });
        const doc = JSON.parse(raw) as { ok?: boolean };
        return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
      }

      const pluginDeleteMatch = url.pathname.match(/^\/agent-plugins\/([^/]+)$/);
      if (pluginDeleteMatch && method === 'DELETE') {
        license.assertWritable();
        license.assertFeature('chat');
        const pluginId = decodeURIComponent(pluginDeleteMatch[1]);
        let body: { confirm?: boolean } = {};
        try {
          const rawBody = await readBody(req);
          if (rawBody.trim()) body = JSON.parse(rawBody) as { confirm?: boolean };
        } catch {
          /* empty body ok if confirm via query */
        }
        const confirm =
          body.confirm === true || url.searchParams.get('confirm') === '1';
        const raw = uninstallAgentPlugin(cqrRoot, { id: pluginId, confirm });
        const doc = JSON.parse(raw) as { ok?: boolean };
        return sendJson(res, doc.ok ? 200 : 400, JSON.parse(raw));
      }

      if (method === 'GET' && url.pathname === '/sessions') {
        license.assertFeature('chat');
        return sendJson(res, 200, { sessions: sessionStore.list() });
      }

      const sessionTodoMatch = url.pathname.match(/^\/sessions\/([^/]+)\/todos$/);
      const videoJobMatch = url.pathname.match(/^\/sessions\/([^/]+)\/video-jobs\/([^/]+)\/retrieve$/);
      if (videoJobMatch && method === 'POST') {
        license.assertWritable();
        license.assertFeature('chat');
        const sid = decodeURIComponent(videoJobMatch[1]);
        const jobId = decodeURIComponent(videoJobMatch[2]);
        if (!/^[A-Za-z0-9._:-]{1,200}$/.test(jobId)) return sendJson(res, 400, { error: 'INVALID_VIDEO_JOB_ID' });
        const out = await orchestrator.retrieveVideoJob(sid, jobId);
        if (!out.ok) return sendJson(res, out.status, { error: out.error });
        res.setHeader('Cache-Control', 'no-store');
        return sendJson(res, 200, out);
      }

      if (sessionTodoMatch && method === 'GET') {
        const sid = decodeURIComponent(sessionTodoMatch[1]);
        if (!sessionStore.exists(sid)) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
        const ledger = loadAgentRunMeta(cqrRoot, sid).todoLedger;
        res.setHeader('Cache-Control', 'no-store');
        return sendJson(res, 200, { sessionId: sid, todos: ledger?.todos ?? [], updatedAt: ledger?.updatedAt ?? null });
      }

      const sessionPinnedMatch = url.pathname.match(/^\/sessions\/([^/]+)\/pinned-instructions$/);
      if (sessionPinnedMatch && method === 'GET') {
        license.assertFeature('chat');
        if (!sessionStore.exists(sessionPinnedMatch[1])) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
        return sendJson(res, 200, { items: sessionStore.getPinnedInstructions(sessionPinnedMatch[1]) });
      }
      if (sessionPinnedMatch && method === 'PUT') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { items?: unknown };
        if (!Array.isArray(body.items)) return sendJson(res, 400, { error: 'INVALID_PINNED_INSTRUCTIONS' });
        const items = sessionStore.setPinnedInstructions(sessionPinnedMatch[1], body.items);
        if (!items) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
        return sendJson(res, 200, { items });
      }

      const sessionModelMatch = url.pathname.match(/^\/sessions\/([^/]+)\/preferred-model$/);
      if (sessionModelMatch && method === 'PUT') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { model?: string };
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        if (!model || model.length > 240) {
          return sendJson(res, 400, { error: 'INVALID_MODEL' });
        }
        const rec = sessionStore.setPreferredModel(sessionModelMatch[1], model);
        if (!rec) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
        return sendJson(res, 200, rec);
      }

      const sessionSettingsMatch = url.pathname.match(/^\/sessions\/([^/]+)\/scope-settings$/);
      if (sessionSettingsMatch && method === 'PUT') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as {
          preferred_model?: string | null;
          allowed_paths?: string[];
        };
        if (body.allowed_paths !== undefined) {
          const current = sessionStore.load(sessionSettingsMatch[1]);
          if (!current) return sendJson(res, 404, { error: 'NOT_FOUND' });
          const checked = validateScopeAllowedPaths(body.allowed_paths, {
            allowNas: hasNasWriteConsent(getOverrides()),
            existing: current.allowed_paths ?? [],
          });
          if (!checked.ok) {
            return sendJson(res, checked.error === 'INVALID_ALLOWED_PATH' ? 400 : 403, {
              error: checked.error,
              path: checked.path,
              message: checked.message,
            });
          }
          body.allowed_paths = checked.roots;
        }
        const rec = sessionStore.setScopeSettings(sessionSettingsMatch[1], body);
        if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, sessionStore.getSummary(rec));
      }

      const sessionPolicyMatch = url.pathname.match(/^\/sessions\/([^/]+)\/execution-policy$/);
      if (sessionPolicyMatch && method === 'PUT') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as {
          reasoning?: ReasoningLevel;
          autopilot?: 'off' | 'auto' | 'on';
          approval?: 'ask' | 'delegate' | 'autopilot';
        };
        if (!sessionStore.setExecutionPolicy(sessionPolicyMatch[1], normalizeExecutionPolicy(body))) {
          return sendJson(res, 404, { error: 'NOT_FOUND' });
        }
        // Response shape unchanged: the full public record (this route is not on the run-start path).
        const rec = sessionStore.load(sessionPolicyMatch[1]);
        if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, sessionStore.publicRecord(rec));
      }

      const planBuildHandoffMatch = url.pathname.match(/^\/sessions\/([^/]+)\/plan-build-handoff$/);
      if (planBuildHandoffMatch && method === 'GET') {
        const rec = sessionStore.load(decodeURIComponent(planBuildHandoffMatch[1]));
        if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const { previewPlanBuild } = await import('../sessions/plan-build-handoff.js');
        return sendJson(res, 200, previewPlanBuild(rec));
      }
      if (planBuildHandoffMatch && method === 'POST') {
        license.assertWritable();
        license.assertFeature('chat');
        const sourceId = decodeURIComponent(planBuildHandoffMatch[1]);
        if (activeChatRunInfo(sourceId)) {
          return sendJson(res, 409, { error: 'CHAT_RUN_BUSY', message: '진행 중인 작업이 끝난 뒤 Build하세요.' });
        }
        const body = JSON.parse(await readBody(req)) as { model?: unknown; reasoning?: unknown };
        const { createPlanBuildHandoff } = await import('../sessions/plan-build-handoff.js');
        const out = createPlanBuildHandoff({
          sessionStore,
          cqrRoot,
          sourceSessionId: sourceId,
          model: body.model,
          reasoning: body.reasoning,
        });
        if (!out.ok) return sendJson(res, out.status, { error: out.error, message: out.message });
        if (out.session.project_id) projectStore.touch(out.session.project_id);
        return sendJson(res, 201, {
          session: {
            ...sessionStore.publicRecord(out.session),
            workspace_root_project_id: projectStore.resolveWorkspaceRootId(out.session.project_id ?? null),
          },
          build_message: out.build_message,
          plan_constraints_locked: out.plan_constraints_locked,
        });
      }

      const sessionWorkspaceMatch = url.pathname.match(/^\/sessions\/([^/]+)\/workspace$/);
      const sessionArchiveMatch = url.pathname.match(/^\/sessions\/([^/]+)\/archive$/);
      if (sessionArchiveMatch && method === 'PUT') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { archived?: boolean };
        const summary = sessionStore.setArchived(sessionArchiveMatch[1], body.archived !== false);
        if (!summary) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, summary);
      }

      if (sessionWorkspaceMatch && method === 'PUT') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { workspace_project_id?: string | null; folder_path?: unknown };
        const hasFolderPath = Object.prototype.hasOwnProperty.call(body, 'folder_path');
        if (!hasFolderPath && !Object.prototype.hasOwnProperty.call(body, 'workspace_project_id')) {
          return sendJson(res, 400, { error: 'WORKSPACE_PROJECT_ID_REQUIRED' });
        }
        if (!sessionStore.load(sessionWorkspaceMatch[1])) return sendJson(res, 404, { error: 'NOT_FOUND' });
        let workspaceProjectId = String(body.workspace_project_id ?? '').trim() || null;
        if (hasFolderPath) {
          if (Object.prototype.hasOwnProperty.call(body, 'workspace_project_id')
            || typeof body.folder_path !== 'string' || !body.folder_path.trim()
            || !path.isAbsolute(body.folder_path.trim())) {
            return sendJson(res, 400, { error: 'INVALID_WORKSPACE_PATH', message: '연결할 폴더의 전체 경로를 입력하세요.' });
          }
          const folderPath = body.folder_path.trim();
          try {
            assertDevWorkspaceRoot(folderPath, { allowNas: hasNasWriteConsent(getOverrides()) });
          } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            return sendJson(res, 403, { error: 'WORKSPACE_NOT_ALLOWED', message });
          }
          // Register for reuse without changing the PC-wide default or chat ownership.
          workspaceProjectId = projectStore.upsertWorkspaceRoot(folderPath).id;
        }
        if (workspaceProjectId) {
          const workspaceProject = projectStore.get(workspaceProjectId);
          if (
            !workspaceProject
            || projectStore.resolveKind(workspaceProject) !== 'workspace_root'
            || !workspaceProject.folder_path?.trim()
          ) {
            return sendJson(res, 400, {
              error: 'WORKSPACE_ROOT_REQUIRED',
              message: '등록된 작업 폴더만 이 채팅에 연결할 수 있습니다.',
            });
          }
          try {
            assertDevWorkspaceRoot(workspaceProject.folder_path, {
              allowNas: hasNasWriteConsent(getOverrides()),
            });
          } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            return sendJson(res, 403, { error: 'WORKSPACE_NOT_ALLOWED', message });
          }
        }
        const rec = sessionStore.setWorkspaceProject(sessionWorkspaceMatch[1], workspaceProjectId);
        if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, sessionStore.publicRecord(rec));
      }

      const sessionSummaryMatch = url.pathname.match(/^\/sessions\/([^/]+)\/summary$/);
      if (sessionSummaryMatch && method === 'POST') {
        license.assertWritable();
        license.assertFeature('chat');
        const source = sessionStore.load(sessionSummaryMatch[1]);
        if (!source) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const body = JSON.parse(await readBody(req)) as { create_session?: boolean; model?: string };
        const transcript = source.messages
          .filter((message) => !message.model_exclude && message.content.trim())
          .map((message) => `${message.role === 'user' ? '사용자' : '어시스턴트'}: ${message.content.trim()}`)
          .join('\n\n')
          .slice(-60_000);
        if (!transcript) return sendJson(res, 400, { error: 'EMPTY_SESSION' });

        const targetId = randomUUID();
        // Summarize in an unbound session: a project-bound chat would start the tool-using
        // workspace agent with no approval channel, fed by the whole (possibly web-derived)
        // transcript. The project binding is attached only after the summary is written.
        sessionStore.ensure(targetId, {
          project_id: null,
          execution_policy: source.execution_policy,
        });
        // Runs inside a ChatRun (redesign step 6): a client disconnect, app exit or the
        // whole-task deadline stops the summary model call.
        const summarySignal = clientAbortSignal(req, res);
        let summaryRun;
        try { summaryRun = beginChatRun(targetId, randomUUID(), summarySignal, { kind: 'api' }); }
        catch (error) {
          sessionStore.delete(targetId);
          if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
          throw error;
        }
        try {
          const result = await executeChatRun(summaryRun, summarySignal, (runSignal) => orchestrator.handle({
            mode: 'chat',
            model: body.model || 'auto',
            message: [
              '아래 대화를 후속 대화에 사용할 수 있도록 한국어로 압축 요약하라.',
              '사용자 의도, 핵심 논리, 결정 사항, 미해결 쟁점과 다음에 이어갈 내용만 보존한다.',
              '도구 호출, 실행 로그, 파일 경로, 작업 공간 설정, 모델/승인 정책 같은 기능적 메타데이터는 제외한다.',
              '새로운 작업을 실행하거나 제안하지 말고 요약문만 출력한다.',
              '',
              transcript,
            ].join('\n'),
          }, targetId, { signal: runSignal }), (stopped) => sessionStore.finalizeStoppedRun(stopped));
          if (!result) {
            sessionStore.delete(targetId);
            return sendJson(res, 409, { error: 'RUN_STOPPED', reason: summaryRun.stopReason ?? 'user' });
          }
          const summary = result.content.trim();
          if (body.create_session) {
            // Generated media is carried by code (not by the model's summary text) so it stays
            // playable and remains a live GC reference after the source session is deleted.
            sessionStore.replaceWithSummary(
              targetId,
              summary,
              source.title,
              collectSessionMediaUrls(source.messages),
            );
            if (source.project_id) sessionStore.setProject(targetId, source.project_id);
          } else {
            sessionStore.delete(targetId);
          }
          return sendJson(res, 200, {
            summary,
            session_id: body.create_session ? targetId : null,
          });
        } catch (error) {
          sessionStore.delete(targetId);
          throw error;
        }
      }

      // Live run + its last checkpointed draft, so a reopened UI knows a turn is still
      // running or finishing a stop (otherwise a new send would hit CHAT_RUN_BUSY blind).
      const liveRunView = (sessionId: string) => {
        const info = activeChatRunInfo(sessionId);
        if (!info) return null;
        const draft = sessionStore.liveDraft(sessionId, info.run_id);
        return { ...info, ...(draft ? { draft } : {}) };
      };

      const messagePageMatch = url.pathname.match(/^\/sessions\/([^/]+)\/messages$/);
      if (method === 'GET' && messagePageMatch) {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        const rawBefore = url.searchParams.get('before');
        const before = rawBefore === null ? undefined : Number(rawBefore);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200
          || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) {
          return sendJson(res, 400, { error: 'INVALID_MESSAGE_PAGE' });
        }
        const page = sessionStore.messagePage(messagePageMatch[1], limit, before);
        if (!page) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
        // Only the newest page carries live-run state; older pages are history only.
        const activeRun = before === undefined ? liveRunView(messagePageMatch[1]) : null;
        return sendJson(res, 200, activeRun ? { ...page, active_run: activeRun } : page);
      }

      // N2: stored size of one conversation (cheap, sizes only) and 「실행 기록 정리」.
      const sessionStorageMatch = url.pathname.match(/^\/sessions\/([^/]+)\/storage$/);
      if (sessionStorageMatch && method === 'GET') {
        license.assertFeature('chat');
        const info = sessionStore.storageInfo(decodeURIComponent(sessionStorageMatch[1]));
        if (!info) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, info);
      }
      // N3: run ledger of one conversation (run tables only; the transcript is not read).
      const sessionRunsMatch = url.pathname.match(/^\/sessions\/([^/]+)\/runs(?:\/([^/]+))?$/);
      if (sessionRunsMatch && method === 'GET') {
        license.assertFeature('chat');
        const sid = decodeURIComponent(sessionRunsMatch[1]);
        if (sessionRunsMatch[2]) {
          const runId = decodeURIComponent(sessionRunsMatch[2]);
          const run = sessionStore.runRecord(sid, runId);
          if (!run) return sendJson(res, 404, { error: 'NOT_FOUND' });
          return sendJson(res, 200, { run, events: sessionStore.runEvents(sid, runId) });
        }
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '20', 10);
        return sendJson(res, 200, { runs: sessionStore.listRuns(sid, Number.isFinite(limit) ? limit : 20) });
      }
      const sessionCompactMatch = url.pathname.match(/^\/sessions\/([^/]+)\/compact$/);
      if (sessionCompactMatch && method === 'POST') {
        license.assertWritable();
        license.assertFeature('chat');
        const sid = decodeURIComponent(sessionCompactMatch[1]);
        // A running turn writes its pending tool rows when it ends; compacting under it would race.
        if (activeChatRunInfo(sid)) {
          return sendJson(res, 409, { error: 'CHAT_RUN_BUSY', message: '진행 중인 작업이 끝난 뒤 정리하세요.' });
        }
        const result = sessionStore.compactToolActivity(sid);
        if (!result) return sendJson(res, 404, { error: 'NOT_FOUND' });
        return sendJson(res, 200, { ...result, storage: sessionStore.storageInfo(sid) });
      }

      const sessionMatch = url.pathname.match(/^\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const sid = sessionMatch[1];
        if (method === 'GET') {
          license.assertFeature('chat');
          // ?recent=N: metadata + newest N messages + messages_page cursor (older pages via
          // GET /sessions/:id/messages?before=). Without it the full record is returned as before.
          const rawRecent = url.searchParams.get('recent');
          let rec: ReturnType<typeof sessionStore.load>;
          if (rawRecent !== null) {
            const recent = Number(rawRecent);
            if (!Number.isSafeInteger(recent) || recent < 1 || recent > 200) {
              return sendJson(res, 400, { error: 'INVALID_MESSAGE_PAGE' });
            }
            rec = sessionStore.loadRecent(sid, recent);
          } else {
            rec = sessionStore.load(sid);
          }
          if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
          const activeRun = liveRunView(sid);
          const publicRec = sessionStore.publicRecord(rec);
          const withStorage = { ...publicRec, storage: sessionStore.storageInfo(sid) };
          return sendJson(res, 200, activeRun ? { ...withStorage, active_run: activeRun } : withStorage);
        }
        if (method === 'PUT') {
          license.assertWritable();
          license.assertFeature('chat');
          const body = JSON.parse(await readBody(req)) as { title?: unknown; project_id?: string | null };
          if (typeof body.title === 'string') {
            if (!body.title.trim()) {
              return sendJson(res, 400, { error: 'INVALID_TITLE', message: '챗 이름을 입력하세요.' });
            }
            const rec = sessionStore.rename(sid, body.title);
            if (!rec) return sendJson(res, 404, { error: 'SESSION_NOT_FOUND' });
            return sendJson(res, 200, sessionStore.publicRecord(rec));
          }
          if (!('project_id' in body)) {
            return sendJson(res, 400, { error: 'PROJECT_ID_REQUIRED' });
          }
          const projectId =
            body.project_id === undefined || body.project_id === null || body.project_id === ''
              ? null
              : body.project_id;
          if (projectId && !projectStore.get(projectId)) {
            return sendJson(res, 404, { error: 'PROJECT_NOT_FOUND' });
          }
          const rec = sessionStore.setProject(sid, projectId);
          if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
          if (projectId) projectStore.touch(projectId);
          return sendJson(res, 200, sessionStore.publicRecord(rec));
        }
        if (method === 'DELETE') {
          license.assertWritable();
          license.assertFeature('chat');
          const ok = sessionStore.delete(sid);
          if (ok) {
            try {
              cleanupSessionDocuments(sid);
            } catch {
              // Document cleanup is best-effort; session deletion already succeeded.
            }
          }
          return sendJson(res, ok ? 200 : 404, { ok });
        }
      }

      if (method === 'POST' && url.pathname === '/sessions') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { id?: string; project_id?: string | null; workspace_project_id?: string | null };
        const id = body.id?.trim() || randomUUID();
        const hasProjectField = Object.prototype.hasOwnProperty.call(body, 'project_id');
        const membershipProjectId = hasProjectField
          ? (body.project_id === undefined || body.project_id === null || body.project_id === '' ? null : body.project_id)
          : (body.workspace_project_id === undefined || body.workspace_project_id === null || body.workspace_project_id === ''
              ? null
              : body.workspace_project_id);
        if (membershipProjectId && !projectStore.get(membershipProjectId)) {
          return sendJson(res, 400, { error: 'PROJECT_NOT_FOUND' });
        }
        const ensureOpts: Parameters<typeof sessionStore.ensure>[1] = {
          project_id: membershipProjectId,
          execution_policy: defaultExecutionPolicyFromConfig(loadUserOverrides(userConfigPath)),
        };
        const rec = sessionStore.ensure(id, ensureOpts);
        if (membershipProjectId) projectStore.touch(membershipProjectId);
        // New-chat fast path: the client no longer re-fetches GET /sessions/:id and the
        // whole /workspace tree just to learn the containing workspace root.
        return sendJson(res, 201, {
          ...sessionStore.publicRecord(rec),
          workspace_root_project_id: projectStore.resolveWorkspaceRootId(membershipProjectId),
        });
      }

      if (method === 'POST' && url.pathname === '/sessions/import') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = JSON.parse(await readBody(req)) as { session?: unknown; project_id?: string | null; workspace_project_id?: string | null };
        const hasProjectField = Object.prototype.hasOwnProperty.call(body, 'project_id');
        const projectId = hasProjectField ? (body.project_id ?? null) : (body.workspace_project_id ?? null);
        if (projectId && !projectStore.get(projectId)) return sendJson(res, 404, { error: 'PROJECT_NOT_FOUND' });
        const rec = sessionStore.importPortable(body.session, projectId);
        if (projectId) projectStore.touch(projectId);
        return sendJson(res, 201, sessionStore.publicRecord(rec));
      }

      if (method === 'POST' && url.pathname === '/chat/tool-approval') {
        license.assertWritable();
        license.assertFeature('chat');
        const body = await readBody(req);
        let doc: { id?: string; approved?: boolean };
        try {
          doc = JSON.parse(body) as { id?: string; approved?: boolean };
        } catch {
          return sendJson(res, 400, { error: 'INVALID_JSON' });
        }
        const id = typeof doc.id === 'string' ? doc.id.trim() : '';
        if (!id) return sendJson(res, 400, { error: 'MISSING_ID' });
        const ok = resolveToolApproval(id, doc.approved === true);
        return sendJson(res, ok ? 200 : 404, { ok, id, approved: doc.approved === true });
      }

      if (method === 'POST' && url.pathname === '/chat/cancel') {
        license.assertWritable();
        license.assertFeature('chat');
        const session = sessionFromReq(req);
        const doc = JSON.parse(await readBody(req)) as { runId?: unknown };
        if (!validChatRunId(doc.runId)) return sendJson(res, 400, { error: 'INVALID_RUN_ID' });
        const state = cancelChatRun(session, doc.runId);
        return sendJson(res, 200, { runId: doc.runId, state, ...chatRunStopDetail(session, doc.runId) });
      }

      if (method === 'POST' && url.pathname === '/chat/stream') {
        license.assertWritable();
        license.assertFeature('chat');
        const session = sessionFromReq(req);
        const body = await readBody(req);
        const reqDoc = parseChatRequest(body);
        if (reqDoc.mode === 'image_gen') license.assertFeature('image_generation');
        if (reqDoc.mode === 'deep_research') license.assertFeature('deep_research');
        if (reqDoc.mode === 'web_dev') license.assertFeature('web_dev');
        if (reqDoc.mode === 'web_landing') license.assertFeature('web_dev');
        if (reqDoc.mode === 'browser_automation') license.assertFeature('browser_automation');
        if (reqDoc.mode === 'browser_agent') license.assertFeature('browser_automation');
        if (reqDoc.mode === 'web_crawl') license.assertFeature('deep_research');
        const signal = clientAbortSignal(req, res);
        let run;
        try { run = beginChatRun(session, reqDoc.runId ?? randomUUID(), signal); }
        catch (error) {
          if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
          throw error;
        }
        try {
          await executeChatRun(run, signal,
            (runSignal) => orchestrator.handleStream(reqDoc, session, res, runSignal),
            (stopped) => sessionStore.finalizeStoppedRun(stopped));
        } finally {
          // A deadline or app-exit stop is not requested by this client: end its stream with a
          // terminal `stopped` event (the saved reply carries the reason) instead of a bare close.
          if ((run.stopReason === 'deadline' || run.stopReason === 'shutdown') && !res.writableEnded) {
            sseStopped(res, { run });
          }
          if (!res.writableEnded) res.end();
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/chat') {
        license.assertWritable();
        license.assertFeature('chat');
        const session = sessionFromReq(req);
        const body = await readBody(req);
        const reqDoc = parseChatRequest(body);
        if (reqDoc.mode === 'image_gen') license.assertFeature('image_generation');
        if (reqDoc.mode === 'deep_research') license.assertFeature('deep_research');
        if (reqDoc.mode === 'web_dev') license.assertFeature('web_dev');
        if (reqDoc.mode === 'web_landing') license.assertFeature('web_dev');
        if (reqDoc.mode === 'browser_automation') license.assertFeature('browser_automation');
        if (reqDoc.mode === 'browser_agent') license.assertFeature('browser_automation');
        if (reqDoc.mode === 'web_crawl') license.assertFeature('deep_research');
        const signal = clientAbortSignal(req, res);
        let run;
        try { run = beginChatRun(session, reqDoc.runId ?? randomUUID(), signal); }
        catch (error) {
          if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
          throw error;
        }
        const result = await executeChatRun(run, signal,
          (runSignal) => orchestrator.handle(reqDoc, session, { signal: runSignal }),
          (stopped) => sessionStore.finalizeStoppedRun(stopped));
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && url.pathname === '/generate/image') {
        license.assertFeature('image_generation');
        const session = sessionFromReq(req);
        const body = JSON.parse(await readBody(req)) as { prompt: string };
        const signal = clientAbortSignal(req, res);
        let run;
        try { run = beginChatRun(session, randomUUID(), signal, { kind: 'api' }); }
        catch (error) {
          if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
          throw error;
        }
        const result = await executeChatRun(run, signal,
          (runSignal) => orchestrator.handle({ message: body.prompt, mode: 'image_gen', attachments: [] }, session, { signal: runSignal }),
          (stopped) => sessionStore.finalizeStoppedRun(stopped));
        if (!result) return sendJson(res, 409, { error: 'RUN_STOPPED', reason: run.stopReason ?? 'user' });
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && url.pathname === '/research') {
        license.assertFeature('deep_research');
        const session = sessionFromReq(req);
        const body = JSON.parse(await readBody(req)) as { query: string };
        const signal = clientAbortSignal(req, res);
        let run;
        try { run = beginChatRun(session, randomUUID(), signal, { kind: 'api' }); }
        catch (error) {
          if (error instanceof ChatRunConflict) return sendJson(res, 409, { error: error.code });
          throw error;
        }
        const result = await executeChatRun(run, signal,
          (runSignal) => orchestrator.handle({ message: body.query, mode: 'deep_research', attachments: [] }, session, { signal: runSignal }),
          (stopped) => sessionStore.finalizeStoppedRun(stopped));
        if (!result) return sendJson(res, 409, { error: 'RUN_STOPPED', reason: run.stopReason ?? 'user' });
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && url.pathname === '/browser/screenshot') {
        license.assertWritable();
        license.assertFeature('browser_automation');
        const body = JSON.parse(await readBody(req)) as { url: string; session_id?: string };
        if (!body.url?.trim()) return sendJson(res, 400, { error: 'URL_REQUIRED' });
        const overrides = getOverrides();
        const result = await browserScreenshotViaMcp(body.url.trim(), {
          cqrRoot,
          headless: overrides.playwright_headless !== false,
          allowLocalhost: overrides.playwright_allow_localhost === true,
          sessionId: body.session_id,
        });
        const status = result.ok ? 200 : 503;
        return sendJson(res, status, result);
      }

      if (method === 'POST' && url.pathname === '/browser/navigate') {
        license.assertWritable();
        license.assertFeature('browser_automation');
        const body = JSON.parse(await readBody(req)) as { url: string };
        if (!body.url?.trim()) return sendJson(res, 400, { error: 'URL_REQUIRED' });
        const overrides = getOverrides();
        const result = await browserNavigateViaMcp(body.url.trim(), {
          cqrRoot,
          headless: overrides.playwright_headless !== false,
          allowLocalhost: overrides.playwright_allow_localhost === true,
        });
        const status = result.ok ? 200 : 503;
        return sendJson(res, status, result);
      }

      return sendJson(res, 404, { error: 'Not found' });
}
