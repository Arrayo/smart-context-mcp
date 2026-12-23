import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './fs.js';

const exists = (root,name) => fs.existsSync(path.join(root,name));
const manifests = ['package.json','pyproject.toml','pytest.ini','setup.cfg','go.mod','pom.xml','build.gradle','build.gradle.kts'];
const detected = directory => {
  const names = fs.readdirSync(directory);
  return manifests.some(name=>names.includes(name)) || names.some(name=>/\.(?:csproj|sln|slnx)$/.test(name));
};

// Explicit cwd wins. With file targets, choose their nearest application;
// never silently run a single app when targets span different applications.
export const resolveExecutionScope = ({root,cwd,files=[]}) => {
  const scopes=new Set();
  for (const file of files) {
    const absolute=resolveSafePath(file,root);
    if (!fs.statSync(absolute).isFile()) throw new Error('Test target must be an existing file: '+file);
    let directory=path.dirname(absolute);
    while (directory!==root && !detected(directory)) directory=path.dirname(directory);
    scopes.add(directory);
  }
  if (cwd===undefined && scopes.size>1) throw new Error('Targets span multiple applications; use separate runs per application.');
  const directory=resolveSafePath(cwd ?? [...scopes][0] ?? '.',root);
  if (!fs.statSync(directory).isDirectory()) throw new Error('Execution scope must be a directory');
  const targets=files.map(file=>{
    const absolute=resolveSafePath(file,root);
    const rel=path.relative(directory,absolute);
    if (rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)) throw new Error('Test target is outside execution scope: '+file);
    return './'+rel.replace(/\\/g,'/');
  });
  return {directory,cwd:path.relative(root,directory).replace(/\\/g,'/')||'.',targets};
};

export const detectProjectTools = (directory) => {
  let manifest;
  if (exists(directory,'package.json')) {
    try { manifest=JSON.parse(fs.readFileSync(path.join(directory,'package.json'),'utf8')); } catch { /* malformed manifest */ }
    const declared=String(manifest?.packageManager??'').split('@')[0];
    const manager=['npm','pnpm','yarn','bun'].includes(declared)?declared:exists(directory,'pnpm-lock.yaml')?'pnpm':exists(directory,'yarn.lock')?'yarn':exists(directory,'bun.lock')?'bun':'npm';
    const scripts=Object.keys(manifest?.scripts??{});
    return {language:'javascript/typescript',runner:scripts.includes('test')?manager+'-test':null,
      checks:scripts.filter(s=>/^(lint|build|typecheck|check|test)(:|$)/.test(s)).slice(0,12).map(script=>({runner:manager+'-run',script}))};
  }
  if (['pyproject.toml','pytest.ini','setup.cfg'].some(name=>exists(directory,name))) return {language:'python',runner:'pytest',checks:[]};
  if (exists(directory,'go.mod')) return {language:'go',runner:'go-test',checks:[]};
  if (exists(directory,'pom.xml')) return {language:'java',runner:'maven-test',checks:[]};
  if (exists(directory,'build.gradle')||exists(directory,'build.gradle.kts')) return {language:'java/kotlin',runner:'gradle-test',checks:[]};
  if (fs.readdirSync(directory).some(name=>/\.(?:csproj|sln|slnx)$/.test(name))) return {language:'dotnet',runner:'dotnet-test',checks:[]};
  return {language:'unknown',runner:null,checks:[]};
};
