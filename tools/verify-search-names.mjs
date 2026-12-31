import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeAgentTool } from '../core/dist/agent/agent-tool-execute.js';
import { searchWorkspaceNames } from '../core/dist/agent/workspace-search.js';

const root = mkdtempSync(join(tmpdir(), 'name-search-'));
const search = async args => JSON.parse((await executeAgentTool(root, {
  id:'test', type:'function', function:{name:'search_files', arguments:JSON.stringify({query:'TXP802', ...args})},
})).output);
try {
  mkdirSync(join(root, 'orders', 'txp802-blue'), {recursive:true});
  writeFileSync(join(root, 'memo.txt'), 'TXP802');
  writeFileSync(join(root, 'orders', 'TXP802.csv'), 'no match');
  const folders = await search({target:'folder_name'});
  assert.deepEqual(folders.hits, [join('orders','txp802-blue')]);
  assert.equal(folders.partial, false);
  assert.deepEqual((await search({target:'file_name',path:'orders'})).hits, [join('orders','TXP802.csv')]);
  assert.equal((await search({target:'file_name',regex:true})).ok,false);
  assert.match(JSON.stringify(await search({})), /memo.txt/);
  mkdirSync(join(root,'.hidden'));
  assert.equal((await search({target:'folder_name'})).partial,true);
  for(let i=0;i<51;i++) mkdirSync(join(root, `TXP802-${i}`));
  const limited = await search({target:'folder_name'});
  assert.equal(limited.stop,'hit_limit');
  assert.equal(limited.hits.length,50);
  await assert.rejects(searchWorkspaceNames(root,'.','x','file_name',AbortSignal.abort()),{code:'SEARCH_ABORTED'});
  console.log('PASS name search');
} finally { rmSync(root,{recursive:true,force:true}); }
