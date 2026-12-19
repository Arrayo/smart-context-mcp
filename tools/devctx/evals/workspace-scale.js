/** Synthetic cold-scope and incremental-index benchmark. Run with node evals/workspace-scale.js [projects]. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { selectWorkspaceScope } from '../src/workspace-scope.js';
import { buildIndex, buildIndexIncremental, persistIndex, queryIndex } from '../src/index.js';

const count = Number(process.argv[2] ?? 15000);
assert.ok(Number.isInteger(count) && count > 0 && count <= 100000);
if (process.env.DEVCTX_INDEX_DIR) throw new Error('Unset DEVCTX_INDEX_DIR for the isolated benchmark');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-scale-'));
const measure = fn => {
  const started = performance.now();
  const result = fn();
  return { result, ms: Math.round(performance.now() - started) };
};

try {
  const { ms: setupMs } = measure(() => {
    for (let i = 0; i < count; i++) {
      const dir = path.join(root, 'projects', `project-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), '{}');
      fs.writeFileSync(path.join(dir, 'api.js'), `export function feature${i}() { return ${i}; }`);
    }
  });
  const task = `Fix feature${count - 1} in project-${count - 1}`;
  const scoped = measure(() => selectWorkspaceScope({ root, task }));
  assert.equal(scoped.result, path.join(root, 'projects', `project-${count - 1}`));
  const local = measure(() => buildIndex(scoped.result));
  assert.equal(Object.keys(local.result.files).length, 1);
  assert.equal(queryIndex(local.result, `feature${count - 1}`).length, 1);
  const global = measure(() => buildIndex(root));
  assert.equal(Object.keys(global.result.files).length, count);
  assert.equal(queryIndex(global.result, `feature${count - 1}`).length, 1);
  await persistIndex(global.result, root);
  const edits = Math.min(100, count);
  for (let i = 0; i < edits; i++) {
    fs.appendFileSync(path.join(root, 'projects', `project-${i}`, 'api.js'), '\nexport const edited = true;');
  }
  const incremental = measure(() => buildIndexIncremental(root));
  assert.equal(incremental.result.stats.reindexed, edits);
  assert.equal(incremental.result.stats.unchanged, count - edits);
  assert.equal(queryIndex(incremental.result.index, 'edited').length, edits);
  console.log(JSON.stringify({ projects: count, setupMs, routeMs: scoped.ms, scopedIndexMs: local.ms,
    globalIndexMs: global.ms, incrementalMs: incremental.ms, ...incremental.result.stats,
    peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }, null, 2));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
