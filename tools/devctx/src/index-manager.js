import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './utils/paths.js';
import { loadIndexForQuery, buildIndexIncremental, persistIndex } from './index.js';
import { snapshotWorkingTree } from './utils/test-evidence.js';
import { execFileSync } from 'node:child_process';

const INDEX_FRESHNESS_MS = 24 * 60 * 60 * 1000;

const resolveMetadataPath = (root = projectRoot) => {
  return path.join(root, '.devctx', 'index-meta.json');
};

const loadIndexMetadata = (root = projectRoot) => {
  try {
    const metaPath = resolveMetadataPath(root);
    const raw = fs.readFileSync(metaPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const saveIndexMetadata = (meta, root = projectRoot) => {
  try {
    const metaPath = resolveMetadataPath(root);
    const dir = path.dirname(metaPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  } catch (error) {
    process.stderr.write(`[devctx] Failed to save index metadata: ${error.message}\n`);
  }
};

const getGitHead = (root = projectRoot) => {
  // Resolve the ref, not merely the contents of .git/HEAD (which do not
  // change on commits to the same branch). Works with linked worktrees.
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
    }).trim() || null;
  } catch { return null; }
};

const isIndexFresh = (meta, root = projectRoot) => {
  if (!meta?.builtAt || Date.now() - meta.builtAt >= (root === projectRoot ? INDEX_FRESHNESS_MS : 2000)) return false;
  return getGitHead(root) === meta.gitHead;
};

const log = (message) => {
  process.stderr.write(`[devctx] ${message}\n`);
};

const buildsByRoot = new Map();

export const ensureIndexReady = async (options = {}) => {
  const { force = false, root = projectRoot, reviewSnapshot } = options;
  const key = path.resolve(root);
  const running = buildsByRoot.get(key);
  if (running) return running;
  const metadata=loadIndexMetadata(root);
  if(reviewSnapshot&&loadIndexForQuery(root)?.reviewSnapshot===reviewSnapshot)return {status:'ready',cached:true};
  if (!force && !reviewSnapshot && loadIndexForQuery(root) && isIndexFresh(metadata, root)) {
    return { status: 'ready', cached: true };
  }

  // Register before building so concurrent searches share the same work.
  // The parser currently runs synchronously; do not pretend Promise.race
  // can cancel it. A time limit requires a worker, not a lingering timer.
  const build = Promise.resolve().then(async () => {
    log('Building search index...');
    try {
      const { index, stats } = buildIndexIncremental(root);
      delete index.reviewSnapshot;
      if(reviewSnapshot&&snapshotWorkingTree(root).hash===reviewSnapshot)index.reviewSnapshot=reviewSnapshot;
      if (!await persistIndex(index, root)) throw new Error('Could not persist index');
      const fileCount = Object.keys(index.files).length;
      saveIndexMetadata({ builtAt: Date.now(), gitHead: getGitHead(root), fileCount, version: index.version }, root);
      log('Index ready');
      return { status: 'built', cached: false, fileCount, stats };
    } catch (error) {
      log(`Index build failed: ${error.message}`);
      return { status: 'fallback', error: error.message };
    }
  }).finally(() => buildsByRoot.delete(key));
  buildsByRoot.set(key, build);
  return build;
};

export const getIndexStatus = (root = projectRoot) => {
  const index = loadIndexForQuery(root);
  if (!index) return { available: false, fresh: false, reason: 'not_built' };
  const meta = loadIndexMetadata(root);
  return { available: true, fresh: isIndexFresh(meta, root), builtAt: meta?.builtAt,
    fileCount: meta?.fileCount, age: meta?.builtAt ? Date.now() - meta.builtAt : null };
};

export const triggerBackgroundIndexBuild = ({ root = projectRoot } = {}) => {
  const status = getIndexStatus(root);
  if (status.available && status.fresh) return Promise.resolve({ status: 'fresh', cached: true });
  return ensureIndexReady({ root });
};
