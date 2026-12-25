#!/usr/bin/env node
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { repository } from '../src/core/repository.js';
import { openStore } from '../src/core/database.js';
try {
  const repo=repository();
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
  console.log(JSON.stringify({version:JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,root:repo.root,commonGitDirectory:repo.commonDir,branch:repo.branch,database:repo.stateFile,project:inspect(repo.stateFile),
    global:repo.globalEnabled?inspect(repo.globalFile):{status:'disabled'},
    legacySources:repo.worktrees.map(root=>root+'/.devctx/state.sqlite').filter(file=>fs.existsSync(file)),
    advice:'Run smart-context-doctor --migrate to import old project state; originals are preserved.'},null,2));
}catch(error){console.error(JSON.stringify({success:false,error:error.message,advice:'Keep original database; inspect a copy.'}));process.exitCode=1;}
