import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { scrubContent } from './global-memory/scrub.js';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { getRepoMutationSafety } from './repo-safety.js';
import { countTokens } from './tokenCounter.js';
import { projectRoot } from './utils/paths.js';
import {
  ACTIVE_SESSION_SCOPE,
  getStateDbPath,
  importLegacyState,
  insertMetricEvent,
  withStateDb,
  withStateDbSnapshot,
} from './storage/sqlite.js';

const defaultMetricsDir = () => path.join(projectRoot, '.devctx');
const defaultMetricsFile = () => path.join(defaultMetricsDir(), 'metrics.jsonl');
const resolveEnvMetricsFile = () => process.env.DEVCTX_METRICS_FILE?.trim() || null;
export const getMetricsFilePath = () => resolveEnvMetricsFile() ?? defaultMetricsFile();

let lastEnsuredDir = null;

const ensureMetricsDir = async (filePath) => {
  const dir = path.dirname(filePath);
  if (dir === lastEnsuredDir) return;
  await fs.mkdir(dir, { recursive: true });
  lastEnsuredDir = dir;
};

export const buildMetrics = ({ tool, target, rawText, compressedText }) => {
  const rawTokens = countTokens(rawText);
  const compressedTokens = countTokens(compressedText);
  const savedTokens = Math.max(0, rawTokens - compressedTokens);
  const savingsPct = rawTokens === 0 ? 0 : Number(((savedTokens / rawTokens) * 100).toFixed(2));

  return {
    tool,
    target,
    rawTokens,
    compressedTokens,
    savedTokens,
    savingsPct,
    timestamp: new Date().toISOString(),
  };
};

export const getCompressedTokens = (entry) => Number(entry.compressedTokens ?? entry.finalTokens ?? 0);

export const getSavedTokens = (entry, compressedTokens = getCompressedTokens(entry)) => {
  if (entry.savedTokens !== undefined) {
    return Number(entry.savedTokens ?? 0);
  }

  return Math.max(0, Number(entry.rawTokens ?? 0) - compressedTokens);
};

export const getEntrySavingsPct = (
  entry,
  compressedTokens = getCompressedTokens(entry),
  savedTokens = getSavedTokens(entry, compressedTokens),
) => {
  const rawTokens = Number(entry.rawTokens ?? 0);
  return rawTokens > 0 ? Number(((savedTokens / rawTokens) * 100).toFixed(2)) : 0;
};

export const getNetSavedTokens = (savedTokens, overheadTokens = 0) =>
  Math.max(0, Number(savedTokens ?? 0) - Math.max(0, Number(overheadTokens ?? 0)));

export const MAX_METRICS_BYTES = 1024 * 1024;
export const KEEP_LINES_AFTER_ROTATION = 500;

const rotateIfNeeded = async (filePath) => {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size <= MAX_METRICS_BYTES) return;

    const content = await fs.readFile(filePath, 'utf8');
    const lines = content.trim().split('\n');
    const kept = lines.slice(-KEEP_LINES_AFTER_ROTATION).join('\n') + '\n';
    await fs.writeFile(filePath, kept, 'utf8');
  } catch {
    // file might not exist yet
  }
};

const readActiveSessionIdFromDb = (db) =>
  db.prepare('SELECT session_id FROM active_session WHERE scope = ?').get(ACTIVE_SESSION_SCOPE)?.session_id ?? null;

const getSqliteSafetyPolicy = () => {
  return getRepoMutationSafety();
};

export const getActiveSessionId = async () => {
  const safety = getSqliteSafetyPolicy();
  const stateDbPath = getStateDbPath();
  if (safety.shouldBlock) {
    if (!fsSync.existsSync(stateDbPath)) {
      return null;
    }

    return withStateDbSnapshot((db) => readActiveSessionIdFromDb(db), { filePath: stateDbPath });
  }

  await importLegacyState();
  return withStateDb((db) => readActiveSessionIdFromDb(db));
};

const appendLegacyMetricsFile = async (entry) => {
  const envFile = resolveEnvMetricsFile();
  if (!envFile) {
    return;
  }

  const filePath = path.resolve(envFile);
  await ensureMetricsDir(filePath);
  await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  await rotateIfNeeded(filePath);
};

const metricRequests = new AsyncLocalStorage();
export const withMetricRequest = async (tool, fn) => {
  const request = { id: randomUUID(), tool, baseline: null };
  return metricRequests.run(request, async () => {
    const started = Date.now();
    const result = await fn();
    const text = (result?.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('');
    const compressedTokens = countTokens(text);
    const rawTokens = request.baseline?.rawTokens ?? 0;
    const comparable = rawTokens > 0 && !result?.isError;
    await persistMetrics({ tool, action: 'delivery', rawTokens, compressedTokens,
      savedTokens: comparable ? rawTokens - compressedTokens : 0,
      savingsPct: comparable ? (rawTokens - compressedTokens) / rawTokens * 100 : 0,
      metadata: { origin: 'delivery', requestId: request.id, baselineKnown: comparable,
        theoretical: true, baseline: request.baseline?.metadata?.baseline ?? 'tool-specific-estimate',
        latencyMs: Date.now() - started, error: !!result?.isError }, timestamp: new Date().toISOString() });
    return result;
  });
};

export const persistMetrics = async (entry) => {
  if(process.env.DEVCTX_NAVIGATION_MODULE==='1') return;
  const request = metricRequests.getStore();
  if (request && entry.metadata?.origin !== 'delivery') {
    const rootTool = request.tool === 'smart_resume' ? 'smart_turn' : request.tool;
    if (entry.tool === rootTool && Number(entry.rawTokens) > 0) request.baseline = entry;
    entry = { ...entry, metadata: { ...entry.metadata, origin: 'internal', requestId: request.id } };
  }
  if (typeof entry.target === 'string') entry = { ...entry, target: scrubContent(entry.target) };
  let enrichedEntry = entry;

  try {
    const resolvedInput = resolveMetricsInput();
    const safety = getSqliteSafetyPolicy();

    if (!safety.shouldBlock) {
      await importLegacyState();
      if (getSqliteSafetyPolicy().shouldBlock) return;

      await withStateDb((db) => {
        const sessionId = entry.sessionId ?? readActiveSessionIdFromDb(db);
        enrichedEntry = sessionId ? { ...entry, sessionId } : entry;

        if (resolvedInput.kind === 'sqlite') {
          insertMetricEvent(db, enrichedEntry);
        }
      });
    }
  } catch {
    // best-effort — never fail a tool call for metrics
  }

  try {
    await appendLegacyMetricsFile(enrichedEntry);
  } catch {
    // best-effort — never fail a tool call for metrics
  }
};

export const resolveMetricsInput = ({ file } = {}) => {
  if (file) {
    return {
      kind: 'file',
      storagePath: path.resolve(file),
      filePath: path.resolve(file),
      source: 'explicit',
    };
  }

  const envFile = resolveEnvMetricsFile();
  if (envFile) {
    const filePath = path.resolve(envFile);
    return {
      kind: 'file',
      storagePath: filePath,
      filePath,
      source: 'env_file',
    };
  }

  const storagePath = getStateDbPath();
  return {
    kind: 'sqlite',
    storagePath,
    filePath: storagePath,
    source: 'sqlite',
  };
};

export const readMetricsEntries = (filePath) => {
  if (!fsSync.existsSync(filePath)) {
    throw new Error(`No metrics file found at ${filePath}`);
  }

  const lines = fsSync.readFileSync(filePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const entries = [];
  const invalidLines = [];

  lines.forEach((line, index) => {
    try {
      entries.push(JSON.parse(line));
    } catch {
      invalidLines.push(index + 1);
    }
  });

  return { entries, invalidLines };
};

export const aggregateMetrics = (entries) => {
  const byTool = new Map();
  const overheadByTool = new Map();
  let rawTokens = 0;
  let compressedTokens = 0;
  let savedTokens = 0;
  let overheadTokens = 0;

  const delivered = entries.filter(entry => entry.metadata?.origin === 'delivery');
  const internalEvents = entries.filter(entry => entry.metadata?.origin === 'internal').length;
  const legacyCount = entries.length - delivered.length - internalEvents;
  const comparable = delivered.filter(entry => entry.metadata?.baselineKnown);
  const signedDelta = comparable.reduce((sum, entry) => sum + Number(entry.rawTokens ?? 0) - getCompressedTokens(entry), 0);
  const counted = entries.filter(entry => entry.metadata?.origin !== 'internal');
  for (const entry of counted) {
    const tool = entry.tool ?? 'unknown';
    const compressedTokensForEntry = getCompressedTokens(entry);
    const savedTokensForEntry = getSavedTokens(entry, compressedTokensForEntry);
    const overheadTokensForEntry = Math.max(0, Number(entry.metadata?.overheadTokens ?? 0));
    const current = byTool.get(tool) ?? {
      tool,
      count: 0,
      rawTokens: 0,
      compressedTokens: 0,
      savedTokens: 0,
    };

    current.count += 1;
    current.rawTokens += Number(entry.rawTokens ?? 0);
    current.compressedTokens += compressedTokensForEntry;
    current.savedTokens += savedTokensForEntry;
    byTool.set(tool, current);

    const overheadCurrent = overheadByTool.get(tool) ?? {
      tool,
      count: 0,
      overheadTokens: 0,
    };
    if (overheadTokensForEntry > 0) {
      overheadCurrent.count += 1;
      overheadCurrent.overheadTokens += overheadTokensForEntry;
      overheadByTool.set(tool, overheadCurrent);
    }

    rawTokens += Number(entry.rawTokens ?? 0);
    compressedTokens += compressedTokensForEntry;
    savedTokens += savedTokensForEntry;
    overheadTokens += overheadTokensForEntry;
  }

  const tools = [...byTool.values()]
    .map((item) => ({
      constOverhead: overheadByTool.get(item.tool)?.overheadTokens ?? 0,
      ...item,
    }))
    .map((item) => ({
      ...item,
      overheadTokens: item.constOverhead,
      netSavedTokens: getNetSavedTokens(item.savedTokens, item.constOverhead),
      savingsPct: item.rawTokens > 0 ? Number(((item.savedTokens / item.rawTokens) * 100).toFixed(2)) : 0,
      netSavingsPct: item.rawTokens > 0
        ? Number(((getNetSavedTokens(item.savedTokens, item.constOverhead) / item.rawTokens) * 100).toFixed(2))
        : 0,
    }))
    .map(({ constOverhead, ...item }) => item)
    .sort((a, b) => b.savedTokens - a.savedTokens || b.count - a.count || a.tool.localeCompare(b.tool));

  const overheadTools = [...overheadByTool.values()]
    .sort((a, b) => b.overheadTokens - a.overheadTokens || b.count - a.count || a.tool.localeCompare(b.tool));

  const netSavedTokens = getNetSavedTokens(savedTokens, overheadTokens);

  const topTools = tools
    .slice()
    .sort((a, b) => b.netSavedTokens - a.netSavedTokens)
    .slice(0, 3)
    .filter((tool) => tool.netSavedTokens > 0)
    .map((tool) => ({
      tool: tool.tool,
      netSavedTokens: tool.netSavedTokens,
      netSavingsPct: tool.netSavingsPct,
      count: tool.count,
    }));

  return {
    count: counted.length,
    delivery: { calls: delivered.length, tokens: delivered.reduce((sum, entry) => sum + getCompressedTokens(entry), 0),
      comparableCalls: comparable.length, signedEstimatedSavings: signedDelta, internalEvents, legacyCount,
      note: 'Response text tokens, not provider billing; estimates exclude internal operations.' },
    rawTokens,
    compressedTokens,
    savedTokens,
    savingsPct: rawTokens > 0 ? Number(((savedTokens / rawTokens) * 100).toFixed(2)) : 0,
    netSavedTokens,
    netSavingsPct: rawTokens > 0 ? Number(((netSavedTokens / rawTokens) * 100).toFixed(2)) : 0,
    topTools,
    tools,
    overheadTokens,
    overheadPctOfRaw: rawTokens > 0 ? Number(((overheadTokens / rawTokens) * 100).toFixed(2)) : 0,
    overheadTools,
  };
};
