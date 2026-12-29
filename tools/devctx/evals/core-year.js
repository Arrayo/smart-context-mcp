// Accelerated year: 1,000 distinct tickets, ten logical sessions each.
// Five independently forked core clients per phase (real SQLite transactions,
// real Git worktrees); each phase additionally checks five real MCP sessions.
// No real project, external LLM, account, global memory or clock waiting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { scopedDatabase } from '../src/core/shared-scope.js';
import { repository } from '../src/core/repository.js';
import { taskOperation } from '../src/core/task.js';
import { memoryOperation } from '../src/core/memory.js';
import { handleHook } from '../src/core/hooks.js';

for(const key of Object.keys(process.env))if(key.startsWith('DEVCTX_'))delete process.env[key];
const script=fileURLToPath(import.meta.url),server=fileURLToPath(new URL('../scripts/devctx-server.js',import.meta.url));
const n=Number(process.env.YEAR_TICKETS||1000), windows=5, phases=10;
if(!Number.isInteger(n)||n<100||n>1000||n%100!==0)throw new Error('YEAR_TICKETS must be a multiple of 100 between 100 and 1000.');
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
const ticket=i=>'YEAR-'+(10000+i), id=i=>'year-task-'+i, symbol=i=>'discountRule'+i, file=i=>'rules/rule-'+i+'.js';
const renamed=i=>i%100===2, removed=i=>i%100===3, changed=i=>i%20===1;
const laterChanged=i=>i%20===4;
const currentFile=i=>renamed(i)?'rules/moved-'+i+'.js':file(i);
const key=(i,type)=>'year-'+i+'-'+type;
const note=(i,type,text,outcome,files=[file(i)])=>({key:key(i,type),text:text+' tenantcode'+i,outcome,evidence:'Synthetic lifecycle case '+i+' '+type,files,symbols:[symbol(i)]});
const initialNotes=i=>[
  note(i,'trap','Never retry payment after irreversible ledger commit','failed'),
  note(i,'rule','Validate discount rounding at currency boundary','worked'),
  note(i,'observation','Inspect pagination cursor metadata','unverified'),
];
const extraNotes=i=>[
  note(i,'fallback','Inspect empty cache fallback during refresh','partial',[currentFile(i)]),
  note(i,'mapping','Keep response serialization deterministic','worked',[currentFile(i)]),
];
const metrics=()=>({sessions:0,starts:0,resumptions:0,testsRun:0,historyChecks:0,staleChecks:0,avoidChecks:0,
  isolatedRecalls:0,lexicalChecks:0,revisionConflicts:0,aliases:0,invalidations:0,deletions:0,archives:0,hookChecks:0,latencies:[],rssMiB:0});
const quantiles=values=>{
  const sample=[...values].sort((a,b)=>a-b);
  return Object.fromEntries([['p50',.5],['p95',.95],['max',1]].map(([k,q])=>[k,Number(sample[Math.ceil(sample.length*q)-1].toFixed(2))]));
};
const runWorker=(cwd,phase,window)=>{
  const repo=repository(cwd),m=metrics();
  const task=args=>taskOperation(repo,args),memory=args=>memoryOperation(repo,args);
  for(let i=0;i<n;i++){
    if((i+phase)%windows!==window)continue;
    const began=performance.now(),taskId=id(i);
    try{
      const context={files:[phase>=2?currentFile(i):file(i)],symbols:[symbol(i)]};
      const resumed=task(phase===0?
        {action:'start',ticket:ticket(i),taskId,newTask:true,goal:'Resolve '+ticket(i),update:{...context,nextStep:'step-0-'+i,questions:['Confirm rule '+i],decisions:['Keep percentage boundary '+i],attempts:['Unsafe retry was rejected '+i],lessons:initialNotes(i)}}:
        {action:'start',goal:phase%2?'Continuar con '+ticket(i):'Continue '+ticket(i)});
      assert.equal(resumed.success,true);assert.equal(resumed.task.taskId,taskId);m.sessions++;
      if(phase===0){
        assert.equal(resumed.resumed,false);m.starts++;
        assert.equal(resumed.knowledgeChanges.length,3);
      }else{
        assert.equal(resumed.resumed,true);m.resumptions++;
        assert.equal(resumed.task.nextStep,'step-'+(phase-1)+'-'+i);
        assert.equal(resumed.task.questionCount,phase===1?1:0);
        if(phase===6&&i%10===0)assert.equal(resumed.task.status,'archived');
        const result=memory({action:'search',query:'discount rounding validation',symbols:[symbol(i)],limit:10});
        const expectedCount=phase<=4?3:phase<=6?5:i%20===0?4:5;
        assert.equal(result.total,expectedCount);
        assert.ok(result.entries.every(entry=>entry.symbols.includes(symbol(i))),'Unrelated lesson leaked into scoped result');
        m.isolatedRecalls++;
        const trap=result.entries.find(entry=>entry.key===key(i,'trap'));
        if(phase<=3){assert.equal(trap.recommendation,'avoid');m.avoidChecks++;}
        if(phase===1){
          assert.ok(resumed.resumeContext.memoryWarnings.some(entry=>entry.key===key(i,'trap')));
          if(i%10===0){
            const output=execFileSync(process.execPath,['--test','smoke.test.js'],{cwd,encoding:'utf8',env:{...process.env,YEAR_RULE_INDEX:String(i)}});
            const proof=task({action:'record_test',taskId,test:{command:'YEAR_RULE_INDEX='+i+' node --test smoke.test.js',exitCode:0,output}});
            assert.equal(proof.evidence.status,'passed');assert.equal(proof.evidence.verification,'declared_not_observed');m.testsRun++;
          }
        }
        if(phase===2){
          const known=result.entries.find(entry=>entry.key===key(i,'rule'));
          if(changed(i)||renamed(i)||removed(i)){assert.equal(known.freshness,'needs_review');m.staleChecks++;}
          if(i%10===0){assert.equal(resumed.recentEvidence[0].freshness,'different_branch');m.staleChecks++;}
          if(i%10===0){assert.throws(()=>task({action:'save',taskId,expectedRevision:resumed.task.revision-1,update:{nextStep:'wrong'}}),/revision conflict/i);m.revisionConflicts++;}
        }
        if(phase===3){
          const r=memory({action:'save',...note(i,'trap','Use idempotency key before charging ledger','worked',[currentFile(i)]),expectedRevision:trap.revision});
          assert.equal(r.revision,2);
        }
        if(phase===4&&i%10===0){
          const original=initialNotes(i)[1],alias=memory({action:'save',...original,key:key(i,'rule-alias')});
          assert.equal(alias.duplicateOf,original.key);m.aliases++;
        }
        if(phase===5&&i%4===0){
          const old=result.entries.find(entry=>entry.key===key(i,'observation'));
          assert.equal(memory({action:'invalidate',key:old.key,expectedRevision:old.revision,evidence:'Cursor protocol replaced'}).status,'invalidated');m.invalidations++;
        }
        if(phase===6&&i%20===0){
          const old=result.entries.find(entry=>entry.key===key(i,'observation'));
          assert.equal(old.recommendation,'avoid');
          assert.equal(memory({action:'delete',key:old.key,expectedRevision:old.revision,evidence:'Remove obsolete cursor content'}).status,'deleted');m.deletions++;
        }
        if(phase===7&&laterChanged(i)){
          assert.equal(trap.freshness,'needs_review');assert.equal(trap.recommendation,'recheck');m.staleChecks++;
        }
        // Real lexical recall checks throughout growing history: bilingual
        // terms plus rare tenant identifier, without supplying exact anchors.
        if(i%20===0){
          const lexical=memory({action:'search',query:'redondeo descuento tenantcode'+i,limit:1});
          assert.equal(lexical.entries[0].key,key(i,'rule'));m.lexicalChecks++;
        }
        if(phase===9){
          const detail=memory({action:'get',key:key(i,'trap')});
          assert.equal(detail.entry.revision,2);assert.equal(detail.history[0].outcome,'failed');m.historyChecks++;
          assert.equal(detail.entry.createdAt,'2025-01-01T00:00:00.000Z');
          if(i%20===0)assert.equal(memory({action:'get',key:key(i,'observation')}).entry.text,'');
        }
        if(phase===1&&i%20===0){
          const output=handleHook(repo,{session_id:'year-'+i,hook_event_name:'PreToolUse',tool_name:'Edit',tool_input:{file_path:path.join(cwd,file(i))}});
          assert.match(output,new RegExp('avoid.*'+key(i,'trap')));m.hookChecks++;
        }
        const updated=task({action:'save',taskId,expectedRevision:resumed.task.revision,update:{
          ...context,nextStep:'step-'+phase+'-'+i,questions:[],status:'open',...(phase===4?{lessons:extraNotes(i)}:{})
        }});
        if(phase===5&&i%10===0){task({action:'reset',taskId,expectedRevision:updated.task.revision});m.archives++;}
      }
      m.latencies.push(performance.now()-began);
    }catch(error){throw new Error('Phase '+phase+' ticket '+ticket(i)+': '+error.message,{cause:error});}
  }
  m.rssMiB=Number((process.memoryUsage().rss/1048576).toFixed(1));return m;
};
const launch=(cwd,phase,window,home)=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[script,'--worker',cwd,String(phase),String(window)],{env:{...process.env,HOME:home,USERPROFILE:home,DEVCTX_GLOBAL_MEMORY:'false'},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  child.on('error',reject);child.on('close',code=>{
    if(code!==0)return reject(new Error('Worker '+window+' phase '+phase+' failed: '+stderr+' '+stdout));
    try{resolve(JSON.parse(stdout));}catch(error){reject(error);}
  });
});
const protocolCheck=async(cwd,phase,i,home)=>{
  const client=new Client({name:'year-protocol-check',version:'1'});
  const transport=new StdioClientTransport({command:process.execPath,args:[server],cwd,env:{...process.env,HOME:home,USERPROFILE:home,DEVCTX_PROJECT_ROOT:cwd,DEVCTX_GLOBAL_MEMORY:'false'},stderr:'pipe'});
  try{
    await client.connect(transport);transport.stderr?.resume();
    const response=await client.callTool({name:'smart_task',arguments:{action:'start',ticket:ticket(i),repository:cwd}},undefined,{timeout:60000});
    assert.equal(!!response.isError,false);
    const result=JSON.parse(response.content[0].text);
    assert.equal(result.task.taskId,id(i));assert.equal(result.task.nextStep,'step-'+phase+'-'+i);
    const recall=await client.callTool({name:'smart_memory',arguments:{action:'search',symbols:[symbol(i)]}},undefined,{timeout:60000});
    assert.equal(!!recall.isError,false);
    assert.ok(JSON.parse(recall.content[0].text).entries.every(e=>e.symbols.includes(symbol(i))));
  }finally{await client.close();}
};
const simulate=async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-year-')),root=path.join(temp,'repo'),home=path.join(temp,'home');
  const sums=metrics();let workers=0,protocolChecks=0;
  try{
    fs.mkdirSync(root);fs.mkdirSync(home);fs.mkdirSync(path.join(root,'rules'));
    git(root,'init');git(root,'symbolic-ref','HEAD','refs/heads/main');git(root,'config','user.name','Year Simulator');git(root,'config','user.email','year@example.invalid');
    for(let i=0;i<n;i++)fs.writeFileSync(path.join(root,file(i)),`export const ${symbol(i)} = ${i};\n`);
    fs.writeFileSync(path.join(root,'package.json'),'{"type":"module","private":true}\n');
    fs.writeFileSync(path.join(root,'smoke.test.js'),"import test from 'node:test'; import assert from 'node:assert/strict'; const i=Number(process.env.YEAR_RULE_INDEX); test('discount rule identity',async()=>assert.equal((await import('./rules/rule-'+i+'.js'))['discountRule'+i],i));\n");
    git(root,'add','.');git(root,'commit','-m','Initial pricing module');
    const roots=[root];
    for(let w=1;w<windows;w++){const cwd=path.join(temp,'worktree-'+w);git(root,'worktree','add','-b','year-slot_'+w,cwd);roots.push(cwd);}
    process.env.DEVCTX_SHARED_DB_PATH=path.join(home,'.devctx','shared-2.8.3.sqlite');
    const project=repository(root),state=project.sharedFile;
    for(let phase=0;phase<phases;phase++){
      const began=performance.now();
      if(phase===2||phase===7){
        for(const cwd of roots){
          for(let i=0;i<n;i++){
            if(phase===2){
              if(changed(i))fs.appendFileSync(path.join(cwd,file(i)),'// Changed architecture\n');
              if(renamed(i))fs.renameSync(path.join(cwd,file(i)),path.join(cwd,currentFile(i)));
              if(removed(i))fs.rmSync(path.join(cwd,file(i)));
            }else if(laterChanged(i))fs.appendFileSync(path.join(cwd,currentFile(i)),'// New dependency contract\n');
          }
          git(cwd,'add','-A');git(cwd,'commit','-m','Architecture phase '+phase);
        }
      }
      if(phase===8){
        const raw=new DatabaseSync(state),db=scopedDatabase(raw,project),old='2025-01-01T00:00:00.000Z';
        db.prepare('UPDATE memory SET created=?,updated=?').run(old,old);
        db.prepare('UPDATE tasks SET created=?,updated=?').run(old,old);
        raw.close();
      }
      // Wait for every worker before cleanup; no leftover process may write.
      const settled=await Promise.allSettled(roots.map((cwd,w)=>launch(cwd,phase,w,home)));
      const errors=settled.filter(result=>result.status==='rejected');
      if(errors.length)throw errors[0].reason;
      const round=metrics();
      for(const result of settled){
        workers++;const contribution=result.value;
        for(const k of Object.keys(round))if(k!=='latencies'&&k!=='rssMiB')round[k]+=contribution[k];
        round.latencies.push(...contribution.latencies);round.rssMiB=Math.max(round.rssMiB,contribution.rssMiB);
      }
      await Promise.all(roots.map((cwd,w)=>protocolCheck(cwd,phase,w,home)));protocolChecks+=windows;
      for(const k of Object.keys(sums))if(k!=='latencies'&&k!=='rssMiB')sums[k]+=round[k];
      sums.latencies.push(...round.latencies);sums.rssMiB=Math.max(sums.rssMiB,round.rssMiB);
      const raw=new DatabaseSync(state,{readOnly:true}),db=scopedDatabase(raw,project),memories=db.prepare('SELECT count(*) n FROM memory').get().n;raw.close();
      console.log(JSON.stringify({phase:phase+1,sessions:sums.sessions,starts:sums.starts,resumptions:sums.resumptions,memories,workers,protocolChecks,sessionMs:quantiles(round.latencies),seconds:Number(((performance.now()-began)/1000).toFixed(1)),maxWorkerRssMiB:round.rssMiB,dbBytes:fs.statSync(state).size}));
    }
    const raw=new DatabaseSync(state,{readOnly:true}),db=scopedDatabase(raw,project);
    try{
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
      const counts=Object.fromEntries(['tasks','memory','aliases','revisions','evidence'].map(table=>[table,db.prepare('SELECT count(*) n FROM '+table).get().n]));
      assert.deepEqual(counts,{tasks:n,memory:n*5,aliases:n/10,revisions:n+n/4-n/20,evidence:n/10});
      assert.equal(sums.sessions,n*phases);assert.equal(sums.starts,n);assert.equal(sums.resumptions,n*(phases-1));
      assert.equal(sums.historyChecks,n);assert.equal(sums.isolatedRecalls,n*(phases-1));
      const {latencies,...metrics}=sums;
      console.log(JSON.stringify({result:'PASS',...metrics,workers,protocolChecks,worktrees:windows,counts,integrity:'ok',sessionMs:quantiles(latencies),dbBytes:fs.statSync(state).size}));
    }finally{raw.close();}
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
};
if(process.argv[2]==='--worker')console.log(JSON.stringify(runWorker(process.argv[3],Number(process.argv[4]),Number(process.argv[5]))));
else await simulate();
