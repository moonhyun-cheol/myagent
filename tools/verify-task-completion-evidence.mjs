import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskCompletionEvidence } from '../core/dist/agent/task-completion-evidence.js';
import { AgentEvidenceStore } from '../core/dist/agent/agent-evidence-store.js';
import { executeAgentTool } from '../core/dist/agent/agent-tool-execute.js';
import { loadAgentRunMeta, formatActiveTaskSystemNote } from '../core/dist/agent/agent-run-meta.js';
import { agentHistoryWindow } from '../core/dist/chat/agent-history-window.js';
import { agentToolOutputOk } from '../core/dist/agent/agent-tool-result.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-evidence-'));
try {
  const ctx = { cqrRoot: root, sessionId: 'test', taskEvidence: new TaskCompletionEvidence() };
  const store = new AgentEvidenceStore(ctx);
  const invoke = async (args) => (await executeAgentTool(root, { id: 'c', type: 'function', function: { name: 'active_task', arguments: JSON.stringify(args) } }, {}, ctx)).output;
  const set = async (objective, acceptance = 'check', terms) => assert.ok(JSON.parse(await invoke({ action: 'set', objective, acceptance, terms })).ok);
  const finish = () => invoke({ action: 'complete', reason: 'checked', evidenceId: 'invented' });
  const observe = (tool, output = 'ok', changes = [], file = 'a.ts') => {
    const ok = agentToolOutputOk(output);
    const record = store.record({ tool, args: { path: file }, output, ok, complete: true });
    ctx.taskEvidence.observe(record, file, changes, ok);
    return record.evidenceId;
  };
  const proposal = '2. use 30 days';
  const messages = [{ role: 'assistant', content: 'a'.repeat(500) + proposal + 'b'.repeat(500) }, { role: 'user', content: '2번 진행' }];
  ctx.decisionTurn = agentHistoryWindow({ historySlice: () => ({ start: 100, total: 102, messages }) }, 'test').decisionTurn;
  const choice = { action: 'set', objective: 'choice', acceptance: 'check', terms: ['30d'], sources: [{ term: '30d', user: '2번 진행', proposal }] };
  assert.ok(JSON.parse(await invoke(choice)).ok);
  const current = () => loadAgentRunMeta(root, 'test').activeTask;
  assert.match(formatActiveTaskSystemNote(current()), /2\. use 30 days/);
  assert.equal(current().sources[0].userPosition, 102);
  const { applyHistoryContextCompress } = await import('../core/dist/chat/history-budget.js');
  const { prepareAgentContextForRequest } = await import('../core/dist/agent/agent-context-assembler.js');
  const folded = applyHistoryContextCompress([...messages, ...Array.from({ length: 120 }, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: 'repeat '.repeat(80)}))], { MY_AGENT_HISTORY_KEEP_RECENT:'4', MY_AGENT_HISTORY_COMPRESS_CHARS:'600' }, {});
  assert.ok(folded.length < 122 && !JSON.stringify(folded).includes(proposal));
  for (const phase of ['work', 'retry', 'final']) {
    const result = prepareAgentContextForRequest({ phase, messages: [...folded, {role:'user',content:'now'}], userMessage:'now', evidenceStore:store, activeTask:current(), forceRebuild:true, inputBudgetTokens:120000 });
    assert.ok(JSON.stringify(result.messages).includes(proposal));
    assert.ok(JSON.stringify(result.messages).includes('2번 진행'));
  }
  for (const change of [{ user: proposal }, { proposal: 'not proposed' }, { term: '90d' }]) {
    assert.match(await invoke({ ...choice, sources: [{ ...choice.sources[0], ...change }] }), /ERROR/);
  }
  await invoke({ action: 'block', blocker: 'missing input' });
  assert.equal(current().sources[0].proposal, proposal);
  await set('choice');
  assert.equal(current().sources[0].user, '2번 진행');
  await set('choice', 'check', ['90d']);
  assert.equal(current().sources, undefined);
  await invoke(choice);
  await invoke({ action: 'cancel', reason: 'stop' });
  assert.equal(current().sources, undefined);
  await set('A');
  observe('edit_file', 'ok', ['a.ts']);
  observe('run_tests');
  await set('B');
  assert.match(await finish(), /REQUIRES_EVIDENCE/);
  observe('todo_update');
  observe('run_tests', '{"exit_code":1}');
  assert.match(await finish(), /REQUIRES_EVIDENCE/);
  const ref = observe('read_file');
  await set('B');
  assert.ok(JSON.parse(await finish()).ok);
  const done = loadAgentRunMeta(root, 'test').activeTask;
  assert.deepEqual(done.completionEvidence, { tool: 'read_file', evidenceId: ref });
  assert.equal(done.relatedPaths, undefined);
  await set('B');
  assert.match(await finish(), /REQUIRES_EVIDENCE/);
  observe('edit_file', 'ok', ['a.ts']);
  observe('run_tests');
  await set('B', 'new');
  observe('browser_targets');
  observe('read_file', 'ok', [], 'other.ts');
  assert.match(await finish(), /REQUIRES_VERIFICATION/);
  observe('git_diff');
  await set('B', 'new', ['changed']);
  assert.match(await finish(), /REQUIRES_VERIFICATION/);
  observe('run_tests');
  observe('run_tests', 'ERROR: failed');
  assert.match(await finish(), /REQUIRES_VERIFICATION/);
  observe('run_tests');
  observe('edit_file', 'ok', ['a.ts']);
  assert.match(await finish(), /REQUIRES_VERIFICATION/);
  const latest = observe('run_diagnostics');
  assert.equal(JSON.parse(await finish()).activeTask.completionEvidence.evidenceId, latest);
  await set('C');
  observe('read_file');
  assert.ok(JSON.parse(await invoke({ action: 'cancel', reason: 'stop' })).ok);
  assert.match(await finish(), /already closed/);
  await set('C');
  assert.match(await finish(), /REQUIRES_EVIDENCE/);
  console.log('task completion evidence: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
