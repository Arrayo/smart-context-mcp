import fs from 'node:fs';
import path from 'node:path';
import { digest, git } from './repository.js';
import { redactValue, words, normal } from './text.js';

const MAX_FILES=500,MAX_BYTES=8*1024*1024,MAX_FILE=256*1024,MAX_DIRS=1500,MAX_DEPTH=12,MAX_ENTRIES=20000;
const skippedDirs=new Set(['.git','node_modules','.devctx','.ssh','.gnupg']);
const config=(repo,scope)=>{
  if(scope!=='project')return {roots:[],warnings:[]};
  const warnings=[],roots=[];
  if(process.env.DEVCTX_MARKDOWN_DIRS){
    try{
      const value=JSON.parse(process.env.DEVCTX_MARKDOWN_DIRS);
      if(!Array.isArray(value)||value.some(dir=>typeof dir!=='string'||!path.isAbsolute(dir)))throw new Error();
      roots.push(...value);
    }catch{warnings.push('DEVCTX_MARKDOWN_DIRS must be a JSON array of absolute folder paths.');}
  }
  if(repo.commonDir)try{
    for(const entry of git(repo.root,['config','--local','--get-all','devctx.markdownDirectory']).split('\n').map(s=>s.trim()).filter(Boolean)){
      if(path.isAbsolute(entry))roots.push(entry);
      else warnings.push('Ignored relative devctx.markdownDirectory; use an absolute path.');
    }
  }catch{ /* no configured roots */ }
  return {roots:[...new Set(roots.map(dir=>path.resolve(dir)))],warnings};
};
const chunks=text=>{
  const lines=text.split(/\r?\n/),result=[];
  let start=0,part=[],length=0;
  const flush=()=>{if(part.length&&part.some(line=>line.trim()))result.push({lineStart:start+1,lineEnd:start+part.length,text:part.join('\n')});part=[];length=0;};
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(part.length&&(/^#{1,6}\s/.test(line)||length+line.length>1800))flush();
    if(!part.length)start=i;
    // Keep an explicit note if an individual line was too long.
    const value=line.length>1800?line.slice(0,1800)+'… [line excerpt]':line;
    part.push(value);length+=value.length+1;
    if(!line.trim()&&length>=500)flush();
  }
  flush();return result;
};
const exactToken=(text,symbol)=>text.includes(symbol)&&text.split(/[^\p{L}\p{N}_.$/-]+/u).includes(symbol);
const candidate=(file,raw,query,files,symbols)=>{
  // Redact before scoring/tokenizing so secrets cannot act as search keys.
  const text=redactValue(raw),safePath=redactValue(file),terms=new Set([...words(query)].filter(term=>term!=='redact'&&term!=='redacted')),matches=[];
  for(const section of chunks(text)){
    const tokens=words(path.basename(safePath)+' '+section.text);
    const overlap=[...terms].filter(term=>tokens.has(term)).length;
    const lexical=terms.size?overlap/terms.size:0;
    const exactFile=files.some(name=>exactToken(section.text,name));
    const exactSymbol=symbols.some(name=>exactToken(section.text,name));
    const keyMatch=query&&normal(path.basename(safePath,path.extname(safePath)))===normal(query);
    if(!(exactFile||exactSymbol||keyMatch||(terms.size===1?overlap===1:overlap>=2&&lexical>=0.5)))continue;
    const score=lexical+(exactFile?2:0)+(exactSymbol?3:0)+(keyMatch?2:0);
    matches.push({section,score});
  }
  matches.sort((a,b)=>b.score-a.score||a.section.lineStart-b.section.lineStart);
  if(!matches.length)return null;
  const {section,score}=matches[0];
  return {key:'markdown:'+digest(file).slice(0,40),scope:'project',text:section.text,outcome:'unverified',status:'active',
    recommendation:'recheck',verification:'markdown_source_unverified',freshness:'current_source',score:Number(score.toFixed(3)),readOnly:true,
    source:{type:'markdown',file:safePath,lineStart:section.lineStart,lineEnd:section.lineEnd,contentHash:digest(text)}};
};
// Build a bounded, fresh lexical index on demand from explicitly configured
// roots. No notes or raw snippets are written to SQLite or the filesystem.
// Every query rereads each candidate, so changed/deleted files cannot be
// returned from an old index. The limits are surfaced, never hidden.
export const searchMarkdown=(repo,args)=>{
  const {roots,warnings}=config(repo,args.scope||'project');
  if(!roots.length&&!warnings.length)return null;
  const entries=[],seenFiles=new Set(),seenDirs=new Set();
  let scanned=0,bytes=0,skipped=0,visited=0,limited=false;
  const eligible=(!args.status||args.status==='active')&&(!args.outcome||args.outcome==='unverified');
  const visit=(dir,depth)=>{
    if(visited>=MAX_ENTRIES||depth>MAX_DEPTH||seenDirs.size>=MAX_DIRS){limited=true;return;}
    if(scanned>=MAX_FILES||bytes>=MAX_BYTES){limited=true;return;}
    try{
      if(fs.lstatSync(dir).isSymbolicLink()||!fs.statSync(dir).isDirectory()){skipped++;return;}
      const real=fs.realpathSync(dir);
      if(seenDirs.has(real))return;
      seenDirs.add(real);
      for(const entry of fs.readdirSync(real,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
        if(++visited>MAX_ENTRIES||scanned>=MAX_FILES||bytes>=MAX_BYTES){limited=true;break;}
        const file=path.join(real,entry.name);
        if(entry.isSymbolicLink()){skipped++;continue;}
        if(entry.isDirectory()){
          if(!skippedDirs.has(entry.name))visit(file,depth+1);
          continue;
        }
        if(!entry.isFile()||!(/\.(?:md|markdown)$/i.test(entry.name))||seenFiles.has(file))continue;
        seenFiles.add(file);
        // Open without following a swapped symlink, check and cap the
        // actual descriptor before reading. Never read arbitrary binaries.
        let fd;
        try{
          fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
          const stat=fs.fstatSync(fd);
          if(!stat.isFile()||stat.size>MAX_FILE||bytes+stat.size>MAX_BYTES){skipped++;limited=true;continue;}
          const buffer=Buffer.alloc(stat.size+1),count=fs.readSync(fd,buffer,0,buffer.length,0);
          const after=fs.fstatSync(fd);
          if(count!==stat.size||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs){skipped++;warnings.push('Markdown changed during scan; retry search.');continue;}
          const content=buffer.subarray(0,count).toString('utf8');
          scanned++;bytes+=count;
          if(content.includes('\0')){skipped++;continue;}
          if(eligible){
            const hit=candidate(file,content,args.query||'',args.files||[],args.symbols||[]);
            if(hit)entries.push(hit);
          }
        }catch{skipped++;}finally{if(fd!==undefined)fs.closeSync(fd);}
      }
    }catch{skipped++;warnings.push('Markdown folder unavailable or unreadable: '+redactValue(dir));}
  };
  if(eligible)for(const dir of roots)visit(dir,0);
  entries.sort((a,b)=>b.score-a.score||a.source.file.localeCompare(b.source.file));
  return {entries,report:{enabled:roots.length>0,source:'read_only_markdown',filesScanned:scanned,bytesScanned:bytes,skipped,limited,warnings:[...new Set(warnings)],matched:entries.length}};
};
