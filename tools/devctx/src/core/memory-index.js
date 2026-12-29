import { normal, words, redactValue } from './text.js';

// Derived, transactional anchor index. The memory JSON remains authoritative.
// SQL-only triggers also work for older clients and direct SQLite writes; no
// custom function, in-process cache, background task or new schema version.
const entries=(source)=>`
  INSERT OR IGNORE INTO memory_anchors(kind,value,id)
    SELECT DISTINCT 'files',value,${source}.id FROM json_each(${source}.body,'$.files') WHERE type='text';
  INSERT OR IGNORE INTO memory_anchors(kind,value,id)
    SELECT DISTINCT 'symbols',value,${source}.id FROM json_each(${source}.body,'$.symbols') WHERE type='text';
  INSERT OR IGNORE INTO memory_anchors(kind,value,id)
    SELECT 'unscoped','',${source}.id WHERE COALESCE(json_array_length(${source}.body,'$.files'),0)=0;
`;
export const initializeMemoryIndex=db=>{
  const lexicalExisted=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(db.tableName?.('memory_lexical')||'memory_lexical');
  const existed=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(db.tableName?.('memory_anchors')||'memory_anchors');
  db.exec(`
    CREATE INDEX IF NOT EXISTS memory_exact_prefix
      ON memory(substr(json_extract(body,'$.text'),1,128),json_extract(body,'$.outcome'));
    CREATE TABLE IF NOT EXISTS memory_anchors(
      kind TEXT NOT NULL,value TEXT NOT NULL,id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
      PRIMARY KEY(kind,value,id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS memory_anchors_id ON memory_anchors(id);
    CREATE TABLE IF NOT EXISTS memory_lexical(
      kind TEXT NOT NULL,value TEXT NOT NULL,id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
      PRIMARY KEY(kind,value,id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS memory_lexical_id ON memory_lexical(id);
    CREATE TABLE IF NOT EXISTS memory_lexical_dirty(id TEXT PRIMARY KEY REFERENCES memory(id) ON DELETE CASCADE);
    CREATE TRIGGER IF NOT EXISTS memory_lexical_insert AFTER INSERT ON memory BEGIN
      DELETE FROM memory_lexical WHERE id=NEW.id;
      DELETE FROM memory_lexical_dirty WHERE id=NEW.id;
      INSERT INTO memory_lexical_dirty VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_lexical_update AFTER UPDATE OF body ON memory WHEN OLD.body<>NEW.body BEGIN
      DELETE FROM memory_lexical WHERE id=OLD.id;
      DELETE FROM memory_lexical_dirty WHERE id=NEW.id;
      INSERT INTO memory_lexical_dirty VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_lexical_delete AFTER DELETE ON memory BEGIN
      DELETE FROM memory_lexical WHERE id=OLD.id;
      DELETE FROM memory_lexical_dirty WHERE id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_anchor_insert AFTER INSERT ON memory BEGIN
      DELETE FROM memory_anchors WHERE id=NEW.id;
      ${entries('NEW')}
    END;
    CREATE TRIGGER IF NOT EXISTS memory_anchor_update AFTER UPDATE OF body ON memory WHEN OLD.body<>NEW.body BEGIN
      DELETE FROM memory_anchors WHERE id=OLD.id;
      ${entries('NEW')}
    END;
    CREATE TRIGGER IF NOT EXISTS memory_anchor_delete AFTER DELETE ON memory BEGIN
      DELETE FROM memory_anchors WHERE id=OLD.id;
    END;
  `);
  if(!lexicalExisted||!db.prepare("SELECT 1 FROM meta WHERE key='memory_lexical_index_v2'").get()) {
    db.exec("DELETE FROM memory_lexical; INSERT OR IGNORE INTO memory_lexical_dirty SELECT id FROM memory; INSERT OR REPLACE INTO meta VALUES ('memory_lexical_index_v2','1');");
  }
  if(!existed||!db.prepare("SELECT 1 FROM meta WHERE key='memory_anchor_index_v1'").get()){
    db.exec(`
      DELETE FROM memory_anchors;
      INSERT OR IGNORE INTO memory_anchors SELECT 'files',anchor.value,memory.id FROM memory,json_each(memory.body,'$.files') AS anchor WHERE anchor.type='text';
      INSERT OR IGNORE INTO memory_anchors SELECT 'symbols',anchor.value,memory.id FROM memory,json_each(memory.body,'$.symbols') AS anchor WHERE anchor.type='text';
      INSERT OR IGNORE INTO memory_anchors SELECT 'unscoped','',id FROM memory WHERE COALESCE(json_array_length(body,'$.files'),0)=0;
      INSERT OR REPLACE INTO meta VALUES ('memory_anchor_index_v1','1');
    `);
  }
};

// Normalize only new/changed lessons, lazily on a lexical query. An old
// writer's SQL triggers mark changes dirty too. Reindexing is atomic with
// the read transaction; exact-anchor operations need not rebuild it.
export const refreshMemoryLexical=db=>{
  const pending=db.prepare('SELECT memory.id,memory.body FROM memory_lexical_dirty JOIN memory USING(id)').all();
  if(!pending.length)return;
  const insert=db.prepare('INSERT OR IGNORE INTO memory_lexical VALUES(?,?,?)');
  const remove=db.prepare('DELETE FROM memory_lexical_dirty WHERE id=?');
  for(const row of pending){
    const body=redactValue(JSON.parse(row.body));
    insert.run('key',normal(redactValue(row.id)),row.id);
    if(body.status!=='deleted')for(const term of words([redactValue(row.id),body.text,...(body.tags||[]),...(body.symbols||[]),...(body.files||[])].join(' ')))insert.run('term',term,row.id);
    else for(const term of words(redactValue(row.id)))insert.run('term',term,row.id);
    remove.run(row.id);
  }
};
