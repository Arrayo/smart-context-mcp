import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const run = promisify(execFile);

export const findGitRoot = (cwd) => {
  try {
    return path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim());
  } catch {
    return null;
  }
};

export const resolveGitRef = async (ref, cwd) => {
  if (typeof ref !== 'string' || !ref.trim() || ref.startsWith('-') || /[\0\r\n]/.test(ref)) {
    throw new Error('Invalid ref');
  }
  if (!findGitRoot(cwd)) throw new Error('Not a Git repository; select a Git working tree.');
  try {
    // A single argument, with leading option syntax already rejected above.
    // Avoid requiring newer rev-parse options on older Git installations.
    const { stdout } = await run('git', ['rev-parse', '--verify', ref + '^{commit}'], {
      cwd, timeout: 10000,
    });
    const sha = stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Invalid commit ID');
    return sha;
  } catch {
    throw new Error('Invalid ref: ' + ref);
  }
};
