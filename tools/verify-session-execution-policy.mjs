#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../core/dist/sessions/session-store.js';
import {
  defaultExecutionPolicyFromConfig,
  normalizeExecutionPolicy,
} from '../core/dist/execution-policy.js';
import { resolveSessionReasoningEffort } from '../core/dist/providers/harness-policy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(path.join(os.tmpdir(), 'cqr-session-policy-'));

try {
  const store = new SessionStore(temp, temp);
  store.ensure('chat-a', { execution_policy: { reasoning: 'high', autopilot: 'on', approval: 'autopilot', workspace_behavior: 'agent' } });
  store.ensure('chat-b', { execution_policy: { reasoning: 'low', autopilot: 'off', approval: 'ask', workspace_behavior: 'plan' } });
  store.setExecutionPolicy('chat-a', { reasoning: 'medium', autopilot: 'auto', approval: 'delegate', workspace_behavior: 'agent' });

  assert.deepEqual(store.load('chat-a')?.execution_policy, { reasoning: 'medium', autopilot: 'auto', approval: 'delegate', workspace_behavior: 'agent' });
  assert.deepEqual(store.load('chat-b')?.execution_policy, { reasoning: 'low', autopilot: 'off', approval: 'ask', workspace_behavior: 'plan' });
  assert.deepEqual(defaultExecutionPolicyFromConfig({ agent_reasoning: 'high', agent_autopilot: true, approval_delegation: 'safe_local' }), {
    reasoning: 'high',
    autopilot: 'on',
    approval: 'autopilot',
    workspace_behavior: 'agent',
  });
  assert.deepEqual(normalizeExecutionPolicy({ reasoning: 'bad', autopilot: 'bad', approval: 'bad' }), {
    reasoning: 'auto',
    autopilot: 'auto',
    approval: 'ask',
    workspace_behavior: 'agent',
  });
  assert.equal(resolveSessionReasoningEffort('high', {}, { modelId: 'gpt-5.6' }), 'high');
  assert.equal(resolveSessionReasoningEffort('max', {}, { modelId: 'gpt-5.6-sol' }), 'max');
  assert.equal(resolveSessionReasoningEffort('minimal', {}, { modelId: 'openai/gpt-5.6-luna' }), 'minimal');
  assert.equal(resolveSessionReasoningEffort('auto', {}, { modelId: 'openai/gpt-astra' }), 'medium');
  assert.equal(resolveSessionReasoningEffort('xhigh', {}, { modelId: 'openai/gpt-astra' }), 'xhigh');
  assert.equal(resolveSessionReasoningEffort('max', {}, { modelId: 'x-ai/grok-4.6' }), 'xhigh');
  assert.equal(resolveSessionReasoningEffort('medium', {}, { modelId: 'deepseek/deepseek-v4-pro' }), 'high');
  assert.equal(resolveSessionReasoningEffort('high', {}, { modelId: 'llama3' }), null);
  assert.equal(resolveSessionReasoningEffort('medium', {}, { providerId: 'anthropic', modelId: 'claude-opus-4-8' }), 'medium');
  assert.equal(resolveSessionReasoningEffort('max', {}, { modelId: 'anthropic/claude-fable-5.1' }), 'max');
  assert.equal(resolveSessionReasoningEffort('high', {}, { providerId: 'anthropic', modelId: 'claude-3-haiku' }), null);
  assert.equal(resolveSessionReasoningEffort('max', {}, { modelId: 'gpt-6.2-sol' }), 'max');
  assert.equal(resolveSessionReasoningEffort('minimal', {}, { modelId: 'openai/gpt-6-luna' }), 'minimal');
  assert.equal(resolveSessionReasoningEffort('medium', {}, { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' }), 'medium');
  assert.equal(resolveSessionReasoningEffort('max', {}, { providerId: 'google', modelId: 'gemini-4-neon' }), 'xhigh');
  assert.equal(resolveSessionReasoningEffort('high', {}, { modelId: 'google/gemini-3-pro-image' }), null);
  assert.equal(resolveSessionReasoningEffort('high', {}, { modelId: 'google/gemini-nano-banana-3' }), null);

  const ui = readFileSync(path.join(root, 'ui/workspace/src/components/ChatPane.tsx'), 'utf8');
  const client = readFileSync(path.join(root, 'ui/workspace/src/api/myAgentClient.ts'), 'utf8');
  const workspace = readFileSync(path.join(root, 'ui/workspace/src/store/workspaceStore.ts'), 'utf8');
  const orchestrator = readFileSync(path.join(root, 'core/src/chat/chat-orchestrator.ts'), 'utf8');
  const anthropic = readFileSync(path.join(root, 'core/src/providers/anthropic-messages.ts'), 'utf8');
  const reasoningUi = readFileSync(path.join(root, 'ui/workspace/src/lib/reasoning-levels.ts'), 'utf8');
  for (const marker of ['chat-execution-policy', 'chat-reasoning-level', 'chat-approval-level', 'chat-workspace-behavior']) {
    assert.ok(ui.includes(marker), `chat policy UI marker missing: ${marker}`);
  }
  assert.match(reasoningUi, /최소/);
  assert.match(reasoningUi, /매우 높음/);
  assert.match(reasoningUi, /최고/);
  // Supported efforts come from the Core picker capability, not a UI model-name table.
  assert.match(reasoningUi, /if \(capability\) return \[\.\.\.capability\.supported_efforts\]/);
  assert.doesNotMatch(reasoningUi, /astra/i);
  assert.match(client, /'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'/);
  assert.match(client, /body\.execution_policy = opts\.execution_policy/);
  assert.match(workspace, /basePolicy = \{ \.\.\.get\(\)\.activeExecutionPolicy \}/);
  assert.match(workspace, /execution_policy: job\.executionPolicy/);
  assert.match(orchestrator, /type: 'execution_policy'/);
  // N4: the stored/requested level reaches the one decision (approval-policy.ts) and the budget grant.
  const approvalPolicySrc = readFileSync(path.join(root, 'core/src/agent/approval-policy.ts'), 'utf8');
  assert.match(orchestrator, /level: requestedExecutionPolicy\.approval/);
  assert.match(orchestrator, /resolveRunExecutionPolicy\(/);
  assert.match(approvalPolicySrc, /level === 'autopilot'/);
  assert.match(approvalPolicySrc, /level === 'delegate'/);
  assert.match(anthropic, /body\.output_config = \{ effort \}/);
  assert.match(anthropic, /body\.thinking = \{ type: 'adaptive' \}/);
  console.log('session execution policy: PASS');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
