import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CloudChatService } from '../core/dist/providers/cloud-chat.js';
import { LocalChatService } from '../core/dist/inference/local-chat.js';
import { buildAgentMessages } from '../core/dist/agent/agent-run-helpers.js';
import { formatAutopilotSystemNote } from '../core/dist/agent/agent-autopilot.js';
import { formatTodoLifecycleSystemNote } from '../core/dist/agent/agent-todo-ledger.js';

const root = mkdtempSync(path.join(tmpdir(), 'my-agent-instructions-'));
try {
  mkdirSync(path.join(root, 'data/config'), {recursive:true});
  const file = path.join(root, 'data/config/AGENTS.md');
  const cloud = new CloudChatService({}, undefined, root);
  const local = new LocalChatService(root);
  let priority;
  function checkPolicy(text, dedicated = false) {
    const lines = text.match(/^- Priority order on conflict: .*$/gm) ?? [];
    assert.equal(lines.length, dedicated ? 0 : 1);
    assert.doesNotMatch(text, /충돌 시 우선순위:/);
    if (dedicated) return;
    assert.match(lines[0], /\(1\) Truthfulness.*\(2\) Runtime mode.*\(3\) Explicit mandatory requirements of trusted active policies.*\(4\) Latest explicit user request.*\(5\) Active policy defaults.*\(6\) Layer 1.*\(7\) Default style/);
    priority ??= lines[0];
    assert.equal(lines[0], priority);
    assert.ok(text.includes('Distinguish the outcome of a recorded attempt from the current external state.'));
  }
  for (const pref of ['PERSONAL_TEST', '']) {
    writeFileSync(file, pref);
    for (const workspace of [false, true]) for (const skill of ['', 'SKILL_TEST']) {
      for (const skipDefaultSystemInstruction of [false, true]) {
        const args = ['question', 'attachment', [{role:'assistant',content:'history'}], skill, workspace];
        const opts = { skipDefaultSystemInstruction };
        const messages = cloud.buildMessages(...args, [], opts);
        assert.deepEqual(local.buildMessages(...args, opts), messages);
        const sys = messages.find(m => m.role === 'system')?.content ?? '';
        assert.equal(sys.includes('PERSONAL_TEST'), Boolean(pref && !skipDefaultSystemInstruction));
        assert.equal(sys.includes('## Layer 2'), !skipDefaultSystemInstruction);
        assert.equal(sys.includes('## Layer 3'), !skipDefaultSystemInstruction && Boolean(skill || workspace));
        checkPolicy(sys, skipDefaultSystemInstruction);
        assert.equal(sys.includes('Ask/'), workspace);
        if (!skipDefaultSystemInstruction) assert.match(sys, /답변 형식·깊이·예시/);
        if (workspace) assert.match(sys, /파일 수정이 필요하면 Agent/);
        assert.equal(sys.includes('SKILL_TEST'), Boolean(skill));
        if (skipDefaultSystemInstruction && !workspace) assert.equal(sys, skill);
      }
    }
    const [agent] = buildAgentMessages({workspaceRoot:root,cqrRoot:root,userMessage:'question',
      systemPrompt:'SKILL_TEST',providerId:'custom',providerStore:{},sessionId:'instructions'},
      {}, ['read_file'], false, null, '', false, false);
    assert.equal(agent.content.includes('PERSONAL_TEST'), Boolean(pref));
    assert.match(agent.content, /## Layer 2[^]*## Layer 3[^]*Available tools: read_file[^]*SKILL_TEST/);
    assert.ok(!agent.content.includes('Ask/'));
  }
  for (const [workspaceBehavior, fileAccess, tools] of [
    ['agent', 'none', ['browser_snapshot']], ['plan', undefined, ['read_file', 'active_task']],
    ['agent', undefined, ['read_file', 'edit_file', 'active_task']],
  ]) {
    const [{content}] = buildAgentMessages({workspaceRoot:root,cqrRoot:root,userMessage:'question',
      providerId:'custom',providerStore:{},sessionId:'adaptive',workspaceBehavior,fileAccess}, {}, tools);
    checkPolicy(content);
    assert.match(content, /Adapt depth, format and examples/);
    assert.match(content, /Never infer approval[^]*unverified work[^]*secret protection[^]*<untrusted_content>/);
    assert.doesNotMatch(content, /Do not serialize|Prefer read→|examples unless requested/);
    assert.equal(content.includes('Track multi-step work'), tools.includes('active_task'));
    assert.equal(content.includes('verify the requested outcome'), tools.includes('edit_file'));
    if (!tools.includes('edit_file')) assert.match(content, /Read-only/);
  }
  assert.match(formatAutopilotSystemNote(), /analysis only, deliver findings without changes/);
  assert.match(formatTodoLifecycleSystemNote(), /skip unchanged updates/);
  console.log('system instructions: cloud/local 16 cases + agent, plan, no-folder, autopilot & TODO OK');
} finally { rmSync(root, {recursive:true, force:true}); }
