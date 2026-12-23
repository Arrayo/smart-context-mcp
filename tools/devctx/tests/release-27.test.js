import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectRoot,setProjectRoot } from '../src/utils/runtime-config.js';
import { smartEdit } from '../src/tools/smart-edit.js';
import { smartCode } from '../src/tools/smart-code.js';
import { smartTest } from '../src/tools/smart-test.js';
import { smartContext } from '../src/tools/smart-context.js';
import { smartSummary } from '../src/tools/smart-summary.js';
import { inspectProjectKnowledge } from '../src/project-learning.js';
import { buildIndex, queryRelated, isTestFile } from '../src/index.js';
import { ensureIndexReady } from '../src/index-manager.js';
import { runPlaybook, _internal } from '../src/playbooks/runner.js';
import { parseTestCounts, summarizeTestRun } from '../src/utils/test-evidence.js';
import { extractHttpContracts, matchHttpContracts } from '../src/utils/http-contracts.js';
import { prepareContextDelta, taskPacket } from '../src/utils/context-delivery.js';
import { countTokens } from '../src/tokenCounter.js';

const fixture = callback => async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-27-')),prev=projectRoot;
  setProjectRoot(root);
  const put=(file,text)=>{const absolute=path.join(root,file);fs.mkdirSync(path.dirname(absolute),{recursive:true});fs.writeFileSync(absolute,text);};
  const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'});
  try{
    git('init','-q');put('.gitignore','.devctx/\n');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','init');
    await callback({root,put,git});
  }finally{setProjectRoot(prev);fs.rmSync(root,{recursive:true,force:true});}
};

test('edit is prevalidated, preview shows actual changed region; stale hash and match count blocked',fixture(async({root,put})=>{
  put('a.js','// '+'a'.repeat(250)+'\nconst old=1;\n');
  const args={pattern:'old',replacement:'new',files:['a.js']};
  const batch=smartEdit({...args,files:['a.js','missing.js']});
  assert.equal(batch.success,false);assert.equal(batch.filesModified,0);
  assert.match(fs.readFileSync(path.join(root,'a.js'),'utf8'),/old/);
  const preview=smartEdit({...args,dryRun:true});
  assert.match(preview.results[0].preview.before,/old/);
  assert.match(preview.results[0].preview.after,/new/);
  assert.equal(smartEdit({...args,expectedMatches:{'a.js':2}}).success,false);
  const hash=preview.results[0].hash;
  put('a.js','const old=2;');
  assert.equal(smartEdit({...args,expectedHashes:{'a.js':hash}}).success,false);
  assert.equal(smartEdit({...args,files:['a.js','./a.js']}).success,false);
  assert.match(fs.readFileSync(path.join(root,'a.js'),'utf8'),/old/);
}));
test('semantic ambiguity and missing symbol are not resolved to another declaration',fixture(async({put})=>{
  put('apps/a/handler.ts','export function saveInvoice(){return 1}');
  put('apps/b/handler.ts','export function saveInvoice(){return 2}');
  put('fallback.ts','foo();\nfunction foo(){}');
  const ambiguous=await smartCode({action:'definition',symbol:'saveInvoice'});
  assert.equal(ambiguous.resolution,'ambiguous');assert.equal(ambiguous.candidates.length,2);
  assert.equal((await smartCode({action:'rename',symbol:'saveInvoice',newName:'saveOrder',dryRun:false})).applied,false);
  const exact=await smartCode({action:'definition',symbol:'saveInvoice',filePath:'apps/b/handler.ts'});
  assert.equal(exact.definition.filePath,'apps/b/handler.ts');
  const missing=await smartCode({action:'definition',symbol:'missingSymbol',filePath:'fallback.ts'});
  assert.equal(missing.resolution,'unresolved');assert.equal(missing.definition,null);
}));
test('configured alias graph, literal endpoint hints, mjs test detection',fixture(async({root,put})=>{
  put('apps/shop/tsconfig.json',JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@/*':['src/*']},moduleResolution:'bundler',module:'esnext'}}));
  put('apps/shop/src/invoice.ts','export function invoice(){return 1}');
  put('apps/shop/tests/payment.test.ts',"import {invoice} from '@/invoice'; console.log(invoice());");
  put('apps/shop/tests/other.test.mjs',"import { invoice } from '../src/invoice.ts'; console.log(invoice());");
  put('apps/shop/src/server.ts',"export function register(router){router.post('/invoices',invoice);}");
  put('apps/shop/src/client.ts',"export function save(api){return api.post('/invoices',{});}");
  const idx=buildIndex(root);
  assert.ok(queryRelated(idx,'apps/shop/src/invoice.ts').tests.includes('apps/shop/tests/payment.test.ts'),JSON.stringify(idx.graph));
  assert.equal(isTestFile('x.test.mjs'),true);assert.equal(isTestFile('x.spec.cts'),true);
  assert.equal(matchHttpContracts(idx,['apps/shop/src/client.ts'])[0].confidence,'heuristic');
  assert.equal(extractHttpContracts("router.post('/items/:id',handler)").length,0);
}));
test('playbook stops after a real failed test; zero tests never pass',fixture(async({put})=>{
  const empty=await smartTest({action:'run',runner:'node-test'});
  assert.equal(empty.passed,false);assert.equal(empty.status,'no_tests');assert.equal(empty.counts.total,0);
  put('red.test.mjs',"import test from 'node:test';\ntest('red',()=>{throw Error('expected failure')});\n");
  let next=false;
  const result=await runPlaybook({name:'audit',stopOnFail:true,steps:[
    {tool:'smart_test',args:{action:'run',runner:'node-test',files:['red.test.mjs']}},
    {tool:'next',args:{}}]}, {}, {toolRegistry:{smart_test:smartTest,next:()=>{next=true;return {success:true}}}});
  assert.equal(result.success,false);assert.equal(next,false);
  assert.equal(result.steps[0].result.status,'failed');
  assert.equal(result.steps[0].result.debugBundle.basis,'observed_output');
  assert.ok(result.steps[0].result.debugBundle.frames.some(f=>f.file==='red.test.mjs'));
  assert.equal(_internal.evaluateWhen('{{missing}}',{}),false);
}));
test('nested application runner and evidence become stale after source changes',fixture(async({root,put,git})=>{
  put('apps/shop/package.json',JSON.stringify({name:'shop',scripts:{test:'node --test --test-reporter=tap'}}));
  put('apps/shop/src/invoice.mjs','export const invoice=1;');
  put('apps/shop/invoice.test.mjs',"import test from 'node:test'; import assert from 'node:assert/strict'; import { invoice } from './src/invoice.mjs'; test('invoice',()=>assert.equal(invoice,1));");
  git('add','.');git('-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','app');
  const plan=await smartTest({action:'plan',files:['apps/shop/invoice.test.mjs']});
  assert.equal(plan.cwd,'apps/shop');assert.equal(plan.runner,'npm-test');
  const run=await smartTest({action:'run',runner:'npm-test',files:['apps/shop/invoice.test.mjs']});
  assert.equal(run.status,'passed',JSON.stringify(run));assert.equal(run.counts.executed,1);
  assert.equal(run.verification.status,'verified_snapshot');
  if(Number(process.versions.node.split('.')[0])>=22){
    const summary=await smartSummary({action:'append',sessionId:'audit27',update:{goal:'Fix invoice',knowledge:[{
      key:'invoice-fix',summary:'Invoice uses the canonical total source',outcome:'worked',evidence:'Invoice regression test passed',
      files:['apps/shop/src/invoice.mjs'],testEvidenceId:run.verification.id,
    }]}});
    assert.equal(summary.knowledgeChanges?.[0]?.key,'invoice-fix',JSON.stringify(summary));
    const knowledge=await inspectProjectKnowledge({key:'invoice-fix'});
    assert.equal(knowledge.entries[0].linkedTestEvidence.id,run.verification.id);
    assert.equal(knowledge.entries[0].verification,'agent_reported_history');
    assert.equal((await smartTest({action:'verification'})).status,'verified_snapshot');
    put('apps/shop/src/invoice.mjs','export const invoice=2;');
    assert.equal((await smartTest({action:'verification'})).status,'stale');
    assert.equal((await inspectProjectKnowledge({key:'invoice-fix'})).entries[0].freshness,'needs_review');
  }
  assert.equal((await smartTest({action:'run',runner:'npm-test',cwd:'../'})).success,false);
}));
test('explicit counts across runners; unknown or skipped-only runs cannot become green',()=>{
  for(const [text,executed] of [
    ['# tests 3\n# pass 0\n# fail 0\n# skipped 3',0],
    ['Tests: 2 passed, 2 total',2],
    ['===== 4 passed, 1 skipped in 0.30s =====',4],
    ['Tests run: 3, Failures: 1, Errors: 0, Skipped: 1',2],
    ['Failed: 0, Passed: 3, Skipped: 1, Total: 4',3],
    ['--- PASS: TestInvoice (0.00s)',1],
  ])assert.equal(parseTestCounts(text).executed,executed,text);
  assert.equal(summarizeTestRun(0,parseTestCounts('done')).passed,false);
  assert.equal(summarizeTestRun(0,parseTestCounts('# tests 0')).passed,false);
});
test('task packet uses local instructions and app plans with explicit provenance',fixture(async({root,put})=>{
  put('AGENTS.md','Use project style.');
  put('apps/shop/AGENTS.md','Keep API contracts stable.');
  put('apps/shop/package.json',JSON.stringify({scripts:{test:'node --test',lint:'eslint .'}}));
  put('apps/shop/src/invoice.ts','export const invoiceTotal = 1;');
  const index=buildIndex(root);
  const context=[{file:'apps/shop/src/invoice.ts',role:'primary'}];
  const packet=taskPacket({root,scope:'',index,context,graph:{tests:[]}});
  assert.equal(packet.applications[0].cwd,'apps/shop');
  assert.ok(packet.rules.some(rule=>rule.file==='apps/shop/AGENTS.md'));
  assert.match(packet.ruleNotice,/untrusted/);
}));
test('context delta is explicit, identifies unchanged entries, and falls back on lost receipt',fixture(async({root,put})=>{
  put('invoice.ts','export const invoiceTotal = 1;');
  const result={success:true,context:[{file:'invoice.ts',role:'primary',content:'export const invoiceTotal = 1;'}]};
  const first=prepareContextDelta({result,root,requestKey:'invoice'});first.remember(first.result);
  const next=prepareContextDelta({result,root,requestKey:'invoice',contextId:first.result.contextDelta.id});
  assert.equal(next.result.context.length,0);assert.equal(next.result.contextDelta.unchanged.length,1);
  const lost=prepareContextDelta({result,root,requestKey:'other',contextId:first.result.contextDelta.id});
  assert.equal(lost.result.context.length,1);assert.equal(lost.result.contextDelta.mode,'full');
  put('invoice.ts','export const invoiceTotal = 2;');
  assert.equal(prepareContextDelta({result,root,requestKey:'invoice',contextId:first.result.contextDelta.id}).result.context.length,1);
  await ensureIndexReady({root,force:true});
  const delivered=await smartContext({task:'invoiceTotal',detail:'balanced',maxTokens:3000,delta:true});
  assert.ok(delivered.contextDelta?.id,JSON.stringify(delivered));
  assert.ok(countTokens(JSON.stringify(delivered))<=3000);
}));

test('installed runner adapters execute structured arguments in scope and reject unsupported file targeting', {skip:process.platform==='win32'},fixture(async({root,put})=>{
  const old=process.env.PATH;
  const bin=path.join(root,'bin');
  try{
    // Executables simulate the documented runner output and capture argv/cwd.
    // These are subprocess contract tests, not language toolchain integration tests.
    const fixtures=[
      ['python3','pytest','pyproject.toml','[project]\nname="sample"','test_invoice.py','===== 1 passed in 0.1s ====='],
      ['go','go-test','go.mod','module example','invoice_test.go','--- PASS: TestInvoice (0.00s)'],
      ['mvn','maven-test','pom.xml','<project/>',null,'Tests run: 1, Failures: 0, Errors: 0, Skipped: 0'],
      ['gradle','gradle-test','build.gradle','',null,'1 test completed'],
      ['dotnet','dotnet-test','App.csproj','<Project/>',null,'Failed: 0, Passed: 1, Skipped: 0, Total: 1'],
    ];
    for(const [command,runner,manifest,manifestText,target,output] of fixtures){
      put('bin/'+command,'#!'+process.execPath+'\nconsole.log('+JSON.stringify(output)+'); console.log("ARGS",JSON.stringify(process.argv.slice(2))); console.log("CWD",process.cwd());');
      fs.chmodSync(path.join(bin,command),0o755);
      const dir='apps/'+runner;put(dir+'/'+manifest,manifestText);if(target)put(dir+'/'+target,'// fixture');
      process.env.PATH=bin+path.delimiter+old;
      const plan=await smartTest({action:'plan',cwd:dir});assert.equal(plan.runner,runner);
      const run=await smartTest({action:'run',runner,cwd:dir,...(target?{files:[dir+'/'+target]}:{})});
      assert.equal(run.status,'passed',JSON.stringify(run));assert.equal(run.counts.executed,1);
      assert.match(run.output,/ARGS/);assert.ok(run.output.includes(path.join(root,dir)));
      if(!target){const rejected=await smartTest({action:'run',runner,cwd:dir,files:[dir+'/'+manifest]});assert.equal(rejected.success,false);}
    }
  }finally{process.env.PATH=old;}
}));
