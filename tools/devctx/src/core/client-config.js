import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const unique=items=>[...new Set(items)];
// Inspect known user/local Claude configuration before adding project
// entries. Do not execute arbitrary launchers or print their contents.
const inspectJson=(file,visit,report)=>{
  try{
    if(!fs.existsSync(file))return;
    if(!fs.statSync(file).isFile()||fs.statSync(file).size>8*1024*1024)throw new Error('Unsupported configuration size/type');
    visit(JSON.parse(fs.readFileSync(file,'utf8')));
  }catch{report.unreadable.push(file);}
};
const isDevctxHook=hook=>{
  const command=typeof hook?.command==='string'?hook.command:'';
  return /(?:^|[^\w])(?:devctx|smart[-_]?context)(?:[^\w]|$)|(?:claude-hook\.js)/i.test(command);
};
export const claudeExistingConfig=(root,name)=>{
  const home=os.homedir(),config=process.env.CLAUDE_CONFIG_DIR?path.resolve(process.env.CLAUDE_CONFIG_DIR):path.join(home,'.claude');
  const report={servers:[],hooks:[],unreadable:[]};
  for(const file of unique([path.join(home,'.claude.json'),path.join(config,'.claude.json')])){
    inspectJson(file,data=>{
      if(Object.hasOwn(data.mcpServers||{},name)||Object.hasOwn(data.projects?.[root]?.mcpServers||{},name))report.servers.push(file);
    },report);
  }
  for(const file of unique([path.join(config,'settings.json'),path.join(root,'.claude','settings.local.json')])){
    inspectJson(file,data=>{
      if(Object.hasOwn(data.mcpServers||{},name))report.servers.push(file);
      if(Object.values(data.hooks||{}).some(groups=>Array.isArray(groups)&&groups.some(group=>Array.isArray(group.hooks)&&group.hooks.some(isDevctxHook))))report.hooks.push(file);
    },report);
  }
  return report;
};
export const isManagedServer=(server,script)=>{
  if(!server||typeof server.command!=='string'||!Array.isArray(server.args))return false;
  const command=server.command.split(/[\\/]/).at(-1).toLowerCase();
  return /^node(?:\.exe)?$/.test(command)&&server.args.length===1&&
    (server.args[0]===script||/[\\/]smart-context-mcp[\\/]scripts[\\/]devctx-server\.js$/i.test(server.args[0]))&&
    typeof server.env?.DEVCTX_PROJECT_ROOT==='string';
};
export { isDevctxHook };
