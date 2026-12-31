import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { scopedDatabase, identity, namespace } from './shared-scope.js';
import { importTaskRow } from './memberships.js';
import { redactValue } from './text.js';
import { digest } from './repository.js';
import { sqliteRows } from '../utils/sqlite-rows.js';

export const SHARED_FORMAT='devctx-shared-1';
const legacyTables=['meta','tasks','memory','aliases','revisions','evidence','activity','client_bindings','imports'];
const tableExists=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const rows=(db,name)=>tableExists(db,name)?db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all():[];
const fingerprint=db=>{
  const hash=createHash('sha256');
  for(const name of legacyTables){
    hash.update(name+'\0');
    if(tableExists(db,name))for(const row of sqliteRows(db,'SELECT * FROM '+name+' ORDER BY rowid'))hash.update(JSON.stringify(row)+'\n');
  }
  return hash.digest('hex');
};
const stamp=file=>JSON.stringify([file,file+'-wal'].map(p=>{try{const s=fs.statSync(p,{bigint:true});return [String(s.size),String(s.mtimeNs),String(s.ino)];}catch{return null;}}));
const validateLegacy=db=>{
  if(!tableExists(db,'meta')||db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value!=='1'||
    legacyTables.some(t=>!tableExists(db,t)))throw new Error('Unsupported 2.8 project database; original preserved. Inspect with smart-context-doctor.');
  if(db.prepare('PRAGMA quick_check').all().some(r=>Object.values(r)[0]!=='ok')||db.prepare('PRAGMA foreign_key_check').all().length)
    throw new Error('Legacy database failed integrity checks; original preserved.');
};
// WAL/SHM creation, checkpointing and file mtimes are physical details,
// not evidence of an edit. Verify a consistent logical snapshot and check
// for concurrent commits using the same read connection. Cache only the
// stamp observed before the snapshot; a later physical change triggers
// another verification instead of hiding a possible later writer.
const verifyLegacy=(file,expected,message)=>{
  const identity=()=>{const stat=fs.lstatSync(file,{bigint:true});if(!stat.isFile())throw new Error('Legacy database must be a regular file.');return String(stat.dev)+':'+String(stat.ino);};
  const original=identity();
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec('PRAGMA busy_timeout=1000');
    const before=db.prepare('PRAGMA data_version').get().data_version;
    const observed=stamp(file);
    db.exec('BEGIN');
    validateLegacy(db);
    if(fingerprint(db)!==expected)throw new Error(message);
    db.exec('COMMIT');
    if(db.prepare('PRAGMA data_version').get().data_version!==before)
      throw new Error('Legacy database committed a concurrent change; stop older clients and retry. Both databases preserved.');
    if(identity()!==original)throw new Error('Legacy database file replaced during verification; original data preserved.');
    return observed;
  }finally{db.close();}
};
const secureFile=file=>{
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  if(fs.existsSync(file)&&!fs.lstatSync(file).isFile())throw new Error('Unsafe DevCtx database path.');
  if(!fs.existsSync(file))try{fs.closeSync(fs.openSync(file,'wx',0o600));}catch(error){if(error.code!=='EEXIST')throw error;}
};
export const assertSharedFormat=raw=>{
  const tables=raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  if(!tables.length)return;
  if(!tableExists(raw,'shared_meta')||raw.prepare("SELECT value FROM shared_meta WHERE key='format'").get()?.value!==SHARED_FORMAT)
    throw new Error('Unknown or unsupported shared database format; preserve original.');
};
const registrySchema=`
CREATE TABLE IF NOT EXISTS shared_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS repository_registry(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,root TEXT NOT NULL,common_dir TEXT NOT NULL,legacy_file TEXT NOT NULL,backup TEXT,legacy_fingerprint TEXT,legacy_stamp TEXT);
INSERT OR IGNORE INTO shared_meta VALUES ('format','${SHARED_FORMAT}');
`;
const membershipSchema=`
CREATE UNIQUE INDEX IF NOT EXISTS tasks_unique_ticket ON tasks(ticket) WHERE ticket IS NOT NULL AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0;
CREATE INDEX IF NOT EXISTS evidence_origin ON evidence(task_id,json_extract(body,'$.repositoryId'),json_extract(body,'$.branch'),created);
CREATE TABLE IF NOT EXISTS task_memberships(task_id TEXT NOT NULL REFERENCES tasks(id),repository_id TEXT NOT NULL,branch TEXT NOT NULL,root TEXT NOT NULL,common_dir TEXT NOT NULL,initial_commit TEXT,context TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(task_id,repository_id,branch));
CREATE INDEX IF NOT EXISTS task_memberships_repo ON task_memberships(repository_id,branch);
CREATE TABLE IF NOT EXISTS task_aliases(repository_id TEXT NOT NULL,legacy_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES tasks(id),PRIMARY KEY(repository_id,legacy_id));
CREATE INDEX IF NOT EXISTS task_aliases_legacy ON task_aliases(legacy_id);
CREATE TABLE IF NOT EXISTS task_sources(task_id TEXT NOT NULL REFERENCES tasks(id),repository_id TEXT NOT NULL,legacy_id TEXT NOT NULL,source TEXT NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(task_id,repository_id,legacy_id,source));
`;
const oldActivity='CREATE TABLE IF NOT EXISTS activity(task_id TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, item TEXT NOT NULL, recorded TEXT NOT NULL, PRIMARY KEY(task_id,kind,item));';
const newActivity='CREATE TABLE IF NOT EXISTS activity(task_id TEXT NOT NULL REFERENCES tasks(id),kind TEXT NOT NULL,item TEXT NOT NULL,recorded TEXT NOT NULL,repository_id TEXT NOT NULL,worktree TEXT NOT NULL,branch TEXT NOT NULL,PRIMARY KEY(task_id,repository_id,branch,worktree,kind,item));';
export const initializeShared=(raw,repo,schema,initializeMemoryIndex)=>{
  raw.exec(registrySchema);
  const registry=raw.prepare('SELECT * FROM repository_registry WHERE id=?').get(identity(repo));
  if(registry&&registry.namespace!==namespace(repo))throw new Error('Repository namespace changed after migration. Keep the previous namespace or export state before changing it.');
  const db=scopedDatabase(raw,repo);
  // DDL is idempotent and all data writes share the same transaction.
  // Shared activity has repository-qualified identity; other schemas use
  // the existing stable v1 record layout.
  db.exec(schema.replace(oldActivity,newActivity)+membershipSchema);
  // Index names are globally unique inside SQLite too.
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema','1')").run();
  initializeMemoryIndex(db);
  if(!registry)raw.prepare('INSERT INTO repository_registry(id,namespace,root,common_dir,legacy_file) VALUES (?,?,?,?,?)')
    .run(identity(repo),namespace(repo),repo.root,repo.commonDir,repo.stateFile);
  else if(registry.root!==repo.root)raw.prepare('UPDATE repository_registry SET root=? WHERE id=?').run(repo.root,identity(repo));
  return db;
};
const snapshotLegacy=(file,backup)=>{
  if(fs.lstatSync(file).isSymbolicLink())throw new Error('Legacy database must not be a symlink.');
  const source=new DatabaseSync(file,{readOnly:true});
  try{
    source.exec('PRAGMA busy_timeout=1000');
    validateLegacy(source);
    // VACUUM INTO makes a consistent standalone image including WAL data.
    secureFile(backup);
    source.prepare('VACUUM INTO ?').run(backup);
    fs.chmodSync(backup,0o600);
  }finally{source.close();}
};
const insert=(db,table,columns,values,ignore=false)=>db.prepare('INSERT '+(ignore?'OR IGNORE ':'')+'INTO '+table+'('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')').run(...values);
export const migrateProject=(db,repo)=>{
  const raw=db.raw,file=repo.stateFile,key=identity(repo);
  if(!fs.existsSync(file))return;
  if(path.resolve(file)===path.resolve(repo.sharedFile))throw new Error('Shared database cannot overwrite its legacy source.');
  const registration=raw.prepare('SELECT * FROM repository_registry WHERE id=?').get(key);
  const currentStamp=stamp(file);
  if(registration.legacy_fingerprint){
    if(registration.legacy_stamp!==currentStamp){
      const observed=verifyLegacy(file,registration.legacy_fingerprint,
        'Legacy database changed after migration. Stop old DevCtx clients and export/reconcile before continuing; both databases preserved.');
      raw.prepare('UPDATE repository_registry SET legacy_stamp=? WHERE id=?').run(observed,key);
    }
    return;
  }
  // Old clients should be stopped during upgrade; detect a late writer
  // rather than silently accepting a split brain.
  const backup=path.join(path.dirname(repo.sharedFile),'backups',key+'-'+randomUUID()+'.sqlite');
  snapshotLegacy(file,backup);
  const old=new DatabaseSync(backup,{readOnly:true});
  try{
    validateLegacy(old);
    const taskMap=new Map(),evidenceMap=new Map(),oldTasks=rows(old,'tasks'),oldTaskRows=new Map(oldTasks.map(task=>[task.id,task]));
    for(const row of oldTasks)taskMap.set(row.id,importTaskRow(db,repo,row,backup));
    for(const row of rows(old,'evidence')){
      let id=row.id;
      if(db.prepare('SELECT 1 FROM evidence WHERE id=?').get(id))id='import:'+digest(key+'\0'+id);
      const originalBody=redactValue(JSON.parse(row.body));
      const body={...originalBody,repositoryId:key,repository:repo.root,worktree:originalBody.repositoryId===key?originalBody.worktree||null:null,originWorktreeUnknown:originalBody.repositoryId!==key||!originalBody.worktree};
      insert(db,'evidence',['id','task_id','body','created'],[id,taskMap.get(row.task_id)||null,JSON.stringify(body),row.created]);
      evidenceMap.set(row.id,id);
    }
    const remap=body=>{
      if(!body)return body;
      const parsed=redactValue(JSON.parse(body));
      if(parsed.evidenceId&&evidenceMap.has(parsed.evidenceId))parsed.evidenceId=evidenceMap.get(parsed.evidenceId);
      return JSON.stringify(parsed);
    };
    for(const row of rows(old,'memory'))insert(db,'memory',['id','body','revision','created','updated'],[row.id,remap(row.body),row.revision,row.created,row.updated]);
    for(const row of rows(old,'aliases'))insert(db,'aliases',['alias','id','details'],[row.alias,row.id,remap(row.details??null)]);
    for(const row of rows(old,'revisions'))insert(db,'revisions',['id','revision','body'],[row.id,row.revision,remap(row.body)]);
    for(const row of rows(old,'activity')){
      const id=taskMap.get(row.task_id);
      if(!id)throw new Error('Unmapped legacy activity; migration aborted.');
      const task=oldTaskRows.get(row.task_id);
      insert(db,'activity',['task_id','kind','item','recorded','repository_id','worktree','branch'],[id,row.kind,row.item,row.recorded,key,'',task?.branch||''],true);
    }
    for(const row of rows(old,'client_bindings')){
      const id=taskMap.get(row.task_id);
      if(id)insert(db,'client_bindings',['client_key','task_id','head','branch'],[row.client_key,id,row.head,row.branch],true);
    }
    for(const row of rows(old,'imports'))insert(db,'imports',['source','imported_at','details'],[row.source,row.imported_at,row.details],true);
    const signature=fingerprint(old);
    const verifiedStamp=verifyLegacy(file,signature,'Legacy database changed during migration; stop old clients and retry. Backup preserved.');
    raw.prepare('UPDATE repository_registry SET backup=?,legacy_fingerprint=?,legacy_stamp=? WHERE id=?').run(backup,signature,verifiedStamp,key);
  }finally{old.close();}
};
export const openSharedStore=(repo,operation,{schema,begin,initializeMemoryIndex,importLegacy})=>{
  const file=repo.sharedFile;
  if([repo.stateFile,repo.globalFile,repo.globalLegacy,process.env.DEVCTX_STATE_DB_PATH,...repo.worktrees.map(root=>path.join(root,'.devctx','state.sqlite'))].filter(Boolean).some(value=>path.resolve(value)===path.resolve(file)))throw new Error('Shared database must not overwrite a project or legacy database.');
  secureFile(file);
  const raw=new DatabaseSync(file);
  try{
    begin(raw,process.env.DEVCTX_HOOK==='1'?250:30000,assertSharedFormat);
    try{
      assertSharedFormat(raw);
      const db=initializeShared(raw,repo,schema,initializeMemoryIndex);
      migrateProject(db,repo);
      importLegacy(db,repo,'project');
      const value=operation(db);
      raw.exec('COMMIT');
      return value;
    }catch(error){try{raw.exec('ROLLBACK');}catch{}throw error;}
  }finally{raw.close();}
};
