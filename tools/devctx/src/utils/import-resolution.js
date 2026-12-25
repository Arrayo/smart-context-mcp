import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const isJs = /\.[cm]?[jt]sx?$/i;

// Restrict resolution to indexed paths and project-local configs. External
// package names do not become guessed edges, and no plugins are loaded.
export const createConfiguredImportResolver = (root, known) => {
  const configs=new Map(), directories=new Map(), optionsByConfig=new Map();
  const inside = file => {
    const rel=path.relative(root,path.resolve(file));
    return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
  };
  const safeFile = file => {
    try{return inside(file)&&inside(fs.realpathSync(file))&&fs.statSync(file).isFile();}catch{return false;}
  };
  const readFile=file=>safeFile(file)?fs.readFileSync(file,'utf8'):undefined;
  const configFor = directory => {
    if (directories.has(directory)) return directories.get(directory);
    if(!inside(directory)) return null;
    const config=['tsconfig.json','jsconfig.json'].map(name=>path.join(directory,name)).find(safeFile)
      ?? (directory!==root?configFor(path.dirname(directory)):null);
    directories.set(directory,config);return config;
  };
  const getOptions = config => {
    if(!optionsByConfig.has(config)){
      const readConfig=file=>{
        if(!safeFile(file))return undefined;
        const stat=fs.statSync(file);configs.set(path.relative(root,file).replace(/\\/g,'/'),[stat.size,stat.mtimeMs,stat.ctimeMs]);
        return readFile(file);
      };
      try {
        const parsed=ts.getParsedCommandLineOfConfigFile(config,{},{
          ...ts.sys,fileExists:safeFile,readFile:readConfig,readDirectory:()=>[],
          onUnRecoverableConfigFileDiagnostic:()=>{},
        });
        optionsByConfig.set(config,parsed?.options??null);
      }catch{ optionsByConfig.set(config,null); }
    }
    return optionsByConfig.get(config);
  };
  const knownFile = file => inside(file)&&known.has(path.relative(root,file).replace(/\\/g,'/'));
  const host={fileExists:knownFile,readFile:()=>undefined,
    directoryExists:file=>inside(file)&&fs.existsSync(file),
    getCurrentDirectory:()=>root};
  // Read nearest package manifests once. Resolve only declared, unambiguous
  // local targets; a workspace name is never resolved by basename guessing.
  const manifests=new Map(), nearest=new Map(), packageNames=new Map();
  const packageFor=directory=>{
    if(nearest.has(directory))return nearest.get(directory);
    if(!inside(directory))return null;
    const file=path.join(directory,'package.json');
    let result=null;
    if(safeFile(file)){
      try{
        const stat=fs.statSync(file);
        configs.set(path.relative(root,file).replace(/\\/g,'/'),[stat.size,stat.mtimeMs,stat.ctimeMs]);
        const data=JSON.parse(readFile(file));
        result={directory,data};
        manifests.set(directory,result);
      }catch{/* invalid manifest */}
    } else if(directory!==root)result=packageFor(path.dirname(directory));
    nearest.set(directory,result);
    return result;
  };
  const discoverPackages=()=>{
    for(const file of known)if(isJs.test(file))packageFor(path.dirname(path.resolve(root,file)));
    for(const pkg of manifests.values())if(typeof pkg.data.name==='string'){
      const matches=packageNames.get(pkg.data.name)||[];
      matches.push(pkg);packageNames.set(pkg.data.name,matches);
    }
  };
  let discovered=false;
  const resolveTarget=(pkg,target,star='')=>{
    if(typeof target==='string'){
      if(!target.startsWith('./'))return [];
      const abs=path.resolve(pkg.directory,target.replaceAll('*',star));
      // Package exports/imports must remain inside that package.
      if(path.relative(pkg.directory,abs).split(path.sep)[0]==='..')return [];
      const rel=path.relative(root,abs).replace(/\\/g,'/');
      const candidates=[rel,...['.js','.ts','.tsx','.jsx','.mjs','.cjs','.mts','.cts'].flatMap(ext=>[rel+ext,rel+'/index'+ext])];
      const match=candidates.find(file=>known.has(file));
      return match?[match]:[];
    }
    if(target&&typeof target==='object'&&!Array.isArray(target)){
      // Different condition branches may point to different implementations;
      // do not pick one arbitrarily.
      return [...new Set(Object.values(target).flatMap(value=>resolveTarget(pkg,value,star)))];
    }
    return [];
  };
  const resolveMap=(pkg,map,key)=>{
    if(!map||typeof map!=='object'||Array.isArray(map))return null;
    let candidates=[];
    if(Object.hasOwn(map,key))candidates=resolveTarget(pkg,map[key]);
    else {
      const patterns=Object.keys(map).filter(pattern=>pattern.includes('*')).sort((a,b)=>b.indexOf('*')-a.indexOf('*')||b.length-a.length);
      for(const pattern of patterns){
        const [prefix,suffix,...extra]=pattern.split('*');
        if(extra.length||!key.startsWith(prefix)||!key.endsWith(suffix)||key.length<prefix.length+suffix.length)continue;
        candidates=resolveTarget(pkg,map[pattern],key.slice(prefix.length,key.length-suffix.length));break;
      }
    }
    return candidates.length===1?candidates[0]:null;
  };
  const resolvePackage=(specifier,source)=>{
    if(specifier.startsWith('#')){
      const pkg=packageFor(path.dirname(source));
      return pkg?resolveMap(pkg,pkg.data.imports,specifier):null;
    }
    if(specifier.startsWith('.')||specifier.startsWith('/')||specifier.startsWith('node:'))return null;
    if(!discovered){discoverPackages();discovered=true;}
    const parts=specifier.split('/'),name=parts.slice(0,specifier.startsWith('@')?2:1).join('/');
    const matches=packageNames.get(name);
    if(matches?.length!==1)return null;
    const pkg=matches[0],importer=packageFor(path.dirname(source));
    if(importer!==pkg&&!['dependencies','devDependencies','peerDependencies','optionalDependencies'].some(field=>Object.hasOwn(importer?.data[field]||{},name)))return null;
    const sub=parts.slice(specifier.startsWith('@')?2:1).join('/'),key=sub?'./'+sub:'.';
    const exports=pkg.data.exports;
    if(exports!==undefined){
      if(typeof exports==='string'||exports&&typeof exports==='object'&&!Object.keys(exports).some(k=>k.startsWith('.'))){
        if(sub)return null;
        const targets=resolveTarget(pkg,exports);return targets.length===1?targets[0]:null;
      }
      return resolveMap(pkg,exports,key);
    }
    const targets=resolveTarget(pkg,sub?'./'+sub:'./'+String(pkg.data.main||'index.js').replace(/^\.\//,''));
    return targets.length===1?targets[0]:null;
  };
  return {
    resolve(specifier,relativeFile){
      if(!isJs.test(relativeFile))return null;
      const source=path.resolve(root,relativeFile),config=configFor(path.dirname(source));
      const options=config?getOptions(config):null;
      const packageTarget=resolvePackage(specifier,source);
      if(packageTarget)return packageTarget;
      if(!specifier.startsWith('.')&&!options?.paths&&!options?.baseUrl)return null;
      try{
        const result=ts.resolveModuleName(specifier,source,options??{moduleResolution:ts.ModuleResolutionKind.Node10},host).resolvedModule;
        if(result&&knownFile(result.resolvedFileName))return path.relative(root,result.resolvedFileName).replace(/\\/g,'/');
      }catch{/* unresolved */}
      return null;
    },
    configs,
  };
};
