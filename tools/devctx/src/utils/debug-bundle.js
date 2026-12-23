import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSafePath } from './fs.js';
import { scrubContent } from '../global-memory/scrub.js';
import { recallProjectLearning } from '../project-learning.js';

// Best-effort location extraction: only existing, project-local source paths.
export const buildDebugBundle = async ({root,cwd=root,output='',files=[],failures=[]}) => {
  const frames=[],seen=new Set();
  const lines=String(output).split('\n').slice(-400);
  const candidates=[];
  for(const line of lines){
    for(const match of line.matchAll(/(?:file:\/\/[^\s()]+|(?:[A-Za-z]:)?[\w./\\@-]+\.[A-Za-z0-9]+):([0-9]+)(?::([0-9]+))?/g)){
      const suffix=match[0].match(/:\d+(?::\d+)?$/)[0];
      candidates.push({name:match[0].slice(0,-suffix.length),line:Number(match[1]),column:match[2]?Number(match[2]):null});
    }
    const py=line.match(/File "([^"]+)", line (\d+)/);
    if(py)candidates.push({name:py[1],line:Number(py[2]),column:null});
    const ts=line.match(/([\w./\\-]+\.[jt]sx?)\((\d+),(\d+)\)/);
    if(ts)candidates.push({name:ts[1],line:Number(ts[2]),column:Number(ts[3])});
  }
  for(const item of candidates){
    if(frames.length>=5)break;
    try{
      const name=item.name.startsWith('file://')?fileURLToPath(item.name):item.name;
      const absolute=resolveSafePath(path.isAbsolute(name)?name:path.resolve(cwd,name),root);
      const file=path.relative(root,absolute).replace(/\\/g,'/');
      if(/(^|\/)(?:node_modules|\.git|\.devctx|dist|build)(?:\/|$)/.test(file))continue;
      if(seen.has(file+':'+item.line)||!fs.statSync(absolute).isFile()||fs.statSync(absolute).size>512*1024)continue;
      const source=fs.readFileSync(absolute,'utf8').split('\n');
      if(item.line<1||item.line>source.length)continue;
      seen.add(file+':'+item.line);
      const start=Math.max(1,item.line-2), end=Math.min(source.length,item.line+2);
      frames.push({file,line:item.line,column:item.column,sourceStartLine:start,
        snippet:scrubContent(source.slice(start-1,end).join('\n').slice(0,600))});
    }catch{ /* not a safe local frame */ }
  }
  const assertions=lines.filter(line=>/\b(?:expected|actual|assertionerror|typeerror|referenceerror|exception|error TS\d+|assert)\b/i.test(line)).slice(-8).map(line=>scrubContent(line.trim().slice(0,240)));
  const query=[...frames.map(f=>f.file),...files,...assertions,...failures.map(f=>f.context)].join(' ').slice(0,1400);
  const priorKnowledge=query?await recallProjectLearning({task:query,scope:cwd,maxTokens:220}):[];
  return {basis:'observed_output',frames,assertions,priorKnowledge,
    contextQuery:query? scrubContent(query):null,
    limitations:'Locations are extracted heuristically from output; root cause and fix are not established.'};
};
