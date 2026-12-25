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
    const db=new DatabaseSync(file,{readOnly:true});
    try{
      const check=db.prepare('PRAGMA quick_check').all();
      const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name);
      const healthy=check.every(row=>Object.values(row)[0]==='ok');
      const required=['tasks','memory','evidence','imports','client_bindings','activity'];
      if(!healthy||required.some(t=>!tables.includes(t)))return {status:healthy?'schema_pending_or_unknown':'integrity_check_failed',advice:'Preserve database; inspect a backup. Never delete automatically.'};
      return {status:'healthy',tasks:db.prepare('SELECT count(*) AS total FROM tasks').get().total,
        memory:db.prepare('SELECT count(*) AS total FROM memory').get().total,evidence:db.prepare('SELECT count(*) AS total FROM evidence').get().total,
        imports:db.prepare('SELECT * FROM imports').all()};
    }finally{db.close();}
  };
  console.log(JSON.stringify({version:JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,root:repo.root,commonGitDirectory:repo.commonDir,branch:repo.branch,database:repo.stateFile,project:inspect(repo.stateFile),
    global:repo.globalEnabled?inspect(repo.globalFile):{status:'disabled'},
    legacySources:repo.worktrees.map(root=>root+'/.devctx/state.sqlite').filter(file=>fs.existsSync(file)),
    advice:'Run smart-context-doctor --migrate to import old project state; originals are preserved.'},null,2));
}catch(error){console.error(JSON.stringify({success:false,error:error.message,advice:'Keep original database; inspect a copy.'}));process.exitCode=1;}
