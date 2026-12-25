import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { execFileSync } from 'node:child_process';
import { resolveSafePath } from '../utils/fs.js';
import { createConfiguredImportResolver } from '../utils/import-resolution.js';

const supported=/\.[cm]?[jt]sx?$/i;
const limit=512*1024;
const parse=(file,text)=>ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
const read=(root,file)=>{
  try{
    const absolute=resolveSafePath(file,root),stat=fs.lstatSync(absolute);
    if(stat.isFile()&&stat.size<=limit)return fs.readFileSync(absolute,'utf8');
  }catch{/* missing */}
  return null;
};
const previous=(root,ref,file)=>{
  try{return execFileSync('git',['show',ref+':'+file],{cwd:root,encoding:'utf8',timeout:3000,maxBuffer:limit,stdio:['ignore','pipe','ignore']});}
  catch{return null;}
};
const positions=diff=>{
  const before=new Set(),after=new Set();let old=0,current=0;
  for(const line of diff.split('\n')){
    const hunk=line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if(hunk){old=Number(hunk[1]);current=Number(hunk[2]);continue;}
    if(!old&&!current)continue;
    if(line.startsWith('-'))before.add(old++);
    else if(line.startsWith('+'))after.add(current++);
    else if(line.startsWith(' ')){old++;current++;}
  }
  return {before,after};
};
const functions=source=>{
  const entries=[];
  const visit=(node,parent='')=>{
    let name=null,fn=node;
    if(ts.isFunctionDeclaration(node)||ts.isMethodDeclaration(node))name=node.name?.getText(source);
    if(ts.isVariableDeclaration(node)&&node.initializer&&(ts.isArrowFunction(node.initializer)||ts.isFunctionExpression(node.initializer))){
      name=node.name.getText(source);fn=node.initializer;
    }
    const container=ts.isClassDeclaration(node)?node.name?.text:undefined;
    if(name&&fn.body){
      const start=source.getLineAndCharacterOfPosition(node.getStart(source)).line+1,end=source.getLineAndCharacterOfPosition(node.end).line+1;
      entries.push({name:parent?parent+'.'+name:name,start,end,parameters:fn.parameters.map(p=>p.name.getText(source)),node:fn});
    }
    ts.forEachChild(node,child=>visit(child,container||parent));
  };
  visit(source);return entries;
};
const changedNames=(entries,lines)=>{
  const names=new Set();
  for(const line of lines){
    const innermost=entries.filter(entry=>entry.start<=line&&entry.end>=line).sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
    if(innermost)names.add(innermost.name);
  }
  return names;
};
const explicitExports=source=>{
  const names=new Set();
  for(const node of source.statements){
    if(ts.isExportAssignment(node))names.add('default');
    if(ts.isExportDeclaration(node)&&node.exportClause&&ts.isNamedExports(node.exportClause))for(const element of node.exportClause.elements)names.add(element.name.text);
    const mods=ts.canHaveModifiers(node)?ts.getModifiers(node)||[]:[];
    if(!mods.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))continue;
    if(mods.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword))names.add('default');
    else if(ts.isVariableStatement(node))for(const decl of node.declarationList.declarations){if(ts.isIdentifier(decl.name))names.add(decl.name.text);}
    else if(node.name&&ts.isIdentifier(node.name))names.add(node.name.text);
  }
  return names;
};
const resolveImport=(resolver,known,specifier,caller)=>{
  if(specifier.startsWith('.')){
    const relative=path.posix.normalize(path.posix.join(path.posix.dirname(caller),specifier));
    const extensions=['.js','.ts','.tsx','.jsx','.mjs','.cjs','.mts','.cts'];
    for(const candidate of [relative,...extensions.map(ext=>relative+ext),...extensions.map(ext=>relative+'/index'+ext)])if(known.has(candidate))return candidate;
  }
  return resolver.resolve(specifier,caller);
};
// A current graph cannot contain an edge to a deleted or no-longer-indexable
// module. Check retained import specifiers against the old paths explicitly.
export const missingImporters=(root,index,targets)=>{
  const result=new Map(targets.map(file=>[file,[]]));
  if(!targets.length||!index)return result;
  const known=new Set([...Object.keys(index.files),...targets]),resolver=createConfiguredImportResolver(root,known);
  for(const [caller,entry] of Object.entries(index.files)){
    if(!supported.test(caller))continue;
    for(const specifier of new Set(entry.imports||[])){
      const target=resolveImport(resolver,known,specifier,caller);
      if(result.has(target)&&!result.get(target).includes(caller))result.get(target).push(caller);
    }
  }
  return result;
};
const importedNames=node=>{
  if(ts.isImportDeclaration(node)){
    const clause=node.importClause,names=[];
    if(clause?.name)names.push('default');
    if(clause?.namedBindings&&ts.isNamedImports(clause.namedBindings))names.push(...clause.namedBindings.elements.map(e=>(e.propertyName||e.name).text));
    return names;
  }
  if(ts.isExportDeclaration(node)&&node.exportClause&&ts.isNamedExports(node.exportClause))return node.exportClause.elements.map(e=>(e.propertyName||e.name).text);
  return [];
};
const sameSet=(a,b)=>a.length===b.length&&new Set(a).size===a.length&&a.every(item=>b.includes(item));
const issue=(kind,message,line,severity='med')=>({kind,message,line,severity});

// Syntax-level review only, no execution or type checking. Report potential
// risks, never claim a semantic bug solely from a changed line.
export const inspectChangedCode=({root,ref,file,diff,index,callers,untracked})=>{
  if(!supported.test(file))return null;
  const old=untracked?'':previous(root,ref,file),current=read(root,file);
  if(old===null&&current===null)return null;
  const before=parse(file,old||''),after=parse(file,current||''),lines=positions(diff);
  const a=functions(before),b=functions(after),names=new Set([...changedNames(a,lines.before),...changedNames(b,lines.after)]);
  const issues=[];
  for(const fn of b){
    if(!names.has(fn.name))continue;
    const former=a.find(entry=>entry.name===fn.name);
    if(former&&former.parameters.length>1&&sameSet(former.parameters,fn.parameters)&&former.parameters.join(',')!==fn.parameters.join(','))
      issues.push(issue('parameter-order-changed','Parameter order changed in '+fn.name+'; check positional callers.',fn.start));
  }
  const gone=[...explicitExports(before)].filter(name=>!explicitExports(after).has(name));
  if(gone.length&&index&&callers.length){
    const known=new Set([...Object.keys(index.files),file]),resolver=createConfiguredImportResolver(root,known);
    for(const caller of callers.slice(0,100)){
      const text=read(root,caller);
      if(text===null||!supported.test(caller))continue;
      for(const node of parse(caller,text).statements){
        if(!node.moduleSpecifier||!ts.isStringLiteral(node.moduleSpecifier))continue;
        const spec=node.moduleSpecifier.text;
        const target=resolveImport(resolver,known,spec,caller);
        if(target!==file)continue;
        for(const name of importedNames(node))if(gone.includes(name))
          issues.push(issue('removed-export-imported','Removed explicit export '+name+' is still imported by '+caller+'. Verify re-exports and update callers.',null,'high'));
      }
    }
  }
  return {names:[...names],issues};
};
