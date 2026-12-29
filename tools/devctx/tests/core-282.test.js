import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { repository } from '../src/core/repository.js';
import { taskOperation as task } from '../src/core/task.js';
import { memoryOperation as memory } from '../src/core/memory.js';
import { inferredTickets,branchTickets } from '../src/core/text.js';
import { dispatchHook } from '../src/core/dispatch.js';
import { registerRepo, overview, localFacts, resolveTaskRepo } from '../src/core/catalog.js';
import { remoteFacts, taskRemoteFacts } from '../src/core/remote.js';
const root=fileURLToPath(new URL('../',import.meta.url));
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const setup=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-282-'));
  const old=process.env.DEVCTX_CATALOG_DIR;process.env.DEVCTX_CATALOG_DIR=path.join(dir,'catalog');
  t.after(()=>{if(old===undefined)delete process.env.DEVCTX_CATALOG_DIR;else process.env.DEVCTX_CATALOG_DIR=old;fs.rmSync(dir,{recursive:true,force:true});});
  const create=(name,branch='main')=>{
    const cwd=path.join(dir,name);fs.mkdirSync(cwd);git(cwd,'init');git(cwd,'symbolic-ref','HEAD','refs/heads/'+branch);
    git(cwd,'config','user.name','Test');git(cwd,'config','user.email','test@example.invalid');
    fs.writeFileSync(path.join(cwd,'component.js'),'export const widget = 1;\n');git(cwd,'add','.');git(cwd,'commit','-m','Initial');
    return repository(cwd);
  };
  return {dir,create};
};
const event=(repo,session,hook_event_name,extra={})=>dispatchHook({cwd:repo.root,session_id:session,hook_event_name,...extra});
const edit=(file)=>({tool_name:'Edit',tool_input:{file_path:file}});
const bash=(command,response)=>({tool_name:'Bash',tool_input:{command},tool_response:response});
const start=(repo,ticket,nextStep)=>{registerRepo(repo);const result=task(repo,{action:'start',ticket,goal:'Fix '+ticket});return task(repo,{action:'save',taskId:result.task.taskId,expectedRevision:result.task.revision,update:{nextStep}}).task;};
test('ticket inference rejects paths, temporary IDs and URLs; supports actual branches',()=>{
  assert.deepEqual(inferredTickets('look at /tmp/claude-1000 and /work/FRONT-12/file.ts https://foo/FRONT-17 and FRONT-20'),['FRONT-20']);
  assert.deepEqual(inferredTickets('CLAUDE-1000'),[]);
  assert.deepEqual(branchTickets('feature/front-1549-fix'),['FRONT-1549']);
});
test('multi-repo hooks: deferred task ownership, before-edit warning, Vitest, compaction, commit and push',t=>{
  const {dir,create}=setup(t),a=create('remote-connect','CT-13362'),b=create('front ui kit','feature/FRONT-1549');
  const unrelated=start(a,'CT-13362','Do not mix');
  memory(b,{action:'save',key:'widget-trap',text:'Do not mutate widget directly; causes stale state.',outcome:'failed',evidence:'Regression reproduced',files:['component.js']});
  assert.equal(event(a,'window','UserPromptSubmit',{prompt:'Continuar FRONT-1549'}),null);
  assert.equal(task(a,{action:'list'}).total,1);
  const warning=event(a,'window','PreToolUse',edit(path.join(b.root,'component.js')));
  assert.match(warning,/widget-trap/);assert.match(warning,/FRONT-1549/);
  fs.writeFileSync(path.join(b.root,'component.js'),'export const widget = 2;\n');
  event(a,'window','PostToolUse',edit(path.join(b.root,'component.js')));
  const tasks=task(b,{action:'list'}).tasks;assert.equal(tasks.length,1);const id=tasks[0].taskId;
  task(b,{action:'save',taskId:id,expectedRevision:tasks[0].revision,update:{nextStep:'Verify widget'}});
  event(a,'window','PostToolUse',{...bash('cd "'+b.root+'" && pnpm exec vitest run',{exit_code:0,stdout:'Test Files  1 passed (1)\nTests  3 passed (3)'}),tool_use_id:'vitest'});
  const evidence=task(b,{action:'evidence',taskId:id});assert.equal(evidence.total,1);assert.equal(evidence.evidence[0].status,'passed');
  assert.match(event(a,'window','SessionStart',{source:'compact'}),/FRONT-1549[\s\S]*Verify widget/);
  assert.equal(task(a,{action:'get',taskId:unrelated.taskId}).activityTotal,0);
  git(b.root,'add','.');git(b.root,'commit','-m','Fix widget');
  event(a,'window','PostToolUse',bash('git -C "'+b.root+'" commit -m fix',{exit_code:0}));
  const bare=path.join(dir,'remote.git');git(dir,'init','--bare',bare);git(b.root,'remote','add','origin',bare);git(b.root,'push','-u','origin','feature/FRONT-1549');
  event(a,'window','PostToolUse',bash('cd "'+b.root+'" && git push',{exitCode:0}));
  const activity=task(b,{action:'activity',taskId:id}).activity;assert.ok(activity.some(x=>x.kind==='commit'));assert.ok(activity.some(x=>x.kind==='push'));
  assert.equal(localFacts(repository(b.root)).ahead,0);
  const board=overview(a);assert.equal(board.total,2);const entry=board.tasks.find(x=>x.ticket==='FRONT-1549');
  assert.equal(entry.nextStep,'Verify widget');assert.equal(entry.facts.commit,git(b.root,'rev-parse','HEAD'));assert.equal(entry.lastTest.freshness,'stale');
  // New window starts with no other memory and gets the same task.
  assert.match(event(a,'new-window','UserPromptSubmit',{prompt:'continue FRONT-1549'}),/Verify widget/);
});
test('real hook executable follows external file, never creates a ticket from a temp path',t=>{
  const {create}=setup(t),a=create('session'),b=create('work','FRONT-1586');
  const hook=(event,extra)=>execFileSync(process.execPath,[path.join(root,'scripts/claude-hook.js')],{input:JSON.stringify({cwd:a.root,session_id:'real',hook_event_name:event,...extra}),encoding:'utf8',env:process.env,timeout:6500});
  assert.equal(hook('UserPromptSubmit',{prompt:'Read /tmp/claude-1000/log'}),'');
  assert.equal(hook('UserPromptSubmit',{prompt:'FRONT-1586'}),'');
  assert.match(hook('PreToolUse',edit(path.join(b.root,'component.js'))),/FRONT-1586/);
  const output=hook('SessionStart',{source:'compact'});assert.match(output,/FRONT-1586/);
  assert.equal(task(a,{action:'list'}).total,0);assert.equal(task(b,{action:'list'}).total,1);
});
test('same ticket in two repos is one task; worktree branch selected for task ID',t=>{
  const {dir,create}=setup(t),a=create('one'),b=create('two','FRONT-99');
  const work=path.join(dir,'other checkout');git(a.root,'worktree','add','-b','FRONT-99',work);
  const other=repository(work),first=start(other,'FRONT-99','One'),second=start(b,'FRONT-99','Two');
  assert.equal(first.taskId,second.taskId);
  assert.equal(resolveTaskRepo(a,{action:'start',ticket:'FRONT-99'}).root,other.root);
  assert.equal(resolveTaskRepo(b,{action:'get',taskId:first.taskId}).root,b.root);
  assert.match(event(a,'multi','UserPromptSubmit',{prompt:'FRONT-99'}),/FRONT-99/);
  event(a,'multi','PreToolUse',edit(path.join(b.root,'component.js')));
  event(a,'multi','PostToolUse',edit(path.join(b.root,'component.js')));
  const state=task(b,{action:'get',taskId:second.taskId});
  assert.equal(state.repositories.length,2);
  assert.equal(state.activity.filter(x=>x.kind==='file').length,1);
});
test('remote status only when opted in, same commit required, never auto-completes',async t=>{
  const {create}=setup(t),a=create('one','FRONT-15');git(a.root,'remote','add','origin','https://github.com/example/project.git');
  const old=process.env.DEVCTX_REMOTE_STATUS;t.after(()=>{if(old===undefined)delete process.env.DEVCTX_REMOTE_STATUS;else process.env.DEVCTX_REMOTE_STATUS=old;});
  let calls=0;
  const fake=async()=>{calls++;return [{number:12,state:'MERGED',url:'https://github.com/example/project/pull/12',headRefName:a.branch,headRefOid:a.head,isCrossRepository:false,statusCheckRollup:[{conclusion:'SUCCESS'}]}];};
  const facts=localFacts(a);delete process.env.DEVCTX_REMOTE_STATUS;assert.equal((await remoteFacts(a,facts,fake)).state,'disabled');assert.equal(calls,0);
  process.env.DEVCTX_REMOTE_STATUS='true';const merged=await remoteFacts(a,facts,fake);assert.equal(merged.closure,'merged_needs_closure');assert.equal(merged.change.pipeline,'passed');
  assert.equal((await remoteFacts(a,{...facts,commit:'a'.repeat(40)},fake)).state,'no_matching_change');
  const skipped=async()=>[{...(await fake())[0],statusCheckRollup:[{conclusion:'SKIPPED'},{conclusion:'NEUTRAL'}]}];
  assert.equal((await remoteFacts(a,facts,skipped)).change.pipeline,'skipped_or_neutral');
  const limited=async()=>Array.from({length:50},(_,i)=>({number:i+1,state:'MERGED',headRefName:a.branch,headRefOid:a.head,isCrossRepository:false}));
  assert.equal((await remoteFacts(a,facts,limited)).state,'incomplete');
  assert.equal((await remoteFacts(a,facts,async()=>{throw new Error('not authorized')})).state,'unavailable');
  const saved=start(a,'FRONT-15','Await approval');
  await taskRemoteFacts(a,facts,saved.taskId,fake);
  const oldStatus=await taskRemoteFacts(a,facts,saved.taskId,async()=>{throw new Error('offline')});
  assert.equal(oldStatus.state,'unavailable');assert.equal(oldStatus.lastObserved.verification,'historical_not_current');assert.equal(oldStatus.lastObserved.change.state,'merged');
  assert.equal(task(a,{action:'get',taskId:saved.taskId}).task.status,'open');
});
test('stdio: three tools, get by ticket in other repo, overview and routed review',async t=>{
  const {create}=setup(t),a=create('session'),b=create('ui','FRONT-11'),saved=start(b,'FRONT-11','Review actual file');
  fs.writeFileSync(path.join(b.root,'component.js'),'export const widget = 3;\n');
  const client=new Client({name:'acceptance',version:'1'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'scripts/devctx-server.js')],cwd:a.root,env:{...process.env,DEVCTX_PROJECT_ROOT:a.root},stderr:'pipe'}));
  const call=async(name,args)=>{const response=await client.callTool({name,arguments:args});const value=JSON.parse(response.content[0].text);assert.equal(response.isError||false,false,JSON.stringify(value));return value;};
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name).sort(),['smart_memory','smart_review','smart_task']);
  const recovered=await call('smart_task',{action:'start',ticket:'FRONT-11'});assert.equal(recovered.repository,b.root);assert.equal(recovered.task.nextStep,'Review actual file');
  const board=await call('smart_task',{action:'overview'});assert.equal(board.tasks[0].taskId,saved.taskId);
  const review=await call('smart_review',{taskId:saved.taskId});assert.equal(review.repository,b.root);assert.equal(review.summary.filesChanged,1);
});
test('task board from ordinary prompt, actual checkout changes attribution, unknown files stay quiet',t=>{
  const {create}=setup(t),a=create('app','FRONT-71');
  const first=start(a,'FRONT-71','First task');
  assert.match(event(a,'win','UserPromptSubmit',{prompt:'FRONT-71'}),/First task/);
  git(a.root,'checkout','-b','FRONT-72');
  assert.match(event(a,'win','PostToolUse',bash('git switch -c FRONT-72',{exitCode:0})),/FRONT-72/);
  const b=repository(a.root);
  event(b,'win','PostToolUse',edit(path.join(a.root,'component.js')));
  assert.equal(task(b,{action:'get',taskId:first.taskId}).activityTotal,0);
  assert.match(event(b,'win','UserPromptSubmit',{prompt:'¿Dónde me quedé?'}),/FRONT-71[\s\S]*First task/);
  assert.equal(event(b,'win','PreToolUse',edit(path.join(b.root,'component.js'))),null);
});
test('GitLab MR and pipeline are associated with exact commit; stale pipeline not reused',async t=>{
  const {create}=setup(t),a=create('gitlab','FRONT-123');git(a.root,'remote','add','origin','git@gitlab.com:group/sub/project.git');
  const previous=process.env.DEVCTX_REMOTE_STATUS;process.env.DEVCTX_REMOTE_STATUS='true';
  t.after(()=>{if(previous===undefined)delete process.env.DEVCTX_REMOTE_STATUS;else process.env.DEVCTX_REMOTE_STATUS=previous;});
  let pipelineSha=a.head;
  const runner=async(_repo,command,args)=>{
    assert.equal(command,'glab');assert.equal(args[2],'gitlab.com');assert.match(args[3],/group%2Fsub%2Fproject/);
    if(args[3].endsWith('/5'))return {head_pipeline:{sha:pipelineSha,status:'success'}};
    return [{iid:5,state:'opened',source_branch:a.branch,source_project_id:1,target_project_id:1,sha:a.head,web_url:'https://gitlab.com/group/sub/project/-/merge_requests/5'}];
  };
  assert.equal((await remoteFacts(a,localFacts(a),runner)).change.pipeline,'success');
  pipelineSha='b'.repeat(40);assert.equal((await remoteFacts(a,localFacts(a),runner)).change.pipeline,'unknown');
});
test('five-ticket workday without markdown: cold resume retrieves why, failure, next and actual test result',t=>{
  const {create}=setup(t),hub=create('session');
  const apps=[create('app-one'),create('app-two'),create('app-three')];
  const expected=[];
  for(let i=0;i<5;i++){
    const repo=apps[i%apps.length],ticket='WORK-'+(100+i),session='work-'+i;
    git(repo.root,'checkout','-b',ticket);
    const working=repository(repo.root);
    event(hub,session,'UserPromptSubmit',{prompt:'Continue '+ticket});
    event(hub,session,'PreToolUse',edit(path.join(working.root,'component.js')));
    const row=task(working,{action:'list'}).tasks.find(x=>x.ticket===ticket);
    assert.ok(row);
    const why='Avoid rounding before conversion '+i,next='Check edge case '+i;
    task(working,{action:'save',taskId:row.taskId,expectedRevision:row.revision,update:{decisions:[why],attempts:['Previous approach failed '+i],nextStep:next,waitingFor:'QA '+i}});
    const file=path.join(working.root,'actual.test.mjs');
    fs.writeFileSync(file,"import test from 'node:test'; import assert from 'node:assert/strict'; test('actual',()=>assert.equal(1+1,2));\n");
    const env={...process.env};delete env.NODE_TEST_CONTEXT;
    const output=execFileSync(process.execPath,['--test',file],{cwd:working.root,encoding:'utf8',env});
    event(hub,session,'PostToolUse',{...bash('cd "'+working.root+'" && node --test actual.test.mjs',{exit_code:0,stdout:output}),tool_use_id:'run-'+i});
    expected.push({ticket,why,next,repo:working,id:row.taskId});
    event(hub,session,'Stop');
  }
  for(const [i,item] of expected.entries()){
    // Prior branches may be retained but not checked out. The stored
    // reasoning still returns, with evidence explicitly marked unavailable.
    const msg=event(hub,'cold-'+i,'UserPromptSubmit',{prompt:'Continuar '+item.ticket});
    assert.match(msg,new RegExp(item.why));assert.match(msg,new RegExp(item.next));assert.match(msg,/QA/);assert.match(msg,/Last test:.*passed/);
    const stored=task(repository(item.repo.root),{action:'get',taskId:item.id});
    assert.equal(stored.recentEvidence[0].status,'passed');
  }
  assert.equal(overview(hub).total,5);
});
test('unknown project key on shared branch remains silent without configured prefix',t=>{
  const {create}=setup(t),a=create('app');
  const previous=process.env.DEVCTX_TICKET_PREFIXES;delete process.env.DEVCTX_TICKET_PREFIXES;
  t.after(()=>{if(previous===undefined)delete process.env.DEVCTX_TICKET_PREFIXES;else process.env.DEVCTX_TICKET_PREFIXES=previous;});
  assert.equal(event(a,'unknown','UserPromptSubmit',{prompt:'Investigate RANDOM-42'}),null);
  assert.equal(event(a,'unknown','PreToolUse',edit(path.join(a.root,'component.js'))),null);
  assert.equal(task(a,{action:'list'}).total,0);
  process.env.DEVCTX_TICKET_PREFIXES='FRONT';
  event(a,'configured','UserPromptSubmit',{prompt:'FRONT-42'});
  assert.match(event(a,'configured','PreToolUse',edit(path.join(a.root,'component.js'))),/FRONT-42/);
  assert.equal(task(a,{action:'list'}).total,1);
});
