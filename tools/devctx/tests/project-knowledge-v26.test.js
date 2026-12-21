import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectRoot,setProjectRoot } from '../src/utils/runtime-config.js';
import { withStateDb,diagnoseStateStorage,getStateDbPath } from '../src/storage/sqlite.js';
import { recallProjectLearning,inspectProjectKnowledge } from '../src/project-learning.js';
import { smartSummary } from '../src/tools/smart-summary.js';
import { spawn } from 'node:child_process';
import { smartDoctor } from '../src/tools/smart-doctor.js';
const skip = Number(process.versions.node.split('.')[0]) < 22;
const fixture = callback => async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-v26-')),previous=projectRoot;
  setProjectRoot(root);
  try { await callback(root); } finally {setProjectRoot(previous);fs.rmSync(root,{recursive:true,force:true});}
};
const save = (item,sessionId='audit')=>smartSummary({action:'append',sessionId,update:{goal:'pay total wrong amounts',knowledge:[item]}});
const recall = task=>recallProjectLearning({task,maxTokens:1000});
const item = {key:'jest-flaky-timers',outcome:'failed',summary:'Jest flaky timers retryTimes increases failures',evidence:'Timer regression failed under retryTimes',files:['timers.js']};

test('negative knowledge, singular/alias recall, no goal pollution', {skip},fixture(async root=>{
  fs.writeFileSync(path.join(root,'timers.js'),'const timer = 1;');
  assert.equal((await save(item)).knowledgeChanges[0].revision,1);
  assert.equal((await recall('timer'))[0].recommendation,'avoid');
  assert.equal((await recall('intermittent unstable spec because of clocks'))[0].key,item.key);
  assert.deepEqual(await recall('wrong'),[]);
  assert.deepEqual(await recall('pay total add amounts'),[]);
  assert.deepEqual(await recall('pay'),[]);
  const summary=await smartSummary({action:'get',sessionId:'audit'});
  assert.equal(summary.priorKnowledge,undefined);
  await smartSummary({action:'append',sessionId:'audit',update:{goal:'Jest flaky timers'}});
  assert.equal((await smartSummary({action:'get',sessionId:'audit'})).priorKnowledge[0].recommendation,'avoid');
}));
test('identical retry, exact duplicate alias, near duplicate advice, history and invalidation', {skip},fixture(async root=>{
  fs.writeFileSync(path.join(root,'timers.js'),'const timer = 1;');
  const success={...item,outcome:'worked',summary:'Jest fake timers flush pending promises',evidence:'Regression verifies pending promises'};
  assert.equal((await save(success)).knowledgeChanges[0].revision,1);
  assert.equal((await save(success)).knowledgeChanges[0].unchanged,true);
  const duplicate=await save({...success,key:'duplicate-timers'},'other');
  assert.equal(duplicate.knowledgeChanges[0].duplicateOf,success.key);
  const related=await save({...success,key:'similar-timers',summary:'Jest fake timers flush pending promises asynchronously'},'other');
  assert.equal(related.knowledgeChanges[0].possibleDuplicates[0].key,success.key);
  const updated=await save({...success,key:'duplicate-timers',expectedRevision:1,summary:'Jest fake timers flush pending promises using advanceTimersByTimeAsync'});
  assert.equal(updated.knowledgeChanges[0].revision,2);
  const history=await inspectProjectKnowledge({key:'duplicate-timers'});
  assert.equal(history.history[0].text,success.summary);
  assert.deepEqual(history.aliases,['duplicate-timers']);
  const invalid=await save({key:'duplicate-timers',status:'invalidated',expectedRevision:2,evidence:'Jest API removed after runner migration'});
  assert.equal(invalid.knowledgeChanges[0].status,'invalidated');
  const read=await inspectProjectKnowledge({key:success.key});
  assert.equal(read.entries[0].recommendation,'avoid');
  assert.match(read.entries[0].text,/advanceTimersByTimeAsync/);
  assert.match(read.entries[0].invalidationReason,/runner migration/);
  assert.equal(read.history.length,2);
  assert.equal((await inspectProjectKnowledge({status:'invalidated'})).total,1);
  assert.equal((await recall('Jest fake timers')).find(x=>x.key===success.key).recommendation,'avoid');
}));
test('file freshness and outside paths: changed hashes require revisions, missing files never verify', {skip},fixture(async root=>{
  const target=path.join(root,'timers.js');
  fs.writeFileSync(target,'original');
  assert.ok((await save(item)).knowledgeChanges);
  fs.writeFileSync(target,'different');
  assert.equal((await inspectProjectKnowledge({key:item.key})).entries[0].freshness,'needs_review');
  assert.equal((await save(item)).success,false);
  assert.equal((await save({...item,expectedRevision:1})).knowledgeChanges[0].revision,2);
  fs.rmSync(target);
  assert.equal((await inspectProjectKnowledge({key:item.key})).entries[0].freshness,'needs_review');
  assert.equal((await save({...item,key:'outside-file',files:['../external.js']})).success,false);
  fs.symlinkSync(os.tmpdir(),path.join(root,'outside'),'dir');
  assert.equal((await save({...item,key:'symlink-file',files:['outside/nonexistent.js']})).success,false);
  assert.ok((await save({...item,key:'missing-file',files:['missing.js']})).knowledgeChanges);
  assert.equal((await inspectProjectKnowledge({key:'missing-file'})).entries[0].freshness,'unverified');
}));
test('doctor differentiates healthy previous schemas from incomplete or corrupt state without modifying DB', {skip},fixture(async()=>{
  await withStateDb(db=>{
    db.exec('DROP TABLE project_knowledge_aliases; DROP TABLE project_knowledge_revisions; DROP INDEX idx_knowledge_text; ALTER TABLE project_knowledge DROP COLUMN outcome; ALTER TABLE project_knowledge DROP COLUMN invalidation_reason;');
    db.prepare("UPDATE meta SET value='10' WHERE key='schema_version'").run();
    db.prepare("INSERT INTO project_knowledge(key,kind,text,goal,search_text,recorded_at,updated_at) VALUES (?,?,?,?,?,?,?)").run('old-timers','reported_knowledge','FAILED APPROACH: Jest timers retry delays','pay amounts wrong',' pay amounts wrong ','2023-01-01','2023-01-01');
  });
  const before=fs.readFileSync(getStateDbPath());
  const health=await diagnoseStateStorage();
  assert.equal(health.issue,'migration_pending');
  assert.equal((await smartDoctor()).storageHealth.issue,'migration_pending');
  assert.deepEqual(fs.readFileSync(getStateDbPath()),before);
  assert.equal((await inspectProjectKnowledge({key:'old-timers'})).success,false);
  assert.equal((await recall('timer'))[0].recommendation,'avoid');
  assert.equal((await diagnoseStateStorage()).integrity,'ok');
  assert.deepEqual(await recall('pay amounts'),[]);
  await withStateDb(db=>db.exec('DROP TABLE project_knowledge_revisions'));
  assert.equal((await diagnoseStateStorage()).issue,'corrupted');
  assert.doesNotMatch((await diagnoseStateStorage()).recommendedActions.join(' '),/delete and recreate/i);
}));
test('meaningful revisions bounded; independent project knowledge never crosses roots', {skip},fixture(async root=>{
  const original={...item,files:[]};
  await save(original);
  for(let i=1;i<=12;i++) assert.equal((await save({...original,expectedRevision:i,evidence:'Timer regression evidence number '+i})).knowledgeChanges[0].revision,i+1);
  assert.equal((await inspectProjectKnowledge({key:item.key})).history.length,8);
  const other=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-v26-other-'));
  try {setProjectRoot(other);assert.deepEqual(await recall('Jest timer'),[]);assert.equal((await inspectProjectKnowledge()).total,0);}
  finally {setProjectRoot(root);fs.rmSync(other,{recursive:true,force:true});}
}));

test('two processes cannot overwrite the same revision concurrently', {skip},fixture(async root=>{
  assert.ok((await save({...item,files:[]})).knowledgeChanges);
  const config=new URL('../src/utils/runtime-config.js',import.meta.url).href;
  const summary=new URL('../src/tools/smart-summary.js',import.meta.url).href;
  const run = n=>new Promise((resolve,reject)=>{
    const code=`import {setProjectRoot} from ${JSON.stringify(config)}; import {smartSummary} from ${JSON.stringify(summary)};
      setProjectRoot(${JSON.stringify(root)});
      const result=await smartSummary({action:'append',sessionId:'audit',update:{knowledge:[${JSON.stringify({...item,files:[],expectedRevision:1,evidence:'Concurrent timer regression attempt '+n})}]}});
      console.log(JSON.stringify(result));`;
    const child=spawn(process.execPath,['--input-type=module','-e',code],{env:{...process.env,DEVCTX_DISABLE_BACKGROUND_TASKS:'true'}});
    let stdout='',stderr='';
    child.stdout.on('data',chunk=>stdout+=chunk);
    child.stderr.on('data',chunk=>stderr+=chunk);
    child.on('error',reject);child.on('close',status=>{
      if(status!==0) reject(new Error(stderr)); else {try {resolve(JSON.parse(stdout.trim().split('\n').at(-1)));}catch(e){reject(e);}}
    });
  });
  const result=await Promise.all([run(1),run(2)]);
  assert.equal(result.filter(x=>x.knowledgeChanges?.[0]?.revision===2).length,1,JSON.stringify(result));
  assert.equal(result.filter(x=>x.success===false).length,1);
  assert.match(JSON.stringify(result.find(x=>x.success===false)),/revision conflict/i);
  assert.equal((await inspectProjectKnowledge({key:item.key})).entries[0].revision,2);
}));

test('migration merges legacy exact duplicates, keeps newest evidence and resolves old keys', {skip},fixture(async()=>{
  await withStateDb(db=>{
    db.exec('DROP TABLE project_knowledge_aliases; DROP TABLE project_knowledge_revisions; DROP INDEX idx_knowledge_text; ALTER TABLE project_knowledge DROP COLUMN outcome; ALTER TABLE project_knowledge DROP COLUMN invalidation_reason;');
    db.prepare("UPDATE meta SET value='10' WHERE key='schema_version'").run();
    const insert=db.prepare("INSERT INTO project_knowledge(key,kind,text,evidence,recorded_at,updated_at) VALUES (?,?,?,?,?,?)");
    for(let i=1;i<=3;i++) insert.run('old-key-'+i,'reported_knowledge','Jest timers flush pending promises','Evidence number '+i,'2023-01-01','2023-01-0'+i);
  });
  assert.equal((await diagnoseStateStorage()).issue,'migration_pending');
  await withStateDb(db=>assert.equal(db.prepare('SELECT count(*) n FROM project_knowledge').get().n,1));
  const read=await inspectProjectKnowledge({key:'old-key-1'});
  assert.equal(read.entries[0].key,'old-key-3');
  assert.equal(read.entries[0].evidence,'Evidence number 3');
  assert.equal(read.aliasProvenance.evidence,'Evidence number 1');
  assert.deepEqual(read.aliases,['old-key-1','old-key-2']);
}));
