// Route group: /health, /system/* (update gate, live runs, ui-busy).
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { listActiveChatRuns, stopAllChatRuns } from '../chat/chat-runs.js';
import { RUN_LIMITS } from '../runtime/limits-ledger.js';
import { evaluateUpdateGate } from '../system/update-gate.js';
import { evaluateWorkEnvironmentPending } from '../system/work-environment-pending.js';
import { setMutateReviewPending, setWorkspaceBusy, uiBusySnapshot } from '../system/ui-busy-state.js';
import {
  compactLlmRuntimeStatus,
  peekLlmRuntimeStatus,
  refreshLlmRuntimeStatusInBackground,
} from '../runtime/llm-runtime-status.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleSystemRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, port, appVersion, workspaceUiDir, userConfigPath, license, providerStore, personalScheduler, personalSchedulerRuntime } = rc.ctx;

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
    // N7: `runs` (additive) lets a reloaded screen re-adopt the runs it no longer streams.
    return sendJson(res, 200, { count: rows.length, sessions: rows.map((row) => row.session_id), kinds, runs: rows });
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

  return NEXT_ROUTE;
}
