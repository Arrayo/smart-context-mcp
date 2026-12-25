// Controlled, isolated benchmark: seed production-format rows to compare
// the same operations at different database sizes. Not a lifecycle test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openStore } from '../src/core/database.js';
import { memoryOperation } from '../src/core/memory.js';
import { taskOperation } from '../src/core/task.js';
import { digest } from '../src/core/repository.js';

for(const key of Object.keys(process.env))if(key.startsWith('DEVCTX_'))delete process.env[key];
const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-scale-'));
const repo={root,commonDir:null,branch:null,head:null,worktrees:[root],stateFile:path.join(root,'state.sqlite'),globalFile:path.join(root,'global.sqlite'),globalLegacy:path.join(root,'legacy.db'),globalEnabled:false};
const rounds=Number(process.env.SCALE_ROUNDS||16);
const stats=values=>{
  const sorted=[...values].sort((a,b)=>a-b), p=q=>Number(sorted[Math.ceil(sorted.length*q)-1].toFixed(2));
  return {p50:p(.5),p95:p(.95),max:p(1)};
};
const timings=(fn)=>{
  const values=[];
  for(let i=0;i<rounds;i++){const start=performance.now();fn(i);values.push(performance.now()-start);}
  return stats(values);
};
try {
  const marker='export const rule=1;\n';
  fs.mkdirSync(path.join(root,'rules'));
  for(let i=0;i<1000;i++)fs.writeFileSync(path.join(root,'rules',i+'.js'),marker);
  const at='2025-01-01T00:00:00.000Z';
  for(const size of [100,1000,5000]) {
    openStore(repo,'project',db=>{
      const insert=db.prepare('INSERT OR IGNORE INTO memory VALUES (?,?,?,?,?)');
      const task=db.prepare('INSERT OR IGNORE INTO tasks VALUES (?,?,?,?,?,?,?,?)');
      for(let i=0;i<size;i++){
        const ticket=i%1000, file='rules/'+ticket+'.js';
        insert.run('lesson-'+i,JSON.stringify({text:'Validate discount rounding for tenantcode'+i+' before applying coupon.',outcome:i%2?'failed':'worked',status:'active',evidence:'Fixture record '+i,files:[file],symbols:['rule'+ticket],tags:['coupon'],fingerprints:{[file]:digest(marker)}}),1,at,at);
        task.run('task-'+ticket,'SCL-'+(1000+ticket),null,'Benchmark pricing task '+ticket,JSON.stringify({status:'open',nextStep:'Continue task '+ticket}),1,at,at);
      }
    });
    const target=size-1;
    const results={
      symbol:timings(()=>{const r=memoryOperation(repo,{action:'search',symbols:['rule'+(target%1000)]});assert.ok(r.entries.some(x=>x.key==='lesson-'+target));}),
      query:timings(()=>{const r=memoryOperation(repo,{action:'search',query:'redondeo descuento tenantcode'+target,limit:1});assert.equal(r.entries[0].key,'lesson-'+target);}),
      read:timings(()=>{assert.equal(memoryOperation(repo,{action:'get',key:'lesson-'+target}).entry.key,'lesson-'+target);}),
      checkpoint:timings(i=>{const r=taskOperation(repo,{action:'start',ticket:'SCL-'+(1000+target%1000)});assert.equal(r.task.taskId,'task-'+target%1000);taskOperation(repo,{action:'save',taskId:r.task.taskId,expectedRevision:r.task.revision,update:{nextStep:'Checkpoint '+i}});}),
      write:timings(i=>{const key='benchmark-'+size+'-'+i;const r=memoryOperation(repo,{action:'save',key,text:'Observed currency validation unique'+key,outcome:'worked',evidence:'Benchmark',files:['rules/'+(target%1000)+'.js']});assert.equal(r.key,key);}),
    };
    console.log(JSON.stringify({size,rounds,results,dbBytes:fs.statSync(repo.stateFile).size,rssMiB:Number((process.memoryUsage().rss/1048576).toFixed(1))}));
  }
}finally{fs.rmSync(root,{recursive:true,force:true});}
