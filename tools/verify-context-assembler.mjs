#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { prepareAgentContextForRequest } = await import(
  '../core/dist/agent/agent-context-assembler.js'
);
const { AgentEvidenceStore } = await import('../core/dist/agent/agent-evidence-store.js');

const root = mkdtempSync(path.join(os.tmpdir(), 'my-agent-context-'));
{
  const { SessionSqliteStore } = await import('../core/dist/sessions/session-sqlite-store.js');
  const { agentHistoryWindow } = await import('../core/dist/chat/agent-history-window.js');
  const { olderHistoryNote, priorPage } = await import('../core/dist/agent/prior-turn-pages.js');
  const db = new SessionSqliteStore(path.join(root, 'sessions'), root);
  const at = new Date().toISOString();
  const spec = 'x'.repeat(11000) + 'CSV_UTF8' + 'z'.repeat(11000);
  for (const n of [39, 40, 41, 61, 100, 300, 600]) {
    const id = `chat-${n}`;
    const messages = Array.from({ length: n }, (_, i) => ({ at, role: i % 2 ? 'assistant' : 'user',
      content: i === 10 ? spec : `entry-${i}`, model_exclude: i === 2 }));
    db.save({ id, title: id, created_at: at, updated_at: at, messages });
    const { history, olderHistory } = agentHistoryWindow(db, id, 'openai/gpt-6.3-astra', {});
    assert.equal(history.at(-1).content, `entry-${n - 2}`);
    console.log('history', n, history.length, olderHistory?.count ?? 0);
    if (n <= 41) assert.ok(history.some(m => m.content === spec));
    if (n < 300) continue;
    const store = {};
    const note = olderHistoryNote(store, olderHistory);
    const key = note.match(/prior_db_[a-f0-9]{24}/)[0];
    const index = priorPage(store, `${key}_12`);
    assert.match(index, /_11_0 user/);
    assert.doesNotMatch(index, /entry-2\b/);
    assert.match(priorPage(store, `${key}_3_0`), /^ERROR/);
    assert.match(priorPage(store, `${key}_2_0`), /assistant.*\nentry-1$/);
    assert.match(priorPage({}, `${key}_11_0`), /^ERROR/);
    assert.match(priorPage(store, `${key}_${n}_0`), /^ERROR/);
    let pageId = `${key}_11_0`, body = '';
    for (let i = 0; pageId && i < 4; i++) {
      const page = priorPage(store, pageId);
      body += page.slice(page.indexOf('\n') + 1);
      pageId = page.match(/next=(\w+)/)?.[1];
    }
    assert.equal(body, spec);
    assert.equal(agentHistoryWindow(db, id, '', { MY_AGENT_HISTORY_TURNS: '20' }).olderHistory, undefined);
    db.save({ id, title: id, created_at: at, updated_at: at, messages: messages.slice(1) });
    assert.match(priorPage(store, `${key}_11_0`), /^ERROR/);
  }
}
try {
  const store = new AgentEvidenceStore({ cqrRoot: root, runId: 'verify' });
  {
    const { buildResponsesInput: wire } = await import('../core/dist/providers/responses-compatible.js');
    const task = { status:'active', workId:'test-a', objective:'original_job', acceptance:'verified' };
    const run = (messages, activeTask, pendingEffects = '', phase = 'work') => prepareAgentContextForRequest({
      messages, activeTask, pendingEffects, phase, userMessage:'question', evidenceStore:store,
    }).messages;
    const base = run([{role:'system',content:'test'}, {role:'user',content:'question'}]);
    {
      const { formatTurnContextMessage, insertPageNotice, currentRequestMessage } = await import('../core/dist/agent/agent-context-assembler.js');
      const { appendTurnContext } = await import('../core/dist/agent/agent-context-assembler.js');
      const stable = formatTurnContextMessage(['stable']);
      const probe = [stable, currentRequestMessage('notes.txt')];
      appendTurnContext(probe, 'test');
      appendTurnContext(probe, 'more');
      assert.ok(probe[0].content.endsWith('stable\n\ntest\n\nmore\n\n[End of runtime context]'));
      assert.equal(probe[1].content, 'notes.txt');
      assert.ok(stable.content.endsWith('stable\n\n[End of runtime context]'));
      const replay = wire([stable]);
      let messages = [stable, currentRequestMessage('question')];
      insertPageNotice(messages, ['prior_db_test', 'folded_test']);
      for (const phase of ['work','retry','final']) {
        messages = run(messages, undefined, '', phase);
        assert.equal(messages.at(-1).content, 'question');
        assert.equal(messages.filter(m => m.content.includes('prior_db_test')).length, 1);
        assert.match(messages.at(-2).content, /folded_test/);
        assert.deepEqual(wire([messages.at(-3)]), replay);
      }
    }
    assert.doesNotMatch(JSON.stringify(base), /todo_update/, 'do not invent TODO capability');
    const { formatTodoLifecycleSystemNote } = await import('../core/dist/agent/agent-todo-ledger.js');
    const offered = [{role:'system',content:formatTodoLifecycleSystemNote()},...base];
    assert.equal(JSON.stringify(run(run(offered,task),task,'','retry')).split('todo_update').length,2);
    const step = (messages,i) => [...messages,
      {role:'assistant',content:'',tool_calls:[{id:`c${i}`,type:'function',function:{name:'read_file',arguments:'{}'}}]},
      {role:'tool',tool_call_id:`c${i}`,content:'data '.repeat(120)}];
    const prefix = (a,b) => assert.deepEqual(wire(b).slice(0,wire(a).length),wire(a));
    let live = run(step(base,0),task);
    prefix(base,live);
    for(let i=1;i<=100;i++) {
      const next = run(step(live,i), task);
      prefix(live,next);
      assert.equal(next.length,live.length+2);
      live = next;
    }
    const pending = run(live,task,'unknown_123');
    prefix(live,pending);
    assert.deepEqual(run(pending,task),live);
    const done = {...task,status:'done'};
    const closed = run(live,done);
    prefix(live,closed);
    assert.match(closed.at(-1).content,/No active task/);
    assert.deepEqual(run(closed,done),closed);
    for(const phase of ['retry','final']) {
      assert.doesNotMatch(JSON.stringify(run(closed,done,'',phase)),/original_job|Task completed/);
      const rebuilt = JSON.stringify(run(pending,task,'unknown_123',phase));
      for(const key of ['original_job','unknown_123','question']) assert.equal(rebuilt.split(key).length,2,key);
    }
    for(const update of [{status:'cancelled'}, {objective:'edited'}, {workId:'other',objective:'replacement'}]) {
      assert.doesNotMatch(JSON.stringify(run(live,{...task,...update})),/original_job/);
    }
    assert.doesNotMatch(JSON.stringify(run(closed,{...task,workId:'other',objective:'replacement'})),/original_job|Task completed/);
    const initial = run(base,task);
    const prior = run(live,{...task,terms:['obsolete_limit']},'pending_previous');
    const cancelled = run(prior,{...task,status:'cancelled'},'pending_previous');
    const sameTitle = run(cancelled,{...task,workId:'test-b',terms:['current_limit']},'pending_previous');
    const replaced = run(sameTitle,{...task,workId:'test-c',objective:'new_job',terms:['new_limit']},'pending_previous');
    const rebuild = (messages,activeTask,pendingEffects='') => prepareAgentContextForRequest({
      messages,activeTask,pendingEffects,phase:'retry',userMessage:'question',modelId:'other-model',
      evidenceStore:store,forceRebuild:true,inputBudgetTokens:4000,
    }).messages;
    assert.doesNotMatch(JSON.stringify(sameTitle),/obsolete_limit/);
    assert.match(JSON.stringify(sameTitle),/current_limit/);
    const revised = rebuild(replaced,{...task,workId:'test-c',objective:'new_job',terms:['revised_limit']},'pending_previous');
    const text = JSON.stringify(revised);
    for (const key of ['new_job','revised_limit','pending_previous']) assert.equal(text.split(key).length,2,key);
    assert.doesNotMatch(text,/obsolete_limit|new_limit|current_limit|original_job/);
    const unrelated = rebuild([...closed,{role:'user',content:'another question'}],done);
    assert.doesNotMatch(JSON.stringify(unrelated),/original_job|Task completed/);
    assert.match(JSON.stringify(unrelated),/another question/);
    prefix(initial,run(step(initial,1),done));
  }
  {
    const { buildAgentMessages } = await import('../core/dist/agent/agent-run-helpers.js');
    const { foldedUserNote, priorPage } = await import('../core/dist/agent/prior-turn-pages.js');
    const { appendTurnContext } = await import('../core/dist/agent/agent-context-assembler.js');
    const spec = 'a'.repeat(11000) + 'CSV_UTF8' + 'b'.repeat(11000);
    const history = Array.from({length:100}, (_, i) => i % 2
      ? {role:'assistant', content:'x'.repeat(9000)} : {role:'user', content:i ? 'short' : spec});
    const { appendSessionMutatedPaths } = await import('../core/dist/agent/agent-run-meta.js');
    const { insertPageNotice } = await import('../core/dist/agent/agent-context-assembler.js');
    const snapshot = (input, paths) => {
      appendSessionMutatedPaths(root, 'pins', paths);
      const notes = [];
      const messages = buildAgentMessages({workspaceRoot:root,cqrRoot:root,sessionId:'pins',history:input,userMessage:'now',fileAccess:'none'},
        {}, [], false, '', false, [], notes);
      const fold = messages.find(m => m.content.startsWith('[history compress'))?.content;
      assert.doesNotMatch(JSON.stringify(messages), /test-pin-/);
      insertPageNotice(messages, notes);
      return {fold, notes, messages};
    };
    const first = snapshot(history, ['test-pin-old']);
    const second = snapshot(history, Array.from({length:9}, (_,i) => `test-pin-${i}`));
    assert.ok(first.fold && first.fold === second.fold);
    assert.match(first.notes[0], /test-pin-old/);
    assert.match(second.notes[0], /test-pin-7/);
    assert.doesNotMatch(second.notes[0], /test-pin-old|test-pin-8/);
    const rebuiltPins = prepareAgentContextForRequest({messages:second.messages, phase:'work', userMessage:'now',
      evidenceStore:new AgentEvidenceStore({cqrRoot:root,runId:'pins'}), forceRebuild:true, inputBudgetTokens:120000});
    assert.equal(JSON.stringify(rebuiltPins.messages).split('test-pin-7').length, 2);
    assert.deepEqual(snapshot([], ['test-pin-short']).notes, []);
    let oldId;
    for (const runId of ['first','second','no-tool']) {
      const sources = [];
      const messages = buildAgentMessages({workspaceRoot:root, cqrRoot:root, sessionId:'csv', history, userMessage:'now', fileAccess:'none'},
        {}, runId === 'no-tool' ? [] : ['evidence_read'], false, '', false, sources);
      assert.ok(!JSON.stringify(messages).includes('CSV_UTF8'));
      assert.ok(!JSON.stringify(messages).includes('prior_'));
      if (runId === 'no-tool') { assert.deepEqual(sources, []); continue; }
      assert.deepEqual(sources, [{position:1,text:spec}]);
      const fresh = new AgentEvidenceStore({cqrRoot:root, runId});
      if (oldId) assert.match(priorPage(fresh, oldId), /^ERROR/);
      appendTurnContext(messages, foldedUserNote(fresh, sources));
      const rebuilt = prepareAgentContextForRequest({messages, phase:'work', userMessage:'now', evidenceStore:fresh, forceRebuild:true, inputBudgetTokens:120000, canReadPrior:true});
      let id = JSON.stringify(rebuilt.messages).match(/prior_[a-f0-9]{24}_0/)?.[0];
      assert.ok(id && id !== oldId);
      oldId = id;
      let full = '';
      for (let p=0; id && p<3; p++) {
        const page = priorPage(fresh,id);
        full += page.slice(page.indexOf('\n')+1);
        id = page.match(/next=(prior_\w+)/)?.[1];
      }
      assert.equal(full === spec, true);
    }
  }
  {
    const turns = Array.from({length: 60}, (_, i) => `decision-${i}: confirmed`);
    let messages = [...turns.flatMap(content => [{role:'user',content}, {role:'assistant',content:'ok'}]), {role:'user',content:'now'}];
    for (let pass = 0; pass < 2; pass++) {
      messages = prepareAgentContextForRequest({messages, phase:'work', userMessage:'now', evidenceStore:store, forceRebuild:true, inputBudgetTokens:120000}).messages;
      const kept = messages.filter(m => m.role === 'user' && turns.includes(m.content)).map(m => m.content);
      assert.deepEqual(kept, turns.slice(-51)); // 48 older + 3 recent
    }
  }
  {
    const assemble = (messages, text, forceRebuild = false) => prepareAgentContextForRequest({
      messages, phase: 'work', userMessage: 'now', evidenceStore: store, forceRebuild, inputBudgetTokens: 120000,
      todoLedger: { todos: [{ id: 'a', status: 'doing', text, evidenceRefs: [] }], workingNotes: [], retainEvidence: [] },
    }).messages;
    const first = assemble([{role:'user',content:'now'}], 'OLD_RATIO', true);
    const next = assemble(first, 'NEW_RATIO');
    assert.ok(JSON.stringify(next).includes('NEW_RATIO'), 'refresh TODO between rebuilds');
    assert.ok(!JSON.stringify(next).includes('OLD_RATIO'));
    assert.deepEqual(assemble(next, 'NEW_RATIO'), next);
    assert.ok(JSON.stringify(first).includes('OLD_RATIO'));
  }
  {
    const { executeAgentTool } = await import('../core/dist/agent/agent-tool-execute.js');
    const { loadAgentRunMeta } = await import('../core/dist/agent/agent-run-meta.js');
    const { estimateMessagesTokens } = await import('../core/dist/agent/agent-context-usage.js');
    const ctx = { cqrRoot: root, sessionId: 'terms-test', taskEvidence: { setTask() {}, snapshot: () => ({ mutatedPaths: [], witness: { evidenceId: 'ev_terms', tool: 'read_file' } }) } };
    const load = () => loadAgentRunMeta(root, ctx.sessionId).activeTask;
    const call = async (action, extra = {}, invalid = false) => {
      const args = { action, objective: 'pants', acceptance: 'report', ...extra };
      const { output } = await executeAgentTool(root, { id: 't', type: 'function', function: { name: 'active_task', arguments: JSON.stringify(args) } }, {}, ctx);
      if (invalid) assert.match(output, /ERROR: terms/);
      else assert.equal(JSON.parse(output).ok, true);
    };
    const base = [...Array.from({length: 100}, () => [{role:'user',content:'continue'}, {role:'assistant',content:'ok'}]).flat(), {role:'user',content:'now'}];
    const assemble = (messages, phase = 'work') => prepareAgentContextForRequest({ phase, messages, userMessage: 'now', evidenceStore: store, activeTask: load(), forceRebuild: true, inputBudgetTokens: 120000 }).messages;
    const before = assemble(base);
    await call('set', { terms: ['남성용', '35-45 USD', 'A사 제외', 'A사 제외'] });
    await call('block', { blocker: 'input' });
    assert.equal(load().terms.length, 3);
    assert.equal(loadAgentRunMeta(root, 'different').activeTask?.terms, undefined);
    const blocked = assemble(base);
    assert.match(JSON.stringify(blocked), /stored blocker/);
    await call('set');
    const first = assemble(blocked);
    assert.doesNotMatch(JSON.stringify(first), /stored blocker/);
    assert.deepEqual(assemble(first), first);
    assert.match(JSON.stringify(first), /35-45 USD/);
    console.log('100 rounds, estimated task context delta:', estimateMessagesTokens(first) - estimateMessagesTokens(before));
    await call('set', { terms: ['남성용', '40-50 USD', 'A사 제외'] });
    await call('set', { terms: ['x'.repeat(161)] }, true);
    const changed = assemble(assemble(first, 'retry'), 'final');
    assert.doesNotMatch(JSON.stringify(changed), /35-45 USD/);
    assert.equal(JSON.stringify(changed).match(/40-50 USD/g)?.length, 1);
    assert.match(JSON.stringify(changed), /never approval/);
    await call('set', { terms: [] });
    assert.doesNotMatch(JSON.stringify(assemble(changed)), /40-50 USD/);
    await call('set', { terms: ['old'] });
    await call('set', { objective: 'other', acceptance: 'NEW_DONE\nnext', related_paths: ['NEW_PATH'] });
    assert.equal(load().terms, undefined);
    for (const phase of ['work', 'retry', 'final']) {
      const text = JSON.stringify(assemble(blocked, phase));
      assert.match(text, /NEW_DONE/);
      assert.match(text, /NEW_PATH/);
      assert.doesNotMatch(text, /pants|35-45 USD|stored blocker/);
    }
    for (const action of ['cancel', 'complete']) {
      await call('set', { terms: ['previous'] });
      const live = assemble(base);
      await call(action, { reason: 'checked' });
      assert.doesNotMatch(JSON.stringify(assemble(live)), /pants|previous|Model-authored active task/);
      assert.equal(load().terms, undefined);
      await call('set');
      assert.equal(load().terms, undefined);
    }
  }
  const old = store.record({
    tool: 'read_file',
    args: { path: 'old.ts' },
    output: 'old exact body',
    ok: true,
  });
  const pinned = store.record({
    tool: 'read_file',
    args: { path: 'pinned.ts' },
    output: 'PINNED_EXACT_BODY',
    ok: true,
  });
  const failure = store.record({
    tool: 'run_tests',
    args: {},
    output: 'TEST_FAILURE_MUST_SURVIVE',
    ok: false,
  });
  store.markObserved([old.evidenceId, pinned.evidenceId, failure.evidenceId]);
  const ledger = {
    version: 1,
    todos: [{ id: 'T1', text: 'repair context assembly', status: 'doing', evidenceRefs: [pinned.evidenceId], nextAction: 'edit assembler' }],
    retainEvidence: [{ evidenceId: pinned.evidenceId, form: 'exact', todoId: 'T1' }],
    workingNotes: [{ todoId: 'T1', text: 'old source is only a reference', supports: [old.evidenceId] }],
    updatedAt: new Date(0).toISOString(),
  };
  const filler = 'x'.repeat(400_000);
  const messages = [
    { role: 'system', content: 'SYSTEM_SECURITY_MUST_SURVIVE' },
    { role: 'user', content: 'original request' },
    { role: 'assistant', content: filler },
    { role: 'tool', tool_call_id: 'old', content: filler },
  ];
  const result = prepareAgentContextForRequest({
    phase: 'retry',
    messages,
    userMessage: 'original request',
    todoLedger: ledger,
    evidenceStore: store,
    modelId: 'openai/gpt-5.6-sol',
  });
  const text = result.messages.map((message) => String(message.content || '')).join('\n');
  assert.equal(result.action, 'full_rebuild');
  assert.match(text, /SYSTEM_SECURITY_MUST_SURVIVE/);
  assert.match(text, /original request/);
  assert.match(text, /repair context assembly/);
  assert.match(text, /PINNED_EXACT_BODY/);
  assert.match(text, /TEST_FAILURE_MUST_SURVIVE/);
  assert.match(text, new RegExp(old.evidenceId));
  const digest = prepareAgentContextForRequest({
    phase: 'retry', messages, userMessage: 'original request', evidenceStore: store,
    todoLedger: { ...ledger, retainEvidence: [...ledger.retainEvidence, { evidenceId: old.evidenceId, form: 'digest' }] },
  });
  const copies = JSON.stringify(digest.messages).split(ledger.workingNotes[0].text).length - 1;
  const crowded = new AgentEvidenceStore({ cqrRoot: root, runId: 'crowded' });
  const candidates = Array.from({ length: 21 }, (_, i) => crowded.record({
    tool: 'read_file', args: { path: `${i}.ts` }, ok: true,
    output: 'z'.repeat(i === 20 ? 141_000 : 160_000),
  }));
  const limited = prepareAgentContextForRequest({
    phase: 'retry', messages, userMessage: 'original request', evidenceStore: crowded, modelId: 'test-history',
  });
  const roomy = prepareAgentContextForRequest({
    phase: 'work', messages, userMessage: 'original request', evidenceStore: crowded, modelId: 'test-history', forceRebuild: true,
  });
  assert.match(JSON.stringify(roomy.messages), /z{1000}/, 'admit original body when space permits');
  assert.equal(copies, 1);
  assert.ok(limited.usedTokens <= limited.budgetTokens * 0.40);
  for (const record of candidates) assert.ok(limited.projectedEvidenceIds.includes(record.evidenceId));
  assert.match(JSON.stringify(limited.messages), /selection_required/);
  assert.doesNotMatch(text, /x{10000}/, 'blind accumulated transcript must not survive rebuild');
  assert.equal(readFileSync(path.join(root, old.bodyFile), 'utf8'), 'old exact body', 'projection never deletes evidence');
  assert.ok(result.projectedEvidenceIds.includes(pinned.evidenceId));
  assert.ok(result.usedChars < filler.length * 2);

  const resumed = prepareAgentContextForRequest({
    phase: 'plan',
    messages: [
      { role: 'system', content: 'SYSTEM_SECURITY_MUST_SURVIVE' },
      { role: 'user', content: '이어서' },
    ],
    userMessage: '이어서',
    todoLedger: ledger,
    evidenceStore: store,
    modelId: 'openai/gpt-5.6-sol',
    forceRebuild: true,
  });
  const resumedText = resumed.messages.map((message) => String(message.content || '')).join('\n');
  assert.equal(resumed.action, 'full_rebuild', 'resume must rebuild even below the utilization threshold');
  assert.match(resumedText, /Runtime context view/);
  assert.match(resumedText, /repair context assembly/);
  assert.match(resumedText, /PINNED_EXACT_BODY/);
  assert.match(resumedText, /TEST_FAILURE_MUST_SURVIVE/);

  // Regression: a rebuilt view must land below the rebuild trigger. It used to be
  // filled up to 70% while the trigger is 60%, so a long run with large failures
  // was rebuilt on every step and lost the provider prompt cache each time.
  const longStore = new AgentEvidenceStore({ cqrRoot: root, runId: 'long-run' });
  const seen = [];
  for (let i = 0; i < 900; i += 1) {
    seen.push(longStore.record({ tool: 'read_file', args: { path: `src/file-${i}.ts` }, output: `body ${i}`, ok: true }).evidenceId);
  }
  for (let i = 0; i < 12; i += 1) {
    seen.push(longStore.record({ tool: 'run_tests', args: {}, output: `FAILURE_${i}_` + 'f'.repeat(60_000), ok: false }).evidenceId);
  }
  longStore.markObserved(seen);
  longStore.record({ tool: 'read_file', args: { path: 'fresh.ts' }, output: 'UNSEEN_RESULT_MUST_SURVIVE', ok: true });
  const longRun = prepareAgentContextForRequest({
    phase: 'work',
    messages,
    userMessage: 'original request',
    todoLedger: null,
    evidenceStore: longStore,
    modelId: 'unlisted/model-with-default-limit',
  });
  const longText = longRun.messages.map((message) => String(message.content || '')).join('\n');
  assert.notEqual(longRun.action, 'unchanged');
  assert.ok(
    longRun.usedChars / longRun.budgetChars < 0.5,
    `rebuilt view must stay below the rebuild trigger (got ${(longRun.usedChars / longRun.budgetChars).toFixed(3)})`,
  );
  assert.match(longText, /UNSEEN_RESULT_MUST_SURVIVE/, 'unseen tool result is projected first');
  assert.match(longText, /FAILURE_11_/, 'newest failure keeps its exact body');
  assert.match(longText, /older evidence record\(s\) are not listed/);
  assert.doesNotMatch(longText, /priorUtilization/, 'volatile utilization must not be in the cached request');
  const nextStep = prepareAgentContextForRequest({
    phase: 'work',
    messages: longRun.messages,
    userMessage: 'original request',
    todoLedger: null,
    evidenceStore: longStore,
    modelId: 'unlisted/model-with-default-limit',
  });
  assert.equal(nextStep.action, 'unchanged', 'the step after a rebuild must not rebuild again');
  assert.deepEqual(nextStep.messages, longRun.messages, 'request stays byte-identical after a rebuild');
  const rebuild = prior => prepareAgentContextForRequest({
    phase: 'retry', messages: [...prior, { role: 'user', content: 'NOW' }],
    userMessage: 'NOW', todoLedger: null, evidenceStore: store, modelId: 'openai/gpt-5.6-sol',
  }).messages.filter(m => m.role !== 'system');
  const pair = content => [{ role: 'user', content }, { role: 'assistant', content: 'ok' }];
  const recentTurns = Array.from({ length: 4 }, () => pair('continue')).flat();
  {
    const { executeAgentTool } = await import('../core/dist/agent/agent-tool-execute.js');
    const read = async (evidenceStore, evidence_id) => (await executeAgentTool(root, {
      id:'r', type:'function', function:{name:'evidence_read', arguments:JSON.stringify({evidence_id})},
    }, {}, {cqrRoot:root, sessionId:'test', evidenceStore})).output;
    for (const n of [2500,11000]) {
      const text = '😀'.repeat(n/2) + 'CURRENT=25' + 'a'.repeat(n);
      let messages = [...pair('OLD=40'), ...pair(text), ...recentTurns, {role:'user',content:'NOW'}];
      for(let pass=0;pass<2;pass++) messages = prepareAgentContextForRequest({messages,phase:'work',forceRebuild:true,userMessage:'NOW',evidenceStore:store,canReadPrior:true}).messages;
      const view = JSON.stringify(messages);
      assert.ok(!view.includes('CURRENT=25') && !view.includes('OLD=40'));
      let id = view.match(/prior_[a-f0-9]+_0/)?.[0];
      assert.ok(id, 'partial history must expose a run-local source');
      assert.match(await read(new AgentEvidenceStore({cqrRoot:root,runId:'other'}), id), /^ERROR/);
      let full = '';
      for(let i=0;id && i<8;i++) {
        const page = await read(store,id);
        assert.match(page,/^\[Prior user/);
        full += page.slice(page.indexOf('\n')+1);
        id = page.split('\n')[0].match(/next=(prior_\w+)/)?.[1];
      }
      assert.equal(full,text);
    }
  }
  for (const size of [2300, 4001, 22000]) {
    const change = `CANCEL_ALPHA ${'x'.repeat(size)} USE_BETA`;
    const result = rebuild([...pair('USE_ALPHA'), ...pair(change), ...recentTurns]);
    const first = result[0].content;
    if (size === 2300) assert.ok(result.some(m => m.content === change), 'retain the entire newer correction');
    else {
      assert.match(first, /^\[Partial prior user turn/);
      assert.equal(first.split('[Partial prior user turn').length, 2);
      assert.ok(first.includes('CANCEL_ALPHA') && first.endsWith('USE_BETA'));
      assert.ok(first.length <= 4000 && !result.some(m => m.content === 'USE_ALPHA'));
    }
    assert.equal(result.at(-1).content, 'NOW');
  }
  const tight = rebuild([...pair('STALE'), ...pair('updated'.repeat(100)), ...pair('x'.repeat(3900)), ...recentTurns]);
  assert.ok(!tight.some(m => m.content === 'STALE'), 'do not fill a small gap with a superseded request');
  for (const n of [10, 50, 100]) {
    const repeated = Array.from({ length: n }, () => pair('continue')).flat();
    const history = rebuild([...pair('A'), ...pair('B'), ...pair('A'), ...repeated]);
    const fold = `[history compress · ${2*n} earlier turns folded]\n` +
      ('- user: example\n- assistant: ' + 'w'.repeat(300) + '\n').repeat(n-1) + '- user: UPDATED_LIMIT\n- assistant: noted';
    const folded = rebuild([{ role: 'user', content: fold }, ...repeated.slice(-8)]);
    const excerpt = folded[0];

    assert.deepEqual(history.slice(0, 4).map(m => m.content), ['A', 'B', 'A', 'continue'], `decision reversal after ${n}`);
    assert.equal(excerpt.role, 'user');
    assert.ok(excerpt.content.length <= 2000);
    assert.match(excerpt.content, /UPDATED_LIMIT/);
    assert.equal(folded.at(-1).content, 'NOW');
    assert.deepEqual(rebuild(folded.slice(0, -1))[0], excerpt);
  }
  const { applyHistoryContextCompress } = await import('../core/dist/chat/history-budget.js');
  const compressed = applyHistoryContextCompress(Array.from({ length: 40 }, (_, i) => [
    { role: 'user', content: `limit-${i}` }, { role: 'assistant', content: 'q'.repeat(1400) },
  ]).flat(), {});
  assert.ok(compressed[0].content.length > 2000);
  const latestFolded = compressed[0].content.match(/limit-\d+/g).at(-1);
  assert.ok(rebuild(compressed)[0].content.includes(latestFolded));
  console.log('verify-context-assembler: ok');
} finally {
  rmSync(root, { recursive: true, force: true });
}
