import { randomUUID } from 'node:crypto';
import { parseTestCounts, summarizeTestRun, snapshotWorkingTree } from '../utils/test-evidence.js';
import { clean, redactValue, safeRequest } from './text.js';
import { json, parse, now } from './database.js';
import { identity } from './shared-scope.js';
import { safeRelative } from './repository.js';

export const evidenceView=(row,repo,current)=>{
  const body=redactValue(parse(row.body)), snapshot=body.snapshot||body.verification?.snapshot;
  let freshness='unverified';
  if(body.repositoryId&&body.repositoryId!==identity(repo))freshness='other_repository';
  else if(body.originWorktreeUnknown)freshness='historical_worktree_unknown';
  else if(body.repositoryId&&body.branch!==repo.branch)freshness='different_branch';
  else if(body.repositoryId&&body.worktree&&body.worktree!==repo.root)freshness='other_worktree';
  else if(snapshot?.hash) {
    const actual=current||snapshotWorkingTree(repo.root);
    freshness=actual.hash?actual.hash===snapshot.hash?'same_snapshot':'stale':'unavailable';
  } else if(body.commit&&repo.head&&body.commit!==repo.head) freshness='different_commit';
  return {id:row.id,taskId:row.task_id,recordedAt:row.created,...body,freshness,
    verification:body.provenance==='agent_declared'?'declared_not_observed':body.provenance==='client_observed'?'client_reported_execution':'historical_observation'};
};
export const listEvidence=(db,repo,{taskId,offset=0,limit=8,repositoryOnly=false,branchOnly=false}={})=>{
  const clauses=[],params=[];
  if(taskId){clauses.push('task_id=?');params.push(taskId);}
  if(db.shared&&(repositoryOnly||!taskId)){clauses.push("json_extract(body,'$.repositoryId')=?");params.push(identity(repo));}
  if(db.shared&&branchOnly){clauses.push("json_extract(body,'$.branch') IS ?");params.push(repo.branch);}
  const filter=clauses.length?' WHERE '+clauses.join(' AND '):'';
  const total=db.prepare('SELECT count(*) AS total FROM evidence'+filter).get(...params).total;
  const rows=db.prepare('SELECT * FROM evidence'+filter+' ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?').all(...params,limit,offset);
  const current=rows.length?snapshotWorkingTree(repo.root):null;
  return {evidence:rows.map(row=>evidenceView(row,repo,current)),total,nextOffset:offset+limit<total?offset+limit:null};
};
export const recordEvidence=(db,repo,taskId,args,{observed=false,observedFailure=false}={})=>{
  args=safeRequest(args);
  if(!args.command?.trim()) throw new Error('Test command is required.');
  if(!Number.isInteger(args.exitCode)&&!observed) throw new Error('Test exit code is required.');
  const parsed=args.output?parseTestCounts(args.output):null;
  const sourceCounts=args.counts||parsed||{};
  const counts={total:sourceCounts.total??null,executed:sourceCounts.executed??null,passed:sourceCounts.passed??null,failed:sourceCounts.failed??null};
  if(args.counts&&parsed&&['total','executed','passed','failed'].some(key=>parsed[key]!==null&&parsed[key]!==args.counts[key]))
    throw new Error('Declared test counts contradict the supplied runner output.');
  if(args.counts&&(counts.executed>counts.total||counts.executed!==counts.passed+counts.failed)) throw new Error('Test counts are inconsistent.');
  const status=observedFailure?'failed':summarizeTestRun(args.exitCode,counts).status;
  const snapshot=snapshotWorkingTree(repo.root);
  const commit=args.commit||repo.head;
  const body={command:clean(args.command),exitCode:args.exitCode??null,counts,status,commit,branch:redactValue(repo.branch),
    ...(db.shared?{repositoryId:identity(repo),repository:repo.root,worktree:repo.root}:{}),
    files:[...new Set((args.files||[]).map(file=>safeRelative(repo.root,file)))].sort(),
    provenance:observed?'client_observed':'agent_declared',...(observedFailure?{clientFailureEvent:true}:{}),snapshot:commit&&commit===repo.head?snapshot:undefined,
    note:observed?'Execution reported by client hook; snapshot at observation only, no pre-run proof.':'External execution was declared by the agent. Snapshot captured when recording, not when tests ran.'};
  const id=args.evidenceId||randomUUID();
  const equivalent=old=>{
    const {format:_format,...oldCounts}=old.counts||{};
    const normalized={...old,counts:{total:oldCounts.total??null,executed:oldCounts.executed??null,passed:oldCounts.passed??null,failed:oldCounts.failed??null},files:[...(old.files||[])].sort()};
    return json(normalized)===json(body);
  };
  const existing=db.prepare('SELECT * FROM evidence WHERE id=?').get(id);
  if(existing) {
    const old=parse(existing.body);
    if(existing.task_id!==taskId||!equivalent(old)) throw new Error('Evidence ID already exists with different content.');
    return evidenceView(existing,repo,snapshot);
  }
  // A retry without an explicit execution ID is idempotent on a known
  // snapshot. An explicitly identified distinct native run stays in history.
  if(!args.evidenceId&&body.snapshot?.hash&&!body.command.includes('[REDACTED]')){
    const duplicate=db.prepare("SELECT * FROM evidence WHERE task_id=? AND json_extract(body,'$.command')=? AND json_extract(body,'$.snapshot.hash')=? ORDER BY created DESC,rowid DESC")
      .all(taskId,body.command,body.snapshot.hash).find(row=>equivalent(parse(row.body)));
    if(duplicate)return {...evidenceView(duplicate,repo,snapshot),unchanged:true};
  }
  db.prepare('INSERT INTO evidence VALUES (?,?,?,?)').run(id,taskId,json(body),now());
  return evidenceView(db.prepare('SELECT * FROM evidence WHERE id=?').get(id),repo,snapshot);
};
