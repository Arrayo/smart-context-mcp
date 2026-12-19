import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './paths.js';

const assertInsideProject = (fullPath, root = projectRoot) => {
  const relative = path.relative(root, fullPath);

  if ((relative === '..' || relative.startsWith('..' + path.sep)) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes project root: ${fullPath}`);
  }
};

export const resolveSafePath = (inputPath = '.', root = projectRoot) => {
  const fullPath = path.resolve(root, inputPath);
  assertInsideProject(fullPath, root);
  const actualRoot = fs.realpathSync(root);
  let ancestor = fullPath;
  while (true) {
    try {
      // lstat also detects dangling symlinks: fail closed rather than treating
      // them as a missing future file.
      fs.lstatSync(ancestor);
      assertInsideProject(fs.realpathSync(ancestor), actualRoot);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error(`Unresolved symbolic link: ${ancestor}`);
      } catch (linkError) {
        if (linkError.code !== 'ENOENT') throw linkError;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  return fullPath;
};

const BINARY_CHECK_BYTES = 8192;

export const isBinaryBuffer = (buffer) => {
  const length = Math.min(buffer.length, BINARY_CHECK_BYTES);

  for (let i = 0; i < length; i++) {
    const byte = buffer[i];
    if (byte === 0) return true;
    if (byte < 8 && byte !== 7) return true;
  }

  return false;
};

export const isDockerfile = (filePath) => {
  const baseName = path.basename(filePath).toLowerCase();
  return baseName === 'dockerfile' || baseName.startsWith('dockerfile.');
};

export const readTextFile = (inputPath, root = projectRoot) => {
  const fullPath = resolveSafePath(inputPath, root);
  const raw = fs.readFileSync(fullPath);

  if (isBinaryBuffer(raw)) {
    throw new Error(`Binary file, cannot read as text: ${fullPath}`);
  }

  return { fullPath, content: raw.toString('utf8') };
};

export const writeTextFile = (inputPath, content, root = projectRoot) => {
  const fullPath = resolveSafePath(inputPath, root);
  fs.writeFileSync(fullPath, content, 'utf8');
  return fullPath;
};
