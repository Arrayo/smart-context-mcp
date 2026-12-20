import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectRoot, setProjectRoot } from '../src/utils/runtime-config.js';
import { inferIntent, extractTechnicalAliases } from '../src/utils/query-extraction.js';
import { smartReadBatch } from '../src/tools/smart-read-batch.js';
import { smartContext } from '../src/tools/smart-context.js';
import { smartSearch } from '../src/tools/smart-search.js';
import { countTokens } from '../src/tokenCounter.js';

const serialized = value => countTokens(JSON.stringify(value));
const fixture = async cb => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-v22-'));
  const prev = projectRoot;
  setProjectRoot(root);
  try {
    const write = (file, content) => {
      const absolute = path.join(root, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
    };
    await cb(write, root);
  } finally {
    setProjectRoot(prev);
    fs.rmSync(root, { recursive: true, force: true });
  }
};

test('intent classification avoids partial keyword matches', () => {
  for (const prompt of ['Inspect refreshAccessToken', 'Check pricing logic', 'Revisa refreshAccessToken dentro de src/auth/token.ts']) {
    assert.equal(inferIntent(prompt), 'explore', prompt);
  }
  assert.equal(inferIntent('Write tests for refreshAccessToken'), 'tests');
  assert.equal(inferIntent('Configure CI'), 'config');
  assert.equal(inferIntent('Corrige la validación del token'), 'debug');
});

test('technical aliases are bounded and not treated as original literal matches', () => {
  assert.deepEqual(extractTechnicalAliases('renovación del token de acceso al recuperar sesión caducada'), ['refresh','access','restore','session','expired']);
  assert.ok(extractTechnicalAliases('renouvellement utilisateur').includes('refresh'));
  assert.ok(extractTechnicalAliases('sessão e acesso').includes('session'));
  assert.ok(extractTechnicalAliases('Benutzer Anmeldung').includes('login'));
});

test('batch response budget applies even to the first full read and returns useful content', () => fixture(async write => {
  write('large.js', Array.from({length: 150}, (_, i) => `export function helper${i}() { return ${i}; }`).join('\n'));
  write('small.js', 'export function small() { return 1; }');
  const batch = await smartReadBatch({files:[{path:'large.js',mode:'full'},{path:'small.js',mode:'full'}],maxTokens:300});
  assert.ok(serialized(batch) <= 300, serialized(batch));
  assert.ok(batch.results.some(item=>item.content?.length), JSON.stringify(batch));
  assert.ok(batch.metrics.totalTokens <= 300);
  const tiny = await smartReadBatch({files:[{path:'large.js',mode:'full'}],maxTokens:25});
  assert.ok(serialized(tiny) <= 25 || tiny.success === false);
}));

test('context budget includes envelope and retains primary code', () => fixture(async write => {
  write('src/token.js', 'export function refreshAccessToken(expiresAt, now) { return expiresAt <= now; }');
  const result = await smartContext({task:'Inspect refreshAccessToken',detail:'minimal',maxTokens:300});
  assert.ok(serialized(result)<=300, serialized(result));
  assert.ok(result.context.some(item=>item.file==='src/token.js'));
  assert.ok(result.context.some(item=>item.content?.includes('refreshAccessToken')));
}));

test('Spanish natural language retrieves source and related session without explicit symbols', () => fixture(async write => {
  write('src/auth/token.ts', 'export function refreshAccessToken(expiresAt: number, now: number) { return expiresAt <= now; }');
  write('src/auth/session.ts', "import {refreshAccessToken} from './token';\nexport function restoreSession(expiration: number) { return refreshAccessToken(expiration, Date.now()); }");
  const ctx=await smartContext({task:'Corrige la renovación del token de acceso al recuperar una sesión caducada',maxTokens:2000});
  assert.ok(ctx.context.some(item=>item.file==='src/auth/token.ts'));
  assert.ok(ctx.context.some(item=>item.file==='src/auth/session.ts'));
}));

test('unmatched context explicitly reports no context, not a clean result', () => fixture(async write => {
  write('src/one.js','export const one = 1;');
  const ctx=await smartContext({task:'UnobtainableUniqueSymbol',maxTokens:1000});
  assert.equal(ctx.retrievalStatus,'no_context');
  assert.ok(ctx.hints.some(hint=>hint.includes('no code was inspected')));
}));

test('tiny search budgets return an explicit error, not oversized successful empty results', () => fixture(async write => {
  write('src/one.js', 'export const helper = 1;');
  const result=await smartSearch({query:'helper',maxTokens:30});
  assert.ok(serialized(result)<=30 || result.success===false);
  assert.equal(result.success,false);
}));

test('package bin entrypoint is discovered without fabricating source matches', () => fixture(async write => {
  write('package.json', JSON.stringify({name:'example',bin:{'example-server':'scripts/start.js'}}));
  write('scripts/start.js','export function boot() { return true; }');
  const result=await smartSearch({query:'example-server',mode:'balanced'});
  const first=result.topFiles[0];
  assert.ok(first.file.endsWith('/scripts/start.js'));
  assert.equal(first.count,0);
  assert.equal(first.matchedBy,'manifestEntry');
  const ctx=await smartContext({task:'Where is the main server entry point?',maxTokens:1500});
  assert.ok(ctx.context.some(item=>item.file==='scripts/start.js' && item.role==='primary'));
}));

test('evaluation artifacts do not beat source definition, explicit paths still win', () => fixture(async write => {
  write('src/parse.js','export function parseInvoice(value) { return value; }');
  write('evals/corpus/tasks.json', JSON.stringify(Array.from({length:50},()=>({query:'parseInvoice',description:'parseInvoice'}))));
  const ctx=await smartContext({task:'Inspect parseInvoice',maxTokens:1500});
  assert.equal(ctx.context.find(item=>item.role==='primary')?.file,'src/parse.js');
  const explicit=await smartContext({task:'Review evals/corpus/tasks.json',maxTokens:1500});
  assert.equal(explicit.context.find(item=>item.role==='primary')?.file,'evals/corpus/tasks.json');
}));

test('zero-hit retrieval tries a bounded unused term and labels the retry', () => fixture(async write => {
  write('src/target.js', 'export function zebra() { return 1; }');
  const ctx=await smartContext({task:'qqqqqqqq aaaaaaaa bbbbbbbb cccccccc dddddddd eeeeeeee ffffffff zebra',maxTokens:2000});
  assert.equal(ctx.retrievalFallback?.reason,'no_initial_hits');
  assert.ok(ctx.retrievalFallback.queries.length <= 4);
  assert.ok(ctx.context.some(item=>item.file==='src/target.js'));
}));
