import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { repository } from '../src/core/repository.js';
import { openStore } from '../src/core/database.js';
import { taskOperation as task } from '../src/core/task.js';
import { memoryOperation as memory } from '../src/core/memory.js';
import { hashProjectPath } from '../src/global-memory/scrub.js';
import { parseTestCounts, summarizeTestRun } from '../src/utils/test-evidence.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const packageRoot=fileURLToPath(new URL('../',import.meta.url));
const version=JSON.parse(fs.readFileSync(path.join(packageRoot,'package.json'),'utf8')).version;
const catalog=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-core-test-catalog-'));
process.env.DEVCTX_CATALOG_DIR=catalog;
// This suite exercises the original on-disk v1 format and downgrade compatibility.
// Shared-store behaviour is exercised by core-282/283/284 and shared migration tests.
process.env.DEVCTX_STORAGE_MODE='legacy';
test.after(()=>fs.rmSync(catalog,{recursive:true,force:true}));
const clientEnv=fixture=>{
  const home=path.join(fixture.dir,'client-home');fs.mkdirSync(home,{recursive:true});
  return {...process.env,HOME:home,USERPROFILE:home,XDG_CONFIG_HOME:path.join(home,'.config')};
};
const git=(cwd,...args)=>execFileSync('git',args,{cwd,stdio:'pipe',encoding:'utf8'}).trim();
const fixture=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-28-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'repo');fs.mkdirSync(root);
  git(root,'init');git(root,'symbolic-ref','HEAD','refs/heads/main');git(root,'config','user.email','test@example.invalid');git(root,'config','user.name','Test');
  fs.writeFileSync(path.join(root,'.gitignore'),'.devctx/\n');
  fs.writeFileSync(path.join(root,'timer.js'),'export const timer = 1;\n');
  git(root,'add','.');git(root,'commit','-m','initial');
  return {dir,root,repo:repository(root)};
};
let serial=0;
const start=(repo,goal,ticket)=>task(repo,{action:'start',goal,ticket:ticket||(!repo.branch||repo.branch==='main'?'TST-'+(++serial):undefined)}).task;
const save=(repo,t,update)=>{task(repo,{action:'save',taskId:t.taskId,expectedRevision:t.revision,update});return task(repo,{action:'get',taskId:t.taskId}).task;};
const learn=(repo,key,text,extra={})=>memory(repo,{action:'save',key,text,outcome:'worked',evidence:'Observed on a real test fixture.',files:['timer.js'],...extra});
const get=(repo,key)=>memory(repo,{action:'get',key});
const worktree=({dir,root},name='feature')=>{
  const target=path.join(dir,name);git(root,'worktree','add','-b',name,target);return target;
};

test('resume A after B by stable ticket on main',t=>{
  const {repo}=fixture(t);
  const a=save(repo,start(repo,'Fix flaky timers'),{nextStep:'Check fake clock',decisions:['Use fake clock']});
  const b=save(repo,start(repo,'Build login'),{nextStep:'Add button',files:['timer.js']});
  assert.notEqual(a.taskId,b.taskId);
  const resumed=task(repo,{action:'start',ticket:a.ticket});
  assert.equal(resumed.resumed,true);assert.equal(resumed.task.taskId,a.taskId);assert.equal(resumed.task.nextStep,'Check fake clock');
  assert.deepEqual(task(repo,{action:'get',taskId:a.taskId}).task.files,[]);
});
test('resume translated goal by ticket, with unchanged stable identity',t=>{
  const {repo}=fixture(t);const original=save(repo,start(repo,'Fix flaky timers','APP-7'),{nextStep:'Check fake clock'});
  const resumed=task(repo,{action:'start',goal:'Arreglar temporizadores intermitentes APP-7'});
  assert.equal(resumed.task.taskId,original.taskId);assert.equal(resumed.task.nextStep,'Check fake clock');
});
test('feature branch identifies task across different prompts',t=>{
  const f=fixture(t), branch=worktree(f,'fix-timer');
  const repo=repository(branch), a=save(repo,start(repo,'Investigate crash'),{nextStep:'Try second approach'});
  const b=task(repo,{action:'start',goal:'Continuar con la corrección'});assert.equal(b.task.taskId,a.taskId);
});
test('worktrees share tasks and memory while fingerprints use the current worktree',t=>{
  const f=fixture(t); const original=save(f.repo,start(f.repo,'Fix timer','APP-9'),{nextStep:'Run tests'});
  learn(f.repo,'timer-fix','Use fake timers for flaky clock specs.');
  const other=worktree(f,'feature-APP-9');const repo=repository(other);
  assert.equal(repo.stateFile,f.repo.stateFile);
  assert.equal(task(repo,{action:'start',ticket:'APP-9'}).task.taskId,original.taskId);
  assert.equal(get(repo,'timer-fix').entry.freshness,'unchanged_files');
  fs.writeFileSync(path.join(other,'timer.js'),'changed');
  assert.equal(get(repo,'timer-fix').entry.freshness,'needs_review');
  assert.equal(get(f.repo,'timer-fix').entry.freshness,'unchanged_files');
});
test('reset archives task without deleting memory or evidence',t=>{
  const {repo}=fixture(t);
  const a=start(repo,'A task');
  learn(repo,'timers','Use fake timers.');
  const proof=task(repo,{action:'record_test',taskId:a.taskId,test:{command:'node --test',exitCode:0,counts:{total:1,executed:1,passed:1,failed:0}}});
  task(repo,{action:'reset',taskId:a.taskId,expectedRevision:a.revision});
  assert.equal(get(repo,'timers').entry.text,'Use fake timers.');
  const recovered=task(repo,{action:'get',taskId:a.taskId});
  assert.equal(recovered.task.status,'archived');assert.equal(recovered.recentEvidence[0].id,proof.evidence.id);
});
test('one-item checkpoints are persisted and empty arrays resolve questions and blockers',t=>{
  const {repo}=fixture(t);
  let a=start(repo,'Fix clock');a=save(repo,a,{questions:['Which runner?'],blockers:['Need QA'],decisions:['Use fake timers']});
  a=save(repo,a,{questions:[],blockers:[]});assert.deepEqual(a.questions,[]);assert.deepEqual(a.blockers,[]);
  a=save(repo,a,{nextStep:'Only one item'});assert.equal(a.nextStep,'Only one item');assert.deepEqual(a.decisions,['Use fake timers']);
  assert.equal(memory(repo,{action:'list'}).total,0);
});
test('checkpoint rejects implicit and stale writes across windows',t=>{
  const {repo}=fixture(t);const a=start(repo,'A task');
  start(repo,'B task');
  assert.throws(()=>task(repo,{action:'save',expectedRevision:1,update:{nextStep:'wrong'}}),/taskId/);
  const saved=save(repo,a,{nextStep:'right'});
  assert.throws(()=>save(repo,a,{nextStep:'stale'}),/Revision|revision/);
  assert.equal(task(repo,{action:'get',taskId:saved.taskId}).task.nextStep,'right');
});
test('no silent truncation for long lessons or 20 decisions',t=>{
  const {repo}=fixture(t);const decisions=Array.from({length:20},(_,i)=>'Decision '+i);
  const a=save(repo,start(repo,'Task'),{decisions});assert.equal(a.decisions.length,20);
  const text='Use timer. '.repeat(400);
  learn(repo,'long',text);
  assert.equal(get(repo,'long').entry.text,text);
});
test('memory supports exact duplicates, idempotency, revision, invalidation and deletion',t=>{
  const {repo}=fixture(t);
  const first=learn(repo,'timer-a','Use fake timers.');
  assert.equal(learn(repo,'timer-a','Use fake timers.').unchanged,true);
  assert.equal(learn(repo,'timer-b','Use fake timers.').duplicateOf,first.key);
  assert.throws(()=>learn(repo,'timer-a','Use manual clock instead.'),/Revision/);
  learn(repo,'timer-b','Use manual clock instead.',{expectedRevision:1});
  assert.equal(get(repo,'timer-a').entry.revision,2);assert.equal(get(repo,'timer-b').history.length,1);
  memory(repo,{action:'invalidate',key:'timer-a',expectedRevision:2,evidence:'Obsolete API'});
  assert.equal(get(repo,'timer-b').entry.recommendation,'avoid');
  memory(repo,{action:'delete',key:'timer-b',expectedRevision:3,evidence:'No longer needed'});
  assert.equal(get(repo,'timer-a').entry.text,'');
  assert.equal(get(repo,'timer-a').history.length,0);
});
test('failed and contradictory lessons are not silently recommended as successes',t=>{
  const {repo}=fixture(t);
  learn(repo,'timer-use','Use fake timers with flaky clock specs.',{symbols:['useTimer']});
  const second=learn(repo,'timer-no','Do not use fake timers with flaky clock specs.',{outcome:'failed',symbols:['useTimer']});
  assert.ok(second.possibleRelated.some(r=>r.possibleContradiction));
  const result=memory(repo,{action:'search',query:'flaky timers'});
  assert.equal(result.entries.find(e=>e.key==='timer-use').recommendation,'recheck');
  assert.equal(result.entries.find(e=>e.key==='timer-no').recommendation,'avoid');
});
test('recall supports technical bilingual query and exact file/symbol, avoids unrelated notes',t=>{
  const {repo}=fixture(t);
  learn(repo,'timer','Use fake timers for intermittent clock failures.',{symbols:['useClock']});
  learn(repo,'invoice','Format invoice date in UTC.',{files:[]});
  assert.deepEqual(memory(repo,{action:'search',query:'temporizadores intermitentes'}).entries.map(x=>x.key),['timer']);
  assert.deepEqual(memory(repo,{action:'search',symbols:['useClock']}).entries.map(x=>x.key),['timer']);
  assert.deepEqual(memory(repo,{action:'search',files:['timer.js']}).entries.map(x=>x.key),['timer']);
  assert.equal(memory(repo,{action:'search',query:'kubernetes pod'}).total,0);
});
test('global opt-in; dedup and update global notes, project scope isolation',t=>{
  const f=fixture(t);const repo={...f.repo,globalFile:path.join(f.dir,'global.sqlite'),globalLegacy:path.join(f.dir,'missing.db')};
  assert.throws(()=>memory(repo,{action:'list',scope:'global'}),/disabled/);
  repo.globalEnabled=true;
  const args={scope:'global',files:[]};
  learn(repo,'global-a','Use fake timers.',args);
  assert.equal(learn(repo,'global-b','Use fake timers.',args).duplicateOf,'global-a');
  learn(repo,'global-a','Use real clock only.',{...args,expectedRevision:1});
  assert.equal(memory(repo,{action:'search',scope:'global',query:'clock'}).total,1);
  assert.equal(memory(repo,{action:'list'}).total,0);
});
test('external evidence cannot claim verified run; detects stale snapshot, zero tests and failures',t=>{
  const f=fixture(t),a=start(f.repo,'Test');
  const record=(exitCode,output)=>task(f.repo,{action:'record_test',taskId:a.taskId,test:{command:'node --test',exitCode,output}}).evidence;
  const passed=record(0,'# tests 3\n# pass 3\n# fail 0');assert.equal(passed.status,'passed');assert.equal(passed.verification,'declared_not_observed');
  assert.equal(record(0,'no tests found').status,'no_tests');assert.equal(record(0,'ok').status,'completed_unverified');
  assert.equal(record(1,'# tests 1\n# pass 0\n# fail 1').status,'failed');
  fs.writeFileSync(path.join(f.root,'timer.js'),'changed');
  assert.equal(task(f.repo,{action:'evidence',taskId:a.taskId}).evidence.find(e=>e.id===passed.id).freshness,'stale');
});
test('memory rejects outside paths and symlink traversal',t=>{
  const f=fixture(t);fs.symlinkSync(f.dir,path.join(f.root,'escape'));
  assert.throws(()=>learn(f.repo,'unsafe','Test',{files:['../x']}),/outside/);
  assert.throws(()=>learn(f.repo,'unsafe','Test',{files:['escape/x']}),/outside/);
});
test('migrates 2.7 tasks, explicit knowledge, revisions, aliases, evidence and scoped global memory without changing originals',t=>{
  const f=fixture(t),legacyDir=path.join(f.root,'.devctx');fs.mkdirSync(legacyDir);
  const legacy=path.join(legacyDir,'state.sqlite'),db=new DatabaseSync(legacy);
  db.exec(`CREATE TABLE sessions(session_id,task_id,goal,status,next_step,branch_name,snapshot_json,unresolved_questions_json,blockers_json,created_at,updated_at);
  CREATE TABLE project_knowledge(key,kind,text,outcome,status,evidence,files_json,fingerprints_json,revision,recorded_at,updated_at);
  CREATE TABLE project_knowledge_revisions(knowledge_key,revision,snapshot_json);
  CREATE TABLE project_knowledge_aliases(alias_key,canonical_key);
  CREATE TABLE project_test_evidence(key,latest_json,previous_json);`);
  const date='2023-01-01T00:00:00.000Z';
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('session-1','task-1','Old task','in_progress','Next exact step','main',JSON.stringify({decisions:['one','two']}),'["question"]','[]',date,date);
  db.prepare('INSERT INTO project_knowledge VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('old-memory','reported_knowledge','Use fake timers','worked','active','evidence','[]','{}',2,date,date);
  db.prepare('INSERT INTO project_knowledge VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('noise','reported_completed','Waiting for QA','unverified','active','','[]','{}',1,date,date);
  db.prepare('INSERT INTO project_knowledge_revisions VALUES (?,?,?)').run('old-memory',1,JSON.stringify({text:'Previous wording',outcome:'partial',files_json:'[]'}));
  db.prepare('INSERT INTO project_knowledge_aliases VALUES (?,?)').run('old-alias','old-memory');
  db.prepare('INSERT INTO project_test_evidence VALUES (?,?,?)').run('old-test',JSON.stringify({status:'passed',command:'npm test',recordedAt:date}),null);
  db.close();
  const original=fs.readFileSync(legacy);
  const globalLegacy=path.join(f.dir,'global.db'), global=new DatabaseSync(globalLegacy);
  global.exec('CREATE TABLE entries(id,content,tags,project_hash,created_at,updated_at)');
  const insert=global.prepare('INSERT INTO entries VALUES (?,?,?,?,?,?)');
  insert.run(1,'Specific to this repo','[]',hashProjectPath(f.root),1,1);
  insert.run(2,'Private other repo','[]','other',1,1);
  insert.run(3,'Global general pattern','[]',null,1,1);global.close();
  const repo={...f.repo,globalEnabled:true,globalLegacy,globalFile:path.join(f.dir,'global-new.sqlite')};
  assert.equal(task(repo,{action:'start',taskId:'task-1'}).task.nextStep,'Next exact step');
  assert.deepEqual(task(repo,{action:'get',taskId:'task-1'}).task.questions,['question']);
  assert.equal(get(repo,'old-alias').entry.revision,2);
  assert.equal(get(repo,'old-memory').history[0].text,'Previous wording');
  assert.equal(memory(repo,{action:'list'}).total,2);
  assert.equal(memory(repo,{action:'list',scope:'global'}).total,1);
  assert.equal(get(repo,'noise').success,false);
  assert.deepEqual(fs.readFileSync(legacy),original);
  assert.equal(task(repo,{action:'list'}).total,1);
});
test('MCP server exposes exactly three tools and performs real stdio roundtrip',async t=>{
  const f=fixture(t);
  const transport=new StdioClientTransport({command:process.execPath,args:[path.join(packageRoot,'scripts/devctx-server.js')],cwd:f.root,env:{...process.env,DEVCTX_PROJECT_ROOT:f.root},stderr:'pipe'});
  const client=new Client({name:'core-test',version:'1'});
  t.after(async()=>client.close());
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name).sort(),['smart_memory','smart_review','smart_task']);
  const call=async(name,args)=>{const r=await client.callTool({name,arguments:args});return {result:JSON.parse(r.content[0].text),error:r.isError};};
  const a=(await call('smart_task',{action:'start',goal:'Fix timer',ticket:'APP-1'})).result.task;
  assert.ok(a.taskId);
  const saved=await call('smart_task',{action:'save',taskId:a.taskId,expectedRevision:a.revision,update:{nextStep:'Run tests'}});
  assert.equal(saved.result.task.nextStep,'Run tests');
  const invalid=await call('smart_task',{action:'get',taskId:a.taskId,goal:'ignored'});
  assert.equal(invalid.error,true);
  const review=await call('smart_review',{taskId:a.taskId});
  assert.equal(review.result.summary.filesChanged,0);
  assert.equal(review.result.summary.filesAnalyzed,0);
  assert.match(review.result.hints.join(' '),/no code was reviewed/i);
});

test('no-ticket prompts do not accidentally select a different task on main',t=>{
  const {repo}=fixture(t);const original=save(repo,start(repo,'Fix flaky timers'),{nextStep:'Continue timer test'});
  assert.throws(()=>task(repo,{action:'start',goal:'Arreglar temporizadores intermitentes'}),/ticket/);
  const resumed=task(repo,{action:'start',goal:'Arreglar temporizadores intermitentes',ticket:original.ticket});
  assert.equal(resumed.task.taskId,original.taskId);assert.equal(resumed.task.nextStep,'Continue timer test');
});
test('hook restores ticket, warns only for relevant file, tracks edit/commit/test without blocking',async t=>{
  const f=fixture(t);
  const {handleHook}=await import('../src/core/hooks.js');
  const event=(name,extra={},repo=repository(f.root))=>handleHook(repo,{session_id:'window-a',hook_event_name:name,...extra});
  const initial=event('UserPromptSubmit',{prompt:'Sigo con FRONT-1550'});
  assert.match(initial,/FRONT-1550/);
  const a=task(f.repo,{action:'list'}).tasks[0];
  const saved=save(f.repo,a,{nextStep:'Try real clock',waitingFor:'QA',questions:['Which test?']});
  learn(f.repo,'bad-timers','Fake timers deadlock network requests.',{outcome:'failed'});
  fs.writeFileSync(path.join(f.root,'other.js'),'other');
  const warning=event('PreToolUse',{tool_name:'Edit',tool_input:{file_path:path.join(f.root,'timer.js')}});
  assert.match(warning,/avoid.*bad-timers/);
  assert.equal(event('PreToolUse',{tool_name:'Edit',tool_input:{file_path:path.join(f.root,'other.js')}}),null);
  fs.unlinkSync(path.join(f.root,'other.js')); // keep the tested and resumed snapshots equal
  fs.writeFileSync(path.join(f.root,'timer.js'),'export const timer=2;');
  event('PostToolUse',{tool_name:'Edit',tool_input:{file_path:path.join(f.root,'timer.js')}});
  git(f.root,'add','timer.js');git(f.root,'commit','-m','Fix timer');
  const head=git(f.root,'rev-parse','HEAD');
  const testEvent={tool_name:'Bash',tool_use_id:'test-1',tool_input:{command:'npm test'},tool_response:{exit_code:0,stdout:'# tests 1\n# pass 1\n# fail 0'}};
  assert.equal(event('PostToolUse',testEvent),null);
  event('PostToolUse',testEvent);
  event('Stop');
  const result=task(repository(f.root),{action:'get',taskId:saved.taskId});
  assert.ok(result.activity.some(a=>a.kind==='file'&&a.item==='timer.js'));
  assert.ok(result.activity.some(a=>a.kind==='commit'&&a.item===head));
  assert.equal(result.evidenceTotal,1);assert.equal(result.recentEvidence[0].verification,'client_reported_execution');
  const other=worktree(f,'front-1550');
  const resumed=handleHook(repository(other),{session_id:'window-b',hook_event_name:'UserPromptSubmit',prompt:'Continue FRONT-1550'});
  assert.match(resumed,/Try real clock/);assert.match(resumed,/Waiting for: QA/);assert.match(resumed,/Last test: npm test/);
  assert.match(resumed,/Branch: main \(current: front-1550\)/);
  assert.match(resumed,/same snapshot/);
  fs.appendFileSync(path.join(other,'timer.js'),'\n// changed after test\n');
  const stale=handleHook(repository(other),{session_id:'window-b',hook_event_name:'UserPromptSubmit',prompt:'Continue FRONT-1550'});
  assert.match(stale,/passed.*stale; not current verification/);
  assert.match(event('PostToolUse',{tool_name:'Bash',tool_use_id:'compound',tool_input:{command:'npm test && git status'},tool_response:{exit_code:0}}),/exit code/);
  const compound=task(repository(f.root),{action:'get',taskId:saved.taskId});
  assert.equal(compound.evidenceTotal,2);
  assert.equal(compound.recentEvidence[0].status,'completed_unverified');
});
test('hook does not assign another ticket’s commit to previously bound ticket',async t=>{
  const f=fixture(t);const {handleHook}=await import('../src/core/hooks.js');
  const hook=(session,event,extra={})=>handleHook(repository(f.root),{session_id:session,hook_event_name:event,...extra});
  hook('same','UserPromptSubmit',{prompt:'FRONT-10'});
  const a=task(f.repo,{action:'list'}).tasks[0];
  hook('same','UserPromptSubmit',{prompt:'FRONT-11'});
  fs.writeFileSync(path.join(f.root,'timer.js'),'changed');git(f.root,'add','timer.js');git(f.root,'commit','-m','B work');
  hook('same','Stop');
  hook('same','UserPromptSubmit',{prompt:'FRONT-10'});
  hook('same','Stop');
  assert.equal(task(repository(f.root),{action:'get',taskId:a.taskId}).activityTotal,0);
});
test('hook CLI never blocks on malformed input and init preserves foreign hooks',t=>{
  const f=fixture(t);
  const script=path.join(packageRoot,'scripts','init-clients.js'),hook=path.join(packageRoot,'scripts','claude-hook.js');
  fs.mkdirSync(path.join(f.root,'.claude'));fs.writeFileSync(path.join(f.root,'.claude','settings.json'),JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'my-own-hook'}]}]}}));
  fs.writeFileSync(path.join(f.root,'CLAUDE.md'),'My instructions\n<!-- devctx:start -->\nold smart_turn\n<!-- devctx:end -->\nother');
  const env=clientEnv(f);
  execFileSync(process.execPath,[script,'--target',f.root,'--clients','claude'],{env});
  const settings=JSON.parse(fs.readFileSync(path.join(f.root,'.claude','settings.json'),'utf8'));
  assert.ok(settings.hooks.Stop.some(g=>g.hooks.some(h=>h.command==='my-own-hook')));
  assert.ok(settings.hooks.PreToolUse.some(g=>g.hooks.some(h=>h.command.includes('claude-hook.js'))));
  assert.match(fs.readFileSync(path.join(f.root,'CLAUDE.md'),'utf8'),/My instructions[\s\S]*smart_task[\s\S]*other/);
  assert.doesNotMatch(fs.readFileSync(path.join(f.root,'CLAUDE.md'),'utf8'),/smart_turn/);
  execFileSync(process.execPath,[script,'--target',f.root,'--clients','claude','--check'],{env});
  assert.equal(execFileSync(process.execPath,[hook],{input:'bad',encoding:'utf8',env}),'');
  git(f.root,'checkout','-b','FRONT-5');
  const context=JSON.parse(execFileSync(process.execPath,[hook],{input:JSON.stringify({cwd:f.root,session_id:'x',hook_event_name:'UserPromptSubmit',prompt:'FRONT-5'}),encoding:'utf8',env}));
  assert.match(context.hookSpecificOutput.additionalContext,/FRONT-5/);assert.equal(context.decision,undefined);
});
test('independent stdio server processes cannot overwrite concurrent changes',async t=>{
  const f=fixture(t);
  const clients=await Promise.all([0,1].map(async i=>{
    const transport=new StdioClientTransport({command:process.execPath,args:[path.join(packageRoot,'scripts/devctx-server.js')],cwd:f.root,env:{...process.env,DEVCTX_PROJECT_ROOT:f.root},stderr:'pipe'});
    const client=new Client({name:'concurrent-'+i,version:'1'});t.after(()=>client.close());await client.connect(transport);return client;
  }));
  const call=async(client,name,args)=>{const r=await client.callTool({name,arguments:args});return {body:JSON.parse(r.content[0].text),error:!!r.isError};};
  const creates=await Promise.all(clients.map(client=>call(client,'smart_task',{action:'start',ticket:'FRONT-2',goal:'Concurrent ticket'})));
  assert.ok(creates.every(result=>!result.error&&result.body.success),JSON.stringify(creates));
  assert.equal(creates[0].body.task.taskId,creates[1].body.task.taskId);
  const first=creates[0].body.task;
  const results=await Promise.all(clients.map((client,i)=>call(client,'smart_task',{action:'save',taskId:first.taskId,expectedRevision:1,update:{nextStep:'change '+i}})));
  assert.equal(results.filter(r=>!r.error).length,1);assert.equal(results.filter(r=>r.error).length,1);
  assert.match(results.find(r=>r.error).body.error,/revision conflict/i);
});

test('close session keeps open items; explicit completion requires resolution; preview reports its limit',t=>{
  const {repo}=fixture(t);const original=start(repo,'Close task');
  const pending=save(repo,original,{questions:['Still open'],waitingFor:'QA',nextStep:'A'.repeat(650)});
  const closed=task(repo,{action:'close',taskId:pending.taskId,expectedRevision:pending.revision});
  assert.equal(closed.closedSession,true);assert.equal(closed.task.status,'open');assert.deepEqual(closed.previewFields,['nextStep']);
  const full=task(repo,{action:'get',taskId:pending.taskId}).task;
  assert.equal(full.nextStep.length,650);assert.deepEqual(full.questions,['Still open']);
  assert.throws(()=>task(repo,{action:'close',taskId:full.taskId,expectedRevision:full.revision,update:{status:'completed'}}),/Resolve open/);
  const completed=task(repo,{action:'close',taskId:full.taskId,expectedRevision:full.revision,update:{status:'completed',questions:[],waitingFor:'',nextStep:''}});
  assert.equal(completed.task.status,'completed');
});
test('same text saved under alias preserves new evidence and duplicate status',t=>{
  const {repo}=fixture(t);learn(repo,'original','Use fake timers.');
  const result=learn(repo,'alias','Use fake timers.',{evidence:'Second independent observation.'});
  assert.equal(result.duplicateOf,'original');
  assert.equal(get(repo,'alias').aliasDetails.evidence,'Second independent observation.');
});
test('review reports potential affected callers/tests beyond raw diff and attaches evidence',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.join(f.root,'src'));fs.writeFileSync(path.join(f.root,'src','service.js'),'export const price = () => 1;\n');
  fs.writeFileSync(path.join(f.root,'src','consumer.js'),'import { price } from "./service.js";\nexport const value = price();\n');
  fs.writeFileSync(path.join(f.root,'src','service.test.js'),'import { price } from "./service.js";\nconsole.log(price());\n');
  git(f.root,'add','.');git(f.root,'commit','-m','Add callers');
  fs.writeFileSync(path.join(f.root,'src','service.js'),'export const price = () => 2;\n');
  const a=start(repository(f.root),'Review','APP-200');
  task(repository(f.root),{action:'record_test',taskId:a.taskId,test:{command:'npm test',exitCode:0,counts:{total:1,executed:1,passed:1,failed:0}}});
  const transport=new StdioClientTransport({command:process.execPath,args:[path.join(packageRoot,'scripts/devctx-server.js')],cwd:f.root,env:{...process.env,DEVCTX_PROJECT_ROOT:f.root},stderr:'pipe'});
  const client=new Client({name:'review-test',version:'1'});t.after(()=>client.close());await client.connect(transport);
  const response=await client.callTool({name:'smart_review',arguments:{taskId:a.taskId}});
  const body=JSON.parse(response.content[0].text);
  assert.equal(body.reviewPerformed,true);assert.equal(body.summary.filesAnalyzed,1);
  assert.match(JSON.stringify(body.files),/consumer\.js/);assert.match(JSON.stringify(body.files),/service\.test\.js/);
  assert.equal(body.verification.evidence[0].verification,'declared_not_observed');
});

test('closing one checkpoint can atomically save explicit lessons; invalid lesson rolls back task update',t=>{
  const {repo}=fixture(t),a=start(repo,'Close task with knowledge');
  const lesson={key:'timer-trap',text:'Retrying fake timers blocks the clock',outcome:'failed',evidence:'Regression failed',files:['timer.js']};
  const closed=task(repo,{action:'close',taskId:a.taskId,expectedRevision:a.revision,update:{nextStep:'Try real timers',lessons:[lesson]}});
  assert.equal(closed.knowledgeChanges[0].revision,1);
  assert.equal(get(repo,'timer-trap').entry.recommendation,'avoid');
  assert.throws(()=>task(repo,{action:'save',taskId:a.taskId,expectedRevision:closed.task.revision,update:{nextStep:'Should not persist',lessons:[{...lesson,text:'Rewrite without revision'}]}}),/Revision/);
  assert.equal(task(repo,{action:'get',taskId:a.taskId}).task.nextStep,'Try real timers');
});

test('legacy state under configured app root migrates with repository-relative file paths',t=>{
  const f=fixture(t),app=path.join(f.root,'apps','web');fs.mkdirSync(path.join(app,'.devctx'),{recursive:true});
  fs.writeFileSync(path.join(app,'timer.js'),'export const timer=1;');
  const db=new DatabaseSync(path.join(app,'.devctx','state.sqlite'));
  db.exec('CREATE TABLE project_knowledge(key,kind,text,outcome,status,evidence,files_json,fingerprints_json,revision,recorded_at,updated_at)');
  db.prepare('INSERT INTO project_knowledge VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('app-memory','reported_knowledge','Timer trap in app','failed','active','observed','["timer.js"]','{}',1,'2024-01-01','2024-01-01');db.close();
  const repo=repository(app);
  assert.deepEqual(get(repo,'app-memory').entry.files,['apps/web/timer.js']);
  assert.deepEqual(get(repository(f.root),'app-memory').entry.files,['apps/web/timer.js']);
});


test('optional navigation reports missing ripgrep without making it a core installation dependency', t=>{
  const {root}=fixture(t);
  const empty=path.join(root,'empty-path');fs.mkdirSync(empty);
  const env={...process.env,PATH:empty,DEVCTX_PROJECT_ROOT:root};
  // Avoid duplicate case-insensitive environment keys on Windows.
  for(const key of Object.keys(env)) if(key.toLowerCase()==='path'&&key!=='PATH') delete env[key];
  const nav=spawnSync(process.execPath,[path.join(packageRoot,'scripts/search-server.js')],{cwd:root,env,encoding:'utf8',timeout:10000});
  assert.equal(nav.status,1);
  assert.match(nav.stderr,/Optional navigation requires ripgrep/);
  const core=spawnSync(process.execPath,[path.join(packageRoot,'scripts/devctx-server.js'),'--version'],{cwd:root,env,encoding:'utf8',timeout:10000});
  assert.equal(core.status,0);assert.equal(core.stdout.trim(),version);
  assert.equal(JSON.parse(fs.readFileSync(path.join(packageRoot,'package.json'),'utf8')).dependencies['@vscode/ripgrep'],undefined);
});


test('Node spec runner output records counts without falsely treating zero or partial runs as passed', t=>{
  const {root}=fixture(t);
  const file=path.join(root,'sample.test.mjs');
  fs.writeFileSync(file,`import test from 'node:test';test('actual spec run',()=>{});`);
  const env={...process.env};delete env.NODE_TEST_CONTEXT;
  const observed=spawnSync(process.execPath,['--test','--test-reporter=spec',file],{cwd:root,env,encoding:'utf8',timeout:10000});
  assert.equal(observed.status,0);
  const counts=parseTestCounts(observed.stdout+observed.stderr);
  assert.deepEqual(counts,{format:'node-spec',total:1,passed:1,failed:0,executed:1});
  assert.equal(summarizeTestRun(observed.status,counts).status,'passed');
  assert.equal(summarizeTestRun(0,parseTestCounts('ℹ tests 0\nℹ pass 0\nℹ fail 0')).status,'no_tests');
  assert.equal(summarizeTestRun(0,parseTestCounts('ℹ tests 1')).status,'completed_unverified');
  assert.equal(summarizeTestRun(1,parseTestCounts('ℹ tests 1\nℹ pass 0\nℹ fail 1')).status,'failed');
});


const databaseWorker=async t=>{
  const env={...process.env};delete env.NODE_TEST_CONTEXT;
  const child=fork(path.join(packageRoot,'tests','fixtures','core-db-worker.mjs'),[],{env,stdio:['ignore','ignore','pipe','ipc']});
  t.after(()=>child.kill());
  const ready=await once(child,'message');assert.equal(ready[0].ready,true);
  return child;
};
const writeWorker=async(child,repo,worker,hook=false)=>{
  const response=once(child,'message');child.send({repo,worker,hook});return (await response)[0];
};
test('cold SQLite initialization survives repeated simultaneous independent-process writes', {timeout:30000}, async t=>{
  const f=fixture(t),workers=await Promise.all(Array.from({length:8},()=>databaseWorker(t)));
  for(let round=0;round<24;round++){
    const repo={...f.repo,stateFile:path.join(f.dir,'cold-'+round+'.sqlite')};
    const results=await Promise.all(workers.map((worker,i)=>writeWorker(worker,repo,i)));
    assert.ok(results.every(result=>result.ok),JSON.stringify({round,results}));
    const db=new DatabaseSync(repo.stateFile,{readOnly:true});
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'worker-%'").get().n,workers.length);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    } finally {db.close();}
  }
});
test('hook contention has a bounded wait; failed operations must not replay or persist', {timeout:10000}, async t=>{
  const {repo}=fixture(t);openStore(repo,'project',()=>{});
  const child=await databaseWorker(t),holder=new DatabaseSync(repo.stateFile);
  holder.exec('BEGIN IMMEDIATE');
  try {
    const result=await writeWorker(child,repo,0,true);
    assert.equal(result.ok,false);assert.equal(result.errcode&0xff,5);assert.ok(result.elapsedMs<2000,JSON.stringify(result));
  } finally {holder.exec('ROLLBACK');holder.close();}
  assert.equal((await writeWorker(child,repo,0)).ok,true);
  let calls=0;
  assert.throws(()=>openStore(repo,'project',db=>{calls++;db.prepare('INSERT INTO meta VALUES (?,?)').run('must-not-persist','x');throw Object.assign(new Error('simulated busy inside operation'),{errcode:5});}),/simulated busy/);
  assert.equal(calls,1);
  assert.equal(openStore(repo,'project',db=>db.prepare("SELECT 1 FROM meta WHERE key='must-not-persist'").get()),undefined);
});
test('unknown and unsupported databases remain unchanged when opening is refused',t=>{
  const f=fixture(t);
  for(const [name,sql,pattern] of [
    ['unknown','CREATE TABLE unrelated(value); INSERT INTO unrelated VALUES (1);',/Unknown database format/],
    ['unsupported',"CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES ('schema','99');",/Unsupported memory schema/],
  ]){
    const repo={...f.repo,stateFile:path.join(f.dir,name+'.sqlite')};const db=new DatabaseSync(repo.stateFile);db.exec(sql);db.close();
    const before=fs.readFileSync(repo.stateFile);
    assert.throws(()=>openStore(repo,'project',()=>{}),pattern);
    assert.deepEqual(fs.readFileSync(repo.stateFile),before);
  }
});
test('outcome filtering must never hide a contradictory active memory',t=>{
  const {repo}=fixture(t);
  learn(repo,'allow','Use fake timers with flaky clock specs.',{symbols:['useTimer']});
  learn(repo,'deny','Do not use fake timers with flaky clock specs.',{outcome:'failed',symbols:['useTimer']});
  const filtered=memory(repo,{action:'search',query:'flaky timers',outcome:'worked'});
  assert.equal(filtered.entries.length,1);assert.equal(filtered.entries[0].recommendation,'recheck');
  assert.ok(filtered.entries[0].possibleContradictions.some(hit=>hit.key==='deny'));
});
test('older traps remain visible in edit warnings despite newer benign notes',async t=>{
  const f=fixture(t);const {handleHook}=await import('../src/core/hooks.js');
  learn(f.repo,'old-failure','Do not use fake timers with flaky clock specs.',{outcome:'failed'});
  learn(f.repo,'old-trap','Remember the framework compatibility restriction.',{tags:['pitfall']});
  for(let i=0;i<12;i++)learn(f.repo,'ordinary-'+i,'Reference documentation number '+i+' for unrelated display labels.');
  openStore(f.repo,'project',db=>db.prepare("UPDATE memory SET updated='2000-01-01' WHERE id IN ('old-failure','old-trap')").run());
  const message=handleHook(f.repo,{session_id:'warning',hook_event_name:'PreToolUse',tool_name:'Edit',tool_input:{file_path:path.join(f.root,'timer.js')}});
  assert.match(message,/old-failure/);assert.match(message,/old-trap/);assert.equal(message.split('\n').length,2);
});
test('evidence tie uses insertion order and inconsistent counts never imply passed',t=>{
  const {repo}=fixture(t),a=start(repo,'Verify latest evidence');
  const record=(evidenceId,output)=>task(repo,{action:'record_test',taskId:a.taskId,test:{evidenceId,command:'node --test',exitCode:0,output}}).evidence;
  record('a-first','# tests 1\n# pass 1\n# fail 0');
  const second=record('z-second','# tests 1\n# pass 2\n# fail 0');assert.equal(second.status,'completed_unverified');
  openStore(repo,'project',db=>db.prepare("UPDATE evidence SET created='2026-01-01T00:00:00.000Z'").run());
  assert.equal(task(repo,{action:'get',taskId:a.taskId}).recentEvidence[0].id,'z-second');
  assert.equal(summarizeTestRun(null,parseTestCounts('# tests 1\n# pass 1\n# fail 0')).status,'completed_unverified');
  assert.equal(summarizeTestRun(0,parseTestCounts('# tests 0\n# pass 1\n# fail 0')).status,'completed_unverified');
});

test('changing branches suspends old ticket attribution until branch identity is resumed',async t=>{
  const f=fixture(t),{handleHook}=await import('../src/core/hooks.js');
  const hook=(event,extra={})=>handleHook(repository(f.root),{session_id:'branch-session',hook_event_name:event,...extra});
  hook('UserPromptSubmit',{prompt:'Work on FRONT-81'});
  const a=task(f.repo,{action:'list'}).tasks[0];
  git(f.root,'switch','-c','feature/FRONT-82');
  const edit={tool_name:'Edit',tool_input:{file_path:path.join(f.root,'timer.js')}};
  const bash={tool_name:'Bash',tool_use_id:'test-branch',tool_input:{command:'npm test'},tool_response:{exit_code:0,stdout:'# tests 1\n# pass 1\n# fail 0'}};
  fs.writeFileSync(path.join(f.root,'timer.js'),'export const timer=2;');hook('PostToolUse',edit);hook('PostToolUse',bash);
  const before=task(f.repo,{action:'get',taskId:a.taskId});assert.equal(before.activityTotal,0);assert.equal(before.evidenceTotal,0);
  assert.match(hook('UserPromptSubmit',{prompt:'Continue working'}),/FRONT-82/);
  const b=task(f.repo,{action:'list'}).tasks.find(row=>row.ticket==='FRONT-82');
  hook('PostToolUse',edit);hook('PostToolUse',bash);
  git(f.root,'add','timer.js');git(f.root,'commit','-m','Fix second ticket');const head=git(f.root,'rev-parse','HEAD');
  const current=repository(f.root),saved=task(current,{action:'save',taskId:b.taskId,expectedRevision:b.revision,update:{nextStep:'Review'}});
  hook('PostToolUse',{tool_name:'mcp__devctx__smart_task',tool_response:saved});
  const after=task(current,{action:'get',taskId:b.taskId});
  assert.ok(after.activity.some(row=>row.kind==='file'&&row.item==='timer.js'));
  assert.ok(after.activity.some(row=>row.kind==='commit'&&row.item===head));assert.equal(after.evidenceTotal,1);
  assert.equal(task(current,{action:'get',taskId:a.taskId}).activityTotal,0);
});
test('task creation rolls back if native session binding cannot be saved',async t=>{
  const {repo}=fixture(t),{handleHook}=await import('../src/core/hooks.js');
  openStore(repo,'project',db=>db.exec("CREATE TRIGGER reject_binding BEFORE INSERT ON client_bindings BEGIN SELECT RAISE(ABORT,'binding failure'); END;"));
  assert.throws(()=>handleHook(repo,{session_id:'broken',hook_event_name:'UserPromptSubmit',prompt:'Start FRONT-91'}),/binding failure/);
  assert.equal(task(repo,{action:'list'}).total,0);
  openStore(repo,'project',db=>db.exec('DROP TRIGGER reject_binding;'));
  assert.match(handleHook(repo,{session_id:'broken',hook_event_name:'UserPromptSubmit',prompt:'Start FRONT-91'}),/FRONT-91/);
  assert.equal(task(repo,{action:'list'}).total,1);
});

test('ambiguous ticket prompts do not create or pollute a task, explicit branch selects its ticket',async t=>{
  const f=fixture(t),{handleHook}=await import('../src/core/hooks.js');
  const a=start(f.repo,'First','FRONT-100'),b=start(f.repo,'Second','FRONT-101');
  assert.throws(()=>task(f.repo,{action:'start',goal:'Compare FRONT-100 and FRONT-101'}),/Multiple ticket/);
  const repo=repository(worktree(f,'feature-FRONT-100'));
  assert.equal(task(repo,{action:'start',branch:'feature-FRONT-101'}).task.taskId,b.taskId);
  const hook=(event,extra)=>handleHook(repo,{session_id:'ambiguous',hook_event_name:event,...extra});
  assert.match(hook('UserPromptSubmit',{prompt:'Continue FRONT-100'}),/FRONT-100/);
  assert.match(hook('UserPromptSubmit',{prompt:'Compare FRONT-100 with FRONT-101'}),/paused/);
  hook('PostToolUse',{tool_name:'Edit',tool_input:{file_path:path.join(repo.root,'timer.js')}});
  assert.equal(task(repo,{action:'get',taskId:a.taskId}).activityTotal,0);
  assert.match(hook('UserPromptSubmit',{prompt:'Continue FRONT-101'}),/FRONT-101/);
  assert.equal(task(repo,{action:'list'}).total,2);
});
test('migration resumes latest legacy session for a shared task ID without losing history',t=>{
  const f=fixture(t),dir=path.join(f.root,'.devctx');fs.mkdirSync(dir);
  const legacy=path.join(dir,'state.sqlite'),db=new DatabaseSync(legacy);
  db.exec('CREATE TABLE sessions(session_id,task_id,goal,status,next_step,branch_name,snapshot_json,created_at,updated_at)');
  const insert=db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)');
  insert.run('old','shared','Investigate APP-100','in_progress','Old next','fix-APP-100','{"decisions":["Keep previous detail"]}','2023-01-01','2023-01-01');
  insert.run('latest','shared','Investigate APP-100','in_progress','Latest next','fix-APP-100','{}','2023-02-01','2023-02-01');
  db.close();const original=fs.readFileSync(legacy);
  assert.equal(task(f.repo,{action:'start',ticket:'APP-100'}).task.nextStep,'Latest next');
  assert.equal(task(f.repo,{action:'start',ticket:'APP-100'}).task.taskId,'shared');
  const historical=task(f.repo,{action:'get',taskId:'old'}).task;
  assert.equal(historical.status,'archived');assert.deepEqual(historical.decisions,['Keep previous detail']);
  assert.equal(task(f.repo,{action:'list'}).total,2);
  assert.deepEqual(fs.readFileSync(legacy),original);
});
test('migration preserves canonical keys colliding with an alias from another worktree',t=>{
  const f=fixture(t),other=worktree(f,'migration-branch');
  for(const [root,key,txt,alias] of [[f.root,'original','Original fact','shared'],[other,'shared','Different fact',null]]) {
    const dir=path.join(root,'.devctx');fs.mkdirSync(dir);
    const db=new DatabaseSync(path.join(dir,'state.sqlite'));
    db.exec('CREATE TABLE project_knowledge(key,kind,text,outcome,status,evidence,files_json,fingerprints_json,revision,recorded_at,updated_at); CREATE TABLE project_knowledge_aliases(alias_key,canonical_key)');
    db.prepare('INSERT INTO project_knowledge VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(key,'reported_knowledge',txt,'worked','active','evidence','[]','{}',1,'2023-01-01','2023-01-01');
    if(alias)db.prepare('INSERT INTO project_knowledge_aliases VALUES (?,?)').run(alias,key);
    db.close();
  }
  const entries=memory(repository(f.root),{action:'list'}).entries;
  assert.equal(entries.length,2);
  const second=entries.find(e=>e.text==='Different fact');
  assert.ok(second.key.startsWith('shared:legacy:'));
  assert.equal(get(f.repo,'shared').entry.text,'Original fact');
  assert.equal(get(f.repo,second.key).entry.text,'Different fact');
});
test('invalid legacy snapshots roll back the entire import, preserving sources and permitting repair',t=>{
  const f=fixture(t),dir=path.join(f.root,'.devctx');fs.mkdirSync(dir);
  const legacy=path.join(dir,'state.sqlite'),db=new DatabaseSync(legacy);
  db.exec('CREATE TABLE sessions(session_id,task_id,goal,status,next_step,branch_name,snapshot_json,created_at,updated_at)');
  const insert=db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)');
  insert.run('good','good','APP-200 valid','in_progress','Next','main','{}','2023-01-01','2023-02-01');
  insert.run('bad','bad','APP-201 invalid','in_progress','Next','main','invalid JSON','2023-01-01','2023-01-01');
  db.close();const original=fs.readFileSync(legacy);
  assert.throws(()=>task(f.repo,{action:'list'}),/JSON/);
  assert.deepEqual(fs.readFileSync(legacy),original);
  const target=new DatabaseSync(f.repo.stateFile,{readOnly:true});
  assert.equal(target.prepare("SELECT count(*) n FROM sqlite_master WHERE name='tasks'").get().n,0);target.close();
  const repaired=new DatabaseSync(legacy);repaired.prepare("UPDATE sessions SET snapshot_json='{}' WHERE session_id='bad'").run();repaired.close();
  assert.equal(task(f.repo,{action:'list'}).total,2);
  assert.equal(task(f.repo,{action:'list'}).total,2);
  assert.equal(openStore(f.repo,'project',db=>db.prepare('SELECT count(*) n FROM imports').get().n),1);
});
test('all memory read paths flag contradictory notes; aliases are searchable and casing is not deduplicated',t=>{
  const {repo}=fixture(t);
  learn(repo,'allow','Use fake timers with flaky clock specs.',{symbols:['useTimer']});
  learn(repo,'different-name','Use fake timers with flaky clock specs.',{symbols:['useTimer']});
  learn(repo,'deny','Do not use fake timers with flaky clock specs.',{symbols:['useTimer'],outcome:'failed'});
  assert.equal(memory(repo,{action:'search',query:'different-name'}).entries[0].key,'allow');
  assert.equal(memory(repo,{action:'list',outcome:'worked'}).entries[0].recommendation,'recheck');
  assert.equal(get(repo,'allow').entry.recommendation,'recheck');
  learn(repo,'upper','Set mode to ENABLED.');learn(repo,'lower','Set mode to enabled.');
  assert.notEqual(get(repo,'upper').entry.key,get(repo,'lower').entry.key);
});
test('memory linked to passing historical evidence becomes recheck after snapshot changes; failed proof cannot support worked',t=>{
  const f=fixture(t),a=start(f.repo,'Evidence');
  const record=exitCode=>task(f.repo,{action:'record_test',taskId:a.taskId,test:{command:'npm test',exitCode,counts:{total:1,executed:1,passed:exitCode?0:1,failed:exitCode?1:0}}}).evidence;
  const failed=record(1),passed=record(0);
  assert.throws(()=>learn(f.repo,'bad-proof','Use fake timers',{evidenceId:failed.id}),/non-passing/);
  learn(f.repo,'good-proof','Use fake timers',{evidenceId:passed.id});
  assert.equal(get(f.repo,'good-proof').entry.linkedEvidence.verification,'declared_not_observed');
  assert.equal(get(f.repo,'good-proof').entry.recommendation,'candidate');
  fs.writeFileSync(path.join(f.root,'untracked-config.json'),'{}');
  assert.equal(get(f.repo,'good-proof').entry.freshness,'unchanged_files');
  assert.equal(get(f.repo,'good-proof').entry.linkedEvidence.freshness,'stale');
  assert.equal(get(f.repo,'good-proof').entry.recommendation,'recheck');
  assert.equal(memory(f.repo,{action:'list'}).entries[0].recommendation,'recheck');
});
test('technical bilingual retrieval distinguishes discounts, rounding, and timezones',t=>{
  const {repo}=fixture(t);
  learn(repo,'discount-round','Round discounts before serializing decimal currency amounts.');
  learn(repo,'date-timezone','Normalize invoice date timezone before pagination.',{files:[]});
  assert.equal(memory(repo,{action:'search',query:'redondeo descuentos'}).entries[0].key,'discount-round');
  assert.equal(memory(repo,{action:'search',query:'fecha factura zona horaria'}).entries[0].key,'date-timezone');
  assert.equal(memory(repo,{action:'search',query:'autenticacion permisos'}).total,0);
});
test('client failure event is recorded as failed even with missing exit code',async t=>{
  const f=fixture(t),{handleHook}=await import('../src/core/hooks.js');
  const hook=(event,extra)=>handleHook(repository(f.root),{session_id:'failure',hook_event_name:event,...extra});
  hook('UserPromptSubmit',{prompt:'FRONT-400'});
  hook('PostToolUseFailure',{tool_name:'Bash',tool_input:{command:'npm test'},error:'Test command failed to execute'});
  const a=task(f.repo,{action:'start',ticket:'FRONT-400'}).task;
  const proof=task(f.repo,{action:'evidence',taskId:a.taskId}).evidence[0];
  assert.equal(proof.status,'failed');assert.equal(proof.exitCode,null);assert.equal(proof.clientFailureEvent,true);
});
test('SIGKILL during an uncommitted checkpoint keeps the earlier durable task and memory', {timeout:15000},async t=>{
  const f=fixture(t),a=save(f.repo,start(f.repo,'Crash safe'),{nextStep:'Committed step'});
  learn(f.repo,'durable','An earlier durable lesson');
  const {spawn}=await import('node:child_process');
  const moduleUrl=new URL('../src/core/database.js',import.meta.url).href;
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {openStore} from ${JSON.stringify(moduleUrl)};
    openStore(${JSON.stringify(f.repo)},'project',db=>{
      db.prepare('UPDATE tasks SET revision=999 WHERE id=?').run(${JSON.stringify(a.taskId)});
      db.prepare('DELETE FROM memory').run();
      process.stdout.write('transaction open\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
    });
  `],{stdio:['ignore','pipe','pipe']});
  t.after(()=>child.kill('SIGKILL'));
  const ready=await once(child.stdout,'data');assert.match(String(ready[0]),/transaction open/);
  const exit=once(child,'exit');child.kill('SIGKILL');await exit;
  const restored=task(f.repo,{action:'get',taskId:a.taskId});
  assert.equal(restored.task.revision,a.revision);assert.equal(restored.task.nextStep,'Committed step');
  assert.equal(get(f.repo,'durable').entry.text,'An earlier durable lesson');
  assert.equal(openStore(f.repo,'project',db=>db.prepare('PRAGMA integrity_check').get().integrity_check),'ok');
  assert.equal(openStore(f.repo,'project',db=>db.prepare('PRAGMA foreign_key_check').all()).length,0);
});
test('hook process has an external deadline even when a legacy SQLite reader is blocked', {timeout:15000},t=>{
  const f=fixture(t),dir=path.join(f.root,'.devctx');fs.mkdirSync(dir);
  git(f.root,'checkout','-b','FRONT-500');
  const legacy=new DatabaseSync(path.join(dir,'state.sqlite'));
  legacy.exec('CREATE TABLE sessions(session_id); BEGIN EXCLUSIVE');
  try{
    const begin=Date.now();
    const result=spawnSync(process.execPath,[path.join(packageRoot,'scripts','claude-hook.js')],{
      input:JSON.stringify({cwd:f.root,session_id:'blocked',hook_event_name:'UserPromptSubmit',prompt:'FRONT-500'}),encoding:'utf8',timeout:7000,
    });
    assert.equal(result.status,0);assert.equal(result.stdout,'');
    assert.ok(Date.now()-begin<6000,'Hook must return before its client timeout');
  }finally{legacy.exec('ROLLBACK');legacy.close();}
  assert.equal(task(f.repo,{action:'list'}).total,0);
});
test('similar but unrelated per-file knowledge does not create contradictions',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.root,'discount.js'),'export const discount=1');
  learn(f.repo,'timer-use','Use cached configuration for the hook.',{files:['timer.js']});
  const result=learn(f.repo,'discount-no','Do not use cached configuration for the hook.',{files:['discount.js'],outcome:'failed'});
  assert.equal(result.possibleRelated.length,0);
  assert.equal(get(f.repo,'timer-use').entry.recommendation,'candidate');
});
test('managed client config selects its actual linked worktree but never an unrelated repository',t=>{
  const f=fixture(t),other=worktree(f,'feature-FRONT-777'),unrelated=fixture(t);
  const script=path.join(packageRoot,'scripts','init-clients.js');
  execFileSync(process.execPath,[script,'--target',f.root,'--clients','all'],{env:clientEnv(f)});
  const config=JSON.parse(fs.readFileSync(path.join(f.root,'.mcp.json'),'utf8'));
  assert.equal(config.mcpServers.devctx.env.DEVCTX_PREFER_CWD_WORKTREE,'true');
  assert.match(fs.readFileSync(path.join(f.root,'.codex/config.toml'),'utf8'),/--prefer-cwd-worktree/);
  const run=cwd=>JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',
    `import {repository} from ${JSON.stringify(new URL('../src/core/repository.js',import.meta.url).href)}; console.log(JSON.stringify(repository()));`],
    {cwd,encoding:'utf8',env:{...process.env,...config.mcpServers.devctx.env}}));
  assert.equal(run(other).root,other);
  assert.equal(run(other).stateFile,f.repo.stateFile);
  assert.equal(run(unrelated.root).root,f.root);
  assert.equal(run(unrelated.root).stateFile,f.repo.stateFile);
});
test('doctor distinguishes unsupported schema from healthy without modifying database',t=>{
  const f=fixture(t);
  openStore(f.repo,'project',()=>{});
  const script=path.join(packageRoot,'scripts','doctor-state.js');
  const inspect=()=>JSON.parse(execFileSync(process.execPath,[script],{cwd:f.root,encoding:'utf8'}));
  assert.equal(inspect().project.status,'healthy');
  const db=new DatabaseSync(f.repo.stateFile);
  db.exec("UPDATE meta SET value='99' WHERE key='schema'");db.close();
  const original=fs.readFileSync(f.repo.stateFile);
  assert.equal(inspect().project.status,'unsupported_schema');
  assert.deepEqual(fs.readFileSync(f.repo.stateFile),original);
});
test('common technical labels do not masquerade as ticket identifiers',t=>{
  const {repo}=fixture(t);
  const a=task(repo,{action:'start',goal:'Fix UTF-8 conversion and SHA-256 in FRONT-800'}).task;
  assert.equal(a.ticket,'FRONT-800');
  assert.equal(task(repo,{action:'start',goal:'Continuar FRONT-800 con HTTP-2'}).task.taskId,a.taskId);
  assert.throws(()=>task(repo,{action:'start',branch:'fix-FRONT-801',goal:'Continue FRONT-800'}),/Multiple ticket/);
  assert.throws(()=>task(repo,{action:'start',goal:'Fix UTF-8'}),/Shared\/default branch/);
});

test('indexed memory stays accurate across old SQLite writers, rollback, migration, deletion and filters',t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(f.repo.stateFile),{recursive:true});
  const old=new DatabaseSync(f.repo.stateFile);
  // Construct a pre-index 2.8 store, not a fresh schema.
  old.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO meta VALUES (\'schema\',\'1\'); CREATE TABLE memory(id TEXT PRIMARY KEY,body TEXT NOT NULL,revision INTEGER NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL)');
  const at='2025-01-01',body={text:'Clock cancellation requires fake timers',status:'active',outcome:'failed',evidence:'Observed',files:['timer.js'],symbols:['useClock'],fingerprints:{}};
  old.prepare('INSERT INTO memory VALUES (?,?,?,?,?)').run('legacy',JSON.stringify(body),1,at,at);
  old.close();
  assert.equal(memory(f.repo,{action:'search',query:'fake timers'}).entries[0].key,'legacy');
  assert.equal(memory(f.repo,{action:'search',symbols:['useClock']}).total,1);
  const writer=new DatabaseSync(f.repo.stateFile);
  writer.prepare('UPDATE memory SET body=?,revision=2 WHERE id=?').run(JSON.stringify({...body,text:'Validate discounts before rounding',symbols:['applyDiscount'],files:['discount.js']}),'legacy');
  writer.close();
  assert.equal(memory(f.repo,{action:'search',symbols:['useClock']}).total,0);
  assert.equal(memory(f.repo,{action:'search',query:'fake timers'}).total,0);
  assert.equal(memory(f.repo,{action:'search',query:'redondeo descuentos'}).entries[0].key,'legacy');
  assert.throws(()=>openStore(f.repo,'project',db=>{
    db.prepare('UPDATE memory SET body=? WHERE id=?').run(JSON.stringify({...body,symbols:['rolledBack']}),'legacy');
    throw new Error('rollback');
  }),/rollback/);
  assert.equal(memory(f.repo,{action:'search',symbols:['rolledBack']}).total,0);
  assert.equal(memory(f.repo,{action:'search',symbols:['applyDiscount']}).total,1);
  memory(f.repo,{action:'delete',key:'legacy',expectedRevision:2,evidence:'Obsolete'});
  assert.equal(memory(f.repo,{action:'search',query:'redondeo descuentos'}).total,0);
  assert.equal(memory(f.repo,{action:'list',status:'deleted'}).total,1);
  assert.equal(memory(f.repo,{action:'list'}).total,1);
});

test('scoped recall excludes lexical lookalikes and falls back explicitly for unknown scope',t=>{
  const {repo}=fixture(t);
  learn(repo,'timers','Avoid timer retry when requests fail',{files:['timer.js'],symbols:['useTimer'],outcome:'failed'});
  learn(repo,'other','Avoid timer retry when requests fail',{files:['other.js'],symbols:['useOther'],outcome:'failed'});
  const result=memory(repo,{action:'search',query:'timer retry',files:['timer.js']});
  assert.deepEqual(result.entries.map(e=>e.key),['timers']);
  assert.match(result.retrieval,/context first/);
  const fallback=memory(repo,{action:'search',query:'timer retry',files:['missing.js']});
  assert.equal(fallback.total,2);assert.match(fallback.retrieval,/fallback/);
});

test('resuming a ticket proactively returns compact decisions, attempts and relevant historical traps',async t=>{
  const f=fixture(t);
  const a=save(f.repo,start(f.repo,'Resume context','CTX-91'),{files:['timer.js'],symbols:['useClock'],nextStep:'Review retry',decisions:['First','Second','Keep retry bound'],attempts:['Unsafe retry deadlocked'],questions:['Pending question']});
  learn(f.repo,'timer-trap','Avoid unbounded retry on timer',{outcome:'failed'});
  learn(f.repo,'wrong-context','Avoid unrelated retry',{files:['other.js'],outcome:'failed'});
  const resumed=task(f.repo,{action:'start',ticket:a.ticket});
  assert.deepEqual(resumed.resumeContext.decisions,{items:['Second','Keep retry bound'],total:3});
  assert.deepEqual(resumed.resumeContext.previewFields,['decisions']);
  assert.equal(resumed.resumeContext.memoryWarnings[0].key,'timer-trap');
  assert.equal(resumed.resumeContext.memoryWarnings.length,1);
  const {handleHook}=await import('../src/core/hooks.js');
  const message=handleHook(f.repo,{session_id:'context',hook_event_name:'UserPromptSubmit',prompt:'Continue CTX-91'});
  assert.match(message,/Decision: Keep retry bound/);assert.match(message,/Previous attempt: Unsafe retry deadlocked/);
  assert.match(message,/avoid \[timer-trap\]/);assert.doesNotMatch(message,/wrong-context/);
});
test('reading a different task through MCP never changes the active hook binding',async t=>{
  const f=fixture(t),{handleHook}=await import('../src/core/hooks.js');
  const hook=(event,extra={})=>handleHook(f.repo,{session_id:'window',hook_event_name:event,...extra});
  hook('UserPromptSubmit',{prompt:'CTX-101'});
  const a=task(f.repo,{action:'start',ticket:'CTX-101'}).task,b=start(f.repo,'Other task','CTX-102');
  hook('PostToolUse',{tool_name:'mcp__devctx__smart_task',tool_input:{action:'get',taskId:b.taskId},tool_response:task(f.repo,{action:'get',taskId:b.taskId})});
  hook('PostToolUse',{tool_name:'Edit',tool_input:{file_path:path.join(f.root,'timer.js')}});
  assert.equal(task(f.repo,{action:'get',taskId:a.taskId}).activityTotal,1);
  assert.equal(task(f.repo,{action:'get',taskId:b.taskId}).activityTotal,0);
});

test('indexed duplicate candidates still require exact full content, even after a long common prefix',t=>{
  const {repo}=fixture(t),prefix='Currency validation must check the same invariant. '.repeat(5);
  assert.equal(learn(repo,'prefix-a',prefix+'alpha').key,'prefix-a');
  assert.equal(learn(repo,'prefix-b',prefix+'beta').key,'prefix-b');
  assert.equal(learn(repo,'prefix-alias',prefix+'alpha').duplicateOf,'prefix-a');
  assert.equal(memory(repo,{action:'list'}).total,2);
});

test('legacy Git options preserve repository identity, worktree continuity and isolation',t=>{
  const f=fixture(t),unrelated=fixture(t);
  const target=path.join(f.dir,'linked tree ñ');
  git(f.root,'worktree','add','-b','legacy-feature',target);
  const nested=path.join(target,'subdirectory');fs.mkdirSync(nested);
  // Simulate the option support of older Git; delegate all supported queries
  // to real Git (including its relative common-directory paths).
  let fallbacks=0;
  const legacy=(cwd,args)=>{
    assert.ok(!args.some(arg=>arg.startsWith('--path-format')));
    if(args[0]==='worktree'&&args.includes('-z'))throw Object.assign(new Error('unknown switch z'),{status:129});
    let output=execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'});
    if(args.includes('worktree')&&args.includes('list')){
      fallbacks++;
      // A stale or misleading path must never be treated as this repo.
      output+='\nworktree '+unrelated.root+'\nHEAD '+unrelated.repo.head+'\nbranch refs/heads/main\n\n';
    }
    return output;
  };
  const root=repository(f.root,legacy),linked=repository(nested,legacy);
  assert.equal(root.root,f.root);assert.equal(linked.root,target);
  assert.equal(root.stateFile,linked.stateFile);
  assert.deepEqual(new Set(root.worktrees),new Set([f.root,target]));
  assert.deepEqual(new Set(linked.worktrees),new Set([f.root,target]));
  const original=save(root,start(root,'Legacy Git continuity','OLD-25'),{nextStep:'Continue on linked worktree'});
  learn(root,'legacy-git','Preserve old Git projects.');
  assert.equal(task(linked,{action:'start',ticket:'OLD-25'}).task.taskId,original.taskId);
  assert.equal(get(linked,'legacy-git').entry.text,'Preserve old Git projects.');
  assert.equal(memory(unrelated.repo,{action:'list'}).total,0);
  assert.equal(fallbacks,2);
  assert.throws(()=>repository(f.root,(cwd,args)=>{
    if(args[0]==='worktree')throw Object.assign(new Error('timed out'),{code:'ETIMEDOUT'});
    return legacy(cwd,args);
  }),/timed out/);
});

test('missing test binaries fail early with actionable guidance, without changing core availability',t=>{
  const {root}=fixture(t),empty=path.join(root,'empty-path');fs.mkdirSync(empty);
  const env={...process.env};
  for(const key of Object.keys(env))if(key.toLowerCase()==='path')delete env[key];
  env.PATH=empty;
  const result=spawnSync(process.execPath,[path.join(packageRoot,'tests','check-prerequisites.mjs')],{cwd:root,env,encoding:'utf8'});
  assert.equal(result.status,1);assert.match(result.stderr,/Missing\/unavailable: git, rg/);
  assert.match(result.stderr,/npm run test:core do not require ripgrep/);
});

test('2.8.1: redact credential variants across task, lesson, evidence and global writes',t=>{
  const f=fixture(t),repo={...f.repo,globalEnabled:true,globalFile:path.join(f.dir,'global.sqlite'),globalLegacy:path.join(f.dir,'missing.db')};
  // Invented tokens, never actual credentials.
  const secrets=['sk-ant-'+ 'A'.repeat(30),'glpat-'+ 'B'.repeat(24),'P@ss with space!','fakePassword456','testBearer'+ 'C'.repeat(20)];
  const text='Provider '+secrets[0]+'; '+secrets[1]+'; password="'+secrets[2]+'"; password='+secrets[3]+'; Authorization: Bearer '+secrets[4];
  const started=task(repo,{action:'start',ticket:'APP-981',goal:text});
  assert.ok(started.redactionWarning);
  const a=started.task;
  const checkpoint=task(repo,{action:'save',taskId:a.taskId,expectedRevision:a.revision,update:{nextStep:text,decisions:[text],attempts:[text],lessons:[{key:'redaction',text,evidence:text,outcome:'failed',tags:[text]}]}});
  assert.ok(checkpoint.redactionWarning);
  const evidence=task(repo,{action:'record_test',taskId:a.taskId,test:{command:'npm test --token '+secrets[1],exitCode:0,output:'Tests  1 passed (1)\n'+text}});
  assert.equal(evidence.evidence.status,'passed');assert.ok(evidence.redactionWarning);
  const global=learn(repo,'global-redaction',text,{scope:'global',files:[],evidence:text,tags:[text]});
  assert.ok(global.redactionWarning);
  assert.throws(()=>learn(repo,secrets[0],'Unsafe identifier'),/Potential secret/);
  assert.throws(()=>learn(repo,'unsafe-anchor','Unsafe anchor',{symbols:[secrets[1]]}),/Potential secret/);
  const payloads=[task(repo,{action:'get',taskId:a.taskId}),get(repo,'redaction'),memory(repo,{action:'get',scope:'global',key:'global-redaction'}),evidence];
  for(const scope of ['project','global'])openStore(repo,scope,db=>{
    for(const table of ['tasks','memory','aliases','revisions','evidence']){
      payloads.push(db.prepare('SELECT * FROM '+table).all());
    }
  });
  const serialized=JSON.stringify(payloads);
  for(const secret of secrets)assert.ok(!serialized.includes(secret),'fake credential persisted or returned');
  assert.match(serialized,/REDACTED/);
});

test('2.8.1: lexical recall recognizes plurals, inflections and Spanish technical vocabulary after reindex',t=>{
  const {repo}=fixture(t);
  learn(repo,'ui-behavior','The dropdown closes when the button loses focus.',{files:[]});
  learn(repo,'database-problem','SQLite crashes during transaction rollback.',{files:[]});
  learn(repo,'unrelated','Use a different CSS breakpoint for the menu.',{files:[]});
  openStore(repo,'project',db=>{
    db.exec("DELETE FROM memory_lexical; DELETE FROM memory_lexical_dirty; DELETE FROM meta WHERE key='memory_lexical_index_v2'; INSERT OR REPLACE INTO meta VALUES ('memory_lexical_index_v1','1')");
  });
  for(const [query,key] of [['dropdowns closing','ui-behavior'],['sqlite crash','database-problem'],['desplegable cierra botón','ui-behavior'],['sqlite cuelgues','database-problem']]){
    assert.equal(memory(repo,{action:'search',query}).entries[0]?.key,key,query);
  }
  assert.equal(memory(repo,{action:'search',query:'kubernetes pod'}).total,0);
});

test('2.8.1: prose punctuation duplicates and complementary approaches do not imply contradictions',t=>{
  const {repo}=fixture(t);
  learn(repo,'worked','Use real clock for flaky timer tests.');
  assert.equal(learn(repo,'punctuation-alias','Use real clock for flaky timer tests').duplicateOf,'worked');
  const failed=learn(repo,'failed','Use fake clock for flaky timer tests.',{outcome:'failed'});
  assert.equal(failed.possibleRelated.some(entry=>entry.possibleContradiction),false);
  assert.equal(get(repo,'worked').entry.recommendation,'candidate');
  const contradiction=learn(repo,'contradiction','Do not use real clock for flaky timer tests.',{outcome:'failed'});
  assert.ok(contradiction.possibleRelated.some(entry=>entry.possibleContradiction&&entry.key==='worked'));
  learn(repo,'code-a','Use value foo.bar.');
  assert.notEqual(learn(repo,'code-b','Use value foo.bar').duplicateOf,'code-a');
});

test('2.8.1: append preserves lists, explicit replacement reports removed entries and pending work prevents completion',t=>{
  const {repo}=fixture(t);
  const a=save(repo,start(repo,'Pending task'),{decisions:['Old decision'],questions:['Open question'],nextStep:'JPY'});
  const appended=task(repo,{action:'save',taskId:a.taskId,expectedRevision:a.revision,update:{append:{decisions:['New decision','Old decision']}}});
  assert.deepEqual(appended.listChanges,[{field:'decisions',operation:'append',added:1,total:2}]);
  const full=task(repo,{action:'get',taskId:a.taskId}).task;
  assert.deepEqual(full.decisions,['Old decision','New decision']);
  assert.throws(()=>task(repo,{action:'save',taskId:a.taskId,expectedRevision:full.revision,update:{decisions:[],append:{decisions:['Conflicting']}}}),/replace and append/);
  assert.throws(()=>task(repo,{action:'close',taskId:a.taskId,expectedRevision:full.revision,update:{questions:[],status:'completed'}}),/nextStep/);
  const closed=task(repo,{action:'close',taskId:a.taskId,expectedRevision:full.revision,update:{questions:[],decisions:['New decision'],nextStep:'',status:'completed'}});
  assert.deepEqual(closed.listChanges.map(x=>[x.field,x.removed]),[['questions',1],['decisions',1]]);
});

test('2.8.1: Vitest counts, matching declarations, evidence idempotence and pipeline uncertainty',async t=>{
  const f=fixture(t);
  const {handleHook}=await import('../src/core/hooks.js');
  const event=(name,extra)=>handleHook(repository(f.root),{session_id:'test-281',hook_event_name:name,...extra});
  event('UserPromptSubmit',{prompt:'APP-982'});
  const a=task(f.repo,{action:'list'}).tasks[0];
  const output=' Test Files  2 passed (2)\n      Tests  4 passed | 1 skipped (5)\n';
  const counts={total:5,executed:4,passed:4,failed:0};
  const args={action:'record_test',taskId:a.taskId,test:{command:'npx vitest run',exitCode:0,output,counts}};
  const first=task(f.repo,args).evidence;
  assert.equal(first.status,'passed');assert.deepEqual(first.counts,counts);
  const retry=task(f.repo,args).evidence;
  assert.equal(retry.id,first.id);assert.equal(retry.unchanged,true);
  assert.throws(()=>task(f.repo,{...args,test:{...args.test,counts:{total:5,executed:5,passed:5,failed:0}}}),/contradict/);
  const piped={tool_name:'Bash',tool_input:{command:'npx vitest run | tail -20'},tool_response:{exit_code:0,stdout:output}};
  event('PostToolUse',{...piped,tool_use_id:'pipe-1'});
  let result=task(f.repo,{action:'evidence',taskId:a.taskId});
  assert.equal(result.evidence[0].status,'completed_unverified');
  assert.equal(result.evidence[0].exitCode,null);
  event('PostToolUse',{...piped,tool_use_id:'pipe-2',tool_response:{...piped.tool_response,runner_exit_code:0}});
  result=task(f.repo,{action:'evidence',taskId:a.taskId});
  assert.equal(result.evidence[0].status,'passed');assert.equal(result.total,3);
});

test('2.8.1: init detects obsolete custom blocking hooks without rewriting them',t=>{
  const f=fixture(t),home=path.join(f.dir,'home'),hooks=path.join(home,'.claude','hooks');
  fs.mkdirSync(hooks,{recursive:true});
  const gate=path.join(hooks,'devctx_gate.py'),original='if action != "smart_turn":\n    exit(2)\n';
  fs.writeFileSync(gate,original);
  const globalInstructions=path.join(home,'.claude','CLAUDE.md');
  fs.writeFileSync(globalInstructions,'Always call smart_turn.');
  const skill=path.join(home,'.claude','skills','devctx','SKILL.md');fs.mkdirSync(path.dirname(skill),{recursive:true});fs.writeFileSync(skill,'Use smart_resume to continue.');
  const run=options=>spawnSync(process.execPath,[path.join(packageRoot,'scripts','init-clients.js'),'--target',f.root,'--clients','claude',...options],{env:{...process.env,HOME:home,USERPROFILE:home},encoding:'utf8'});
  const install=run([]);assert.equal(install.status,0);assert.match(install.stderr,/Legacy DevCtx references.*devctx_gate/);assert.match(install.stderr,/SKILL\.md/);assert.equal(fs.readFileSync(skill,'utf8'),'Use smart_resume to continue.');
  assert.equal(fs.readFileSync(gate,'utf8'),original);
  assert.match(install.stderr,/CLAUDE\.md/);assert.equal(fs.readFileSync(globalInstructions,'utf8'),'Always call smart_turn.');
  const check=run(['--check']);assert.equal(check.status,1);assert.match(check.stderr,/Remove hard gates/);
  fs.writeFileSync(gate,'# nonblocking custom hook\n');fs.writeFileSync(skill,'Use smart_task.');fs.writeFileSync(globalInstructions,'Use smart_task.');
  assert.equal(run(['--check']).status,0);
});

test('2.8.1: graph resolves package imports and workspace dependencies, caches unchanged review and detects changed functions',async t=>{
  const f=fixture(t),write=(file,text)=>{const absolute=path.join(f.root,file);fs.mkdirSync(path.dirname(absolute),{recursive:true});fs.writeFileSync(absolute,text);};
  write('package.json',JSON.stringify({name:'app',imports:{'#sherpa/*':'./src/*.js'},dependencies:{'@local/price':'workspace:*'}}));
  write('src/price.js','export function total(a,b) {\n const local = a + b;\n return local;\n}\nexport function removed() { return 1; }\n');
  write('src/caller.js','import {total,removed} from "#sherpa/price";\nexport const x=total(1,2)+removed();\n');
  write('packages/lib/package.json',JSON.stringify({name:'@local/price',exports:'./index.js'}));
  write('packages/lib/index.js','export const compute=()=>1;\n');
  write('src/workspace-caller.js','import {compute} from "@local/price";\nexport const cost=compute();\n');
  write('src/dead.js','export function gone(){return 1;}\n');
  write('src/dead-caller.js','import {gone} from "#sherpa/dead";\nexport const value=gone();\n');
  git(f.root,'add','.');git(f.root,'commit','-m','Alias fixtures');
  write('src/price.js','export function total(b,a) {\n const local = a - b;\n return local;\n}\n');
  write('packages/lib/index.js','export const compute=()=>2;\n');
  fs.unlinkSync(path.join(f.root,'src/dead.js'));
  const transport=new StdioClientTransport({command:process.execPath,args:[path.join(packageRoot,'scripts/devctx-server.js')],cwd:f.root,env:{...process.env,DEVCTX_PROJECT_ROOT:f.root},stderr:'pipe'});
  const client=new Client({name:'review-281',version:'1'});t.after(()=>client.close());await client.connect(transport);
  const call=async()=>JSON.parse((await client.callTool({name:'smart_review',arguments:{}})).content[0].text);
  const first=await call(),price=first.files.find(file=>file.path==='src/price.js'),workspace=first.files.find(file=>file.path==='packages/lib/index.js');
  assert.ok(first.reviewPerformed);assert.equal(first.indexReuse,'full_build');
  assert.ok(price.callers.includes('src/caller.js'));assert.ok(workspace.callers.includes('src/workspace-caller.js'));
  const deleted=first.files.find(file=>file.path==='src/dead.js');
  assert.ok(deleted.callers.includes('src/dead-caller.js'));assert.ok(deleted.issues.some(issue=>issue.kind==='removed-export-imported'));
  assert.ok(price.changedSymbols.includes('total'));assert.ok(!price.changedSymbols.includes('local'));
  assert.ok(price.issues.some(issue=>issue.kind==='parameter-order-changed'));assert.ok(price.issues.some(issue=>issue.kind==='removed-export-imported'));
  assert.match(first.hints.join(' '),/current verification is not established/);
  assert.equal((await call()).indexReuse,'same_snapshot');
  const a=start(repository(f.root),'Review evidence','APP-983');
  task(repository(f.root),{action:'record_test',taskId:a.taskId,test:{command:'npm test',exitCode:0,counts:{total:1,executed:1,passed:1,failed:0}}});
  write('src/new-caller.js','import {total} from "#sherpa/price";\nexport const n=total(3,4);\n');
  const next=await call();assert.equal(next.indexReuse,'incremental_refresh');assert.ok(next.files.find(file=>file.path==='src/price.js').callers.includes('src/new-caller.js'));assert.match(next.hints.join(' '),/passed \/ stale/);
});

test('2.8.1: changed-code heuristics report risky removals and never expose the detected secret',async ()=>{
  const {detectIssuesInDiff}=await import('../src/review/heuristics.js');
  const fake='sk-ant-'+'Z'.repeat(30);
  const diff='@@ -1,5 +1,5 @@\n-  await load();\n-  if (value == null) return;\n-  for (let i=0;i<items.length;i++) {\n+  load();\n+  for (let i=0;i<items.length-1;i++) {\n+  const key = "'+fake+'";\n';
  const issues=detectIssuesInDiff(diff,{relPath:'src/example.js'});
  for(const kind of ['await-removed','guard-removed','loop-boundary-changed','hardcoded-secret'])assert.ok(issues.some(issue=>issue.kind===kind),kind);
  assert.ok(!JSON.stringify(issues).includes(fake));
  assert.equal(detectIssuesInDiff('@@ -0,0 +1 @@\n+ const token = process.env.TOKEN;', {relPath:'src/example.js'}).some(issue=>issue.kind==='hardcoded-secret'),false);
});

test('2.8.1: existing plaintext is masked on reads without deleting the original knowledge',t=>{
  const {repo}=fixture(t),fake='glpat-'+'L'.repeat(24);
  learn(repo,'old-secret','Old note');
  openStore(repo,'project',db=>{
    const row=db.prepare("SELECT body FROM memory WHERE id='old-secret'").get();
    const body=JSON.parse(row.body);body.text='Old note '+fake;body.evidence='password=legacy-secret-value';
    db.prepare("UPDATE memory SET body=? WHERE id='old-secret'").run(JSON.stringify(body));
    db.prepare('INSERT INTO revisions VALUES (?,?,?)').run('old-secret',1,JSON.stringify(body));
  });
  const result=get(repo,'old-secret');
  assert.match(result.entry.text,/REDACTED/);
  assert.ok(!JSON.stringify(result).includes(fake));assert.ok(!JSON.stringify(result).includes('legacy-secret-value'));
  openStore(repo,'project',db=>{
    assert.match(db.prepare("SELECT body FROM memory WHERE id='old-secret'").get().body,new RegExp(fake));
    assert.equal(db.prepare("SELECT count(*) AS total FROM revisions WHERE id='old-secret'").get().total,1);
  });
});

test('2.8.1: evidence retries with equivalent output/counts deduplicate but distinct identified runs remain distinct',t=>{
  const {repo}=fixture(t),a=start(repo,'Verify distinct runs');
  const base={command:'npx vitest run',exitCode:0};
  const record=test=>task(repo,{action:'record_test',taskId:a.taskId,test:{...base,...test}}).evidence;
  const first=record({output:'Tests  2 passed (2)'});
  const retry=record({counts:{total:2,executed:2,passed:2,failed:0}});
  assert.equal(first.id,retry.id);assert.equal(retry.unchanged,true);
  const aRun=record({evidenceId:'run-one',output:'Tests  2 passed (2)'});
  const bRun=record({evidenceId:'run-two',output:'Tests  2 passed (2)'});
  assert.notEqual(aRun.id,bRun.id);
  assert.equal(task(repo,{action:'evidence',taskId:a.taskId}).total,3);
});
