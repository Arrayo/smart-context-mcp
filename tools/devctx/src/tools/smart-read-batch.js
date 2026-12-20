import { smartRead } from './smart-read.js';
import { resolveTokenBudgetWindow, settleResponseBudget } from '../utils/task-budget.js';
import { countTokens } from '../tokenCounter.js';

const serializedTokens = value => countTokens(JSON.stringify(value));

const smartReadBatchInternal = async ({ files, maxTokens, tokenBudget, includeMetrics = false }) => {
  const results = [];
  let totalTokens = 0;
  const limit = resolveTokenBudgetWindow({ maxTokens, tokenBudget }).effectiveMaxTokens;

  const responseFor = (items, tokens, stopped = false) => {
    const filesSkipped = stopped ? files.length - items.length : 0;
    return {
      results: items,
      metrics: { totalTokens: tokens, filesRead: items.length, filesSkipped },
      ...(stopped ? {
        budgetApplied: true,
        budgetDetails: {
          scope: 'batch', maxTokens: limit, actions: ['batch_stopped_early'],
          filesRead: items.length, filesSkipped, stopReason: 'batch_token_limit',
          ...(files[items.length] ? { stoppedBefore: files[items.length].path } : {}),
        },
      } : {}),
      ...(tokenBudget ? { taskBudget: tokenBudget } : {}),
    };
  };

  const stop = () => {
    const full = responseFor(results, totalTokens, true);
    if (!limit || serializedTokens(full) <= limit) return full;
    const compact = { results, metrics: full.metrics, budgetApplied: true,
      budgetDetails: { scope: 'batch', maxTokens: limit, actions: ['batch_stopped_early'] } };
    if (serializedTokens(compact) <= limit) return compact;
    return { success: false, error: 'Response budget too small', results: [] };
  };

  for (const [index, item] of files.entries()) {
    // Reserve room for metadata and preserve the global limit on the first read.
    const overhead = limit === null ? 0 : serializedTokens(responseFor(results, totalTokens, true)) + 36;
    const remaining = limit === null ? null : limit - overhead;
    if (remaining !== null && remaining <= 0) return stop();
    const itemLimit = remaining === null ? item.maxTokens : Math.min(item.maxTokens ?? remaining, remaining);

    let entry;
    try {
      const readResult = await smartRead({
        filePath: item.path,
        mode: item.mode,
        symbol: item.symbol,
        startLine: item.startLine,
        endLine: item.endLine,
        maxTokens: itemLimit,
        includeMetrics,
      });

      if (readResult.error) {
        entry = { filePath: item.path, mode: item.mode ?? 'outline', error: readResult.error };
      } else {
        entry = {
          filePath: readResult.filePath,
          mode: readResult.mode,
          parser: readResult.parser,
          truncated: readResult.truncated,
          content: readResult.content,
          ...(includeMetrics && readResult.metrics ? { metrics: readResult.metrics } : {}),
          ...(readResult.indexHint !== undefined ? { indexHint: readResult.indexHint } : {}),
          ...(readResult.chosenMode ? { chosenMode: readResult.chosenMode } : {}),
          ...(readResult.budgetApplied ? { budgetApplied: true, budgetDetails: readResult.budgetDetails } : {}),
        };
      }
    } catch (err) {
      entry = { filePath: item.path, mode: item.mode ?? 'outline', error: err.message || 'Failed to read file' };
    }
    const fits = candidate => {
      const tokens = totalTokens + countTokens(candidate.content ?? '');
      return limit === null || serializedTokens(responseFor([...results, candidate], tokens, index < files.length - 1)) <= limit;
    };
    if (!fits(entry)) {
      if (typeof entry.content !== 'string') return stop();
      // Keep useful code in the first item even when per-file diagnostics
      // would overflow the batch. The outer envelope remains authoritative.
      const content = entry.content;
      const compact = { filePath: entry.filePath, mode: entry.mode, parser: entry.parser,
        truncated: true, budgetApplied: true, content: '' };
      if (!fits(compact)) return stop();
      let low = 0;
      let high = content.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits({ ...compact, content: content.slice(0, mid) })) low = mid;
        else high = mid - 1;
      }
      compact.content = content.slice(0, low);
      const lastLine = compact.content.lastIndexOf('\n');
      if (lastLine > 0 && low < content.length) compact.content = compact.content.slice(0, lastLine);
      if (!compact.content || !fits(compact)) return stop();
      entry = compact;
    }
    results.push(entry);
    totalTokens += countTokens(entry.content ?? '');
  }

  return responseFor(results, totalTokens);
};

export const smartReadBatch = async (args) => settleResponseBudget(await smartReadBatchInternal(args), {
  tokenBudget: args.tokenBudget, maxTokens: args.maxTokens, empty: { results: [] },
  compact: value => ({ results: value.results ?? [], budgetApplied: true }),
});
