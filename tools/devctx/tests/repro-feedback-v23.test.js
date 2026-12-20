import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { projectRoot, setProjectRoot } from '../src/utils/runtime-config.js';
import { smartSearch } from '../src/tools/smart-search.js';
import { smartTest } from '../src/tools/smart-test.js';
import { countTokens } from '../src/tokenCounter.js';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { checkNodeVersion } from '../src/utils/runtime-check.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const hook = 'src/pages/Orders/ui/detailMobile/useOrderMobileDetailViewModel.js';
const fixture = async cb => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-repro-v23-'));
  const original = projectRoot;
  setProjectRoot(root);
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root,file)), { recursive: true });
    fs.writeFileSync(path.join(root,file), content);
  };
  try {
    execFileSync('git',['init','-q'],{cwd:root});
    write('.gitignore','private/\n.devctx/\n');
    write(hook,'export function useOrderMobileDetailViewModel() { return null; }\n');
    write('src/routes.js','export const route = "order mobile detail";\n');
    write('README.md','# order mobile detail\n');
    write('CHANGELOG.md','# order mobile detail\n');
    write('scripts/repro.mjs','const query = "order mobile detail";\n');
    write('private/useOrderMobileDetailViewModel.js','export function useOrderMobileDetailViewModel() { return "hidden"; }\n');
    write('src/pages/Orders/ui/detailMobile/useOrderMobileDetailViewModel.test.js',
      "import {useOrderMobileDetailViewModel} from './useOrderMobileDetailViewModel.js';\nuseOrderMobileDetailViewModel();\n");
    for(let i=0;i<172;i++)write(`src/noise/component${i}.js`,`export function Component${i}() { return ${i}; }\n`);
    execFileSync('git',['add','.'],{cwd:root});
    execFileSync('git',['-c','user.name=Audit','-c','user.email=audit@example.invalid','commit','-qm','initial'],{cwd:root});
    await cb(root,write);
  } finally {setProjectRoot(original);fs.rmSync(root,{recursive:true,force:true});}
};
const isHook = item => item.file.replaceAll('\\','/').endsWith(hook);

test('A-D: exact and plain-word search, genuine semantic status, explicit affected files',()=>fixture(async root=>{
  const exact=await smartSearch({query:'useOrderMobileDetailViewModel',intent:'implementation',mode:'needle'});
  assert.ok(isHook(exact.topFiles[0]));
  const balanced=await smartSearch({query:'order mobile detail',intent:'implementation',maxFiles:30});
  assert.ok(balanced.topFiles.slice(0,3).some(isHook), JSON.stringify(balanced.topFiles));
  const candidate=balanced.topFiles.find(isHook);
  assert.equal(candidate.count,0);
  assert.equal(candidate.matchedBy,'identifierWords');
  assert.ok(balanced.didYouMean.some(s=>s.symbol==='useOrderMobileDetailViewModel'));
  assert.ok(!balanced.topFiles.some(x=>x.file.replaceAll('\\','/').includes('/private/')));
  const translated = await smartSearch({query:'pedido móvil detalle'});
  assert.ok(translated.didYouMean.some(s=>s.symbol==='useOrderMobileDetailViewModel'));
  const semantic=await smartSearch({query:'order mobile detail',intent:'implementation',mode:'semantic',maxFiles:30});
  assert.equal(semantic.semanticAvailable,true);
  assert.ok(['applied', 'unchanged_order'].includes(semantic.semanticStatus));
  if (semantic.semanticStatus === 'unchanged_order') assert.ok(semantic.warnings.some(w => w.includes('coincided')));
  assert.ok(semantic.semantic.files.some(s=>s.path===hook));
  assert.ok(!semantic.semantic.files.some(s=>s.path.startsWith('private/')));
  const affected=await smartTest({action:'affected',files:[hook]});
  assert.equal(affected.success,true);
  assert.deepEqual(affected.changedFiles,[hook]);
  assert.equal(affected.source,'explicit_files');
  assert.ok(affected.affectedTests.some(f=>f.endsWith('useOrderMobileDetailViewModel.test.js')));
  assert.equal((await smartTest({action:'affected',files:[hook],ref:'HEAD'})).success,false);
  assert.equal((await smartTest({action:'affected',files:['../escape.js']})).success,false);
  const unused=await smartTest({action:'affected',files:[hook],runner:'npm-test'});
  assert.deepEqual(unused.ignoredParameters,['runner']);
}));

test('candidate retrieval respects scoped cwd, needle and token budget',()=>fixture(async ()=>{
  const scoped=await smartSearch({query:'order mobile detail',cwd:'src/noise',mode:'semantic'});
  assert.ok(scoped.topFiles.every(x=>x.file.replaceAll('\\','/').includes('/src/noise/')));
  assert.ok(scoped.semantic?.files.every(x=>x.path.startsWith('src/noise/')) ?? true);
  const needle=await smartSearch({query:'order mobile detail',mode:'needle',maxFiles:30});
  assert.ok(!needle.topFiles.some(isHook));
  const limited=await smartSearch({query:'order mobile detail',mode:'semantic',maxTokens:300});
  assert.ok(countTokens(JSON.stringify(limited))<=300 || limited.success===false);
  assert.ok(limited.semanticAvailable===true || limited.success===false);
}));

test('maxFiles is honored beyond default five and semantic mode reports exact-ranking retention',()=>fixture(async (_root, write)=>{
  for(let i=0;i<12;i++)write(`src/matches/file${i}.js`,`export const value${i} = "exactUniqMarker";\n`);
  write('src/matches/customer-invoice-summary.md', '# placeholder\n');
  const filenameOnly = await smartSearch({query:'customer invoice summary'});
  assert.ok(filenameOnly.topFiles.some(item => item.file.endsWith('customer-invoice-summary.md')));
  const ignored = await smartSearch({query:'exactUniqMarker',mode:'needle',semanticLimit:3,semantic:true});
  assert.ok(ignored.warnings.some(w=>w.includes('semanticLimit ignored')));
  assert.ok(ignored.warnings.some(w=>w.includes('takes precedence')));
  const result=await smartSearch({query:'exactUniqMarker',mode:'needle',maxFiles:10});
  assert.equal(result.topFiles.length,10);
  const semantic=await smartSearch({query:'useOrderMobileDetailViewModel',mode:'semantic',intent:'implementation'});
  assert.equal(semantic.semanticAvailable,true);
  assert.equal(semantic.semanticApplied,false);
  assert.ok(semantic.warnings.some(w=>w.includes('literal ranking retained')));
}));

test('A-D also pass via the public MCP stdio protocol', { timeout: 60000, skip: !checkNodeVersion().ok && 'MCP server requires Node 22+' }, () => fixture(async root => {
  const script = fileURLToPath(new URL('../scripts/devctx-server.js', import.meta.url));
  const client = new Client({ name: 'feedback-repro', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [script, '--project-root', root], cwd: root,
    stderr: 'ignore',
  });
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  try {
    await client.connect(transport);
    const exact = await call('smart_search', { query: 'useOrderMobileDetailViewModel' });
    assert.ok(isHook(exact.topFiles[0]));
    const balanced = await call('smart_search', { query: 'order mobile detail', maxFiles: 30 });
    assert.ok(balanced.topFiles.slice(0, 3).some(isHook));
    const semantic = await call('smart_search', { query: 'order mobile detail', mode: 'semantic', maxFiles: 30 });
    assert.equal(semantic.semanticAvailable, true);
    assert.ok(semantic.semantic?.files.length > 0);
    const affected = await call('smart_test', { action: 'affected', files: [hook] });
    assert.equal(affected.success, true);
    assert.deepEqual(affected.changedFiles, [hook]);
  } finally { await client.close(); }
}));

test('CLI help and version exit promptly; unsupported runtime fails explicitly', () => {
  const script = fileURLToPath(new URL('../scripts/devctx-server.js', import.meta.url));
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(help.error);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: smart-context-server/);
  const version = spawnSync(process.execPath, [script, '--version'], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(version.error);
  assert.equal(version.status, 0);
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(version.stdout.trim(), pkg.version);
  if (!checkNodeVersion().ok) {
    const start = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(start.error);
    assert.equal(start.status, 1);
    assert.match(start.stderr, /Runtime check failed/);
  }
});
