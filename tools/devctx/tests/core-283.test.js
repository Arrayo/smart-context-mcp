import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { repository } from '../src/core/repository.js';
import { dispatchHook } from '../src/core/dispatch.js';
import { taskOperation as task } from '../src/core/task.js';
import { localFacts, overview } from '../src/core/catalog.js';
import { mergeAssessment } from '../src/core/completion.js';
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
const setup=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-283-'));
  const old=process.env.DEVCTX_CATALOG_DIR;process.env.DEVCTX_CATALOG_DIR=path.join(dir,'catalog');
  t.after(()=>{if(old===undefined)delete process.env.DEVCTX_CATALOG_DIR;else process.env.DEVCTX_CATALOG_DIR=old;fs.rmSync(dir,{recursive:true,force:true});});
  const cwd=path.join(dir,'repo');fs.mkdirSync(cwd);git(cwd,'init');git(cwd,'symbolic-ref','HEAD','refs/heads/main');
  git(cwd,'config','user.name','Test');git(cwd,'config','user.email','test@example.invalid');
  fs.writeFileSync(path.join(cwd,'pass.test.mjs'),"import test from 'node:test';test('works',()=>{});");
  fs.writeFileSync(path.join(cwd,'fail.test.mjs'),"import test from 'node:test';test('fails',()=>{throw Error('fail')});");
  git(cwd,'add','.');git(cwd,'commit','-m','Initial');git(cwd,'checkout','-b','FRONT-801');
  const repo=()=>repository(cwd);
  const event=(hook_event_name,extra={})=>dispatchHook({cwd,session_id:'window',hook_event_name,...extra});
  event('UserPromptSubmit',{prompt:'Work on FRONT-801'});
  const id=task(repo(),{action:'list'}).tasks[0].taskId;
  let seq=0;
  const run=command=>{
    const tool={tool_name:'Bash',tool_use_id:'run-'+(++seq),tool_input:{command}};
    event('PreToolUse',tool);
    const env={...process.env};delete env.NODE_TEST_CONTEXT;
    const result=spawnSync('bash',['-c',command],{cwd,encoding:'utf8',env});
    const notice=event(result.status===0?'PostToolUse':'PostToolUseFailure',{...tool,tool_response:{exit_code:result.status,stdout:result.stdout,stderr:result.stderr}});
    return {notice,code:result.status};
  };
  const get=()=>task(repo(),{action:'get',taskId:id});
  return {cwd,repo,id,run,get,event};
};
test('real compound tests preserve exit ownership and warn about uncertainty',t=>{
  const f=setup(t);
  for(const command of ['node --test pass.test.mjs 2>&1','true && node --test pass.test.mjs']){
    assert.equal(f.run(command).code,0);
    assert.equal(f.get().recentEvidence[0].status,'passed');
  }
  const skipped=f.run('false && node --test pass.test.mjs');assert.equal(skipped.code,1);assert.match(skipped.notice,/Execution.*not established/);
  assert.equal(f.get().evidenceTotal,2);
  for(const command of ['node --test fail.test.mjs; true','node --test fail.test.mjs | tail -1','node --test fail.test.mjs || true']){
    const result=f.run(command);assert.equal(result.code,0);assert.match(result.notice,/not verified/);
    const last=f.get().recentEvidence[0];assert.notEqual(last.status,'passed');assert.equal(last.exitCode,null);
  }
  const ambiguous=f.run('node --test pass.test.mjs && node --test pass.test.mjs');assert.match(ambiguous.notice,/Multiple test runners/);
  const unrecognized=f.run('bash -c "node --test pass.test.mjs"');assert.match(unrecognized.notice,/not verified/);
  assert.ok(f.get().activity.some(x=>x.kind==='capture_warning'));
});
test('compound and opaque commands observe actual HEAD changes without relying on command prefix',t=>{
  const f=setup(t);
  fs.writeFileSync(path.join(f.cwd,'change.js'),'export const a=1;');
  assert.equal(f.run('git add change.js && git commit -m compound').code,0);
  assert.ok(f.get().activity.some(x=>x.kind==='commit'&&x.item===f.repo().head));
  fs.writeFileSync(path.join(f.cwd,'change.js'),'export const a=2;');
  assert.equal(f.run('bash -c "git add change.js && git commit -m nested"').code,0);
  assert.ok(f.get().activity.some(x=>x.kind==='commit'&&x.item===f.repo().head));
});
test('close is explicit about session vs ticket; local merge proposes completion without closing',t=>{
  const f=setup(t);
  const initial=f.get().task;
  const closed=task(f.repo(),{action:'close',taskId:f.id,expectedRevision:initial.revision,update:{nextStep:'Wait for QA'}});
  assert.equal(closed.closedSession,true);assert.equal(closed.taskCompleted,false);assert.match(closed.completionNote,/not completed/);
  assert.equal(overview(f.repo()).tasks[0].completion.state,'unknown');
  fs.writeFileSync(path.join(f.cwd,'change.js'),'export const a=1;');
  f.run('git add change.js && git commit -m fix');
  assert.equal(overview(f.repo()).tasks[0].completion.state,'unknown');
  git(f.cwd,'checkout','main');git(f.cwd,'merge','--ff-only','FRONT-801');
  const entry=overview(f.repo()).tasks[0];
  assert.equal(entry.completion.state,'candidate');assert.equal(entry.completion.confidence,'local_ancestry_only');
  assert.ok(entry.completion.pending.includes('nextStep'));assert.equal(entry.status,'open');assert.equal(entry.completion.automatic,false);
  const state=f.get().task,facts=localFacts(f.repo(),'FRONT-801');
  const remote={state:'checked',sameCommit:true,change:{state:'merged',head:facts.commit}};
  assert.equal(mergeAssessment(f.repo(),state,facts,remote).confidence,'provider_exact_commit');
  assert.equal(mergeAssessment(f.repo(),state,facts,{...remote,change:{...remote.change,head:'wrong'}}).confidence,'local_ancestry_only');
  assert.equal(mergeAssessment(f.repo(),state,facts,{...remote,change:{...remote.change,state:'open'}}).state,'unknown');
});

test('compound push uses only its own exit code; ambiguous directory and missing binding warn',t=>{
  const f=setup(t);
  const remote=path.join(path.dirname(f.cwd),'remote.git');git(path.dirname(f.cwd),'init','--bare',remote);
  git(f.cwd,'remote','add','origin',remote);
  assert.equal(f.run('true && git push -u origin FRONT-801').code,0);
  assert.ok(f.get().activity.some(x=>x.kind==='push'&&JSON.parse(x.item).outcome==='client_reported_success'));
  const failed=f.run('git push missing FRONT-801; true');
  assert.equal(failed.code,0);assert.match(failed.notice,/not verified/);
  assert.ok(f.get().activity.some(x=>x.kind==='push'&&JSON.parse(x.item).outcome==='attempted_unverified'));
  const ambiguous=f.run('cd .; node --test pass.test.mjs');
  assert.match(ambiguous.notice,/not recorded/);
  assert.equal(f.get().evidenceTotal,0);
});
