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
  return {
    resolve(specifier,relativeFile){
      if(!isJs.test(relativeFile))return null;
      const source=path.resolve(root,relativeFile),config=configFor(path.dirname(source));
      const options=config?getOptions(config):null;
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
