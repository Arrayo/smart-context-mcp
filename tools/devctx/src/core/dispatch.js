import fs from 'node:fs';
import path from 'node:path';
import { repository, safeRelative } from './repository.js';
import { registerRepo, sessionFor, setSession, findTasks, worktreeFor, overview, setCommandObservation, commandObservation, pruneCommandObservations } from './catalog.js';
import { keyFor, handleHook, bind, contextOf, recognizedCommand } from './hooks.js';
import { inspectCommand, gitAction, likelyActivity } from './command-observation.js';
import { sharedMode, storeExists, namespace } from './shared-scope.js';
import { openStore } from './database.js';
import { applyTaskOperation, storedTaskPreview } from './task.js';
import { inferredTickets, branchTicket } from './text.js';

const repoAt=dir=>{
  try{const repo=repository(dir);return repo.commonDir?registerRepo(repo):null;}catch{return null;}
};
const literal=value=>{
  if(typeof value!=='string'||/[\n\r`$*?<>|;&]/.test(value))return null;
  if(/^"[^"]+"$/.test(value)||/^'[^']+'$/.test(value))return value.slice(1,-1);
  return /\s/.test(value)?null:value;
};
const token=String.raw`(?:"[^"]+"|'[^']+'|[^\s;&|]+)`;
const cdPattern=new RegExp('^\\s*cd\\s+(?:--\\s+)?('+token+')\\s*&&\\s*([\\s\\S]+)$');
const gitCPattern=new RegExp('^\\s*git\\s+-C\\s+('+token+')\\s+([\\s\\S]+)$');
const commandLocation=(cwd,input)=>{
  let command=input?.command;
  if(typeof command!=='string')return null;
  let root=cwd,conditionalDirectory=false;
  const cd=command.match(cdPattern);
  if(cd){
    const target=literal(cd[1]);if(!target)return null;
    root=path.resolve(cwd,target);command=cd[2];conditionalDirectory=true;
  }
  let plan=inspectCommand(command);
  if(plan.unsupported||cd&&plan.parts.some(p=>[';','||','\n'].includes(p.after)))return null;
  // Accept multiple explicit git -C stages only if they resolve to the same
  // directory (or ordinary stages already run in that directory).
  const explicit=plan.parts.map(p=>p.command.match(gitCPattern));
  if(explicit.some(Boolean)){
    const targets=explicit.map(match=>match?literal(match[1]):null);
    if(explicit.some((match,i)=>match&&!targets[i]))return null;
    const roots=new Set(targets.filter(Boolean).map(target=>path.resolve(root,target)));
    if(roots.size!==1)return null;
    const target=[...roots][0];
    if(target!==root&&plan.parts.some((p,i)=>!explicit[i]&&!/^(?:true|:)$/.test(p.command)))return null;
    command=plan.parts.map((p,i)=>(explicit[i]?'git '+explicit[i][2]:p.command)+(p.after?' '+p.after+' ':'')).join('').trim();
    root=target;plan=inspectCommand(command);
  }
  return {root,command,plan,conditionalDirectory};
};
const filesOf=(input,command)=>{
  const tool=input.tool_input||{};
  const structured=[tool.file_path,tool.filePath,tool.path,...(Array.isArray(tool.files)?tool.files.filter(f=>typeof f==='string'):[])].filter(f=>typeof f==='string');
  if(typeof tool.patch==='string'||typeof tool.input==='string'){
    const patch=tool.patch||tool.input;
    structured.push(...[...patch.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/gm)].map(m=>m[1]));
  }
  if(command){
    // Only literal targets for a small, deliberately conservative shell subset.
    const redirect=command.match(new RegExp('^\\s*(?:cat|printf|echo)\\b[^<>|;&]*>{1,2}\\s*('+token+')\\s*$'));
    const sed=command.match(new RegExp('^\\s*sed\\s+-i(?:\\s+|\\S+\\s+)'+token+'\\s+('+token+')\\s*$'));
    const target=literal((redirect||sed)?.[1]);
    if(target)structured.push(target);
  }
  return [...new Set(structured)].slice(0,100);
};
const groupFiles=(cwd,files)=>{
  const groups=new Map();
  for(const file of files){
    try{
      const absolute=path.resolve(cwd,file);
      let parent=path.dirname(absolute);
      while(!fs.existsSync(parent)&&parent!==path.dirname(parent))parent=path.dirname(parent);
      const repo=repoAt(parent);if(!repo)continue;
      const relative=safeRelative(repo.root,path.relative(repo.root,absolute));
      if(!groups.has(repo.root))groups.set(repo.root,{repo,files:[]});
      groups.get(repo.root).files.push(relative);
    }catch{}
  }
  return [...groups.values()];
};
const currentBinding=(repo,key)=>{
  if(!storeExists(repo))return null;
  return openStore(repo,'project',db=>db.prepare('SELECT t.id,t.ticket,t.branch,b.branch AS boundBranch FROM client_bindings b JOIN tasks t ON t.id=b.task_id WHERE b.client_key=?').get(key));
};
const select=(repo,input,key,ticket,taskId,create)=>{
  if(!repo)return null;
  const result=openStore(repo,'project',db=>{
    if(!create&&!taskId)return null;
    const previous=db.prepare('SELECT * FROM client_bindings WHERE client_key=?').get(key);
    let result=applyTaskOperation(db,repo,{action:'start',explicitRepository:true,...(taskId?{taskId}:{ticket,goal:'Work on '+ticket})});
    if(!result.success)return null;
    if(!db.shared&&result.task.branch&&result.task.branch!==repo.branch){
      if(branchTicket(repo.branch)!==result.task.ticket)return null;
      // A checked-out branch containing this exact ticket is stronger
      // evidence than an older default-branch checkpoint.
      if(!branchTicket(result.task.branch)){
        db.prepare('UPDATE tasks SET branch=?,revision=revision+1,updated=? WHERE id=?').run(repo.branch,new Date().toISOString(),result.task.taskId);
        result=applyTaskOperation(db,repo,{action:'start',taskId:result.task.taskId});
      }
    }
    if(previous?.task_id!==result.task.taskId||previous.branch!==repo.branch)bind(db,key,result.task.taskId,repo);
    return result;
  });
  if(!result)return null;
  const old=sessionFor(key),active={root:repo.root,commonDir:repo.commonDir,taskId:result.task.taskId,ticket:result.task.ticket,branch:repo.branch,namespace:namespace(repo)};
  const roots=old?.taskId===active.taskId?(old.roots||[old]).filter(r=>r.root&&r.root!==active.root):[];
  setSession(key,{...active,roots:[...roots,active]});
  return contextOf(result)+'\nRepository: '+repo.root+'\nHEAD: '+(repo.head?.slice(0,12)||'unavailable');
};
const remembered=(state)=>{
  if(!state?.root)return null;
  const repo=repoAt(state.root);
  return repo?.commonDir===state.commonDir?repo:null;
};
const responseOf=input=>{
  try{
    let value=input.tool_response;
    if(typeof value==='string')value=JSON.parse(value);
    if(value?.content)value=value.content;
    if(Array.isArray(value))value=JSON.parse(value.find(item=>item.type==='text')?.text||'null');
    return value;
  }catch{return null;}
};
export const dispatchHook=input=>{
  if(!input.session_id||typeof input.cwd!=='string')return null;
  const key=keyFor(input),state=sessionFor(key),event=input.hook_event_name;
  const base=repoAt(input.cwd);
  if(event==='UserPromptSubmit'||event==='SessionStart'){
    if(event==='SessionStart')pruneCommandObservations();
    const prompt=String(input.prompt||'').trim();
    if(event==='UserPromptSubmit'&&/^(?:where was i|where did i leave off|what tickets are open|¿?dónde (?:me quedé|estaba)|¿?qué tickets tengo pendientes)[?¿.! ]*$/i.test(prompt)){
      const board=overview(base,{limit:5});
      if(!board.total)return null;
      return ['DevCtx open tickets ('+board.total+')',...board.tasks.map(task=>[
        task.ticket||task.branch,task.status,task.repository,task.facts.commit?.slice(0,12)||'HEAD unavailable',
        task.nextStep&&'Next: '+task.nextStep.slice(0,220),task.waitingFor&&'Waiting: '+task.waitingFor.slice(0,160),
        task.lastTest&&'Test: '+task.lastTest.status+' / '+task.lastTest.freshness,
        task.completion?.state==='candidate'&&'Local merge candidate (review before completing)',
      ].filter(Boolean).join(' — ')),...(board.nextOffset!==null?['More tickets: use smart_task overview.']:[]),...(board.unavailableRepositories?['Some repositories unavailable.']:[])].join('\n');
    }
    const tickets=inferredTickets(prompt);
    if(tickets.length>1){setSession(key,{paused:true});return null;}
    const ticket=tickets[0];
    if(ticket){
      const {matches}=findTasks(base,{ticket});
      if(matches.length===1){
        const {repo,row,unavailable}=matches[0];
        if(unavailable){
          if(base&&branchTicket(base.branch)===ticket)return select(base,input,key,ticket,row.id,false);
          const stored=JSON.parse(row.state);setSession(key,{ticket,paused:true});
          return ['DevCtx task '+ticket+' ('+stored.status+')',stored.nextStep&&'Next: '+stored.nextStep,stored.waitingFor&&'Waiting for: '+stored.waitingFor,'Recorded repositories unavailable; automatic attribution paused.','Task ID: '+row.id].filter(Boolean).join('\n');
        }
        const actual=(base&&branchTicket(base.branch)===ticket&&(base.commonDir===repo.commonDir||sharedMode(base)&&namespace(base)===namespace(repo))?base:(row.branch||!sharedMode(repo)?worktreeFor(repo,row.branch):null));
        if(actual)return select(actual,input,key,ticket,row.id,false);
        setSession(key,{ticket,paused:true});
        const result=openStore(repo,'project',db=>storedTaskPreview(db,repo,row.id,row.branch));
        return result.success?contextOf({...result,recentEvidence:result.recentEvidence?.map(e=>({...e,freshness:'worktree_unavailable'}))})+'\nStored branch is not checked out; automatic attribution paused.':null;
      }
      if(matches.length>1){setSession(key,{paused:true,ticket});return 'DevCtx '+ticket+': multiple repositories; choose the worktree explicitly.';}
      // A new ticket mentioned in a shared session is not evidence that the
      // initial directory owns it. Defer creation until an actual file/tool.
      setSession(key,{ticket});
      if(base&&branchTicket(base.branch)===ticket)return select(base,input,key,ticket,null,true);
      return null;
    }
    if(state?.paused)return null;
    if(state?.taskId){
      const repo=remembered(state);
      if(event==='SessionStart'&&repo&&repo.branch===state.branch)return select(repo,input,key,state.ticket,state.taskId,false);
      return null;
    }
    if(state?.ticket)return null;
    const ticketFromBranch=branchTicket(base?.branch);
    if(ticketFromBranch)return select(base,input,key,ticketFromBranch,null,true);
    if(!base)return null;
    const context=handleHook(base,input);
    const binding=currentBinding(base,key);
    if(binding)setSession(key,{root:base.root,commonDir:base.commonDir,taskId:binding.id,ticket:binding.ticket,branch:base.branch,namespace:namespace(base)});
    return context;
  }
  if(event==='PostToolUse'&&/smart_task$/.test(input.tool_name||'')){
    const value=responseOf(input),action=input.tool_input?.action;
    if(!value?.success||!value.task?.taskId||!(action==='start'||typeof value.resumed==='boolean'))return null;
    if(value.bindingRequired){setSession(key,{ticket:value.task.ticket,paused:true});return null;}
    const repo=value.repository?repoAt(value.repository):base;
    if(repo&&(!value.repository||repo.root===value.repository))
      select(repo,input,key,value.task.ticket,value.task.taskId,false);
    return null;
  }
  if(event==='Stop'){
    const contexts=[];
    for(const entry of (state?.roots||[state]).filter(Boolean)){
      const repo=remembered(entry);
      if(repo&&repo.branch===entry.branch){const context=handleHook(repo,input);if(context)contexts.push(context);}
    }
    return contexts.join('\n')||null;
  }
  const bash=/^Bash$/i.test(input.tool_name||'');
  const location=bash?commandLocation(input.cwd,input.tool_input):{root:input.cwd};
  const post=event==='PostToolUse'||event==='PostToolUseFailure';
  const unrecorded=reason=>post&&bash&&likelyActivity(input.tool_input?.command)?'DevCtx: '+reason+'; possible test or Git action not recorded.':null;
  if(location?.conditionalDirectory&&post){const response=input.tool_response??input.error;if((response?.exit_code??response?.exitCode??input.exit_code??input.exitCode)!==0)return unrecorded('Directory change or subsequent command failed');}
  if(!location)return unrecorded('Command directory or shell semantics are ambiguous');
  if(bash&&location.plan.parts.some(p=>['switch','checkout'].includes(gitAction(p.command)))&&event==='PostToolUse'){
    const repo=repoAt(location.root),ticket=branchTicket(repo?.branch);
    const warning=location.plan.parts.length>1?unrecorded('Branch change in compound command requires separate verification'):null;
    let context=null;
    if(repo&&ticket&&(!state||repo.branch!==state.branch||repo.commonDir!==state.commonDir))context=select(repo,input,key,ticket,null,true);
    else if(repo&&state?.commonDir===repo.commonDir&&repo.branch!==state.branch)setSession(key,{paused:true});
    return [context,warning].filter(Boolean).join('\n')||null;
  }
  const files=bash?[...new Set(location.plan.parts.flatMap(p=>filesOf(input,p.command)))]:filesOf(input);
  const known=bash&&(recognizedCommand(location.command)||location.plan.parts.some(p=>gitAction(p.command))||likelyActivity(location.command));
  const commandRepo=bash?repoAt(location.root):null;
  // Even an opaque script can create commits. Observe HEAD on an already
  // bound branch, but never create a task merely for an arbitrary command.
  const bound=bash&&commandRepo&&state?.taskId&&[state,...(state.roots||[])].some(r=>r.commonDir===commandRepo.commonDir&&r.branch===commandRepo.branch);
  if(bash&&!files.length&&!known&&!bound)return null;
  const groups=files.length?groupFiles(location.root,files):bash?[{repo:commandRepo,files:[]}]:[];
  const messages=[];
  for(const {repo,files:relative} of groups){
    if(!repo)continue;
    const branchKey=branchTicket(repo.branch),ticket=state?.ticket||branchKey;
    // Explicit prompt must not be assigned to a conflicting ticket branch.
    const before=bash&&post?commandObservation(key,input.tool_use_id):null;
    if(before&&(before.root!==repo.root||before.branch!==repo.branch||before.taskId!==state?.taskId||before.namespace!==namespace(repo))){
      const warning=unrecorded('Task, worktree or branch changed during command execution');if(warning)messages.push(warning);continue;
    }
    const compatible=!state?.paused&&(!state?.namespace||state.namespace===namespace(repo))&&(!state?.ticket||!branchKey||branchKey===state.ticket);
    if(compatible&&(groups.length===1||!bash&&sharedMode(repo)&&state?.ticket&&branchKey===state.ticket)){
      const binding=currentBinding(repo,key);
      const same=state?.taskId&&state.commonDir===repo.commonDir;
      if(same&&(!binding||binding.id!==state.taskId||binding.boundBranch!==repo.branch)){
        if(!state.branch||repo.branch===state.branch)select(repo,input,key,ticket,state.taskId,false);
      }else if(!same&&ticket&&(branchKey===ticket||state?.taskId||binding?.ticket===ticket||(process.env.DEVCTX_TICKET_PREFIXES||'').toUpperCase().split(/[ ,;]+/).includes(ticket.split('-')[0]))){
        // A path in another repository is explicit evidence of where this
        // ticket is being worked on; join the canonical task there.
        const context=select(repo,input,key,ticket,binding?.ticket===ticket?binding.id:null,true);
        if(event==='PreToolUse'&&context)messages.push(context);
      }
    }
    // Warn even with no task binding. For capture, don't write to an older
    // window binding when the current selected ticket is incompatible.
    if(bash&&event==='PreToolUse'&&compatible&&input.tool_use_id){
      const before=currentBinding(repo,key),selected=sessionFor(key);
      if(before&&before.boundBranch===repo.branch&&(!ticket||before.ticket===ticket)&&selected?.taskId===before.id)
        setCommandObservation(key,input.tool_use_id,{id:input.tool_use_id,root:repo.root,branch:repo.branch,head:repo.head,taskId:before.id,namespace:namespace(repo)});
    }
    const binding=event==='PreToolUse'?null:currentBinding(repo,key);
    if(event!=='PreToolUse'&&(!compatible||(groups.length!==1&&(bash||!sharedMode(repo)||!state?.ticket||branchKey!==state.ticket))||!binding||(ticket&&binding.ticket!==ticket))){const warning=unrecorded('No unambiguous active task in command repository');if(warning)messages.push(warning);continue;}
    const matched=bash&&post&&input.tool_use_id&&before?.id===input.tool_use_id&&before.root===repo.root&&before.branch===repo.branch&&before.taskId===binding?.id;
    const routed={...input,devctxBeforeHead:matched?before.head:null,devctxObservedCommit:!!matched&&location.plan.parts.some(p=>gitAction(p.command)==='commit'),devctxConditionalDirectory:location.conditionalDirectory,devctxFiles:relative,tool_input:{...input.tool_input,...(bash?{command:location.command}:{})}};
    const context=handleHook(repo,routed);
    if(context)messages.push(context);
  }
  if(!groups.some(g=>g.repo))return unrecorded('No Git repository for command');
  return messages.length?messages.join('\n'):null;
};
