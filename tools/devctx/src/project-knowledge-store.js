import { sqliteRows } from './utils/sqlite-rows.js';
import { verificationFreshness } from './utils/test-evidence.js';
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
// Conservative inflection/aliases: don't conflate unrelated code identifiers.
const aliases = new Map(Object.entries({timers:'timer',specs:'spec',flaky:'intermittent',unstable:'intermittent',intermitente:'intermittent',temporizador:'timer',temporizadores:'timer',clocks:'timer',clock:'timer'}));
const normalizeTerm = word => aliases.get(word) ?? (/^[a-z]{5,}s$/.test(word) && !/(ss|us|is|ous)$/.test(word) ? word.slice(0,-1) : word);
export const terms = value => new Set(tokenize(String(value ?? '').normalize('NFD').replace(/\p{M}/gu,''))
  .filter(word => word.length >= 3 && !noise.has(word) && word !== 'wrong')
  .map(normalizeTerm));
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
export const knowledgeFreshness = (root, fingerprints, expectedFiles = Object.keys(fingerprints)) => {
  const files = Object.keys(fingerprints);
  if (!files.length) return 'unverified';
  const current = fingerprint(root, files);
  return !files.every(f => current[f] === fingerprints[f]) ? 'needs_review' : expectedFiles.every(f => f in fingerprints) ? 'unchanged_files' : 'unverified';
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

export const KNOWLEDGE_V11_SCHEMA = [
  "ALTER TABLE project_knowledge ADD COLUMN outcome TEXT NOT NULL DEFAULT 'unverified'",
  "ALTER TABLE project_knowledge ADD COLUMN invalidation_reason TEXT NOT NULL DEFAULT ''",
  `CREATE TABLE IF NOT EXISTS project_knowledge_revisions (
    knowledge_key TEXT NOT NULL REFERENCES project_knowledge(key) ON DELETE CASCADE,
    revision INTEGER NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY (knowledge_key, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS project_knowledge_aliases (
    alias_key TEXT PRIMARY KEY, canonical_key TEXT NOT NULL REFERENCES project_knowledge(key) ON DELETE CASCADE,
    original_json TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_knowledge_text ON project_knowledge(lower(text), files_json, outcome)',
];
const canonicalKey = (db,key) => db.prepare('SELECT canonical_key FROM project_knowledge_aliases WHERE alias_key=?').get(key)?.canonical_key ?? key;
const exactDuplicate = (db, text, files, outcome, key) => db.prepare(
  "SELECT * FROM project_knowledge WHERE lower(text)=lower(?) AND files_json=? AND (outcome=? OR status='invalidated') AND key<>? AND kind='reported_knowledge' ORDER BY status='invalidated' DESC, updated_at DESC LIMIT 1"
).get(text,JSON.stringify(files),outcome,key);
const rowSearchText = row => searchText(row.key,row.text,parse(row.files_json,[]));
export const migrateKnowledgeV11 = db => {
  for (const row of db.prepare('SELECT * FROM project_knowledge').all()) {
    // Older reports are not verified successes. Preserve explicit failure labels.
    const outcome = /^failed approach\s*:/i.test(row.text) || row.kind === 'reported_blocker' ? 'failed' : 'unverified';
    db.prepare('UPDATE project_knowledge SET outcome=?,search_text=? WHERE key=?').run(outcome,rowSearchText(row),row.key);
  }
  const canonicalByContent=new Map();
  for (const row of db.prepare("SELECT * FROM project_knowledge WHERE kind='reported_knowledge' AND text<>'' ORDER BY updated_at DESC,key").all()) {
    const identity=JSON.stringify([row.text.toLowerCase(),row.files_json,row.outcome,row.status]);
    const canonical=canonicalByContent.get(identity);
    if (!canonical) {canonicalByContent.set(identity,row.key);continue;}
    // Retain the newest record, preserve other provenance via aliases.
    db.prepare('INSERT OR IGNORE INTO project_knowledge_aliases VALUES (?,?,?)').run(row.key,canonical,JSON.stringify(row));
    db.prepare('UPDATE project_knowledge_aliases SET canonical_key=? WHERE canonical_key=?').run(canonical,row.key);
    db.prepare('INSERT OR IGNORE INTO project_knowledge_sources SELECT ?,session_id FROM project_knowledge_sources WHERE knowledge_key=?').run(canonical,row.key);
    db.prepare('DELETE FROM project_knowledge_sources WHERE knowledge_key=?').run(row.key);
    db.prepare('DELETE FROM project_knowledge WHERE key=?').run(row.key);
  }
};
export const describeKnowledge = (row, root) => {
  const files = parse(row.files_json,[]);
  const freshness = knowledgeFreshness(root,parse(row.fingerprints_json,{}),files);
  const outcome = row.outcome ?? (/^failed approach\s*:/i.test(row.text) || row.kind==='reported_blocker' ? 'failed' : 'unverified');
  const linkedTest=parse(row.test_verification_json,null);
  return {key:row.key,kind:row.kind,text:row.text,status:row.status,revision:row.revision,outcome,
    recommendation:row.status==='invalidated' || outcome==='failed' ? 'avoid' : freshness!=='unchanged_files' || outcome!=='worked' ? 'recheck' : 'candidate',
    freshness,verification:'agent_reported_history',files,evidence:row.evidence,
    ...(linkedTest ? {linkedTestEvidence:{id:linkedTest.id,status:linkedTest.status,recordedAt:linkedTest.recordedAt,counts:linkedTest.counts,cwd:linkedTest.cwd,
      association:'agent_linked_observed_test_not_proof_of_causation',freshness:freshness==='unchanged_files'?'associated_files_unchanged':'recheck'}} : {}),
    ...(row.invalidation_reason ? {invalidationReason:row.invalidation_reason} : {}),recordedAt:row.updated_at};
};
const possibleDuplicates = (db, key, text, files) => {
  const words = terms(text);
  if (words.size < 3) return [];
  return selectRelevantRows(db,'project_knowledge',words).filter(row => row.key !== key && row.kind==='reported_knowledge')
    .filter(row => {
      const otherFiles = parse(row.files_json,[]);
      if (files.length && otherFiles.length && !files.some(f=>otherFiles.includes(f))) return false;
      const other = terms(row.text);
      const overlap = [...words].filter(w=>other.has(w)).length;
      return overlap >= 3 && overlap / new Set([...words,...other]).size >= 0.6;
    }).slice(0,5).map(row=>({key:row.key,revision:row.revision,status:row.status,outcome:row.outcome}));
};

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
      return replacement ? (replacement.status==='active' && replacement.outcome!=='failed' ? [replacement.text] : []) : [text];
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
  const existingExplicit = db.prepare("SELECT key FROM project_knowledge WHERE kind='reported_knowledge' AND lower(text)=lower(?) AND files_json=? LIMIT 1").get(text,JSON.stringify(files));
  if (existingExplicit) { addSource(db,existingExplicit.key,item.sessionId); return; }
  const explicit = item.sessionId && db.prepare(`SELECT k.key FROM project_knowledge k
    JOIN project_knowledge_sources s ON s.knowledge_key=k.key WHERE s.session_id=? AND k.kind='reported_knowledge' AND k.text=? LIMIT 1`).get(item.sessionId,text);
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
      .run(JSON.stringify(merged),searchText(existing.key,existing.text,merged),key);
  }
  const at = item.recordedAt || new Date().toISOString();
  // Exact duplicates share one durable knowledge row, not one row per session.
  // Never reactivate an explicitly invalidated or replaced lesson from a stale checkpoint.
  db.prepare(`INSERT OR IGNORE INTO project_knowledge
    (key,kind,text,goal,origin_hash,files_json,search_text,recorded_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(key, item.kind, text, goal, originHash, JSON.stringify(files), searchText(key,text,files),at,at);
  addSource(db,key,item.sessionId);
};

export const storeTestEvidence = (db, record) => {
  const files = [...new Set(record.files ?? [])].sort();
  const next = { ...record, files };
  const key = hash(JSON.stringify([next.runner, next.command, files,...(next.cwd && next.cwd!=='.'?[next.cwd]:[]),...(['no_tests','completed_unverified'].includes(next.status)?['incomplete']:[])]));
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
  for (const row of sqliteRows(db,'SELECT session_id,goal,snapshot_json,updated_at FROM sessions')) {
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

const validateFiles = (files,root) => {
  if (files === undefined) return;
  for (const file of files) {
    if (!getFiles([file],root).length) throw new Error('Knowledge file is outside the project: '+file);
    // Check existing ancestors as well, including missing files under symlinks.
    let candidate = path.resolve(root,file);
    while (!fs.existsSync(candidate) && candidate !== path.dirname(candidate)) candidate = path.dirname(candidate);
    const relative = path.relative(fs.realpathSync(root),fs.realpathSync(candidate));
    if (relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) throw new Error('Knowledge file is outside the project: '+file);
  }
};
const isIdentical = ({old,status,outcome,evidence,text,files,fingerprints,linkedTest}) =>
  old?.kind==='reported_knowledge' && old.status===status && old.outcome===outcome && old.text===text
    && (status==='invalidated' ? old.invalidation_reason : old.evidence)===evidence
    && old.files_json===JSON.stringify(files) && old.fingerprints_json===JSON.stringify(fingerprints) && (old.test_verification_json??'null')===JSON.stringify(linkedTest??null);

export const planKnowledgeChanges = (db, entries, root) => {
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length > 12) throw new Error('knowledge must contain at most 12 changes per checkpoint.');
  const seen = new Set();
  return entries.map(item => {
    const requestedKey = String(item?.key ?? '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9:_.\/-]{2,159}$/.test(requestedKey) || compact(requestedKey)!==requestedKey) throw new Error('Knowledge keys must be unique, stable component/problem identifiers.');
    const key = canonicalKey(db,requestedKey);
    if (seen.has(key)) throw new Error('Duplicate canonical knowledge key: '+key);
    seen.add(key);
    const old = db.prepare('SELECT * FROM project_knowledge WHERE key=?').get(key);
    const status = item.status ?? 'active';
    const outcome = item.outcome ?? old?.outcome ?? 'unverified';
    const evidence = compact(item.evidence);
    const text = status==='invalidated' ? old?.text ?? '' : compact(item.summary);
    if (!['active','invalidated'].includes(status) || !['worked','failed','partial','unverified'].includes(outcome) || !meaningful(evidence) || (status === 'active' && !meaningful(text))) throw new Error('Knowledge requires a meaningful summary, outcome and evidence; invalidation requires evidence.');
    if (status === 'invalidated' && !old) throw new Error('Cannot invalidate an unknown knowledge key.');
    validateFiles(item.files,root);
    const files = getFiles(item.files ?? parse(old?.files_json, []),root);
    const fingerprints = status==='invalidated' ? parse(old?.fingerprints_json,{}) : fingerprint(root,files);
    let linkedTest=null;
    const previousLink=parse(old?.test_verification_json,null);
    if(status==='invalidated') linkedTest=previousLink;
    else if(item.testEvidenceId!==undefined){
      if(typeof item.testEvidenceId!=='string'||item.testEvidenceId.length>80||outcome!=='worked') throw new Error('testEvidenceId requires outcome worked and an observed passing test ID.');
      if(previousLink?.id===item.testEvidenceId) linkedTest=previousLink;
      else {
        const row=db.prepare(`SELECT latest_json FROM project_test_evidence WHERE json_extract(latest_json,'$.verification.id')=? LIMIT 1`).get(item.testEvidenceId);
        linkedTest=parse(row?.latest_json,null)?.verification;
      }
      if(!linkedTest||verificationFreshness(linkedTest,root)!=='verified_snapshot') throw new Error('Test evidence is missing, unpinned, failed or stale; run tests on the current Git snapshot.');
      if(files.length===0||!files.every(file=>linkedTest.cwd==='.'||file.startsWith(linkedTest.cwd+'/'))) throw new Error('Knowledge files are outside the observed test application scope.');
    } else if(old && old.text===text && old.outcome===outcome && old.evidence===evidence && old.files_json===JSON.stringify(files) && old.fingerprints_json===JSON.stringify(fingerprints)) linkedTest=previousLink;
    const plan = {key,requestedKey,old,status,outcome,evidence,text,files,fingerprints,linkedTest};
    if (old && old.revision !== item.expectedRevision && !(item.expectedRevision===undefined && isIdentical(plan))) throw new Error(`Knowledge revision conflict for ${key}: expectedRevision=${old.revision} is required.`);
    if (!old && item.expectedRevision !== undefined) throw new Error(`Knowledge key not found: ${key}.`);
    return plan;
  });
};

export const applyKnowledgeChanges = (db, plans, _root, sessionId) => {
  const changed = [];
  for (const plan of plans) {
    const {key,requestedKey,old,status,outcome,evidence,text,files,fingerprints,linkedTest} = plan;
    const at = new Date().toISOString();
    if (!old) {
      const duplicate = exactDuplicate(db,text,files,outcome,key);
      if (duplicate) {
        db.prepare('INSERT INTO project_knowledge_aliases VALUES (?,?,?)').run(key,duplicate.key,JSON.stringify({evidence,recordedAt:at}));
        addSource(db,duplicate.key,sessionId);
        changed.push({key:duplicate.key,requestedKey,duplicateOf:duplicate.key,revision:duplicate.revision,status:duplicate.status,outcome:duplicate.outcome,unchanged:true,
          warning:'Exact duplicate; canonical knowledge retained. Review its revision before changing it.'});
        continue;
      }
    }
    const duplicates = possibleDuplicates(db,key,text,files);
    const details = {...(requestedKey!==key ? {requestedKey} : {}),...(duplicates.length ? {possibleDuplicates:duplicates} : {})};
    if (isIdentical(plan)) {
      addSource(db,key,sessionId);
      changed.push({key,revision:old.revision,status,outcome,unchanged:true,...details});
      continue;
    }
    // A materially changed record keeps compact audit history, not time-expiring active facts.
    if (old) db.prepare('INSERT INTO project_knowledge_revisions VALUES (?,?,?)').run(key,old.revision,JSON.stringify(old));
    const revision = (old?.revision ?? 0) + 1;
    const superseded = [...new Set([...parse(old?.superseded_hashes_json,[]),
      ...(old?.text && old.text !== text ? ['reported_completed','reported_decision'].map(kind=>factHash(kind,old.text)) : [])])];
    db.prepare(`INSERT INTO project_knowledge
      (key,kind,text,goal,files_json,evidence,fingerprints_json,search_text,status,revision,recorded_at,updated_at,outcome,invalidation_reason,test_verification_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
      kind=excluded.kind,text=excluded.text,goal=excluded.goal,files_json=excluded.files_json,evidence=excluded.evidence,
      fingerprints_json=excluded.fingerprints_json,search_text=excluded.search_text,status=excluded.status,
      revision=excluded.revision,updated_at=excluded.updated_at,outcome=excluded.outcome,invalidation_reason=excluded.invalidation_reason,test_verification_json=excluded.test_verification_json`)
      .run(key,'reported_knowledge',text,'',JSON.stringify(files),status==='invalidated' ? old.evidence : evidence,JSON.stringify(fingerprints),
        searchText(key,text,files),status,revision,old?.recorded_at ?? at,at,outcome,status==='invalidated' ? evidence : '',JSON.stringify(linkedTest??null));
    db.prepare('UPDATE project_knowledge SET superseded_hashes_json=? WHERE key=?').run(JSON.stringify(superseded),key);
    db.prepare('DELETE FROM project_knowledge_revisions WHERE knowledge_key=? AND revision NOT IN (SELECT revision FROM project_knowledge_revisions WHERE knowledge_key=? ORDER BY revision DESC LIMIT 8)').run(key,key);
    addSource(db,key,sessionId);
    changed.push({key,revision,status,outcome,...details});
  }
  return changed;
};

export const readKnowledge = (db,root,{key,query,status,outcome,freshness,offset=0,limit=10}={}) => {
  const canonical = key ? canonicalKey(db,key) : null;
  if (!canonical && !query && !freshness) {
    const where = [], args = [];
    if(status) {where.push('status=?');args.push(status);}
    if(outcome) {where.push('outcome=?');args.push(outcome);}
    const filter=where.length?' WHERE '+where.join(' AND '):'';
    const total=db.prepare('SELECT count(*) AS total FROM project_knowledge'+filter).get(...args).total;
    const entries=db.prepare('SELECT * FROM project_knowledge'+filter+' ORDER BY updated_at DESC,key LIMIT ? OFFSET ?').all(...args,limit,offset).map(row=>describeKnowledge(row,root));
    return {success:true,entries,total,nextOffset:offset+limit<total?offset+limit:null};
  }
  let rows = canonical ? [db.prepare('SELECT * FROM project_knowledge WHERE key=?').get(canonical)].filter(Boolean)
    : query ? selectRelevantRows(db,'project_knowledge',terms(query))
    : db.prepare('SELECT * FROM project_knowledge ORDER BY updated_at DESC,key').all();
  rows = rows.filter(row=>(!status || row.status===status)&&(!outcome || row.outcome===outcome));
  if (freshness) rows = rows.filter(row=>knowledgeFreshness(root,parse(row.fingerprints_json,{}),parse(row.files_json,[]))===freshness);
  const entries = rows.slice(offset,offset+limit).map(row=>describeKnowledge(row,root));
  return {success:true,entries,total:rows.length,nextOffset:offset+limit<rows.length ? offset+limit : null,
    ...(query ? {searchLimit:250} : {}),
    ...(key && entries.length ? {history:db.prepare('SELECT snapshot_json FROM project_knowledge_revisions WHERE knowledge_key=? ORDER BY revision DESC').all(canonical).map(row=>describeKnowledge(parse(row.snapshot_json,{}),root)),
      aliases:db.prepare('SELECT alias_key FROM project_knowledge_aliases WHERE canonical_key=? ORDER BY alias_key LIMIT 25').all(canonical).map(row=>row.alias_key),
      ...(key!==canonical ? {aliasProvenance:parse(db.prepare('SELECT original_json FROM project_knowledge_aliases WHERE alias_key=?').get(key)?.original_json,null)} : {})} : {})};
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
