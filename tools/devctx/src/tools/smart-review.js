import path from 'node:path';
import fs from 'node:fs';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { loadIndexForQuery, isTestFile, queryRelated } from '../index.js';
import { ensureIndexReady } from '../index-manager.js';
import { inspectChangedCode, missingImporters } from '../review/changed-code.js';
import { snapshotWorkingTree } from '../utils/test-evidence.js';
import { projectRoot } from '../utils/paths.js';
import { getChangedFiles } from './smart-context.js';
import { getDetailedDiff, getChangedSymbols } from '../diff-analysis.js';
import {
  detectIssuesInDiff,
  detectLayer,
  isTestPath,
  summarizeIssues,
} from '../review/heuristics.js';

const execFile = promisify(execFileCallback);

const DEFAULT_MAX_FILES = 30;
const DEFAULT_MAX_CALLERS = 5;
const DEFAULT_MAX_TESTS = 5;
const getFileDiff = async (ref, relPath, root, untracked) => {
  if (untracked) {
    const absolute = path.join(root, relPath);
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Untracked file is not a regular text file within the review limit');
    const content = fs.readFileSync(absolute, 'utf8');
    if (content.includes('\0')) throw new Error('Binary file cannot be reviewed by text heuristics');
    return '@@ -0,0 +1 @@\n' + content.split('\n').map(line => '+' + line).join('\n');
  }
  const { stdout } = await execFile('git', ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '-U3', ref, '--', relPath], {
    cwd: root, timeout: 10000, maxBuffer: 4 * 1024 * 1024,
  });
  if (!stdout || /Binary files .* differ/.test(stdout)) throw new Error('No reviewable text diff');
  return stdout;
};

const blameSymbol = async ({ root, relPath, line }) => {
  if (!Number.isInteger(line) || line < 1) return null;
  try {
    const { stdout } = await execFile(
      'git',
      ['--literal-pathspecs', 'blame', '-L', `${line},${line}`, '--porcelain', '--', relPath],
      { cwd: root, timeout: 5000, maxBuffer: 256 * 1024 },
    );
    const lines = stdout.split('\n');
    const sha = lines[0]?.split(' ')[0] ?? null;
    const author = (lines.find((l) => l.startsWith('author ')) ?? '').slice(7) || null;
    const summary = (lines.find((l) => l.startsWith('summary ')) ?? '').slice(8) || null;
    return sha ? { sha: sha.slice(0, 12), author, summary } : null;
  } catch {
    return null;
  }
};

const resolveSymbolLine = (index, relPath, symbolName) => {
  const entry = index?.files?.[relPath];
  if (!entry?.symbols) return null;
  const match = entry.symbols.find((s) => s.name === symbolName);
  return match?.line ?? null;
};

const trimList = (list, limit) => (list.length > limit ? list.slice(0, limit) : list);

const computeCoverageGap = (analyzed) => {
  const changedSet = new Set(analyzed.map((f) => f.path));
  return analyzed
    .filter((f) => !f.isTest && f.affectedTests.length > 0)
    .filter((f) => !f.affectedTests.some((t) => changedSet.has(t)))
    .map((f) => ({ file: f.path, expectedTests: f.affectedTests }));
};

export const smartReview = async ({
  ref = 'HEAD',
  maxFiles = DEFAULT_MAX_FILES,
  maxCallers = DEFAULT_MAX_CALLERS,
  maxTests = DEFAULT_MAX_TESTS,
  includeBlame = false,
} = {}) => {
  const root = projectRoot;
  const changed = await getChangedFiles(ref, root);
  if (changed.error) return { success: false, ref, error: changed.error };
  if (!changed.files.length && !changed.deleted.length) return {
    success: true, complete: false, reviewPerformed: false, graphAvailable: false, skippedFiles: [], ref,
    files: [], summary: { filesChanged: 0, filesAnalyzed: 0, additions: 0, deletions: 0, issuesBySeverity: {high:0,medium:0,low:0}, coverageGap:[],layersTouched:[],crossLayer:false },
    hints: ['No changed files for this ref; no code was reviewed.'],
  };
  const snapshot=snapshotWorkingTree(root);
  const indexState = await ensureIndexReady({ root, force: true, reviewSnapshot:snapshot.hash });
  const index = indexState.status==='fallback'?null:loadIndexForQuery(root);

  let detailed;
  try {
    detailed = await getDetailedDiff(changed.resolvedRef, root, { strict: true });
  } catch (error) {
    return { success: false, ref, error: 'Could not retrieve diff statistics: ' + error.message };
  }
  const detailedMap = new Map(detailed.map((d) => [d.file, d]));
  const files = trimList([...changed.files, ...changed.deleted], maxFiles);
  const skippedFiles = [];
  const missing=index?missingImporters(root,index,files.filter(file=>!index.files[file]&&/\.[cm]?[jt]sx?$/i.test(file))):new Map();

  const analyzed = [];
  for (const relPath of files) {
    const stats = detailedMap.get(relPath) ?? { additions: 0, deletions: 0, totalChanges: 0, changeType: 'unknown' };
    let diffText;
    try {
      diffText = await getFileDiff(changed.resolvedRef, relPath, root, changed.untracked.includes(relPath));
    } catch (error) {
      skippedFiles.push({ path: relPath, reason: error.message });
      continue;
    }
    if (changed.untracked.includes(relPath)) {
      stats.additions = diffText.split('\n').filter(line => line.startsWith('+')).length;
      stats.changeType = 'addition';
    }
    const issues = detectIssuesInDiff(diffText, { relPath });

    const related = index ? queryRelated(index, relPath) : { importedBy: [], tests: [], imports: [] };
    const allCallers=[...new Set([...(related.importedBy||[]),...(missing.get(relPath)||[])])];
    const callers = trimList(allCallers, maxCallers);
    const allTests=[...new Set([...(related.tests||[]),...(missing.get(relPath)||[]).filter(isTestFile)])];
    const affectedTests=trimList(allTests,maxTests);
    const inspected=inspectChangedCode({root,ref:changed.resolvedRef,file:relPath,diff:diffText,index,callers:allCallers,untracked:changed.untracked.includes(relPath)});
    const changedSymbols = inspected?.names??await getChangedSymbols(changed.resolvedRef, relPath, root);
    if(inspected)issues.push(...inspected.issues);

    let blame = null;
    if (includeBlame && index && changedSymbols.length > 0) {
      blame = [];
      for (const sym of changedSymbols.slice(0, 3)) {
        const line = resolveSymbolLine(index, relPath, sym);
        if (!line) continue;
        const info = await blameSymbol({ root, relPath, line });
        if (info) blame.push({ symbol: sym, line, ...info });
      }
    }

    analyzed.push({
      path: relPath,
      isTest: isTestFile(relPath) || isTestPath(relPath),
      layer: detectLayer(relPath),
      additions: stats.additions,
      deletions: stats.deletions,
      changeType: stats.changeType,
      callers,
      callersTotal:allCallers.length,
      affectedTests,
      affectedTestsTotal:allTests.length,
      changedSymbols,
      issues,
      ...(blame ? { blame } : {}),
    });
  }

  const totals = analyzed.reduce(
    (acc, f) => {
      acc.additions += f.additions ?? 0;
      acc.deletions += f.deletions ?? 0;
      for (const issue of f.issues) acc.issues.push({ file: f.path, ...issue });
      return acc;
    },
    { additions: 0, deletions: 0, issues: [] },
  );

  const issuesBySeverity = summarizeIssues(totals.issues);
  const coverageGap = computeCoverageGap(analyzed);

  const layersTouched = [...new Set(analyzed.map((f) => f.layer).filter(Boolean))];
  const crossLayer = layersTouched.length >= 2;

  const hints = [];
  if (!index) hints.push('Import graph unavailable; callers and coverage gaps could not be verified.');
  if (issuesBySeverity.high > 0) {
    hints.push(`Resolve ${issuesBySeverity.high} high-severity issue(s) before merge.`);
  }
  if (coverageGap.length > 0) {
    hints.push(`Coverage gap: ${coverageGap.length} file(s) changed without touching their tests. Run relevant tests with your native runner.`);
  }
  if (crossLayer) {
    hints.push(`Cross-layer change touches: ${layersTouched.join(', ')} — verify boundaries.`);
  }
  const totalChanged = changed.files.length + changed.deleted.length;
  const changedDuringReview=Boolean(snapshot.hash&&snapshotWorkingTree(root).hash!==snapshot.hash);
  const complete = analyzed.length === totalChanged&&!changedDuringReview;
  if(changedDuringReview)hints.push('Working tree changed during review; rerun before relying on its results.');
  if (!totalChanged) hints.push('No changed files for this ref; no code was reviewed.');
  else if (analyzed.length!==totalChanged) hints.push('Review incomplete: some changed files were not analyzed.');
  if(!totals.issues.length&&analyzed.length)hints.push('No heuristic findings in the analyzed diff; correctness and coverage are not established.');
  if(index)hints.push('Static import graph is partial: unresolved imports may be external or unsupported; dynamic aliases and indirect callers are not guaranteed.');


  return {
    success: skippedFiles.length === 0,
    complete,
    reviewPerformed: analyzed.length>0,
    graphAvailable: Boolean(index),
    graphCoverage:index?.graph?.coverage,
    indexReuse:indexState.status==='fallback'?'unavailable':indexState.cached?'same_snapshot':indexState.stats?.fullRebuild?'full_build':'incremental_refresh',
    skippedFiles,
    ref: changed.ref ?? ref,
    files: analyzed,
    summary: {
      filesChanged: totalChanged,
      filesAnalyzed: analyzed.length,
      additions: totals.additions,
      deletions: totals.deletions,
      issuesBySeverity,
      coverageGap,
      layersTouched,
      crossLayer,
      skippedDeleted: changed.skippedDeleted ?? 0,
    },
    hints,
  };
};

export const _internal = { resolveSymbolLine, computeCoverageGap };
