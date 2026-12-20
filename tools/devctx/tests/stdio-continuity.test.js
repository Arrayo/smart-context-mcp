import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const pkg=fileURLToPath(new URL('../',import.meta.url));

test('stdio restart preserves verified and reported history, reset and project isolation', { skip: Number(process.versions.node.split('.')[0]) < 22, timeout: 120000 }, async () => {
const base=fs.mkdtempSync(path.join(os.tmpdir(),'devctx-persistent-e2e-'));
const clients=new Set();
const git=(root,...args)=>execFileSync('git',args,{cwd:root,stdio:'ignore'});
const fixture=(name)=>{
  const root=path.join(base,name);fs.mkdirSync(root);
  git(root,'init','-q');
  fs.writeFileSync(path.join(root,'.gitignore'),'.devctx/\n');
  fs.writeFileSync(path.join(root,'authorization.js'),'export function validateWidgetAuthorization() { return true; }\n');
  fs.writeFileSync(path.join(root,'authorization.test.mjs'),"import test from 'node:test'; import assert from 'node:assert/strict'; test('widget authorization',()=>assert.equal(1,2));");
  git(root,'add','.');git(root,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','initial');
  return root;
};
async function open(root) {
  const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('DEVCTX_')&&k!=='NODE_TEST_CONTEXT'));
  const client=new Client({name:'continuity-e2e',version:'1'});
  const transport=new StdioClientTransport({command:process.execPath,args:[path.join(pkg,'scripts/devctx-server.js')],cwd:root,
    env:{...clean,DEVCTX_PROJECT_ROOT:root,DEVCTX_DISABLE_BACKGROUND_TASKS:'true'},stderr:'pipe'});
  transport.stderr?.on('data',()=>{});
  clients.add(client); await client.connect(transport);
  return client;
}
async function call(client,name,args) {
  const result=await client.callTool({name,arguments:args},undefined,{timeout:60000});
  if(result.isError)throw Error(name+': '+JSON.stringify(result.content));
  return JSON.parse(result.content.filter(x=>x.type==='text').map(x=>x.text).join(''));
}
async function close(client){await client.close();clients.delete(client);}
const pass=()=>{};
try {
  const root=fixture('alpha'),other=fixture('beta');
  let client=await open(root);
  const old=await call(client,'smart_summary',{action:'update',sessionId:'old',taskId:'widget-auth-v1',
    update:{goal:'widget authorization',completed:['widget authorization fixed using signed tickets'],decisions:['widget authorization uses signed tickets'],touchedFiles:['authorization.js'],status:'completed'}});
  assert.equal(old.task.taskId,'widget-auth-v1');
  const red=await call(client,'smart_test',{action:'run',runner:'node-test',files:['authorization.test.mjs']});
  assert.equal(red.status,'failed');
  fs.writeFileSync(path.join(root,'authorization.test.mjs'),"import test from 'node:test'; test('widget authorization',()=>{});");
  assert.equal((await call(client,'smart_test',{action:'run',runner:'node-test',files:['authorization.test.mjs']})).status,'passed');
  await call(client,'smart_summary',{action:'close',sessionId:'old'});
  await close(client);pass('First process recorded decisions and observed red/green outcomes, then closed');

  client=await open(root);
  const previous=await call(client,'smart_summary',{action:'get',sessionId:'old',taskId:'widget-auth-v1'});
  assert.equal(previous.sessionId,'old');
  assert.match(JSON.stringify(previous),/signed tickets/);
  const context=await call(client,'smart_context',{task:'Investigate widget authorization signed tickets',maxTokens:4000});
  assert.ok(context.priorKnowledge?.some(x=>x.verification==='agent_reported_history'&&x.text.includes('signed tickets')));
  assert.ok(context.priorKnowledge?.some(x=>x.verification==='past_test_run_not_current_verification' && (x.kind==='observed_test_passed'||x.latestObservedRun?.status==='passed')));
  pass('Fresh stdio process retrieves decisions and historical test evidence automatically');
  await call(client,'smart_summary',{action:'reset',sessionId:'old'});
  const forgotten=await call(client,'smart_context',{task:'Investigate widget authorization signed tickets',maxTokens:4000});
  assert.ok(!forgotten.priorKnowledge?.some(x=>x.text.includes('signed tickets')));
  await close(client);pass('Explicit reset removes checkpoint lessons');

  client=await open(other);
  const unrelated=await call(client,'smart_context',{task:'Investigate widget authorization signed tickets',maxTokens:4000});
  assert.ok(!unrelated.priorKnowledge?.length);
  await close(client);pass('Separate project with identical filenames has no leaked memory');
} finally {for(const client of clients)await client.close().catch(()=>{});fs.rmSync(base,{recursive:true,force:true});}

});
