import { codingPlanLockEnabled } from './providers/harness-policy.js';
import { isReasoningLevel, type ReasoningLevelWire } from './providers/reasoning-levels.js';

export type ReasoningLevel = ReasoningLevelWire;
export type AutopilotLevel = 'off' | 'auto' | 'on';
export type ApprovalLevel = 'ask' | 'delegate' | 'autopilot';
export type WorkspaceBehavior = 'agent' | 'plan' | 'ask' | 'debug';

export function isWorkspaceBehavior(value: unknown): value is WorkspaceBehavior {
  return value === 'agent' || value === 'plan' || value === 'ask' || value === 'debug';
}

export interface ExecutionPolicy {
  reasoning: ReasoningLevel;
  autopilot: AutopilotLevel;
  approval: ApprovalLevel;
  /**
   * Explicit UI mode: plan = read-only tools, ask = no tool plane, agent = mutate (default),
   * debug = agent tools + hypothesis → temporary instrumentation → reproduce → fix → cleanup loop.
   */
  workspace_behavior?: WorkspaceBehavior;
}

export const DEFAULT_EXECUTION_POLICY: ExecutionPolicy = {
  reasoning: 'auto',
  autopilot: 'auto',
  approval: 'ask',
  workspace_behavior: 'agent',
};

export function resolveWorkspaceBehavior(
  policy: Partial<ExecutionPolicy> | null | undefined,
  fallback: WorkspaceBehavior = 'agent',
): WorkspaceBehavior {
  const b = policy?.workspace_behavior;
  return isWorkspaceBehavior(b) ? b : fallback;
}

export function normalizeExecutionPolicy(
  value: Partial<ExecutionPolicy> | null | undefined,
  fallback: ExecutionPolicy = DEFAULT_EXECUTION_POLICY,
): ExecutionPolicy {
  const reasoning = value?.reasoning;
  const autopilot = value?.autopilot;
  const approval = value?.approval;
  const workspaceBehavior = value?.workspace_behavior;
  return {
    reasoning: isReasoningLevel(reasoning) ? reasoning : fallback.reasoning,
    autopilot: autopilot === 'off' || autopilot === 'on' || autopilot === 'auto'
      ? autopilot
      : fallback.autopilot,
    approval: approval === 'delegate' || approval === 'autopilot' || approval === 'ask'
      ? approval
      : fallback.approval,
    workspace_behavior: isWorkspaceBehavior(workspaceBehavior)
      ? workspaceBehavior
      : fallback.workspace_behavior ?? 'agent',
  };
}

const APPROVAL_RANK: Record<ApprovalLevel, number> = { ask: 0, delegate: 1, autopilot: 2 };

/** The stricter of two approval levels (ask < delegate < autopilot). */
export function stricterApprovalLevel(a: ApprovalLevel, b: ApprovalLevel): ApprovalLevel {
  return APPROVAL_RANK[a] <= APPROVAL_RANK[b] ? a : b;
}

/**
 * Decision 26 (O1): the policy one run uses. Fields the request leaves out come from the stored
 * conversation policy. The approval level can only be lowered by a request body: it never goes
 * above what the conversation has stored (the chat picker saves it with PUT
 * /sessions/:id/execution-policy) or, for a conversation without a stored policy, above the
 * Settings default. A lowered level is stored like any other field (safe direction, e.g. the
 * picker's save still in flight); a raised one is not.
 */
export function resolveRunExecutionPolicy(
  requested: Partial<ExecutionPolicy> | null | undefined,
  stored: ExecutionPolicy | null | undefined,
  configDefault: ExecutionPolicy,
): { policy: ExecutionPolicy; requestedApproval: ApprovalLevel; approvalClamped: boolean } {
  const merged = normalizeExecutionPolicy(requested, stored ?? DEFAULT_EXECUTION_POLICY);
  const ceiling = stored?.approval ?? configDefault.approval;
  const approval = stricterApprovalLevel(merged.approval, ceiling);
  return {
    policy: { ...merged, approval },
    requestedApproval: merged.approval,
    approvalClamped: approval !== merged.approval,
  };
}

export function approvalLevelLabel(level: ApprovalLevel): string {
  return level === 'autopilot' ? 'Autopilot' : level === 'delegate' ? '나 대신 승인' : '작업 시 승인 요청';
}

export function defaultExecutionPolicyFromConfig(
  config: {
    agent_reasoning?: ReasoningLevel;
    agent_autopilot?: boolean | null;
    approval_delegation?: 'off' | 'safe_local' | 'auto_review';
    agent_default_workspace_behavior?: WorkspaceBehavior;
  },
  env: NodeJS.ProcessEnv = process.env,
): ExecutionPolicy {
  // Product default is always Agent. Plan/Ask are opt-in (UI or MY_AGENT_CODE_PLAN_LOCK / config override).
  const defaultBehavior: WorkspaceBehavior = codingPlanLockEnabled(env)
    ? 'plan'
    : (isWorkspaceBehavior(config.agent_default_workspace_behavior)
      ? config.agent_default_workspace_behavior
      : 'agent');
  return normalizeExecutionPolicy({
    reasoning: config.agent_reasoning ?? 'auto',
    autopilot: config.agent_autopilot === true ? 'on' : config.agent_autopilot === false ? 'off' : 'auto',
    approval: config.approval_delegation === 'safe_local'
      ? 'autopilot'
      : config.approval_delegation === 'auto_review' ? 'delegate' : 'ask',
    workspace_behavior: defaultBehavior,
  });
}
