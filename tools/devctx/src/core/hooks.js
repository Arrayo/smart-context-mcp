import path from 'node:path';
import { digest, git, safeRelative } from './repository.js';
import { openStore, now } from './database.js';
import { inferredTicket, inferredTickets, applyTaskOperation } from './task.js';
import { fileWarnings } from './memory.js';
import { recordEvidence } from './verification.js';
import { clean, redactValue, requireSafeIdentity, branchTicket, branchTickets } from './text.js';
import fs from 'node:fs';
import { originOf } from './remote.js';

export const keyFor=input=>digest(String(input.client||'claude')+'\0'+String(input.session_id||'')+'\0'+String(input.agent_id||''));
export const bind=(db,key,taskId,repo)=>db.prepare('INSERT INTO client_bindings VALUES (?,?,?,?) ON CONFLICT(client_key) DO UPDATE SET task_id=excluded.task_id,head=excluded.head,branch=excluded.branch').run(key,taskId,repo.head,repo.branch);
const bindingRow=(db,key)=>db.prepare('SELECT * FROM client_bindings WHERE client_key=?').get(key);
const activity=(db,taskId,kind,item)=>db.prepare('INSERT OR IGNORE INTO activity VALUES (?,?,?,?)').run(taskId,kind,redactValue(item),now());
const short=(text,limit=220)=>String(clean(text)||'').replace(/\s+/g,' ').slice(0,limit)+(String(text||'').length>limit?'…':'');
export const testCommand=command=>/^(?:\s*(?:npm\s+(?:test|run\s+test[\w:-]*)|(?:pnpm|yarn|bun)\s+(?:run\s+)?test[\w:-]*|(?:npx(?:\s+-y)?|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:jest|vitest)|(?:jest|vitest)|node\s+--test|(?:python(?:3)?\s+-m\s+)?pytest|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|(?:\.\/)?gradlew?\s+test))(?:\s|$)/i.test(command);
// Do not mistake a compound shell command's final status for a test result.
export const recognizedCommand=command=>{
  if(!testCommand(command)||/[;&\n`]/.test(command)||command.includes('$('))return null;
  if(!command.includes('|'))return {piped:false};
  // Simple output filters only. The shell's exit code may belong to tail,
  // not the test runner, so it is never evidence of a passing runner.
  const parts=command.split('|');
  return parts.length===2&&/^\s*(?:tail|head)(?:\s+(?:-n\s+)?-?\d+)?\s*$/.test(parts[1])?{piped:true}:null;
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
    last&&'Last test: '+short(last.command,100)+' — '+last.status+(last.counts?.executed!=null?' ['+last.counts.passed+'/'+last.counts.executed+' passed]':'')+' ('+last.verification+'; '+freshness+')',
    result.resumeContext?.decisions?.items?.at(-1)&&'Decision: '+result.resumeContext.decisions.items.at(-1),
    result.resumeContext?.attempts?.items?.at(-1)&&'Previous attempt: '+result.resumeContext.attempts.items.at(-1),
    ...(result.resumeContext?.memoryWarnings||[]).map(entry=>'DevCtx '+entry.recommendation+' ['+entry.key+']'+(entry.freshness==='needs_review'?' (historical; files changed)':'')+': '+entry.text),
    'Task ID: '+task.taskId+'; revision '+task.revision,
  ].filter(Boolean);
  return redactValue(text.join('\n'));
};
const saveActivity=(db,repo,key,id,files=[],explicitCommit=false)=>{
  const row=bindingRow(db,key);
  if(!row||row.task_id!==id)return;
  for(const file of files) activity(db,id,'file',file);
  const initial=row.branch===repo.branch?row.head:null;
  let captured=true;
  const competing=db.prepare("SELECT 1 FROM client_bindings WHERE branch=? AND task_id<>? LIMIT 1").get(repo.branch,id);
  if(repo.head&&initial&&initial!==repo.head&&(!competing||explicitCommit)) {
    try {
      git(repo.root,['merge-base','--is-ancestor',initial,repo.head]);
      // Capture bounded commit batches, not commits on unrelated branches.
      const commits=git(repo.root,['log','--format=%H','--reverse',initial+'..'+repo.head]).split('\n').filter(Boolean);
      for(const commit of commits) {
        activity(db,id,'commit',commit);
        const paths=git(repo.root,['diff-tree','--no-commit-id','--name-only','-r','-z',commit]).split('\0').filter(Boolean);
        for(const file of paths)activity(db,id,'committed_file',file);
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
    if(!ambiguous&&!ticket&&!namedBranch&&!fs.existsSync(repo.stateFile))return null;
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
      if(existing===result.task.taskId&&!branchChanged)saveActivity(db,repo,key,existing);
      bind(db,key,result.task.taskId,repo);
      return contextOf(result);
    });
  }
  if(!fs.existsSync(repo.stateFile))return null;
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
      const candidate=value?.success&&value.task?.taskId;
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
    saveActivity(db,repo,key,id,files,input.devctxObservedCommit===true);
    if(event==='Stop'&&repo.commonDir){
      try{
        const dirty=git(repo.root,['diff','--name-only','-z','HEAD','--']).split('\0').filter(Boolean);
        const untracked=git(repo.root,['ls-files','--others','--exclude-standard','-z']).split('\0').filter(Boolean);
        for(const file of [...new Set([...dirty,...untracked])].filter(f=>!f.startsWith('.devctx/')))activity(db,id,'observed_dirty_file',file);
      }catch{ /* no fabricated activity on unavailable Git state */ }
    }
    if((event==='PostToolUse'||event==='PostToolUseFailure')&&/^(Bash|bash)$/i.test(input.tool_name||'')) {
      const command=input.tool_input?.command;
      if(typeof command==='string'&&/^(?:git\s+push|gh\s+pr\s+create|glab\s+mr\s+create)(?:\s|$)/.test(command)){
        const response=input.tool_response;
        const code=response?.exit_code??response?.exitCode??input.exit_code??input.exitCode;
        const kind=command.startsWith('git')?'push':'change_request';
        const outcome=event==='PostToolUseFailure'||(Number.isInteger(code)&&code!==0)?'failed':code===0?'client_reported_success':'attempted_unverified';
        const remote=originOf(repo);
        const output=typeof response==='string'?response:[response?.stdout,response?.output].filter(x=>typeof x==='string').join('\n');
        const url=kind==='change_request'&&remote?(output.match(/https:\/\/[^\s<>"']+/g)||[]).find(candidate=>{
          try{const parsed=new URL(candidate),prefix='/'+remote.project+'/';return parsed.hostname===remote.host&&parsed.pathname.startsWith(prefix)&&/^(?:pull|\-\/merge_requests)\/[0-9]+$/.test(parsed.pathname.slice(prefix.length))&&!parsed.search&&!parsed.hash;}catch{return false;}
        }):null;
        activity(db,id,kind,JSON.stringify({commit:repo.head,branch:repo.branch,outcome,...(url?{url}:{})}));
      }
      const recognized=typeof command==='string'?recognizedCommand(command):null;
      if(recognized) {
        const response=input.tool_response??input.error;
        const explicit=recognized.piped?(response?.runner_exit_code??response?.runnerExitCode):
          (response?.exit_code??response?.exitCode??input.exit_code??input.exitCode);
        const exitCode=Number.isInteger(explicit)?explicit:null;
        const output=typeof response==='string'?response:[response?.stdout,response?.stderr,response?.output].filter(x=>typeof x==='string').join('\n');
        const evidenceId=input.tool_use_id?'hook:'+digest(key+input.tool_use_id):undefined;
        if(!evidenceId||!db.prepare('SELECT 1 FROM evidence WHERE id=?').get(evidenceId))
          recordEvidence(db,repo,id,{command,exitCode,output:output.slice(-1000000),evidenceId},{observed:true,observedFailure:!recognized.piped&&event==='PostToolUseFailure'});
      }
    }
    return null;
  });
  return null;
};
