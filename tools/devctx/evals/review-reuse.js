// Reproducible, isolated alias/review-cache benchmark. Timing is informational,
// correctness and cache identity are hard gates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setProjectRoot } from '../src/utils/runtime-config.js';
import { smartReview } from '../src/tools/smart-review.js';

for(const key of Object.keys(process.env))if(key.startsWith('DEVCTX_'))delete process.env[key];
const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-review-scale-'));
const write=(name,body)=>{
  const file=path.join(root,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,body);
};
const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'});
const files=1500;
try{
  git('init');git('symbolic-ref','HEAD','refs/heads/main');git('config','user.name','Bench');git('config','user.email','bench@example.invalid');
  write('.gitignore','.devctx/\n');
  write('package.json',JSON.stringify({name:'scale',imports:{'#app/*':'./src/*.js'}}));
  for(let i=0;i<files;i++){
    const imports=i?'import {calc'+(i-1)+'} from "#app/service'+(i-1)+'";\n':'';
    write('src/service'+i+'.js',imports+'export function calc'+i+'(a,b){return a+b;}\n');
  }
  git('add','.');git('commit','-m','synthetic scale');
  setProjectRoot(root);
  write('src/service0.js','export function calc0(a,b){return a-b;}\n');
  for(const [stage,reuse] of [['cold','full_build'],['warm','same_snapshot'],['edited','incremental_refresh']]){
    if(stage==='edited')write('src/service0.js','export function calc0(a,b){return a*b;}\n');
    const start=performance.now(),result=await smartReview(),ms=Math.round(performance.now()-start);
    assert.equal(result.success,true);
    assert.equal(result.indexReuse,reuse);
    assert.ok(result.files[0]?.callers.includes('src/service1.js'));
    assert.equal(result.graphCoverage.importsResolved,files-1);
    console.log(JSON.stringify({stage,ms,reuse,graph:result.graphCoverage,indexBytes:fs.statSync(path.join(root,'.devctx','index.json')).size}));
  }
}finally{fs.rmSync(root,{recursive:true,force:true});}
