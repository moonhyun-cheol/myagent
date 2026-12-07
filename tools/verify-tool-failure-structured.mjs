#!/usr/bin/env node
/**
 * B27: a tool call is a failure only by its structured result (ERROR: prefix, ok:false,
 * non-zero exit_code) — never by words inside a successful result.
 * Run after `tsc -p tsconfig.json` (imports core/dist).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { isRecoverableToolFailure, classifyToolOutputFailure } = await import(
  pathToFileURL(path.join(repo, 'core', 'dist', 'agent', 'tool-self-correction.js')).href
);
const { classifyAgentToolOutcome, summarizeAgentToolResult } = await import('../core/dist/agent/agent-tool-result.js');

const okTerminal = (output) => JSON.stringify({ ok: true, exit_code: 0, output, truncated: false, cwd: 'C:\\x' }, null, 2);

// Successful results whose text contains failure words stay successes.
for (const text of [
  'agent-tool-execute.ts:L1775: `Unknown tool: ${name}`',
  'Get-Item: Cannot find path because it does not exist. file not found',
  'ENOENT: no such file or directory (printed by the script, exit 0)',
  'permission denied in a log line; EACCES',
  'fuzzy-edit.ts: old_text not found (exact+fuzzy)',
  '{ "ok": false } quoted inside stdout',
  'printed marker: ERROR: tool_call_failed',
]) {
  assert.equal(isRecoverableToolFailure(okTerminal(text)), false, `ok:true terminal must stay ok: ${text}`);
  assert.equal(classifyAgentToolOutcome('run_terminal', okTerminal(text)), 'ok');
  assert.equal(summarizeAgentToolResult(okTerminal(text)).ok, true);
}
assert.equal(isRecoverableToolFailure('Updated notes.md — mentions "not found" and permission denied'), false);
assert.equal(isRecoverableToolFailure('[{"path":"a.ts","text":"throw new Error(\'not found\')"}]'), false);

// Structured failures are still recoverable, and the text only picks the hint class.
assert.equal(isRecoverableToolFailure('ERROR: file not found: a.ts'), true);
assert.equal(classifyToolOutputFailure('ERROR: file not found: a.ts'), 'not_found');
assert.equal(isRecoverableToolFailure(JSON.stringify({ ok: false, message: 'old_text not found (exact+fuzzy)' })), true);
assert.equal(isRecoverableToolFailure(JSON.stringify({ ok: true, exit_code: 2, output: 'boom' })), true);
assert.equal(isRecoverableToolFailure(JSON.stringify({ error: 'structured failure' })), true);
assert.equal(classifyAgentToolOutcome('run_tests', JSON.stringify({ ok: false, exit_code: 2, failure_kind: 'command_failed', output: 'not found' })), 'command_failed');
assert.equal(isRecoverableToolFailure('ERROR: permission denied'), true);
assert.equal(classifyToolOutputFailure('ERROR: permission denied'), 'permission');

console.log('verify-tool-failure-structured: OK');
