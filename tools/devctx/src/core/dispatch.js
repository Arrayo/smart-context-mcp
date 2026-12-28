import fs from 'node:fs';
import path from 'node:path';
import { repository, safeRelative } from './repository.js';
import { registerRepo, sessionFor, setSession, findTasks, worktreeFor, overview } from './catalog.js';
import { keyFor, handleHook, bind, contextOf, recognizedCommand } from './hooks.js';
import { openStore } from './database.js';
import { applyTaskOperation } from './task.js';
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
  let root=cwd;
  const match=command.match(cdPattern)||command.match(gitCPattern);
  if(match){
    const target=literal(match[1]);if(!target)return null;
    root=path.resolve(cwd,target);
    command=(/^\s*git/.test(command)?'git ':'')+match[2];
  }
  // An unparsed directory switch or multiple shell commands cannot be
  // attributed to one working tree. A simple test pipe is handled separately.
  if(/(?:^|[;&|\n])\s*(?:cd|pushd|popd)\b/.test(command)||/[;&\n`]/.test(command)||command.includes('$('))return null;
  return {root,command};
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
  if(!fs.existsSync(repo.stateFile))return null;
  return openStore(repo,'project',db=>db.prepare('SELECT t.id,t.ticket,t.branch,b.branch AS boundBranch FROM client_bindings b JOIN tasks t ON t.id=b.task_id WHERE b.client_key=?').get(key));
};
const select=(repo,input,key,ticket,taskId,create)=>{
  if(!repo)return null;
  const result=openStore(repo,'project',db=>{
    if(!create&&!taskId)return null;
    const previous=db.prepare('SELECT * FROM client_bindings WHERE client_key=?').get(key);
    let result=applyTaskOperation(db,repo,{action:'start',...(taskId?{taskId}:{ticket,goal:'Work on '+ticket})});
    if(!result.success)return null;
    if(result.task.branch&&result.task.branch!==repo.branch){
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
  setSession(key,{root:repo.root,commonDir:repo.commonDir,taskId:result.task.taskId,ticket:result.task.ticket,branch:repo.branch});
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
    const prompt=String(input.prompt||'').trim();
    if(event==='UserPromptSubmit'&&/^(?:where was i|where did i leave off|what tickets are open|¿?dónde (?:me quedé|estaba)|¿?qué tickets tengo pendientes)[?¿.! ]*$/i.test(prompt)){
      const board=overview(base,{limit:5});
      if(!board.total)return null;
      return ['DevCtx open tickets ('+board.total+')',...board.tasks.map(task=>[
        task.ticket||task.branch,task.status,task.repository,task.facts.commit?.slice(0,12)||'HEAD unavailable',
        task.nextStep&&'Next: '+task.nextStep.slice(0,220),task.waitingFor&&'Waiting: '+task.waitingFor.slice(0,160),
        task.lastTest&&'Test: '+task.lastTest.status+' / '+task.lastTest.freshness,
      ].filter(Boolean).join(' — ')),...(board.nextOffset!==null?['More tickets: use smart_task overview.']:[]),...(board.unavailableRepositories?['Some repositories unavailable.']:[])].join('\n');
    }
    const tickets=inferredTickets(prompt);
    if(tickets.length>1){setSession(key,{paused:true});return null;}
    const ticket=tickets[0];
    if(ticket){
      const {matches}=findTasks(base,{ticket});
      if(matches.length===1){
        const {repo,row}=matches[0],actual=(base?.commonDir===repo.commonDir&&branchTicket(base.branch)===ticket?base:worktreeFor(repo,row.branch));
        if(actual)return select(actual,input,key,ticket,row.id,false);
        setSession(key,{ticket,paused:true});
        const result=openStore(repo,'project',db=>applyTaskOperation(db,repo,{action:'start',taskId:row.id}));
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
    if(binding)setSession(key,{root:base.root,commonDir:base.commonDir,taskId:binding.id,ticket:binding.ticket,branch:base.branch});
    return context;
  }
  if(event==='PostToolUse'&&/smart_task$/.test(input.tool_name||'')){
    const value=responseOf(input),action=input.tool_input?.action;
    if(!value?.success||!value.task?.taskId||!(action==='start'||typeof value.resumed==='boolean'))return null;
    const repo=value.repository?repoAt(value.repository):base;
    if(repo&&(!value.repository||repo.root===value.repository))
      select(repo,input,key,value.task.ticket,value.task.taskId,false);
    return null;
  }
  if(event==='Stop'){
    const repo=remembered(state);
    return repo&&repo.branch===state.branch?handleHook(repo,input):null;
  }
  const bash=/^Bash$/i.test(input.tool_name||'');
  const location=bash?commandLocation(input.cwd,input.tool_input):{root:input.cwd};
  if(!location)return null;
  if(bash&&/^\s*git\s+(?:switch|checkout)\b/.test(location.command)&&event==='PostToolUse'){
    const repo=repoAt(location.root),ticket=branchTicket(repo?.branch);
    if(repo&&ticket&&(!state||repo.branch!==state.branch||repo.commonDir!==state.commonDir))return select(repo,input,key,ticket,null,true);
    if(repo&&state?.commonDir===repo.commonDir&&repo.branch!==state.branch)setSession(key,{paused:true});
    return null;
  }
  const files=filesOf(input,location.command);
  if(bash&&!files.length&&!recognizedCommand(location.command)&&!/^\s*(?:git\s+(?:commit|push)|(?:gh\s+pr|glab\s+mr)\s+create)\b/.test(location.command))return null;
  const groups=files.length?groupFiles(location.root,files):bash?[{repo:repoAt(location.root),files:[]}]:[];
  const messages=[];
  for(const {repo,files:relative} of groups){
    if(!repo)continue;
    const branchKey=branchTicket(repo.branch),ticket=state?.ticket||branchKey;
    // Explicit prompt must not be assigned to a conflicting ticket branch.
    const compatible=!state?.paused&&(!state?.ticket||!branchKey||branchKey===state.ticket);
    if(compatible&&groups.length===1){
      const binding=currentBinding(repo,key);
      const same=state?.taskId&&state.commonDir===repo.commonDir;
      if(same&&(!binding||binding.id!==state.taskId||binding.boundBranch!==repo.branch)){
        if(!state.branch||repo.branch===state.branch)select(repo,input,key,ticket,state.taskId,false);
      }else if(!same&&ticket&&(branchKey===ticket||state?.taskId||binding?.ticket===ticket||(process.env.DEVCTX_TICKET_PREFIXES||'').toUpperCase().split(/[ ,;]+/).includes(ticket.split('-')[0]))){
        // A path in another repository is explicit evidence of where this
        // ticket is being worked on; create a separate task there.
        const context=select(repo,input,key,ticket,binding?.ticket===ticket?binding.id:null,true);
        if(event==='PreToolUse'&&context)messages.push(context);
      }
    }
    // Warn even with no task binding. For capture, don't write to an older
    // window binding when the current selected ticket is incompatible.
    if(bash&&/^\s*git\s+commit\b/.test(location.command)&&event==='PreToolUse'&&compatible){
      const before=currentBinding(repo,key);
      if(before&&before.boundBranch===repo.branch&&(!ticket||before.ticket===ticket))openStore(repo,'project',db=>db.prepare('UPDATE client_bindings SET head=? WHERE client_key=? AND task_id=?').run(repo.head,key,before.id));
    }
    const binding=event==='PreToolUse'?null:currentBinding(repo,key);
    if(event!=='PreToolUse'&&(!compatible||groups.length!==1||!binding||(ticket&&binding.ticket!==ticket)))continue;
    const routed={...input,devctxObservedCommit:bash&&event==='PostToolUse'&&/^\s*git\s+commit\b/.test(location.command),devctxFiles:relative,tool_input:{...input.tool_input,...(bash?{command:location.command}:{})}};
    const context=handleHook(repo,routed);
    if(context)messages.push(context);
  }
  return messages.length?messages.join('\n'):null;
};
