import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './utils/fs.js';

const manifests = ['.git', 'package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'Gemfile', 'Makefile'];
const containers = ['', 'apps', 'packages', 'services', 'projects', 'libs'];

export const findProject = (root, candidate) => {
  try {
    let dir = resolveSafePath(candidate, root);
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) dir = path.dirname(dir);
    while (dir !== root) {
      if (manifests.some(marker => fs.existsSync(path.join(dir, marker)))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* not a local project */ }
  return null;
};

// Route only explicit, unambiguous references. No recursive project discovery
// is needed even if the workspace contains thousands of unrelated repositories.
export const selectWorkspaceScope = ({ root, task = '', entryFile, diff, prefetch, workingDirectory } = {}) => {
  root = path.resolve(root);
  if (diff || prefetch || process.env.DEVCTX_INDEX_DIR) return root;
  if (/\b(?:across|all projects|cross.project|todos los proyectos|entre proyectos)\b/i.test(task)) return root;
  const candidates = new Set();
  if (entryFile) {
    const found = findProject(root, entryFile);
    if (found) candidates.add(found);
  }
  const tokens = String(task).match(/[\w@.-]+(?:[/\\][\w@.-]+)+|[\w][\w.-]*/g) ?? [];
  for (const token of new Set(tokens.slice(0, 100))) {
    const segment = token.replace(/\\/g, '/').replace(/[.,]+$/, '');
    if (segment.includes('/')) {
      const found = findProject(root, segment);
      if (found) candidates.add(found);
    } else if (segment.includes('-') || /\b(?:project|proyecto|package|paquete|service|servicio)\s+/i.test(task)) {
      for (const container of containers) {
        const found = findProject(root, path.join(container, segment));
        if (found) candidates.add(found);
      }
    }
    if (candidates.size > 1) return root;
  }
  if (candidates.size === 1) return [...candidates][0];
  if (workingDirectory) {
    const relative = path.relative(root, path.resolve(workingDirectory));
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      return findProject(root, relative) ?? root;
    }
  }
  return root;
};
