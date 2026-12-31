import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scopedDatabase } from './shared-scope.js';
import { assertSharedFormat } from './shared-store.js';
import { SCHEMA } from './database.js';
import { sqliteRows } from '../utils/sqlite-rows.js';

const copy=(from,to,table,columns,where='',params=[])=>{
  const names=columns.join(',');
  const insert=to.prepare('INSERT INTO '+table+'('+names+') VALUES ('+columns.map(()=>'?').join(',')+')');
  let count=0;
  for(const row of sqliteRows(from,'SELECT '+names+' FROM '+table+(where?' WHERE '+where:''),...params)){
    insert.run(...columns.map(name=>row[name]));count++;
  }
  return count;
};
// Export, never restore in-place. The snapshot is the lossless rollback
// anchor; downgraded databases are compatible projections of that snapshot.
// No active or original file is modified, and no existing destination is
// overwritten. Stop all clients before selecting a downgrade export.
export const exportRollback=(repo,destination)=>{
  if(!path.isAbsolute(destination))throw new Error('Rollback export directory must be absolute.');
  if(!fs.existsSync(repo.sharedFile)||!fs.lstatSync(repo.sharedFile).isFile())throw new Error('No safe shared database to export.');
  fs.mkdirSync(destination,{mode:0o700});
  const snapshot=path.join(destination,'shared.sqlite');
  fs.closeSync(fs.openSync(snapshot,'wx',0o600));
  const live=new DatabaseSync(repo.sharedFile,{readOnly:true});
  try{assertSharedFormat(live);live.exec('PRAGMA busy_timeout=5000');live.prepare('VACUUM INTO ?').run(snapshot);}
  finally{live.close();}
  const raw=new DatabaseSync(snapshot,{readOnly:true}),manifest={format:'devctx-2.8.2-rollback-export',snapshot,createdAt:new Date().toISOString(),projects:[],losslessSnapshot:true};
  try{
    assertSharedFormat(raw);
    if(raw.prepare('PRAGMA quick_check').all().some(row=>Object.values(row)[0]!=='ok'))throw new Error('Snapshot integrity check failed.');
    for(const entry of raw.prepare('SELECT * FROM repository_registry ORDER BY id').all()){
      const source=scopedDatabase(raw,{root:entry.root,commonDir:entry.common_dir,ticketNamespace:entry.namespace});
      const file=path.join(destination,entry.id+'.sqlite');
      fs.closeSync(fs.openSync(file,'wx',0o600));
      const target=new DatabaseSync(file);
      try{
        target.exec('PRAGMA foreign_keys=ON; BEGIN;'+SCHEMA);
        target.prepare("INSERT INTO meta VALUES ('schema','1'),('override_owner',?)").run(entry.common_dir);
        const counts={},taskRows=source.prepare('SELECT * FROM tasks WHERE id IN (SELECT task_id FROM task_memberships WHERE repository_id=?)').all(entry.id);
        for(const row of taskRows){
          const memberships=source.prepare('SELECT * FROM task_memberships WHERE task_id=? AND repository_id=? ORDER BY created,branch').all(row.id,entry.id);
          const primary=memberships[0],state={...JSON.parse(row.state),...JSON.parse(primary.context),initialCommit:primary.initial_commit,
            sharedRollbackMemberships:memberships.map(m=>({...m,context:JSON.parse(m.context)}))};
          target.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)').run(row.id,row.ticket,primary.branch||null,row.goal,JSON.stringify(state),row.revision,row.created,row.updated);
        }
        counts.tasks=taskRows.length;
        for(const [table,columns] of Object.entries({memory:['id','body','revision','created','updated'],aliases:['alias','id','details'],revisions:['id','revision','body'],imports:['source','imported_at','details']}))
          counts[table]=copy(source,target,table,columns);
        counts.evidence=copy(source,target,'evidence',['id','task_id','body','created'],"json_extract(body,'$.repositoryId')=?",[entry.id]);
        let projectedActivity=0,provenanceActivity=0;
        for(const row of sqliteRows(source,'SELECT * FROM activity WHERE repository_id=? ORDER BY recorded',entry.id)){
          const changed=target.prepare('INSERT OR IGNORE INTO activity VALUES (?,?,?,?)').run(row.task_id,row.kind,row.item,row.recorded).changes;
          projectedActivity+=Number(changed);
          // Keep the entire multi-branch/worktree record even when the v1
          // activity primary key cannot distinguish two identical items.
          if(!changed){
            target.prepare('INSERT OR IGNORE INTO activity VALUES (?,?,?,?)').run(row.task_id,'shared_activity_provenance',JSON.stringify(row),row.recorded);
            provenanceActivity++;
          }
        }
        counts.activity=projectedActivity;counts.additionalActivityProvenance=provenanceActivity;
        const aliases=source.prepare('SELECT legacy_id,task_id FROM task_aliases WHERE repository_id=?').all(entry.id);
        if(target.prepare('PRAGMA foreign_key_check').all().length)throw new Error('Rollback projection violates foreign keys.');
        target.exec('COMMIT');
        manifest.projects.push({repository:entry.root,commonDir:entry.common_dir,namespace:entry.namespace,file,counts,taskAliases:aliases,originalBackup:entry.backup});
      }catch(error){try{target.exec('ROLLBACK');}catch{}throw error;}
      finally{target.close();}
    }
  }finally{raw.close();}
  manifest.instructions='Stop all agents. The shared snapshot retains full cross-repository task identity and history. For a 2.8.2 downgrade select the exported database for each repository using DEVCTX_CORE_DB_PATH; the old version cannot represent unified tickets. Original databases remain untouched. Re-export if newer work was saved after this snapshot.';
  fs.writeFileSync(path.join(destination,'manifest.json'),JSON.stringify(manifest,null,2),{mode:0o600,flag:'wx'});
  return manifest;
};
