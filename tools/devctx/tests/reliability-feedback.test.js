import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectRoot, setProjectRoot } from '../src/utils/runtime-config.js';
import { smartReview } from '../src/tools/smart-review.js';
import { smartTest } from '../src/tools/smart-test.js';
import { smartContext, getChangedFiles } from '../src/tools/smart-context.js';
import { findPath } from '../src/graph-paths.js';
import { detectSideEffects } from '../src/explain/explainer.js';
import { smartSummary } from '../src/tools/smart-summary.js';
import { withStateDb } from '../src/storage/sqlite.js';

const fixture = async (fn) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-feedback-'));
  const previous = projectRoot;
  try {
    setProjectRoot(root);
    await fn(root);
  } finally {
    setProjectRoot(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
};
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const init = root => {
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, '.gitignore'), '.devctx/\n');
  fs.writeFileSync(path.join(root, 'source.js'), 'export const original = 1;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'initial');
};

test('Git tools fail explicitly outside Git, including context diff', () => fixture(async () => {
  for (const result of [await smartReview(), await smartTest({action: 'affected'}), await smartContext({task: 'review', diff: true})]) {
    assert.equal(result.success, false);
    assert.match(result.error, /not a git repository/i);
  }
}));

test('Git refs honor HEAD^ and @, reject arguments, and paths with spaces stay literal', () => fixture(async root => {
  init(root);
  fs.writeFileSync(path.join(root, 'with space.js'), 'debugger;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'second');
  assert.deepEqual((await getChangedFiles('HEAD^', root)).files, ['with space.js']);
  assert.deepEqual((await getChangedFiles('@', root)).files, []);
  assert.match((await getChangedFiles('--stat', root)).error, /invalid ref/i);
  const review = await smartReview({ref: 'HEAD~1'});
  assert.equal(review.success, true);
  assert.ok(review.files.find(file => file.path === 'with space.js').issues.some(issue => issue.kind === 'debugger'));
  const affected = await smartTest({action:'affected', ref:'HEAD^'});
  assert.equal(affected.success, true);
  assert.equal(affected.ref, 'HEAD^');
  assert.ok(affected.changedFiles.includes('with space.js'));
  assert.equal((await smartTest({action:'affected', ref:'HEAD', diff:'HEAD^'})).success, false);
  assert.equal((await smartTest({action:'run', ref:'HEAD^'})).success, false);
}));

test('empty review and partial review are not described as clean code', () => fixture(async root => {
  init(root);
  const clean = await smartReview();
  assert.equal(clean.success, true);
  assert.equal(clean.summary.filesAnalyzed, 0);
  assert.match(clean.hints.join(' '), /no code was reviewed/i);
  fs.writeFileSync(path.join(root, 'new.js'), 'debugger;\n');
  const review = await smartReview();
  assert.ok(review.files.find(file => file.path === 'new.js').issues.some(issue => issue.kind === 'debugger'));
  const partial = await smartReview({maxFiles:0});
  assert.equal(partial.complete, false);
  assert.match(partial.hints.join(' '), /incomplete/i);
}));

test('weighted paths prefer coherent longer paths over barrels', () => {
  const edge = (from,to) => ({from,to,kind:'import'});
  const index = {graph:{edges:[
    edge('a.js','index.js'),edge('b.js','index.js'),
    edge('a.js','domain.js'),edge('domain.js','service.js'),edge('service.js','b.js')
  ]}};
  assert.deepEqual(findPath(index,'a.js','b.js').path,['a.js','domain.js','service.js','b.js']);
  assert.deepEqual(findPath(index,'a.js','b.js',{maxHops:2}).path,['a.js','index.js','b.js']);
});

test('local variable initialization does not imply mutation', () => {
  assert.ok(!detectSideEffects('let history = useHistory(); return history.location;').includes('mutation'));
  assert.ok(detectSideEffects('this.value = 42;').includes('mutation'));
});

test('stale planning sessions and archived history are not automatically resumed', {skip: Number(process.versions.node.split('.')[0]) < 22}, () => fixture(async root => {
  init(root);
  await smartSummary({action:'update',sessionId:'old',goal:'Old task', status:'planning'});
  await withStateDb(db => db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(new Date(Date.now()-4*86400000).toISOString(),'old'));
  const listed = await smartSummary({action:'list_sessions'});
  assert.equal(listed.sessions.find(s=>s.sessionId==='old').isStale,true);
  assert.equal(listed.sessions.find(s=>s.sessionId==='old').lifecycle,'abandoned');
  assert.equal((await smartSummary({action:'get'})).found,false);
  await smartSummary({action:'update',sessionId:'fresh',goal:'Fresh task'});
  assert.equal((await smartSummary({action:'close',sessionId:'fresh'})).success,true);
  assert.equal((await smartSummary({action:'get'})).found,false);
  const archived = await smartSummary({action:'get',sessionId:'fresh'});
  assert.equal(archived.found,true);
  assert.equal(archived.summary.status,'archived');
}));

test('init --check and all alias: detect missing rules without writes; become up-to-date after init', () => fixture(async root => {
  const cli = path.resolve('scripts/init-clients.js');
  const args = [cli,'--target',root,'--clients','all'];
  assert.throws(()=>execFileSync(process.execPath,[...args,'--check'],{stdio:'pipe'}), error => error.status===1);
  assert.equal(fs.existsSync(path.join(root,'AGENTS.md')),false);
  execFileSync(process.execPath,args,{stdio:'pipe'});
  assert.match(execFileSync(process.execPath,[...args,'--check'],{encoding:'utf8'}),/up to date/);
}));

test('default runtime root resolves to Git root, but explicit roots are preserved', () => fixture(async root => {
  init(root);
  const child = path.join(root,'nested');
  fs.mkdirSync(child);
  const moduleUrl = new URL('../src/utils/runtime-config.js', import.meta.url).href;
  const script = `import { projectRoot, projectRootSource } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify({projectRoot, projectRootSource}));`;
  const env = {...process.env};
  delete env.DEVCTX_PROJECT_ROOT;
  delete env.MCP_PROJECT_ROOT;
  const options = {cwd:child,env,encoding:'utf8'};
  assert.deepEqual(JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script],options)),{projectRoot:root,projectRootSource:'git'});
  assert.deepEqual(JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script],{...options,env:{...env,DEVCTX_PROJECT_ROOT:child}})),{projectRoot:child,projectRootSource:'env'});
}));

test('implementation ranking does not reward repeated test matches over source', () => fixture(async root => {
  const { smartSearch } = await import('../src/tools/smart-search.js');
  fs.mkdirSync(path.join(root,'src'));
  fs.mkdirSync(path.join(root,'tests'));
  fs.writeFileSync(path.join(root,'src','access.js'),'export const access = () => true;\n');
  fs.writeFileSync(path.join(root,'tests','access.test.js'),Array.from({length:200},()=> 'access();').join('\n'));
  const r = await smartSearch({query:'access',intent:'implementation',mode:'needle'});
  assert.equal(path.basename(r.topFiles[0].file),'access.js');
}));

test('minimal context uses available budget for primary symbol and has a nonzero bounded baseline', () => fixture(async root => {
  fs.writeFileSync(path.join(root,'access.js'),'export function accessToken() {\n  return true;\n}\n');
  const r = await smartContext({task:'Inspect accessToken',detail:'minimal',maxTokens:3000});
  assert.equal(r.success,true);
  assert.ok(r.context.some(item=>item.file==='access.js'));
  assert.ok(r.context.some(item=>item.content?.includes('accessToken')));
  assert.ok(r.stats.estimatedBaselineTokens>0);
}));

test('new bounded retrieval estimates are separate from legacy savings', () => fixture(async root => {
  const { smartMetrics } = await import('../src/tools/smart-metrics.js');
  const file = path.join(root,'metrics.jsonl');
  const timestamp = new Date().toISOString();
  fs.writeFileSync(file,[
    {tool:'smart_search',rawTokens:350000,compressedTokens:1000,savedTokens:349000,timestamp},
    {tool:'smart_search',rawTokens:1000,compressedTokens:600,savedTokens:400,timestamp,metadata:{baseline:'top-5-files-up-to-20-matches',theoretical:true}},
  ].map(JSON.stringify).join('\n'));
  const r = await smartMetrics({file,window:'all'});
  assert.equal(r.boundedRetrievalSavings.entryCount,1);
  assert.equal(r.boundedRetrievalSavings.legacyEntryCount,1);
  assert.equal(r.boundedRetrievalSavings.summary.savedTokens,400);
}));
