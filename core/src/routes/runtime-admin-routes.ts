// Route group: /runtime/*, /license/*, /admin/diagnostics.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadDeployDefaults } from '../config/deploy-defaults.js';
import { summarizeLlmUsage, setLlmUsageTracking } from '../providers/llm-usage-summary.js';
import { recoverPendingCostBackfills } from '../providers/llm-usage-log.js';
import { probePlaywright } from '../browser/playwright-probe.js';
import { getPlaywrightMcpDiagnostics } from '../browser/playwright-mcp-bridge.js';
import { scanSkillPromptSizes } from '../skills/skill-size-scan.js';
import { getAutomatonDiagnostics } from '../automaton/adapter.js';
import { collectLlmRuntimeStatus } from '../runtime/llm-runtime-status.js';
import { loadProblemHistory } from '../runtime/problem-history.js';
import { listContextLimitMismatches } from '../providers/model-context-limits.js';
import { listRecentSoftCostWarns } from '../agent/agent-perf-metrics.js';
import { softRpmLimit, softStepLatencyWarnMs } from '../providers/harness-policy.js';
import { sendJson, readBody } from '../http/json.js';
import { summarizeAgentAuditLedger, formatAuditSummaryBrief } from '../agent/agent-audit-ledger.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleRuntimeAdminRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, paths, port, appVersion, userConfigPath, license, getOverrides, providerStore, sessionStore, setup, llamaBinary } = rc.ctx;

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

  return NEXT_ROUTE;
}
