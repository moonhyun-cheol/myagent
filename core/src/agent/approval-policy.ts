import type { ApprovalLevel } from '../execution-policy.js';
import type { ToolApprovalAccess } from './tool-approval.js';

/**
 * N4 — the one tool-approval decision (S3).
 *
 * Structural facts come from `needsHumanApproval` (is a decision needed, access class, fixed severity)
 * and `canDelegateToolApproval` (may anyone but the user approve it). This function turns those facts,
 * the run profile and the approval level into one action. Callers only carry the action out: the chat
 * orchestrator shows a status line, calls the decision model or opens the card; the scheduler hooks
 * pass; the step loop refuses when there is no approval channel. No other place may decide.
 */

/** Who can answer an approval in this run. */
export type ApprovalRunProfile =
  /** Chat UI is attached: the user can answer a card. */
  | 'interactive'
  /** Scheduled run: nobody watches a card; the user pre-authorised the task. */
  | 'scheduled'
  /** No approval channel at all (POST /chat, internal summaries). */
  | 'headless';

export interface ToolApprovalPolicyInput {
  tool: string;
  profile: ApprovalRunProfile;
  /** Conversation approval level (interactive only), already checked against the stored setting. */
  level?: ApprovalLevel;
  /** `canDelegateToolApproval`: someone other than the user may approve it. */
  delegable: boolean;
  access?: ToolApprovalAccess;
  fixedSeverity?: 'severe';
  /** Settings 「승인 카드 선별」 (`approval_card_triage`): the decision model may skip a card in ask mode. */
  cardTriage?: boolean;
  /** Headless only: the model passed confirm=true. */
  confirm?: boolean;
  /** Headless only: the host accepts a model-authored confirm=true (no product host does today). */
  headlessConfirm?: boolean;
}

export type ToolApprovalPolicyRule = 'autopilot_safe' | 'delegate_read' | 'scheduler_free_pass' | 'headless_confirm';
export type ToolApprovalDenyReason = 'human_only' | 'no_approval_channel' | 'confirm_required';

export type ToolApprovalDecision =
  /** Runs without a card; `rule` says which policy allowed it. */
  | { action: 'allow'; by: 'policy'; rule: ToolApprovalPolicyRule }
  /** Ask the decision model; an `allow` verdict runs it, anything else opens the card. */
  | { action: 'review'; mode: 'delegate' | 'triage' }
  /** Open the approval card. */
  | { action: 'ask' }
  | { action: 'deny'; reason: ToolApprovalDenyReason };

/**
 * Remote commands leave this PC and cannot be snapshotted or rolled back: only the person at the chat
 * UI may approve them. The step loop re-checks this on every outcome (defence in depth).
 */
export function requiresHumanApprover(tool: string): boolean {
  return tool === 'ssh_exec';
}

export function decideToolApproval(input: ToolApprovalPolicyInput): ToolApprovalDecision {
  const humanOnly = requiresHumanApprover(input.tool);
  if (input.profile === 'headless') {
    // A model-authored confirm=true is not consent (prompt injection could add it).
    if (!humanOnly && input.headlessConfirm === true && input.confirm === true) {
      return { action: 'allow', by: 'policy', rule: 'headless_confirm' };
    }
    return { action: 'deny', reason: input.confirm === true ? 'no_approval_channel' : 'confirm_required' };
  }
  if (input.profile === 'scheduled') {
    // Scheduled tasks are simple, self-authored instructions: approval-gated calls pass without a
    // review (user decision). Hard blocks inside the tools still apply; human-only tools never pass.
    if (humanOnly) return { action: 'deny', reason: 'human_only' };
    return { action: 'allow', by: 'policy', rule: 'scheduler_free_pass' };
  }
  if (humanOnly) return { action: 'ask' };
  const level = input.level ?? 'ask';
  const delegable = input.delegable === true;
  const severe = input.fixedSeverity === 'severe';
  // Network destinations (unrequested site / first user-MCP call) are where web injection
  // exfiltrates data, so Autopilot hands them to the decision model.
  const network = input.access === 'network';
  if (level === 'autopilot' && delegable && !severe && !network) {
    return { action: 'allow', by: 'policy', rule: 'autopilot_safe' };
  }
  // 「나 대신 승인」: read-only tools (external reads, NAS included) cannot damage anything.
  if (level === 'delegate' && delegable && input.access === 'external_read') {
    return { action: 'allow', by: 'policy', rule: 'delegate_read' };
  }
  // Autopilot still asks the decision model for folder wipes / DB destruction / push / network.
  const reviewMode = level === 'delegate' || (level === 'autopilot' && (severe || network))
    ? 'delegate'
    : level === 'ask' && input.cardTriage === true ? 'triage' : null;
  if (reviewMode && delegable) return { action: 'review', mode: reviewMode };
  return { action: 'ask' };
}
