import fs from 'node:fs';
import path from 'node:path';
import { getStateDbPath, withStateDb, withStateDbSnapshot } from './storage/sqlite.js';
import { getRepoMutationSafety } from './repo-safety.js';
import { projectRoot } from './utils/runtime-config.js';
import { scrubContent } from './global-memory/scrub.js';
import { tokenize } from './embeddings/index.js';
import { countTokens } from './tokenCounter.js';

const KEY = 'observed_test_history_v1';
const MAX_ATTEMPTS = 80;
const LESSON_KEY = 'checkpoint_lessons_v1';
const MAX_LESSONS = 160;
const LESSON_AGE_MS = 180 * 86400000;
const readLessons = db => {
  const values = parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(LESSON_KEY)?.value, []);
  return Array.isArray(values) ? values.filter(item => item && Date.now() - Date.parse(item.recordedAt) < LESSON_AGE_MS) : [];
};
const writeLessons = (db, items) => db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  .run(LESSON_KEY, JSON.stringify(items.slice(0, MAX_LESSONS)));

// Keep bounded historical lessons after normal session expiry. Explicit reset
// removes that session's lessons; observed test runs remain separate evidence.
export const recordCheckpointLearning = (db, snapshot) => {
  const items = readLessons(db);
  const added = [];
  for (const [kind, field] of [['reported_completed','completed'], ['reported_decision','decisions'], ['reported_blocker','blockers']]) {
    for (const value of (snapshot[field] ?? []).slice(-8)) {
      const text = compact(value);
      if (!text || items.some(item => item.sessionId === snapshot.sessionId && item.kind === kind && item.text === text)) continue;
      added.push({ kind, text, sessionId: snapshot.sessionId, goal: compact(snapshot.goal),
        files: (snapshot.touchedFiles ?? []).slice(-20).map(compact), recordedAt: snapshot.updatedAt,
        verification: 'agent_reported_history' });
    }
  }
  if (added.length) writeLessons(db, [...added, ...items]);
};
export const forgetCheckpointLearning = (db, sessionId) => {
  const items = readLessons(db);
  const remaining = items.filter(item => item.sessionId !== sessionId);
  if (remaining.length !== items.length) writeLessons(db, remaining);
  return items.length - remaining.length;
};

const parse = (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } };
const compact = value => scrubContent(String(value ?? '')).replace(/\s+/g, ' ').trim().slice(0, 320);
const terms = value => new Set(tokenize(String(value ?? '')).filter(word => word.length >= 3 && !['test','tests','run','fix','review','update','inspect','file','code','function'].includes(word)));
const relevance = (query, text) => [...terms(text)].filter(word => query.has(word)).length;

// Observations are not inferred from claims in a checkpoint. Only completed
// test invocations are retained, and results are scoped to this project DB.
export const recordTestObservation = async ({ runner, command, status, exitCode, files, failures } = {}) => {
  if (!['passed', 'failed'].includes(status)) return false;
  try {
    if (getRepoMutationSafety().shouldBlock) return false;
    await withStateDb(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY)?.value, []);
        const record = { runner, command: compact(command), status, exitCode, files: (files ?? []).slice(0, 20).map(compact),
          evidence: (failures ?? []).slice(0, 2).map(f => compact(f.context)),
          recordedAt: new Date().toISOString() };
        const items = [record, ...(Array.isArray(previous) ? previous : [])].slice(0, MAX_ATTEMPTS);
        db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(KEY, JSON.stringify(items));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
    return true;
  } catch { return false; }
};

// Reuse recorded evidence on relevant tasks without requiring a new tool or
// relying on a global memory opt-in. Never claim past success verifies current code.
export const recallProjectLearning = async ({ task, sessionId, scope = projectRoot, maxTokens = 240 } = {}) => {
  const query = terms(task);
  if (!query.size || !fs.existsSync(getStateDbPath())) return [];
  const relativeScope = path.relative(projectRoot, scope).replace(/\\/g, '/');
  const scoped = files => !relativeScope || files.some(file => {
    const rel = path.isAbsolute(file) ? path.relative(projectRoot, file).replace(/\\/g, '/') : file;
    return rel === relativeScope || rel.startsWith(relativeScope + '/');
  });
  const reader = getRepoMutationSafety().shouldBlock ? withStateDbSnapshot : fn => withStateDb(fn, { readOnly: true });
  try {
    return await reader(db => {
      const candidates = [];
      const rows = db.prepare('SELECT session_id, goal, status, snapshot_json, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100').all();
      for (const row of rows) {
        if (row.session_id === sessionId) continue;
        const snapshot = parse(row.snapshot_json, {});
        const files = Array.isArray(snapshot.touchedFiles) ? snapshot.touchedFiles.filter(x => typeof x === 'string') : [];
        if (!scoped(files)) continue;
        const sections = [['reported_completed', snapshot.completed], ['reported_decision', snapshot.decisions],
          ['reported_blocker', snapshot.blockers]];
        for (const [kind, values] of sections) {
          if (!Array.isArray(values)) continue;
          for (const value of values.slice(-8)) {
            const text = compact(value);
            const score = relevance(query, text + ' ' + row.goal + ' ' + files.join(' '));
            if (score >= Math.min(2, query.size) && text) candidates.push({ score, kind, text, sessionId: row.session_id,
              recordedAt: row.updated_at, verification: 'agent_reported_history' });
          }
        }
      }
      for (const item of readLessons(db)) {
        if (item.sessionId === sessionId || !scoped(item.files ?? [])) continue;
        const score = relevance(query, item.text + ' ' + item.goal + ' ' + (item.files ?? []).join(' '));
        if (score >= Math.min(2, query.size)) {
          const {goal: _goal, files: _files, ...lesson} = item;
          candidates.push({ ...lesson, score });
        }
      }
      const observations = parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY)?.value, []);
      const seen = new Set();
      const latestByCommand = new Map();
      for (const record of Array.isArray(observations) ? observations : []) {
        const commandKey = JSON.stringify([record.runner, record.command, record.files ?? []]);
        if (!latestByCommand.has(commandKey)) latestByCommand.set(commandKey, record);
        const latest = latestByCommand.get(commandKey);
        const key = commandKey + '|' + record.status;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!scoped(record.files ?? [])) continue;
        const text = compact([record.command, ...(record.evidence ?? [])].join(' — '));
        const score = relevance(query, text + ' ' + (record.files ?? []).join(' '));
        if (score >= Math.min(2, query.size)) {
          // A recalled older failure must not hide a subsequent successful run
          // of the same command (or vice versa), even under a small token budget.
          const superseded = latest.status !== record.status;
          candidates.push({ score: score + (superseded ? 2 : 1),
            kind: 'observed_test_' + record.status, text, recordedAt: record.recordedAt,
            ...(superseded ? { latestObservedRun: { status: latest.status, recordedAt: latest.recordedAt } } : {}),
            verification: 'past_test_run_not_current_verification' });
        }
      }
      candidates.sort((a,b) => b.score - a.score || String(b.recordedAt).localeCompare(String(a.recordedAt)));
      const output = [];
      const unique = new Set();
      for (const {score: _score, ...item} of candidates) {
        if (output.length >= 4 || unique.has(item.kind + item.text)) continue;
        if (countTokens(JSON.stringify([...output, item])) > maxTokens) continue;
        unique.add(item.kind + item.text);
        output.push(item);
      }
      return output;
    });
  } catch { return []; }
};
