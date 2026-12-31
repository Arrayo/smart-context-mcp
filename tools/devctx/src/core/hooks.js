import path from 'node:path';
import { digest, git, safeRelative } from './repository.js';
import { openStore, now } from './database.js';
import { inferredTicket, inferredTickets, applyTaskOperation } from './task.js';
import { fileWarnings } from './memory.js';
import { recordEvidence } from './verification.js';
import { clean, redactValue, requireSafeIdentity, branchTicket, branchTickets } from './text.js';
import { storeExists, qualifiedActivity } from './shared-scope.js';
import { originOf } from './remote.js';

export const keyFor=input=>digest(String(input.client||'claude')+'\0'+String(input.session_id||'')+'\0'+String(input.agent_id||''));
export const bind=(db,key,taskId,repo)=>db.prepare('INSERT INTO client_bindings VALUES (?,?,?,?) ON CONFLICT(client_key) DO UPDATE SET task_id=excluded.task_id,head=excluded.head,branch=excluded.branch').run(key,taskId,repo.head,repo.branch);
const bindingRow=(db,key)=>db.prepare('SELECT * FROM client_bindings WHERE client_key=?').get(key);
const activity=(db,repo,taskId,kind,item)=>qualifiedActivity(db,repo,taskId,kind,redactValue(item),now());
const short=(text,limit=220)=>String(clean(text)||'').replace(/\s+/g,' ').slice(0,limit)+(String(text||'').length>limit?'…':'');
import { inspectCommand, testCommand, gitAction, likelyActivity, observedExit, commandOutput } from './command-observation.js';
export { testCommand, recognizedCommand } from './command-observation.js';
const captureWarning=(db,repo,id,command,reason)=>{
  activity(db,repo,id,'capture_warning',JSON.stringify({command:clean(command),reason}));
  return 'DevCtx: '+reason+' Test or Git result not verified; record it explicitly if needed.';
};
const filePaths=(repo,input)=>{
  const candidates=[input?.file_path,input?.filePath,input?.path].filter(x=>typeof x==='string');
  return candidates.flatMap(file=>{
    try{return [safeRelative(repo.root,path.isAbsolute(file)?path.relative(repo.root,file):file)];}catch{return [];}
  });
};
export const contextOf=result=>{
  const task=result.task;
  const branch=task.branch||result.branch;
  const currentBranch=result.branch&&result.branch!==branch?' (current: '+result.branch+')':'';
  const last=result.recentEvidence?.[0];
  const freshness=last?.freshness==='same_snapshot'?'same snapshot':(last?.freshness||'unverified').replaceAll('_',' ')+'; not current verification';
  const text=['DevCtx task '+(task.ticket||task.taskId)+' ('+task.status+')',
    task.nextStep&&'Next: '+short(task.nextStep),task.waitingFor&&'Waiting for: '+short(task.waitingFor),
    branch&&'Branch: '+branch+currentBranch,task.blockerCount&&'Open blockers: '+task.blockerCount,
    task.migrationConflictCount&&'Migrated checkpoint conflicts: '+task.migrationConflictCount+' (inspect task and resolve explicitly)',
    last&&'Last test: '+short(last.command,100)+' — '+last.status+(last.counts?.executed!=null?' ['+last.counts.passed+'/'+last.counts.executed+' passed]':'')+' ('+last.verification+'; '+freshness+')',
    result.repositories?.length>1&&'Repositories: '+result.repositories.map(r=>r.repository+' ('+(r.branch||'detached')+')').slice(0,4).join(', ')+(result.repositories.length>4?' …':'') ,
    result.resumeContext?.decisions?.items?.at(-1)&&'Decision: '+result.resumeContext.decisions.items.at(-1),
    result.resumeContext?.attempts?.items?.at(-1)&&'Previous attempt: '+result.resumeContext.attempts.items.at(-1),
    ...(result.resumeContext?.memoryWarnings||[]).map(entry=>'DevCtx '+entry.recommendation+' ['+entry.key+']'+(entry.freshness==='needs_review'?' (historical; files changed)':'')+': '+entry.text),
    'Task ID: '+task.taskId+'; revision '+task.revision,
  ].filter(Boolean);
  return redactValue(text.join('\n'));
};
const saveActivity=(db,repo,key,id,files=[],explicitCommit=false,beforeHead=null)=>{
  const row=bindingRow(db,key);
  if(!row||row.task_id!==id)return;
  for(const file of files) activity(db,repo,id,'file',file);
  const initial=row.branch===repo.branch?(beforeHead||row.head):null;
  let captured=true;
  const competing=db.prepare("SELECT 1 FROM client_bindings WHERE branch=? AND task_id<>? LIMIT 1").get(repo.branch,id);
  if(repo.head&&initial&&initial!==repo.head&&(!competing||explicitCommit)) {
    try {
      git(repo.root,['merge-base','--is-ancestor',initial,repo.head]);
      // Capture bounded commit batches, not commits on unrelated branches.
      const commits=git(repo.root,['log','--format=%H','--reverse',initial+'..'+repo.head]).split('\n').filter(Boolean);
      for(const commit of commits) {
        activity(db,repo,id,'commit',commit);
        const paths=git(repo.root,['diff-tree','--no-commit-id','--name-only','-r','-z',commit]).split('\0').filter(Boolean);
        for(const file of paths)activity(db,repo,id,'committed_file',file);
      }
    } catch(error) { captured=error.status===1; /* diverged histories reset; failed reads retry */ }
  }
  if(captured)db.prepare('UPDATE client_bindings SET head=?,branch=? WHERE client_key=?').run(repo.head,repo.branch,key);
};
export const handleHook=(repo,input)=>{
  if(!input.session_id)return null;
  requireSafeIdentity(repo.branch);
  const event=input.hook_event_name,key=keyFor(input);
  if(event==='UserPromptSubmit'||event==='SessionStart') {
    const prompt=String(input.prompt||'');
    const ambiguous=inferredTickets(prompt).length>1 || (!inferredTicket(prompt)&&branchTickets(repo.branch).length>1);
    const explicitTicket=inferredTicket(prompt);
    const ticket=explicitTicket||branchTicket(repo.branch);
    const namedBranch=repo.branch&&!/^(main|master|develop|development|trunk|HEAD)$/i.test(repo.branch);
    if(!ambiguous&&!ticket&&!namedBranch&&!storeExists(repo))return null;
    // Bind the client and resolve/create its task in a single transaction. If
    // either step fails, the previous binding and task state remain unchanged.
    return openStore(repo,'project',db=>{
      const previous=bindingRow(db,key),existing=previous?.task_id;
      if(ambiguous) {
        db.prepare('DELETE FROM client_bindings WHERE client_key=?').run(key);
        return 'DevCtx: multiple ticket keys; choose one explicitly. Automatic attribution paused.';
      }
      const branchChanged=!!previous&&previous.branch!==repo.branch;
      if(ticket&&existing&&!explicitTicket&&!branchChanged&&event==='UserPromptSubmit')return null;
      let result;
      if(ticket) result=applyTaskOperation(db,repo,{action:'start',ticket,goal:'Work on '+ticket});
      else if(existing&&!branchChanged) {
        if(event==='UserPromptSubmit')return null;
        result=applyTaskOperation(db,repo,{action:'start',taskId:existing});
      } else if(namedBranch) result=applyTaskOperation(db,repo,{action:'start',goal:'Work on branch '+repo.branch});
      if(!result?.success)return result?.candidates?.length?'DevCtx: multiple matching tasks; choose a task ID.':null;
      if(result.bindingRequired){db.prepare('DELETE FROM client_bindings WHERE client_key=?').run(key);return contextOf(result)+'\n'+result.warning;}
      if(existing===result.task.taskId&&!branchChanged)saveActivity(db,repo,key,existing);
      bind(db,key,result.task.taskId,repo);
      return contextOf(result);
    });
  }
  if(!storeExists(repo))return null;
  if(event==='PreToolUse') {
    if(!/^(Write|Edit|MultiEdit|apply_patch|Bash)$/i.test(input.tool_name||'')||(!input.devctxFiles&&/^Bash$/i.test(input.tool_name)))return null;
    const files=input.devctxFiles||filePaths(repo,input.tool_input);
    if(!files.length)return null;
    return openStore(repo,'project',db=>{
      const hits=fileWarnings(db,repo,files);
      return hits.length?hits.map(e=>{
        const qualifier=e.status==='invalidated'?' (invalidated)':e.freshness==='needs_review'?' (files changed; historical warning)':'';
        return 'DevCtx '+e.recommendation+' ['+e.key+']'+qualifier+': '+short(e.text);
      }).join('\n'):null;
    });
  }
  if(event==='PostToolUse'||event==='PostToolUseFailure'||event==='Stop') return openStore(repo,'project',db=>{
    const previous=bindingRow(db,key);
    let id=previous?.task_id;
    if(event==='PostToolUse'&&/smart_task$/.test(input.tool_name||'')) {
      // Inspecting a task must never switch the window to that task.
      const response=input.tool_response;
      let value=response;
      try {
        if(typeof response==='string')value=JSON.parse(response);
        if(Array.isArray(value))value=JSON.parse(value.find(item=>item.type==='text')?.text||'null');
        if(value?.content)value=JSON.parse(value.content.find(item=>item.type==='text')?.text||'null');
      }catch{value=null;}
      const candidate=value?.success&&!value.bindingRequired&&value.task?.taskId;
      const action=input.tool_input?.action;
      const selection=action==='start'||typeof value?.resumed==='boolean';
      const checkpoint=action==='save'||action==='close'||value?.persisted===true;
      if(candidate&&(selection||(!id&&checkpoint))&&db.prepare('SELECT 1 FROM tasks WHERE id=?').get(candidate)){
        // Rebinding the same task on the same branch would discard its previous
        // HEAD before saveActivity can record commits.
        if(candidate!==id||previous?.branch!==repo.branch) bind(db,key,candidate,repo);
        id=candidate;
      }
    }
    // A branch switch can happen before the next prompt. Do not attribute
    // those edits/tests to a previously selected ticket on another branch.
    if(!id||bindingRow(db,key)?.branch!==repo.branch)return null;
    const files=event==='PostToolUse'?(input.devctxFiles||(/^(Write|Edit|MultiEdit|apply_patch)$/i.test(input.tool_name||'')?filePaths(repo,input.tool_input):[])):[];
    saveActivity(db,repo,key,id,files,input.devctxObservedCommit===true,input.devctxBeforeHead);
    if(event==='Stop'&&repo.commonDir){
      try{
        const dirty=git(repo.root,['diff','--name-only','-z','HEAD','--']).split('\0').filter(Boolean);
        const untracked=git(repo.root,['ls-files','--others','--exclude-standard','-z']).split('\0').filter(Boolean);
        for(const file of [...new Set([...dirty,...untracked])].filter(f=>!f.startsWith('.devctx/')))activity(db,repo,id,'observed_dirty_file',file);
      }catch{ /* no fabricated activity on unavailable Git state */ }
    }
    if((event==='PostToolUse'||event==='PostToolUseFailure')&&/^(Bash|bash)$/i.test(input.tool_name||'')) {
      const command=input.tool_input?.command;
      const plan=inspectCommand(command);
      if(plan.unsupported){
        return likelyActivity(command)?captureWarning(db,repo,id,command,plan.reason):null;
      }
      const messages=[];
      for(const part of plan.parts){
        const action=gitAction(part.command);
        if(!['push','create'].includes(action))continue;
        const result=observedExit(plan,part,input);
        const kind=action==='push'?'push':'change_request';
        const outcome=!result.executed?'execution_unverified':result.failure||result.code!==null&&result.code!==0?'failed':result.code===0?'client_reported_success':'attempted_unverified';
        const remote=originOf(repo);
        const output=commandOutput(input);
        const url=kind==='change_request'&&remote&&plan.parts.length===1?(output.match(/https:\/\/[^\s<>"']+/g)||[]).find(candidate=>{
          try{const parsed=new URL(candidate),prefix='/'+remote.project+'/';return parsed.hostname===remote.host&&parsed.pathname.startsWith(prefix)&&/^(?:pull|\-\/merge_requests)\/[0-9]+$/.test(parsed.pathname.slice(prefix.length))&&!parsed.search&&!parsed.hash;}catch{return false;}
        }):null;
        activity(db,repo,id,kind,JSON.stringify({commit:repo.head,branch:repo.branch,outcome,...(url?{url}:{})}));
        if(!result.executed||result.code===null&&!result.failure)messages.push(captureWarning(db,repo,id,part.command,result.reason||'Git exit code unavailable.'));
      }
      const tests=plan.parts.filter(part=>testCommand(part.command));
      if(tests.length>1)messages.push(captureWarning(db,repo,id,command,'Multiple test runners; individual exit codes cannot be attributed.'));
      else if(tests.length===1){
        const result=observedExit(plan,tests[0],input,{runner:true});
        if(result.executed){
          // Do not attribute counts from other commands to this runner.
          const onlyTestOrFilter=plan.parts.every(p=>p===tests[0]||/^(?:true|:)$/.test(p.command))||plan.parts.length===2&&tests[0]===plan.parts[0]&&['|','|&'].includes(tests[0].after)&&/^\s*(?:tail|head)(?:\s|$)/.test(plan.parts[1].command);
          const output=onlyTestOrFilter?commandOutput(input):'';
          const evidenceId=input.tool_use_id?'hook:'+digest(key+input.tool_use_id):undefined;
          if(!evidenceId||!db.prepare('SELECT 1 FROM evidence WHERE id=?').get(evidenceId))
          {
            const recorded=recordEvidence(db,repo,id,{command,exitCode:result.code,output:output.slice(-1000000),evidenceId},{observed:true,observedFailure:result.failure===true});
            if(recorded.status==='completed_unverified'&&result.code!==null&&!onlyTestOrFilter)
              messages.push(captureWarning(db,repo,id,command,'Runner exit was recorded but test counts could not be separated from compound output.'));
          }
        }
        if(!result.executed||result.code===null&&!result.failure)messages.push(captureWarning(db,repo,id,command,result.reason||'Test runner exit code unavailable.'));
      }else if(!plan.parts.some(p=>gitAction(p.command))&&likelyActivity(command))messages.push(captureWarning(db,repo,id,command,'Possible test or Git action could not be recognized.'));
      return messages.length?messages.join('\n'):null;
    }
    return null;
  });
  return null;
};
