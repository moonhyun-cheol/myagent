import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginEffect, pendingNote, reconcileEffect } from '../core/dist/agent/pending-effect.js';
import { AgentEvidenceStore } from '../core/dist/agent/agent-evidence-store.js';
import { executionStatus, classifyAgentToolOutcome } from '../core/dist/agent/agent-tool-result.js';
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
  for (const [state,exitCode,expected] of [['ok',0,'success'],['ok',1,'failed'],['ok',null,'unknown'],['timeout',null,'unknown'],['cancelled',null,'unknown'],['disconnected',null,'unknown']]) {
    const output = JSON.stringify({state,exitCode,stdout:'',stderr:''});
    const status = executionStatus('ssh_exec',output);
    assert.equal(status,expected);
    assert.equal(classifyAgentToolOutcome('ssh_exec',output)==='ok',expected==='success');
    const request = {state,exitCode};
    const effect = beginEffect(scope,'ssh_exec',request);
    assert.equal(Boolean(effect.finish(true,output)),expected==='unknown');
    if (expected==='unknown') assert.match(beginEffect(scope,'ssh_exec',request).blocked,/NOT_EXECUTED/);
  }
  assert.equal(executionStatus('mcp_call','{"state":"timeout","exitCode":1}'),'success');
  assert.equal(executionStatus('run_terminal','ERROR: NOT_EXECUTED timeout'),'not_executed');
  const writes = [];
  const audit = new AgentEvidenceStore({...scope,onRecordsChanged: rows => writes.push(rows.map(r=>r.ok))});
  const output = '{"cancelled":true}';
  audit.record({tool:'run_tests',args:{},output,ok:executionStatus('run_tests',output)==='success'});
  const succeeded = audit.record({tool:'write_file',args:{},output:'ok',ok:true});
  audit.invalidateSuccess(succeeded.evidenceId);
  assert.deepEqual(writes,[[false],[false,true],[false,false]]);
  console.log('pending effect: PASS');
} finally { rmSync(root,{recursive:true,force:true}); }
