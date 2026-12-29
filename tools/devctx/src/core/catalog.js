import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { repository, digest, git } from './repository.js';
import { inferredTicket, redactValue, requireSafeIdentity } from './text.js';
import { mergeAssessment } from './completion.js';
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
export const findTasks=(base,query)=>{
  const catalog=registeredRepos(base),matches=[];
  let unavailable=catalog.unavailable;
  // Include non-Git configured roots, but never discover unrelated directories.
  for(const repo of [...catalog.repos,...(base&&!base.commonDir?[base]:[])]){
    try{for(const row of taskRows(repo,query))matches.push({repo,row});}
    catch{unavailable++;}
  }
  return {matches,unavailable};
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
    const {repo,row}=matches[0];
    if(args.action==='record_test'&&base.commonDir===repo.commonDir)return base;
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
export const overview=(base,{status,offset=0,limit=15,onlyRepository=false}={})=>{
  const {matches,unavailable}=onlyRepository?{matches:taskRows(base).map(row=>({repo:base,row})),unavailable:0}:findTasks(base,{});
  const selected=matches.filter(({row})=>{const state=JSON.parse(row.state);return status?state.status===status:['open','blocked'].includes(state.status);}).sort((a,b)=>b.row.updated.localeCompare(a.row.updated)||a.row.id.localeCompare(b.row.id));
  const tasks=selected.slice(offset,offset+limit).map(({repo,row})=>{
    const state=JSON.parse(row.state),actual=worktreeFor(repo,row.branch);
    const previewFields=['nextStep','waitingFor'].filter(field=>typeof state[field]==='string'&&state[field].length>500);
    const preview=value=>typeof value==='string'&&value.length>500?value.slice(0,500)+'…':value;
    const result=taskOperation(actual||repo,{action:'start',taskId:row.id});
    const facts=localFacts(repo,row.branch);
    return {...hint({repo,row}),status:state.status,nextStep:preview(state.nextStep),waitingFor:preview(state.waitingFor),...(previewFields.length?{previewFields}:{}),blockers:state.blockers?.length||0,questions:state.questions?.length||0,
      facts,completion:mergeAssessment(repo,state,facts),lastTest:actual?result.recentEvidence?.[0]||null:result.recentEvidence?.[0]?{...result.recentEvidence[0],freshness:'worktree_unavailable'}:null};
  });
  return redactValue({success:true,tasks,total:selected.length,nextOffset:offset+limit<selected.length?offset+limit:null,unavailableRepositories:unavailable});
};
