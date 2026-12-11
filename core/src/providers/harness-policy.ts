/**
 * Shared harness knobs for chat + code-agent (OWUI IQ redesign).
 * Env-only; no secrets. Defaults: provider-managed reasoning effort, history 40, code OWUI native tools.
 */

import { owuiProbeTimeout, softStepLatencyWarn } from '../runtime/limits-ledger.js';
import {
  clampReasoningEffortToSupported,
  defaultExplicitReasoningEffort,
  modelRequiresExplicitReasoningEffort,
  modelReasoningCapability,
  modelSupportedReasoningLevels,
  resolveAutomaticReasoningEffort,
} from './reasoning-levels.js';
import { openRouterMediaBase } from '../models/openrouter-media-catalog.js';

type ReasoningConnection = { providerId?: string | null; modelId?: string | null; baseUrl?: string; root?: string };

export function openRouterReasoningEffort(effort: string | null | undefined, opts: ReasoningConnection): string | null {
  const supported = modelReasoningCapability(opts.modelId, opts.baseUrl, opts.root).supported_efforts;
  return supported.some((level) => level === effort) ? effort! : null;
}

export type OwuiProtocolMode = 'text' | 'probe' | 'api';

export interface HarnessPolicy {
  /** OpenAI-style reasoning_effort; null = omit from wire. */
  reasoningEffort: string | null;
  historyTurns: number;
  historyAssistantMaxChars: number;
  /** Keep this many newest user/assistant turns verbatim when compressing. */
  historyKeepRecent: number;
  /** Trigger deterministic history compress when total history chars exceed this. */
  historyCompressChars: number;
  /** Global continuous runs (MY_AGENT_AUTOPILOT). Default off; CODE/UI task heuristics are separate. */
  autopilot: boolean;
  /** OWUI / custom tool protocol strategy. */
  owuiProtocol: OwuiProtocolMode;
  owuiProbeTimeoutMs: number;
  toolResultMaxChars: number;
}

function envFlagOn(raw: string | undefined, defaultOn: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultOn;
  const v = raw.trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  return defaultOn;
}

export { envFlagOn };

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Resolve an explicit operator reasoning_effort override. Unset/`auto`/off → omit. */
export function resolveReasoningEffort(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.MY_AGENT_REASONING_EFFORT ?? '').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === '0' || raw === 'off' || raw === 'none' || raw === 'false') return null;
  return raw;
}

/** Code-agent reasoning follows the operator/session setting without task heuristics. */
export function resolveCodeReasoningEffort(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveReasoningEffort(env);
}

/**
 * Provider/model-aware code effort. Pro-labelled endpoints own their reasoning
 * budget unless an operator explicitly overrides it; forcing `low`/`medium`
 * can be unsupported and hides the true cost policy of that endpoint.
 */
export function resolveCodeReasoningEffortForModel(
  env: NodeJS.ProcessEnv = process.env,
  opts?: ReasoningConnection,
): string | null {
  const effort = resolveCodeReasoningEffort(env);
  if (opts && openRouterMediaBase(opts.baseUrl)) return openRouterReasoningEffort(effort, opts);
  if (effort) return normalizeReasoningEffortForModel(effort, opts?.modelId);
  // Some GPT aliases require an explicit reasoning object. Auto normally omits
  // effort, but those aliases reject that as "Reasoning is mandatory".
  if (modelRequiresExplicitReasoningEffort(opts?.modelId)) {
    return defaultExplicitReasoningEffort(opts?.modelId);
  }
  return null;
}

/** Clamp an explicit effort to the closest level supported by a known model family (higher wins ties). */
export function normalizeReasoningEffortForModel(
  effort: string | null | undefined,
  modelId?: string | null,
): string | null {
  const requested = String(effort ?? '').trim().toLowerCase();
  if (!requested) return null;
  if (modelRejectsReasoningEffort(modelId)) return null;

  const supported = modelSupportedReasoningLevels(modelId);
  if (!supported.length) return requested;
  if (supported.includes(requested as (typeof supported)[number])) return requested;
  return clampReasoningEffortToSupported(requested, supported);
}

/**
 * Models that error when reasoning_effort/thinking is sent (e.g. local qwen2.5:7b).
 * Thinking-capable names are allowlisted.
 */
export function modelRejectsReasoningEffort(modelId?: string | null): boolean {
  const m = String(modelId || '').toLowerCase();
  if (!m) return false;
  if (/gemini-3-pro-image|gemini-nano-banana|gemini.*-image|[-_/]image(?:-|$)|image-gen|imagen/i.test(m)) {
    return true;
  }
  if (/thinking|reasoner|\br1\b|o1|o3|o4|gpt-[56]|opus-[45]|sonnet-[45]|fable-5|gemini-(?:2\.5|3|4)/i.test(m)) {
    return false;
  }
  return /qwen2\.5(?!.*thinking)|qwen2:|llama3|llama-3|mistral|phi-?3|gemma|codellama|deepseek-coder|yi-|tinyllama/i.test(
    m,
  );
}

/** Default `text` for OWUI (non-code / hang-avoidance baseline). Use `probe`/`api` to opt in. */
export function resolveOwuiProtocolMode(env: NodeJS.ProcessEnv = process.env): OwuiProtocolMode {
  if (envFlagOn(env.MY_AGENT_OWUI_TEXT_TOOLS, false)) return 'text';
  const raw = (env.MY_AGENT_OWUI_PROTOCOL ?? 'text').trim().toLowerCase();
  if (raw === 'probe' || raw === 'api' || raw === 'text') return raw;
  return 'text';
}

/**
 * Code-agent OWUI protocol (ADR-006 + native reliability).
 * Default **`api`**: Responses/native tools. TEXT flags apply only before the
 * provider transport contract is known; Responses/Messages override them.
 */
export function resolveCodeOwuiProtocolMode(env: NodeJS.ProcessEnv = process.env): OwuiProtocolMode {
  if (envFlagOn(env.MY_AGENT_OWUI_TEXT_TOOLS, false)) return 'text';
  // Explicit disable native for code (Safe).
  if (!envFlagOn(env.MY_AGENT_CODE_ALLOW_OWUI_NATIVE_TOOLS, true)) return 'text';
  const codeRaw = (env.MY_AGENT_CODE_OWUI_PROTOCOL ?? 'api').trim().toLowerCase();
  if (codeRaw === 'probe' || codeRaw === 'api' || codeRaw === 'text') return codeRaw;
  return 'text';
}

export function loadHarnessPolicy(env: NodeJS.ProcessEnv = process.env): HarnessPolicy {
  return {
    reasoningEffort: resolveReasoningEffort(env),
    historyTurns: parsePositiveInt(env.MY_AGENT_HISTORY_TURNS, 40, 8, 80),
    historyAssistantMaxChars: parsePositiveInt(env.MY_AGENT_HISTORY_ASSISTANT_MAX_CHARS, 4000, 500, 20_000),
    historyKeepRecent: parsePositiveInt(env.MY_AGENT_HISTORY_KEEP_RECENT, 6, 2, 40),
    historyCompressChars: parsePositiveInt(env.MY_AGENT_HISTORY_COMPRESS_CHARS, 24_000, 500, 200_000),
    autopilot: envFlagOn(env.MY_AGENT_AUTOPILOT, false),
    owuiProtocol: resolveOwuiProtocolMode(env),
    owuiProbeTimeoutMs: owuiProbeTimeout(env),
    toolResultMaxChars: parsePositiveInt(env.MY_AGENT_TOOL_RESULT_MAX_CHARS, 48_000, 8_000, 120_000),
  };
}

export function resolveSessionReasoningEffort(
  requested: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts?: ReasoningConnection,
): string | null {
  const level = String(requested ?? 'auto').trim().toLowerCase();
  if (!level || level === 'none' || level === 'off' || level === 'false' || level === '0') return null;
  if (opts && openRouterMediaBase(opts.baseUrl)) {
    const effort = (env.MY_AGENT_REASONING_EFFORT ?? '').trim() ? resolveReasoningEffort(env) : level;
    return openRouterReasoningEffort(effort, opts);
  }
  if (modelRejectsReasoningEffort(opts?.modelId)) return null;
  const model = String(opts?.modelId ?? '').toLowerCase();
  if (
    (opts?.providerId === 'anthropic' || /claude/.test(model))
    && !/(?:opus-(?:4[-_.](?:5|6|7|8)|5)|sonnet-(?:4[-_.]6|5)|fable-5|mythos)/.test(model)
  ) {
    return null;
  }
  if ((env.MY_AGENT_REASONING_EFFORT ?? '').trim()) {
    return normalizeReasoningEffortForModel(resolveReasoningEffort(env), opts?.modelId);
  }
  if (level !== 'auto') return normalizeReasoningEffortForModel(level, opts?.modelId);
  // Product `auto` is an app policy, not the provider wire value. Always choose
  // one concrete supported effort for reasoning-capable models. This avoids the
  // mandatory-reasoning failures seen on Astra/Fable-compatible gateways.
  const capability = modelReasoningCapability(opts?.modelId);
  return resolveAutomaticReasoningEffort(capability.supported_efforts);
}

/** Fields to merge into ChatCompletionOptions for every LLM call. */
export function harnessCompletionExtras(
  env: NodeJS.ProcessEnv = process.env,
  opts?: ReasoningConnection,
): { reasoningEffort?: string; extraBody?: Record<string, unknown> } {
  const effort = resolveReasoningEffort(env);
  if (!effort) return {};
  if (opts && openRouterMediaBase(opts.baseUrl)) {
    const supported = openRouterReasoningEffort(effort, opts);
    return supported ? { reasoningEffort: supported } : {};
  }
  if (modelRejectsReasoningEffort(opts?.modelId)) return {};
  return { reasoningEffort: effort };
}

/**
 * PLAN approval handshake for coding turns (code chip / folder session).
 * Default off: enterprise-sounding wording (「전체」/「전면」) alone must not force a
 * 「진행」 reply every question. Explicit 「계획 먼저」 and mutate-forbid still lock.
 * Restore the old lock: `MY_AGENT_CODE_PLAN_LOCK=1`.
 */
export function codingPlanLockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn(env.MY_AGENT_CODE_PLAN_LOCK, false);
}

/**
 * Soft requests-per-minute budget (warn only — never hard-kills a run).
 * Unset / 0 = disabled.
 */
export function softRpmLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const n = parsePositiveInt(env.MY_AGENT_SOFT_RPM, 0, 0, 10_000);
  return n > 0 ? n : null;
}

/** Soft wall-ms warn threshold for a single agent/chat step (default 120s). */
export function softStepLatencyWarnMs(env: NodeJS.ProcessEnv = process.env): number {
  return softStepLatencyWarn(env);
}

/**
 * Whether OWUI/custom should start on TEXT TOOL_CALL (client protocol).
 * local_only providers always TEXT. Sticky failures are handled separately.
 * @param forCodeAgent when true, use code OWUI protocol (default api → native tools).
 */
export function owuiPrefersClientToolProtocol(
  providerId: string,
  def: { custom?: boolean; local_only_ok?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  forCodeAgent = false,
): boolean {
  if (def.local_only_ok === true) return true;
  const isOwui = providerId === 'custom' || def.custom === true;
  if (!isOwui) return false;
  const mode = forCodeAgent ? resolveCodeOwuiProtocolMode(env) : resolveOwuiProtocolMode(env);
  return mode === 'text';
}
