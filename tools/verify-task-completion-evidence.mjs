import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskCompletionEvidence } from '../core/dist/agent/task-completion-evidence.js';
import { AgentEvidenceStore } from '../core/dist/agent/agent-evidence-store.js';
import { executeAgentTool } from '../core/dist/agent/agent-tool-execute.js';
import { loadAgentRunMeta, formatActiveTaskSystemNote } from '../core/dist/agent/agent-run-meta.js';
import { agentHistoryWindow } from '../core/dist/chat/agent-history-window.js';
import { agentToolOutputOk, executionStatus } from '../core/dist/agent/agent-tool-result.js';
import { WorkspaceReadGate } from '../core/dist/agent/tool-read-gate.js';

{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-read-'));
  try {
    const gate = new WorkspaceReadGate();
    const file = 'original file.txt';
    const target = { path: file };
    const prior = gate.priorReads();
    gate.noteListDirectory('.');
    const add = { action: 'add', path: 'second.txt', content: 'two' };
    const mixed = { files: [add, { ...target, edits: [{ old_text: 'one', new_text: 'edited' }] }] };
    const invoke = async (name, args, createOnly = false) => (await executeAgentTool(root,
      { id: 'fixture', type: 'function', function: { name, arguments: JSON.stringify(args) } }, {}, { createOnly })).output;
    assert.equal(gate.assertCanMutate('write_file', target, prior), null);
    assert.ok(agentToolOutputOk(await invoke('write_file', { ...target, content: 'one' }, true)));
    gate.observeResult('read_file', file, false);
    assert.match(gate.assertCanMutate('edit_file', target), /original_required/);
    gate.noteReadFile(file);
    assert.match(gate.assertCanMutate('edit_file', target, prior), /original_required/);
    assert.match(gate.assertCanMutate('apply_patch', mixed, prior), /original_required/);
    assert.match(gate.assertCanMutate('apply_patch', { patch: `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch` }, prior), /original_required/);
    assert.match(await invoke('write_file', { ...target, content: 'bad', createOnly: false }, true), /original_required/);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'one');
    assert.equal(gate.assertCanMutate('edit_file', target), null);
    assert.equal(gate.assertCanMutate('apply_patch', mixed), null);
    assert.ok(agentToolOutputOk(await invoke('apply_patch', mixed)));
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'edited');
    assert.equal(fs.readFileSync(path.join(root, add.path), 'utf8'), 'two');
    assert.ok(!agentToolOutputOk(await invoke('apply_patch', { files: [{ ...add, content: 'bad' }] })));
    assert.equal(fs.readFileSync(path.join(root, add.path), 'utf8'), 'two');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const tool of ['read_file', 'write_file', 'edit_file', 'list_directory']) {
  const gate = new WorkspaceReadGate();
  const target = { path: 'dir/example.txt' };
  const rel = tool === 'list_directory' ? 'dir' : target.path;
  gate.observeResult(tool, rel, false);
  assert.match(gate.assertCanMutate('write_file', target), /read_before_write/);
  gate.observeResult(tool, rel, true);
  assert.equal(gate.assertCanMutate('write_file', target), null);
  assert.equal(gate.hasReadFile(target.path), tool !== 'list_directory');
}

{
  const e = new TaskCompletionEvidence();
  const tool = 'run_terminal';
  const criteria = ['diff', 'build'];
  e.observe({tool:'edit_file', ok:true}, 'x', ['x'], true);
  e.observe({tool:'git_diff', evidenceId:'diff', ok:true}, null, [], true);
  e.observe({tool, evidenceId:'build', ok:true}, null, [], true);
  const rejected = executionStatus(tool, JSON.stringify({ok:false, exit_code:null, validation_rejected:true}));
  e.observe({tool, evidenceId:'reject', ok:false}, null, [], false, rejected === 'not_executed');
  assert.equal(e.snapshot().witness.evidenceId, 'build');
  assert.equal(e.link(criteria, criteria).length, 2);
  assert.equal(e.link(criteria, ['diff', 'reject']), undefined);
  e.observe({tool, evidenceId:'failed', ok:false}, null, [], false);
  assert.equal(e.snapshot().witness, undefined);
  assert.equal(e.link(criteria, criteria), undefined);
  assert.match(e.resolveLinks(criteria, criteria).issue, /#2: superseded/);
  e.observe({tool:'read_file', evidenceId:'x', ok:true}, 'x', [], true);
  e.observe({tool:'read_file', evidenceId:'missing', ok:false}, 'other', [], false);
  assert.equal(e.snapshot().witness, undefined);
  assert.equal(e.link(criteria, ['diff', 'x']), undefined);
  e.observe({tool, evidenceId:'new', ok:true}, null, [], true);
  assert.equal(e.link(criteria, ['diff', 'new']).length, 2);
  e.setTask(null, {objective:'new'});
  assert.match(e.resolveLinks(criteria, criteria).issue, /#1: not eligible/);
}

{
  const criteria = ['cache', 'cost'];
  const task = { objective: 'research', criteria, status: 'active' };
  const e = new TaskCompletionEvidence();
  const check = (evidenceId, criterion, command, ok = true) =>
    e.observe({ tool: 'run_terminal', evidenceId, ok }, null, [], ok, false, { criterion, command });
  e.setTask(null, task);
  check('a', 1, 'python cache.py');
  check('b', 2, 'python cost.py');
  assert.match(e.resolveLinks(criteria, ['b', 'a']).issue, /scoped/);
  check('fail', 2, 'python cost.py --full', false);
  assert.equal(e.snapshot().witness, undefined);
  assert.match(e.resolveLinks(criteria, ['a', 'b']).issue, /#2: superseded/);
  check('retry', 2, 'python cost.py --full');
  assert.equal(e.link(criteria, ['a', 'retry']).length, 2);
  check('conflict', 2, ' PYTHON  cache.py ', false);
  assert.match(e.resolveLinks(criteria, ['a', 'retry']).issue, /#1: superseded/);
  for (const index of [undefined, 0, 3, '2', 1.5]) {
    check('prior', 1, 'query A');
    check('bad', index, 'query B', false);
    assert.match(e.resolveLinks(criteria, ['prior', 'b']).issue, /#1: superseded/);
  }
  check('before', 1, 'query A');
  e.observe({tool:'edit_file', ok:true}, 'x', ['x'], true);
  assert.match(e.resolveLinks(criteria, ['before', 'b']).issue, /predates/);
  check('after', 1, 'npm test');
  check('fail2', 2, 'npm run test', false);
  assert.match(e.resolveLinks(criteria, ['after', 'b']).issue, /#1: superseded/);
}

for (const [path, flag, tool, keep] of [
  ['docs/result.md', true, 'write_file', true], ['out.txt', true, 'write_file', true],
  ['out.markdown', true, 'write_file', true], ['out.md', false, 'write_file', false],
  ['out.md', true, 'edit_file', false], ['script.py', true, 'write_file', false],
]) {
  const e = new TaskCompletionEvidence();
  const criteria = ['cache', 'cost'];
  e.setTask(null, { objective: 'research', criteria, status: 'active' });
  const ids = ['a', 'b'];
  ids.forEach((evidenceId, i) => e.observe({ tool:'run_terminal', evidenceId, ok:true }, null, [], true, false,
    { criterion:i+1, command:evidenceId }));
  e.observe({tool:'run_tests', evidenceId:'old', ok:true}, null, [], true);
  e.observe({tool, ok:true}, path, [path], true, false, undefined, flag);
  const links = e.link(criteria, ids);
  assert.equal(!!links, keep);
  assert.equal(e.snapshot(links).witness, undefined);
  assert.match(e.resolveLinks(criteria, ['old','b']).issue, /predates/);
  e.observe({tool:'read_file', evidenceId:'verified', ok:true}, path, [], true);
  assert.equal(e.snapshot(links).witness.evidenceId, 'verified');
  e.observe({tool:'edit_file', ok:true}, path, [path], true);
  assert.equal(e.link(criteria, ids), undefined);
}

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
  const beforeInvalid = current();
  for (const change of [{ user: proposal }, { proposal: 'not proposed' }, { term: '90d' }]) {
    const error = await invoke({ ...choice, sources: [{ ...choice.sources[0], ...change }] });
    assert.ok(error.includes(`ERROR: sources: #1.${Object.keys(change)[0]}`), error);
    assert.deepEqual(current(), beforeInvalid);
  }
  await invoke({ action: 'block', blocker: 'missing input' });
  assert.equal(current().sources[0].proposal, proposal);
  await set('choice');
  assert.equal(current().sources[0].user, '2번 진행');
  const originalId = current().workId;
  const meta = await import('../core/dist/agent/agent-run-meta.js');
  const read = () => loadAgentRunMeta(root, 'test');
  const seed = () => {
    meta.setSessionTodoLedger(root, 'test', { version: 1, updatedAt: new Date().toISOString(), todos: [{ id: 'old', text: 'old task', status: 'doing', evidenceRefs: [] }], retainEvidence: [], workingNotes: [] });
    meta.recordSessionContinuationSnapshot(root, 'test', { version: 1, step: 2, todoLedger: read().todoLedger });
    meta.recordSessionProgressCheckpoint(root, 'test', { version: 1, reason: 'stage_boundary', completed: [], remaining: [], resumeFrom: 'old' });
    assert.equal(read().todoLedger.taskId, current().workId);
    assert.equal(read().continuationSnapshot.workId, current().workId);
    assert.equal(read().lastProgressCheckpoint.workId, current().workId);
  };
  seed();
  const rename = { action: 'set', relation: 'continue', objective: 'renamed', acceptance: 'check' };
  const boundaries = [];
  ctx.onWorkBoundary = closed => boundaries.push(closed);
  await invoke({ action: 'block', blocker: 'waiting for input' });
  assert.equal(meta.loadCurrentWorkMeta(root, 'test').todoLedger.taskId, originalId);
  assert.equal(read().continuationSnapshot.workId, originalId);
  observe('edit_file', 'ok', ['a.ts']);
  observe('run_tests');
  await invoke(rename);
  assert.equal(current().sources?.[0].user, '2번 진행');
  assert.ok(originalId && current().workId === originalId);
  assert.equal(read().todoLedger.todos[0].id, 'old');
  assert.equal(read().continuationSnapshot.workId, originalId);
  assert.match(await finish(), /REQUIRES_VERIFICATION/);
  observe('run_tests');
  await invoke({ ...rename, relation: 'new' });
  assert.notEqual(current().workId, originalId);
  assert.equal(read().todoLedger, undefined);
  assert.equal(read().previousTodoLedger.taskId, originalId);
  assert.equal(read().continuationSnapshot, undefined);
  assert.equal(read().lastProgressCheckpoint, undefined);
  seed();
  await invoke({ action: 'cancel', reason: 'test' });
  assert.equal(read().todoLedger.todos[0].status, 'doing');
  assert.equal(meta.loadCurrentWorkMeta(root, 'test').todoLedger, undefined);
  assert.equal(read().continuationSnapshot, undefined);
  assert.equal(read().lastProgressCheckpoint, undefined);
  await set('renamed');
  assert.deepEqual(boundaries, [false, true, false]);
  seed();
  observe('list_directory');
  assert.ok(JSON.parse(await finish()).ok);
  assert.equal(meta.loadCurrentWorkMeta(root, 'test').todoLedger, undefined);
  assert.equal(read().continuationSnapshot, undefined);
  assert.equal(read().lastProgressCheckpoint, undefined);
  assert.equal(boundaries.at(-1), true);
  await set('renamed');
  assert.equal(current().terms, undefined);
  assert.equal(current().sources, undefined);
  assert.match(await finish(), /REQUIRES_EVIDENCE/);
  await invoke(choice);
  await set('choice', 'check', ['90d']);
  assert.equal(current().sources, undefined);
  await invoke(choice);
  await invoke({ action: 'cancel', reason: 'stop' });
  assert.equal(current().sources, undefined);
  assert.match(await invoke(rename), /no open task/);
  assert.match(await invoke({ action: 'block', blocker: 'test' }), /closed task/);
  assert.equal(current().status, 'cancelled');
  const empty = { action: 'set', objective: 'A', acceptance: 'check', criteria: [] };
  assert.ok(JSON.parse(await invoke(empty)).ok);
  assert.equal(current().criteria, undefined);
  const pair = ['first', 'second'];
  assert.ok(JSON.parse(await invoke({ ...empty, criteria: pair })).ok);
  const pairId = current().workId;
  for (const relation of [undefined, 'continue']) {
    assert.ok(JSON.parse(await invoke({ ...empty, relation })).ok);
    assert.equal(current().workId, pairId);
    assert.deepEqual(current().criteria, pair);
  }
  assert.match(await finish(), /REQUIRES_PROOFS/);
  for (const criteria of [['one'], ['x', 'x'], [' ', 'two'], '']) {
    assert.match(await invoke({ ...empty, criteria }), /ERROR/);
    assert.deepEqual(current().criteria, pair);
  }
  assert.ok(JSON.parse(await invoke({ ...empty, relation: 'new' })).ok);
  assert.notEqual(current().workId, pairId);
  assert.equal(current().criteria, undefined);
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
  const multi = { action: 'set', objective: 'D', acceptance: 'verify both', criteria: ['tests', 'types'] };
  const close = (...proofs) => invoke({ action: 'complete', reason: 'checked both', proofs });
  await invoke(multi);
  assert.deepEqual(current().criteria, multi.criteria);
  assert.match(formatActiveTaskSystemNote(current()), /types/);
  const stale = observe('run_tests');
  observe('edit_file', 'ok', ['a.ts']);
  const types = observe('run_diagnostics');
  const dir = observe('list_directory');
  assert.match(await close(types), /Expected 2 proof IDs/);
  assert.match(await close(types, types), /#2: duplicate/);
  assert.match(await close(stale, types), /#1: predates/);
  assert.match(await close('invented', types), /#1: not eligible/);
  assert.match(await close(dir, observe('list_directory')), /REQUIRES_PROOFS/);
  for (const ids of [[], [types], [types, types], [stale, types], [latest, types], ['invented', types]]) {
    assert.match(await close(...ids), /REQUIRES_PROOFS/);
    assert.equal(current().status, 'active');
  }
  const oldTest = observe('run_tests');
  observe('run_tests', 'ERROR: failed');
  observe('git_diff');
  assert.match(await close(oldTest, types), /REQUIRES_PROOFS.*#1: superseded/);
  const test = observe('run_tests');
  await invoke({ action: 'set', objective: 'D', acceptance: multi.acceptance });
  observe('run_terminal', 'ERROR: unrelated');
  assert.ok(JSON.parse(await close(test, types)).ok);
  assert.equal(current().completionEvidence.evidenceId, types);
  assert.deepEqual(current().criterionEvidence, [
    { criterion: 'tests', evidenceId: test, tool: 'run_tests' },
    { criterion: 'types', evidenceId: types, tool: 'run_diagnostics' },
  ]);
  await invoke(multi);
  observe('edit_file', 'ok', ['a.ts']);
  const suite = observe('run_tests');
  assert.ok(JSON.parse(await close(suite, suite)).ok);
  assert.deepEqual(current().criterionEvidence.map(x => x.evidenceId), [suite, suite]);
  await invoke({ ...multi, objective: 'analysis', criteria: ['sales', 'inventory'] });
  const sales = observe('dataset_query');
  const stock = observe('dataset_query');
  assert.match(await invoke({ action: 'complete', proofs: [sales, stock] }), /REQUIRES_EVIDENCE/);
  assert.ok(JSON.parse(await close(sales, stock)).ok);
  for (const before of [true, false]) {
    await invoke({ ...multi, objective: 'report', criteria: ['sales', 'document'] });
    const prior = before && observe('dataset_query');
    observe('write_file', 'ok', ['report.md']);
    const data = prior || observe('dataset_query');
    const doc = observe('read_file', 'ok', [], 'report.md');
    assert.ok(JSON.parse(await close(data, doc)).ok);
    assert.equal(current().completionEvidence.evidenceId, doc);
  }
  await invoke({ ...multi, objective: 'release check', criteria: ['tests', 'commit'] });
  observe('edit_file', 'ok', ['a.ts']);
  const tests = observe('run_tests');
  assert.ok(JSON.parse(await close(tests, observe('git_log'))).ok);
  assert.equal(current().completionEvidence.evidenceId, tests);
  await invoke({ ...multi, objective: 'sources', criteria: ['sales', 'inventory'] });
  const first = observe('dataset_query');
  const second = observe('dataset_query');
  observe('write_file', 'ok', ['a.ts']);
  assert.match(await close(first, second), /REQUIRES_VERIFICATION/);
  const old = observe('read_file');
  observe('edit_file', 'ok', ['a.ts']);
  assert.match(await close(first, old), /REQUIRES_PROOFS/);
  assert.match(await close(first, observe('git_status')), /REQUIRES_VERIFICATION/);
  const checked = observe('read_file');
  assert.ok(JSON.parse(await close(first, second)).ok);
  assert.equal(current().completionEvidence.evidenceId, checked);
  console.log('task completion evidence: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
