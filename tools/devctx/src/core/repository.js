import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { projectRoot } from '../utils/runtime-config.js';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const git = (root, args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf8', timeout: process.env.DEVCTX_HOOK==='1'?800:5000, maxBuffer: 8 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'ignore'],
});
const tryGit = (root, args) => { try { return git(root, args).trim(); } catch { return null; } };
export const repository = (start) => {
  let workingRoot=fs.realpathSync(start??projectRoot);
  // A managed project config can travel with a linked worktree. Prefer
  // its launch directory only when Git proves it is the same repository;
  // an unrelated CWD must never redirect the configured project's memory.
  if(start===undefined&&(process.argv.includes('--prefer-cwd-worktree')||process.env.DEVCTX_PREFER_CWD_WORKTREE==='true')) {
    const cwd=fs.realpathSync(process.cwd());
    if(cwd!==workingRoot) {
      const configuredCommon=tryGit(workingRoot,['rev-parse','--path-format=absolute','--git-common-dir']);
      const currentCommon=tryGit(cwd,['rev-parse','--path-format=absolute','--git-common-dir']);
      if(configuredCommon&&currentCommon&&fs.realpathSync(configuredCommon)===fs.realpathSync(currentCommon))workingRoot=cwd;
    }
  }
  const top = tryGit(workingRoot, ['rev-parse', '--show-toplevel']);
  if(!top) {
    for(let candidate=workingRoot;;candidate=path.dirname(candidate)) {
      if(fs.existsSync(path.join(candidate,'.git'))) throw new Error('Git repository detected but Git root cannot be resolved; refusing isolated memory.');
      if(candidate===path.dirname(candidate))break;
    }
  }
  const root = top ? fs.realpathSync(top) : workingRoot;
  const common = top && tryGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (top && !common) throw new Error('Git common directory unavailable; refusing to create isolated memory.');
  const commonDir = common ? fs.realpathSync(common) : null;
  const branch = commonDir ? tryGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : null;
  const head = commonDir ? tryGit(root, ['rev-parse', '--verify', 'HEAD']) : null;
  const worktrees = commonDir ? git(root, ['worktree', 'list', '--porcelain', '-z']).split('\0')
    .filter(field => field.startsWith('worktree ')).map(field => field.slice(9))
    .filter(candidate => fs.existsSync(candidate)).map(candidate => fs.realpathSync(candidate)) : [root];
  const stateDir = commonDir ? path.join(commonDir, 'devctx') : path.join(root, '.devctx');
  return { root, commonDir, branch, head, worktrees: [...new Set([root, ...worktrees])],
    legacyRoots:[...new Set([workingRoot,root,...worktrees])],
    stateFile: process.env.DEVCTX_CORE_DB_PATH || path.join(stateDir, 'memory-2.8.sqlite'),
    globalFile: process.env.DEVCTX_CORE_GLOBAL_DB || path.join(os.homedir(), '.devctx', 'memory-2.8-global.sqlite'),
    globalLegacy: process.env.DEVCTX_GLOBAL_DB || path.join(os.homedir(), '.devctx', 'global.db'),
    globalEnabled: /^(1|true|yes|on)$/i.test(process.env.DEVCTX_GLOBAL_MEMORY || ''),
  };
};

export const safeRelative = (root, value) => {
  if (typeof value !== 'string' || !value || path.isAbsolute(value)) throw new Error('Use repository-relative file paths.');
  const absolute = path.resolve(root, value);
  const relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('File is outside the repository.');
  let current = absolute;
  while (!fs.existsSync(current) && current !== path.dirname(current)) {
    // A dangling symlink is still an unsafe path component.
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error('File contains a dangling symlink.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    current = path.dirname(current);
  }
  const real = path.relative(root, fs.realpathSync(current));
  if (real === '..' || real.startsWith('..' + path.sep) || path.isAbsolute(real)) throw new Error('File resolves outside the repository.');
  return relative.split(path.sep).join('/');
};
export const fingerprintFiles = (root, files) => {
  const hashes = {};
  for (const file of files) {
    try {
      const absolute = path.join(root, safeRelative(root, file));
      const stat = fs.statSync(absolute);
      if (stat.isFile() && stat.size <= 4 * 1024 * 1024) hashes[file] = digest(fs.readFileSync(absolute));
    } catch { /* Missing/unreadable files are explicitly unverified. */ }
  }
  return hashes;
};
