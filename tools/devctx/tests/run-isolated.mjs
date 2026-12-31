import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Source tests must never inspect or write a developer's actual memory,
// agent configuration, or custom database overrides.
const directory = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devctx-test-home-'));
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.toUpperCase().startsWith('DEVCTX_') &&
    !['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR'].includes(key.toUpperCase())));
Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') });
const core = process.argv.includes('--core');
const files = fs.readdirSync(directory)
  .filter(name => name.endsWith('.test.js') && (!core || name.startsWith('core-28')))
  .sort()
  .map(name => path.join(directory, name));
try {
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files],
    { cwd: path.dirname(directory), env, stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
