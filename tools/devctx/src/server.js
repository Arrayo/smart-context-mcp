import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { taskOperation } from './core/task.js';
import { memoryOperation } from './core/memory.js';
import { repository } from './core/repository.js';
import { openStore } from './core/database.js';
import { listEvidence } from './core/verification.js';
import { taskSchema, memorySchema, reviewSchema, validateAction } from './core/schema.js';
import { redactValue } from './core/text.js';
import { registerRepo, resolveTaskRepo, overview, localFacts, explicitRepo, taskRows } from './core/catalog.js';
import { mergeAssessment } from './core/completion.js';
import { taskRemoteFacts } from './core/remote.js';

const require=createRequire(import.meta.url);
export const {version}=require('../package.json');
export const instructions=`DevCtx is durable technical memory, not a coding tool. Use native search, edit and test tools.
For substantial work, use the injected ticket context, or smart_task start with a ticket or goal; smart_task overview returns open work across known repositories. If editing a different repository/worktree, pass its absolute path as repository when starting, saving memory, recording external tests, or reviewing. Never guess a ticket from a directory. Retain taskId and revision. Save meaningful progress and the actual next step, use update.append for additive lists; replacement reports removed items. Close resolved questions with questions:[], clear nextStep before completing. Close saves a session checkpoint; set update.status=completed to finish the ticket. Merge candidates are advisory, not automatic completion. Do not call for trivial questions.
Use smart_memory search with relevant words, files or symbols. At checkpoint, update.lessons can atomically save explicit reusable knowledge with the task. Save durable decisions, working solutions and failed attempts with evidence and a stable key; use expectedRevision to improve or invalidate. Never save routine task status as knowledge. Failed or invalidated entries mean avoid; possible contradictions and changed files require review. Global scope is opt-in.
Claude hooks observe supported native tests and Git activity; when evidence was not captured, use smart_task record_test with command, exit code, output and/or counts (must agree) and commit when known. External reports are declared, not independently verified. smart_review summarizes Git changes and can attach historical evidence. No automatic claims of test coverage.`;
export const asTextResult = result => ({
  ...(result?.success===false||result?.error||result?.blocked?{isError:true}:{}),
  content:[{type:'text',text:JSON.stringify(redactValue(result))}],
});
const handle=fn=>async args=>{
  try {return asTextResult(await fn(args));}
  catch(error) {return asTextResult({success:false,error:error.message});}
};
export const createDevctxServer=()=>{
  const server=new McpServer({name:'devctx',version},{instructions});
  server.registerTool('smart_task',{
    description:'Resume or create work by taskId, ticket or branch; overview across known repositories, get/list, save, close, archive/reset, record_test, evidence. Saves require taskId and expectedRevision; array fields replace with removal counts, update.append adds unique entries, omitted fields remain. update.lessons atomically saves explicit reusable knowledge. Reset archives without deleting memory. External tests are labeled declared. Worktrees share state. Pass repository (absolute path) when needed to disambiguate.',
    inputSchema:taskSchema,
  },handle(async args=>{
    validateAction('task',args);
    const base=registerRepo(repository());
    if(args.action==='overview'){
      const {repository:selector,...options}=args;
      const result=overview(selector?explicitRepo(selector):base,{...options,onlyRepository:!!selector});
      // Limit simultaneous remote requests and don't query remotes from hooks.
      for(let i=0;i<result.tasks.length;i+=4)await Promise.all(result.tasks.slice(i,i+4).map(async task=>{
        const repo=repository(task.repository);
        task.remote=await taskRemoteFacts(repo,task.facts,task.taskId);
        if(task.remote?.state==='checked'&&task.remote.sameCommit){
          const row=taskRows(repo,{taskId:task.taskId})[0];
          if(row)task.completion=mergeAssessment(repo,JSON.parse(row.state),task.facts,task.remote);
        }
      }));
      return result;
    }
    const repo=resolveTaskRepo(base,args),{repository:selector,...operation}=args;
    const result=taskOperation(repo,operation);
    if(!result.success)return result;
    const facts=['start','get'].includes(args.action)&&result.task?localFacts(repo,result.task.branch):null;
    const remote=facts?await taskRemoteFacts(repo,facts,result.task.taskId):null;
    const row=facts?taskRows(repo,{taskId:result.task.taskId})[0]:null;
    return {...result,repository:repo.root,...(repo.catalogWarning?{warning:repo.catalogWarning}:{}),
      ...(facts?{facts,remote,...(row?{completion:mergeAssessment(repo,JSON.parse(row.state),facts,remote)}:{}),
        ...(!facts.worktree?{recentEvidence:result.recentEvidence?.map(e=>({...e,freshness:'worktree_unavailable'})),warning:'Task branch is not checked out; current evidence cannot be verified.'}:{})}: {})};
  }));
  server.registerTool('smart_memory',{
    description:'Search durable project or opt-in global memory by query, exact files/symbols; list/get, save, invalidate or delete. Record worked/failed/partial/unverified evidence, stable key, revision. Review possible contradictions rather than auto-merging. No age expiry.',
    inputSchema:memorySchema,
  },handle(args=>{
    validateAction('memory',args);
    const {repository:selector,...operation}=args;
    const repo=selector?explicitRepo(selector):registerRepo(repository());
    return {...memoryOperation(repo,operation),repository:repo.root};
  }));
  server.registerTool('smart_review',{
    description:'Review Git diff against ref (default HEAD), changed symbols, potential callers/tests and heuristic issues. Index is generated on demand. Optionally attach taskId to show historical test evidence and freshness; does not execute tests.',
    inputSchema:reviewSchema,
  },handle(async args=>{
    const repo=resolveTaskRepo(registerRepo(repository()),{...args,action:'review'});
    if(!repo.commonDir) return {success:false,error:'Not a Git repository.'};
    const {smartReview}=await import('./tools/smart-review.js');
    const {taskId,repository:selector,...reviewArgs}=args;
    const evidence=openStore(repo,'project',db=>{
      if(taskId&&!db.prepare('SELECT 1 FROM tasks WHERE id=?').get(taskId)) throw new Error('Task not found.');
      return listEvidence(db,repo,{taskId,limit:5});
    });
    const result=await smartReview(reviewArgs,repo.root);
    const latest=evidence.evidence[0];
    const current=latest?.status==='passed'&&latest.freshness==='same_snapshot'&&latest.verification==='client_reported_execution'&&latest.exitCode===0;
    const hints=[...(result.hints||[])];
    if(!current)hints.push(latest?'Latest test evidence is '+latest.status+' / '+latest.freshness+' / '+latest.verification+'; current verification is not established.':'No test evidence recorded; current verification is not established.');
    return {...result,repository:repo.root,hints,verification:evidence,verificationNote:'Historical and declared evidence is not proof of full coverage.'};
  }));
  return server;
};
export const runDevctxServer=async()=>{
  const server=createDevctxServer();
  await server.connect(new StdioServerTransport());
  return server;
};
