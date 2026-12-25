import { randomUUID } from 'node:crypto';
import { parseTestCounts, summarizeTestRun, snapshotWorkingTree } from '../utils/test-evidence.js';
import { clean } from './text.js';
import { json, parse, now } from './database.js';
import { safeRelative } from './repository.js';

export const evidenceView=(row,repo,current)=>{
  const body=parse(row.body), snapshot=body.snapshot||body.verification?.snapshot;
  let freshness='unverified';
  if(snapshot?.hash) {
    const actual=current||snapshotWorkingTree(repo.root);
    freshness=actual.hash?actual.hash===snapshot.hash?'same_snapshot':'stale':'unavailable';
  } else if(body.commit&&repo.head&&body.commit!==repo.head) freshness='different_commit';
  return {id:row.id,taskId:row.task_id,recordedAt:row.created,...body,freshness,
    verification:body.provenance==='agent_declared'?'declared_not_observed':body.provenance==='client_observed'?'client_reported_execution':'historical_observation'};
};
export const listEvidence=(db,repo,{taskId,offset=0,limit=8}={})=>{
  const filter=taskId?' WHERE task_id=?':'', params=taskId?[taskId]:[];
  const total=db.prepare('SELECT count(*) AS total FROM evidence'+filter).get(...params).total;
  const rows=db.prepare('SELECT * FROM evidence'+filter+' ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?').all(...params,limit,offset);
  const current=rows.length?snapshotWorkingTree(repo.root):null;
  return {evidence:rows.map(row=>evidenceView(row,repo,current)),total,nextOffset:offset+limit<total?offset+limit:null};
};
export const recordEvidence=(db,repo,taskId,args,{observed=false,observedFailure=false}={})=>{
  if(!args.command?.trim()) throw new Error('Test command is required.');
  if(!Number.isInteger(args.exitCode)&&!observed) throw new Error('Test exit code is required.');
  const counts=args.output?parseTestCounts(args.output):args.counts||{executed:null,passed:null,failed:null,total:null};
  if(args.counts&&args.output) throw new Error('Provide either output or counts, not both.');
  if(args.counts&&(counts.executed>counts.total||counts.executed!==counts.passed+counts.failed)) throw new Error('Test counts are inconsistent.');
  const status=observedFailure?'failed':summarizeTestRun(args.exitCode,counts).status;
  const snapshot=snapshotWorkingTree(repo.root);
  const commit=args.commit||repo.head;
  const body={command:clean(args.command),exitCode:args.exitCode??null,counts,status,commit,branch:repo.branch,
    files:[...new Set((args.files||[]).map(file=>safeRelative(repo.root,file)))],
    provenance:observed?'client_observed':'agent_declared',...(observedFailure?{clientFailureEvent:true}:{}),snapshot:commit&&commit===repo.head?snapshot:undefined,
    note:observed?'Execution reported by client hook; snapshot at observation only, no pre-run proof.':'External execution was declared by the agent. Snapshot captured when recording, not when tests ran.'};
  const id=args.evidenceId||randomUUID();
  const existing=db.prepare('SELECT * FROM evidence WHERE id=?').get(id);
  if(existing) {
    const old=parse(existing.body);
    if(existing.task_id!==taskId||json(old)!==json(body)) throw new Error('Evidence ID already exists with different content.');
    return evidenceView(existing,repo,snapshot);
  }
  db.prepare('INSERT INTO evidence VALUES (?,?,?,?)').run(id,taskId,json(body),now());
  return evidenceView(db.prepare('SELECT * FROM evidence WHERE id=?').get(id),repo,snapshot);
};
