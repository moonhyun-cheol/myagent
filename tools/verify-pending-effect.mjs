import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginEffect, pendingNote, reconcileEffect } from '../core/dist/agent/pending-effect.js';
import { AgentEvidenceStore } from '../core/dist/agent/agent-evidence-store.js';
import { executeAgentTool } from '../core/dist/agent/agent-tool-execute.js';
const child = process.argv[2] === '--interrupt';
const root = child ? process.argv[3] : mkdtempSync(join(tmpdir(),'pending-effect-'));
const scope = { cqrRoot:root, workspaceRoot:root, sessionId:'sample' };
const payload = { path:'sample.txt', content:'not-for-journal' };
if (child) {
  beginEffect(scope,'write_file',payload);
  writeFileSync(join(root,payload.path),payload.content);
  process.exit(17);
}
try {
  const interrupted = spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--interrupt',root]);
  assert.equal(interrupted.status,17,interrupted.stderr?.toString());
  const note = pendingNote(scope);
  assert.match(note,/OUTCOME_UNKNOWN/);
  assert(!note.includes(payload.content));
  assert.equal(pendingNote({...scope,sessionId:'unrelated'}),'');
  assert.match(beginEffect(scope,'write_file',{content:payload.content,path:payload.path}).blocked,/NOT_EXECUTED/);
  assert.equal(beginEffect(scope,'read_file',{path:payload.path}),undefined);
  const store = new AgentEvidenceStore(scope);
  const args = {action:'reconcile',pending_id:JSON.parse(note.match(/\{.*?\}/)[0]).id,reason:'read back',proofs:['invented']};
  assert.match(reconcileEffect(scope,store,args),/^ERROR/);
  const record = ok => store.record({tool:'read_file',args:{path:payload.path},ok,output:readFileSync(join(root,payload.path),'utf8')});
  args.proofs=[record(false).evidenceId];
  assert.match(reconcileEffect(scope,store,args),/^ERROR/);
  args.proofs=[record(true).evidenceId];
  const result = await executeAgentTool(root,{id:'check',type:'function',function:{name:'active_task',arguments:JSON.stringify(args)}},{},{...scope,evidenceStore:store});
  assert.equal(JSON.parse(result.output).reconciled,args.pending_id);
  assert.equal(pendingNote(scope),'');
  for (const tool of ['write_file','git_commit','run_terminal','mcp_call']) {
    assert.equal(beginEffect(scope,tool,{}).finish(true,'{"ok":true}'),'');
    assert.equal(beginEffect(scope,tool,{}).finish(true,'{"ok":false,"exit_code":1}'),'');
  }
  assert.match(beginEffect(scope,'run_terminal',{}).finish(true,'{"ok":false,"exit_code":null}'),/UNKNOWN/);
  assert.match(beginEffect(scope,'git_commit',{}).finish(false,'{"ok":true}'),/UNKNOWN/);
  assert.match(beginEffect(scope,'run_tests',{}).finish(true,'{"cancelled":true}'),/UNKNOWN/);
  assert.match(beginEffect(scope,'git_commit',{}).blocked,/NOT_EXECUTED/);
  console.log('pending effect: PASS');
} finally { rmSync(root,{recursive:true,force:true}); }
