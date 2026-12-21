import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectRoot, setProjectRoot } from '../src/utils/runtime-config.js';
import { smartSearch } from '../src/tools/smart-search.js';
import { smartContext } from '../src/tools/smart-context.js';
import { smartCode } from '../src/tools/smart-code.js';
import { selectWorkspaceScope } from '../src/workspace-scope.js';

const fixture = async callback => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-v24-'));
  const previous = projectRoot;
  setProjectRoot(root);
  const write = (file, content) => {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };
  try { await callback(write, root); }
  finally { setProjectRoot(previous); fs.rmSync(root, { recursive: true, force: true }); }
};

test('prose favors discriminative identifier, ignores stopwords and caps repeated common words', () => fixture(async (write, root) => {
  for (let i = 0; i < 36; i++) write('src/shared/file' + i + '.js', '// access link with the\n'.repeat(4));
  for (const file of ['routes', 'pathsService']) write('src/' + file + '.js', '// access link with the\n'.repeat(25));
  write('src/pages/orders/OrderMobileDetailPage.js', "import { useDetail } from './viewModel.js';\nexport function OrderMobileDetailPage() { return useDetail(); }");
  write('src/pages/orders/viewModel.js', 'export function useDetail() { return 1; }');
  const query = 'Where is the order mobile detail with access link?';
  const result = await smartSearch({ query, maxFiles: 50, _testIgnoreSessionSignals: true });
  assert.ok(result.topFiles[0].file.endsWith('OrderMobileDetailPage.js'), JSON.stringify(result.topFiles.slice(0, 3)));
  assert.equal(result.retrievalConfidence, 'high');
  const routes = result.topFiles.find(file => file.file === path.join(root, 'src/routes.js'));
  assert.equal(routes.scoreBreakdown.matchCountBoost, 0);
  assert.ok(routes.scoreBreakdown.termRelevance < 25);
  assert.ok(result.topFiles.every(file => !file.whyRanked.includes('with the')));
  const literal = await smartSearch({ query: 'with the', mode: 'needle' });
  assert.ok(literal.totalMatches > 0);
  const ctx = await smartContext({ task: query, maxTokens: 4000 });
  assert.ok(ctx.context.some(file => file.file.endsWith('OrderMobileDetailPage.js') && file.role === 'primary'), JSON.stringify(ctx.context));
  assert.ok(ctx.context.some(file => file.file.endsWith('viewModel.js')));
  assert.ok(!ctx.context.some(file => file.file.endsWith('routes.js') || file.file.endsWith('pathsService.js')), JSON.stringify(ctx.context));
}));

test('rare terms outweigh common terms, even without identifier evidence', () => fixture(async write => {
  for (let i = 0; i < 20; i++) write('src/common' + i + '.js', '// access\n'.repeat(40));
  write('src/target.js', '// quarantine');
  const result = await smartSearch({ query: 'quarantine and access', maxFiles: 30, _testIgnoreSessionSignals: true });
  assert.ok(result.topFiles[0].file.endsWith('target.js'));
  assert.ok(result.topFiles[0].scoreBreakdown.termRelevance > result.topFiles[1].scoreBreakdown.termRelevance);
}));

test('similar names are ambiguous; folders complement the basename', () => fixture(async write => {
  write('src/order/mobile/DetailPage.js', 'export function DetailPage() {}');
  write('src/mobile/order/DetailPage.js', 'export function DetailPage() {}');
  const result = await smartSearch({ query: 'order mobile detail' });
  assert.equal(result.topFiles.length, 2);
  assert.notEqual(result.retrievalConfidence, 'high');
  assert.ok(result.topFiles.every(file => file.scoreBreakdown.identifierWords > 0));
}));

test('JavaScript diagnostics disclose unchecked types, honor jsconfig and @ts-check', () => fixture(async (write, root) => {
  write('unchecked.js', '/** @type {number} */\nexport const price = "wrong";');
  write('checked.js', '// @ts-check\n/** @type {number} */\nexport const price = "wrong";');
  let result = await smartCode({ action: 'diagnostics', filePath: 'unchecked.js', cwd: root });
  assert.equal(result.diagnosticCoverage.types, 'disabled');
  assert.ok(result.warnings.length);
  result = await smartCode({ action: 'diagnostics', filePath: 'checked.js', cwd: root });
  assert.equal(result.diagnosticCoverage.types, 'checked');
  assert.ok(result.total > 0, JSON.stringify(result));
  write('jsconfig.json', JSON.stringify({ compilerOptions: { checkJs: true } }));
  result = await smartCode({ action: 'diagnostics', filePath: 'unchecked.js', cwd: root });
  assert.equal(result.diagnosticCoverage.types, 'checked');
  assert.ok(result.total > 0, JSON.stringify(result));
  result = await smartCode({ action: 'diagnostics', filePath: 'missing.js', cwd: root });
  assert.equal(result.success, false);
}));

test('nearest app scope is automatic with an actual working directory and can be overridden', () => fixture(async (write, root) => {
  for (const app of ['a', 'b']) {
    write('apps/' + app + '/package.json', '{}');
    write('apps/' + app + '/src/detail.js', `export function findDetail() { return '${app}'; }`);
  }
  const cwd = path.join(root, 'apps/a/src');
  assert.equal(selectWorkspaceScope({ root, task: 'findDetail', workingDirectory: cwd }), path.join(root, 'apps/a'));
  assert.equal(selectWorkspaceScope({ root, task: 'across projects findDetail', workingDirectory: cwd }), root);
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    let result = await smartSearch({ query: 'findDetail' });
    assert.equal(result.workspaceScope, 'apps/a');
    assert.ok(result.topFiles.every(file => file.file.includes('/apps/a/')));
    result = await smartSearch({ query: 'findDetail', cwd: '.' });
    assert.ok(result.topFiles.some(file => file.file.includes('/apps/b/')));
    const ctx = await smartContext({ task: 'findDetail', maxTokens: 3000 });
    assert.equal(ctx.workspaceScope, 'apps/a');
    assert.ok(ctx.context.every(file => file.file.startsWith('apps/a/')));
  } finally { process.chdir(previous); }
}));
