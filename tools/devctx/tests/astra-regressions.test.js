import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDevctxServer } from '../src/server.js';
import { projectRoot, setProjectRoot } from '../src/utils/runtime-config.js';
import { smartSummary } from '../src/tools/smart-summary.js';
import { smartTurn } from '../src/tools/smart-turn.js';
import { smartContext } from '../src/tools/smart-context.js';
import { smartSearch } from '../src/tools/smart-search.js';
import { smartRead } from '../src/tools/smart-read.js';
import { smartTest } from '../src/tools/smart-test.js';
import { buildIndex, persistIndex } from '../src/index.js';
import { readAcrossProjects, getCrossProjectDependencies } from '../src/cross-project.js';
import { clearTaskBudgets, peekRemainingBudget } from '../src/utils/task-budget.js';
import { countTokens } from '../src/tokenCounter.js';
import { recallProjectLearning } from '../src/project-learning.js';
import { withStateDb } from '../src/storage/sqlite.js';
import { aggregateMetrics, readMetricsEntries } from '../src/metrics.js';

const supported = Number(process.versions.node.split('.')[0]) >= 22;
const withFixture = async fn => {
  const prior = projectRoot, root = fs.mkdtempSync(path.join(os.tmpdir(),'devctx-astra-'));
  const bg = process.env.DEVCTX_DISABLE_BACKGROUND_TASKS;
  process.env.DEVCTX_DISABLE_BACKGROUND_TASKS='true';
  setProjectRoot(root);
  try {
    execFileSync('git',['init','-q'],{cwd:root});
    fs.writeFileSync(path.join(root,'.gitignore'),'.devctx/\n');
    fs.writeFileSync(path.join(root,'a.js'),"import { verifySession } from './b.js';\nexport const runCheck = () => verifySession();\n");
    fs.writeFileSync(path.join(root,'b.js'),'export function verifySession() { return true; }\n');
    execFileSync('git',['add','.'],{cwd:root});
    execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','initial'],{cwd:root});
    await fn(root);
  } finally { setProjectRoot(prior); clearTaskBudgets(); if(bg===undefined)delete process.env.DEVCTX_DISABLE_BACKGROUND_TASKS;else process.env.DEVCTX_DISABLE_BACKGROUND_TASKS=bg;fs.rmSync(root,{recursive:true,force:true}); }
};

test('explicit task identity never resolves or mutates a different active session', {skip:!supported},()=>withFixture(async()=>{
  const a=await smartSummary({action:'update',sessionId:'alpha',update:{goal:'Alpha verify session',status:'in_progress'}});
  const b=await smartSummary({action:'update',sessionId:'beta',update:{goal:'Beta invoice processing',status:'in_progress'}});
  assert.notEqual(a.task.taskId,b.task.taskId);
  await smartSummary({action:'update',sessionId:'alpha',taskId:a.task.taskId,update:{goal:'Alpha renamed verify session'}});
  assert.equal((await smartSummary({action:'get',taskId:a.task.taskId})).sessionId,'alpha');
  assert.equal((await smartTurn({phase:'start',taskId:a.task.taskId,ensureSession:true,prompt:'Alpha verify session'})).sessionId,'alpha');
  assert.equal((await smartSummary({action:'get',taskId:'unknown'})).found,false);
  assert.equal((await smartSummary({action:'get',sessionId:'beta',taskId:a.task.taskId})).success,false);
  assert.equal((await smartSummary({action:'append',sessionId:'beta',taskId:a.task.taskId,update:{completed:['wrong']}})).success,false);
}));

test('paths and resume settle the shared response budget, including concurrent callers', {skip:!supported},()=>withFixture(async()=>{
  const budget={ id:'shared-astra', maxTokens:750, shared:true };
  for(let i=0;i<3;i++){
    const before=peekRemainingBudget({tokenBudget:budget});
    const result=await smartContext({paths:{from:'a.js',to:'b.js'},tokenBudget:budget});
    assert.ok(countTokens(JSON.stringify(result))<=before || result.success===false);
    assert.ok(peekRemainingBudget({tokenBudget:budget})<before || before===0);
  }
  const concurrent={id:'concurrent-budget',maxTokens:650,shared:true};
  const replies=await Promise.all(Array.from({length:5},()=>smartContext({paths:{from:'a.js',to:'b.js'},tokenBudget:concurrent})));
  assert.ok(replies.filter(x=>x.success!==false).reduce((sum,x)=>sum+countTokens(JSON.stringify(x)),0)<=650);
  const cap={id:'resume-budget',maxTokens:130,shared:true};
  const turn=await smartTurn({phase:'start',prompt:'inspect verifySession behavior',tokenBudget:cap});
  assert.ok(countTokens(JSON.stringify(turn))<=130 || turn.success===false);
  assert.ok(peekRemainingBudget({tokenBudget:cap})<130);
}));

test('stale declaration is excluded before rank and suggestions',()=>withFixture(async root=>{
  await persistIndex(buildIndex(root),root);
  fs.writeFileSync(path.join(root,'b.js'),'export function validateTicket() { return false; }\n');
  const result=await smartSearch({query:'verify session',intent:'implementation',maxFiles:10});
  assert.ok(!result.didYouMean?.some(x=>x.path==='b.js' && x.symbol==='verifySession'));
  assert.ok(result.topFiles.every(x=>!x.file.endsWith('/b.js') || x.matchedBy!=='identifierWords'));
}));

test('cross project relative dependencies and read failures explicit',()=>withFixture(async root=>{
  for(const name of ['app','lib']) fs.mkdirSync(path.join(root,name));
  fs.writeFileSync(path.join(root,'app/use.js'),"import { inner } from '../lib/inner.js';\nexport function use(){return inner()}\n");
  fs.writeFileSync(path.join(root,'lib/inner.js'),'export function inner(){return 1}\n');
  fs.writeFileSync(path.join(root,'.devctx-projects.json'),JSON.stringify({projects:[{name:'app',path:'app'},{name:'lib',path:'lib'}]}));
  for(const name of ['app','lib']) await persistIndex(buildIndex(path.join(root,name)),path.join(root,name));
  const result=getCrossProjectDependencies(root);
  assert.ok(result.edges.some(e=>e.from==='app'&&e.to==='lib'&&e.toFile==='inner.js'));
  assert.ok((await readAcrossProjects([{project:'app',file:'missing.js'}],root))[0].error);
}));

test('native test runner observes failure and recovery, does not overwrite on blocked call', {skip:!supported},()=>withFixture(async root=>{
  const file='verifySession.test.mjs';
  const full=path.join(root,file);
  fs.writeFileSync(full,"import test from 'node:test'; import assert from 'node:assert/strict'; test('verifySession',()=>assert.equal(1,2));");
  const failed=await smartTest({action:'run',runner:'node-test',files:[file]});
  assert.equal(failed.status,'failed');
  const invalid=await smartTest({action:'run',runner:'vitest'});
  assert.equal(invalid.success,false);
  assert.equal((await smartTest({action:'last_failure'})).record.runner,'node-test');
  fs.writeFileSync(full,"import test from 'node:test'; import assert from 'node:assert/strict'; test('verifySession',()=>assert.equal(1,1));");
  const passed=await smartTest({action:'run',runner:'node-test',files:[file]});
  assert.equal(passed.status,'passed');
  const prior=await recallProjectLearning({task:'verify session',maxTokens:600});
  assert.ok(prior.some(x=>x.kind==='observed_test_failed' && x.latestObservedRun?.status==='passed'),JSON.stringify(prior));
  assert.ok(prior.some(x=>x.kind==='observed_test_passed'),JSON.stringify(prior));
  assert.ok(prior.every(x=>x.verification==='past_test_run_not_current_verification'));
}));

test('MCP returns actual client progress, errors and delivery metrics', {skip:!supported},()=>withFixture(async root=>{
  const old=process.env.DEVCTX_METRICS_FILE;
  const file=path.join(root,'metrics.jsonl');
  process.env.DEVCTX_METRICS_FILE=file;
  const server=createDevctxServer(), client=new Client({name:'regression',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  try{
    await server.connect(st);await client.connect(ct);
    const events=[];
    const built=await client.callTool({name:'build_index',arguments:{}},undefined,{onprogress:e=>events.push(e)});
    assert.equal(built.isError,undefined);
    assert.ok(events.length>0,JSON.stringify(events));
    assert.ok(events.every(e=>typeof e.progress==='number'));
    const missing=await client.callTool({name:'smart_read',arguments:{filePath:'missing.js'}});
    assert.equal(missing.isError,true);
    await client.callTool({name:'smart_context',arguments:{task:'verify session'}});
    const {entries}=readMetricsEntries(file);
    const summary=aggregateMetrics(entries);
    assert.ok(summary.delivery.internalEvents>0);
    assert.ok(summary.delivery.calls>=3);
    const deliveries=entries.filter(e=>e.metadata?.origin==='delivery' && e.tool==='smart_context');
    assert.equal(deliveries.length,1);
  }finally{await client.close();await server.close();if(old===undefined)delete process.env.DEVCTX_METRICS_FILE;else process.env.DEVCTX_METRICS_FILE=old;}
}));

test('checkpoint lessons survive session retention, but explicit reset forgets them', {skip:!supported},()=>withFixture(async()=>{
  await smartSummary({action:'update',sessionId:'old-session',update:{goal:'verify session',completed:['verify session with signed tickets'],decisions:['verify session using cached keys'],touchedFiles:['b.js']}});
  await withStateDb(db=>db.prepare('DELETE FROM sessions WHERE session_id=?').run('old-session'));
  const historical=await recallProjectLearning({task:'verify session',maxTokens:600});
  assert.ok(historical.some(x=>x.text.includes('signed tickets')&&x.verification==='agent_reported_history'));
  assert.equal((await smartSummary({action:'reset',sessionId:'old-session'})).success,true);
  assert.ok(!(await recallProjectLearning({task:'verify session',maxTokens:600})).some(x=>x.text.includes('signed tickets')));
  await smartSummary({action:'update',sessionId:'clear-session',update:{goal:'verify session',completed:['verify session using new policy'],touchedFiles:['b.js']}});
  await smartSummary({action:'reset',sessionId:'clear-session'});
  const after=await recallProjectLearning({task:'verify session',maxTokens:600});
  assert.ok(!after.some(x=>x.text.includes('new policy')));
}));

test('concurrent individual reads cannot overspend shared content allowance',()=>withFixture(async root=>{
  fs.writeFileSync(path.join(root,'large.js'),'const x = 1;\n'.repeat(65));
  const results=await Promise.all(Array.from({length:3},()=>smartRead({filePath:'large.js',mode:'range',startLine:1,endLine:60,tokenBudget:{id:'parallel-read',maxTokens:150,shared:true}})));
  assert.ok(results.reduce((sum,r)=>sum+countTokens(r.content),0)<=150);
}));
test('insufficient end-turn budget does not write checkpoint', {skip:!supported},()=>withFixture(async()=>{
  await smartSummary({action:'update',sessionId:'alpha',update:{goal:'verify session'}});
  const result=await smartTurn({phase:'end',sessionId:'alpha',event:'milestone',force:true,update:{completed:['finished phase proof']},tokenBudget:{id:'tiny-end',shared:true,maxTokens:20}});
  assert.equal(result.success,false);
  assert.ok(!JSON.stringify(await smartSummary({action:'get',sessionId:'alpha'})).includes('finished phase proof'));
}));

test('protected state DB is not modified by test failure persistence', {skip:!supported},()=>withFixture(async root=>{
  await smartSummary({action:'update',sessionId:'alpha',update:{goal:'verify session'}});
  const state=path.join(root,'.devctx/state.sqlite');
  execFileSync('git',['add','-f','.devctx/state.sqlite'],{cwd:root});
  const before=fs.readFileSync(state);
  fs.writeFileSync(path.join(root,'red.test.mjs'),"import test from 'node:test'; test('red',()=>{throw new Error('red')});");
  const result=await smartTest({action:'run',runner:'node-test',files:['red.test.mjs']});
  assert.equal(result.status,'failed');
  assert.equal(result.sideEffectsSuppressed,true);
  assert.deepEqual(fs.readFileSync(state),before);
}));
