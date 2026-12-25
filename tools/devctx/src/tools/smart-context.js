import { prepareContextDelta, taskPacket } from '../utils/context-delivery.js';
import path from 'node:path';
import fs from 'node:fs';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { smartSearch, VALID_INTENTS } from './smart-search.js';
import { smartRead } from './smart-read.js';
import { smartReadBatch } from './smart-read-batch.js';
import { loadIndexForQuery, queryIndex, queryRelated, getGraphCoverage } from '../index.js';
import { selectWorkspaceScope } from '../workspace-scope.js';
import { ensureIndexReady } from '../index-manager.js';
import { buildPathsResult } from '../graph-paths.js';
import { projectRoot } from '../utils/paths.js';
import { findPackageEntrypoints } from '../utils/package-entrypoints.js';
import { resolveGitRef } from '../utils/git.js';
import { resolveSafePath } from '../utils/fs.js';
import { countTokens } from '../tokenCounter.js';
import { settleResponseBudget, normalizeTokenBudget, resolveTokenBudgetWindow } from '../utils/task-budget.js';
import { persistMetrics } from '../metrics.js';
import { predictContextFiles, recordContextAccess } from '../context-patterns.js';
import { recordToolUsage } from '../usage-feedback.js';
import { recordDecision, DECISION_REASONS, EXPECTED_BENEFITS } from '../decision-explainer.js';
import { recordDevctxOperation } from '../missed-opportunities.js';
import { createProgressReporter } from '../streaming.js';
import { 
  getDetailedDiff, 
  analyzeChangeImpact, 
  expandChangedContext, 
  generateDiffSummary as generateDetailedDiffSummary,
  getChangedSymbols,
} from '../diff-analysis.js';
import {
  inferIntent,
  conceptQueryTerms,
  isQueryStopWord,
  extractSymbolCandidates,
  extractSearchQueries,
  extractTechnicalAliases,
  extractExpandedQueries,
  extractFallbackSearchQuery,
  extractKeywordQueries,
  extractLiteralPatterns,
} from '../utils/query-extraction.js';
import {
  dedupeEvidence,
  buildSymbolPreviews,
  attachSymbolEvidence,
  computeStaticUtility,
  inferRelatedRole,
  computePrimarySignal,
  computePrimaryPromotionScore,
  normalizePrimaryCandidate,
  computeMarginalPenalty,
  scorePrimarySeed,
  rerankPrimarySeeds,
  formatReasonIncluded,
  ROLE_RANK,
  ROLE_BASE_SCORE,
  EVIDENCE_BASE_SCORE,
} from '../utils/context-scoring.js';
import { recallProjectLearning } from '../project-learning.js';
import { expandWithSemantic } from '../semantic/context-expand.js';

const execFile = promisify(execFileCallback);

const uniqueList = (items = []) => [...new Set(items.filter(Boolean))];

const expandWithGraph = (primarySeeds, index, root) => {
  const files = new Map();

  const upsert = (rel, next) => {
    const absPath = next.absPath ?? path.join(root, rel);
    const existing = files.get(rel);

    if (!existing) {
      files.set(rel, {
        absPath,
        role: next.role,
        evidence: dedupeEvidence(next.evidence ?? []),
        ...(next.matchedSymbols?.length ? { matchedSymbols: uniqueList(next.matchedSymbols).slice(0, 3) } : {}),
      });
      return;
    }

    const role = (ROLE_RANK[next.role] ?? 99) < (ROLE_RANK[existing.role] ?? 99) ? next.role : existing.role;
    const evidence = dedupeEvidence([...(existing.evidence ?? []), ...(next.evidence ?? [])]);
    const matchedSymbols = uniqueList([...(existing.matchedSymbols ?? []), ...(next.matchedSymbols ?? [])]).slice(0, 3);

    files.set(rel, {
      ...existing,
      absPath,
      role,
      evidence,
      ...(matchedSymbols.length ? { matchedSymbols } : {}),
    });
  };

  for (const seed of primarySeeds) {
    const rel = seed.rel ?? path.relative(root, seed.absPath).replace(/\\/g, '/');
    upsert(rel, { role: 'primary', absPath: seed.absPath, evidence: seed.evidence });
  }

  if (!index) return { files, neighbors: [] };

  const allNeighbors = new Set();

  for (const seed of primarySeeds) {
    const rel = seed.rel ?? path.relative(root, seed.absPath).replace(/\\/g, '/');
    if (!index.files?.[rel]) continue;

    const related = queryRelated(index, rel);

    for (const p of related.imports) {
      upsert(p, { role: 'dependency', evidence: [{ type: 'dependencyOf', via: rel }] });
    }
    for (const p of related.importedBy) {
      upsert(p, { role: 'dependent', evidence: [{ type: 'dependentOf', via: rel }] });
    }
    for (const p of related.tests) {
      upsert(p, { role: 'test', evidence: [{ type: 'testOf', via: rel }] });
    }
    for (const p of related.neighbors) {
      if (!files.has(p)) allNeighbors.add(p);
    }
  }

  return { files, neighbors: [...allNeighbors] };
};

const checkIndexFreshness = (idx, absPaths, root) => {
  if (!idx) return 'unavailable';
  for (const abs of absPaths) {
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    const entry = idx.files?.[rel];
    if (!entry) continue;
    try {
      const diskMtime = Math.floor(fs.statSync(abs).mtimeMs);
      if (diskMtime !== entry.mtime) return 'stale';
    } catch { /* file gone or unreadable */ }
  }
  return 'fresh';
};

const mergeIndexFreshness = (values) => {
  if (values.includes('stale')) return 'stale';
  if (values.includes('fresh')) return 'fresh';
  return 'unavailable';
};

const getPreviewOptions = (item, detailMode) => {
  if (detailMode === 'minimal') {
    return { includeFallback: true, maxItems: item.role === 'primary' ? 3 : 2 };
  }

  if ((item.matchedSymbols?.length ?? 0) > 0) {
    return { includeFallback: true, maxItems: 3 };
  }

  if (item.role === 'primary') {
    return { includeFallback: true, maxItems: 2 };
  }

  if (item.role === 'dependency' || item.role === 'test') {
    return { includeFallback: true, maxItems: 1 };
  }

  return { includeFallback: false, maxItems: 0 };
};

export const allocateReads = (files, maxTokens, intent, detailMode = 'balanced') => {
  const maxFiles = Math.min(10, Math.ceil(maxTokens / 800));
  const tightBudget = maxTokens < 4000;

  const roleLimits = {
    primary: 5,
    test: intent === 'tests' ? 3 : 2,
    dependency: 3,
    dependent: 2,
  };

  const candidates = [...files.entries()].map(([rel, info]) => ({
    rel,
    ...info,
    evidence: dedupeEvidence(info.evidence ?? []),
    matchedSymbols: uniqueList(info.matchedSymbols ?? []).slice(0, 3),
  }));

  const selected = [];
  const plan = [];

  while (plan.length < maxFiles) {
    let best = null;

    for (const candidate of candidates) {
      if (selected.some((item) => item.rel === candidate.rel)) continue;
      if ((roleLimits[candidate.role] ?? 0) <= 0) continue;

      const utility = computeStaticUtility(candidate, intent) - computeMarginalPenalty(candidate, selected);
      if (!best
        || utility > best.utility
        || (utility === best.utility && (ROLE_RANK[candidate.role] ?? 99) < (ROLE_RANK[best.role] ?? 99))
        || (utility === best.utility && candidate.rel < best.rel)) {
        best = { ...candidate, utility };
      }
    }

    if (!best) break;

    const mode = detailMode === 'deep'
      ? 'full'
      : 'signatures';

    roleLimits[best.role]--;
    selected.push(best);
    plan.push({ ...best, mode });
  }

  return plan;
};

const getFileSymbolEntries = (index, rel) => index?.files?.[rel]?.symbols ?? [];

const getSymbolListLimit = (item, detailMode) => {
  if (detailMode === 'minimal') return item.role === 'primary' ? 4 : 2;
  return item.role === 'primary' ? 6 : 3;
};

const getSymbolSignatureLimit = (item, detailMode, readMode) => {
  if (detailMode === 'minimal') return item.role === 'primary' ? 4 : 2;
  if (readMode === 'full') return item.role === 'primary' ? 8 : 4;
  return item.role === 'primary' ? 6 : 3;
};

const getSymbolSignatures = (entries, maxItems = 10) =>
  entries.filter((entry) => entry.signature).slice(0, maxItems).map((entry) => entry.signature);

const shouldIncludeSymbolNames = (item, symbolPreviews, readMode) => {
  if (item.role === 'primary') return true;
  if (readMode === 'full') return true;
  return symbolPreviews.length === 0;
};

const shouldIncludeSymbolSignatures = (item, symbolPreviews) => {
  if (item.role === 'primary') return true;
  return symbolPreviews.length === 0;
};

const buildContextItemPayload = (item, index, detailMode, readMode = 'index-only', content = null, { includeWhy = false, displayPath = value => value } = {}) => {
  const fileSymbolEntries = getFileSymbolEntries(index, item.rel);
  const symbolPreviews = buildSymbolPreviews(
    fileSymbolEntries,
    item.matchedSymbols ?? [],
    getPreviewOptions(item, detailMode),
  );
  const fileSymbols = shouldIncludeSymbolNames(item, symbolPreviews, readMode)
    ? fileSymbolEntries.map((entry) => entry.name).slice(0, getSymbolListLimit(item, detailMode))
    : [];
  const symbolSignatures = shouldIncludeSymbolSignatures(item, symbolPreviews)
    ? getSymbolSignatures(fileSymbolEntries, getSymbolSignatureLimit(item, detailMode, readMode))
    : [];
  const evidence = dedupeEvidence(item.evidence ?? []);

  return {
    file: displayPath(item.rel),
    role: item.role,
    ...(includeWhy ? { whyIncluded: formatReasonIncluded(evidence) } : {}),
    ...(fileSymbols.length > 0 ? { symbols: fileSymbols } : {}),
    ...(symbolSignatures.length > 0 ? { symbolSignatures } : {}),
    ...(symbolPreviews.length > 0 ? { symbolPreviews } : {}),
    ...(typeof content === 'string' && content.length > 0 ? { content } : {}),
  };
};

const hasStrongIndexSignal = (payload) =>
  (payload.symbolPreviews?.length ?? 0) > 0 || (payload.symbolSignatures?.length ?? 0) > 0;

const shouldReadContentForItem = (item, payload, detailMode, includeSet, intent) => {
  if (!includeSet.has('content')) return false;
  if (detailMode === 'minimal') return item.role === 'primary' && !hasStrongIndexSignal(payload);
  if (detailMode === 'deep') return true;

  const strongIndexSignal = hasStrongIndexSignal(payload);

  if (item.role === 'primary') {
    return true;
  }

  if (item.role === 'test' && intent === 'tests') {
    return !strongIndexSignal;
  }

  if (item.role === 'dependency') {
    if ((item.matchedSymbols?.length ?? 0) > 0) return true;
    return !strongIndexSignal && (payload.symbols?.length ?? 0) === 0;
  }

  return false;
};

export const getChangedFiles = async (diff, root) => {
  const ref = diff === true ? 'HEAD' : diff;
  try {
    const resolvedRef = await resolveGitRef(ref, root);
    const options = { cwd: root, timeout: 10000, maxBuffer: 8 * 1024 * 1024 };
    const { stdout } = await execFile('git', ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', '--relative', '--no-renames', resolvedRef, '--'], options);
    const { stdout: untrackedOut } = await execFile('git', ['ls-files', '-z', '--others', '--exclude-standard', '--', '.'], options);
    const untracked = untrackedOut.split('\0').filter(rel => rel && !rel.startsWith('.devctx/'));
    const allPaths = [...new Set([...stdout.split('\0').filter(Boolean), ...untracked])];
    const files = [];
    const deleted = [];
    for (const rel of allPaths) {
      if (fs.existsSync(path.join(root, rel))) files.push(rel);
      else deleted.push(rel);
    }
    return { ref, resolvedRef, files, untracked, deleted, skippedDeleted: deleted.length };
  } catch (err) {
    return { ref, files: [], skippedDeleted: 0, error: err.message || 'git diff failed' };
  }
};

const filterFoundSymbols = (content, candidates) => {
  if (candidates.length <= 1) {
    return content.includes('Symbol not found') ? null : content;
  }

  const sections = content.split(/(?=^--- )/m);
  const kept = sections.filter((s) => !s.includes('Symbol not found'));
  if (kept.length === 0) return null;
  return kept.join('').trim();
};

const VALID_DETAIL_MODES = new Set(['minimal', 'balanced', 'deep']);
const DEFAULT_INCLUDE = ['content', 'graph', 'hints', 'symbolDetail'];

const PATH_MODE_MAX_HOPS = 5;

const runPathsMode = async ({ from, to, maxHops, directed, progress, startTime }) => {
  const root = projectRoot;
  await ensureIndexReady({ root });
  const index = loadIndexForQuery(root);

  if (!index) {
    return {
      success: false,
      mode: 'paths',
      paths: {
        from,
        to,
        found: false,
        reason: 'index-unavailable',
        path: [],
        hops: null,
        fallback: null,
      },
      hints: ['Run build_index before requesting paths.'],
    };
  }

  const result = buildPathsResult(index, from, to, {
    maxHops: maxHops ?? PATH_MODE_MAX_HOPS,
    directed: !!directed,
  });

  recordDevctxOperation();
  recordToolUsage({ tool: 'smart_context', savedTokens: 0, target: `paths(${from}→${to})` });
  recordDecision({
    tool: 'smart_context',
    action: `find path "${from}" → "${to}"`,
    reason: DECISION_REASONS.RELATED_FILES ?? 'graph traversal',
    alternative: 'Multiple smart_search/smart_read across import graph',
    expectedBenefit: 'Single-call graph traversal with signatures per hop',
    context: result.found ? `${result.hops} hops` : 'no path; fallback neighbors',
  });

  if (progress) {
    progress.complete({
      mode: 'paths',
      from,
      to,
      hops: result.hops,
      found: result.found,
      latencyMs: Date.now() - startTime,
    });
  }

  return {
    success: true,
    mode: 'paths',
    paths: result,
  };
};

// A content budget is not a response budget: graph, hints, signatures and
// diagnostics also occupy the client context. Compact optional metadata before
// sacrificing the primary code, then explicitly fail if even the envelope cannot fit.
const responseTokens = value => countTokens(JSON.stringify(value));
const fitContextResponse = (result, limit) => {
  if (!Number.isFinite(limit) || limit < 1 || responseTokens(result) <= limit) return result;
  const out = { ...result, context: result.context?.map(item => ({ ...item })) ?? [],
    ...(result.stats ? { stats: { ...result.stats } } : {}),
    budgetDetails: { scope: 'response', maxTokens: limit, actions: ['metadata_compacted'] } };
  const updateStats = () => {
    if (!out.stats) return;
    out.stats.filesIncluded = new Set(out.context.map(item => item.file)).size;
    out.stats.totalTokens = responseTokens(out.context);
    // If file retrieval is dropped from the response, don't keep a larger
    // comparison baseline. Recalculate below in the main tool.
  };
  const fits = () => { updateStats(); return responseTokens(out) <= limit; };
  for (const key of ['taskPacket', 'hints', 'priorKnowledge', 'graph', 'graphCoverage', 'semantic', 'retrievalFallback']) {
    delete out[key];
    if (fits()) return out;
  }
  for (const item of out.context) {
    for (const key of ['evidence', 'whyIncluded', 'symbolPreviews', 'symbolSignatures', 'symbols']) {
      delete item[key];
    }
  }
  if (fits()) return out;
  // Under pressure, keep symbol code with the existing primary instead of
  // paying for two file envelopes or leaving a dangling omission marker.
  for (const detail of out.context.filter(item => item.role === 'symbolDetail')) {
    const primary = out.context.find(item => item.file === detail.file && item.role === 'primary');
    if (!primary || !detail.content) continue;
    if (!primary.content || primary.content === '(omitted — see symbolDetail)') {
      primary.content = detail.content;
      out.context.splice(out.context.indexOf(detail), 1);
    }
  }
  if (fits()) return out;
  out.budgetDetails.actions.push('results_reduced');
  // Drop least useful related files first; keep the primary and its symbol
  // detail while there is room.
  while (out.context.length > 1) {
    const idx = out.context.findLastIndex(item => !['primary', 'symbolDetail'].includes(item.role));
    out.context.splice(idx >= 0 ? idx : out.context.length - 1, 1);
    if (fits()) return out;
  }
  for (const item of out.context) {
    if (item.content) delete item.content;
  }
  if (fits()) return out;
  const minimal = { success: false, error: 'Response budget too small', context: [],
    budgetDetails: { scope: 'response', maxTokens: limit, actions: ['budget_too_small'] } };
  return responseTokens(minimal) <= limit ? minimal : { success: false, error: 'Response budget too small', context: [] };
};

export const smartContext = async ({
  task,
  intent,
  maxTokens = 12000,
  tokenBudget,
  entryFile,
  cwd,
  diff,
  detail = 'balanced',
  include,
  prefetch = false,
  paths,
  pathMaxHops,
  pathDirected,
  delta = false,
  contextId,
  progress: enableProgress = false,
}) => {
  const progress = enableProgress ? createProgressReporter('smart_context') : null;
  const startTime = Date.now();
  const normalizedTokenBudget = normalizeTokenBudget(tokenBudget);
  const budgetWindow = resolveTokenBudgetWindow({ tokenBudget: normalizedTokenBudget, maxTokens });
  const effectiveMaxTokens = budgetWindow.effectiveMaxTokens ?? 12000;

  if ((delta || contextId) && paths) return {success:false,error:'Context delta is supported for task retrieval only.'};
  if (cwd !== undefined && (paths || diff || prefetch) && resolveSafePath(cwd, projectRoot) !== projectRoot) {
    return { success: false, error: 'Nested cwd is supported for task retrieval only; paths, diff and prefetch use the workspace root.' };
  }

  if (paths && typeof paths === 'object' && paths.from && paths.to && !task) {
    if (progress) {
      progress.report({ phase: 'paths', from: paths.from, to: paths.to });
    }
    const pathResult = await runPathsMode({
      from: paths.from,
      to: paths.to,
      maxHops: pathMaxHops,
      directed: pathDirected,
      progress,
      startTime,
    });
    const result = responseTokens(pathResult) <= effectiveMaxTokens ? pathResult
      : { success: false, error: 'Import path response exceeds budget; request fewer hops or increase maxTokens' };
    return settleResponseBudget(result, { tokenBudget, maxTokens, empty: { context: [] } });
  }

  if (!task) {
    return {
      success: false,
      error: 'task is required (or paths.from + paths.to for paths mode)',
    };
  }

  if (effectiveMaxTokens === 0) {
    return { success: true, context: [], taskBudget: normalizedTokenBudget, remainingBudget: 0,
      budgetDetails: { scope: 'content', maxTokens: 0, actions: ['budget_exhausted'] } };
  }

  if (progress) {
    progress.report({ phase: 'planning', task: task.substring(0, 80) });
  }
  
  const resolvedIntent = (intent && VALID_INTENTS.has(intent)) ? intent : inferIntent(task);
  const root = cwd !== undefined
    ? resolveSafePath(cwd, projectRoot)
    : selectWorkspaceScope({ root: projectRoot, task, entryFile, diff, prefetch, workingDirectory: process.cwd() });
  const scope = path.relative(projectRoot, root).replace(/\\/g, '/');
  const displayPath = rel => scope ? `${scope}/${rel}` : rel;
  const detailMode = VALID_DETAIL_MODES.has(detail) ? detail : 'balanced';
  const includeSet = new Set(Array.isArray(include) ? include : DEFAULT_INCLUDE);

  let primarySeeds = [];
  let searchIndexFreshness;
  let retrievalFallback = null;
  let diffSummary = null;
  let prefetchResult = null;

  if (diff) {
    const changed = await getChangedFiles(diff, root);
    if (changed.error) return { success: false, error: changed.error, ref: changed.ref };
    
    await ensureIndexReady({ root });
    
    const detailedChanges = await getDetailedDiff(changed.resolvedRef, root);
    const index = loadIndexForQuery(root);
    const prioritized = analyzeChangeImpact(detailedChanges, index);
    const expandedFiles = expandChangedContext(changed.files, index, 10);

    primarySeeds = Array.from(expandedFiles).map(rel => {
      const changeInfo = prioritized.find(c => c.file === rel);
      const evidence = [{ 
        type: 'diffHit', 
        ref: changed.ref, 
        priority: changeInfo?.priority || 'related',
        impact: changeInfo?.impactScore || 0,
      }];
      
      if (!changed.files.includes(rel)) {
        evidence[0].expanded = true;
      }
      
      return {
        rel,
        absPath: path.join(root, rel),
        evidence,
      };
    });
    
    primarySeeds.sort((a, b) => {
      const impactA = a.evidence[0].impact || 0;
      const impactB = b.evidence[0].impact || 0;
      return impactB - impactA;
    });
    
    if (progress) {
      progress.report({ 
        phase: 'diff-analysis', 
        changedFiles: changed.files.length,
        expandedFiles: expandedFiles.size,
      });
    }
    
    diffSummary = {
      ref: changed.ref,
      totalChanged: changed.files.length + changed.skippedDeleted,
      included: Math.min(primarySeeds.length, maxTokens > 4000 ? 10 : 5),
      expanded: expandedFiles.size - changed.files.length,
      skippedDeleted: changed.skippedDeleted,
      summary: generateDetailedDiffSummary(prioritized.slice(0, 10)),
      topImpact: prioritized.slice(0, 3).map(c => ({
        file: c.file,
        priority: c.priority,
        changes: `+${c.additions}/-${c.deletions}`,
        type: c.changeType,
      })),
    };
    
    if (changed.error) diffSummary.error = changed.error;
    searchIndexFreshness = null;
  } else {
    const literalPatterns = extractLiteralPatterns(task);
    const queries = extractSearchQueries(task);
    const expandedQueries = extractExpandedQueries(task);
    const fallbackKeywords = extractKeywordQueries(task, { allowIntentKeywords: true });
    const conceptTerms = conceptQueryTerms(task);
    const conceptQuery = conceptTerms.length >= 2 && conceptTerms.length <= 8 && !literalPatterns.length
      && !extractSymbolCandidates(task).some(symbol => !isQueryStopWord(symbol))
      && (conceptTerms.length <= 4 || task.split(/\s+/).some(isQueryStopWord))
      ? conceptTerms.join(' ') : null;
    const queryCandidates = uniqueList([
      ...literalPatterns,
      ...expandedQueries,
      ...queries,
      ...extractTechnicalAliases(task),
      ...fallbackKeywords,
      extractFallbackSearchQuery(task),
    ]).slice(0, 6);
    if (progress) {
      progress.report({ phase: 'searching', queries: queryCandidates.length });
    }
    
    const runQueries = candidates => Promise.all(
      candidates.map((query) => smartSearch({ query, cwd: '.', _indexRoot: root, intent: resolvedIntent,
        ...(literalPatterns.includes(query) ? { mode: 'needle' } : {}),
      }))
    );
    const searchResults = await runQueries(queryCandidates);
    // Try the unused technical terms only if the initial search found no
    // usable files. Keep the extra work bounded and preserve exact evidence.
    const noInitialHits = !searchResults.some(result => result.topFiles?.length);
    const onlyLowConfidence = searchResults.every(result => !result.topFiles?.length
      || (['low', 'none'].includes(result.retrievalConfidence) && !result.totalMatches));
    if (noInitialHits || onlyLowConfidence) {
      const remaining = uniqueList([...extractTechnicalAliases(task), ...fallbackKeywords])
        .filter(query => !queryCandidates.includes(query)).slice(0, 4);
      if (remaining.length) {
        retrievalFallback = { reason: noInitialHits ? 'no_initial_hits' : 'low_confidence', queries: remaining };
        queryCandidates.push(...remaining);
        searchResults.push(...await runQueries(remaining));
      }
    }
    const seedMap = new Map();

    for (let queryIdx = 0; queryIdx < searchResults.length; queryIdx++) {
      const searchResult = searchResults[queryIdx];
      const query = queryCandidates[queryIdx];
      for (let rankIdx = 0; rankIdx < Math.min(searchResult.topFiles?.length ?? 0, 5); rankIdx++) {
        const file = searchResult.topFiles[rankIdx];
        const rel = path.relative(root, file.file).replace(/\\/g, '/');
        const existing = seedMap.get(rel);
        const nextEvidence = dedupeEvidence([
          ...(existing?.evidence ?? []),
          { type: 'searchHit', query, rank: rankIdx + 1 },
        ]);

        if (!existing) {
          seedMap.set(rel, {
            rel,
            absPath: file.file,
            evidence: nextEvidence,
            queryIdx,
            rankIdx,
          });
          continue;
        }

        const better = queryIdx < existing.queryIdx
          || (queryIdx === existing.queryIdx && rankIdx < existing.rankIdx);

        seedMap.set(rel, {
          ...existing,
          absPath: file.file,
          evidence: nextEvidence,
          ...(better ? { queryIdx, rankIdx } : {}),
        });
      }
    }

    if (/\b(?:entry[ -]?point|punto de entrada|main executable)\b/i.test(task)) {
      const manifests = [...seedMap.values()].filter(seed => path.basename(seed.rel) === 'package.json').map(seed => seed.absPath);
      const entrypoints = findPackageEntrypoints({ root, manifests: [path.join(root, 'package.json'), ...manifests], query: task, allowGeneric: true });
      // Only promote an unambiguous entrypoint; otherwise keep normal results.
      if (entrypoints.length === 1) {
        const absPath = entrypoints[0];
        const rel = path.relative(root, absPath).replace(/\\/g, '/');
        seedMap.set(rel, { rel, absPath, evidence: [{ type: 'entryFile' }], queryIdx: -1, rankIdx: -1 });
      }
    }

    primarySeeds = [...seedMap.values()]
      .sort((a, b) => a.queryIdx - b.queryIdx || a.rankIdx - b.rankIdx || a.rel.localeCompare(b.rel))
      .map(({ queryIdx: _queryIdx, rankIdx: _rankIdx, ...seed }) => seed);
    // A coherent, clearly leading filename/symbol is a better seed than
    // unrelated files containing individual common words. Graph expansion
    // supplies its actual dependencies, consumers and tests afterwards.
    const conceptResult = conceptQuery
      ? (searchResults[queryCandidates.indexOf(conceptQuery)] ?? (await runQueries([conceptQuery]))[0])
      : null;
    const anchor = conceptResult?.topFiles?.[0];
    if (!entryFile && !literalPatterns.length && !extractSymbolCandidates(task).some(symbol => !isQueryStopWord(symbol))
        && conceptResult?.retrievalConfidence === 'high'
        && (anchor?.scoreBreakdown?.wordCoverage ?? 0) >= 0.6
        && !/\b(?:compare|versus|vs|between|across|comparar|entre)\b/i.test(task)) {
      primarySeeds = [{
        rel: path.relative(root, anchor.file).replace(/\\/g, '/'),
        absPath: anchor.file,
        evidence: [{ type: 'searchHit', query: conceptQuery, rank: 1 }],
      }];
    }
    searchIndexFreshness = mergeIndexFreshness(searchResults.map((result) => result.indexFreshness));
  }

  if (!entryFile && !diff) {
    const mentioned = task.match(/(?:[\w.-]+\/)+[\w.-]+\.[a-zA-Z0-9]+/g) ?? [];
    for (const candidate of mentioned.slice(0, 3)) {
      try {
        const abs = resolveSafePath(candidate, projectRoot);
        if (fs.statSync(abs).isFile() && (!scope || abs.startsWith(root + path.sep))) {
          entryFile = candidate;
          break;
        }
      } catch { /* not an actual workspace path */ }
    }
  }

  if (entryFile) {
    try {
      const abs = resolveSafePath(entryFile);
      if (fs.existsSync(abs) && (!scope || abs.startsWith(root + path.sep))) {
        const rel = path.relative(root, abs).replace(/\\/g, '/');
        const idx = primarySeeds.findIndex((seed) => seed.absPath === abs);
        if (idx >= 0) {
          const updated = {
            ...primarySeeds[idx],
            evidence: dedupeEvidence([...(primarySeeds[idx].evidence ?? []), { type: 'entryFile' }]),
          };
          primarySeeds.splice(idx, 1);
          primarySeeds.unshift(updated);
        } else {
          primarySeeds.unshift({ rel, absPath: abs, evidence: [{ type: 'entryFile' }] });
        }
      }
    } catch (err) { process.stderr.write(`[devctx] smart_context: entryFile "${entryFile}" skipped: ${err.message}\n`); }
  }

  await ensureIndexReady({ root });
  
  const index = loadIndexForQuery(root);

  if (prefetch && !diff) {
    try {
      prefetchResult = await predictContextFiles({ task, intent: resolvedIntent, maxFiles: 8 });
      
      if (prefetchResult.confidence >= 0.6 && prefetchResult.predicted.length > 0) {
        for (const predicted of prefetchResult.predicted) {
          try {
            const abs = resolveSafePath(predicted.path);
            if (fs.existsSync(abs)) {
              const rel = path.relative(root, abs).replace(/\\/g, '/');
              const alreadyIncluded = primarySeeds.some(seed => seed.absPath === abs);
              
              if (!alreadyIncluded) {
                primarySeeds.push({
                  rel,
                  absPath: abs,
                  evidence: [{
                    type: 'prefetch',
                    confidence: predicted.confidence,
                    accessCount: predicted.accessCount
                  }]
                });
              }
            }
          } catch (err) { process.stderr.write(`[devctx] smart_context: prefetch path "${predicted.path}" skipped: ${err.message}\n`); }
        }
      }
    } catch (error) {
      prefetchResult = { error: error.message, predicted: [] };
    }
  }

  primarySeeds = rerankPrimarySeeds(primarySeeds, task, resolvedIntent);

  const primarySeedsLimited = primarySeeds.slice(0, 5);
  const primaryFiles = primarySeedsLimited.map((seed) => seed.absPath);

  const indexFreshness = searchIndexFreshness ?? checkIndexFreshness(index, primaryFiles, root);

  const { files: expanded, neighbors } = expandWithGraph(primarySeedsLimited, index, root);
  const symbolCandidates = extractSymbolCandidates(task);
  attachSymbolEvidence(expanded, index, symbolCandidates);
  normalizePrimaryCandidate(expanded, task, resolvedIntent);

  // Auto-expand only relational questions with a unique, indexed JS/TS
  // symbol and a bounded project. Explicit include options always win.
  const automaticSymbols = !Array.isArray(include) && !diff && effectiveMaxTokens >= 3000
    && index && Object.keys(index.files).length <= 500
    && /\b(?:callers?|who calls|references? to|implementations? of|qui[eé]n llama|llamadas a|referencias a|implementaciones de)\b/i.test(task)
    ? symbolCandidates.filter(symbol => {
      const hits = queryIndex(index, symbol);
      return hits.length === 1 && /\.[cm]?[jt]sx?$/.test(hits[0].path);
    })
    : [];
  const automaticSemantic = automaticSymbols.length === 1;
  let semanticSummary = null;
  if (includeSet.has('semantic') || automaticSemantic) {
    if (progress) {
      progress.report({ phase: 'semantic-expand', symbols: symbolCandidates.slice(0, 3).length });
    }
    try {
      semanticSummary = await expandWithSemantic({
        root,
        expanded,
        symbolCandidates: automaticSemantic ? automaticSymbols : symbolCandidates,
        primarySeeds: primarySeedsLimited,
        index,
        maxSymbols: 3,
        maxFiles: 6,
      });
      for (const [, info] of expanded) {
        info.evidence = dedupeEvidence(info.evidence ?? []);
      }
    } catch (error) {
      semanticSummary = {
        enabled: true,
        provider: 'fallback',
        confidence: 'none',
        symbolsResolved: [],
        filesAdded: 0,
        locationsSeen: 0,
        reason: error?.message ?? 'semantic expansion failed',
      };
    }
  }

  const includeWhy = includeSet.has('semantic') || automaticSemantic;
  const readPlan = allocateReads(expanded, effectiveMaxTokens, resolvedIntent, detailMode);

  const context = [];
  let totalRawTokens = 0;
  let totalCompressedTokens = 0;
  const filesWithContent = new Set();
  const pendingReads = [];

  for (const item of readPlan) {
    const basePayload = buildContextItemPayload(item, index, detailMode, 'index-only', null, { includeWhy, displayPath });
    const baseTokens = countTokens(JSON.stringify(basePayload));
    if (totalCompressedTokens + baseTokens > effectiveMaxTokens) continue;

    const contextIndex = context.length;
    context.push(basePayload);
    totalCompressedTokens += baseTokens;

    if (shouldReadContentForItem(item, basePayload, detailMode, includeSet, resolvedIntent)) {
      pendingReads.push({ contextIndex, item });
    }
  }

  if (pendingReads.length > 0) {
    if (progress) {
      progress.report({ phase: 'reading', files: pendingReads.length });
    }
    
    const batchResults = await smartReadBatch({
      files: pendingReads.map(({ item }) => ({ path: item.absPath, mode: item.mode })),
      includeMetrics: true,
    });

    for (let i = 0; i < pendingReads.length; i++) {
      const pending = pendingReads[i];
      const readResult = batchResults.results?.[i];
      if (!readResult?.content) continue;

      const existing = context[pending.contextIndex];
      if (!existing) continue;

      const enrichedPayload = buildContextItemPayload(
        pending.item,
        index,
        detailMode,
        pending.item.mode,
        readResult.content,
        { includeWhy, displayPath },
      );
      const oldTokens = countTokens(JSON.stringify(existing));
      const newTokens = countTokens(JSON.stringify(enrichedPayload));
      const tokenDelta = newTokens - oldTokens;

      if (totalCompressedTokens + tokenDelta > effectiveMaxTokens) continue;

      context[pending.contextIndex] = enrichedPayload;
      filesWithContent.add(pending.item.rel);
      totalRawTokens += readResult.metrics?.rawTokens ?? 0;
      totalCompressedTokens += tokenDelta;
    }
  }

  if (includeSet.has('symbolDetail') && readPlan.length > 0) {
    const topPrimary = readPlan.find(p => p.role === 'primary' && getFileSymbolEntries(index, p.rel).some(s => symbolCandidates.includes(s.name)))
      ?? readPlan.find(p => p.role === 'primary');
    if (topPrimary) {
      const requestedSymbols = symbolCandidates.length ? symbolCandidates.slice(0, 3) : detailMode === 'minimal'
        ? (topPrimary.matchedSymbols?.length ? topPrimary.matchedSymbols.slice(0, 1) : getFileSymbolEntries(index, topPrimary.rel).slice(0, 1).map(s => s.name))
        : [];
      try {
        if (!requestedSymbols.length) throw new Error('No primary symbol candidate');
        const symbolResult = await smartRead({
          filePath: topPrimary.absPath,
          mode: 'symbol',
          symbol: requestedSymbols,
        });

        const filtered = filterFoundSymbols(symbolResult.content ?? '', requestedSymbols);
        const existing = context.find(item => item.file === displayPath(topPrimary.rel) && item.role === 'primary');
        const normalizedLines = text => String(text ?? '').split('\n')
          .filter(line => !/^--- .* ---$/.test(line))
          .map(line => line.replace(/^\s*\d+\|\s?/, '').trim()).filter(Boolean).join('\n');
        const alreadyIncluded = detailMode !== 'minimal' && filtered
          && normalizedLines(existing?.content).includes(normalizedLines(filtered));
        if (filtered && !alreadyIncluded) {
          const symbolPayload = {
            file: displayPath(topPrimary.rel),
            role: 'symbolDetail',
            content: filtered,
          };
          const symbolTokens = countTokens(JSON.stringify(symbolPayload));
          if (totalCompressedTokens + symbolTokens <= effectiveMaxTokens) {
            context.push(symbolPayload);
            totalCompressedTokens += symbolTokens;

            if (detailMode === 'minimal') {
              const existingIdx = context.findIndex((c) => c.file === displayPath(topPrimary.rel) && c.role === 'primary');
              if (existingIdx !== -1) {
                const existing = context[existingIdx];
                const signaturesOnly = {
                  ...existing,
                  content: '(omitted — see symbolDetail)',
                };
                const oldTokens = countTokens(JSON.stringify(existing));
                const newTokens = countTokens(JSON.stringify(signaturesOnly));
                context[existingIdx] = signaturesOnly;
                totalCompressedTokens += newTokens - oldTokens;
              }
            }
          }
        }
      } catch { /* skip */ }
    }
  }

  const graphSummary = {
    primaryImports: [],
    tests: [],
    dependents: [],
    neighbors: neighbors.map(displayPath),
  };

  for (const [rel, info] of expanded) {
    if (info.role === 'dependency') graphSummary.primaryImports.push(displayPath(rel));
    else if (info.role === 'test') graphSummary.tests.push(displayPath(rel));
    else if (info.role === 'dependent') graphSummary.dependents.push(displayPath(rel));
  }

  const hints = [];
  const excludedNeighbors = neighbors.filter((n) => !expanded.has(n));
  if (excludedNeighbors.length > 0) {
    hints.push(`${excludedNeighbors.length} neighbor file(s) available: ${excludedNeighbors.slice(0, 3).map(displayPath).join(', ')}`);
  }
  if (indexFreshness === 'stale') {
    hints.push('Index is stale — run build_index for better results');
  }
  if (indexFreshness === 'unavailable') {
    hints.push('No symbol index — run build_index for graph expansion and ranking boosts');
  }
  if (semanticSummary?.provider === 'fallback' || semanticSummary?.confidence === 'none') {
    hints.push('Semantic expansion unavailable — import graph used as fallback');
  } else if (semanticSummary?.filesAdded > 0) {
    hints.push(`Semantic expansion added ${semanticSummary.filesAdded} related file(s)`);
  }
  if (!diff && context.length === 0) {
    hints.push('No relevant files were retrieved. Try a specific file, symbol, or narrower technical term; no code was inspected.');
  }
  if (retrievalFallback) {
    hints.push('Initial retrieval returned no files or only weak matches; additional technical terms were searched.');
  }
  if (diff && context.length === 0) {
    hints.push(diffSummary?.error || 'No changed files found for the given diff ref');
  }
  if (context.length > 0 && symbolCandidates.length === 0) {
    const topCtx = context[0];
    if (topCtx.symbols?.length) {
      hints.push(`Inspect symbols with smart_read: ${topCtx.symbols.slice(0, 3).join(', ')}`);
    }
  }

  // Estimate a bounded alternative: read at most the first five returned files.
  // Never count files merely considered by the ranker or repeatedly count a symbol.
  totalRawTokens = 0;
  const baselineByFile = new Map();
  for (const file of [...new Set(context.map(item => item.file))].slice(0, 5)) {
    try {
      const absolute = resolveSafePath(file, projectRoot);
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || stat.size > 128 * 1024) continue;
      const text = fs.readFileSync(absolute, 'utf8');
      if (!text.includes('\0')) {
        const tokens = countTokens(text);
        baselineByFile.set(file, tokens);
        totalRawTokens += tokens;
      }
    } catch { /* unreadable files do not contribute to the estimate */ }
  }

  const savingsPct = totalRawTokens > 0
    ? Math.round((Math.max(0, totalRawTokens - totalCompressedTokens) / totalRawTokens) * 100)
    : 0;

  const contentTokens = countTokens(context.map((c) => c.content).join('\n'));
  const previewTokens = context.reduce((sum, item) => sum + countTokens(JSON.stringify(item.symbolPreviews ?? [])), 0);
  const contentItems = context.filter((item) => typeof item.content === 'string' && item.content.length > 0).length;
  const primaryItem = context.find((item) => item.role === 'primary');

  const savedTokens = Math.max(0, totalRawTokens - totalCompressedTokens);
  


  let reason = DECISION_REASONS.TASK_CONTEXT;
  if (diff) {
    reason = DECISION_REASONS.DIFF_ANALYSIS;
  } else if (context.some(c => c.role === 'caller' || c.role === 'test')) {
    reason = DECISION_REASONS.RELATED_FILES;
  }
  
  recordDecision({
    tool: 'smart_context',
    action: `build context for "${task}"`,
    reason,
    alternative: 'Multiple smart_read + smart_search calls',
    expectedBenefit: `${EXPECTED_BENEFITS.TOKEN_SAVINGS(savedTokens)}, ${EXPECTED_BENEFITS.COMPLETE_CONTEXT}`,
    context: `${context.length} files, ${totalCompressedTokens} tokens (${savingsPct}% compression)`,
  });

  if (prefetch && context.length > 0) {
    try {
      await recordContextAccess({
        task,
        intent: resolvedIntent,
        files: context.map((item, idx) => ({
          path: item.file,
          relevance: item.role === 'primary' ? 1.0 : (item.role === 'test' ? 0.9 : 0.7),
          order: idx
        }))
      });
    } catch (err) { process.stderr.write(`[devctx] smart_context: recordContextAccess failed: ${err.message}\n`); }
  }

  const COVERAGE_RANK = { full: 2, partial: 1, none: 0 };
  const coverageMin = (vals) => {
    if (vals.length === 0) return 'none';
    let min = 2;
    for (const v of vals) min = Math.min(min, COVERAGE_RANK[v] ?? 0);
    return ['none', 'partial', 'full'][min];
  };
  const uniqueExts = [...new Set(context.map((c) => path.extname(c.file).toLowerCase()))];
  const perFile = uniqueExts.map((e) => getGraphCoverage(e));

  const graphCov = {
    imports: coverageMin(perFile.map((c) => c.imports)),
    tests: coverageMin(perFile.map((c) => c.tests)),
  };

  const filesIncluded = new Set(context.map((c) => c.file)).size;

  if (progress) {
    progress.complete({
      task: task.substring(0, 80),
      files: filesIncluded,
      savedTokens,
      savingsPct: totalRawTokens > 0 ? ((savedTokens / totalRawTokens) * 100).toFixed(1) : null,
    });
  }

  const priorKnowledge = process.env.DEVCTX_NAVIGATION_MODULE==='1'?[]:await recallProjectLearning({ task, scope: root, maxTokens: Math.min(240, Math.floor(effectiveMaxTokens / 10)) });
  const result = {
    success: true,
    ...(priorKnowledge.length ? { priorKnowledge } : {}),
    task,
    ...(scope ? { workspaceScope: scope } : {}),
    intent: resolvedIntent,
    indexFreshness,
    confidence: { indexFreshness, graphCoverage: graphCov },
    retrievalStatus: context.length ? 'matches' : 'no_context',
    ...(retrievalFallback ? { retrievalFallback } : {}),
    context,
    ...(includeSet.has('graph') ? { graph: graphSummary, graphCoverage: graphCov } : {}),
    ...(semanticSummary ? { semantic: { ...semanticSummary, symbolsResolved: semanticSummary.symbolsResolved?.map(item => item.filePath ? { ...item, filePath: displayPath(item.filePath) } : item) } } : {}),
    stats: {
      filesIncluded,
      filesEvaluated: expanded.size,
      detailMode,
      maxTokens: effectiveMaxTokens,
      totalTokens: countTokens(JSON.stringify(context)),
      estimatedBaselineTokens: totalRawTokens,
      savingsInterpretation: 'Theoretical upper bound against up to five returned files, not measured agent savings.',
      ...(prefetchResult ? {
        prefetch: {
          enabled: true,
          confidence: prefetchResult.confidence || 0,
          predictedFiles: prefetchResult.predicted?.length || 0,
          matchedPattern: prefetchResult.matchedPattern || null,
        },
      } : {}),
      ...(semanticSummary ? {
        semantic: {
          enabled: true,
          provider: semanticSummary.provider,
          confidence: semanticSummary.confidence,
          filesAdded: semanticSummary.filesAdded,
          symbolsResolved: semanticSummary.symbolsResolved?.filter((item) => item.found).length ?? 0,
        },
      } : {}),
    },
    ...(includeSet.has('hints') ? { hints } : {}),
  };

  if (normalizedTokenBudget) {
    result.taskBudget = normalizedTokenBudget;
    result.remainingBudget = budgetWindow.remainingBudget;
  }

  if (diffSummary) {
    diffSummary.included = context.filter((c) => c.role === 'primary').length;
    result.diffSummary = diffSummary;
  }

  if (effectiveMaxTokens>=2000 && includeSet.has('content') && ['implementation','debug','tests','refactor'].includes(resolvedIntent) && context.length) {
    try { result.taskPacket=taskPacket({root:projectRoot,scope,index,context,graph:graphSummary}); } catch { /* supplementary hints must not block context */ }
  }
  let final = fitContextResponse(result, effectiveMaxTokens);
  const delivery=(delta || contextId) && final.success!==false ? prepareContextDelta({result:final, root:projectRoot,
    requestKey:JSON.stringify([task,scope,resolvedIntent,detailMode,include??null,entryFile??null,diff??null]),
    contextId}) : null;
  if (delivery) {
    final=fitContextResponse(delivery.result,effectiveMaxTokens);
    if(final.stats){final.stats.filesIncluded=new Set(final.context.map(item=>item.file)).size;final.stats.totalTokens=responseTokens(final.context);}
  }
  const returnedFiles = [...new Set((final.context ?? []).map(item => item.file))];
  const baseline = returnedFiles.slice(0, 5).reduce((sum, file) => sum + (baselineByFile.get(file) ?? 0), 0);
  if (final.stats) final.stats.estimatedBaselineTokens = baseline;
  final = settleResponseBudget(final, { tokenBudget, maxTokens, compact: fitContextResponse, empty: { context: [] } });
  delivery?.remember(final);
  const compressed = responseTokens(final);
  const saved = Math.max(0, baseline - compressed);
  await persistMetrics({
    tool: 'smart_context', target: `${root} :: ${task}`, rawTokens: baseline,
    metadata: { baseline: 'top-5-returned-files-up-to-128KiB', theoretical: true },
    compressedTokens: compressed, savedTokens: saved,
    savingsPct: baseline ? Math.round(saved / baseline * 100) : 0,
    timestamp: new Date().toISOString(),
  });
  recordToolUsage({ tool: 'smart_context', savedTokens: saved, target: task });
  recordDevctxOperation();
  return final;
};
