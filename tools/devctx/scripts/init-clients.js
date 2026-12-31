#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { instructions, version } from '../src/server.js';
import { claudeExistingConfig, isManagedServer, isDevctxHook } from '../src/core/client-config.js';

const dir=fileURLToPath(new URL('../',import.meta.url));
const supported=['claude','codex','cursor','qwen'];
const serverScript=path.join(dir,'scripts/devctx-server.js');
const options={target:process.cwd(),name:'devctx',command:'node',args:[serverScript],clients:supported};
const argv=process.argv.slice(2);
for(let i=0;i<argv.length;i++) {
  const arg=argv[i];
  if(arg==='--check'||arg==='--dry-run'||arg==='--instructions-only'){options[arg.slice(2)]=true;continue;}
  if(arg==='--help'){console.log('smart-context-init --target DIR --clients all|claude,codex,cursor,qwen [--check|--dry-run] [--instructions-only]');process.exit(0);}
  if(!['--target','--name','--command','--args','--clients'].includes(arg)||!argv[i+1]) throw new Error('Invalid argument: '+arg);
  const value=argv[++i];options[arg.slice(2)]=arg==='--args'?JSON.parse(value):arg==='--clients'?(value==='all'?supported:value.split(',')):value;
}
if(!Array.isArray(options.args)||!options.args.every(x=>typeof x==='string')||!/^[-\w]+$/.test(options.name)||options.clients.some(c=>!supported.includes(c)))throw new Error('Invalid client configuration.');
const root=fs.realpathSync(options.target);
let changes=0;
const configConflicts=new Set();
const warn=message=>{console.warn(message);};
const read=file=>fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
const write=(relative,content)=>{
  const file=path.join(root,relative);
  if(read(file)===content)return;
  changes++;
  console.log((options.check?'outdated':options['dry-run']?'would update':'updated')+' '+relative);
  if(options.check||options['dry-run'])return;
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,content);
};
const remove=(relative,expected)=>{
  const file=path.join(root,relative);
  if(!fs.existsSync(file))return;
  if(!expected(read(file))){console.log('Preserved modified legacy file: '+relative);return;}
  changes++;console.log('retired '+relative);
  if(!options.check&&!options['dry-run'])fs.unlinkSync(file);
};
const readJson=file=>JSON.parse(read(path.join(root,file))||'{}');
const writeJson=(file,object)=>write(file,JSON.stringify(object,null,2)+'\n');
const config={command:options.command,args:options.args,env:{DEVCTX_PROJECT_ROOT:root,DEVCTX_PREFER_CWD_WORKTREE:'true'}};
const configureJson=(relative)=>{
  const data=readJson(relative);
  data.mcpServers??={};
  const old=data.mcpServers[options.name];
  if(old&&!isManagedServer(old,serverScript)){
    warn('Preserved custom '+options.name+' launcher in '+relative+' (command, args and environment unchanged).');
    return;
  }
  data.mcpServers[options.name]={...old,...config,env:{...old?.env,...config.env}};
  writeJson(relative,data);
};
const md=(relative)=>{
  const old=read(path.join(root,relative)), start='<!-- devctx:start -->',end='<!-- devctx:end -->';
  const content=start+'\n## DevCtx '+version+' — technical memory\n\n'+instructions+'\n'+end;
  const a=old.indexOf(start),b=old.indexOf(end);
  if((a>=0)!==(b>=0)||b>=0&&b<a)throw new Error('Malformed DevCtx markers in '+relative+'; repair manually.');
  write(relative,a>=0?old.slice(0,a)+content+old.slice(b+end.length):old.trimEnd()+(old.trim()?'\n\n':'')+content+'\n');
};
const hookPath=path.join(dir,'scripts/claude-hook.js');
const quoteShell=value=>'\"'+String(value).replace(/[\\"$`]/g,'\\$&')+'\"';
const hookCommand=quoteShell('node')+' '+quoteShell(hookPath);
const managedHook=hook=>{
  if(hook?.type!=='command'||typeof hook.command!=='string')return false;
  if(hook.command===hookCommand)return true;
  // Generated hooks contain exactly two quoted shell arguments. A command
  // with custom environment assignments, wrapper or arguments is not ours
  // to rewrite, even if it calls the same hook script.
  const parts=/^"((?:\\.|[^"\\])*)" "((?:\\.|[^"\\])*)"$/.exec(hook.command);
  if(!parts)return false;
  const unquote=value=>value.replace(/\\([\\"$`])/g,'$1');
  const executable=unquote(parts[1]).split(/[\\/]/).at(-1).toLowerCase(),script=unquote(parts[2]);
  return /^node(?:\.exe)?$/.test(executable)&&(script===hookPath||/(?:smart-context-mcp|devctx)[\\/]scripts[\\/]claude-hook\.js$/i.test(script));
};
const installHooks=()=>{
  const relative='.claude/settings.json',data=readJson(relative);
  data.hooks??={};
  if(Object.values(data.hooks).some(groups=>Array.isArray(groups)&&groups.some(group=>Array.isArray(group.hooks)&&group.hooks.some(hook=>isDevctxHook(hook)&&!managedHook(hook))))){
    warn('Preserved custom project DevCtx hooks; no additional hooks installed. Verify needed event coverage.');
    return;
  }
  for(const [event,groups] of Object.entries(data.hooks)) {
    if(!Array.isArray(groups))continue;
    data.hooks[event]=groups.map(group=>({...group,hooks:Array.isArray(group.hooks)?group.hooks.filter(hook=>!managedHook(hook)):group.hooks}))
      .filter(group=>!Array.isArray(group.hooks)||group.hooks.length>0);
  }
  for(const [event,matcher] of Object.entries({SessionStart:'startup|resume|clear|compact',UserPromptSubmit:'',PreToolUse:'Write|Edit|MultiEdit|Bash|apply_patch',PostToolUse:'Write|Edit|MultiEdit|Bash|apply_patch|mcp__.*__smart_task',PostToolUseFailure:'Bash',Stop:''})) {
    data.hooks[event]??=[];
    data.hooks[event].push({...(matcher?{matcher}:{}),hooks:[{type:'command',command:hookCommand,timeout:6}]});
  }
  writeJson(relative,data);
};
const codex=()=>{
  if(options['instructions-only']){md('AGENTS.md');return;}
  const relative='.codex/config.toml',old=read(path.join(root,relative));
  const header='[mcp_servers.'+options.name+']';
  const lines=old.split('\n'),out=[];let inside=false,found=false;
  const args=[...config.args,'--project-root',root,'--prefer-cwd-worktree'];
  for(const line of lines){
    const trimmed=line.trim();
    if(trimmed===header){
      inside=true;found=true;out.push(line,'command = '+JSON.stringify(config.command),'args = '+JSON.stringify(args));continue;
    }
    if(inside&&trimmed.startsWith('['))inside=false;
    if(inside&&/^(command|args)\s*=/.test(trimmed)){
      if(/^args\s*=\s*\[\s*$/.test(trimmed))throw new Error('Multiline args in existing Codex config; update the DevCtx server manually.');
      continue;
    }
    out.push(line);
  }
  if(!found)out.push('',header,'command = '+JSON.stringify(config.command),'args = '+JSON.stringify(args),'startup_timeout_sec = 15','tool_timeout_sec = 60');
  write(relative,out.join('\n').trimEnd()+'\n');
  md('AGENTS.md');
};
const cursor=()=>{
  if(!options['instructions-only'])configureJson('.cursor/mcp.json');
  write('.cursor/rules/devctx.mdc','---\ndescription: Persistent technical memory\nalwaysApply: true\n---\n'+instructions+'\n');
  if(options['instructions-only'])return;
  const oldProfiles=path.join(dir,'agent-rules','profiles-compact');
  if(fs.existsSync(oldProfiles))for(const profile of fs.readdirSync(oldProfiles).filter(f=>f.endsWith('.mdc'))) {
    remove('.cursor/rules/profiles-compact/'+profile,content=>content===read(path.join(oldProfiles,profile)));
  }
  remove('.cursor/rules/profiles-compact/README.md',content=>content.includes('profiles are **conditionally applied**')&&content.includes('devctx.mdc'));
  remove('.devctx/bin/cursor-devctx',content=>content.includes('task-runner.js')&&content.includes('DEVCTX_PROJECT_ROOT'));
};
if(options.clients.includes('claude')){
  if(!options['instructions-only']){
    const existing=claudeExistingConfig(root,options.name);
    if(existing.unreadable.length){
      warn('Could not inspect Claude user/local configuration; leaving project server and hooks unchanged: '+existing.unreadable.join(', '));
      configConflicts.add('unreadable Claude configuration');
    }else{
      if(existing.servers.length){
        warn('Existing user/local '+options.name+' launcher preserved; no project MCP override created: '+existing.servers.join(', '));
        if(readJson('.mcp.json').mcpServers?.[options.name]){
          warn('Existing project MCP entry also present; review and remove only the redundant DevCtx entry if appropriate. No automatic deletion.');
          configConflicts.add('duplicate MCP scopes');
        }
      }else configureJson('.mcp.json');
      const projectLauncher=readJson('.mcp.json').mcpServers?.[options.name];
      const customLauncher=projectLauncher&&!isManagedServer(projectLauncher,serverScript);
      if(existing.hooks.length||existing.servers.length||customLauncher){
        warn('Existing user/local or custom project DevCtx configuration preserved; no additional project hooks installed. Verify event coverage.');
        const project=readJson('.claude/settings.json');
        if(existing.hooks.length&&Object.values(project.hooks||{}).some(groups=>Array.isArray(groups)&&groups.some(group=>Array.isArray(group.hooks)&&group.hooks.some(isDevctxHook)))){
          warn('Existing project DevCtx hooks also present; remove only redundant hooks after reviewing both configurations. No automatic deletion.');
          configConflicts.add('duplicate hook scopes');
        }
      }else installHooks();
    }
  }
  md('CLAUDE.md');
}
if(options.clients.includes('codex'))codex();
if(options.clients.includes('cursor'))cursor();
if(options.clients.includes('qwen')&&!options['instructions-only'])configureJson('.qwen/settings.json');
const ignore=read(path.join(root,'.gitignore'));
if(!options['instructions-only']&&!ignore.split(/\r?\n/).some(line=>line.trim()==='.devctx/'||line.trim()==='.devctx'))write('.gitignore',ignore.trimEnd()+(ignore.trim()?'\n':'')+'.devctx/\n');
// Do not rewrite custom/global gate scripts or unrelated agent rules. An
// old hard gate may block editing even though its tool no longer exists.
const obsolete=/\b(?:smart_turn|smart_resume|smart_summary|smart_status|smart_knowledge|global_memory|smart_shell|smart_edit|smart_read_batch|smart_output|smart_metrics|smart_playbook|warm_cache|build_index)\b/;
const warnings=new Set();
const inspectLegacy=file=>{
  try{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>256*1024)return;
    const content=read(file).replace(/<!-- devctx:start -->[\s\S]*?<!-- devctx:end -->/g,'');
    if(obsolete.test(content))warnings.add(file);
  }catch{/* missing/unreadable personal file */}
};
for(const base of new Set([root,os.homedir()])){
  for(const name of ['CLAUDE.md','AGENTS.md','.claude/CLAUDE.md','.claude/settings.json','.claude/settings.local.json'])inspectLegacy(path.join(base,name));
  const folder=path.join(base,'.claude','hooks');
  try{for(const name of fs.readdirSync(folder))if(/devctx|smart.context/i.test(name))inspectLegacy(path.join(folder,name));}catch{/* optional */}
  const skills=path.join(base,'.claude','skills');
  try{for(const entry of fs.readdirSync(skills,{withFileTypes:true}).filter(entry=>entry.isDirectory()).slice(0,200))inspectLegacy(path.join(skills,entry.name,'SKILL.md'));}catch{/* optional */}
  const commands=path.join(base,'.claude','commands');
  try{for(const file of fs.readdirSync(commands).filter(file=>file.endsWith('.md')).slice(0,200))inspectLegacy(path.join(commands,file));}catch{/* optional */}
}
for(const file of warnings)console.warn('Legacy DevCtx references in '+file+'; update custom instructions/hooks to smart_task/smart_memory/smart_review. Remove hard gates; custom file preserved.');
// No new mandatory Git/client hooks; existing safety guards remain intact.
try {execFileSync('git',['rev-parse','--show-toplevel'],{cwd:root,stdio:'ignore'});}catch{console.log('No Git repository detected; memory will be local to this directory.');}
if(options.check&&(changes||warnings.size||configConflicts.size))process.exitCode=1;
console.log(changes+' configuration change(s).');
