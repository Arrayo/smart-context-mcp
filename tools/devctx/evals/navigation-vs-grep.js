import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { rgPath } from '@vscode/ripgrep';
import { setProjectRoot } from '../src/utils/runtime-config.js';
import { smartSearch } from '../src/tools/smart-search.js';
import { ensureIndexReady } from '../src/index-manager.js';
const source=new URL('./fixtures/sample-project/',import.meta.url);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-navigation-bench-'));
try {
  fs.cpSync(source,root,{recursive:true,filter:f=>!f.includes(path.sep+'.devctx')});
  setProjectRoot(root);
  process.env.DEVCTX_NAVIGATION_MODULE='1';
  const corpus=JSON.parse(fs.readFileSync(new URL('./corpus/tasks.json',import.meta.url),'utf8'));
  const started=performance.now();await ensureIndexReady({root});const indexMs=performance.now()-started;
  const rows=[];
  const normalized=file=>path.isAbsolute(file)?path.relative(root,file).replaceAll('\\','/'):file.replaceAll('\\','/');
  for(const sample of corpus) {
    if(!sample.query||!sample.expectedFiles?.length)continue;
    const expect=new Set(sample.expectedFiles);let native=[];
    const a=performance.now();
    try {native=execFileSync(rgPath,['-ilF','--sort','path','--glob','!.devctx/**','--',sample.query,'.'],{cwd:root,encoding:'utf8'}).split('\n').filter(Boolean).map(f=>f.replace(/^\.\//,''));}
    catch(error){if(error.status!==1)throw error;}
    const grepMs=performance.now()-a,b=performance.now();
    const response=await smartSearch({query:sample.query,cwd:root,maxFiles:5,_testIgnoreSessionSignals:true});
    const navMs=performance.now()-b;
    const nav=(response.topFiles||[]).map(item=>normalized(item.file));
    const rank=list=>list.findIndex(file=>expect.has(file))+1;
    rows.push({id:sample.id,grepRank:rank(native.slice(0,5)),navigationRank:rank(nav),grepMs,navMs});
  }
  const metrics=(method,time)=>({top1:rows.filter(r=>r[method]===1).length,top5:rows.filter(r=>r[method]>0).length,
    meanMs:Math.round(rows.reduce((sum,r)=>sum+r[time],0)/rows.length)});
  console.log(JSON.stringify({tasks:rows.length,indexMs:Math.round(indexMs),grep:metrics('grepRank','grepMs'),navigation:metrics('navigationRank','navMs'),
    caveat:'Small existing synthetic corpus, literal rg baseline (alphabetical), warm navigation latency. Not a real-agent comparison.',rows},null,2));
}finally{fs.rmSync(root,{recursive:true,force:true});}
