import { openStore, json, parse, now } from './database.js';
import { fingerprintFiles, safeRelative } from './repository.js';
import { clean, normal, words, negated, safeRequest, redactValue, reportRedaction } from './text.js';
import { evidenceView } from './verification.js';
import { searchMarkdown } from './markdown.js';
import { evidenceInRepo } from './shared-scope.js';
import { refreshMemoryLexical } from './memory-index.js';

const rowBody = row => redactValue(parse(row.body));
const canonical = (db,id) => db.prepare('SELECT id FROM aliases WHERE alias=?').get(id)?.id || id;
const getRow = (db,id) => db.prepare('SELECT * FROM memory WHERE id=?').get(canonical(db,id));
// Preserve case and code syntax. Only identical text or a plain prose final period may deduplicate.
// SQLite filters file/symbol candidates before decoding or tokenizing JSON.
// Keep the original body as the single source of truth (including old databases).
const hasAnchor=field=>`id IN (SELECT id FROM memory_anchors WHERE kind='${field}' AND value IN (SELECT value FROM json_each(?)))`;
const anyAnchor=`(${hasAnchor('files')} OR ${hasAnchor('symbols')})`;
const selectRows=(db,where='1',params=[])=>db.prepare('SELECT * FROM memory WHERE '+where+' ORDER BY updated DESC,id').all(...params);
const bodyFilter=({status,outcome,includeLegacy=true,includeDeleted=false}={})=>{
  const clauses=[],params=[];
  if(status){clauses.push("json_extract(body,'$.status')=?");params.push(status);}
  else if(!includeDeleted)clauses.push("COALESCE(json_extract(body,'$.status'),'')<>'deleted'");
  if(outcome){clauses.push("json_extract(body,'$.outcome')=?");params.push(outcome);}
  if(!includeLegacy)clauses.push("COALESCE(json_extract(body,'$.legacy'),0)=0");
  return {where:clauses.join(' AND ')||'1',params};
};
const relatedRows=(db,body,key,activeOnly=false)=>{
  const clauses=['id<>?'],params=[key];
  if(activeOnly)clauses.push("json_extract(body,'$.status')='active'");
  if(body.files?.length){
    clauses.push("(id IN (SELECT id FROM memory_anchors WHERE kind='unscoped' AND value='') OR "+anyAnchor+")");
    params.push(json(body.files),json(body.symbols||[]));
  }
  return selectRows(db,clauses.join(' AND '),params);
};
const proseVariant=text=>/^[\p{L}\p{N}][\p{L}\p{N} ,'’-]*[\p{L}\p{N}]\.?$/u.test(text)&&text.includes(' ')?(text.endsWith('.')?text.slice(0,-1):text+'.'):text;
const exactDuplicate=(db,body)=>db.prepare(`
  SELECT * FROM memory
  WHERE COALESCE(json_extract(body,'$.status'),'')<>'deleted'
    AND substr(json_extract(body,'$.text'),1,128) IN (substr(?,1,128),substr(?,1,128))
    AND json_extract(body,'$.text') IN (?,?) AND json_extract(body,'$.outcome')=?
    AND COALESCE(json_extract(body,'$.files'),'[]')=?
    AND COALESCE(json_extract(body,'$.symbols'),'[]')=?
  ORDER BY updated DESC,id LIMIT 1
`).get(body.text,proseVariant(body.text),body.text,proseVariant(body.text),body.outcome,json(body.files||[]),json(body.symbols||[]));
const decorate = (row,repo,scope) => {
  const body=rowBody(row), files=body.files || [];
  const captured=body.fingerprints || {};
  const actual=scope==='project'?fingerprintFiles(repo.root,files):{};
  const freshness=Object.keys(captured).some(file=>captured[file]!==actual[file])?'needs_review':
    files.length && files.every(file=>captured[file] && actual[file]===captured[file])?'unchanged_files':'unverified';
  const recommendation=body.status==='deleted'?'deleted':body.status==='invalidated'||body.outcome==='failed'?'avoid':body.outcome==='worked'&&freshness==='unchanged_files'?'candidate':'recheck';
  // Hashes are internal; the agent only needs their freshness.
  const {fingerprints: _fingerprints,...visible}=body;
  return {key:row.id,revision:row.revision,scope,createdAt:row.created,updatedAt:row.updated,...visible,freshness,recommendation,verification:'agent_reported_history'};
};
const related = (db,body,key,activeOnly=false) => {
  const left=words(body.text),negative=negated(body.text);
  return relatedRows(db,body,key,activeOnly).map(row=>{
    const other=rowBody(row),right=words(other.text);
    const common=[...left].filter(word=>right.has(word)).length;
    const score=common/Math.max(1,left.size+right.size-common);
    const sameSymbol=(body.symbols||[]).some(s=>(other.symbols||[]).includes(s));
    const sharedFile=(body.files||[]).some(f=>(other.files||[]).includes(f));
    const opposingOutcome=['worked','failed'].includes(body.outcome)&&['worked','failed'].includes(other.outcome)&&body.outcome!==other.outcome;
    const polarity=new Set(['no','not','never','nunca','cannot','cant','sin','without','unsupported','unavailable','doesn','isn','failed','failure']);
    const substantive=set=>[...set].filter(word=>!polarity.has(word));
    const a=substantive(left), b=substantive(right), overlap=a.filter(word=>b.includes(word)).length;
    const agreement=overlap/Math.max(1,new Set([...a,...b]).size);
    const contradiction=overlap>0&&((negative!==negated(other.text)&&agreement>=0.75)||(opposingOutcome&&agreement===1));
    return {key:row.id,revision:row.revision,score,possibleContradiction:contradiction,status:other.status,outcome:other.outcome,sharedFile,sameSymbol,disjoint:false};
  }).filter(hit=>hit.score>=0.55 || hit.possibleContradiction || (hit.sameSymbol&&hit.score>=0.25))
    .sort((a,b)=>Number(b.possibleContradiction)-Number(a.possibleContradiction)||b.score-a.score).slice(0,8);
};
// Safety checks must see active contradictory lessons even when the caller filters results.
const conflictsFor = (db,body,key) => related(db,body,key,true).filter(hit=>hit.possibleContradiction);
const decorateRecall = (db,row,repo,scope) => {
  const entry=decorate(row,repo,scope);
  const conflicts=conflictsFor(db,rowBody(row),row.id);
  if(conflicts.length && entry.recommendation==='candidate') entry.recommendation='recheck';
  if(entry.evidenceId) {
    const proof=db.prepare('SELECT * FROM evidence WHERE id=?').get(entry.evidenceId);
    const evidence=proof&&evidenceInRepo(db,repo,parse(proof.body))?evidenceView(proof,repo):null;
    entry.linkedEvidence=evidence?{id:evidence.id,status:evidence.status,freshness:evidence.freshness,verification:evidence.verification}:{status:'missing'};
    if(entry.recommendation==='candidate'&&(!evidence||evidence.status!=='passed'||evidence.freshness!=='same_snapshot'))entry.recommendation='recheck';
  }
  return {...entry,...(conflicts.length?{possibleContradictions:conflicts}:{})};
};

// Exact-file edit warnings are independent of search pagination. Give known
// failures and explicit traps priority, then contradictions and stale notes.
// Stop evaluating once the small warning budget is filled.
export const contextWarnings = (db,repo,files=[],symbols=[],limit=2) => {
  if(!files.length&&!symbols.length)return [];
  const matching=selectRows(db,"COALESCE(json_extract(body,'$.status'),'')<>'deleted' AND "+anyAnchor,[json(files),json(symbols)]).map(row=>({row,body:rowBody(row)}));
  const known=({body})=>body.status==='invalidated'||body.outcome==='failed'?2:
    body.tags?.some(tag=>/^(pitfall|trap|gotcha|trampa)$/i.test(tag))?1:0;
  const selected=matching.filter(item=>known(item)>0).sort((a,b)=>known(b)-known(a)).slice(0,limit)
    .map(({row})=>decorateRecall(db,row,repo,'project'));
  if(selected.length===limit)return selected;
  const stale=[];
  for(const item of matching) {
    if(known(item)>0)continue;
    const entry=decorateRecall(db,item.row,repo,'project');
    if(entry.possibleContradictions?.length)selected.push(entry);
    else if((entry.freshness==='needs_review'||(entry.linkedEvidence&&(entry.linkedEvidence.status!=='passed'||entry.linkedEvidence.freshness!=='same_snapshot')))&&stale.length<limit)stale.push(entry);
    if(selected.length===limit)break;
  }
  return [...selected,...stale].slice(0,limit);
};
export const fileWarnings=(db,repo,files,limit=2)=>contextWarnings(db,repo,files,[],limit);

// Full-corpus text recall uses the persisted, rebuildable normalized term
// index. Rank IDs instead of parsing thousands of complete lesson bodies.
const lexicalSearch=(db,query,terms,aliasTarget,filter)=>{
  refreshMemoryLexical(db);
  const total=db.prepare('SELECT count(*) AS total FROM memory WHERE '+filter.where).get(...filter.params).total;
  const hits=new Map(),frequencies=new Map();
  const termsJson=json([...terms]);
  if(terms.size){
    const frequenciesRows=db.prepare(`SELECT memory_lexical.value AS term,count(*) AS frequency FROM memory_lexical
      JOIN memory USING(id) WHERE kind='term' AND value IN (SELECT value FROM json_each(?)) AND `+filter.where+' GROUP BY memory_lexical.value')
      .all(termsJson,...filter.params);
    for(const row of frequenciesRows)frequencies.set(row.term,row.frequency);
  }
  const weights=new Map([...terms].map(word=>[word,1+Math.log((total+1)/((frequencies.get(word)||0)+1))]));
  const totalWeight=[...weights.values()].reduce((sum,w)=>sum+w,0);
  if(terms.size){
    // Aggregate weights in SQLite; don't transport thousands of matches to JS
    // when common words occur in the entire repository.
    const weighted=db.prepare(`SELECT memory.id,memory.updated,SUM(CAST(weight.value AS REAL)) AS weighted
      FROM json_each(?) AS weight CROSS JOIN memory_lexical ON memory_lexical.kind='term' AND memory_lexical.value=weight.key
      CROSS JOIN memory ON memory.id=memory_lexical.id WHERE `+filter.where+
      ' GROUP BY memory.id,memory.updated HAVING count(*)>=? AND SUM(CAST(weight.value AS REAL))>=?')
      .all(json(Object.fromEntries(weights)),...filter.params,terms.size===1?1:2,terms.size===1?0:totalWeight*0.32);
    for(const row of weighted)hits.set(row.id,{id:row.id,updated:row.updated,score:row.weighted/totalWeight});
  }
  for(const row of db.prepare(`SELECT id,updated FROM memory WHERE `+filter.where+` AND
    (id=? OR id IN (SELECT id FROM memory_lexical WHERE kind='key' AND value=?))`).all(...filter.params,aliasTarget,normal(query))){
    const matched=terms.size?db.prepare("SELECT value FROM memory_lexical WHERE id=? AND kind='term' AND value IN (SELECT value FROM json_each(?))").all(row.id,termsJson):[];
    const lexical=totalWeight?matched.reduce((sum,match)=>sum+weights.get(match.value),0)/totalWeight:0;
    hits.set(row.id,{id:row.id,updated:row.updated,score:lexical+5});
  }
  return [...hits.values()].sort((a,b)=>b.score-a.score||b.updated.localeCompare(a.updated)||a.id.localeCompare(b.id));
};

export const searchMemoryRows = (db,repo,scope,{query,files=[],symbols=[],status,outcome,offset=0,limit=8,includeLegacy=true,markdown=null}={}) => {
  const combine=(hits,render,retrieval)=>{
    const merged=[...hits.map(hit=>({hit,score:hit.score,markdown:false})),
      ...(markdown?.entries||[]).map(entry=>({hit:entry,score:entry.score,markdown:true}))];
    merged.sort((a,b)=>b.score-a.score||Number(a.markdown)-Number(b.markdown));
    const entries=merged.slice(offset,offset+limit).map(item=>item.markdown?item.hit:render(item.hit));
    return {entries,total:merged.length,nextOffset:offset+limit<merged.length?offset+limit:null,retrieval,
      ...(markdown?{markdown:markdown.report}: {})};
  };
  const terms=words(query);
  const aliasTarget=query?(db.prepare('SELECT id FROM aliases WHERE alias=?').get(query)?.id??null):null;
  const filter=bodyFilter({status,outcome,includeLegacy});
  // Exact context is a much stronger signal than overlapping prose. When
  // anchors match, search inside that context; fall back to lexical recall
  // only when none match. An explicitly requested stable key still wins.
  const scoped=files.length||symbols.length;
  const anchorRows=scoped?selectRows(db,filter.where+' AND ('+anyAnchor+' OR id=? OR id=?)',
    [...filter.params,json(files),json(symbols),query||null,aliasTarget]):[];
  const anchored=anchorRows.length>0;
  if(!anchored){
    if(!query)return combine([],()=>null,'no exact memory file/symbol matches');
    const ranked=lexicalSearch(db,query,terms,aliasTarget,filter);
    return combine(ranked,hit=>({...decorateRecall(db,getRow(db,hit.id),repo,scope),score:Number(hit.score.toFixed(3))}),
      scoped?'no exact context match; lexical fallback (technical bilingual aliases, not embedding semantics)':'lexical + technical bilingual aliases + exact file/symbol; not embedding semantics');
  }
  const docs=anchorRows.map(row=>{
    const body=rowBody(row);
    return {row,body,terms:terms.size?words([row.id,body.text,...(body.tags||[]),...(body.symbols||[]),...(body.files||[])].join(' ')):null};
  });
  const weights=new Map([...terms].map(word=>[word,1+Math.log((docs.length+1)/(docs.filter(doc=>doc.terms.has(word)).length+1))]));
  const totalWeight=[...weights.values()].reduce((sum,w)=>sum+w,0);
  const ranked=docs.map(({row,body,terms:doc})=>{
    const matched=[...terms].filter(word=>doc.has(word));
    const exactFile=files.some(file=>(body.files||[]).includes(file));
    const exactSymbol=symbols.some(symbol=>(body.symbols||[]).includes(symbol));
    const exactKey=query && (normal(row.id)===normal(query)||row.id===aliasTarget);
    const lexical=totalWeight?matched.reduce((sum,w)=>sum+weights.get(w),0)/totalWeight:0;
    const relevant=exactFile||exactSymbol||exactKey||(terms.size===1?matched.length===1:matched.length>=2&&lexical>=0.32);
    return {row,score:lexical+(exactFile?2:0)+(exactSymbol?3:0)+(exactKey?5:0),relevant};
  }).filter(hit=>hit.relevant).sort((a,b)=>b.score-a.score||b.row.updated.localeCompare(a.row.updated)||a.row.id.localeCompare(b.row.id));
  return combine(ranked,hit=>({...decorateRecall(db,hit.row,repo,scope),score:Number(hit.score.toFixed(3))}),
    'exact file/symbol/key context first; lexical ranking within matching context');
};
const checkRevision = (row,revision) => {
  if(row && row.revision!==revision) throw new Error('Revision conflict: expectedRevision='+row.revision+' for '+row.id+'. Read it before updating.');
  if(!row && revision!==undefined) throw new Error('Memory key does not exist.');
};
export const applyMemoryOperation = (db,repo,args,scope=args.scope||'project',markdown=null) => {
    args=safeRequest(args);
    const {action,key,expectedRevision,offset=0,limit=8}=args;
    if(action==='search') {
      if(!args.query?.trim()&&!args.files?.length&&!args.symbols?.length) throw new Error('Search requires query, files or symbols. Use list for inventory.');
      return {success:true,...searchMemoryRows(db,repo,scope,{...args,markdown,files:(args.files||[]).map(file=>safeRelative(repo.root,file))})};
    }
    if(action==='list') {
      // Inventory intentionally includes tombstones unless status is supplied.
      const filter=bodyFilter({...args,includeDeleted:true});
      const total=db.prepare('SELECT count(*) AS total FROM memory WHERE '+filter.where).get(...filter.params).total;
      const rows=db.prepare('SELECT * FROM memory WHERE '+filter.where+' ORDER BY updated DESC,id LIMIT ? OFFSET ?').all(...filter.params,limit,offset);
      return {success:true,entries:rows.map(row=>decorateRecall(db,row,repo,scope)),total,nextOffset:offset+limit<total?offset+limit:null};
    }
    if(key?.startsWith('markdown:'))throw new Error('Markdown results are read-only source excerpts. Edit the source file with your normal editor, then search again.');
    if(!key) throw new Error('A stable memory key is required.');
    const row=getRow(db,key);
    if(action==='get') {
      if(!row) return {success:false,error:'Memory key not found.'};
      const entry=decorateRecall(db,row,repo,scope);
      const conflicts=entry.possibleContradictions||[];
      const count=db.prepare('SELECT count(*) AS total FROM revisions WHERE id=?').get(row.id).total;
      return {success:true,entry,possibleContradictions:conflicts,aliases:db.prepare('SELECT alias FROM aliases WHERE id=?').all(row.id).map(a=>a.alias),aliasDetails:parse(db.prepare('SELECT details FROM aliases WHERE alias=?').get(key)?.details),
        history:db.prepare('SELECT revision,body FROM revisions WHERE id=? ORDER BY revision DESC LIMIT ? OFFSET ?').all(row.id,limit,offset).map(r=>({revision:r.revision,...parse(r.body)})),
        historyTotal:count,nextOffset:offset+limit<count?offset+limit:null};
    }
    if(action==='invalidate'||action==='delete') {
      if(!row) throw new Error('Memory key not found.');
      checkRevision(row,expectedRevision);
      if(!args.evidence?.trim()) throw new Error('Supply the reason for invalidation or deletion.');
      const body=rowBody(row);
      // A deletion tombstone retains the key/reason, not the deleted content.
      if(action==='delete') {
        db.prepare('DELETE FROM revisions WHERE id=?').run(row.id);
        db.prepare('UPDATE aliases SET details=NULL WHERE id=?').run(row.id);
        db.prepare('UPDATE memory SET body=?,revision=revision+1,updated=? WHERE id=?').run(json({text:'',status:'deleted',outcome:'unverified',evidence:clean(args.evidence),files:[],fingerprints:{}}),now(),row.id);
      } else {
        db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(row.id,row.revision,json(rowBody(row)));
        db.prepare('UPDATE memory SET body=?,revision=revision+1,updated=? WHERE id=?').run(json({...body,status:'invalidated',invalidationReason:clean(args.evidence)}),now(),row.id);
      }
      return {success:true,key:row.id,revision:row.revision+1,status:action==='delete'?'deleted':'invalidated',related:related(db,body,row.id)};
    }
    if(action!=='save') throw new Error('Unsupported memory action.');
    if(!args.text?.trim()||!args.evidence?.trim()) throw new Error('Text and specific evidence are required for durable memory.');
    if(scope==='global'&&args.files?.length) throw new Error('Global memory cannot have repository-specific file references.');
    const files=[...new Set((args.files||[]).map(file=>safeRelative(repo.root,file)))].sort();
    const symbols=[...new Set(args.symbols||[])].sort();
    const tags=[...new Set((args.tags||[]).map(clean))].sort();
    const body={text:clean(args.text),outcome:args.outcome||'unverified',status:'active',evidence:clean(args.evidence),files,symbols,tags,fingerprints:fingerprintFiles(repo.root,files)};
    if(args.evidenceId) {
      if(scope==='global') throw new Error('Attach project evidence to project memory only.');
      const proof=db.prepare('SELECT body FROM evidence WHERE id=?').get(args.evidenceId);
      if(!proof||!evidenceInRepo(db,repo,parse(proof.body))) throw new Error('Evidence ID not found in this repository.');
      if(body.outcome==='worked'&&parse(proof.body).status!=='passed')throw new Error('A worked lesson cannot cite a non-passing test as supporting evidence. Record the failed attempt or cite a passing run.');
      body.evidenceId=args.evidenceId;
    }
    if(row&&row.body===json(body)&&(expectedRevision===undefined||expectedRevision===row.revision)) return {success:true,key:row.id,revision:row.revision,unchanged:true};
    checkRevision(row,expectedRevision);
    if(!row) {
      const duplicate=body.text.includes('[REDACTED]')?null:exactDuplicate(db,body);
      if(duplicate) {
        db.prepare('INSERT INTO aliases(alias,id,details) VALUES (?,?,?)').run(key,duplicate.id,json(body));
        return {success:true,key:duplicate.id,revision:duplicate.revision,duplicateOf:duplicate.id,unchanged:true,status:rowBody(duplicate).status};
      }
    }
    const warnings=related(db,body,row?.id||key);
    const id=row?.id||key, revision=(row?.revision||0)+1, at=now();
    if(row) db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(id,row.revision,json(rowBody(row)));
    db.prepare('INSERT INTO memory VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=excluded.revision,updated=excluded.updated')
      .run(id,json(body),revision,row?.created||at,at);
    return {success:true,key:id,revision,possibleRelated:warnings, ...(warnings.some(w=>w.possibleContradiction)?{warning:'Possible contradiction: inspect and reconcile; neither entry is automatically discarded.'}:{})};
};
export const memoryOperation=(repo,args)=>{
  const sanitized=safeRequest(args);
  const markdown=sanitized.action==='search'?searchMarkdown(repo,sanitized):null;
  return reportRedaction(openStore(repo,sanitized.scope||'project',db=>applyMemoryOperation(db,repo,sanitized,sanitized.scope||'project',markdown)),json(sanitized)!==json(args));
};
