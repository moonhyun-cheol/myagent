import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginEffect, pendingNote, reconcileEffect } from '../core/dist/agent/pending-effect.js';
import { AgentEvidenceStore } from '../core/dist/agent/agent-evidence-store.js';
import { prepareAgentContextForRequest } from '../core/dist/agent/agent-context-assembler.js';
import { executionStatus, classifyAgentToolOutcome } from '../core/dist/agent/agent-tool-result.js';
import { executeAgentTool } from '../core/dist/agent/agent-tool-execute.js';
import { runTerminalCommand, runTerminalCommandAsync, formatRunTerminalOutput } from '../core/dist/agent/run-terminal.js';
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
  const base = join(root,'data','agent-pending');
  const folder = join(base,readdirSync(base)[0]);
  const stored = readFileSync(join(folder,readdirSync(folder)[0]),'utf8');
  assert(!stored.includes(payload.path) && !stored.includes(payload.content));
  assert.match(note,/OUTCOME_UNKNOWN/);
  assert(!note.includes(payload.content));
  assert.equal(pendingNote({...scope,sessionId:'unrelated'}),'');
  assert.match(beginEffect(scope,'write_file',{content:payload.content,path:payload.path}).blocked,/NOT_EXECUTED/);
  assert.equal(beginEffect(scope,'read_file',{path:payload.path}),undefined);
  const store = new AgentEvidenceStore(scope);
  let messages = [{role:'system',content:'test'},{role:'user',content:'check'}];
  function assemble(phase) {
    messages = prepareAgentContextForRequest({messages,phase,userMessage:'check',pendingEffects:pendingNote(scope),evidenceStore:store}).messages;
    return JSON.stringify(messages);
  }
  assert.match(assemble('work'), /OUTCOME_UNKNOWN/);
  assert.equal(assemble('retry').split('OUTCOME_UNKNOWN').length,2);
  const args = {action:'reconcile',pending_id:JSON.parse(note.match(/\{.*?\}/)[0]).id,reason:'read back',proofs:['invented']};
  assert.match(reconcileEffect(scope,store,args),/^ERROR/);
  const record = ok => store.record({tool:'read_file',args:{path:payload.path},ok,output:readFileSync(join(root,payload.path),'utf8')});
  args.proofs=[record(false).evidenceId];
  assert.match(reconcileEffect(scope,store,args),/^ERROR/);
  for (const [tool,path] of [['read_file','other.txt'],['list_directory','other'],['git_status','.']]) {
    args.proofs=[store.record({tool,args:{path},ok:true,output:'ok'}).evidenceId];
    assert.match(reconcileEffect(scope,store,args),/^ERROR/);
  }
  args.proofs=[record(true).evidenceId];
  const result = await executeAgentTool(root,{id:'check',type:'function',function:{name:'active_task',arguments:JSON.stringify(args)}},{},{...scope,evidenceStore:store});
  assert.equal(JSON.parse(result.output).reconciled,args.pending_id);
  assert.equal(pendingNote(scope),'');
  assert.doesNotMatch(assemble('final'),/OUTCOME_UNKNOWN|Pending executions:/);
  const many = {...scope,sessionId:'many'};
  for (let i=0;i<10;i++) {
    beginEffect(many,'run_terminal',{command:String(i)}).finish(false,'');
  }
  const manyFolder = join(base,readdirSync(base).find(name=>join(base,name)!==folder));
  const ids = readdirSync(manyFolder).map((name,i)=>{
    const file = join(manyFolder,name);
    const entry = JSON.parse(readFileSync(file,'utf8'));
    entry.at = new Date(i*1000).toISOString();
    writeFileSync(file,JSON.stringify(entry));
    return entry.id;
  });
  const latest = pendingNote(many);
  assert.match(latest,/total=10 omitted=2 unreadable=0/);
  assert.deepEqual([...latest.matchAll(/\{.*?\}/g)].map(m=>JSON.parse(m[0]).id),ids.slice(-8).reverse());
  assert.match(beginEffect(many,'run_terminal',{command:'0'}).blocked,/NOT_EXECUTED/);
  writeFileSync(join(manyFolder,'0'.repeat(64)+'.json'),'{');
  assert.match(pendingNote(many),/total=11 omitted=3 unreadable=1/);
  const deletion = beginEffect(scope,'delete_file',{path:'gone.txt'}).finish(false,'');
  args.pending_id=JSON.parse(deletion.match(/\{.*?\}/)[0]).id;
  await new Promise(resolve=>setTimeout(resolve,20));
  args.proofs=[store.record({tool:'list_directory',args:{path:root},ok:true,output:'sample.txt'}).evidenceId];
  assert.equal(JSON.parse(reconcileEffect(scope,store,args)).reconciled,args.pending_id);
  for (const tool of ['write_file','git_commit','run_terminal','mcp_call']) {
    assert.equal(beginEffect(scope,tool,{}).finish(true,'{"ok":true}'),'');
    assert.equal(beginEffect(scope,tool,{}).finish(true,'{"ok":false,"exit_code":1}'),'');
  }
  const command = 'Get-Item ../sample.txt';
  for (const run of [runTerminalCommand, runTerminalCommandAsync]) {
    const effect = beginEffect(scope,'run_terminal',{command});
    const out = formatRunTerminalOutput(await run(root, command));
    assert.match(out,/parent directories/);
    assert.equal(executionStatus('run_terminal',out),'not_executed');
    assert.equal(classifyAgentToolOutcome('run_terminal',out),'call_failed');
    assert.equal(effect.finish(true,out),'');
    assert.equal(executionStatus('run_terminal',JSON.stringify({...JSON.parse(out),cancelled:true})),'unknown');
    assert.equal(executionStatus('run_tests',out),'unknown');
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
