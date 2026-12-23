// Deterministic tool-workflow gate. These are actual MCP tool implementations,
// not an LLM A/B experiment or a claim about agent completion rates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setProjectRoot } from '../src/utils/runtime-config.js';
import { smartContext } from '../src/tools/smart-context.js';
import { smartTest } from '../src/tools/smart-test.js';
import { smartEdit } from '../src/tools/smart-edit.js';
import { ensureIndexReady } from '../src/index-manager.js';
import { countTokens } from '../src/tokenCounter.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-workflow-'));
setProjectRoot(root);
process.env.DEVCTX_GLOBAL_MEMORY='false';
process.env.DEVCTX_DISABLE_BACKGROUND_TASKS='true';
const put=(file,text)=>{const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,text);};
const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'});
try {
  git('init','-q');
  put('.gitignore','.devctx/\n');
  put('apps/store/package.json',JSON.stringify({name:'store',scripts:{test:'node --test --test-reporter=tap'}}));
  put('apps/store/AGENTS.md','Use the existing domain calculation; verify invoice regression tests.');
  put('apps/store/src/invoice.mjs', 'export function invoiceTotal(items) {\n'+
    Array.from({length:45},(_,i)=>'  // Invoice calculation context line '+i+' with validation and expected behavior.').join('\n')+
    '\n  return items.reduce((sum,item)=>sum-item,0);\n}\n');
  put('apps/store/tests/invoice.test.mjs',"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {invoiceTotal} from '../src/invoice.mjs';\ntest('adds invoice items',()=>assert.equal(invoiceTotal([1,2]),3));");
  for(let i=0;i<80;i++)put('apps/other/src/noise'+i+'.mjs','export const unrelated'+i+' = '+i+';');
  git('add','.');git('-c','user.name=Eval','-c','user.email=eval@example.com','commit','-qm','Baseline');
  const args={task:'Fix invoiceTotal in apps/store',cwd:'apps/store',intent:'debug',detail:'deep',maxTokens:8000};
  const first=await smartContext({...args,delta:true});
  assert.ok(first.context.some(item=>item.file==='apps/store/src/invoice.mjs'));
  assert.ok(first.contextDelta?.id);
  const delta=await smartContext({...args,contextId:first.contextDelta.id});
  const fullTokens=countTokens(JSON.stringify(first)),deltaTokens=countTokens(JSON.stringify(delta));
  assert.ok(delta.contextDelta?.unchanged.length,'Repeated request should return unchanged item receipts');
  const failure=await smartTest({action:'run',runner:'node-test',files:['apps/store/tests/invoice.test.mjs']});
  assert.equal(failure.status,'failed');
  assert.ok(failure.debugBundle.frames.length);
  const edit={pattern:'sum-item',replacement:'sum+item',files:['apps/store/src/invoice.mjs']};
  const preview=smartEdit({...edit,dryRun:true});
  const applied=smartEdit({...edit,expectedHashes:{[edit.files[0]]:preview.results[0].hash},expectedMatches:{[edit.files[0]]:1}});
  assert.equal(applied.success,true);
  await ensureIndexReady({root:path.join(root,'apps/store'),force:true});
  const changed=await smartContext({...args,contextId:first.contextDelta.id});
  assert.ok(changed.context.some(item=>item.file===edit.files[0]),'Changed source must be delivered again');
  const affected=await smartTest({action:'affected',files:edit.files});
  assert.ok(affected.affectedTests.includes('apps/store/tests/invoice.test.mjs'));
  const verified=await smartTest({action:'run',runner:'node-test',files:['apps/store/tests/invoice.test.mjs']});
  assert.equal(verified.status,'passed');
  assert.equal(verified.counts.executed,1);
  assert.equal(verified.verification.status,'verified_snapshot');
  console.log(JSON.stringify({kind:'deterministic_tool_workflow',checks:'passed',scopedFiles:first.context.length,
    fullResponseTokens:fullTokens,repeatedDeltaResponseTokens:deltaTokens,
    deltaReductionPct:Math.round(100*(1-deltaTokens/fullTokens)),observedTests:verified.counts.executed,
    changedSourceRedelivered:true,snapshot:verified.verification.status,
    limitation:'Measures tool response and workflow behavior, not end-to-end LLM agent tokens or success.'},null,2));
}finally{fs.rmSync(root,{recursive:true,force:true});}
