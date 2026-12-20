#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log('Usage: smart-context-server [--project-root <directory>]\nStarts the MCP server over stdio (requires Node.js 22+).\nOptions: --help, --version, --project-root <directory>');
} else if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(pkg.version);
} else {
  const { runDevctxServer } = await import('../src/server.js');
  await runDevctxServer();
}
