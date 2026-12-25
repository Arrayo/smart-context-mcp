import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importLegacy } from './migration.js';

export const now = () => new Date().toISOString();
export const json = (value) => JSON.stringify(value);
export const parse = (value, fallback = null) => value == null ? fallback : JSON.parse(value);
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, ticket TEXT, branch TEXT, goal TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_ticket ON tasks(ticket);
CREATE INDEX IF NOT EXISTS tasks_branch ON tasks(branch);
CREATE TABLE IF NOT EXISTS memory(id TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS aliases(alias TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES memory(id), details TEXT);
CREATE TABLE IF NOT EXISTS revisions(id TEXT NOT NULL REFERENCES memory(id), revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,revision));
CREATE TABLE IF NOT EXISTS evidence(id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id), body TEXT NOT NULL, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS evidence_task ON evidence(task_id,created);
CREATE TABLE IF NOT EXISTS client_bindings(client_key TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), head TEXT, branch TEXT);
CREATE TABLE IF NOT EXISTS activity(task_id TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, item TEXT NOT NULL, recorded TEXT NOT NULL, PRIMARY KEY(task_id,kind,item));
CREATE TABLE IF NOT EXISTS imports(source TEXT PRIMARY KEY, imported_at TEXT NOT NULL, details TEXT NOT NULL);
`;
export const openStore = (repo, scope = 'project', operation = db => db) => {
  if (scope === 'global' && !repo.globalEnabled) throw new Error('Global memory is disabled. Set DEVCTX_GLOBAL_MEMORY=true to opt in.');
  const file = scope === 'global' ? repo.globalFile : repo.stateFile;
  if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw new Error('Memory database must not be a symlink.');
  const legacyPaths=[repo.globalLegacy,...(repo.legacyRoots||repo.worktrees).map(root=>path.join(root,'.devctx','state.sqlite')),process.env.DEVCTX_STATE_DB_PATH].filter(Boolean).map(file=>path.resolve(file));
  if(legacyPaths.includes(path.resolve(file))) throw new Error('The new store must not overwrite a legacy database.');
  if(path.resolve(repo.globalFile)===path.resolve(repo.stateFile)) throw new Error('Global and project databases must be separate.');
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  if (!fs.existsSync(file)) {
    // Create with restricted permissions even before SQLite opens it.
    try { fs.closeSync(fs.openSync(file,'wx',0o600)); } catch(error) { if(error.code!=='EEXIST') throw error; }
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout='+(process.env.DEVCTX_HOOK==='1'?250:10000));
    const existingTables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name);
    if(existingTables.length&&(!existingTables.includes('meta')||!db.prepare("SELECT value FROM meta WHERE key='schema'").get()))throw new Error('Unknown database format; preserve the original.');
    db.exec('PRAGMA busy_timeout='+(process.env.DEVCTX_HOOK==='1'?250:10000)+'; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;');
    try {
      const before=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name);
      if(before.length && (!before.includes('meta')||!db.prepare("SELECT value FROM meta WHERE key='schema'").get())) throw new Error('Unknown database format; preserve the original.');
      db.exec(SCHEMA);
      if(!db.prepare('PRAGMA table_info(aliases)').all().some(column=>column.name==='details'))db.exec('ALTER TABLE aliases ADD COLUMN details TEXT');
      const version=db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value;
      if (version && version !== '1') throw new Error('Unsupported memory schema; preserve the database and upgrade the server.');
      db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema','1')").run();
      if(scope==='project'&&process.env.DEVCTX_CORE_DB_PATH) {
        const owner=repo.commonDir||repo.root;
        const previous=db.prepare("SELECT value FROM meta WHERE key='override_owner'").get()?.value;
        if(previous&&previous!==owner) throw new Error('Configured state DB belongs to a different repository.');
        db.prepare("INSERT OR IGNORE INTO meta VALUES ('override_owner',?)").run(owner);
      }
      importLegacy(db,repo,scope);
      const value=operation(db);
      db.exec('COMMIT');
      return value;
    } catch(error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
};
