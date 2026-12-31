import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { repository, digest, git } from './repository.js';
import { inferredTicket, branchTicket, redactValue, requireSafeIdentity } from './text.js';
import { mergeAssessment } from './completion.js';
import { openStore } from './database.js';
import { sharedMode, storeExists, identity, namespace, sharedPath, scopedDatabase } from './shared-scope.js';
import { canonicalTaskId, projectState, memberView } from './memberships.js';
import { evidenceView } from './verification.js';
import { assertSharedFormat } from './shared-store.js';
import { taskOperation } from './task.js';

const directory=()=>path.resolve(process.env.DEVCTX_CATALOG_DIR||path.join(os.homedir(),'.devctx','catalog-2.8'));
const fileFor=(kind,key)=>path.join(directory(),kind+'-'+digest(key)+'.json');
const read=file=>{
  try {if(!fs.lstatSync(file).isFile())return null;return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
};
const write=(file,value)=>{
  fs.mkdirSync(directory(),{recursive:true,mode:0o700});
  if(JSON.stringify(read(file))===JSON.stringify(value))return;
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file);}
  finally {try {fs.unlinkSync(tmp);}catch{}}
};
export const registerRepo=repo=>{
  if(repo.commonDir&&!process.env.DEVCTX_CORE_DB_PATH){
    try{write(fileFor('repo',repo.root),{root:repo.root,commonDir:repo.commonDir});}
    catch{return {...repo,catalogWarning:'Repository catalog unavailable; local memory still works.'};}
  }
  return repo;
};
export const sessionFor=key=>read(fileFor('session',key));
export const setSession=(key,value)=>write(fileFor('session',key),value);
// Separate per-invocation observations prevent parallel Bash callbacks from
// overwriting each other's pre-command HEAD or selected task.
export const setCommandObservation=(key,id,value)=>write(fileFor('command',key+'\0'+id),{...value,observedAt:Date.now()});
export const commandObservation=(key,id)=>{
  if(!id)return null;
  const entry=read(fileFor('command',key+'\0'+id));
  return entry&&Date.now()-entry.observedAt<24*3600000?entry:null;
};
export const pruneCommandObservations=()=>{
  try{
    let checked=0;
    for(const name of fs.readdirSync(directory())){
      if(!/^command-[a-f0-9]{64}\.json$/.test(name))continue;
      if(++checked>2000)break;
      const file=path.join(directory(),name);
      if(Date.now()-fs.lstatSync(file).mtimeMs>24*3600000)fs.unlinkSync(file);
    }
  }catch{}
};
export const registeredRepos=(base)=>{
  const repos=new Map(),unavailable=new Set();
  if(base?.commonDir)repos.set(base.commonDir,base);
  if(process.env.DEVCTX_CORE_DB_PATH)return {repos:[...repos.values()],unavailable:0};
  let files=[];try{files=fs.readdirSync(directory()).filter(name=>/^repo-[a-f0-9]{64}\.json$/.test(name));}catch{}
  for(const name of files){
    const entry=read(path.join(directory(),name));
    if(!entry||typeof entry.root!=='string'||typeof entry.commonDir!=='string'||!path.isAbsolute(entry.root))continue;
    if(repos.has(entry.commonDir))continue;
    try{
      const candidate=fs.existsSync(entry.root)?entry.root:path.basename(entry.commonDir)==='.git'?path.dirname(entry.commonDir):entry.root;
      const repo=repository(candidate);
      if(repo.commonDir!==entry.commonDir||repo.root!==candidate)throw new Error('Repository identity changed');
      repos.set(repo.commonDir,repo);
    }catch{unavailable.add(entry.commonDir);}
  }
  return {repos:[...repos.values()],unavailable:[...unavailable].filter(key=>!repos.has(key)).length};
};
export const taskRows=(repo,query={})=>{
  if(sharedMode(repo)){
    if(!storeExists(repo))return [];
    return openStore(repo,'project',db=>{
      const taskId=canonicalTaskId(db,repo,query.taskId);
      const filter=taskId?' AND id=?':query.ticket?' AND ticket=?':'';
      const rows=db.prepare("SELECT * FROM tasks WHERE id IN (SELECT task_id FROM task_memberships WHERE repository_id=?) "+(taskId?"":" AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0")+filter+" ORDER BY updated DESC,id").all(identity(repo),...(taskId?[taskId]:query.ticket?[query.ticket]:[]));
      return rows.map(row=>{const state=projectState(db,repo,row,JSON.parse(row.state));return {...row,branch:state.branch,state:JSON.stringify(state)};});
    });
  }
  if(!fs.existsSync(repo.stateFile))return [];
  if(!fs.lstatSync(repo.stateFile).isFile())throw new Error('Unsafe state file');
  const db=new DatabaseSync(repo.stateFile,{readOnly:true});
  try{
    db.exec('PRAGMA busy_timeout=100');
    const filter=query.taskId?'id=?':query.ticket?'ticket=?':'1=1';
    return db.prepare("SELECT id,ticket,branch,goal,revision,updated,state FROM tasks WHERE "+filter+" AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0 ORDER BY updated DESC,id").all(...(query.taskId?[query.taskId]:query.ticket?[query.ticket]:[]));
  }finally{db.close();}
};
export const worktreeFor=(repo,branch)=>{
  if(!branch||repo.branch===branch)return repo;
  let worktrees=repo.worktrees||[];
  try{const refreshed=repository(repo.root);if(refreshed.commonDir===repo.commonDir)worktrees=refreshed.worktrees;}catch{}
  for(const root of worktrees){
    if(root===repo.root)continue;
    try{
      if(git(root,['symbolic-ref','--quiet','--short','HEAD']).trim()!==branch)continue;
      const actual=repository(root);
      if(actual.commonDir===repo.commonDir)return actual;
    }catch{}
  }
  return null;
};
const legacyFindTasks=(base,query)=>{
  const catalog=registeredRepos(base),matches=[];
  let unavailable=catalog.unavailable;
  for(const repo of [...catalog.repos,...(base&&!base.commonDir?[base]:[])]){
    try{for(const row of taskRows(repo,query))matches.push({repo,row});}
    catch{unavailable++;}
  }
  return {matches,unavailable};
};
const readShared=(file,fn)=>{
  if(!fs.existsSync(file))return null;
  if(!fs.lstatSync(file).isFile())throw new Error('Unsafe shared database path.');
  const raw=new DatabaseSync(file,{readOnly:true});
  try{raw.exec('PRAGMA busy_timeout=1000; BEGIN;');assertSharedFormat(raw);if(!raw.prepare("SELECT 1 FROM sqlite_master WHERE name='repository_registry'").get())return null;return fn(raw);}
  finally{raw.close();}
};
const catalogEntries=()=>{
  const entries=[];
  try{for(const name of fs.readdirSync(directory()).filter(name=>/^repo-[a-f0-9]{64}\.json$/.test(name))){
    const entry=read(path.join(directory(),name));
    if(entry&&typeof entry.root==='string'&&typeof entry.commonDir==='string'&&path.isAbsolute(entry.root))entries.push(entry);
  }}catch{}
  return entries;
};
const actualMember=(member,expectedNamespace)=>{
  try{
    const candidate=fs.existsSync(member.repository)?member.repository:path.basename(member.commonDir)==='.git'?path.dirname(member.commonDir):member.repository;
    const repo=repository(candidate);
    return repo.commonDir===member.commonDir&&namespace(repo)===expectedNamespace?repo:null;
  }catch{return null;}
};
const materialize=(base,match)=>{
  if(!match.members)return match;
  const members=[...match.members].sort((a,b)=>Number(b.commonDir===base?.commonDir&&b.branch===base?.branch)-Number(a.commonDir===base?.commonDir&&a.branch===base?.branch)||Number(b.commonDir===base?.commonDir)-Number(a.commonDir===base?.commonDir));
  let fallback=null;
  for(const member of members){
    const repo=actualMember(member,match.namespace);
    if(!repo)continue;
    const row={...match.row,branch:member.branch,state:JSON.stringify({...JSON.parse(match.row.state),files:member.files,symbols:member.symbols,initialCommit:member.initialCommit,gitAtCheckpoint:member.gitAtCheckpoint})};
    const worktree=worktreeFor(repo,member.branch);
    const value={...match,repo:worktree||repo,row};
    if(worktree)return value;
    fallback||=value;
  }
  const member=members[0];
  return fallback||{...match,unavailable:true,repo:{root:member?.repository||match.repo.root},row:{...match.row,branch:member?.branch||match.row.branch}};
};
export const findTasks=(base,query)=>{
  if(process.env.DEVCTX_STORAGE_MODE==='legacy'||process.env.DEVCTX_CORE_DB_PATH)return legacyFindTasks(base,query);
  const file=base?.sharedFile||sharedPath();
  const registry=readShared(file,raw=>raw.prepare('SELECT * FROM repository_registry').all())||[];
  const known=new Map(registry.map(entry=>[entry.common_dir,entry])),unavailable=new Set();
  // Discover only old state in known catalog paths. Already migrated projects
  // are queried in one ledger, without running Git once per repository.
  for(const entry of [...(base?.commonDir?[{root:base.root,commonDir:base.commonDir}]:[]),...catalogEntries()]){
    const migrated=known.get(entry.commonDir);
    const legacy=path.join(entry.commonDir,'devctx','memory-2.8.sqlite');
    if(migrated?.legacy_fingerprint||(!fs.existsSync(legacy)&&!fs.existsSync(path.join(entry.root,'.devctx','state.sqlite'))))continue;
    if(migrated&&!fs.existsSync(legacy))continue;
    try{
      const repo=base?.commonDir===entry.commonDir?base:repository(fs.existsSync(entry.root)?entry.root:path.dirname(entry.commonDir));
      if(repo.commonDir!==entry.commonDir)throw new Error('Repository identity changed');
      openStore(repo,'project',()=>null);known.set(entry.commonDir,{legacy_fingerprint:true});
    }catch{unavailable.add(entry.commonDir);}
  }
  const matches=readShared(file,raw=>{
    const scopes=new Map();
    for(const entry of raw.prepare('SELECT * FROM repository_registry').all()){
      if((query.ticket||query.taskId)&&base?.commonDir&&entry.namespace!==namespace(base))continue;
      if(!scopes.has(entry.namespace))scopes.set(entry.namespace,entry);
    }
    const result=[];
    for(const [name,entry] of scopes){
      const descriptor={root:entry.root,commonDir:entry.common_dir,ticketNamespace:name,sharedFile:file};
      const db=scopedDatabase(raw,descriptor);
      const id=query.taskId?canonicalTaskId(db,base?.commonDir&&namespace(base)===name?base:descriptor,query.taskId):null;
      const filter=id?' AND id=?':query.ticket?' AND ticket=?':'';
      const rows=db.prepare("SELECT * FROM tasks WHERE 1=1"+(id?"":" AND COALESCE(json_extract(state,'$.legacySuperseded'),0)=0")+filter+" ORDER BY updated DESC,id").all(...(id?[id]:query.ticket?[query.ticket]:[]));
      for(const row of rows){
        const members=memberView(db,row.id);
        if(members.length)result.push({repo:descriptor,row,members,namespace:name});
      }
    }
    return result;
  })||[];
  if(base&&!base.commonDir)try{for(const row of taskRows(base,query))matches.push({repo:base,row});}catch{unavailable.add(base.root);}
  // Apply Git/worktree resolution only to exact lookups or to a paginated
  // board entry, not to all tickets in the database on every prompt.
  const exact=query.ticket||query.taskId;
  return {matches:exact?matches.map(match=>materialize(base,match)):matches,unavailable:unavailable.size};
};
const hint=({repo,row})=>({taskId:row.id,ticket:row.ticket,branch:row.branch,repository:repo.root});
export const explicitRepo=selector=>{if(typeof selector!=='string'||!path.isAbsolute(selector))throw new Error('repository must be an absolute worktree path.');return registerRepo(repository(selector));};
export const resolveTaskRepo=(base,args)=>{
  if(args.repository)return explicitRepo(args.repository);
  const query=args.taskId?{taskId:args.taskId}:args.action==='start'&&(args.ticket||inferredTicket(args.goal))?{ticket:(args.ticket||inferredTicket(args.goal)).toUpperCase()}:null;
  if(!query)return base;
  const {matches,unavailable}=findTasks(base,query);
  if(matches.length>1)throw new Error('Task is ambiguous; specify repository: '+JSON.stringify(matches.map(hint)));
  if(matches.length===1){
    const {repo,row,unavailable:missing}=matches[0];
    if(missing){if(args.action==='start'&&base?.commonDir&&branchTicket(base.branch)===row.ticket)return base;throw new Error('Task exists but its recorded repositories are unavailable; inspect overview or specify an actual repository.');}
    if(args.action==='start'&&sharedMode(base)&&namespace(base)===namespace(repo)&&branchTicket(base.branch)===row.ticket)return base;
    if(args.action==='start'&&sharedMode(base)&&namespace(base)===namespace(repo)&&base.commonDir===repo.commonDir&&base.branch&&!/^(main|master|develop|development|trunk|HEAD)$/i.test(base.branch)&&(!branchTicket(base.branch)||branchTicket(base.branch)===row.ticket))return base;
    if(args.action==='record_test'&&base.commonDir===repo.commonDir){
      if(branchTicket(base.branch)&&branchTicket(base.branch)!==row.ticket)throw new Error('Current branch belongs to a different ticket; specify the actual test repository/worktree.');
      return base;
    }
    if(['record_test','review','save','close'].includes(args.action)&&sharedMode(base)){
      const members=openStore(repo,'project',db=>memberView(db,row.id));
      if(members.some(m=>m.repositoryId===identity(base)&&m.branch===base.branch))return base;
      if(members.length>1&&['record_test','review','save'].includes(args.action))throw new Error('Task spans multiple repositories or branches; specify repository for this operation.');
    }
    const actual=worktreeFor(repo,row.branch);
    if(!actual&&['save','close','record_test','reset','archive','review'].includes(args.action))throw new Error('Task branch is not checked out. Specify the actual repository/worktree explicitly.');
    return actual||repo;
  }
  if(unavailable&&args.action==='start')return {...base,catalogWarning:unavailable+' registered repositories unavailable; ticket uniqueness could not be checked there.'};
  return base;
};
// No network or provider authentication here; these are the actual local
// refs, not a claim about a remote MR or pipeline.
export const localFacts=(repo,branch=repo.branch)=>{
  if(!repo.commonDir)return {available:false};
  if(!branch)return {available:false,branch:null,commit:null,worktree:null,remoteVerification:'unknown_branch',reason:'Task branch is not established.'};
  const actual=worktreeFor(repo,branch);
  let commit=null,upstream=null,trackingCommit=null,ahead=null,behind=null;
  try{
    requireSafeIdentity(branch);
    const ref=branch?'refs/heads/'+branch:'HEAD';
    commit=git(repo.root,['rev-parse','--verify',ref]).trim();
    const tracking=git(repo.root,['for-each-ref','--format=%(refname)%09%(upstream)',ref]).split('\n').find(line=>line.startsWith(ref+'\t'))?.split('\t')[1];
    if(tracking&&tracking.startsWith('refs/')){
      upstream=tracking.replace(/^refs\/remotes\//,'');
      trackingCommit=git(repo.root,['rev-parse','--verify',tracking]).trim();
      [ahead,behind]=git(repo.root,['rev-list','--left-right','--count',ref+'...'+tracking]).trim().split(/\s+/).map(Number);
    }
  }catch{}
  return redactValue({available:!!commit,branch,commit,worktree:actual?.root||null,upstream,trackingCommit,ahead,behind,
    remoteVerification:'local_tracking_ref_only',checkedAt:new Date().toISOString()});
};
// A task may span several repositories/branches. Verify each independently;
// paths from migration are hints, not authority to inspect unrelated repos.
export const factsForMembers=(repo,taskId)=>{
  if(!sharedMode(repo))return [];
  const {memberships,state,latest}=openStore(repo,'project',db=>{
    const memberships=memberView(db,taskId);
    const state=JSON.parse(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId).state);
    const latest=memberships.map(member=>db.prepare("SELECT * FROM evidence WHERE task_id=? AND json_extract(body,'$.repositoryId')=? AND json_extract(body,'$.branch') IS ? ORDER BY created DESC,rowid DESC LIMIT 1").get(taskId,member.repositoryId,member.branch));
    return {memberships,state,latest};
  });
  return memberships.map((member,index)=>{
    let actual=null;
    try{
      const candidate=fs.existsSync(member.repository)?member.repository:path.basename(member.commonDir)==='.git'?path.dirname(member.commonDir):member.repository;
      const found=repository(candidate);
      if(found.commonDir===member.commonDir&&namespace(found)===namespace(repo))actual=found;
    }catch{}
    if(!actual)return {...member,facts:{available:false,branch:member.branch,commit:null,worktree:null},completion:{state:'unknown',reason:'Repository unavailable or identity changed.'}};
    const facts=!member.branch&&actual.branch?{available:false,branch:null,commit:null,worktree:null}:localFacts(actual,member.branch);
    const completion=mergeAssessment(actual,{...state,initialCommit:member.initialCommit},facts);
    const working=facts.worktree?worktreeFor(actual,member.branch):null;
    const row=latest[index];
    const lastTest=row?(working?evidenceView(row,working):{...evidenceView(row,actual),freshness:'worktree_unavailable'}):null;
    return {...member,repository:actual.root,facts,completion,lastTest};
  });
};
export const aggregateCompletion=(members,fallback)=>{
  if(!members?.length)return fallback;
  if(members.length===1)return members[0].completion;
  const pending=members.filter(m=>m.completion?.state!=='candidate'||m.completion?.pending?.length);
  return pending.length?{state:'unknown',reason:'Not every repository/branch is verified as integrated and free of pending work.',pendingRepositories:pending.map(m=>({repository:m.repository,branch:m.branch,state:m.completion?.state,pending:m.completion?.pending||[]}))}:
    {state:'candidate',source:'all_members',confidence:members.every(m=>m.completion.confidence==='provider_exact_commit')?'provider_exact_commit':'local_ancestry_only',automatic:false,pending:[],reason:'All recorded branches have integration evidence; review before completion.'};
};
export const overview=(base,{status,offset=0,limit=15,onlyRepository=false}={})=>{
  const {matches,unavailable}=onlyRepository?{matches:taskRows(base).map(row=>({repo:base,row})),unavailable:0}:findTasks(base,{});
  const selected=matches.filter(({row})=>{const state=JSON.parse(row.state);return status?state.status===status:['open','blocked'].includes(state.status);}).sort((a,b)=>b.row.updated.localeCompare(a.row.updated)||a.row.id.localeCompare(b.row.id));
  let unavailableCount=unavailable;
  const tasks=selected.slice(offset,offset+limit).map(match=>{
    const {repo,row,unavailable:missing,members}=materialize(base,match);
    if(missing){
      unavailableCount++;
      const state=JSON.parse(row.state);
      return {...hint({repo,row}),status:state.status,nextStep:state.nextStep,waitingFor:state.waitingFor,blockers:state.blockers?.length||0,questions:state.questions?.length||0,
        facts:{available:false,branch:row.branch,commit:null,worktree:null},lastTest:null,
        repositories:members.map(member=>({...member,facts:{available:false,branch:member.branch},completion:{state:'unknown',reason:'Repository unavailable'}})),
        completion:{state:'unknown',reason:'All recorded repositories unavailable; stored context only.'},repositoryUnavailable:true};
    }
    const state=JSON.parse(row.state),actual=worktreeFor(repo,row.branch);
    const previewFields=['nextStep','waitingFor'].filter(field=>typeof state[field]==='string'&&state[field].length>500);
    const preview=value=>typeof value==='string'&&value.length>500?value.slice(0,500)+'…':value;
    let result,repositories;
    const facts=localFacts(repo,row.branch);
    try{result=taskOperation(actual||repo,{action:'get',taskId:row.id});repositories=factsForMembers(repo,row.id);}
    catch(error){unavailableCount++;return {...hint({repo,row}),status:state.status,nextStep:preview(state.nextStep),waitingFor:preview(state.waitingFor),facts,completion:{state:'unknown',reason:'Stored state unavailable or needs reconciliation.'},warning:redactValue(error.message),lastTest:null,repositoryUnavailable:true};}
    return {...hint({repo,row}),status:state.status,nextStep:preview(state.nextStep),waitingFor:preview(state.waitingFor),...(previewFields.length?{previewFields}:{}),blockers:state.blockers?.length||0,questions:state.questions?.length||0,
      facts,...(repositories.length?{repositories}:{}),completion:aggregateCompletion(repositories,mergeAssessment(repo,state,facts)),lastTest:repositories.length?repositories.find(member=>member.commonDir===repo.commonDir&&member.branch===row.branch)?.lastTest||null:actual?result.recentEvidence?.[0]||null:result.recentEvidence?.[0]?{...result.recentEvidence[0],freshness:'worktree_unavailable'}:null};
  });
  return redactValue({success:true,tasks,total:selected.length,nextOffset:offset+limit<selected.length?offset+limit:null,unavailableRepositories:unavailableCount});
};
