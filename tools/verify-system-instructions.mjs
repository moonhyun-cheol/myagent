import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CloudChatService } from '../core/dist/providers/cloud-chat.js';
import { LocalChatService } from '../core/dist/inference/local-chat.js';
import { buildAgentMessages } from '../core/dist/agent/agent-run-helpers.js';

const root = mkdtempSync(path.join(tmpdir(), 'my-agent-instructions-'));
try {
  mkdirSync(path.join(root, 'data/config'), {recursive:true});
  const file = path.join(root, 'data/config/AGENTS.md');
  const cloud = new CloudChatService({}, undefined, root);
  const local = new LocalChatService(root);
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
        assert.equal(sys.includes('Ask/'), workspace);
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
  console.log('system instructions: cloud/local 16 cases + agent OK');
} finally { rmSync(root, {recursive:true, force:true}); }