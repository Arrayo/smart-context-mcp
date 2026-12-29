import { git } from './repository.js';
import { redactValue } from './text.js';

const read=(repo,args)=>{try{return git(repo.root,args).trim()||null;}catch{return null;}};
const targetOf=(repo,branch)=>{
  const explicit=process.env.DEVCTX_INTEGRATION_BRANCH;
  if(explicit){
    const ref=explicit.startsWith('refs/')?explicit:'refs/heads/'+explicit;
    if(!/^refs\/(?:heads|remotes)\//.test(ref))return null;
    try{git(repo.root,['check-ref-format',ref]);}catch{return null;}
    return ref;
  }
  const originHead=read(repo,['symbolic-ref','--quiet','refs/remotes/origin/HEAD']);
  if(originHead?.startsWith('refs/remotes/origin/'))return originHead;
  const refs=['main','master','develop','trunk'].map(name=>'refs/heads/'+name)
    .filter(ref=>ref!=='refs/heads/'+branch&&read(repo,['rev-parse','--verify',ref+'^{commit}']));
  return refs.length===1?refs[0]:null;
};
const ancestor=(repo,first,second)=>{
  try{git(repo.root,['merge-base','--is-ancestor',first,second]);return true;}catch{return false;}
};
export const mergeAssessment=(repo,state,facts,remote)=>{
  if(!['open','blocked'].includes(state.status))return {state:'not_open'};
  if(!facts?.commit||!facts.branch)return {state:'unknown',reason:'Task branch unavailable.'};
  const pending=[];
  if(state.migrationConflicts?.length)pending.push('migration_conflicts');
  if(state.questions?.length||state.questionCount)pending.push('questions');
  if(state.blockers?.length||state.blockerCount)pending.push('blockers');
  if(state.waitingFor?.trim())pending.push('waitingFor');
  if(state.nextStep?.trim())pending.push('nextStep');
  if(!facts.worktree)pending.push('worktree_unavailable');
  else {
    try{if(git(facts.worktree,['status','--porcelain','--untracked-files=normal']).trim())pending.push('uncommitted_changes');}
    catch{pending.push('worktree_status_unavailable');}
  }
  const candidate=(source,extra)=>redactValue({state:'candidate',source,commit:facts.commit,pending,
    reason:source==='provider'?'Provider reports this exact commit merged.':'Recorded branch commits are reachable from a local integration ref; remote merge, squash/rebase and other repositories are not verified.',
    automatic:false,...extra});
  if(remote?.state==='checked'&&remote.sameCommit&&remote.change?.state==='merged'&&remote.change?.head===facts.commit)
    return candidate('provider',{confidence:'provider_exact_commit'});
  if(remote?.state==='checked'&&remote.sameCommit&&remote.change?.state==='open')return {state:'unknown',reason:'Provider reports matching change still open.'};
  if(!/^[a-f0-9]{40,64}$/.test(state.initialCommit||'')||state.initialCommit===facts.commit||!ancestor(repo,state.initialCommit,facts.commit))
    return {state:'unknown',reason:'No distinct committed work since the task was recorded.'};
  const target=targetOf(repo,facts.branch);
  if(!target||target==='refs/heads/'+facts.branch||target.endsWith('/'+facts.branch)&&target.startsWith('refs/remotes/'))
    return {state:'unknown',reason:'No unambiguous integration branch; set DEVCTX_INTEGRATION_BRANCH if needed.'};
  const targetCommit=read(repo,['rev-parse','--verify',target+'^{commit}']);
  if(!targetCommit||!ancestor(repo,facts.commit,targetCommit))return {state:'unknown',reason:'Local Git does not establish integration (including squash/rebase merges).'};
  return candidate('local_git',{confidence:'local_ancestry_only',targetRef:target,targetCommit});
};
