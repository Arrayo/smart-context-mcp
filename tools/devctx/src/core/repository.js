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
const tryGit = (root, args, run=git) => { try { return run(root, args).trim(); } catch { return null; } };
const gitPath = (root,args,run) => {
  try {
    // Older Git versions already expose --git-common-dir, but may return
    // a path relative to the invocation directory. Preserve spaces in paths.
    const value=run(root,args).replace(/\r?\n$/,'');
    return value?fs.realpathSync(path.resolve(root,value)):null;
  } catch { return null; }
};
const commonDirectory=(root,run)=>gitPath(root,['rev-parse','--git-common-dir'],run);
const decodeLegacyPath=value=>{
  if(!value.startsWith('"'))return value;
  if(!value.endsWith('"'))throw new Error('Malformed quoted Git worktree path.');
  // With core.quotePath=false Unicode stays literal; Git still quotes control
  // characters and backslashes. Decode only the documented C-style escapes.
  const escapes={a:'\x07',b:'\b',t:'\t',n:'\n',v:'\v',f:'\f',r:'\r','"':'"','\\':'\\'};
  return value.slice(1,-1).replace(/\\(.)/gs,(_,escape)=>{
    if(!Object.hasOwn(escapes,escape))throw new Error('Unsupported quoted Git worktree path; upgrade Git for NUL-delimited paths.');
    return escapes[escape];
  });
};
const discoverWorktrees=(root,commonDir,run)=>{
  let paths;
  try {
    paths=run(root,['worktree','list','--porcelain','-z']).split('\0').filter(field=>field.startsWith('worktree ')).map(field=>field.slice(9));
  } catch(error) {
    // Git 2.25 supports porcelain output, but not its NUL terminator.
    // Fall back only for the unsupported-option exit status, never a timeout.
    if(error.status!==129)throw error;
    const records=run(root,['-c','core.quotePath=false','worktree','list','--porcelain']).split(/\r?\n\r?\n/).filter(record=>record.trim());
    paths=records.map(record=>{
      const [first,...fields]=record.split(/\r?\n/).filter(Boolean);
      if(!first?.startsWith('worktree ')||fields.some(field=>!/^(HEAD |branch |detached$|bare$|locked(?: |$)|prunable(?: |$))/.test(field)))
        throw new Error('Ambiguous legacy Git worktree listing; upgrade Git for NUL-delimited paths.');
      return decodeLegacyPath(first.slice(9));
    });
    // The line-delimited format is less robust than -z. Never migrate from
    // an unrelated directory, even if a stale worktree or path resembles one.
    paths=paths.filter(candidate=>path.isAbsolute(candidate)&&fs.existsSync(candidate)&&commonDirectory(candidate,run)===commonDir);
  }
  return paths.filter(candidate=>fs.existsSync(candidate)).map(candidate=>fs.realpathSync(candidate));
};
export const repository = (start,run=git) => {
  let workingRoot=fs.realpathSync(start??projectRoot);
  // A managed project config can travel with a linked worktree. Prefer
  // its launch directory only when Git proves it is the same repository;
  // an unrelated CWD must never redirect the configured project's memory.
  if(start===undefined&&(process.argv.includes('--prefer-cwd-worktree')||process.env.DEVCTX_PREFER_CWD_WORKTREE==='true')) {
    const cwd=fs.realpathSync(process.cwd());
    if(cwd!==workingRoot) {
      const configuredCommon=commonDirectory(workingRoot,run);
      const currentCommon=commonDirectory(cwd,run);
      if(configuredCommon&&currentCommon&&configuredCommon===currentCommon)workingRoot=cwd;
    }
  }
  const top = gitPath(workingRoot, ['rev-parse', '--show-toplevel'],run);
  if(!top) {
    for(let candidate=workingRoot;;candidate=path.dirname(candidate)) {
      if(fs.existsSync(path.join(candidate,'.git'))) throw new Error('Git repository detected but Git root cannot be resolved; refusing isolated memory.');
      if(candidate===path.dirname(candidate))break;
    }
  }
  const root = top || workingRoot;
  const commonDir = top ? commonDirectory(root,run) : null;
  if (top && !commonDir) throw new Error('Git common directory unavailable; refusing to create isolated memory.');
  const branch = commonDir ? tryGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'],run) : null;
  const head = commonDir ? tryGit(root, ['rev-parse', '--verify', 'HEAD'],run) : null;
  const worktrees = commonDir ? discoverWorktrees(root,commonDir,run) : [root];
  const configuredNamespace=process.env.DEVCTX_TICKET_NAMESPACE|| (commonDir?tryGit(root,['config','--local','--get','devctx.ticketNamespace'],run):null)||'default';
  if(!/^[A-Za-z0-9_.-]{1,80}$/.test(configuredNamespace))throw new Error('Invalid DevCtx ticket namespace.');
  const sharedFile=path.resolve(process.env.DEVCTX_SHARED_DB_PATH||(process.env.DEVCTX_CATALOG_DIR?path.join(process.env.DEVCTX_CATALOG_DIR,'shared-2.8.3.sqlite'):path.join(os.homedir(),'.devctx','shared-2.8.3.sqlite')));
  const stateDir = commonDir ? path.join(commonDir, 'devctx') : path.join(root, '.devctx');
  return { root, commonDir, branch, head, sharedFile,ticketNamespace:configuredNamespace, worktrees: [...new Set([root, ...worktrees])],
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
