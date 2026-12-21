import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectRoot,setProjectRoot } from '../src/utils/runtime-config.js';
import { withStateDb, compactState, getStateDbPath } from '../src/storage/sqlite.js';
import { recordCheckpointLearning,recallProjectLearning,recordTestObservation } from '../src/project-learning.js';
import { smartSummary } from '../src/tools/smart-summary.js';
import { smartTurn } from '../src/tools/smart-turn.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDevctxServer } from '../src/server.js';
const skip = Number(process.versions.node.split('.')[0]) < 22;
const fixture = async callback => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-v25-')),previous=projectRoot;
  setProjectRoot(root);
  try { await callback(root); }
  finally { setProjectRoot(previous);fs.rmSync(root,{recursive:true,force:true}); }
};
const recall = task => recallProjectLearning({task,maxTokens:1000});
const count = db => db.prepare('SELECT count(*) AS total FROM project_knowledge').get().total;

test('durable lessons survive age, session compaction and more than 160 unrelated lessons', {skip},()=>fixture(async()=>{
  await withStateDb(db=>{
    recordCheckpointLearning(db,{sessionId:'old',goal:'authorization signed tickets',decisions:['authorization requires signed tickets'],updatedAt:'2021-01-01T00:00:00Z'});
    for(let i=0;i<200;i++)recordCheckpointLearning(db,{sessionId:'other'+i,goal:'independent feature',decisions:['unrelated architecture decision number '+i],updatedAt:new Date().toISOString()});
    assert.ok(count(db)>160);
  });
  await compactState({retentionDays:1});
  assert.ok((await recall('authorization signed tickets')).some(x=>x.text.includes('signed tickets')));
}));

test('v9 database migration preserves old metadata and compacts repeated test observations idempotently', {skip},()=>fixture(async()=>{
  await withStateDb(db=>{
    db.exec('DROP TABLE project_knowledge_revisions; DROP TABLE project_knowledge_aliases; DROP TABLE project_knowledge_sources; DROP TABLE project_knowledge; DROP TABLE project_test_evidence');
    db.prepare("UPDATE meta SET value='9' WHERE key='schema_version'").run();
    const meta=db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
    meta.run('checkpoint_lessons_v1',JSON.stringify([{kind:'reported_decision',text:'encryption rotation uses wrapped keys',sessionId:'historical',goal:'encryption rotation',files:[],recordedAt:'2020-01-01T00:00:00Z'}]));
    const attempts=Array.from({length:80},(_,i)=>({runner:'node-test',command:'node --test rotation.test.js',status:i<40?'passed':'failed',files:['rotation.test.js'],recordedAt:new Date(2024,0,80-i).toISOString(),evidence:[]}));
    meta.run('observed_test_history_v1',JSON.stringify(attempts));
  });
  assert.ok((await recall('encryption rotation wrapped keys')).some(x=>x.text.includes('wrapped keys')));
  await withStateDb(db=>{
    assert.equal(count(db),1);
    assert.equal(db.prepare('SELECT count(*) n FROM project_test_evidence').get().n,1);
    assert.equal(db.prepare('SELECT run_count FROM project_test_evidence').get().run_count,80);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='checkpoint_lessons_v1'").get(),undefined);
  });
  await withStateDb(db=>assert.equal(count(db),1));
}));

test('update existing key, detect stale revision and changed code, invalidate without resurrection', {skip},()=>fixture(async root=>{
  fs.writeFileSync(path.join(root,'auth.js'),'export const signed = true;');
  const start=await smartSummary({action:'update',sessionId:'old',update:{goal:'authorization signed tickets',decisions:['authorization requires signed tickets'],touchedFiles:['auth.js']}});
  assert.notEqual(start.success,false);
  const old=(await recall('authorization signed tickets')).find(x=>x.text.includes('signed tickets'));
  assert.ok(old?.key);
  const improved=await smartTurn({phase:'end',sessionId:'old',event:'milestone',update:{knowledge:[{key:old.key,expectedRevision:old.revision,summary:'authorization signed tickets use rotating keys',evidence:'rotating keys verified by integration test',files:['auth.js']}]}});
  assert.notEqual(improved.success,false,JSON.stringify(improved));
  assert.equal(improved.checkpoint.knowledgeChanges[0].revision,2);
  let entries=await recall('authorization signed tickets');
  assert.equal(entries.filter(x=>x.key===old.key).length,1);
  assert.match(entries.find(x=>x.key===old.key).text,/rotating keys/);
  assert.equal(entries.find(x=>x.key===old.key).freshness,'unchanged_files');
  await withStateDb(db=>assert.equal(count(db),1));
  assert.match(JSON.stringify((await smartSummary({action:'get',sessionId:'old'})).summary),/rotating keys/);
  fs.writeFileSync(path.join(root,'auth.js'),'export const signed = false;');
  entries=await recall('authorization signed tickets');
  assert.equal(entries.find(x=>x.key===old.key).freshness,'needs_review');
  const conflict=await smartSummary({action:'append',sessionId:'old',update:{knowledge:[{key:old.key,expectedRevision:1,summary:'authorization signed tickets use outdated keys',evidence:'outdated benchmark evidence'}]}});
  assert.equal(conflict.success,false);
  const invalid=await smartSummary({action:'append',sessionId:'old',update:{knowledge:[{key:old.key,expectedRevision:2,status:'invalidated',evidence:'authorization removed from component in integration refactor'}]}});
  assert.notEqual(invalid.success,false,JSON.stringify(invalid));
  await smartSummary({action:'append',sessionId:'old',update:{decisions:['authorization requires signed tickets']}});
  assert.equal((await recall('authorization signed tickets')).find(x=>x.key===old.key)?.recommendation,'avoid');
  assert.ok(!JSON.stringify((await smartSummary({action:'get',sessionId:'old'})).summary).includes('authorization requires signed tickets'));
  await withStateDb(db=>{
    const row=db.prepare('SELECT text,status FROM project_knowledge WHERE key=?').get(old.key);
    assert.equal(row.status,'invalidated');assert.match(row.text,/rotating keys/);
  });
}));

test('duplicate lessons across sessions merge and reset only detaches one source; generic chatter is not stored', {skip},()=>fixture(async()=>{
  const text='cache invalidation uses versioned namespace';
  await withStateDb(db=>{
    for(const sessionId of ['a','b'])recordCheckpointLearning(db,{sessionId,goal:'cache invalidation',decisions:[text],completed:['done','all tests passed'],updatedAt:new Date().toISOString()});
    assert.equal(count(db),1);
  });
  await smartSummary({action:'reset',sessionId:'a'});
  assert.ok((await recall('cache invalidation versioned namespace')).some(x=>x.text===text));
  await smartSummary({action:'reset',sessionId:'b'});
  assert.ok(!(await recall('cache invalidation versioned namespace')).some(x=>x.text===text));
}));

test('test memory retains unique old suites across repetitive runs and only one opposing outcome', {skip},()=>fixture(async()=>{
  const record={runner:'node-test',command:'node --test authorization.test.js',files:['authorization.test.js'],exitCode:1,status:'failed',failures:[{context:'authorization assertion failed'}]};
  await recordTestObservation(record);
  await recordTestObservation({...record,status:'passed',exitCode:0,failures:[]});
  for(let i=0;i<85;i++)await recordTestObservation({runner:'node-test',command:'node --test products.test.js',files:['products.test.js'],status:'passed',exitCode:0});
  const entries=await recall('authorization');
  assert.ok(entries.some(x=>x.kind==='observed_test_failed'&&x.latestObservedRun?.status==='passed'));
  await withStateDb(db=>assert.equal(db.prepare('SELECT count(*) n FROM project_test_evidence').get().n,2));
  assert.ok(fs.existsSync(getStateDbPath()));
}));


test('MCP protocol accepts structured learning through ordinary checkpoint and exposes stable revision', {skip},()=>fixture(async root=>{
  fs.writeFileSync(path.join(root,'cache.js'),'export const cache = 1;');
  const server=createDevctxServer(),client=new Client({name:'learning-e2e',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);await client.connect(ct);
    const call=async(name,args)=>{
      const result=await client.callTool({name,arguments:args});
      assert.ok(!result.isError,JSON.stringify(result.content));
      return JSON.parse(result.content.filter(x=>x.type==='text').map(x=>x.text).join(''));
    };
    const saved=await call('smart_summary',{action:'update',sessionId:'cache',update:{goal:'cache invalidation namespace',knowledge:[{key:'cache:namespace',summary:'cache invalidation uses versioned namespace',evidence:'cache integration test confirms namespace isolation',files:['cache.js']}]}});
    assert.equal(saved.knowledgeChanges[0].revision,1);
    const context=await call('smart_context',{task:'cache invalidation namespace',maxTokens:4000});
    assert.ok(context.priorKnowledge?.some(x=>x.key==='cache:namespace'&&x.revision===1));
    const updated=await call('smart_turn',{phase:'end',sessionId:'cache',update:{knowledge:[{key:'cache:namespace',expectedRevision:1,summary:'cache invalidation uses rotating namespace keys',evidence:'integration regression confirms rotating namespace isolation',files:['cache.js']}]}});
    assert.equal(updated.checkpoint.knowledgeChanges[0].revision,2);
    const knowledge=await call('smart_knowledge',{action:'get',key:'cache:namespace'});
    assert.equal(knowledge.entries[0].revision,2);
    assert.equal(knowledge.history[0].revision,1);
    assert.equal((await call('smart_knowledge',{action:'search',query:'cache namespaces'})).entries[0].key,'cache:namespace');
    const invalidRequest=await client.callTool({name:'smart_knowledge',arguments:{action:'get'}});
    assert.equal(invalidRequest.isError,true);
    assert.match(invalidRequest.content[0].text,/key is required/);
    await withStateDb(db=>assert.equal(count(db),1));
  } finally { await client.close();await server.close(); }
}));
