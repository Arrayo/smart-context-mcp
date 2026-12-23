import fs from 'node:fs';
import path from 'node:path';
import { getStateDbPath, withStateDb, withStateDbSnapshot } from './storage/sqlite.js';
import { getRepoMutationSafety } from './repo-safety.js';
import { projectRoot } from './utils/runtime-config.js';
import { countTokens } from './tokenCounter.js';
import { compact, parse, terms, relevance, storeReportedLesson, storeTestEvidence,
  selectRelevantRows, describeKnowledge, getFiles, readKnowledge } from './project-knowledge-store.js';

export const recordCheckpointLearning = (db, snapshot) => {
  // Durable decisions and completed technical work are separate from routine
  // session state. Transient blockers are not new permanent lessons.
  for (const [kind, field] of [['reported_completed','completed'], ['reported_decision','decisions']]) {
    for (const text of snapshot[field] ?? []) storeReportedLesson(db, {
      kind, text, sessionId: snapshot.sessionId, goal: snapshot.goal,
      files: snapshot.touchedFiles, recordedAt: snapshot.updatedAt,
    }, projectRoot);
  }
};

export const forgetCheckpointLearning = (db, sessionId) => {
  const keys = db.prepare('SELECT knowledge_key FROM project_knowledge_sources WHERE session_id=?').all(sessionId);
  db.prepare('DELETE FROM project_knowledge_sources WHERE session_id=?').run(sessionId);
  for (const {knowledge_key: key} of keys) {
    db.prepare(`DELETE FROM project_knowledge WHERE key=? AND NOT EXISTS
      (SELECT 1 FROM project_knowledge_sources WHERE knowledge_key=?)`).run(key,key);
  }
  return keys.length;
};

export const recordTestObservation = async ({ runner, command, status, exitCode, files, failures, verification, cwd } = {}) => {
  if (!['passed', 'failed','no_tests','completed_unverified'].includes(status)) return false;
  try {
    if (getRepoMutationSafety().shouldBlock) return false;
    await withStateDb(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        storeTestEvidence(db,{runner,command:compact(command),status,exitCode,cwd:cwd??'.', ...(verification ? {verification} : {}),
          files:getFiles(files,projectRoot),
          evidence:(failures ?? []).slice(0,2).map(f=>compact(f.context)),
          recordedAt:new Date().toISOString()});
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
    return true;
  } catch { return false; }
};

export const recallKnowledgeFromDb = (db,{ task, sessionId, scope = projectRoot, maxTokens = 240 } = {}) => {
  const query = terms(task);
  if (!query.size) return [];
  const relativeScope = path.relative(projectRoot, scope).replace(/\\/g, '/');
  const scoped = files => !relativeScope || files.some(file => {
    const rel = path.isAbsolute(file) ? path.relative(projectRoot, file).replace(/\\/g, '/') : file;
    return rel === relativeScope || rel.startsWith(relativeScope + '/');
  });

      const candidates = [];
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_knowledge'").get();
      if (!tables) {
        // Read-only legacy database: don't run migrations or mutate data.
        const lessons = parse(db.prepare("SELECT value FROM meta WHERE key='checkpoint_lessons_v1'").get()?.value, []);
        for (const item of Array.isArray(lessons) ? lessons : []) {
          if (!item || item.sessionId === sessionId || !scoped(item.files ?? [])) continue;
          const score = relevance(query, item.text + ' ' + (item.files ?? []).join(' '));
          if (score >= Math.min(2, query.size)) candidates.push({score,kind:item.kind,text:item.text,recordedAt:item.recordedAt,verification:'agent_reported_history'});
        }
      } else {
        for (const row of selectRelevantRows(db,'project_knowledge',query,{relativeScope})) {
          if (!scoped(parse(row.files_json,[]))) continue;
          const sources = db.prepare('SELECT session_id FROM project_knowledge_sources WHERE knowledge_key=?').all(row.key);
          if (row.kind !== 'reported_knowledge' && sessionId && sources.length && sources.every(s => s.session_id === sessionId)) continue;
          const reported = describeKnowledge(row,projectRoot);
          const score = relevance(query,[row.key,row.text,...reported.files].join(' '));
          if (score < Math.min(2,query.size) || !row.text) continue;
          candidates.push({score:score + (row.kind==='reported_knowledge' ? 1 : 0),
            kind:row.kind,text:row.text,key:row.key,revision:row.revision,
            ...(row.evidence ? {evidence:compact(row.evidence,180)} : {}),
            ...(reported.linkedTestEvidence?{linkedTestEvidence:{id:reported.linkedTestEvidence.id,status:reported.linkedTestEvidence.status,association:reported.linkedTestEvidence.association}}:{}),
            ...(row.kind==='reported_knowledge' || reported.recommendation==='avoid' ? {
              outcome:reported.outcome,status:reported.status,recommendation:reported.recommendation,freshness:reported.freshness,
              ...(row.invalidation_reason ? {invalidationReason:compact(row.invalidation_reason,180)} : {}),
            } : {}),
            recordedAt:row.updated_at,verification:'agent_reported_history'});
        }
        for (const row of selectRelevantRows(db,'project_test_evidence',query)) {
          const latest = parse(row.latest_json,null);
          const previous = parse(row.previous_json,null);
          for (const record of [latest,previous].filter(record=>record && ['passed','failed'].includes(record.status))) {
            if (!scoped(record.files ?? [])) continue;
            const text = compact([record.command, ...(record.evidence ?? [])].join(' — '),320);
            const score = relevance(query,text + ' ' + (record.files ?? []).join(' '));
            if (score < Math.min(2,query.size)) continue;
            const superseded = latest.status !== record.status;
            candidates.push({score:score + (superseded ? 2 : 1),kind:'observed_test_' + record.status,
              text,recordedAt:record.recordedAt,
              ...(superseded ? {latestObservedRun:{status:latest.status,recordedAt:latest.recordedAt}} : {}),
              verification:'past_test_run_not_current_verification',
              ...(record.verification ? {testEvidenceId:record.verification.id,observedVerification:record.verification.status} : {})});
          }
        }
      }
      candidates.sort((a,b)=>b.score-a.score || String(b.recordedAt).localeCompare(String(a.recordedAt)));
      const output=[],unique=new Set();
      for (const {score:_score,...item} of candidates) {
        if (output.length >= 4 || unique.has(item.kind+item.text+item.recommendation)) continue;
        if (countTokens(JSON.stringify([...output,item])) > maxTokens) continue;
        unique.add(item.kind+item.text+item.recommendation);output.push(item);
      }
      return output;
};

export const recallProjectLearning = async (options={}) => {
  if (!fs.existsSync(getStateDbPath())) return [];
  const reader = getRepoMutationSafety().shouldBlock ? withStateDbSnapshot : withStateDb;
  try { return await reader(db=>recallKnowledgeFromDb(db,options)); } catch { return []; }
};

// Inspection must not migrate or create state, even in a protected repository.
export const inspectProjectKnowledge = async (options={}) => {
  if (!fs.existsSync(getStateDbPath())) return {success:true,entries:[],total:0,message:'No project knowledge recorded yet.'};
  try {
    return await withStateDb(db=>{
      if (Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value)<11) return {success:false,error:'Knowledge schema migration pending. Run a normal persisted action after backing up project state.'};
      return readKnowledge(db,projectRoot,options);
    },{readOnly:true});
  } catch(error) { return {success:false,error:error.message,storageHealth:error.storageHealth}; }
};
