import { identity } from './shared-scope.js';
import { branchTicket, redactValue } from './text.js';
import { digest } from './repository.js';

const parse=text=>JSON.parse(text||'{}');
const json=JSON.stringify;
const unique=items=>[...new Set(items)];
export const canonicalTaskId=(db,repo,id)=>{
  if(!db.shared||!id)return id;
  const local=db.prepare('SELECT task_id FROM task_aliases WHERE repository_id=? AND legacy_id=?').get(identity(repo),id);
  if(local)return local.task_id;
  if(db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id))return id;
  const aliases=db.prepare('SELECT DISTINCT task_id FROM task_aliases WHERE legacy_id=? LIMIT 2').all(id);
  if(aliases.length>1)throw new Error('Ambiguous historical task ID; specify its repository.');
  return aliases[0]?.task_id||id;
};
export const membersOf=(db,id)=>db.shared?db.prepare('SELECT * FROM task_memberships WHERE task_id=? ORDER BY created,repository_id,branch').all(id).map(row=>({...row,context:parse(row.context)})):[];
export const localMember=(db,repo,id,branch=repo.branch)=>db.shared?db.prepare('SELECT * FROM task_memberships WHERE task_id=? AND repository_id=? AND branch=?').get(id,identity(repo),branch||''):null;
export const legacyBranchlessMember=(db,repo,id)=>db.shared&&localMember(db,repo,id,null)&&db.prepare(
  "SELECT 1 FROM task_sources WHERE task_id=? AND repository_id=? AND COALESCE(json_extract(snapshot,'$.branch'),'')='' LIMIT 1").get(id,identity(repo));
export const repositoryMembers=(db,repo,id)=>membersOf(db,id).filter(m=>m.repository_id===identity(repo));
const contextOf=state=>({files:state.files||[],symbols:state.symbols||[],gitAtCheckpoint:state.gitAtCheckpoint||null});
export const attachMember=(db,repo,id,{branch=repo.branch,state={},initialCommit=repo.head,root=repo.root}={})=>{
  if(!db.shared)return;
  const key=identity(repo),name=branch||'',at=new Date().toISOString();
  const previous=localMember(db,repo,id,name);
  if(previous){
    if(previous.root!==root){
      const context=parse(previous.context);
      db.prepare('UPDATE task_memberships SET root=?,context=? WHERE task_id=? AND repository_id=? AND branch=?').run(root,json({...context,worktrees:unique([...(context.worktrees||[]),previous.root,root])}),id,key,name);
    }
    return;
  }
  db.prepare('INSERT INTO task_memberships VALUES (?,?,?,?,?,?,?,?)').run(id,key,name,root,repo.commonDir||repo.root,initialCommit||null,json({...contextOf(state),worktrees:[root]}),at);
};
export const projectState=(db,repo,row,state)=>{
  if(!db.shared)return state;
  const member=localMember(db,repo,row.id)||repositoryMembers(db,repo,row.id).find(m=>m.branch===row.branch)||repositoryMembers(db,repo,row.id)[0];
  const context=member?typeof member.context==='string'?parse(member.context):member.context:{files:[],symbols:[]};
  return {...state,...context,initialCommit:member?.initial_commit??null,branch:member?member.branch||null:row.branch};
};
export const updateMember=(db,repo,id,state)=>{
  if(!db.shared)return state;
  const member=localMember(db,repo,id);
  if(!member)throw new Error('Task is not associated with this repository/branch. Start it here explicitly first.');
  db.prepare('UPDATE task_memberships SET context=? WHERE task_id=? AND repository_id=? AND branch=?').run(json({...contextOf(state),worktrees:unique([...(parse(member.context).worktrees||[]),repo.root])}),id,identity(repo),member.branch);
  const {files,symbols,initialCommit,gitAtCheckpoint,branch,worktrees,...shared}=state;
  return shared;
};
export const memberView=(db,id)=>membersOf(db,id).map(({repository_id,branch,root,common_dir,initial_commit,context})=>({
  repositoryId:repository_id,repository:root,commonDir:common_dir,branch:branch||null,worktrees:context.worktrees||[root],initialCommit:initial_commit,files:context.files||[],symbols:context.symbols||[],gitAtCheckpoint:context.gitAtCheckpoint||null
}));
export const mayAttach=(db,repo,row)=>{
  if(!db.shared)return true;
  const ticket=branchTicket(repo.branch);
  if(ticket&&row.ticket&&ticket!==row.ticket)throw new Error('Current branch identifies another ticket; refuse to attach.');
  return true;
};
// Import older rows into the canonical ledger without overwriting conflicting
// history. Every original row remains available in task_sources and backup.
export const importTaskRow=(db,repo,row,source)=>{
  const state=redactValue(parse(row.state)),superseded=state.legacySuperseded===true||state.legacySuperseded===1;
  const ticket=row.ticket?.toUpperCase()||null;
  const existing=ticket&&!superseded?db.prepare("SELECT * FROM tasks WHERE ticket=? AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0 ORDER BY created,id LIMIT 1").get(ticket):null;
  let id=existing?.id||row.id;
  if(!existing&&db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id))id='import:'+digest(identity(repo)+'\0'+row.id);
  if(!existing){
    const {files,symbols,gitAtCheckpoint,initialCommit,...canonical}=state;
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)').run(id,ticket,row.branch,redactValue(row.goal),json(canonical),row.revision,row.created,row.updated);
  }else{
    const original=parse(existing.state),newer=row.updated>existing.updated,primary=newer?state:original,other=newer?original:state;
    const merged={...primary};
    const conflicts=[...(original.migrationConflicts||[]),...(state.migrationConflicts||[])];
    for(const field of ['goal','nextStep','waitingFor','currentFocus','status'])if(original[field]&&state[field]&&original[field]!==state[field])
      conflicts.push({field,values:[original[field],state[field]],sourceRepository:repo.root});
    if(conflicts.length)merged.migrationConflicts=[...new Map(conflicts.map(conflict=>[JSON.stringify(conflict),conflict])).values()];
    for(const field of ['questions','blockers','completed','decisions','attempts'])merged[field]=unique([...(primary[field]||[]),...(other[field]||[])]);
    for(const field of ['nextStep','waitingFor','currentFocus'])if(!merged[field]&&other[field])merged[field]=other[field];
    // Status is an explicit lifecycle decision, not a consequence of
    // historical notes. Prefer the latest explicit checkpoint; tied states
    // favor unresolved work and otherwise archived over completed.
    const statuses=[original.status,state.status];
    merged.status=primary.status||other.status||'open';
    if(row.updated===existing.updated&&statuses[0]!==statuses[1])
      merged.status=['blocked','open','archived','completed'].find(status=>statuses.includes(status))||merged.status;
    const {files,symbols,gitAtCheckpoint,initialCommit,...canonical}=merged;
    db.prepare('UPDATE tasks SET goal=?,state=?,revision=?,updated=? WHERE id=?').run(newer?redactValue(row.goal):existing.goal,json(canonical),Math.max(row.revision,existing.revision)+1,newer?row.updated:existing.updated,id);
  }
  db.prepare('INSERT OR IGNORE INTO task_sources VALUES (?,?,?,?,?)').run(id,identity(repo),row.id,source,json({...redactValue(row),state}));
  db.prepare('INSERT OR IGNORE INTO task_aliases VALUES (?,?,?)').run(identity(repo),row.id,id);
  const previous=localMember(db,repo,id,row.branch);
  attachMember(db,repo,id,{branch:row.branch,state,initialCommit:state.initialCommit||null});
  if(previous){
    const context=parse(previous.context);
    db.prepare('UPDATE task_memberships SET context=? WHERE task_id=? AND repository_id=? AND branch=?').run(json({...context,files:unique([...(context.files||[]),...(state.files||[])]),symbols:unique([...(context.symbols||[]),...(state.symbols||[])])}),id,identity(repo),row.branch||'');
  }
  return id;
};
export const historicalSources=(db,id)=>db.shared?db.prepare('SELECT repository_id,legacy_id,source,snapshot FROM task_sources WHERE task_id=? ORDER BY repository_id,legacy_id').all(id).map(row=>({...row,snapshot:parse(row.snapshot)})):[];

// Existing 2.8.3 ledgers may have reopened all-terminal imports. Never
// silently undo a later user checkpoint. The report provides evidence and
// leaves correcting a ticket's lifecycle to an explicit user action.
export const migrationStatusReview=(db,repo)=>{
  if(!db.shared)return [];
  const tasks=db.prepare("SELECT t.id,t.ticket,t.state,t.updated,t.revision FROM tasks t WHERE json_extract(t.state,'$.status') IN ('open','blocked') AND EXISTS (SELECT 1 FROM task_memberships m WHERE m.task_id=t.id AND m.repository_id=?)").all(identity(repo));
  const result=[];
  for(const task of tasks){
    const records=historicalSources(db,task.id).map(source=>source.snapshot);
    if(records.length<2||records.some(row=>!['archived','completed'].includes(row.state?.status)))continue;
    records.sort((a,b)=>String(b.updated).localeCompare(String(a.updated)));
    result.push({taskId:task.id,ticket:task.ticket,status:parse(task.state).status,expectedRevision:task.revision,
      priorStatuses:unique(records.map(row=>row.state.status)),mostRecentImportedStatus:records[0].state.status,
      checkpointUpdatedSinceImport:task.updated!==records[0].updated,action:'review_manually'});
  }
  return result;
};
