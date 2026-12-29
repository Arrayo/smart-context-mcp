import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { digest } from './repository.js';

// The SQL submitted by the server is static application SQL, never user SQL.
// A namespace has one task ledger; project memory/index/bindings are isolated
// table families in the same SQLite transaction. Generated identifiers contain
// only a fixed prefix and hex, never paths, ticket text or user input.
const namespaceTables=['tasks','tasks_ticket','tasks_branch','tasks_unique_ticket','evidence','evidence_task','evidence_origin','activity','task_memberships','task_memberships_repo','task_aliases','task_aliases_legacy','task_sources'];
const projectTables=['meta','memory','aliases','revisions','imports','client_bindings','memory_exact_prefix','memory_anchors','memory_anchors_id','memory_lexical','memory_lexical_id','memory_lexical_dirty','memory_lexical_insert','memory_lexical_update','memory_lexical_delete','memory_anchor_insert','memory_anchor_update','memory_anchor_delete'];
export const identity=repo=>digest(repo.commonDir||repo.root);
export const namespace=repo=>repo.ticketNamespace||'default';
export const sharedPath=()=>path.resolve(process.env.DEVCTX_SHARED_DB_PATH||
  (process.env.DEVCTX_CATALOG_DIR?path.join(process.env.DEVCTX_CATALOG_DIR,'shared-2.8.3.sqlite'):path.join(os.homedir(),'.devctx','shared-2.8.3.sqlite')));
export const sharedMode=repo=>!!repo?.commonDir&&repo.sharedFile&&process.env.DEVCTX_STORAGE_MODE!=='legacy'&&!process.env.DEVCTX_CORE_DB_PATH;
export const storeExists=repo=>fs.existsSync(repo.stateFile)||(sharedMode(repo)&&fs.existsSync(repo.sharedFile));
export const scopedDatabase=(raw,repo)=>{
  const n='n_'+digest(namespace(repo))+'_',p='r_'+identity(repo)+'_';
  const names=new Map([...namespaceTables.map(name=>[name,n+name]),...projectTables.map(name=>[name,p+name])]);
  // Skip quoted strings/identifiers and SQL comments. All SQL identifiers
  // used by this module and its callers are unquoted, controlled names.
  const sql=text=>text.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\b[A-Za-z_][A-Za-z_0-9]*\b/g,part=>names.get(part)||part);
  return {raw,shared:true,repo,repositoryId:identity(repo),namespace:namespace(repo),
    tableName:name=>names.get(name)||name,prepare:text=>raw.prepare(sql(text)),exec:text=>raw.exec(sql(text))};
};
export const qualifiedActivity=(db,repo,taskId,kind,item,recorded,replace=false)=>{
  if(db.shared)return db.prepare('INSERT OR '+(replace?'REPLACE':'IGNORE')+' INTO activity(task_id,kind,item,recorded,repository_id,worktree,branch) VALUES (?,?,?,?,?,?,?)')
    .run(taskId,kind,item,recorded,identity(repo),repo.root,repo.branch||'');
  return db.prepare('INSERT OR '+(replace?'REPLACE':'IGNORE')+' INTO activity VALUES (?,?,?,?)').run(taskId,kind,item,recorded);
};
export const evidenceInRepo=(db,repo,body)=>!db.shared||body.repositoryId===identity(repo);
