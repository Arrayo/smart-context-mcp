import { spawnSync } from 'node:child_process';

// The complete source suite includes the optional navigation module.
// A missing binary is an environment error, not dozens of failed assertions.
const missing = ['git', 'rg'].filter(command =>
  spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 5000 }).status !== 0
);
if (missing.length) {
  console.error('Cannot run the full DevCtx test suite. Missing/unavailable: ' + missing.join(', ') + '.');
  if (missing.includes('rg')) console.error('Install ripgrep (e.g. sudo apt install ripgrep on Ubuntu/WSL) before running npm test or npm publish. The core runtime and npm run test:core do not require ripgrep.');
  if (missing.includes('git')) console.error('Install Git and make it available on PATH.');
  process.exitCode = 1;
}
