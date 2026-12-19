import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectWorkspaceScope } from '../src/workspace-scope.js';
import { smartContext } from '../src/tools/smart-context.js';
import { setProjectRoot, projectRoot } from '../src/utils/paths.js';
import { buildIndex, buildIndexIncremental, persistIndex, loadIndexForQuery, queryRelated } from '../src/index.js';
import { ensureIndexReady } from '../src/index-manager.js';

const fixture = () => fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-scope-'));
const project = (root, name) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.writeFileSync(path.join(dir, 'api.js'), 'export function loadUser() { return 1; }');
  return dir;
};

test('scope is explicit, safe, and does not choose between multiple projects', () => {
  const root = fixture();
  try {
    const a = project(root, 'apps/user-service');
    const b = project(root, 'services/billing-service');
    assert.equal(selectWorkspaceScope({ root, task: 'Fix loadUser in user-service' }), a);
    assert.equal(selectWorkspaceScope({ root, task: 'Fix services/billing-service/api.js' }), b);
    assert.equal(selectWorkspaceScope({ root, task: 'Fix loadUser', entryFile: 'apps/user-service/api.js' }), a);
    assert.equal(selectWorkspaceScope({ root, task: 'compare user-service and billing-service' }), root);
    assert.equal(selectWorkspaceScope({ root, task: 'Fix loadUser' }), root);
    assert.equal(selectWorkspaceScope({ root, task: 'Fix user-service', diff: true }), root);
    assert.equal(selectWorkspaceScope({ root, task: 'across all projects: user-service' }), root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scoped context uses workspace-relative paths and avoids an unrelated index', async () => {
  const root = fixture();
  const previous = projectRoot;
  try {
    const a = project(root, 'apps/user-service');
    const b = project(root, 'apps/billing-service');
    setProjectRoot(root);
    const result = await smartContext({ task: 'Fix loadUser in user-service', maxTokens: 4000 });
    assert.equal(result.workspaceScope, 'apps/user-service');
    assert.ok(result.context.some(item => item.file === 'apps/user-service/api.js'));
    assert.ok(result.context.every(item => item.file.startsWith('apps/user-service/')));
    assert.ok(fs.existsSync(path.join(a, '.devctx/index.json')));
    assert.equal(fs.existsSync(path.join(b, '.devctx/index.json')), false);
    assert.equal(fs.existsSync(path.join(root, '.devctx/index.json')), false);
  } finally {
    setProjectRoot(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('incremental graph gains and loses edges for unchanged importers', async () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'a.js'), "import { b } from './b.js'; export const a = b;");
    await persistIndex(buildIndex(root), root);
    const first = loadIndexForQuery(root);
    assert.equal(loadIndexForQuery(root), first);
    assert.deepEqual(queryRelated(first, 'a.js').imports, []);
    fs.writeFileSync(path.join(root, 'b.js'), 'export const b = 1;');
    let result = buildIndexIncremental(root);
    assert.deepEqual(queryRelated(result.index, 'a.js').imports, ['b.js']);
    assert.equal(result.stats.unchanged, 1);
    await persistIndex(result.index, root);
    assert.notEqual(loadIndexForQuery(root), first);
    fs.unlinkSync(path.join(root, 'b.js'));
    result = buildIndexIncremental(root);
    assert.deepEqual(queryRelated(result.index, 'a.js').imports, []);
    assert.deepEqual(result.index.graph, buildIndex(root).graph);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('concurrent indexing isolates roots and shares work within a root', async () => {
  const root = fixture();
  try {
    const a = project(root, 'a');
    const b = project(root, 'b');
    const [one, two, three] = await Promise.all([
      ensureIndexReady({ root: a }), ensureIndexReady({ root: b }), ensureIndexReady({ root: a }),
    ]);
    assert.equal(one.status, 'built');
    assert.equal(two.status, 'built');
    assert.equal(one, three);
    assert.ok(loadIndexForQuery(a).files['api.js']);
    assert.ok(loadIndexForQuery(b).files['api.js']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('dependency lookup suggests existing manifests without inventing a text match', async () => {
  const { smartSearch } = await import('../src/tools/smart-search.js');
  const root = fixture();
  const previous = projectRoot;
  try {
    project(root, '.');
    setProjectRoot(root);
    for (const _testForceWalk of [false, true]) {
      const result = await smartSearch({ query: 'dependencies', _testForceWalk });
      assert.equal(result.totalMatches, 0);
      assert.equal(result.retrievalConfidence, 'low');
      assert.equal(result.topFiles[0].matchedBy, 'manifest');
      assert.equal(result.topFiles[0].file, path.join(root, 'package.json'));
      assert.match(result.matches, /No literal matches/);
    }
    const exact = await smartSearch({ query: 'dependencies', mode: 'needle' });
    assert.equal(exact.topFiles.length, 0);
    assert.equal(exact.retrievalConfidence, 'none');
  } finally { setProjectRoot(previous); fs.rmSync(root, { recursive: true, force: true }); }
});
