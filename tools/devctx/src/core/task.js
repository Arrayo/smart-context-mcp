import { randomUUID } from 'node:crypto';
import { openStore, json, parse, now } from './database.js';
import { clean, words, normalizedKey, inferredTicket, inferredTickets, branchTicket, branchTickets, safeRequest, redactValue, reportRedaction, requireSafeIdentity } from './text.js';
import { safeRelative, git } from './repository.js';
import { applyMemoryOperation, contextWarnings } from './memory.js';
import { canonicalTaskId, attachMember, memberView, localMember, projectState, updateMember, mayAttach, historicalSources, repositoryMembers, legacyBranchlessMember } from './memberships.js';
import { identity } from './shared-scope.js';
import { listEvidence, recordEvidence } from './verification.js';

const get = (db,id) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const stateOf = row => redactValue(parse(row.state,{}));
const brief = row => ({taskId:row.id,ticket:row.ticket,branch:row.branch,goal:row.goal,revision:row.revision,status:stateOf(row).status,updatedAt:row.updated});
const view = row => ({...stateOf(row),...brief(row),createdAt:row.created});
const rows = (db,repo) => db.shared?db.prepare('SELECT * FROM tasks WHERE id IN (SELECT task_id FROM task_memberships WHERE repository_id=?) ORDER BY updated DESC,id').all(identity(repo)):db.prepare('SELECT * FROM tasks ORDER BY updated DESC,id').all();
const check = (row,revision) => {if(!row) throw new Error('Task not found. Use start or list.'); if(revision!==row.revision) throw new Error('Task revision conflict: expectedRevision='+row.revision+' for '+row.id+'. Read the task first.');};
export { inferredTicket, inferredTickets } from './text.js';
const ticketFor=(repo,args)=>args.ticket?.toUpperCase()||branchTicket(args.branch)||inferredTicket(args.goal)||branchTicket(args.branch||repo.branch);
export const capture = repo => {
  if(!repo.commonDir) return {branch:null,commit:null,changedFiles:[],gitAvailable:false};
  try {
    const changed=git(repo.root,['diff','--name-only','-z','HEAD','--']).split('\0').filter(Boolean);
    const untracked=git(repo.root,['ls-files','--others','--exclude-standard','-z']).split('\0').filter(Boolean).filter(f=>!f.startsWith('.devctx/'));
    return redactValue({branch:repo.branch,commit:repo.head,changedFiles:[...new Set([...changed,...untracked])],gitAvailable:true});
  } catch {return {branch:repo.branch,commit:repo.head,gitAvailable:false,warning:'Git change capture unavailable; files not inferred.'};}
};
const listFields=['questions','blockers','completed','decisions','attempts','files','symbols'];
const validateCompletion=state=>{
  if(state.status==='completed'&&state.migrationConflicts?.length)throw new Error('Resolve migrated conflicting checkpoint fields before completing the ticket.');
  if(state.status==='completed'&&(state.questions?.length||state.blockers?.length||state.waitingFor?.trim()||state.nextStep?.trim()))
    throw new Error('Resolve open questions/blockers, waitingFor and nextStep before marking a ticket completed; otherwise close the session without completing the ticket.');
};
const applyUpdate=(repo,old,update={},changes=[])=>{
  const allowed=['goal','nextStep','currentFocus','waitingFor','status','questions','blockers','completed','decisions','attempts','files','symbols'];
  const state={...old};
  for(const key of allowed) if(update[key]!==undefined) {
    const value=update[key];
    state[key]=Array.isArray(value)?[...new Set(value.map(item=>key==='files'?safeRelative(repo.root,item):clean(item)))]:clean(value);
    if(listFields.includes(key)){
      const removed=(old[key]||[]).filter(item=>!state[key].includes(item)).length;
      if(removed)changes.push({field:key,operation:'replace',removed,retained:state[key].length});
    }
  }
  for(const [key,items] of Object.entries(update.append||{})){
    if(!listFields.includes(key)||!Array.isArray(items))throw new Error('Unsupported append field.');
    if(update[key]!==undefined)throw new Error('Do not replace and append the same list in one checkpoint: '+key);
    const previous=state[key]||[];
    state[key]=[...new Set([...previous,...items.map(item=>key==='files'?safeRelative(repo.root,item):clean(item))])];
    if(state[key].length>100)throw new Error('Too many '+key+' items; limit is 100. No checkpoint saved.');
    changes.push({field:key,operation:'append',added:state[key].length-previous.length,total:state[key].length});
  }
  if(state.migrationConflicts)state.migrationConflicts=state.migrationConflicts.filter(conflict=>update[conflict.field]===undefined);
  validateCompletion(state);
  return state;
};
const exactTask=(db,repo,args)=>{
  if(args.taskId){const id=canonicalTaskId(db,repo,args.taskId);return get(db,id)?[get(db,id)]:[];}
  const ticket=ticketFor(repo,args);
  const branch=args.branch||repo.branch;
  const filter=" AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0 ORDER BY updated DESC,id";
  if(ticket) return db.prepare('SELECT * FROM tasks WHERE ticket=?'+filter).all(ticket);
  if(branch&&!/^(main|master|develop|development|trunk|HEAD)$/i.test(branch)) return db.shared?
    db.prepare('SELECT * FROM tasks WHERE id IN (SELECT task_id FROM task_memberships WHERE repository_id=? AND branch=?)'+filter).all(identity(repo),branch):
    db.prepare('SELECT * FROM tasks WHERE branch=?'+filter).all(branch);
  // Never identify a task using similar or identical prose. Shared branches need a ticket or explicit task ID.
  return [];
};
const resumeContext=(db,repo,task)=>{
  // Bounded previews, not a second memory dump. Full fields remain in get.
  const context={},previewed=[];
  for(const field of ['decisions','attempts','questions','blockers']){
    const values=task[field]||[];
    if(!values.length)continue;
    const items=values.slice(-2).map(text=>text.length>220?text.slice(0,220)+'…':text);
    context[field]={items,total:values.length};
    if(values.length>items.length||values.slice(-2).some(text=>text.length>220))previewed.push(field);
  }
  // A ticket in a different branch of this repository may still need the
  // same known traps. Use its recorded local anchors for recall only; never
  // copy another branch's file list into the current checkpoint.
  const related=db.shared?repositoryMembers(db,repo,task.taskId):[];
  const files=[...new Set([...(task.files||[]),...related.flatMap(m=>m.context.files||[])])];
  const symbols=[...new Set([...(task.symbols||[]),...related.flatMap(m=>m.context.symbols||[])])];
  const warnings=contextWarnings(db,repo,files,symbols);
  if(warnings.length)context.memoryWarnings=warnings.map(entry=>({
    key:entry.key,recommendation:entry.recommendation,freshness:entry.freshness,
    text:entry.text.length>220?entry.text.slice(0,220)+'…':entry.text,
    ...(entry.text.length>220?{textPreview:true}:{}),
  }));
  if(previewed.length)context.previewFields=previewed;
  return Object.keys(context).length?context:undefined;
};
const gitBindingWarning='Task has no known branch; metadata saved without attaching a worktree.';
const taskResponse=(db,repo,row,full=false,resuming=false)=>{
  const task=projectState(db,repo,row,view(row));
  const currentMember=!db.shared||(!legacyBranchlessMember(db,repo,row.id)||!!repo.branch)&&!!localMember(db,repo,row.id);
  const knownCheckout=!repo.checkoutUnverified&&currentMember&&task.branch===repo.branch;
  const git=knownCheckout?(full?capture(repo):{branch:repo.branch,commit:repo.head}):{branch:task.branch,commit:null,changedFiles:[],gitAvailable:false,warning:'Task branch/worktree not established; no current Git facts attributed.'};
  const evidence=listEvidence(db,repo,{taskId:row.id,limit:full?3:1,repositoryOnly:!full});
  const memberships=db.shared?memberView(db,row.id):undefined;
  const totalEvidence=db.shared?db.prepare('SELECT count(*) AS total FROM evidence WHERE task_id=?').get(row.id).total:evidence.total;
  if(!full) {
    const preview=value=>typeof value==='string'&&value.length>500?value.slice(0,500)+'…':value;
    const clipped=['nextStep','waitingFor'].filter(field=>typeof task[field]==='string'&&task[field].length>500);
    return {success:true,task:{...brief(row),branch:task.branch,nextStep:preview(task.nextStep),waitingFor:preview(task.waitingFor),questionCount:task.questions?.length||0,blockerCount:task.blockers?.length||0,...(task.migrationConflicts?.length?{migrationConflictCount:task.migrationConflicts.length}:{})},
      branch:repo.branch,commit:git.commit,...(!knownCheckout?{gitAvailable:false,gitWarning:git.warning}:{}),recentEvidence:evidence.evidence.map(e=>({id:e.id,command:preview(e.command),status:e.status,verification:e.verification,freshness:e.freshness,counts:e.counts,exitCode:e.exitCode,...(e.repository?{repository:e.repository,worktree:e.worktree,branch:e.branch}:{})})),
      evidenceTotal:totalEvidence,...(db.shared?{repositories:memberships,repositoryEvidenceTotal:evidence.total}:{}),detailAvailable:true,...(resuming?{resumeContext:resumeContext(db,repo,task)}:{}),...(clipped.length?{previewFields:clipped}:{}),
      ...(evidence.evidence.some(e=>e.command?.length>500)?{evidenceCommandPreview:true}:{})};
  }
  const activity=db.prepare('SELECT '+(db.shared?'kind,item,recorded,repository_id AS repositoryId,worktree,branch':'kind,item,recorded')+' FROM activity WHERE task_id=? ORDER BY recorded DESC,item LIMIT 30').all(row.id);
  const activityTotal=db.prepare('SELECT count(*) AS total FROM activity WHERE task_id=?').get(row.id).total;
  return {success:true,task,git,activity,activityTotal,activityTruncated:activityTotal>activity.length,recentEvidence:evidence.evidence,evidenceTotal:evidence.total,
    ...(db.shared?{repositories:memberships,migrationHistory:historicalSources(db,row.id)}:{})};
};
// Resume an unavailable checkout for display only. Do not bind a different
// branch or insert membership while showing historical context.
export const storedTaskPreview=(db,repo,id,branch)=>{
  const row=get(db,canonicalTaskId(db,repo,id));
  if(!row)return {success:false,error:'Task ID not found.'};
  return {...taskResponse(db,{...repo,branch,checkoutUnverified:true},row,false,true),resumed:true};
};
export const applyTaskOperation=(db,repo,args,snapshot)=>{
  args=safeRequest(args);
  requireSafeIdentity(repo.branch);
  const {action,expectedRevision,offset=0,limit=15}=args;
  const taskId=canonicalTaskId(db,repo,args.taskId);
  if(action==='list') {
    const selected=rows(db,repo).filter(row=>(!args.status||stateOf(row).status===args.status)&&(!args.goal||[...words(args.goal)].some(w=>words(row.goal).has(w))));
    return {success:true,tasks:selected.slice(offset,offset+limit).map(row=>({...brief(row),...(db.shared?{branch:projectState(db,repo,row,stateOf(row)).branch}:{})})),total:selected.length,nextOffset:offset+limit<selected.length?offset+limit:null};
  }
  if(action==='start') {
    if(!args.taskId&&!args.ticket&&(inferredTickets(args.goal).length>1||branchTickets(args.branch||(!inferredTicket(args.goal)?repo.branch:null)).length>1||
      (branchTicket(args.branch)&&inferredTicket(args.goal)&&branchTicket(args.branch)!==inferredTicket(args.goal))))
      throw new Error('Multiple ticket keys found. Specify ticket or taskId explicitly.');
    const matches=exactTask(db,repo,args);
    if(matches.length>1) return {success:false,error:'Multiple tasks match. Choose taskId explicitly.',candidates:matches.map(brief)};
    if(matches.length===1&&!args.newTask){
      const row=matches[0];
      // A prompt naming an imported branchless task is not evidence that
      // its historical work belonged to the launcher's current branch.
      if(db.shared&&legacyBranchlessMember(db,repo,row.id)&&!localMember(db,repo,row.id)&&
        !args.explicitRepository&&!(args.branch&&args.branch===repo.branch)&&(!row.ticket||branchTicket(repo.branch)!==row.ticket)){
        return {...taskResponse(db,{...repo,branch:null},row,false,true),resumed:true,bindingRequired:true,
          warning:'Task has no known branch. Specify the actual repository/worktree when starting work; no branch was attached.'};
      }
      mayAttach(db,repo,row);
      attachMember(db,repo,matches[0].id,{branch:args.branch||repo.branch,initialCommit:args.branch&&args.branch!==repo.branch?null:repo.head});
      return {...taskResponse(db,repo,matches[0],false,true),resumed:true};
    }
    if(args.taskId&&!args.newTask) throw new Error('Task ID not found; no replacement was created.');
    if(!args.goal?.trim()) throw new Error('Provide a goal to create a task, or an existing taskId/ticket.');
    if(!args.taskId&&!ticketFor(repo,args)&&(! (args.branch||repo.branch) || /^(main|master|develop|development|trunk|HEAD)$/i.test(args.branch||repo.branch))) throw new Error('Shared/default branch: specify a ticket, or create an explicit taskId with newTask:true.');
    if(matches.length&&args.newTask&&ticketFor(repo,args)) throw new Error('Ticket already exists. Resume the task instead.');
    const ticket=ticketFor(repo,args);
    if(ticket&&db.prepare("SELECT 1 FROM tasks WHERE ticket=? AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0").get(ticket))throw new Error('Ticket already exists; choose the persisted task ID.');
    if(!ticket&&(args.branch||repo.branch)&&!/^(main|master|develop|development|trunk|HEAD)$/i.test(args.branch||repo.branch)&&exactTask(db,repo,args).length)throw new Error('Branch already identifies a task. Use its task ID or a distinct ticket.');
    const id=args.taskId||('task:'+ (ticket?normalizedKey(ticket)+':':'') +randomUUID());
    if(get(db,id)) throw new Error('Task ID already exists.');
    const at=now(), goal=clean(args.goal);
    const task=applyUpdate(repo,{goal,status:'open',nextStep:'',questions:[],blockers:[],completed:[],decisions:[],attempts:[],files:[],symbols:[]},args.update);
    task.gitAtCheckpoint=snapshot||capture(repo);
    task.initialCommit=repo.head;
    if(db.shared&&branchTicket(repo.branch)&&ticket&&branchTicket(repo.branch)!==ticket)throw new Error('Current branch identifies another ticket; refuse to attach.');
    const {files,symbols,initialCommit,gitAtCheckpoint,...sharedState}=task;
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)').run(id,ticket,args.branch||repo.branch,task.goal,json(db.shared?sharedState:task),1,at,at);
    attachMember(db,repo,id,{branch:args.branch||repo.branch,state:task,initialCommit:args.branch&&args.branch!==repo.branch?null:repo.head});
    const knowledgeChanges=(args.update?.lessons||[]).map(lesson=>applyMemoryOperation(db,repo,{...lesson,action:'save'},'project'));
    return {...taskResponse(db,repo,get(db,id)),resumed:false,...(knowledgeChanges.length?{knowledgeChanges}:{})};
  }
  if(!taskId) throw new Error('taskId is required; no implicit active session is used.');
  const row=get(db,taskId);
  if(!row) throw new Error('Task not found.');
  if(action==='get') return taskResponse(db,repo,row,true);
  if(action==='activity') {
    const total=db.prepare('SELECT count(*) AS total FROM activity WHERE task_id=?').get(taskId).total;
    return {success:true,activity:db.prepare('SELECT '+(db.shared?'kind,item,recorded,repository_id AS repositoryId,worktree,branch':'kind,item,recorded')+' FROM activity WHERE task_id=? ORDER BY recorded DESC,item LIMIT ? OFFSET ?').all(taskId,limit,offset),total,nextOffset:offset+limit<total?offset+limit:null};
  }
  if(action==='evidence') return {success:true,...listEvidence(db,repo,{taskId,offset,limit})};
  if(action==='record_test') {
    // Append-only evidence requires explicit task identity but does not modify task revision.
    if(!args.test) throw new Error('test is required.');
    if(db.shared&&!localMember(db,repo,row.id)){mayAttach(db,repo,row);attachMember(db,repo,row.id);}
    return {success:true,taskId,evidence:recordEvidence(db,repo,taskId,args.test)};
  }
  check(row,expectedRevision);
  const unknownBranch=!!(db.shared&&legacyBranchlessMember(db,repo,row.id)&&(!repo.branch||!localMember(db,repo,row.id)));
  if(db.shared&&!localMember(db,repo,row.id)&&!unknownBranch)throw new Error('Start the task in this repository/branch before saving.');
  if(unknownBranch&&['save','close'].includes(action)&&['files','symbols','lessons'].some(key=>args.update?.[key]!==undefined||args.update?.append?.[key]!==undefined))
    throw new Error('Legacy task has no known branch; start it in the actual worktree before saving files, symbols or lessons. Task metadata can be saved without binding a branch.');
  const checkpointRepo=unknownBranch?{...repo,branch:null}:repo;
  let state=projectState(db,checkpointRepo,row,stateOf(row));
  const listChanges=[];
  if(action==='save') state=applyUpdate(repo,state,args.update||{},listChanges);
  else if(action==='close') state=applyUpdate(repo,state,args.update||{},listChanges);
  else if(action==='archive'||action==='reset') {
    // Reset archives the old task; it is recoverable and never deletes memory/evidence.
    state={...state,status:'archived'};
  } else throw new Error('Unsupported task action.');
  validateCompletion(state);
  if(!unknownBranch)state.gitAtCheckpoint=snapshot||capture(repo);
  // A metadata-only edit cannot add a worktree or capture a different
  // branch's files. Leave the unknown membership's checkpoint untouched.
  const {files:_files,symbols:_symbols,initialCommit:_initialCommit,gitAtCheckpoint:_git,branch:_branch,worktrees:_worktrees,...taskMetadata}=state;
  const persistedState=unknownBranch?taskMetadata:updateMember(db,checkpointRepo,row.id,state);
  db.prepare('UPDATE tasks SET goal=?,state=?,revision=revision+1,updated=? WHERE id=?').run(state.goal||row.goal,json(persistedState),now(),row.id);
  const knowledgeChanges=(args.update?.lessons||[]).map(lesson=>applyMemoryOperation(db,repo,{...lesson,action:'save'},'project'));
  return {...taskResponse(db,repo,get(db,row.id),false),persisted:true,...(unknownBranch?{bindingRequired:true,warning:gitBindingWarning}:{}),...(listChanges.length?{listChanges}:{}),...(knowledgeChanges.length?{knowledgeChanges}:{}),...(action==='close'?{closedSession:true,taskCompleted:state.status==='completed',completionNote:state.status==='completed'?'Session closed; ticket marked completed.':'Session checkpoint saved; ticket is not completed. Set update.status to completed only when all work is resolved.'}:{})};
};
export const taskOperation=(repo,args)=>{
  // Git inspection is I/O and does not depend on the SQLite snapshot. Do it
  // before acquiring the writer lock for explicit checkpoints/new tasks.
  const snapshot=['save','close','archive','reset'].includes(args.action)||(args.action==='start'&&args.newTask)?capture(repo):undefined;
  const sanitized=safeRequest(args);
  return reportRedaction(openStore(repo,'project',db=>applyTaskOperation(db,repo,sanitized,snapshot)),json(sanitized)!==json(args));
};
