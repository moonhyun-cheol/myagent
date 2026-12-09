#!/usr/bin/env node
/**
 * Redesign step 3-2: the limits ledger (core/src/runtime/limits-ledger.ts) must not change any
 * value. Checks (1) every re-exported constant still equals its d6d24c8 value, (2) every env
 * parser returns exactly what the d6d24c8 implementation returned for a fuzz set of inputs,
 * and (3) the ledger stays import-free (no import cycles). Needs a current core/dist.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (rel) => import(pathToFileURL(join(productRoot, 'core', 'dist', rel)).href);

const ledger = await dist('runtime/limits-ledger.js');
const runTypes = await dist('agent/agent-run-types.js');
const stepBudget = await dist('agent/step-budget-review.js');
const failurePlane = await dist('agent/agent-failure-plane.js');
const continuity = await dist('agent/agent-session-continuity.js');
const loopGuard = await dist('agent/tool-loop-guard.js');
const verifyLoop = await dist('agent/verify-loop.js');
const contextProfile = await dist('agent/agent-context-profile.js');
const harness = await dist('providers/harness-policy.js');
const retry = await dist('providers/retry-policy.js');
const streamIdle = await dist('providers/stream-idle.js');
const approval = await dist('agent/tool-approval.js');
const autoReview = await dist('agent/approval-auto-review.js');
const search = await dist('agent/workspace-search.js');
const wsIndex = await dist('agent/index/agent-workspace-index.js');
const embed = await dist('agent/index/agent-embedding-index.js');
const ssh = await dist('ssh/ssh-service.js');
const automaton = await dist('automaton/timeouts.js');

let checks = 0;
const eq = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks += 1; };

// (1) Re-exported constants keep their d6d24c8 values.
eq(runTypes.MAX_AGENT_STEPS, 100, 'MAX_AGENT_STEPS');
eq(runTypes.AGENT_STEP_TIMEOUT_MS, 600_000, 'AGENT_STEP_TIMEOUT_MS');
eq(stepBudget.STEP_BUDGET_EXTENSION, 50, 'STEP_BUDGET_EXTENSION');
eq(stepBudget.STEP_BUDGET_MAX_AUTO_GRANTS, 2, 'STEP_BUDGET_MAX_AUTO_GRANTS');
eq(stepBudget.STEP_BUDGET_TIME_CHECK_INTERVAL_MS, 30 * 60_000, 'STEP_BUDGET_TIME_CHECK_INTERVAL_MS');
eq(stepBudget.STEP_BUDGET_AUTO_GRANT_MAX_ELAPSED_MS, 60 * 60_000, 'STEP_BUDGET_AUTO_GRANT_MAX_ELAPSED_MS');
eq(continuity.DEFAULT_MAX_CONTINUATION_RESUMES, 5, 'DEFAULT_MAX_CONTINUATION_RESUMES');
eq(contextProfile.DEFAULT_AGENT_BUDGET_BAND_THRESHOLDS, { converge: 0.7, finalize: 0.9 }, 'budget bands');
eq(retry.PROVIDER_RETRY_TOTAL_WAIT_CAP_MS, 300_000, 'PROVIDER_RETRY_TOTAL_WAIT_CAP_MS');
eq(streamIdle.STREAM_IDLE_TIMEOUT_MS, 120_000, 'STREAM_IDLE_TIMEOUT_MS');
eq(streamIdle.STREAM_FIRST_OUTPUT_IDLE_TIMEOUT_MS, 300_000, 'STREAM_FIRST_OUTPUT_IDLE_TIMEOUT_MS');
eq(approval.TOOL_APPROVAL_TIMEOUT_MS, 5 * 60_000, 'TOOL_APPROVAL_TIMEOUT_MS');
eq(approval.DEBUG_REPRO_TIMEOUT_MS, 20 * 60_000, 'DEBUG_REPRO_TIMEOUT_MS');
eq(autoReview.APPROVAL_REVIEW_TOTAL_TIMEOUT_MS, 45_000, 'APPROVAL_REVIEW_TOTAL_TIMEOUT_MS');
eq(search.SEARCH_WALK_TIME_LIMIT_MS, 8_000, 'SEARCH_WALK_TIME_LIMIT_MS');
eq(wsIndex.QUERY_HINT_WALK_BUDGET_MS, 500, 'QUERY_HINT_WALK_BUDGET_MS');
eq(ssh.SSH_DEFAULT_TIMEOUT_MS, 30_000, 'SSH_DEFAULT_TIMEOUT_MS');
eq(ssh.SSH_MAX_TIMEOUT_MS, 600_000, 'SSH_MAX_TIMEOUT_MS');

// Literal sites moved into the ledger (module-private before): d6d24c8 values.
const expectedLedger = {
  RUN_LIMITS: {
    maxAgentSteps: 100, stepBudgetExtension: 50, stepBudgetMaxAutoGrants: 2,
    stepBudgetTimeCheckIntervalMs: 1_800_000, stepBudgetAutoGrantMaxElapsedMs: 3_600_000,
    stepBudgetReviewTimeoutMs: 90_000, maxContinuationResumes: 5,
    budgetConvergeFraction: 0.7, budgetFinalizeFraction: 0.9, taskDeadlineMs: 7_200_000,
    // Step 5 (run manager) additions; no d6d24c8 counterpart.
    taskDeadlineGraceMs: 300_000, shutdownConfirmedStopWaitMs: 10_000, shutdownUnattendedStopWaitMs: 3_000,
    // Residual fix B43: whole step-budget review budget.
    stepBudgetReviewTotalMs: 150_000,
  },
  PROVIDER_LIMITS: {
    agentStepTimeoutMs: 600_000, retryTotalWaitCapMs: 300_000, retryMaxSingleDelayMs: 300_000,
    responsesMaxRateLimitDelayMs: 300_000, streamIdleTimeoutMs: 120_000,
    streamFirstOutputIdleTimeoutMs: 300_000, nativeToolProbeTimeoutMs: 30_000, modelListFetchTimeoutMs: 20_000,
  },
  APPROVAL_LIMITS: {
    toolApprovalTimeoutMs: 300_000, debugReproTimeoutMs: 1_200_000, autoReviewTotalTimeoutMs: 45_000,
    decisionProbeTimeoutMs: 2_500, autoReviewCallTimeoutMs: 8_000,
  },
  TOOL_LIMITS: {
    runTerminalTimeoutMs: 120_000, terminalHelperTimeoutMs: 30_000, processKillTimeoutMs: 5_000,
    gitToolTimeoutMs: 180_000, runTestsTimeoutMs: 180_000, runDiagnosticsTimeoutMs: 120_000,
    searchWalkTimeLimitMs: 8_000, ripgrepProbeTimeoutMs: 3_000, ripgrepSearchTimeoutMs: 30_000,
    queryHintWalkBudgetMs: 500, userMcpToolTimeoutMs: 120_000, pluginRunnerTimeoutMs: 60_000,
    automatonMcpDefaultTimeoutMs: 3_600_000, automatonMcpReconnectAttempts: 3,
    browserNavigationTimeoutMs: 20_000, browserActionTimeoutMs: 30_000, playwrightMcpTimeoutMs: 120_000,
    visibleBrowserRequestTimeoutMs: 20_000, browserVisionMaxSteps: 6, browserVisionCallTimeoutMs: 120_000,
    webCrawlPageTimeoutMs: 25_000, sshDefaultTimeoutMs: 30_000, sshMaxTimeoutMs: 600_000,
    sshConnectTimeoutMs: 15_000, sshIdleConnectionMs: 60_000, webAssetFetchTimeoutMs: 30_000,
    datasetReadTimeoutMs: 8_000, datasetDefaultRowLimit: 50, datasetMaxRowLimit: 200,
    // Residual fixes B28 / B24.
    terminalPipeDrainAfterExitMs: 3_000, userMcpResultTextBytes: 100_000, userMcpToolListCacheMs: 60_000,
  },
  INDEX_LIMITS: {
    embedPromptSyncBudgetMs: 500, embedColdWaitMs: 120_000, cloudEmbeddingTimeoutMs: 45_000,
    embedMaxFiles: 800, embedMaxChunks: 5_000,
  },
  AUTOMATON_TOOL_TIMEOUT_MS: {
    amazon_return_manager_direct: 3_600_000, downloadtable_ctr: 3_600_000, downloadtable_po_review: 3_600_000,
    livesi_base_source: 3_600_000, po_bms_workfile: 3_600_000, po_prep_adv: 1_800_000,
    return_chi_squared: 7_200_000, us_sample_stock_lookup: 1_800_000,
  },
};
for (const [group, values] of Object.entries(expectedLedger)) eq({ ...ledger[group] }, values, group);

// (2) Env parsers: d6d24c8 reference implementations, copied verbatim.
const ref = {
  parsePositiveInt(raw, fallback, min, max) {
    const n = Number.parseInt(String(raw ?? '').trim(), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  },
  toolPlaneInfraRetryLimit(env) {
    const n = Number.parseInt(String(env.MY_AGENT_TOOL_PLANE_INFRA_RETRIES ?? '').trim(), 10);
    if (Number.isFinite(n)) return Math.min(5, Math.max(0, n));
    return 2;
  },
  toolPlaneAutoResumeLimit(env) {
    const n = Number.parseInt(String(env.MY_AGENT_TOOL_PLANE_AUTO_RESUME ?? '').trim(), 10);
    if (Number.isFinite(n)) return Math.min(4, Math.max(0, n));
    return 0;
  },
  maxContinuationResumes(env) {
    const raw = Number.parseInt(String(env.MY_AGENT_MAX_CONTINUATION_RESUMES ?? ''), 10);
    return Number.isFinite(raw) && raw >= 0 ? raw : 5;
  },
  maxConsecutiveToolFailures(env) {
    const raw = env.MY_AGENT_TOOL_MAX_CONSECUTIVE_FAILURES;
    const n = raw ? Number(raw) : 6;
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 6;
  },
  parseMaxRepeat(env) {
    const raw = env.MY_AGENT_TOOL_LOOP_MAX_REPEAT;
    if (!raw) return 3;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
  },
  maxSilentVerifyRetries(env) {
    const raw = env.MY_AGENT_VERIFY_MAX_RETRIES;
    if (!raw) return 2;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.min(5, Math.floor(n)) : 2;
  },
  bands(env) {
    const clamp = (raw, fallback) => {
      const n = Number.parseFloat(String(raw ?? ''));
      if (!Number.isFinite(n) || n <= 0 || n > 1) return fallback;
      return n;
    };
    const converge = clamp(env.MY_AGENT_BUDGET_CONVERGE_FRACTION, 0.7);
    const finalizeRaw = clamp(env.MY_AGENT_BUDGET_FINALIZE_FRACTION, 0.9);
    return { converge, finalize: Math.max(converge, finalizeRaw) };
  },
  providerRetryLimit(env) {
    const raw = String(env.MY_AGENT_PROVIDER_RETRIES ?? env.MY_AGENT_RESPONSES_RATE_LIMIT_RETRIES ?? '').trim();
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? Math.min(5, Math.max(0, n)) : 3;
  },
  providerRetryDelayMs(attempt, status, retryAfterMs, env) {
    const envBase = (raw, fallback) => {
      const n = Number.parseInt(String(raw ?? '').trim(), 10);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const base = status === 429
      ? envBase(env.MY_AGENT_RESPONSES_RATE_LIMIT_BASE_MS, 30_000)
      : envBase(env.MY_AGENT_PROVIDER_RETRY_BASE_MS, 2_000);
    const backoff = base * 2 ** Math.max(0, attempt - 1);
    return Math.min(300_000, Math.max(backoff, retryAfterMs ?? 0));
  },
  streamIdle(sawOutput, env) {
    const envMs = (raw, fallback) => {
      const n = Number(raw);
      if (!raw || !Number.isFinite(n)) return fallback;
      if (n <= 0) return 0;
      return Math.min(900_000, Math.max(15_000, Math.floor(n)));
    };
    return sawOutput
      ? envMs(env.MY_AGENT_STREAM_IDLE_TIMEOUT_MS, 120_000)
      : envMs(env.MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS, 300_000);
  },
  automaton(toolId, env) {
    const envRaw = env.MY_AGENT_MCP_TOOL_TIMEOUT_MS?.trim();
    if (envRaw) {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return expectedLedger.AUTOMATON_TOOL_TIMEOUT_MS[toolId] ?? 3_600_000;
  },
};

const samples = [undefined, '', ' ', '0', '-1', '1', ' 2 ', '2.7', '3', '4', '5', '6', '7', '99', 'abc', '1e3',
  '0.5', '0.95', '1.5', '5000', '8000', '15000', '25000', '180001', '600001', '900001', '-0'];

/** Run fn with only `key` set in process.env (for parsers that read process.env directly). */
function withProcessEnv(key, value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, key);
  const prev = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try { return fn(); } finally { if (had) process.env[key] = prev; else delete process.env[key]; }
}

for (const v of samples) {
  const env = (key) => (v === undefined ? {} : { [key]: v });
  eq(failurePlane.toolPlaneInfraRetryLimit(env('MY_AGENT_TOOL_PLANE_INFRA_RETRIES')), ref.toolPlaneInfraRetryLimit(env('MY_AGENT_TOOL_PLANE_INFRA_RETRIES')), `infra ${v}`);
  eq(failurePlane.toolPlaneAutoResumeLimit(env('MY_AGENT_TOOL_PLANE_AUTO_RESUME')), ref.toolPlaneAutoResumeLimit(env('MY_AGENT_TOOL_PLANE_AUTO_RESUME')), `resume ${v}`);
  eq(continuity.maxContinuationResumes(env('MY_AGENT_MAX_CONTINUATION_RESUMES')), ref.maxContinuationResumes(env('MY_AGENT_MAX_CONTINUATION_RESUMES')), `continuation ${v}`);
  eq(withProcessEnv('MY_AGENT_TOOL_MAX_CONSECUTIVE_FAILURES', v, () => loopGuard.maxConsecutiveToolFailures()), ref.maxConsecutiveToolFailures(env('MY_AGENT_TOOL_MAX_CONSECUTIVE_FAILURES')), `consecutive ${v}`);
  eq(withProcessEnv('MY_AGENT_TOOL_LOOP_MAX_REPEAT', v, () => ledger.toolLoopMaxRepeat()), ref.parseMaxRepeat(env('MY_AGENT_TOOL_LOOP_MAX_REPEAT')), `repeat ${v}`);
  eq(withProcessEnv('MY_AGENT_VERIFY_MAX_RETRIES', v, () => verifyLoop.maxSilentVerifyRetries()), ref.maxSilentVerifyRetries(env('MY_AGENT_VERIFY_MAX_RETRIES')), `verify ${v}`);
  for (const w of ['0.6', '0.95', undefined, 'x']) {
    const benv = { ...(v === undefined ? {} : { MY_AGENT_BUDGET_CONVERGE_FRACTION: v }), ...(w === undefined ? {} : { MY_AGENT_BUDGET_FINALIZE_FRACTION: w }) };
    eq(contextProfile.resolveAgentBudgetBandThresholds(benv), ref.bands(benv), `bands ${v}/${w}`);
  }
  eq(harness.softStepLatencyWarnMs(env('MY_AGENT_SOFT_STEP_LATENCY_MS')), ref.parsePositiveInt(v, 120_000, 5_000, 600_000), `soft ${v}`);
  eq(harness.loadHarnessPolicy(env('MY_AGENT_OWUI_PROBE_TIMEOUT_MS')).owuiProbeTimeoutMs, ref.parsePositiveInt(v, 25_000, 8_000, 180_000), `owui ${v}`);
  eq(retry.providerRetryLimit(env('MY_AGENT_PROVIDER_RETRIES')), ref.providerRetryLimit(env('MY_AGENT_PROVIDER_RETRIES')), `retries ${v}`);
  eq(retry.providerRetryLimit(env('MY_AGENT_RESPONSES_RATE_LIMIT_RETRIES')), ref.providerRetryLimit(env('MY_AGENT_RESPONSES_RATE_LIMIT_RETRIES')), `legacy retries ${v}`);
  for (const status of [429, 503, undefined]) {
    for (const attempt of [1, 2, 4, 12]) {
      for (const retryAfter of [undefined, 0, 45_000, 900_000]) {
        for (const key of ['MY_AGENT_RESPONSES_RATE_LIMIT_BASE_MS', 'MY_AGENT_PROVIDER_RETRY_BASE_MS']) {
          eq(retry.providerRetryDelayMs(attempt, status, retryAfter, env(key)), ref.providerRetryDelayMs(attempt, status, retryAfter, env(key)), `delay ${status}/${attempt}/${retryAfter}/${key}=${v}`);
        }
      }
    }
  }
  for (const saw of [true, false]) {
    for (const key of ['MY_AGENT_STREAM_IDLE_TIMEOUT_MS', 'MY_AGENT_STREAM_FIRST_OUTPUT_TIMEOUT_MS']) {
      eq(streamIdle.resolveStreamIdleTimeoutMs(saw, env(key)), ref.streamIdle(saw, env(key)), `idle ${saw}/${key}=${v}`);
    }
  }
  for (const tool of ['po_prep_adv', 'return_chi_squared', 'unknown_tool']) {
    eq(withProcessEnv('MY_AGENT_MCP_TOOL_TIMEOUT_MS', v, () => automaton.resolveAutomatonToolTimeoutMs(tool)), ref.automaton(tool, env('MY_AGENT_MCP_TOOL_TIMEOUT_MS')), `automaton ${tool}=${v}`);
  }
  eq(embed.embedPromptSyncBudgetMs(env('MY_AGENT_EMBED_PROMPT_SYNC_MS')), ref.parsePositiveInt(v, 500, 0, 5_000), `embed sync ${v}`);
  eq(embed.embedColdWaitMs(env('MY_AGENT_EMBED_COLD_WAIT_MS')), ref.parsePositiveInt(v, 120_000, 0, 600_000), `embed cold ${v}`);
  eq(embed.embedMaxFiles(env('MY_AGENT_EMBED_MAX_FILES')), ref.parsePositiveInt(v, 800, 50, 5_000), `embed files ${v}`);
  eq(embed.embedMaxChunks(env('MY_AGENT_EMBED_MAX_CHUNKS')), ref.parsePositiveInt(v, 5_000, 100, 30_000), `embed chunks ${v}`);
}

// Provider retries: the newer key wins over the older Responses key.
eq(retry.providerRetryLimit({ MY_AGENT_PROVIDER_RETRIES: '1', MY_AGENT_RESPONSES_RATE_LIMIT_RETRIES: '4' }), 1, 'retry key precedence');

// Step 5: whole-task deadline and grace (new env keys, clamped).
eq(ledger.taskDeadline({}), 7_200_000, 'task deadline default');
eq(ledger.taskDeadline({ MY_AGENT_TASK_DEADLINE_MS: '5' }), 100, 'task deadline min');
eq(ledger.taskDeadline({ MY_AGENT_TASK_DEADLINE_MS: 'x' }), 7_200_000, 'task deadline invalid');
eq(ledger.taskDeadlineGrace({}), 300_000, 'task deadline grace default');
eq(ledger.taskDeadlineGrace({ MY_AGENT_TASK_DEADLINE_GRACE_MS: '-1' }), 0, 'task deadline grace min');

// (3) The ledger stays import-free, so no module can form a cycle through it.
const ledgerSource = readFileSync(join(productRoot, 'core', 'src', 'runtime', 'limits-ledger.ts'), 'utf8');
assert.equal(/^\s*import\s/m.test(ledgerSource), false, 'limits-ledger.ts must not import anything');
checks += 1;

console.log(`verify-limits-ledger: OK (${checks} checks)`);
