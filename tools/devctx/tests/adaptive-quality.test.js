import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inferIntent, extractSearchQueries } from '../src/utils/query-extraction.js';
import { smartRead, clearReadCache } from '../src/tools/smart-read.js';
import { smartReadBatch } from '../src/tools/smart-read-batch.js';
import { smartContext } from '../src/tools/smart-context.js';
import { consumeTokenBudget, clearTaskBudgets } from '../src/utils/task-budget.js';
import { countTokens } from '../src/tokenCounter.js';
import { mergeTaskSizeMetrics } from '../evals/kpi-utils.js';
import { projectRoot, setProjectRoot } from '../src/utils/runtime-config.js';

test('natural Spanish prompts select the existing intent and exclude instruction words', () => {
  assert.equal(inferIntent('Corrige el fallo de refreshToken'), 'debug');
  assert.equal(inferIntent('Añade la función createInvoice'), 'implementation');
  assert.equal(inferIntent('Escribe pruebas para UserService'), 'tests');
  assert.equal(inferIntent('Explica el flujo de UserService'), 'docs');
  assert.equal(inferIntent('Configura el entorno de producción'), 'config');
  assert.equal(extractSearchQueries('Añade un método a UserService').includes('UserService'), true);
  assert.equal(extractSearchQueries('Añade un método a UserService').includes('añade'), false);
});

test('KPI means weight source sample sizes and ignore absent measurements', () => {
  assert.deepEqual(mergeTaskSizeMetrics(
    { short: { count: 9, avgTokens: 100, avgLatencyMs: 200 } },
    { short: { count: 1, avgTokens: 1000 } },
  ), { short: { count: 10, avgTokens: 190, avgLatencyMs: 200 } });
});

test('read cache distinguishes outline selectors and same-mtime edits; read budgets cannot reopen', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-quality-'));
  const prev = projectRoot;
  setProjectRoot(root);
  clearReadCache();
  clearTaskBudgets();
  const file = path.join(root, 'sample.js');
  const firstText = 'export function firstAlpha() { return 1; }\nexport function secondBeta() { return 2; }\n';
  fs.writeFileSync(file, firstText);
  try {
    const first = await smartRead({ filePath: file, mode: 'outline', startLine: 1, endLine: 1 });
    const second = await smartRead({ filePath: file, mode: 'outline', startLine: 2, endLine: 2 });
    assert.match(first.content, /firstAlpha/);
    assert.match(second.content, /secondBeta/);
    assert.doesNotMatch(second.content, /firstAlpha/);
    const full = await smartRead({ filePath: file, mode: 'outline' });
    assert.match(full.content, /firstAlpha/);
    assert.match(full.content, /secondBeta/);
    const stat = fs.statSync(file);
    fs.writeFileSync(file, firstText.replace('firstAlpha', 'freshAlpha'));
    fs.utimesSync(file, stat.atime, stat.mtime);
    const modified = await smartRead({ filePath: file, mode: 'outline' });
    assert.match(modified.content, /freshAlpha/);
    assert.doesNotMatch(modified.content, /firstAlpha/);

    const small = await smartRead({ filePath: file, mode: 'full', maxTokens: 1 });
    assert.ok(countTokens(small.content) <= 1);
    assert.equal(small.budgetApplied, true);

    const budget = { id: 'exhausted-quality', maxTokens: 1 };
    consumeTokenBudget({ tokenBudget: budget, usedTokens: 1 });
    const exhausted = await smartRead({ filePath: file, mode: 'full', tokenBudget: budget });
    assert.equal(exhausted.content, '');
    assert.equal(exhausted.remainingBudget, 0);
    const context = await smartContext({ task: 'inspect freshAlpha', tokenBudget: budget });
    assert.deepEqual(context.context, []);
    assert.equal(context.remainingBudget, 0);

    const batch = await smartReadBatch({ files: [{ path: file, mode: 'outline' }], includeMetrics: true });
    assert.ok(batch.results[0].metrics.rawTokens > 0);
    const normal = await smartReadBatch({ files: [{ path: file, mode: 'outline' }] });
    assert.equal(normal.results[0].metrics, undefined);
  } finally {
    setProjectRoot(prev);
    clearReadCache();
    clearTaskBudgets();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
