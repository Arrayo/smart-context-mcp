import { projectRoot } from '../utils/paths.js';
import { applyStagedEdits, readEditTarget, previewChange } from '../utils/staged-edits.js';
import { recordToolUsage } from '../usage-feedback.js';
import { recordDecision, DECISION_REASONS, EXPECTED_BENEFITS } from '../decision-explainer.js';
import { recordDevctxOperation } from '../missed-opportunities.js';
import { countTokens } from '../tokenCounter.js';
import { persistMetrics } from '../metrics.js';

export const smartEdit = ({ pattern, replacement, files, mode = 'literal', dryRun = false, expectedHashes, expectedMatches }) => {
  const startTime = Date.now();
  
  recordDecision({
    tool: 'smart_edit',
    reason: DECISION_REASONS.BATCH_OPERATION,
    benefit: EXPECTED_BENEFITS.EFFICIENCY,
  });

  recordDevctxOperation('smart_edit');

  const results = [], edits = [], seen = new Set();
  let totalMatches = 0;
  if (typeof pattern !== 'string' || !pattern.length || typeof replacement !== 'string' ||
      !['literal', 'regex'].includes(mode) || !Array.isArray(files) || !files.length || files.length > 200) {
    return { success: false, error: 'Provide a non-empty pattern, replacement, valid mode and 1–200 files.' };
  }

  for (const file of files) {
    try {
      const { content, hash, absolute } = readEditTarget(file, projectRoot);
      if (seen.has(absolute)) throw new Error('Duplicate edit target');
      seen.add(absolute);
      if (expectedHashes && expectedHashes[file] !== hash) throw new Error('File hash mismatch; re-read or preview the current file');
      let updatedContent, matches;
      if (mode === 'regex') {
        const regex = new RegExp(pattern, 'gm');
        matches = (content.match(regex) ?? []).length;
        updatedContent = content.replace(regex, replacement);
      } else {
        const parts = content.split(pattern);
        matches = parts.length - 1;
        updatedContent = parts.join(replacement);
      }
      if (expectedMatches && expectedMatches[file] !== matches) throw new Error('Unexpected match count: ' + matches);
      const wouldModify = content !== updatedContent;
      totalMatches += matches;
      results.push({ file, matches, hash, replaced: false, wouldModify,
        ...(dryRun && wouldModify ? { preview: previewChange(content, updatedContent) } : {}) });
      if (wouldModify) edits.push({ file, originalContent: content, updatedContent, hash });
    } catch (error) {
      results.push({ file, error: error.message });
    }
  }

  const valid = results.every(r => !r.error);
  const applied = !dryRun && valid ? applyStagedEdits(edits, projectRoot) : null;
  const written = new Set(applied?.written ?? []);
  for (const result of results) result.replaced = written.has(result.file);
  const response = {
    success: valid && (applied?.success ?? true),
    mode, pattern, dryRun, totalFiles: files.length,
    filesModified: written.size,
    filesWouldModify: edits.length,
    totalMatches,
    totalReplacements: results.filter(r => r.replaced).reduce((sum,r) => sum + r.matches, 0),
    results,
    ...(applied && !applied.success ? { error: applied.error, rollbackConflicts: applied.rollbackConflicts } : {}),
    ...(!valid ? { error: 'Batch validation failed; no files were written.' } : {}),
    ...(!totalMatches && valid ? { warnings: ['No matches found; no edits performed.'] } : {}),
  };

  const outputStr = JSON.stringify(response);
  const tokens = countTokens(outputStr);

  persistMetrics({
    tool: 'smart_edit',
    rawTokens: 0,
    compressedTokens: tokens,
    savedTokens: 0,
    savingsPct: 0,
    latencyMs: Date.now() - startTime,
  });

  recordToolUsage({
    tool: 'smart_edit',
    rawTokens: 0,
    compressedTokens: tokens,
    savedTokens: 0,
    savingsPct: 0,
  });

  return response;
};
