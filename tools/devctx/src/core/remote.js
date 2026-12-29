import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git } from './repository.js';
import { redactValue } from './text.js';
import { identity, qualifiedActivity } from './shared-scope.js';
import { openStore } from './database.js';
const execute=promisify(execFile);
const allowedHost=host=>['github.com','gitlab.com',...(process.env.DEVCTX_GITLAB_HOSTS||'').split(',').map(s=>s.trim().toLowerCase())].includes(host);
export const originOf=repo=>{
  try{
    const origin=git(repo.root,['remote','get-url','origin']).trim();
    const ssh=origin.match(/^(?:[\w.-]+@)?([\w.-]+):([^\s]+)$/);
    const url=ssh&&!origin.includes('://')?{hostname:ssh[1],pathname:ssh[2]}:new URL(origin);
    const host=url.hostname.toLowerCase(),project=url.pathname.replace(/^\/+|\.git$/g,'');
    if(!allowedHost(host)||!/^[-\w.]+(?:\/[-\w.]+)+$/.test(project)||project.split('/').some(s=>s==='.'||s==='..'))return null;
    return {host,project};
  }catch{return null;}
};
const cli=async(repo,command,args)=>{
  const {stdout}=await execute(command,args,{cwd:repo.root,timeout:2500,maxBuffer:1024*1024,env:{...process.env,GH_PROMPT_DISABLED:'1',GIT_TERMINAL_PROMPT:'0'},windowsHide:true});
  return JSON.parse(stdout);
};
const checks=items=>{
  if(!Array.isArray(items)||!items.length)return 'unknown';
  const values=items.map(x=>String(x.conclusion||x.state||x.status||'').toUpperCase());
  if(values.some(s=>['FAILURE','FAILED','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED'].includes(s)))return 'failed_or_cancelled';
  if(values.every(s=>s==='SUCCESS'))return 'passed';
  if(values.every(s=>['SUCCESS','NEUTRAL','SKIPPED'].includes(s)))return values.includes('SUCCESS')?'passed_with_skips':'skipped_or_neutral';
  return 'pending_or_unknown';
};
export const remoteFacts=async(repo,facts,run=cli)=>{
  if(process.env.DEVCTX_REMOTE_STATUS!=='true')return {state:'disabled'};
  if(!facts?.branch||!facts.commit)return {state:'branch_unavailable'};
  const origin=originOf(repo);
  if(!origin)return {state:'unsupported_remote'};
  const {host,project}=origin,branch=facts.branch;
  try{
    let rows,limited=false;
    if(host==='github.com'){
      const data=await run(repo,'gh',['pr','list','--repo',host+'/'+project,'--state','all','--head',branch,'--limit','50','--json','number,state,url,headRefName,headRefOid,isCrossRepository,statusCheckRollup']);
      limited=data.length>=50;
      rows=data.filter(x=>x.headRefName===branch&&x.isCrossRepository===false).map(x=>({number:x.number,state:x.state.toLowerCase(),url:x.url,head:x.headRefOid,pipeline:checks(x.statusCheckRollup)}));
    }else{
      const base='projects/'+encodeURIComponent(project)+'/merge_requests';
      const data=await run(repo,'glab',['api','--hostname',host,base+'?scope=all&source_branch='+encodeURIComponent(branch)+'&per_page=50']);
      limited=data.length>=50;
      rows=data.filter(x=>x.source_branch===branch&&x.source_project_id===x.target_project_id).map(x=>({number:x.iid,state:x.state==='opened'?'open':x.state,url:x.web_url,head:x.sha,pipeline:'unknown'}));
      if(rows.length===1&&rows[0].head===facts.commit&&Number.isInteger(rows[0].number)){
        try {
          const detail=await run(repo,'glab',['api','--hostname',host,base+'/'+rows[0].number]);
          const pipeline=detail.head_pipeline;
          if(pipeline?.sha===facts.commit)rows[0].pipeline=pipeline.status||'unknown';
        }catch{ /* MR was checked, pipeline remains unknown */ }
      }
    }
    if(limited)return {state:'incomplete',reason:'Provider result reached the 50-item limit; no unique change is asserted.',checkedAt:new Date().toISOString()};
    const exact=rows.filter(x=>x.head===facts.commit);
    const relevant=exact.length?exact:rows.filter(x=>x.state==='open');
    if(relevant.length!==1)return {state:relevant.length?'ambiguous':'no_matching_change',checkedAt:new Date().toISOString()};
    const change=relevant[0],sameCommit=change.head===facts.commit;
    return redactValue({state:'checked',change:{...change,pipeline:sameCommit?change.pipeline:'different_commit'},sameCommit,
      ...(sameCommit&&change.state==='merged'?{closure:'merged_needs_closure'}:{}),checkedAt:new Date().toISOString()});
  }catch{return {state:'unavailable',reason:'Provider CLI not available, unauthorized, timed out or returned unexpected data.'};}
};

// The latest independently fetched state is available as historical evidence
// if provider access later fails. Never present it as a live check.
export const taskRemoteFacts=async(repo,facts,taskId,run=cli)=>{
  const result=await remoteFacts(repo,facts,run);
  if(!taskId||result.state==='disabled')return result;
  try{
    return openStore(repo,'project',db=>{
      if(!db.prepare('SELECT 1 FROM tasks WHERE id=?').get(taskId))return result;
      if(['checked','no_matching_change','ambiguous'].includes(result.state)){
        const {checkedAt,...observation}=result;
        qualifiedActivity(db,{...repo,branch:facts.branch},taskId,'remote_state',JSON.stringify(redactValue({...observation,branch:facts.branch,commit:facts.commit})),checkedAt,true);
        return result;
      }
      const previous=db.shared?db.prepare("SELECT item,recorded FROM activity WHERE task_id=? AND kind='remote_state' AND repository_id=? AND branch=? ORDER BY recorded DESC,rowid DESC LIMIT 1").get(taskId,identity(repo),facts.branch||''):db.prepare("SELECT item,recorded FROM activity WHERE task_id=? AND kind='remote_state' ORDER BY recorded DESC,rowid DESC LIMIT 1").get(taskId);
      return previous?{...result,lastObserved:{...JSON.parse(previous.item),checkedAt:previous.recorded,verification:'historical_not_current'}}:result;
    });
  }catch{return {...result,historyWarning:'Remote status history could not be read or recorded.'};}
};
