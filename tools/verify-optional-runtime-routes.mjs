// Offline integration: run only stub bootstrap scripts under a temporary product root.
import {handleSetupRoutes} from '../core/dist/routes/setup-routes.js';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const root=mkdtempSync(path.join(tmpdir(),'feature-test-'));
function put(file,value){const dest=path.join(root,file);mkdirSync(path.dirname(dest),{recursive:true});writeFileSync(dest,value);}
const catalog='core/config/defaults/optional-runtimes.json';
put(catalog,readFileSync(catalog));
put('data/config/optional-runtimes.json','\uFEFF'+JSON.stringify({selected:['ast_grep']}));
put('tools/bootstrap-ffmpeg-if-needed.ps1',`param([string]$Root)
Start-Sleep -Milliseconds 350
New-Item -ItemType File -Force -Path (Join-Path $Root 'runtime/ffmpeg/ffmpeg.exe')
exit 0`);
put('tools/bootstrap-repomix-if-needed.ps1','param([string]$Root)\nexit 0');
put('tools/bootstrap-ast-grep-if-needed.ps1','param([string]$Root)\nWrite-Host "RUNTIME_PREREQ_MISSING:npm: bundled npm-cli.js missing"\nexit 1');
const server=createServer((req,res)=>handleSetupRoutes({req,res,method:req.method,url:new URL(req.url,'http://localhost'),ctx:{cqrRoot:root}}));
await new Promise(done=>server.listen(0,'127.0.0.1',done));
try {
 const base=`http://127.0.0.1:${server.address().port}/setup/optional-runtimes`;
 const request=(ids,confirmed=true)=>fetch(base+'/install',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids,confirmed})});
 const status=()=>fetch(base).then(r=>r.json());
 assert.deepEqual((await status()).selection.selected,['ast_grep']);
 assert.equal((await request(['ffmpeg'],false)).status,400);
 assert.equal((await request(['oss_sidecars'])).status,400);
 const first=request(['ffmpeg','repomix']);
 await new Promise(done=>setTimeout(done,120));
 assert.equal((await request(['ffmpeg'])).status,409);
 const partial=await (await first).json();assert.equal(partial.ok,false);assert.deepEqual(partial.installed,['ffmpeg']);
 assert.deepEqual((await status()).selection.selected,['ast_grep','ffmpeg']);
 assert.equal((await (await request(['ffmpeg'])).json()).ok,true);
 // A failing first item must not stop later items, and the real cause must reach the user.
 const mixed=await (await request(['ast_grep','ffmpeg'])).json();
 assert.equal(mixed.ok,false);assert.deepEqual(mixed.installed,['ffmpeg']);
 assert.equal(mixed.failed.length,1);assert.equal(mixed.failed[0].id,'ast_grep');
 assert.match(mixed.failed[0].reason,/npm/);assert.match(mixed.log,/1개 항목/);assert.doesNotMatch(mixed.log,/인터넷 연결과 설치 권한/);
 assert.match(readFileSync(path.join(root,'logs/optional-runtime-install.log'),'utf8'),/ast_grep exit 1/);
 assert.equal((await status()).optionals.find(o=>o.id==='playwright').installed,false);
 console.log('optional runtime routes: PASS (consent, allowlist, lock, missing marker, partial persistence, success, continue-after-failure, real cause)');
} finally {server.close();rmSync(root,{recursive:true,force:true});}
