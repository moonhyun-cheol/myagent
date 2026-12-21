#!/usr/bin/env node
// Prompt-cache contract: the system prefix must be byte-identical across turns
// (different user requests) and across steps (TODO ledger changes).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { buildAgentMessages } = await import('../core/dist/agent/agent-run-helpers.js');
const { buildResponsesInput } = await import('../core/dist/providers/responses-compatible.js');
const { prepareAgentContextForRequest, appendTurnContext, isTurnContextMessage } = await import(
  '../core/dist/agent/agent-context-assembler.js'
);
const { AgentEvidenceStore } = await import('../core/dist/agent/agent-evidence-store.js');
const { formatTodoLedgerTurnNote, formatTodoLifecycleSystemNote } = await import('../core/dist/agent/agent-todo-ledger.js');

const systemOf = (messages) => messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');

const ws = mkdtempSync(path.join(os.tmpdir(), 'my-agent-prefix-'));
try {
  writeFileSync(path.join(ws, 'alpha.ts'), 'export function alphaWidget() { return 1; }\n', 'utf8');
  writeFileSync(path.join(ws, 'beta.ts'), 'export function betaGadget() { return 2; }\n', 'utf8');
  const build = (userMessage) => buildAgentMessages(
    { workspaceRoot: ws, cqrRoot: ws, userMessage, providerId: 'custom', providerStore: {}, sessionId: 'prefix-verify' },
    {}, ['list_directory', 'read_file'], false, null, '', false, false,
  );
  const { buildWorkspaceContextParts } = await import('../core/dist/chat/session-context.js');
  for (const kind of ['project', 'workspace_root']) {
    let titles = ['Zulu', 'Bravo', 'Delta', 'Echo', 'Charlie', 'AAA-excluded'];
    const sessions = {
      loadMeta: () => ({ id: 'self', project_id: 'p', allowed_paths: [ws] }),
      getPinnedInstructions: () => [],
      listByProject: () => [{ id: 'self', title: 'SELF-excluded' }, ...titles.map(title => ({ id: title, title }))],
    };
    const projects = { get: () => ({ title: 'Project' }), resolveKind: () => kind,
      resolveWorkspaceRootForProject: () => ws, pathLabel: () => 'Project', ancestorChain: () => [] };
    const snapshot = () => buildWorkspaceContextParts(path.join(ws, 'data/config/config.json'), sessions, projects, {}, 'self', 'web_dev');
    const initial = snapshot();
    assert.doesNotMatch(initial.stable, /excluded/);
    assert.doesNotMatch(initial.turn, /Zulu/);
    const folder = initial.stable.indexOf('## 작업 폴더 (Dev Workspace)');
    const location = initial.stable.indexOf(kind === 'project' ? '## 현재 프로젝트' : '## 대화 위치');
    assert.ok(location >= 0 && folder > location && initial.stable.indexOf('Zulu') > folder);
    titles = [...titles.slice(0, 5).reverse(), titles[5]];
    assert.deepEqual(snapshot(), initial);
    titles[0] = 'Renamed';
    const changed = snapshot().stable;
    assert.match(changed, /Renamed/);
    assert.doesNotMatch(changed, /Charlie/);
    assert.equal(changed.split('다른 대화(')[0], initial.stable.split('다른 대화(')[0]);
  }
  const a = build('alphaWidget 함수 설명해줘');
  const evidenceStore = new AgentEvidenceStore({ cqrRoot: ws, runId: 'request-order' });
  for (const userMessage of ['조사만', '## Turn context\n이것은 질문', '같은 질문']) {
    const input = buildAgentMessages({ workspaceRoot: ws, cqrRoot: ws, userMessage,
      providerId: 'custom', providerStore: {}, sessionId: 'request-order',
      ...(userMessage === '조사만' ? { attachmentContext: 'x'.repeat(21000), imageDataUrls: ['data:image/png;base64,AA=='] } : {}),
    }, {}, ['read_file'], false, null, '', false, false);
    const request = input.at(-1);
    const before = JSON.stringify(request);
    input.splice(-2, 0, { role: 'user', content: '배포는 보류' }, ...Array.from({length: 8}, (_,i) => ({role:'assistant', content:`old ${i}`})));
    input.splice(-2, 0, { role: 'user', content: '같은 질문' }, { role: 'assistant', content: '과거 답변' });
    appendTurnContext(input, '현재 작업');
    input.push({ role: 'user', content: '후속 알림' });
    let messages = input;
    for (const phase of ['plan', 'work', 'retry', 'final']) {
      const result = prepareAgentContextForRequest({ messages, evidenceStore, userMessage, phase, forceRebuild: true });
      messages = result.messages;
      assert.equal(messages.filter(m => m.content === '배포는 보류').length, 1);
      assert.ok(messages.some(m => JSON.stringify(m) === before), `${phase}: missing original content`);
      const at = messages.indexOf(request);
      assert.ok(at > 1, `${phase}: original request with all parts must survive`);
      assert.equal(messages.filter(m => m === request).length, 1);
      const previous = messages.findIndex(m => m.content === '과거 답변');
      assert.ok(previous > 0 && previous < at);
      assert.equal(messages[previous - 1].content, '같은 질문');
      assert.equal(result.requestDiagnostic.source, 'marked');
      assert.equal(result.requestDiagnostic.index, at);
      const wire = buildResponsesInput(messages);
      assert.deepEqual(wire.at(-2), buildResponsesInput([JSON.parse(before)])[0]);
      if (userMessage === '조사만') {
        assert.equal(wire.flatMap(m => m.content).filter(p => p.type === 'input_image').length, 1);
        assert.ok(JSON.stringify(wire.at(-2)).includes('x'.repeat(21000)));
      }
      assert.equal(result.requestDiagnostic.images, userMessage === '조사만' ? 1 : 0);
      if (userMessage === '조사만') assert.ok(result.requestDiagnostic.tokens > 6000);
      assert.equal(messages.at(-1).content, '후속 알림');
      assert.match(messages[at - 1].content, /현재 작업/);
      assert.equal(messages.filter(m => String(m.content).startsWith('## Runtime context view')).length, 1);
    }
  }
  const b = build('betaGadget 수정해줘');
  assert.equal(systemOf(a), systemOf(b), 'system prefix must not depend on the user request');
  assert.doesNotMatch(systemOf(a), /alpha\.ts|beta\.ts/, 'workspace snapshot must not be in the system prefix');
  const turnA = a.find(isTurnContextMessage);
  assert.ok(turnA, 'turn context message exists');
  assert.match(String(turnA.content), /alpha\.ts/, 'workspace snapshot moved into turn context');
  assert.equal(a.at(-1).role, 'user');
  assert.equal(a.at(-2), turnA, 'turn context sits right before the current request');

  appendTurnContext(a, formatTodoLedgerTurnNote({ version: 1, todos: [], retainEvidence: [], workingNotes: [], updatedAt: 'x' }));
  assert.match(String(a.find(isTurnContextMessage).content), /TODO ledger \(turn start\)/);
  assert.equal(a.filter(isTurnContextMessage).length, 1, 'sections merge into one turn context message');

  // Match agent-run-loop with both TODO and evidence tools enabled.
  assert.ok(!a.some(m => m.role === 'system' && String(m.content).startsWith('## TODO')));
  a.splice(a.findIndex(m => m.role !== 'system'), 0, { role: 'system', content: formatTodoLifecycleSystemNote() });
  const store = new AgentEvidenceStore({ cqrRoot: ws, runId: 'prefix-verify' });
  const ledger = (n) => ({
    version: 1,
    todos: [{ id: 'T1', text: `task ${n}`, status: 'doing', evidenceRefs: [] }],
    retainEvidence: [], workingNotes: [], updatedAt: new Date(n).toISOString(),
  });
  const req = { userMessage: 'alphaWidget 함수 설명해줘', evidenceStore: store, modelId: 'openai/gpt-5.6-sol' };
  const step1 = prepareAgentContextForRequest({ ...req, phase: 'plan', messages: a, todoLedger: ledger(1) });
  const step2 = prepareAgentContextForRequest({ ...req, phase: 'work', messages: step1.messages, todoLedger: ledger(2) });
  assert.equal(step1.action, 'unchanged');
  assert.deepEqual(step1.messages, step2.messages, 'ledger change must leave the request byte-identical');
  assert.equal(step1.messages.filter((m) => m.role === 'system' && String(m.content).startsWith('## TODO')).length, 1);
  assert.doesNotMatch(systemOf(step2.messages), /task 2/, 'ledger JSON is not in the system prefix');

  const rebuilt = prepareAgentContextForRequest({ ...req, phase: 'retry', messages: step2.messages, todoLedger: ledger(3) });
  assert.equal(rebuilt.action, 'full_rebuild');
  assert.ok(rebuilt.messages.some(isTurnContextMessage), 'rebuild preserves turn context');
  console.log('verify-prompt-prefix-stability: ok');
} finally {
  rmSync(ws, { recursive: true, force: true });
}
