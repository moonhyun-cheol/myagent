#!/usr/bin/env node
/**
 * B42: an approval card that expires without an answer is reported as a timeout,
 * not as a rejection. Run after `tsc -p tsconfig.json`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const {
  waitForToolApproval,
  waitForToolApprovalOutcome,
  resolveToolApproval,
  formatApprovalDenied,
  normalizeToolApprovalOutcome,
} = await import('../core/dist/agent/tool-approval.js');

// Timeout vs reject vs approve vs abort.
assert.deepEqual(await waitForToolApprovalOutcome('t-timeout', { timeoutMs: 30 }), { approved: false, reason: 'timeout' });

const rejected = waitForToolApprovalOutcome('t-reject', { timeoutMs: 5_000 });
assert.equal(resolveToolApproval('t-reject', false), true);
assert.deepEqual(await rejected, { approved: false, reason: 'rejected' });

const approved = waitForToolApprovalOutcome('t-approve', { timeoutMs: 5_000 });
assert.equal(resolveToolApproval('t-approve', true), true);
assert.deepEqual(await approved, { approved: true, reason: 'approved' });

const controller = new AbortController();
const aborted = waitForToolApprovalOutcome('t-abort', { timeoutMs: 5_000, signal: controller.signal });
controller.abort();
assert.deepEqual(await aborted, { approved: false, reason: 'aborted' });

// Boolean wrapper is unchanged for older callers.
assert.equal(await waitForToolApproval('t-bool', { timeoutMs: 20 }), false);
const boolOk = waitForToolApproval('t-bool2', { timeoutMs: 5_000 });
resolveToolApproval('t-bool2', true);
assert.equal(await boolOk, true);

// Model-facing denial text differs.
assert.match(formatApprovalDenied('write_file', 'timeout'), /did not approve in time/);
assert.match(formatApprovalDenied('write_file', 'user_rejected'), /User rejected this tool call/);
assert.equal(normalizeToolApprovalOutcome({ approved: false, by: 'user', denyReason: 'timeout' }).denyReason, 'timeout');

// Wiring: the orchestrator and the step loop keep the timeout reason.
const orchestrator = readFileSync(path.join(root, 'core/src/chat/chat-orchestrator.ts'), 'utf8');
const stepLoop = readFileSync(path.join(root, 'core/src/agent/agent-run-step-loop.ts'), 'utf8');
assert.match(orchestrator, /denyReason: waited\.reason === 'timeout' \? 'timeout' : 'user_rejected'/);
assert.match(orchestrator, /확인 카드에 \$\{cardMinutes\}분 동안 응답이 없어 멈췄습니다/);
assert.match(orchestrator, /을 거절해 멈췄습니다/);
assert.doesNotMatch(orchestrator, /승인하지 않아 멈췄습니다/);
assert.match(stepLoop, /formatApprovalDenied\(execCall\.function\.name, denyReason\)/);
assert.match(stepLoop, /outcome\.denyReason === 'timeout'/);

console.log('verify-approval-wait-outcome: OK');
