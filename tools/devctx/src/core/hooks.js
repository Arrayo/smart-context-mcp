import path from 'node:path';
import { digest, git, safeRelative } from './repository.js';
import { openStore, now } from './database.js';
import { inferredTicket, taskOperation } from './task.js';
import { searchMemoryRows } from './memory.js';
import { recordEvidence } from './verification.js';
import { clean } from './text.js';
import fs from 'node:fs';

const keyFor=input=>digest(String(input.client||'claude')+'\0'+String(input.session_id||'')+'\0'+String(input.agent_id||''));
const binding=(db,key)=>db.prepare('SELECT task_id FROM client_bindings WHERE client_key=?').get(key)?.task_id;
const bind=(db,key,taskId,repo)=>db.prepare('INSERT INTO client_bindings VALUES (?,?,?,?) ON CONFLICT(client_key) DO UPDATE SET task_id=excluded.task_id,head=excluded.head,branch=excluded.branch').run(key,taskId,repo.head,repo.branch);
const bindingRow=(db,key)=>db.prepare('SELECT * FROM client_bindings WHERE client_key=?').get(key);
const activity=(db,taskId,kind,item)=>db.prepare('INSERT OR IGNORE INTO activity VALUES (?,?,?,?)').run(taskId,kind,item,now());
const short=(text,limit=220)=>String(clean(text)||'').replace(/\s+/g,' ').slice(0,limit)+(String(text||'').length>limit?'…':'');
const testCommand=command=>/^(?:\s*(?:npm\s+(?:test|run\s+test[\w:-]*)|(?:pnpm|yarn|bun)\s+(?:run\s+)?test[\w:-]*|npx\s+(?:jest|vitest)|node\s+--test|(?:python(?:3)?\s+-m\s+)?pytest|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|(?:\.\/)?gradlew?\s+test))(?:\s|$)/i.test(command);
// Do not mistake a compound shell command's final status for a test result.
const unambiguousCommand=command=>testCommand(command)&&!/[;&|\n`]/.test(command)&&!command.includes('$(');
const filePaths=(repo,input)=>{
  const candidates=[input?.file_path,input?.filePath,input?.path].filter(x=>typeof x==='string');
  return candidates.flatMap(file=>{
    try{return [safeRelative(repo.root,path.isAbsolute(file)?path.relative(repo.root,file):file)];}catch{return [];}
  });
};
const contextOf=result=>{
  const task=result.task;
  const branch=task.branch||result.branch;
  const currentBranch=result.branch&&result.branch!==branch?' (current: '+result.branch+')':'';
  const last=result.recentEvidence?.[0];
  const freshness=last?.freshness==='same_snapshot'?'same snapshot':(last?.freshness||'unverified').replaceAll('_',' ')+'; not current verification';
  const text=['DevCtx task '+(task.ticket||task.taskId)+' ('+task.status+')',
    task.nextStep&&'Next: '+short(task.nextStep),task.waitingFor&&'Waiting for: '+short(task.waitingFor),
    branch&&'Branch: '+branch+currentBranch,task.blockerCount&&'Open blockers: '+task.blockerCount,
    last&&'Last test: '+short(last.command,100)+' — '+last.status+' ('+last.verification+'; '+freshness+')',
    'Task ID: '+task.taskId+'; revision '+task.revision,
  ].filter(Boolean);
  return text.join('\n');
};
const saveActivity=(db,repo,key,id,files=[])=>{
  const row=bindingRow(db,key);
  if(!row||row.task_id!==id)return;
  for(const file of files) activity(db,id,'file',file);
  const initial=row.branch===repo.branch?row.head:null;
  if(repo.head&&initial&&initial!==repo.head) {
    try {
      git(repo.root,['merge-base','--is-ancestor',initial,repo.head]);
      // Capture bounded commit batches, not commits on unrelated branches.
      const commits=git(repo.root,['log','--format=%H','--reverse',initial+'..'+repo.head]).split('\n').filter(Boolean);
      for(const commit of commits) {
        activity(db,id,'commit',commit);
        const paths=git(repo.root,['diff-tree','--no-commit-id','--name-only','-r','-z',commit]).split('\0').filter(Boolean);
        for(const file of paths)activity(db,id,'committed_file',file);
      }
    } catch { /* detached/diverged history is not attributable to the task */ }
  }
  db.prepare('UPDATE client_bindings SET head=?,branch=? WHERE client_key=?').run(repo.head,repo.branch,key);
};
export const handleHook=(repo,input)=>{
  if(!input.session_id)return null;
  const event=input.hook_event_name,key=keyFor(input);
  if(event==='UserPromptSubmit'||event==='SessionStart') {
    const explicitTicket=inferredTicket(String(input.prompt||'').slice(0,250));
    const ticket=explicitTicket||inferredTicket(repo.branch);
    const existing=fs.existsSync(repo.stateFile)?openStore(repo,'project',db=>binding(db,key)):null;
    let result;
    if(ticket&&existing&&!explicitTicket&&event==='UserPromptSubmit')return null;
    if(ticket) result=taskOperation(repo,{action:'start',ticket,goal:'Work on '+ticket});
    else if(existing) {
      // Do not infer a different task merely because a different prompt arrives.
      // A new task on a shared branch must have a ticket or an explicit start call.
      if(event==='UserPromptSubmit')return null;
      result=taskOperation(repo,{action:'start',taskId:existing});
    } else if(repo.branch&&!/^(main|master|develop|development|trunk)$/i.test(repo.branch)&&event==='UserPromptSubmit') {
      result=taskOperation(repo,{action:'start',goal:'Work on branch '+repo.branch});
    }
    if(!result?.success)return result?.candidates?.length?'DevCtx: multiple matching tasks; choose a task ID.':null;
    openStore(repo,'project',db=>{if(existing===result.task.taskId)saveActivity(db,repo,key,existing);bind(db,key,result.task.taskId,repo);});
    return contextOf(result);
  }
  if(!fs.existsSync(repo.stateFile))return null;
  if(event==='PreToolUse') {
    if(!/^(Write|Edit|MultiEdit|write|edit|apply_patch)$/i.test(input.tool_name||''))return null;
    const files=filePaths(repo,input.tool_input);
    if(!files.length)return null;
    return openStore(repo,'project',db=>{
      const hits=searchMemoryRows(db,repo,'project',{files,limit:8}).entries.filter(e=>e.recommendation==='avoid'||e.freshness==='needs_review'||e.possibleContradictions?.length||e.tags?.some(tag=>/^(pitfall|trap|gotcha|trampa)$/i.test(tag)));
      return hits.length?hits.slice(0,2).map(e=>'DevCtx '+e.recommendation+' ['+e.key+']: '+short(e.text)).join('\n'):null;
    });
  }
  if(event==='PostToolUse'||event==='PostToolUseFailure'||event==='Stop') return openStore(repo,'project',db=>{
    let id=binding(db,key);
    if(event==='PostToolUse'&&/smart_task$/.test(input.tool_name||'')) {
      // Bind native hook sessions to explicit successful MCP starts/checkpoints.
      const response=input.tool_response;
      let value=response;
      try {
        if(typeof response==='string')value=JSON.parse(response);
        if(Array.isArray(value))value=JSON.parse(value.find(item=>item.type==='text')?.text||'null');
        if(value?.content)value=JSON.parse(value.content.find(item=>item.type==='text')?.text||'null');
      }catch{value=null;}
      const candidate=value?.success&&value.task?.taskId;
      if(candidate&&db.prepare('SELECT 1 FROM tasks WHERE id=?').get(candidate)){bind(db,key,candidate,repo);id=candidate;}
    }
    if(!id)return null;
    const files=event==='PostToolUse'&&/^(Write|Edit|MultiEdit|write|edit)$/i.test(input.tool_name||'')?filePaths(repo,input.tool_input):[];
    saveActivity(db,repo,key,id,files);
    if((event==='PostToolUse'||event==='PostToolUseFailure')&&/^(Bash|bash)$/i.test(input.tool_name||'')) {
      const command=input.tool_input?.command;
      if(typeof command==='string'&&unambiguousCommand(command)) {
        const response=input.tool_response??input.error;
        const explicit=response?.exit_code??response?.exitCode;
        const exitCode=Number.isInteger(explicit)?explicit:null;
        const output=typeof response==='string'?response:[response?.stdout,response?.stderr,response?.output].filter(x=>typeof x==='string').join('\n');
        const evidenceId=input.tool_use_id?'hook:'+digest(key+input.tool_use_id):undefined;
        if(!evidenceId||!db.prepare('SELECT 1 FROM evidence WHERE id=?').get(evidenceId))
          recordEvidence(db,repo,id,{command,exitCode,output:output.slice(-1000000),evidenceId},{observed:true});
      }
    }
    return null;
  });
  return null;
};
