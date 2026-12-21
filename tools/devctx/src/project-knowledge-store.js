import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { scrubContent } from './global-memory/scrub.js';
import { tokenize } from './embeddings/index.js';
import { findProject } from './workspace-scope.js';

export const parse = (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } };
export const compact = (value, limit = 640) => scrubContent(String(value ?? '')).replace(/\s+/g, ' ').trim().slice(0, limit);
const hash = text => createHash('sha256').update(text).digest('hex');
const noise = new Set(['test','tests','run','fix','review','update','inspect','file','code','function','the','and','with','for','from','this','that','done','completed','task','success','successfully','all','passed','fixed','was','were','have','has','are','not','but','using','use','los','las','una','con','para','del','que','por','todo','tarea','hecho','pruebas','bien','updated','implemented','added','removed','working','works','changes','tested','ready','finished','checked','done','completed','actualizado','implementado','terminado','correcto']);
export const terms = value => new Set(tokenize(String(value ?? '')).filter(word => word.length >= 3 && !noise.has(word)));
export const relevance = (query, text) => [...terms(text)].filter(word => query.has(word)).length;
const searchText = (...values) => ' ' + [...terms(values.join(' '))].join(' ') + ' ';
export const getFiles = (files, root) => [...new Set((Array.isArray(files) ? files : []).filter(f => typeof f === 'string').map(f => {
  const relative = path.relative(root, path.resolve(root, f)).replace(/\\/g, '/');
  return relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative) ? compact(relative, 1024) : '';
}).filter(Boolean))].sort().slice(0, 40);
const fingerprint = (root, files) => {
  const result = {};
  for (const file of files.slice(0, 10)) {
    try {
      const absolute = fs.realpathSync(path.resolve(root, file));
      const rel = path.relative(fs.realpathSync(root), absolute);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const stat = fs.statSync(absolute);
      if (stat.isFile() && stat.size <= 1024 * 1024) result[file] = hash(fs.readFileSync(absolute));
    } catch { /* missing files are not proof of invalidation */ }
  }
  return result;
};
export const knowledgeFreshness = (root, fingerprints) => {
  const files = Object.keys(fingerprints);
  if (!files.length) return 'unverified';
  const current = fingerprint(root, files);
  return files.every(f => current[f] === fingerprints[f]) ? 'unchanged_files' : 'needs_review';
};

export const KNOWLEDGE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS project_knowledge (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
    origin_hash TEXT NOT NULL DEFAULT '', superseded_hashes_json TEXT NOT NULL DEFAULT '[]',
    files_json TEXT NOT NULL DEFAULT '[]', evidence TEXT NOT NULL DEFAULT '',
    fingerprints_json TEXT NOT NULL DEFAULT '{}', search_text TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active', revision INTEGER NOT NULL DEFAULT 1,
    recorded_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS project_knowledge_sources (
    knowledge_key TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (knowledge_key, session_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_knowledge_sources_session ON project_knowledge_sources(session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_knowledge_status ON project_knowledge(status)`,
  `CREATE TABLE IF NOT EXISTS project_test_evidence (
    key TEXT PRIMARY KEY, latest_json TEXT NOT NULL, previous_json TEXT, search_text TEXT NOT NULL,
    run_count INTEGER NOT NULL DEFAULT 1
  )`,
];

const addSource = (db, key, sessionId) => {
  if (sessionId) db.prepare('INSERT OR IGNORE INTO project_knowledge_sources VALUES (?,?)').run(key, sessionId);
};
const meaningful = text => terms(text).size >= 2;
const factHash = (kind,text) => hash(JSON.stringify([kind,compact(text).toLowerCase()]));
export const currentSessionKnowledge = (db, snapshot) => {
  if (!snapshot?.sessionId || !db.prepare("SELECT name FROM sqlite_master WHERE name='project_knowledge'").get()) return snapshot;
  const rows = db.prepare(`SELECT k.* FROM project_knowledge k JOIN project_knowledge_sources s
    ON s.knowledge_key=k.key WHERE s.session_id=? AND k.kind='reported_knowledge'`).all(snapshot.sessionId);
  if (!rows.length) return snapshot;
  const result = {...snapshot};
  for (const [field,kind] of [['decisions','reported_decision'],['completed','reported_completed']]) {
    result[field] = [...new Set((snapshot[field] ?? []).flatMap(text=>{
      const id = factHash(kind,text);
      const replacement = rows.find(row=>row.origin_hash===id || parse(row.superseded_hashes_json,[]).includes(id));
      return replacement ? (replacement.status==='active' ? [replacement.text] : []) : [text];
    }))];
  }
  return result;
};

export const storeReportedLesson = (db, item, root, { legacy = false } = {}) => {
  const text = compact(item.text);
  if (!text || (!legacy && terms(text).size < (item.kind === 'reported_decision' ? 1 : 3))) return;
  const files = getFiles(item.files, root);
  const goal = compact(item.goal);
  const scopes = [...new Set(files.map(file => path.relative(root,findProject(root,file) ?? root).replace(/\\/g,'/')))].sort();
  const explicit = item.sessionId && db.prepare(`SELECT k.key FROM project_knowledge k
    JOIN project_knowledge_sources s ON s.knowledge_key=k.key WHERE s.session_id=? AND k.kind='reported_knowledge' AND k.status='active' AND k.text=? LIMIT 1`).get(item.sessionId,text);
  if (explicit) return;
  const originHash = factHash(item.kind,text);
  const origin = item.sessionId && db.prepare(`SELECT k.key FROM project_knowledge k
    JOIN project_knowledge_sources s ON s.knowledge_key=k.key WHERE s.session_id=? AND (k.origin_hash=? OR EXISTS (SELECT 1 FROM json_each(k.superseded_hashes_json) WHERE value=?)) LIMIT 1`).get(item.sessionId,originHash,originHash);
  const key = origin?.key ?? 'lesson:' + hash(JSON.stringify([item.kind, text.toLowerCase(), scopes.length ? scopes : ['']])).slice(0, 32);
  // A modified checkpoint may have additional touched files. Associate those
  // with an existing lesson, without cloning it or undoing an explicit update.
  const existing = db.prepare('SELECT * FROM project_knowledge WHERE key=?').get(key);
  if (existing?.kind === item.kind && existing.status === 'active') {
    const merged = [...new Set([...parse(existing.files_json,[]),...files])].sort().slice(0,40);
    db.prepare('UPDATE project_knowledge SET files_json=?,search_text=? WHERE key=?')
      .run(JSON.stringify(merged),searchText(existing.text,existing.goal,merged),key);
  }
  const at = item.recordedAt || new Date().toISOString();
  // Exact duplicates share one durable knowledge row, not one row per session.
  // Never reactivate an explicitly invalidated or replaced lesson from a stale checkpoint.
  db.prepare(`INSERT OR IGNORE INTO project_knowledge
    (key,kind,text,goal,origin_hash,files_json,search_text,recorded_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(key, item.kind, text, goal, originHash, JSON.stringify(files), searchText(text,goal,files),at,at);
  addSource(db,key,item.sessionId);
};

export const storeTestEvidence = (db, record) => {
  const files = [...new Set(record.files ?? [])].sort();
  const next = { ...record, files };
  const key = hash(JSON.stringify([next.runner, next.command, files]));
  const row = db.prepare('SELECT * FROM project_test_evidence WHERE key=?').get(key);
  const last = parse(row?.latest_json, null);
  const prior = parse(row?.previous_json, null);
  const previous = last && last.status !== next.status ? last : prior;
  // One latest result and at most one opposite result per suite, irrespective
  // of how many unrelated suites have run since.
  db.prepare(`INSERT INTO project_test_evidence VALUES (?,?,?,?,1)
    ON CONFLICT(key) DO UPDATE SET latest_json=excluded.latest_json, previous_json=excluded.previous_json,
      search_text=excluded.search_text,run_count=run_count+1`)
    .run(key,JSON.stringify(next),previous ? JSON.stringify(previous) : null,
      searchText(next.command,files,next.evidence ?? [],previous?.evidence ?? []));
};

export const migrateProjectKnowledge = (db, root) => {
  const read = key => {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    if (!row) return [];
    const value = JSON.parse(row.value);
    if (!Array.isArray(value)) throw new Error('Invalid legacy project knowledge: ' + key);
    return value;
  };
  const lessons = read('checkpoint_lessons_v1');
  for (const item of Array.isArray(lessons) ? lessons : []) if (item?.text && item.kind) storeReportedLesson(db,item,root,{legacy:true});
  // Import retained snapshots as well, including sessions older than the old
  // learning horizon. Keep legacy blockers as historical, not current facts.
  for (const row of db.prepare('SELECT session_id,goal,snapshot_json,updated_at FROM sessions').iterate()) {
    const snapshot = parse(row.snapshot_json,{});
    for (const [kind, field] of [['reported_completed','completed'],['reported_decision','decisions'],['reported_blocker','blockers']]) {
      for (const text of Array.isArray(snapshot[field]) ? snapshot[field] : []) {
        storeReportedLesson(db,{kind,text,goal:row.goal,files:snapshot.touchedFiles,sessionId:row.session_id,recordedAt:row.updated_at},root,{legacy:true});
      }
    }
  }
  const tests = read('observed_test_history_v1');
  for (const item of Array.isArray(tests) ? tests.slice().reverse() : []) if (item && ['passed','failed'].includes(item.status)) storeTestEvidence(db,item);
  // Remove redundant JSON only after migration is successful (same transaction).
  db.prepare("DELETE FROM meta WHERE key IN ('checkpoint_lessons_v1','observed_test_history_v1')").run();
};

export const planKnowledgeChanges = (db, entries, root) => {
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length > 12) throw new Error('knowledge must contain at most 12 changes per checkpoint.');
  const seen = new Set();
  return entries.map(item => {
    const key = String(item?.key ?? '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9:_.\/-]{2,159}$/.test(key) || compact(key)!==key || seen.has(key)) throw new Error('Knowledge keys must be unique, stable component/problem identifiers.');
    seen.add(key);
    const old = db.prepare('SELECT * FROM project_knowledge WHERE key=?').get(key);
    if (old && old.revision !== item.expectedRevision) throw new Error(`Knowledge revision conflict for ${key}: expectedRevision=${old.revision} is required.`);
    if (!old && item.expectedRevision !== undefined) throw new Error(`Knowledge key not found: ${key}.`);
    const status = item.status ?? 'active';
    const evidence = compact(item.evidence);
    const text = compact(item.summary);
    if (!['active','invalidated'].includes(status) || !meaningful(evidence) || (status === 'active' && !meaningful(text))) throw new Error('Knowledge requires a meaningful summary and evidence; invalidation requires evidence.');
    if (status === 'invalidated' && !old) throw new Error('Cannot invalidate an unknown knowledge key.');
    const files = getFiles(item.files ?? parse(old?.files_json, []),root);
    return { key, old, status, evidence, text, files };
  });
};

export const applyKnowledgeChanges = (db, plans, root, sessionId, goal) => {
  const changed = [];
  for (const {key,old,status,evidence,text,files} of plans) {
    const at = new Date().toISOString();
    const effectiveText = status === 'invalidated' ? '' : text;
    const effectiveGoal = status === 'invalidated' ? '' : compact(goal);
    const fingerprints = status === 'active' ? fingerprint(root,files) : {};
    if (old && old.status === status && old.kind === 'reported_knowledge' && old.text === effectiveText
        && old.evidence === evidence && old.files_json === JSON.stringify(files)
        && old.fingerprints_json === JSON.stringify(fingerprints)) {
      addSource(db,key,sessionId);
      changed.push({key,revision:old.revision,status,unchanged:true});
      continue;
    }
    const revision = (old?.revision ?? 0) + 1;
    const superseded = [...new Set([...parse(old?.superseded_hashes_json,[]),
      ...(old?.text && old.text !== effectiveText ? ['reported_completed','reported_decision'].map(kind=>factHash(kind,old.text)) : [])])];
    db.prepare(`INSERT INTO project_knowledge
      (key,kind,text,goal,files_json,evidence,fingerprints_json,search_text,status,revision,recorded_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
      kind=excluded.kind,text=excluded.text,goal=excluded.goal,files_json=excluded.files_json,evidence=excluded.evidence,
      fingerprints_json=excluded.fingerprints_json,search_text=excluded.search_text,status=excluded.status,
      revision=excluded.revision,updated_at=excluded.updated_at`)
      .run(key,'reported_knowledge',effectiveText,effectiveGoal,JSON.stringify(files),evidence,JSON.stringify(fingerprints),
        searchText(key,effectiveText,effectiveGoal,files,evidence),status,revision,old?.recorded_at ?? at,at);
    db.prepare('UPDATE project_knowledge SET superseded_hashes_json=? WHERE key=?').run(JSON.stringify(superseded),key);
    addSource(db,key,sessionId);
    changed.push({key,revision,status});
  }
  return changed;
};

export const selectRelevantRows = (db, table, query, { activeOnly = false, relativeScope = '' } = {}) => {
  // Table names are fixed by callers; values are bound. Rank on distinct
  // meaningful terms before loading rows, so no chronological horizon.
  const words = [...query].slice(0, 24);
  if (!words.length) return [];
  const score = words.map(() => 'CASE WHEN instr(search_text, ?) > 0 THEN 1 ELSE 0 END').join(' + ');
  const conditions = activeOnly ? ["status='active'"] : [];
  const args = words.map(word => ' ' + word + ' ');
  if (relativeScope && table === 'project_knowledge') {
    conditions.push("EXISTS (SELECT 1 FROM json_each(files_json) WHERE value = ? OR substr(value,1,length(?)+1)=? || '/')");
    args.push(relativeScope,relativeScope,relativeScope);
  }
  return db.prepare(`SELECT *, (${score}) AS score FROM ${table}
    ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''} ORDER BY score DESC, ${table === 'project_knowledge' ? 'updated_at' : "json_extract(latest_json,'$.recordedAt')"} DESC
    LIMIT 250`).all(...args).filter(row => row.score >= Math.min(2,words.length));
};
