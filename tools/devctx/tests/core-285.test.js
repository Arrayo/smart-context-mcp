import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { repository } from '../src/core/repository.js';
import { taskOperation as task } from '../src/core/task.js';
import { registerRepo, overview, resolveTaskRepo } from '../src/core/catalog.js';
import { openStore } from '../src/core/database.js';
import { dispatchHook } from '../src/core/dispatch.js';

const g=(cwd,...args)=>execFileSync('git',args,{cwd,stdio:'pipe',encoding:'utf8'}).trim();
const setup=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-284-')),home=path.join(dir,'home');
  fs.mkdirSync(home);
  const old=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.startsWith('DEVCTX_')));
  for(const key of Object.keys(old))delete process.env[key];
  process.env.DEVCTX_CATALOG_DIR=path.join(dir,'catalog');
  t.after(()=>{for(const key of Object.keys(process.env).filter(key=>key.startsWith('DEVCTX_')))delete process.env[key];Object.assign(process.env,old);fs.rmSync(dir,{recursive:true,force:true});});
  const create=(name,branch='FRONT-801')=>{
    const cwd=path.join(dir,name);fs.mkdirSync(cwd);g(cwd,'init');g(cwd,'symbolic-ref','HEAD','refs/heads/main');g(cwd,'config','user.name','Test');g(cwd,'config','user.email','fixture@example.invalid');
    fs.writeFileSync(path.join(cwd,'component.js'),'export const widget = 1;\n');g(cwd,'add','.');g(cwd,'commit','-m','Initial');
    if(branch!=='main')g(cwd,'checkout','-b',branch);
    return registerRepo(repository(cwd));
  };
  return {dir,home,create};
};
const start=(repo,ticket='FRONT-801')=>task(repo,{action:'start',ticket,goal:'Fix '+ticket});
const save=(repo,result,update)=>task(repo,{action:'save',taskId:result.task.taskId,expectedRevision:result.task.revision,update});
const archive=(repo,result)=>task(repo,{action:'archive',taskId:result.task.taskId,expectedRevision:result.task.revision});
const get=(repo,id)=>task(repo,{action:'get',taskId:id});
const init=(repo,home,args=[])=>spawnSync(process.execPath,[new URL('../scripts/init-clients.js',import.meta.url).pathname,'--target',repo.root,'--clients','claude',...args],{env:{...process.env,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:path.join(home,'.claude')},encoding:'utf8'});
const writeJSON=(file,data)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n');};

test('P1: merging terminal legacy rows never reopens a ticket because of historical pending work',t=>{
  const {create}=setup(t),a=create('frontend'),b=create('backend');
  process.env.DEVCTX_STORAGE_MODE='legacy';
  const x=archive(a,save(a,start(a),{nextStep:'Old pending step',questions:['Old question']}));
  const y=archive(b,save(b,start(b),{nextStep:'Other historical step',decisions:['Keep this']}));
  assert.equal(x.task.status,'archived');assert.equal(y.task.status,'archived');
  delete process.env.DEVCTX_STORAGE_MODE;
  assert.equal(overview(a).total,0);
  const result=get(b,y.task.taskId);
  assert.equal(result.task.status,'archived');assert.equal(result.migrationHistory.length,2);
  assert.deepEqual(result.task.questions,['Old question']);assert.ok(result.task.decisions.includes('Keep this'));
});

test('P2: reader-created WAL and physical metadata changes do not imply a legacy writer',t=>{
  const {create}=setup(t),a=create('frontend');
  process.env.DEVCTX_STORAGE_MODE='legacy';const x=start(a);delete process.env.DEVCTX_STORAGE_MODE;
  assert.equal(start(a).task.taskId,x.task.taskId);
  // A read-only WAL connection may create an empty sidecar after a backup or
  // a close/checkpoint. Touch the main file to force the reconciliation path.
  const legacy=new DatabaseSync(a.stateFile);legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');legacy.close();
  fs.utimesSync(a.stateFile,new Date(),new Date(Date.now()+3000));
  assert.equal(get(a,x.task.taskId).task.taskId,x.task.taskId);
  // An actual logical update must still be rejected.
  process.env.DEVCTX_STORAGE_MODE='legacy';save(a,x,{nextStep:'Actual late write'});delete process.env.DEVCTX_STORAGE_MODE;
  assert.throws(()=>get(a,x.task.taskId),/Legacy database changed after migration/);
});

test('P4: init preserves user-scoped launcher and global hooks without creating project overrides',t=>{
  const {home,create}=setup(t),repo=create('project');
  const global=path.join(home,'.claude.json'),settings=path.join(home,'.claude','settings.json');
  writeJSON(global,{mcpServers:{devctx:{command:'/custom/launcher',args:['--local'],env:{DEVCTX_GLOBAL_MEMORY:'true'}}}});
  writeJSON(settings,{hooks:{PreToolUse:[{matcher:'Edit',hooks:[{type:'command',command:'/custom/devctx-hook.sh'}]}],Stop:[{hooks:[{type:'command',command:'/custom/devctx-hook.sh'}]}]}});
  const before=fs.readFileSync(global,'utf8'),beforeHooks=fs.readFileSync(settings,'utf8');
  const result=init(repo,home);assert.equal(result.status,0,result.stderr);
  assert.equal(fs.existsSync(path.join(repo.root,'.mcp.json')),false);
  assert.equal(fs.existsSync(path.join(repo.root,'.claude','settings.json')),false);
  assert.equal(fs.readFileSync(global,'utf8'),before);assert.equal(fs.readFileSync(settings,'utf8'),beforeHooks);
  assert.match(result.stdout+result.stderr,/user|global/i);
  assert.match(fs.readFileSync(path.join(repo.root,'CLAUDE.md'),'utf8'),/smart_task/);
});

test('P5: imported branchless tasks can save metadata and archive without claiming the current branch',t=>{
  const {create}=setup(t),a=create('frontend','main');
  process.env.DEVCTX_STORAGE_MODE='legacy';const old=start(a);
  const raw=new DatabaseSync(a.stateFile);
  raw.prepare('UPDATE tasks SET branch=NULL WHERE id=?').run(old.task.taskId);raw.close();
  delete process.env.DEVCTX_STORAGE_MODE;
  openStore(a,'project',()=>null);
  const result=get(a,old.task.taskId);
  assert.equal(result.task.branch,null);
  assert.equal(overview(a).tasks[0].facts.available,false);
  const routed=resolveTaskRepo(a,{action:'save',taskId:old.task.taskId});
  const saved=save(routed,result,{nextStep:'Updated metadata'});
  assert.equal(saved.task.branch,null);
  assert.equal(saved.task.nextStep,'Updated metadata');
  const closed=archive(a,saved);
  assert.equal(closed.task.status,'archived');
  assert.equal(closed.repositories.length,1);assert.equal(closed.repositories[0].branch,null);
});

test('P1: latest explicit lifecycle wins and differing historical state remains available',t=>{
  const {create}=setup(t),a=create('frontend'),b=create('backend');
  process.env.DEVCTX_STORAGE_MODE='legacy';
  const x=save(a,start(a),{questions:['Historical question']});
  const y=archive(b,save(b,start(b),{nextStep:'Historical pending'}));
  // Deliberately reverse discovery order; the latest terminal checkpoint wins.
  const sql=new DatabaseSync(a.stateFile);sql.prepare("UPDATE tasks SET updated='2021-01-01T00:00:00.000Z' WHERE id=?").run(x.task.taskId);sql.close();
  delete process.env.DEVCTX_STORAGE_MODE;
  openStore(b,'project',()=>null);openStore(a,'project',()=>null);
  const merged=get(b,y.task.taskId);
  assert.equal(merged.task.status,'archived');
  assert.ok(merged.task.migrationConflicts.some(c=>c.field==='status'));
  assert.equal(merged.migrationHistory.length,2);
});

test('P1: doctor identifies an already-reopened 2.8.3 task without overwriting newer work',t=>{
  const {create}=setup(t),a=create('frontend'),b=create('backend');
  process.env.DEVCTX_STORAGE_MODE='legacy';
  const x=archive(a,save(a,start(a),{nextStep:'Old pending'}));archive(b,start(b));
  delete process.env.DEVCTX_STORAGE_MODE;
  openStore(a,'project',()=>null);openStore(b,'project',()=>null);
  openStore(a,'project',db=>db.prepare("UPDATE tasks SET state=json_set(state,'$.status','open') WHERE id=?").run(x.task.taskId));
  const before=fs.readFileSync(a.sharedFile);
  const doctor=()=>JSON.parse(execFileSync(process.execPath,[new URL('../scripts/doctor-state.js',import.meta.url).pathname],{cwd:a.root,env:{...process.env,DEVCTX_PROJECT_ROOT:a.root},encoding:'utf8'}));
  const report=doctor();
  assert.equal(report.project.migrationStatusReview.length,1);
  assert.equal(report.project.migrationStatusReview[0].mostRecentImportedStatus,'archived');
  assert.equal(report.project.migrationStatusReview[0].checkpointUpdatedSinceImport,false);
  assert.deepEqual(fs.readFileSync(a.sharedFile),before);
  save(a,get(a,x.task.taskId),{nextStep:'New explicit work'});
  const later=doctor().project.migrationStatusReview[0];
  assert.equal(later.checkpointUpdatedSinceImport,true);
  assert.equal(get(a,x.task.taskId).task.status,'open');
});

test('P3: SQLite scans keep statements alive through forced garbage collection, including early exit',t=>{
  const moduleUrl=new URL('../src/utils/sqlite-rows.js',import.meta.url).href;
  const child=spawnSync(process.execPath,['--expose-gc','--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {DatabaseSync} from 'node:sqlite';
    import {sqliteRows} from ${JSON.stringify(moduleUrl)};
    const db=new DatabaseSync(':memory:');
    try{
      db.exec('CREATE TABLE sample(i); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO sample SELECT i FROM n;');
      let total=0,count=0;
      for(const row of sqliteRows(db,'SELECT i FROM sample ORDER BY i')){if(count++%100===0)global.gc();total+=row.i;}
      assert.equal(count,5000);assert.equal(total,12502500);
      for(const row of sqliteRows(db,'SELECT i FROM sample')){assert.equal(row.i,1);global.gc();break;}
      assert.equal(db.prepare('SELECT count(*) n FROM sample').get().n,5000);
    }finally{db.close();}
  `],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
});

test('P4: custom project launcher and wrapper hooks survive init; instructions-only creates no server or hooks',t=>{
  const {home,create}=setup(t),repo=create('project'),other=create('other');
  const mcp=path.join(repo.root,'.mcp.json'),settings=path.join(repo.root,'.claude','settings.json');
  writeJSON(mcp,{mcpServers:{devctx:{command:'/my/launcher',args:['--custom'],env:{DEVCTX_TICKET_PREFIXES:'FRONT',DEVCTX_GLOBAL_MEMORY:'true'}},other:{command:'other'}}});
  writeJSON(settings,{hooks:{Stop:[{hooks:[{type:'command',command:'DEVCTX_REMOTE_STATUS=true node /opt/smart-context-mcp/scripts/claude-hook.js'},{type:'command',command:'other'}]}]}});
  const before=fs.readFileSync(mcp),beforeHooks=fs.readFileSync(settings);
  assert.equal(init(repo,home).status,0);
  assert.deepEqual(fs.readFileSync(mcp),before);assert.deepEqual(fs.readFileSync(settings),beforeHooks);
  assert.equal(init(other,home,['--instructions-only']).status,0);
  assert.equal(fs.existsSync(path.join(other.root,'.mcp.json')),false);
  assert.equal(fs.existsSync(path.join(other.root,'.claude','settings.json')),false);
  assert.match(fs.readFileSync(path.join(other.root,'CLAUDE.md'),'utf8'),/smart_task/);
});

test('P4: an already duplicate scoped configuration is reported by check and not deleted',t=>{
  const {home,create}=setup(t),repo=create('project');
  assert.equal(init(repo,home).status,0);
  const mcp=path.join(repo.root,'.mcp.json'),hooks=path.join(repo.root,'.claude','settings.json');
  const before=fs.readFileSync(mcp),beforeHooks=fs.readFileSync(hooks);
  writeJSON(path.join(home,'.claude.json'),{mcpServers:{devctx:{command:'my-launcher'}}});
  writeJSON(path.join(home,'.claude/settings.json'),{hooks:{Stop:[{hooks:[{type:'command',command:'my-devctx-hook'}]}]}});
  const result=init(repo,home,['--check']);
  assert.equal(result.status,1);assert.match(result.stderr,/project MCP entry also present/);assert.match(result.stderr,/project DevCtx hooks also present/);
  assert.deepEqual(fs.readFileSync(mcp),before);assert.deepEqual(fs.readFileSync(hooks),beforeHooks);
});

test('P5: resuming a branchless import from a default branch is display-only until explicitly attached',t=>{
  const {create}=setup(t),a=create('frontend','main');
  process.env.DEVCTX_STORAGE_MODE='legacy';const old=start(a);
  const raw=new DatabaseSync(a.stateFile);raw.prepare('UPDATE tasks SET branch=NULL WHERE id=?').run(old.task.taskId);raw.close();
  delete process.env.DEVCTX_STORAGE_MODE;
  openStore(a,'project',()=>null);
  const preview=task(a,{action:'start',ticket:'FRONT-801'});
  assert.equal(preview.bindingRequired,true);assert.equal(preview.commit,null);
  assert.equal(preview.repositories.length,1);
  const context=dispatchHook({cwd:a.root,session_id:'branchless',hook_event_name:'UserPromptSubmit',prompt:'Continue FRONT-801'});
  assert.match(context,/attribution paused/);
  assert.equal(get(a,old.task.taskId).repositories.length,1);
  assert.throws(()=>save(a,preview,{files:['component.js']}),/no known branch/);
  const actual=task(a,{action:'start',ticket:'FRONT-801',explicitRepository:true});
  assert.equal(actual.bindingRequired,undefined);
  assert.equal(actual.task.branch,'main');assert.equal(actual.repositories.length,2);
  assert.equal(save(a,actual,{files:['component.js']}).task.branch,'main');
});

test('P4: an existing launcher alone does not install competing project hooks',t=>{
  const {home,create}=setup(t),repo=create('project');
  writeJSON(path.join(home,'.claude.json'),{mcpServers:{devctx:{command:'/custom/launcher'}}});
  writeJSON(path.join(home,'.claude/settings.json'),{hooks:{Stop:[{hooks:[{type:'command',command:'/custom/opaque-wrapper'}]}]}});
  const result=init(repo,home);
  assert.equal(result.status,0,result.stderr);
  assert.equal(fs.existsSync(path.join(repo.root,'.mcp.json')),false);
  assert.equal(fs.existsSync(path.join(repo.root,'.claude/settings.json')),false);
});

test('P5: metadata updates report unavailable Git facts and never add a branch',t=>{
  const {create}=setup(t),repo=create('frontend','main');
  process.env.DEVCTX_STORAGE_MODE='legacy';const old=start(repo);
  const raw=new DatabaseSync(repo.stateFile);raw.prepare('UPDATE tasks SET branch=NULL WHERE id=?').run(old.task.taskId);raw.close();
  delete process.env.DEVCTX_STORAGE_MODE;
  const result=save(repo,get(repo,old.task.taskId),{nextStep:'An actual checkpoint'});
  assert.equal(result.bindingRequired,true);assert.equal(result.gitAvailable,false);assert.equal(result.commit,null);
  assert.equal(result.repositories[0].branch,null);
  assert.equal(get(repo,old.task.taskId).git.commit,null);
});
