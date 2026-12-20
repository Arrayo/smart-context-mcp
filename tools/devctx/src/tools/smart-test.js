import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadIndexForQuery, isTestFile, queryRelated } from '../index.js';
import { ensureIndexReady } from '../index-manager.js';
import { projectRoot } from '../utils/paths.js';
import { resolveSafePath } from '../utils/fs.js';
import { getChangedFiles } from './smart-context.js';
import { recordTestObservation } from '../project-learning.js';
import { scrubContent } from '../global-memory/scrub.js';
import { getRepoMutationSafety } from '../repo-safety.js';
import { smartShell } from './smart-shell.js';
import {
  getLastTestFailure,
  setLastTestFailure,
  clearLastTestFailure,
} from '../storage/sqlite.js';
import { recordToolUsage } from '../usage-feedback.js';
import { recordDecision, DECISION_REASONS, EXPECTED_BENEFITS } from '../decision-explainer.js';
import { recordDevctxOperation } from '../missed-opportunities.js';

const VALID_ACTIONS = new Set(['affected', 'run', 'last_failure']);
const DEFAULT_MAX_FILES = 50;
const DEFAULT_HOPS = 2;

const ALLOWED_RUNNERS = new Map([
  ['npm-test', 'npm test'],
  ['npm-run', 'npm run'],
  ['pnpm-test', 'pnpm test'],
  ['pnpm-run', 'pnpm run'],
  ['yarn-test', 'yarn test'],
  ['yarn-run', 'yarn run'],
  ['bun-test', 'bun test'],
  ['bun-run', 'bun run'],
  ['node-test', 'node --test'],
  ['vitest', 'vitest run'],
  ['jest', 'jest --runInBand'],
]);

const detectAffectedTests = (index, changedFiles, { maxHops = DEFAULT_HOPS, maxFiles = DEFAULT_MAX_FILES } = {}) => {
  if (!index?.files) return { tests: [], reachableFrom: {}, expanded: new Set() };

  const expanded = new Set();
  const reachableFrom = {};
  const queue = changedFiles.map((file) => ({ file, depth: 0, origin: file }));

  while (queue.length > 0 && expanded.size < maxFiles * 4) {
    const { file, depth, origin } = queue.shift();
    if (expanded.has(file)) continue;
    expanded.add(file);

    if (!reachableFrom[file]) reachableFrom[file] = origin;

    if (depth >= maxHops) continue;

    const related = queryRelated(index, file);
    for (const next of [...related.importedBy, ...related.tests]) {
      if (!expanded.has(next)) queue.push({ file: next, depth: depth + 1, origin });
    }
  }

  const tests = [...expanded].filter((rel) => isTestFile(rel)).slice(0, maxFiles);
  return { tests, reachableFrom, expanded };
};

const buildShellCommand = ({ runner, script, files }) => {
  const base = ALLOWED_RUNNERS.get(runner);
  if (!base) throw new Error(`runner not allowed: ${runner}`);

  const sanitizeArg = (arg) => {
    if (!arg || typeof arg !== 'string') return null;
    if (/[\s"';|&`$<>\\]/.test(arg)) return null;
    if (arg.includes('..') || arg.startsWith('-')) return null;
    return arg;
  };

  const parts = [base];

  if ((runner === 'npm-run' || runner === 'pnpm-run' || runner === 'yarn-run' || runner === 'bun-run')) {
    const safeScript = sanitizeArg(script);
    if (!safeScript) throw new Error(`invalid script: ${script}`);
    parts.push(safeScript);
  }

  if (Array.isArray(files) && files.length > 0) {
    const safeFiles = files.map(sanitizeArg).filter(Boolean);
    if (safeFiles.length !== files.length) throw new Error('one or more file targets contain unsafe characters');
    if (safeFiles.length > 0) {
      for (const file of safeFiles) {
        if (!fs.statSync(resolveSafePath(file, projectRoot)).isFile()) throw new Error('Test target must be an existing file');
      }
      parts.push(...(runner.startsWith('npm-') ? ['--'] : []), ...safeFiles);
    }
  }

  return parts.join(' ');
};

const parseFailureFromOutput = (output) => {
  if (typeof output !== 'string') return [];
  const lines = output.split(/\r?\n/);
  const failures = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^not ok\s+\d+/i.test(line) || /^\s*[✗✖]\s+/.test(line) || /\bFAIL\b/.test(line)) {
      const context = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 4)).join('\n');
      failures.push({ line: i + 1, context: context.slice(0, 400) });
      if (failures.length >= 5) break;
    }
  }

  return failures;
};

const runAffected = async ({ diff, ref, files, maxHops, maxFiles }) => {
  const root = projectRoot;
  let changed;
  if (files !== undefined) {
    if (diff !== undefined || ref !== undefined) return { success: false, action: 'affected', error: 'Use either explicit files or a Git diff/ref, not both.' };
    if (!Array.isArray(files) || files.length === 0 || files.length > 200) return { success: false, action: 'affected', error: 'Provide between 1 and 200 explicit files.' };
    try {
      const explicitFiles = files.map(file => {
        const absolute = resolveSafePath(file, root);
        if (!fs.statSync(absolute).isFile()) throw new Error(`Not a file: ${file}`);
        return path.relative(root, absolute).replace(/\\/g, '/');
      });
      changed = { files: [...new Set(explicitFiles)], deleted: [], ref: null };
    } catch (error) {
      return { success: false, action: 'affected', error: `Invalid explicit file: ${error.message}` };
    }
  } else {
    if (diff === false) return { success: false, action: 'affected', error: 'Affected analysis requires a Git diff or explicit files.' };
    if (typeof diff === 'string' && ref !== undefined && ref !== diff) return { success: false, action: 'affected', error: 'Conflicting diff and ref parameters.' };
    changed = await getChangedFiles(ref ?? (typeof diff === 'string' ? diff : 'HEAD'), root);
  }
  if (changed.error) return { success: false, action: 'affected', ref: changed.ref, error: changed.error };
  await ensureIndexReady({ root });
  const index = loadIndexForQuery(root);
  if (!index) {
    return { success: false, action: 'affected', error: 'index unavailable; run build_index first' };
  }


  const { tests, expanded } = detectAffectedTests(index, [...changed.files, ...changed.deleted], { maxHops, maxFiles });

  const explicitChangedTests = (changed.files ?? []).filter(isTestFile);
  const merged = [...new Set([...explicitChangedTests, ...tests])].filter(file => !changed.deleted.includes(file)).slice(0, maxFiles);

  recordToolUsage({ tool: 'smart_test', savedTokens: 0, target: 'affected' });
  recordDevctxOperation();
  recordDecision({
    tool: 'smart_test',
    action: 'list affected tests',
    reason: DECISION_REASONS.DIFF_ANALYSIS,
    alternative: 'Run full test suite (slow) or grep tests manually',
    expectedBenefit: `${EXPECTED_BENEFITS.TOKEN_SAVINGS(0)}, target only affected tests`,
    context: `${changed.files?.length ?? 0} changed → ${merged.length} affected tests`,
  });

  return {
    success: true,
    action: 'affected',
    ref: changed.ref ?? null,
    source: files !== undefined ? 'explicit_files' : 'git_diff',
    ...(changed.files.some(file => !index.files[file]) ? { warnings: ['Some input files are not indexed; affected-test analysis may be incomplete.'] } : {}),
    changedFiles: changed.files ?? [],
    deletedFiles: changed.deleted,
    affectedTests: merged,
    stats: {
      changedFiles: changed.files?.length ?? 0,
      expandedFiles: expanded.size,
      affectedTests: merged.length,
      maxHops: maxHops ?? DEFAULT_HOPS,
    },
    hints: merged.length === 0
      ? [changed.deleted.length ? 'Deleted files may have callers missing from the current graph; run the full suite.' : 'No affected tests detected; consider running the full suite or inspect graph coverage.']
      : [`Run with action='run' to execute these ${merged.length} test files.`],
  };
};

const runLocalTestRunner = async ({ runner, files = [] }) => {
  if (process.env.DEVCTX_SHELL_DISABLED === 'true') return { blocked: true, exitCode: 126, output: 'Shell execution is disabled' };
  const roots = { vitest: 'node_modules/vitest/vitest.mjs', jest: 'node_modules/jest/bin/jest.js' };
  let args;
  try {
    const targets = files.map(file => {
      const resolved = resolveSafePath(file, projectRoot);
      if (!fs.statSync(resolved).isFile()) throw new Error('Test target must be an existing file');
      return resolved;
    });
    if (runner === 'node-test') args = ['--test', '--test-reporter=tap', ...targets];
    else {
      const executable = resolveSafePath(roots[runner], projectRoot);
      if (!fs.statSync(executable).isFile()) throw new Error('Runner is not installed locally');
      args = [executable, ...(runner === 'vitest' ? ['run'] : ['--runInBand']), ...targets];
    }
  } catch (error) {
    return { executionError: true, exitCode: 127, output: error.message };
  }
  const timeout = Number(process.env.DEVCTX_SHELL_TIMEOUT_MS) || 15000;
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // do not inherit Node's internal child-test protocol
    const { stdout, stderr } = await promisify(execFile)(process.execPath, args, {
      cwd: projectRoot, timeout, maxBuffer: 10 * 1024 * 1024, env,
    });
    return { exitCode: 0, output: stdout.slice(-5000), stderr: stderr.slice(-2000) };
  } catch (error) {
    return { exitCode: Number.isInteger(error.code) ? error.code : 1,
      output: String(error.stdout ?? '').slice(-5000), stderr: String(error.stderr ?? error.message).slice(-2000),
      timedOut: !!error.killed, executionError: !Number.isInteger(error.code) && !error.killed };
  }
};

const runRun = async ({ runner = 'npm-test', script, files, ref, persistFailure = true }) => {
  let command;
  try {
    command = buildShellCommand({ runner, script, files });
  } catch (error) {
    return { success: false, action: 'run', error: error.message };
  }

  const shellResult = ['node-test', 'vitest', 'jest'].includes(runner)
    ? await runLocalTestRunner({ runner, files }) : await smartShell({ command });
  const stdout = shellResult.compressed ?? shellResult.output ?? '';
  const stderr = shellResult.stderr ?? '';
  const code = shellResult.exitCode ?? shellResult.code ?? (shellResult.blocked ? -1 : 0);
  if (shellResult.blocked || shellResult.timedOut || shellResult.executionError) {
    return { success: false, action: 'run', runner, command, exitCode: code, passed: false,
      status: shellResult.blocked ? 'blocked' : shellResult.timedOut ? 'timed_out' : 'unavailable',
      error: stdout || stderr || 'Test runner did not complete', failuresFound: 0, failures: [] };
  }
  const passed = code === 0;

  const failures = passed ? [] : parseFailureFromOutput(`${stdout}\n${stderr}`);

  let savedFailure = null;
  const sideEffectsSuppressed = getRepoMutationSafety().shouldBlock;
  if (!sideEffectsSuppressed && !passed && persistFailure) {
    try {
      savedFailure = await setLastTestFailure({
        payload: {
          command: scrubContent(command),
          runner,
          script: script ?? null,
          files: files ?? [],
          exitCode: code,
          ref: ref ?? null,
          failures: failures.map(f => ({ ...f, context: scrubContent(f.context) })),
          output: typeof stdout === 'string' ? scrubContent(stdout).slice(0, 4000) : '',
          stderr: typeof stderr === 'string' ? scrubContent(stderr).slice(0, 2000) : '',
        },
      });
    } catch { /* best effort */ }
  } else if (!sideEffectsSuppressed && passed) {
    try { const previous = await getLastTestFailure(); if (previous?.command === scrubContent(command)) await clearLastTestFailure(); } catch { /* ignore */ }
  }

  await recordTestObservation({ runner, command, status: passed ? 'passed' : 'failed', exitCode: code, files, failures });
  recordToolUsage({ tool: 'smart_test', savedTokens: 0, target: 'run' });
  recordDevctxOperation();
  recordDecision({
    tool: 'smart_test',
    action: `run tests (${runner})`,
    reason: passed ? DECISION_REASONS.SAFE_EXECUTION : DECISION_REASONS.COMMAND_OUTPUT,
    alternative: 'Manual shell invocation without context capture',
    expectedBenefit: 'Compressed output, persisted last_failure on red',
    context: `${command} → exit ${code}, failures: ${failures.length}`,
  });

  return {
    success: true,
    action: 'run',
    status: passed ? 'passed' : 'failed',
    ...(sideEffectsSuppressed ? { sideEffectsSuppressed: true, warnings: ['Repository safety prevented saving test history.'] } : {}),
    command,
    runner,
    exitCode: code,
    passed,
    failuresFound: failures.length,
    failures,
    output: stdout,
    stderr,
    savedFailureAt: savedFailure?.recordedAt ?? null,
    ...(shellResult.outputRef ? { outputRef: shellResult.outputRef } : {}),
  };
};

const runLastFailure = async () => {
  const record = await getLastTestFailure();
  if (!record) {
    return {
      success: true,
      action: 'last_failure',
      hasFailure: false,
      hints: ['No previous failure recorded. Run smart_test action="run" first.'],
    };
  }

  recordToolUsage({ tool: 'smart_test', savedTokens: 0, target: 'last_failure' });
  recordDevctxOperation();

  return {
    success: true,
    action: 'last_failure',
    hasFailure: true,
    record,
  };
};

export const smartTest = async ({
  action = 'affected',
  diff,
  maxHops,
  maxFiles,
  runner,
  script,
  files,
  ref,
} = {}) => {
  if (!VALID_ACTIONS.has(action)) {
    return { success: false, error: `Invalid action: ${action}. Allowed: ${[...VALID_ACTIONS].join(', ')}` };
  }

  const warn = (result, ignored) => ignored.length ? {
    ...result,
    warnings: [...(result.warnings ?? []), `Parameters ignored for action '${action}': ${ignored.join(', ')}`],
    ignoredParameters: ignored,
  } : result;

  if (action === 'affected') return warn(await runAffected({ diff, ref, files, maxHops, maxFiles }),
    Object.entries({ runner, script }).filter(([, value]) => value !== undefined).map(([key]) => key));
  if (action === 'run') {
    if (ref !== undefined || diff !== undefined) return { success: false, action, error: 'ref/diff are only supported for affected analysis; run executes the current working tree.' };
    const ignored = Object.entries({ maxHops, maxFiles, script: (runner ?? 'npm-test').endsWith('-run') ? undefined : script })
      .filter(([, value]) => value !== undefined).map(([key]) => key);
    return warn(await runRun({ runner, script, files }), ignored);
  }
  if (action === 'last_failure') return warn(await runLastFailure(),
    Object.entries({ diff, ref, files, maxHops, maxFiles, runner, script }).filter(([, value]) => value !== undefined).map(([key]) => key));

  return { success: false, error: `Unsupported action: ${action}` };
};

export const _internal = {
  detectAffectedTests,
  buildShellCommand,
  parseFailureFromOutput,
};
