import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest } from './repository.js';
import { inferredTicket, redactValue } from './text.js';
import { importTaskRow } from './memberships.js';
import { identity } from './shared-scope.js';
import { hashProjectPath } from '../global-memory/scrub.js';

const parse = (text,fallback=null) => text == null ? fallback : JSON.parse(text);
const json = value => JSON.stringify(redactValue(value));
const timestamp = value => typeof value === 'number' ? new Date(value).toISOString() : value || new Date().toISOString();
const table = (db,name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const rows = (db,name) => table(db,name) ? db.prepare('SELECT * FROM '+name).all() : [];
const importedKey = (db,tableName,id,source) => {
  if(redactValue(id)!==id)id='legacy-redacted:'+digest(id).slice(0,32);
  const exists=key=>db.prepare('SELECT 1 FROM '+tableName+' WHERE id=?').get(key)||
    (tableName==='memory'&&db.prepare('SELECT 1 FROM aliases WHERE alias=?').get(key));
  if(!exists(id))return id;
  const prefix=id+':legacy:'+digest(source).slice(0,12);
  let candidate=prefix,index=1;
  while(exists(candidate))candidate=prefix+':'+index++;
  return candidate;
};
const withSource = (db,file,variant,read) => {
  if (!fs.existsSync(file)) return;
  const source=fs.realpathSync(file)+':'+variant;
  if (db.prepare('SELECT 1 FROM imports WHERE source=?').get(source)) return;
  const old=new DatabaseSync(file,{readOnly:true});
  try {
    old.exec('PRAGMA busy_timeout=5000; BEGIN;');
    const details=read(old,source);
    db.prepare('INSERT INTO imports VALUES (?,?,?)').run(source,new Date().toISOString(),json(details));
    old.exec('COMMIT');
  } finally { old.close(); }
};
const bodyOf = (row,prefix='') => ({
  text:row.text, outcome:row.outcome || 'unverified', status:row.status || 'active',
  evidence:row.evidence || '', files:parse(row.files_json,[]).map(file=>prefix?path.posix.join(prefix,file):file), fingerprints:Object.fromEntries(Object.entries(parse(row.fingerprints_json,{})).map(([file,hash])=>[prefix?path.posix.join(prefix,file):file,hash])),
  invalidationReason:row.invalidation_reason || undefined, legacy:true,
  ...(row.test_verification_json && parse(row.test_verification_json) ? {legacyVerification:parse(row.test_verification_json)} : {}),
});
const projectImport = (db, old, source,prefix='',repo) => {
  if (!table(old,'sessions') && !table(old,'project_knowledge')) throw new Error('Unrecognized legacy state database; keep the original and inspect it.');
  const sessionMap=new Map(), latestByTask=new Map();
  for (const row of rows(old,'sessions').sort((a,b)=>String(a.updated_at).localeCompare(String(b.updated_at)))) {
    const id=row.task_id || row.session_id;
    // Keep every distinct old session recoverable; latest session receives the stable task ID.
    latestByTask.set(id,row.session_id);
  }
  // Import the latest snapshot first so the stable ID stays with it.
  const sessions=rows(old,'sessions').sort((a,b)=>String(b.updated_at).localeCompare(String(a.updated_at)));
  for(const row of sessions) {
    const snapshot=parse(row.snapshot_json,{});
    const oldTask=row.task_id || row.session_id;
    const superseded=latestByTask.get(oldTask)!==row.session_id;
    const originalId=superseded?row.session_id:oldTask;
    const id=db.shared?(redactValue(originalId)===originalId?originalId:'legacy-redacted:'+digest(originalId).slice(0,32)):importedKey(db,'tasks',originalId,source);
    const goal=redactValue(row.goal || snapshot.goal || 'Imported task');
    const state={...snapshot,goal,status:row.status==='completed'?'completed':row.status==='blocked'?'blocked':'open',
      nextStep:row.next_step || snapshot.nextStep || '', questions:parse(row.unresolved_questions_json,snapshot.unresolvedQuestions||[]),
      blockers:parse(row.blockers_json,snapshot.blockers||[]),files:(snapshot.files||snapshot.touchedFiles||[]).map(file=>prefix?path.posix.join(prefix,file):file),legacySessionId:row.session_id,legacy:true,...(superseded?{legacySuperseded:true,legacyStatus:row.status,status:'archived'}:{})};
    const ticket=inferredTicket(redactValue(row.branch_name||snapshot.branchName))||inferredTicket(goal);
    const branch=redactValue(row.branch_name||snapshot.branchName||null),created=timestamp(row.created_at),updated=timestamp(row.updated_at);
    if(db.shared)sessionMap.set(row.session_id,importTaskRow(db,repo,{id,ticket,branch,goal,state:json(state),revision:1,created,updated},source));
    else {
      db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)').run(id,ticket,branch,goal,json(state),1,created,updated);
      sessionMap.set(row.session_id,id);
    }
  }
  const map=new Map();
  for(const row of rows(old,'project_knowledge')) {
    // Routine old checkpoint lessons remain in the untouched legacy DB. Only explicit knowledge is promoted.
    if(row.kind!=='reported_knowledge') continue;
    const id=importedKey(db,'memory',row.key,source);
    db.prepare('INSERT INTO memory VALUES (?,?,?,?,?)').run(id,json(bodyOf(row,prefix)),row.revision||1,timestamp(row.recorded_at),timestamp(row.updated_at));
    map.set(row.key,id);
  }
  for(const row of rows(old,'project_knowledge_revisions')) {
    const id=map.get(row.knowledge_key);
    if(id) db.prepare('INSERT OR IGNORE INTO revisions VALUES (?,?,?)').run(id,row.revision,json(bodyOf(parse(row.snapshot_json,{}),prefix)));
  }
  for(const row of rows(old,'project_knowledge_aliases')) {
    const id=map.get(row.canonical_key);
    if(id) {
      const alias=importedKey(db,'memory',row.alias_key,source);
      db.prepare('INSERT INTO aliases(alias,id,details) VALUES (?,?,?)').run(alias,id,row.original_json?json(parse(row.original_json)):null);
    }
  }
  let evidence=0;
  for(const row of rows(old,'project_test_evidence')) for(const side of ['latest_json','previous_json']) {
    const entry=parse(row[side]);
    if(!entry) continue;
    const originalId=entry.verification?.id;
    const id=originalId&&redactValue(originalId)===originalId?originalId:'legacy:'+digest(source+row.key+side).slice(0,32);
    db.prepare('INSERT OR IGNORE INTO evidence VALUES (?,?,?,?)').run(id,null,json({...entry,provenance:'legacy_observed',legacy:true,...(db.shared?{repositoryId:identity(repo),repository:repo.root,worktree:null,originWorktreeUnknown:true}:{})}),timestamp(entry.recordedAt));
    evidence++;
  }
  return {tasks:sessionMap.size,explicitMemory:map.size,evidence,routineLegacyLessonsNotPromoted:rows(old,'project_knowledge').filter(row=>row.kind!=='reported_knowledge').length,originalPreserved:true};
};
const globalImport = (db, old, source, repo, scope) => {
  if(!table(old,'entries')) throw new Error('Unrecognized legacy global database.');
  const hashes=new Set((repo.legacyRoots||repo.worktrees).map(hashProjectPath));
  let count=0;
  for (const row of rows(old,'entries')) {
    if (scope==='global' ? !!row.project_hash : !hashes.has(row.project_hash)) continue;
    const body={text:redactValue(row.content),outcome:'unverified',status:'active',evidence:'Imported from legacy memory; not independently verified.',files:[],fingerprints:{},tags:(()=>{try{const tags=parse(row.tags,[]);return Array.isArray(tags)?tags:[];}catch{return String(row.tags||'').split(',').filter(Boolean);}})(),legacy:true};
    const id=importedKey(db,'memory','legacy-global:'+row.id,source);
    const duplicate=!body.text.includes('[REDACTED]')&&db.prepare('SELECT id,body FROM memory').all().find(existing=>{const current=parse(existing.body);return current.status==='active'&&current.outcome==='unverified'&&current.text===body.text&&!(current.files||[]).length;});
    if(duplicate)db.prepare('INSERT OR IGNORE INTO aliases(alias,id,details) VALUES (?,?,?)').run(id,duplicate.id,json(body));
    else db.prepare('INSERT INTO memory VALUES (?,?,?,?,?)').run(id,json(body),1,timestamp(row.created_at),timestamp(row.updated_at));
    count++;
  }
  return {memory:count};
};
export const importLegacy = (db,repo,scope) => {
  if(scope==='project') {
    for(const root of repo.legacyRoots||repo.worktrees) {
      const owner=repo.worktrees.filter(worktree=>root===worktree||root.startsWith(worktree+path.sep)).sort((a,b)=>b.length-a.length)[0]||repo.root;
      const prefix=path.relative(owner,root).split(path.sep).join('/');
      withSource(db,path.join(root,'.devctx','state.sqlite'),'project',(old,source)=>projectImport(db,old,source,prefix,repo));
    }
    if(process.env.DEVCTX_STATE_DB_PATH) withSource(db,process.env.DEVCTX_STATE_DB_PATH,'project',(old,source)=>projectImport(db,old,source,'',repo));
  }
  // Existing global store is only consulted on opt-in, with old per-project hashes respected.
  if(repo.globalEnabled) withSource(db,repo.globalLegacy,scope,(old,source)=>globalImport(db,old,source,repo,scope));
};
