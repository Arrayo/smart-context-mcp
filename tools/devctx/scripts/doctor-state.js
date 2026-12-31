#!/usr/bin/env node
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { repository } from '../src/core/repository.js';
import { sharedMode, scopedDatabase, identity } from '../src/core/shared-scope.js';
import { assertSharedFormat } from '../src/core/shared-store.js';
import { exportRollback } from '../src/core/rollback.js';
import { openStore } from '../src/core/database.js';
import { migrationStatusReview } from '../src/core/memberships.js';
try {
  const repo=repository();
  const rollbackAt=process.argv.indexOf('--rollback-export');
  if(rollbackAt>=0){
    const target=process.argv[rollbackAt+1];
    if(!target)throw new Error('Provide an absolute, new export directory.');
    console.log(JSON.stringify(exportRollback(repo,target),null,2));
    process.exit(0);
  }
  const migrate=process.argv.includes('--migrate');
  if(migrate)openStore(repo,'project',()=>null);
  const inspect=file=>{
    if(!fs.existsSync(file))return {status:'not_initialized'};
    if(fs.lstatSync(file).isSymbolicLink())return {status:'unsafe_symlink',advice:'Preserve the database; use a regular file.'};
    const db=new DatabaseSync(file,{readOnly:true});
    try{
      db.exec('PRAGMA busy_timeout=1000; BEGIN;');
      const check=db.prepare('PRAGMA quick_check').all();
      const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name);
      const healthy=check.every(row=>Object.values(row)[0]==='ok');
      const required=['meta','tasks','memory','aliases','revisions','evidence','imports','client_bindings','activity'];
      if(!healthy)return {status:'integrity_check_failed',advice:'Preserve database; inspect a backup. Never delete automatically.'};
      if(required.some(t=>!tables.includes(t)))return {status:'schema_pending_or_unknown',advice:'Preserve database; inspect schema or run an appropriate migration.'};
      const schema=db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value;
      if(schema!=='1')return {status:schema?'unsupported_schema':'schema_pending_or_unknown',schema,advice:'Preserve database; use a compatible server.'};
      if(db.prepare('PRAGMA foreign_key_check').all().length)return {status:'integrity_check_failed',advice:'Preserve database; inspect a backup. Never delete automatically.'};
      return {status:'healthy',tasks:db.prepare('SELECT count(*) AS total FROM tasks').get().total,
        memory:db.prepare('SELECT count(*) AS total FROM memory').get().total,evidence:db.prepare('SELECT count(*) AS total FROM evidence').get().total,
        imports:db.prepare('SELECT * FROM imports').all()};
    }catch(error){
      if(Number.isInteger(error.errcode)&&[5,6].includes(error.errcode&0xff))return {status:'temporarily_unavailable',advice:'Database is busy; retry later.'};
      throw error;
    }finally{db.close();}
  };
  const inspectShared=()=>{
    if(!fs.existsSync(repo.sharedFile))return {status:fs.existsSync(repo.stateFile)?'migration_pending':'not_initialized',legacy:inspect(repo.stateFile)};
    if(!fs.lstatSync(repo.sharedFile).isFile())return {status:'unsafe_symlink'};
    const raw=new DatabaseSync(repo.sharedFile,{readOnly:true});
    try{
      raw.exec('PRAGMA busy_timeout=1000; BEGIN;');
      assertSharedFormat(raw);
      if(raw.prepare('PRAGMA quick_check').all().some(row=>Object.values(row)[0]!=='ok')||raw.prepare('PRAGMA foreign_key_check').all().length)return {status:'integrity_check_failed',advice:'Preserve both databases.'};
      const registration=raw.prepare('SELECT * FROM repository_registry WHERE id=?').get(identity(repo));
      if(!registration)return {status:'migration_pending',legacy:inspect(repo.stateFile)};
      const db=scopedDatabase(raw,repo);
      return {status:'healthy',schema:'shared-1',namespace:registration.namespace,repositories:raw.prepare('SELECT count(*) n FROM repository_registry').get().n,
        tasks:db.prepare('SELECT count(DISTINCT task_id) n FROM task_memberships WHERE repository_id=?').get(identity(repo)).n,
        memory:db.prepare('SELECT count(*) n FROM memory').get().n,backup:registration.backup,legacyPreserved:fs.existsSync(repo.stateFile),migrationStatusReview:migrationStatusReview(db,repo),imports:db.prepare('SELECT * FROM imports').all()};
    }catch(error){return {status:'temporarily_unavailable_or_unknown',advice:'Preserve database; inspect a backup.',error:error.message};}
    finally{raw.close();}
  };
  console.log(JSON.stringify({version:JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,root:repo.root,commonGitDirectory:repo.commonDir,branch:repo.branch,database:sharedMode(repo)?repo.sharedFile:repo.stateFile,project:sharedMode(repo)?inspectShared():inspect(repo.stateFile),
    global:repo.globalEnabled?inspect(repo.globalFile):{status:'disabled'},
    legacySources:repo.worktrees.map(root=>root+'/.devctx/state.sqlite').filter(file=>fs.existsSync(file)),
    advice:'Run smart-context-doctor --migrate to import the current project; originals are preserved. For a downgrade, stop clients and run smart-context-doctor --rollback-export /absolute/new-directory.'},null,2));
}catch(error){console.error(JSON.stringify({success:false,error:error.message,advice:'Keep original database; inspect a copy.'}));process.exitCode=1;}
