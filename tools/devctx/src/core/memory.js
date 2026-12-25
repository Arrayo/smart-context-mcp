import { openStore, json, parse, now } from './database.js';
import { fingerprintFiles, safeRelative, digest } from './repository.js';
import { clean, normal, words, similarity, negated } from './text.js';
import { evidenceView } from './verification.js';

const rowBody = row => parse(row.body);
const canonical = (db,id) => db.prepare('SELECT id FROM aliases WHERE alias=?').get(id)?.id || id;
const getRow = (db,id) => db.prepare('SELECT * FROM memory WHERE id=?').get(canonical(db,id));
// Code identifiers, literals and casing can carry technical meaning. Only exact text deduplicates.
const contentIdentity = body => json([body.text,body.outcome,body.files || [],body.symbols||[]]);
const allRows = db => db.prepare('SELECT * FROM memory ORDER BY updated DESC,id').all();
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
const related = (rows,body,key) => rows.filter(row=>row.id!==key).map(row=>{
  const other=rowBody(row);
  const score=similarity(body.text,other.text);
  const sameSymbol=(body.symbols||[]).some(s=>(other.symbols||[]).includes(s));
  const sharedFile=(body.files||[]).some(f=>(other.files||[]).includes(f));
  // Similar descriptions of different repository-local files are not by
  // themselves evidence of a contradiction. A shared symbol can connect files.
  const disjoint=(body.files||[]).length&&(other.files||[]).length&&!sharedFile&&!sameSymbol;
  const contradiction=!disjoint&&(negated(body.text)!==negated(other.text) || (['worked','failed'].includes(body.outcome)&&['worked','failed'].includes(other.outcome)&&body.outcome!==other.outcome)) &&
    (score>=0.45 || (sameSymbol&&score>=0.2));
  return {key:row.id,revision:row.revision,score,possibleContradiction:contradiction,status:other.status,outcome:other.outcome,sharedFile,sameSymbol,disjoint:!!disjoint};
}).filter(hit=>!hit.disjoint&&(hit.score>=0.55 || hit.possibleContradiction || (hit.sameSymbol&&hit.score>=0.25)))
  .sort((a,b)=>Number(b.possibleContradiction)-Number(a.possibleContradiction)||b.score-a.score).slice(0,8);

// Safety checks must see active contradictory lessons even when the caller filters results.
const conflictsFor = (rows,body,key) => related(rows.filter(row=>rowBody(row).status==='active'),body,key).filter(hit=>hit.possibleContradiction);
const decorateRecall = (db,row,repo,scope,all) => {
  const entry=decorate(row,repo,scope);
  const conflicts=conflictsFor(all,rowBody(row),row.id);
  if(conflicts.length && entry.recommendation==='candidate') entry.recommendation='recheck';
  if(entry.evidenceId) {
    const proof=db.prepare('SELECT * FROM evidence WHERE id=?').get(entry.evidenceId);
    const evidence=proof?evidenceView(proof,repo):null;
    entry.linkedEvidence=evidence?{id:evidence.id,status:evidence.status,freshness:evidence.freshness,verification:evidence.verification}:{status:'missing'};
    if(entry.recommendation==='candidate'&&(!evidence||evidence.status!=='passed'||evidence.freshness!=='same_snapshot'))entry.recommendation='recheck';
  }
  return {...entry,...(conflicts.length?{possibleContradictions:conflicts}:{})};
};

// Exact-file edit warnings are independent of search pagination. Give known
// failures and explicit traps priority, then contradictions and stale notes.
// Stop evaluating once the small warning budget is filled.
export const fileWarnings = (db,repo,files,limit=2) => {
  const all=allRows(db);
  const matching=all.map(row=>({row,body:rowBody(row)})).filter(({body})=>
    body.status!=='deleted'&&files.some(file=>(body.files||[]).includes(file)));
  const known=({body})=>body.status==='invalidated'||body.outcome==='failed'?2:
    body.tags?.some(tag=>/^(pitfall|trap|gotcha|trampa)$/i.test(tag))?1:0;
  const selected=matching.filter(item=>known(item)>0).sort((a,b)=>known(b)-known(a)).slice(0,limit)
    .map(({row})=>decorateRecall(db,row,repo,'project',all));
  if(selected.length===limit)return selected;
  const stale=[];
  for(const item of matching) {
    if(known(item)>0)continue;
    const entry=decorateRecall(db,item.row,repo,'project',all);
    if(entry.possibleContradictions?.length)selected.push(entry);
    else if(entry.freshness==='needs_review'&&stale.length<limit)stale.push(entry);
    if(selected.length===limit)break;
  }
  return [...selected,...stale].slice(0,limit);
};

export const searchMemoryRows = (db,repo,scope,{query,files=[],symbols=[],status,outcome,offset=0,limit=8,includeLegacy=true}={}) => {
  const terms=words(query);
  const aliasTarget=query?db.prepare('SELECT id FROM aliases WHERE alias=?').get(query)?.id:null;
  const all=allRows(db);
  const rows=all.filter(row=>{
    const body=rowBody(row); return (status?body.status===status:body.status!=='deleted')&&(!outcome||body.outcome===outcome)&&(includeLegacy||!body.legacy);
  });
  const docTerms=rows.map(row=>words([row.id,rowBody(row).text,...(rowBody(row).tags||[]),...(rowBody(row).symbols||[]),...(rowBody(row).files||[])].join(' ')));
  const weights=new Map([...terms].map(word=>[word,1+Math.log((rows.length+1)/(docTerms.filter(set=>set.has(word)).length+1))]));
  const totalWeight=[...weights.values()].reduce((sum,w)=>sum+w,0);
  const ranked=rows.map((row,index)=>{
    const body=rowBody(row), doc=docTerms[index];
    const matched=[...terms].filter(word=>doc.has(word));
    const exactFile=files.some(file=>(body.files||[]).includes(file));
    const exactSymbol=symbols.some(symbol=>(body.symbols||[]).includes(symbol));
    const exactKey=query && (normal(row.id)===normal(query)||row.id===aliasTarget);
    const lexical=totalWeight?matched.reduce((sum,w)=>sum+weights.get(w),0)/totalWeight:0;
    const relevant=exactFile||exactSymbol||exactKey||(terms.size===1?matched.length===1:matched.length>=2&&lexical>=0.32);
    return {row,score:lexical+(exactFile?2:0)+(exactSymbol?3:0)+(exactKey?5:0),relevant};
  }).filter(hit=>hit.relevant).sort((a,b)=>b.score-a.score||b.row.updated.localeCompare(a.row.updated)||a.row.id.localeCompare(b.row.id));
  const entries=ranked.slice(offset,offset+limit).map(hit=>({...decorateRecall(db,hit.row,repo,scope,all),score:Number(hit.score.toFixed(3))}));
  return {entries,total:ranked.length,nextOffset:offset+limit<ranked.length?offset+limit:null,retrieval:'lexical + technical bilingual aliases + exact file/symbol; not embedding semantics'};
};
const checkRevision = (row,revision) => {
  if(row && row.revision!==revision) throw new Error('Revision conflict: expectedRevision='+row.revision+' for '+row.id+'. Read it before updating.');
  if(!row && revision!==undefined) throw new Error('Memory key does not exist.');
};
export const applyMemoryOperation = (db,repo,args,scope=args.scope||'project') => {
    const {action,key,expectedRevision,offset=0,limit=8}=args;
    if(action==='search') {
      if(!args.query?.trim()&&!args.files?.length&&!args.symbols?.length) throw new Error('Search requires query, files or symbols. Use list for inventory.');
      return {success:true,...searchMemoryRows(db,repo,scope,{...args,files:(args.files||[]).map(file=>safeRelative(repo.root,file))})};
    }
    if(action==='list') {
      const all=allRows(db);
      const rows=all.filter(row=>(!args.status||rowBody(row).status===args.status)&&(!args.outcome||rowBody(row).outcome===args.outcome));
      return {success:true,entries:rows.slice(offset,offset+limit).map(row=>decorateRecall(db,row,repo,scope,all)),total:rows.length,nextOffset:offset+limit<rows.length?offset+limit:null};
    }
    if(!key) throw new Error('A stable memory key is required.');
    const row=getRow(db,key);
    if(action==='get') {
      if(!row) return {success:false,error:'Memory key not found.'};
      const entry=decorateRecall(db,row,repo,scope,allRows(db));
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
        db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(row.id,row.revision,row.body);
        db.prepare('UPDATE memory SET body=?,revision=revision+1,updated=? WHERE id=?').run(json({...body,status:'invalidated',invalidationReason:clean(args.evidence)}),now(),row.id);
      }
      return {success:true,key:row.id,revision:row.revision+1,status:action==='delete'?'deleted':'invalidated',related:related(allRows(db),body,row.id)};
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
      if(!proof) throw new Error('Evidence ID not found in this repository.');
      if(body.outcome==='worked'&&parse(proof.body).status!=='passed')throw new Error('A worked lesson cannot cite a non-passing test as supporting evidence. Record the failed attempt or cite a passing run.');
      body.evidenceId=args.evidenceId;
    }
    if(row&&row.body===json(body)&&(expectedRevision===undefined||expectedRevision===row.revision)) return {success:true,key:row.id,revision:row.revision,unchanged:true};
    checkRevision(row,expectedRevision);
    const rows=allRows(db);
    if(!row) {
      const duplicate=rows.find(other=>rowBody(other).status!=='deleted'&&contentIdentity(rowBody(other))===contentIdentity(body));
      if(duplicate) {
        db.prepare('INSERT INTO aliases(alias,id,details) VALUES (?,?,?)').run(key,duplicate.id,json(body));
        return {success:true,key:duplicate.id,revision:duplicate.revision,duplicateOf:duplicate.id,unchanged:true,status:rowBody(duplicate).status};
      }
    }
    const warnings=related(rows,body,row?.id||key);
    const id=row?.id||key, revision=(row?.revision||0)+1, at=now();
    if(row) db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(id,row.revision,row.body);
    db.prepare('INSERT INTO memory VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=excluded.revision,updated=excluded.updated')
      .run(id,json(body),revision,row?.created||at,at);
    return {success:true,key:id,revision,possibleRelated:warnings, ...(warnings.some(w=>w.possibleContradiction)?{warning:'Possible contradiction: inspect and reconcile; neither entry is automatically discarded.'}:{})};
};
export const memoryOperation=(repo,args)=>openStore(repo,args.scope||'project',db=>applyMemoryOperation(db,repo,args));
