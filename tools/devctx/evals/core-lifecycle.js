// Memory-first soak test, with no external service or real user data.
// 100 tickets, five worktrees, five passes through every ticket.
// Each pass opens five new actual stdio MCP servers. 500 logical ticket sessions.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { scopedDatabase } from '../src/core/shared-scope.js';
import { repository } from '../src/core/repository.js';

// Never inherit user overrides that could point a test at a real database.
for(const key of Object.keys(process.env))if(key.startsWith('DEVCTX_'))delete process.env[key];
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-lifecycle-'));
const root=path.join(temp,'repo'), home=path.join(temp,'home');
process.env.DEVCTX_SHARED_DB_PATH=path.join(home,'shared.sqlite');
process.env.DEVCTX_CATALOG_DIR=path.join(home,'catalog');
const script=fileURLToPath(new URL('../scripts/devctx-server.js',import.meta.url));
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
const n=100, windows=5;
const expected=Array.from({length:n},(_,i)=>({ticket:'SOAK-'+(1000+i),file:'rules/rule-'+i+'.js',symbol:'rule'+i,key:'trap-rule-'+i}));
let sessions=0,starts=0,resumptions=0,servers=0,testsRun=0,historyChecks=0,staleChecks=0,avoidChecks=0;
const connect=async cwd=>{
  const client=new Client({name:'lifecycle',version:'1'});
  const transport=new StdioClientTransport({command:process.execPath,args:[script],cwd,
    env:{...process.env,HOME:home,DEVCTX_PROJECT_ROOT:cwd,DEVCTX_GLOBAL_MEMORY:'false'},stderr:'pipe'});
  transport.stderr?.resume();
  await client.connect(transport);servers++;
  return client;
};
const call=async(client,name,args,expectError=false)=>{
  const reply=await client.callTool({name,arguments:args},undefined,{timeout:60000});
  const result=JSON.parse(reply.content[0].text);
  assert.equal(!!reply.isError,expectError,JSON.stringify({name,args,result}));
  return result;
};
try {
  fs.mkdirSync(root);fs.mkdirSync(home);fs.mkdirSync(path.join(root,'rules'));
  git(root,'init');git(root,'symbolic-ref','HEAD','refs/heads/main');git(root,'config','user.name','Soak');git(root,'config','user.email','soak@example.invalid');
  for(const [i,t] of expected.entries())fs.writeFileSync(path.join(root,t.file),`export const ${t.symbol} = ${i};\n`);
  fs.writeFileSync(path.join(root,'package.json'),'{"type":"module","private":true}\n');
  fs.writeFileSync(path.join(root,'smoke.test.js'),"import test from 'node:test'; import assert from 'node:assert/strict'; import {rule0} from './rules/rule-0.js'; test('rule loads',()=>assert.equal(rule0,0));\n");
  fs.writeFileSync(path.join(root,'.gitignore'),'.devctx/\n');
  git(root,'add','.');git(root,'commit','-m','Initial fixtures');
  const roots=[root];
  for(let i=1;i<windows;i++){const cwd=path.join(temp,'worktree-'+i);git(root,'worktree','add','-b','worktree-slot_'+i,cwd);roots.push(cwd);}

  for(let phase=0;phase<5;phase++) {
    // All five actual worktrees share the Git common directory.
    if(phase===2)for(const cwd of roots)for(let i=0;i<n;i+=10) {
      if(i===0)continue; // keep the smoke test deterministic
      fs.appendFileSync(path.join(cwd,expected[i].file),'// changed since observation\n');
    }
    if(phase===3)for(const cwd of roots) {
      fs.renameSync(path.join(cwd,expected[1].file),path.join(cwd,'rules/renamed.js'));
      fs.rmSync(path.join(cwd,expected[2].file));
    }
    if(phase===4) {
      // Aging is a simulation, not elapsed wall time.
      const repo=repository(root),raw=new DatabaseSync(repo.sharedFile),db=scopedDatabase(raw,repo);
      db.exec("UPDATE memory SET created='2020-01-01',updated='2020-01-01'; UPDATE tasks SET created='2020-01-01',updated='2020-01-01'");
      raw.close();
    }
    const clients=await Promise.all(roots.map(connect));
    try {
      await Promise.all(clients.map(async(client,window)=>{
        const cwd=roots[window];
        for(let i=0;i<n;i++) {
          if((i+phase)%windows!==window)continue;
          const item=expected[i], task=(args,error=false)=>call(client,'smart_task',args,error), memory=args=>call(client,'smart_memory',args);
          const resumed=await task({action:'start',repository:cwd,goal:phase%2?`Continuar con ${item.ticket}`:`Continue ${item.ticket}`});
          sessions++;if(resumed.resumed)resumptions++;else starts++;
          const current=resumed.task;
          if(phase===0){
            assert.equal(resumed.resumed,false);item.id=current.taskId;
            const saved=await task({action:'save',taskId:item.id,expectedRevision:current.revision,update:{
              nextStep:'step-0-'+i,questions:['Confirm business rule '+i],lessons:[{
                key:item.key,text:'Avoid unsafe caching fallback for discount '+i,outcome:'failed',evidence:'Fixture failure case '+i,files:[item.file],symbols:[item.symbol]
              }]
            }});item.revision=saved.task.revision;
            continue;
          }
          assert.equal(resumed.resumed,true);assert.equal(current.taskId,item.id);
          assert.equal(current.nextStep,'step-'+(phase-1)+'-'+i);
          assert.equal(current.questionCount,phase===1?1:0);
          const recalled=await memory({action:'search',symbols:[item.symbol]});
          assert.equal(recalled.total,1);assert.equal(recalled.entries[0].key,item.key);
          const entry=recalled.entries[0];
          if(phase<3){assert.equal(entry.recommendation,'avoid');avoidChecks++;}
          if(phase===2&&i>0&&i%10===0){assert.equal(entry.freshness,'needs_review');staleChecks++;}
          if(phase===3&&(i===1||i===2)){assert.equal(entry.freshness,'needs_review');staleChecks++;}
          if(phase===1){
            // Real test in the selected worktree. Only one smoke test is claimed.
            const output=execFileSync(process.execPath,['--test','smoke.test.js'],{cwd,encoding:'utf8'});
            testsRun++;
            const proof=await task({action:'record_test',taskId:item.id,test:{command:'node --test smoke.test.js',exitCode:0,output}});
            assert.equal(proof.evidence.status,'passed');assert.equal(proof.evidence.verification,'declared_not_observed');
          }
          if(phase===2) {
            assert.equal(resumed.recentEvidence[0].status,'passed');
            await task({action:'save',taskId:item.id,expectedRevision:current.revision-1,update:{nextStep:'wrong'}},true);
          }
          if(phase===3) {
            await memory({action:'save',key:item.key,expectedRevision:entry.revision,
              text:'Use explicit validation for discount '+i,outcome:'worked',evidence:'Reviewed replacement example '+i,files:[item.file],symbols:[item.symbol]});
          }
          if(phase===4) {
            const detail=await memory({action:'get',key:item.key});
            assert.equal(detail.entry.revision,2);assert.equal(detail.history[0].outcome,'failed');historyChecks++;
            assert.equal(detail.entry.text,'Use explicit validation for discount '+i);
            if(i===1||i===2)assert.equal(detail.entry.recommendation,'recheck');
            else assert.equal(detail.entry.recommendation,'candidate');
          }
          const saved=await task({action:'save',taskId:item.id,expectedRevision:current.revision,update:{nextStep:'step-'+phase+'-'+i,questions:[],status:'open'}});
          if(phase===2&&i%5===0)await task({action:'reset',taskId:item.id,expectedRevision:saved.task.revision});
        }
      }));
    }finally{await Promise.all(clients.map(client=>client.close()));}
    console.log(JSON.stringify({phase:phase+1,sessions,starts,resumptions,servers,testsRun,historyChecks,staleChecks,avoidChecks}));
  }
  const repo=repository(root),raw=new DatabaseSync(repo.sharedFile,{readOnly:true}),db=scopedDatabase(raw,repo);
  try{
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    for(const table of ['tasks','memory','evidence','revisions'])assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,n);
  }finally{raw.close();}
  assert.equal(starts,n);assert.equal(resumptions,n*4);
  console.log(JSON.stringify({result:'PASS',tickets:n,worktrees:windows,sessions,starts,resumptions,servers,testsRun,historyChecks,staleChecks,avoidChecks,integrity:'ok'}));
}finally{fs.rmSync(temp,{recursive:true,force:true});}
