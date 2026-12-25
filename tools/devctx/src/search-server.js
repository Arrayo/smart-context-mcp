// Opt-in code navigation module, not part of the default server.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { smartRead } from './tools/smart-read.js';
import { smartSearch } from './tools/smart-search.js';
import { smartContext } from './tools/smart-context.js';
import { smartCode } from './tools/smart-code.js';
import { asTextResult, version } from './server.js';
import { repository } from './core/repository.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const createSearchServer = () => {
  process.env.DEVCTX_NAVIGATION_MODULE='1';
  process.env.DEVCTX_STATE_DB_PATH=path.join(repository().root,'.devctx','navigation-cache.sqlite');
  const server=new McpServer({name:'devctx-navigation',version},{instructions:'Optional experimental read-only code navigation. Prefer native tools when faster.'});
  const registerTool=(name,...args)=>server.tool(name,...args);
  registerTool(
    'smart_read',
    'Read a file with token-efficient modes. ALWAYS prefer outline/signatures/symbol/explain over full. Reading cascade: outline → signatures → symbol → explain → range → full (last resort). Mode guide: outline (compact structure): file structure, exports, top-level symbols — use first for orientation. signatures (compact declarations): function signatures with parameters and return types — use when you need the API surface. symbol: extract specific functions/classes by name (string or array) — use when you know what to read; add context=true for callers, tests, and dependencies. explain (compact explanation): one-shot compact summary of a symbol (signature, docstring, first body line, side effects, caller count). Cached in SQLite by content hash — repeat calls avoid redundant parsing but still return tokens. Requires symbol. range: specific line range — use only when you need exact lines. full: raw content, no savings — explicit last resort; with a token budget it degrades to lighter modes first and reports `fullMode` metadata explaining whether full was actually used. maxTokens: token budget — auto-degrades to lighter modes before truncation; when the budget changes the result, `budgetDetails` reports the final mode, truncation actions, and marks `scope="content"`. Supports JS/TS, Python, Go, Rust, Java, C#, Kotlin, PHP, Swift, shell, Terraform, Dockerfile, SQL, JSON, TOML, YAML.',
    {
      filePath: z.string(),
      mode: z.enum(['full', 'outline', 'signatures', 'range', 'symbol', 'explain']).optional(),
      startLine: z.number().optional(),
      endLine: z.number().optional(),
      symbol: z.union([z.string(), z.array(z.string())]).optional(),
      maxTokens: z.number().int().min(1).optional(),
      tokenBudget: z.union([
        z.number().int().min(1),
        z.object({
          id: z.string().optional(),
          maxTokens: z.number().int().min(1),
          shared: z.boolean().optional(),
        }),
      ]).optional(),
      context: z.boolean().optional(),
    },
    async ({ filePath, mode = 'outline', startLine, endLine, symbol, maxTokens, tokenBudget, context }) =>
      asTextResult(await smartRead({ filePath, mode, startLine, endLine, symbol, maxTokens, tokenBudget, context })),
  );
  registerTool(
    'smart_search',
    'Search code with ranked, deduplicated results and index boosting. Best for: finding where a symbol is defined/used, understanding call chains, locating implementations. Use mode="needle" for exact string matching. Balanced and semantic modes ignore natural-language stopwords, weight distinct terms by observed file frequency, and favor filenames, directories and declared identifiers, with didYouMean hints when applicable. Optional intent adjusts ranking. `mode` controls search strategy: `needle` = exact literal only (no regex or term expansion), `balanced` = exact + regex + term expansion + indexed identifier words (default), `semantic` = local similarity ranking with explicit availability and fallback status. maxFiles caps the number of files returned (default 5). maxTokens caps the overall response payload (if the minimum error envelope cannot fit, a clear budget error is returned): `matches` is truncated first, then optional diagnostics and semantic blocks are compacted or omitted if needed. When budgeting happens, `budgetDetails` reports `actions`, which sections were compacted, and marks `scope="response"`. kinds filters results by symbol kind from the index — e.g. ["adr","adr-section"] returns only architecture decision docs; ["class","function"] returns only those declarations; use to scope a query to a domain. `semantic=true` remains supported as a legacy alias for `mode="semantic"`. semanticLimit caps the semantic block (default 8). Top ranked files include `matchedBy`, `boostSource`, `scoreBreakdown`, and `whyRanked` so ranking decisions are inspectable. Semantic mode uses local similarity, not a remote embedding model; semanticAvailable, semanticApplied and warnings expose bounded fallback. When more files exist beyond the initial window, the response includes `hasMore`, `totalFiles`, and `nextSuggestedMaxFiles` to support expansion on demand. When the search is too broad or returns nothing useful, the response also includes actionable `suggestions` for refining the query, mode, or kinds.',
    {
      query: z.string(),
      cwd: z.string().optional(),
      intent: z.enum(['implementation', 'debug', 'tests', 'config', 'docs', 'explore']).optional(),
      maxFiles: z.number().int().min(1).max(50).optional(),
      maxTokens: z.number().int().min(1).optional(),
      kinds: z.array(z.string()).optional(),
      mode: z.enum(['needle', 'balanced', 'semantic']).optional(),
      semantic: z.boolean().optional(),
      semanticLimit: z.number().int().min(1).max(50).optional(),
    },
    async ({ query, cwd, intent, maxFiles, maxTokens, kinds, mode, semantic, semanticLimit }) =>
      asTextResult(await smartSearch({ query, cwd, intent, maxFiles, maxTokens, kinds, mode, semantic, semanticLimit })),
  );
  registerTool(
    'smart_context',
    'PREFERRED for multi-file tasks. Gets curated context in one call — replaces the manual search → read → read cycle. Combines search + graph expansion + selective reading. Primary files always include content (signatures) in balanced mode — reduces follow-up smart_read calls. Options: intent, maxTokens (serialized response budget, default 12000; an impossibly small limit returns a budget error), diff (true for HEAD or branch name), detail (minimal/balanced/deep), include (content/graph/hints/symbolDetail/semantic), prefetch (true for predictive loading). Semantic expansion is automatic for explicit caller/reference/implementation questions with one unambiguous JS/TS symbol in small indexed projects; pass include including "semantic" to force it. Explicit include overrides automatic expansion. Import graph remains the fallback. Nested project paths in the task or the nearest application to the working directory can automatically scope retrieval; explicit cwd overrides it. Local technical aliases support common multilingual queries; if no files match, bounded alternative queries are tried and no-context results are explicit. Paths mode: pass `paths: { from, to }` to traverse the import graph between two files or symbols (BFS, max 5 hops by default). Returns the chain of files with signatures per hop, or nearest neighbors when no path exists. Use this instead of multiple smart_read+smart_search cycles to answer "how does X reach Y?". Call smart_context FIRST before individual smart_read/smart_search calls.',
    {
      task: z.string().optional(),
      cwd: z.string().optional().describe('Explicit scope inside the project; dot searches the workspace root.'),
      intent: z.enum(['implementation', 'debug', 'tests', 'config', 'docs', 'explore']).optional(),
      maxTokens: z.number().optional(),
      tokenBudget: z.union([
        z.number().int().min(1),
        z.object({
          id: z.string().optional(),
          maxTokens: z.number().int().min(1),
          shared: z.boolean().optional(),
        }),
      ]).optional(),
      entryFile: z.string().optional(),
      diff: z.union([z.boolean(), z.string()]).optional(),
      detail: z.enum(['minimal', 'balanced', 'deep']).optional(),
      include: z.array(z.enum(['content', 'graph', 'hints', 'symbolDetail', 'semantic'])).optional(),
      prefetch: z.boolean().optional(),
      paths: z.object({
        from: z.string(),
        to: z.string(),
      }).optional(),
      pathMaxHops: z.number().int().min(1).max(10).optional(),
      pathDirected: z.boolean().optional(),
      delta: z.boolean().optional().describe('Request a context delivery ID to reuse with the same task while the client retains earlier content.'),
      contextId: z.string().optional().describe('Previous context delivery ID; absent or expired IDs return full context.'),
    },
    async ({ task, intent, maxTokens, tokenBudget, entryFile, cwd, diff, detail, include, prefetch, paths, pathMaxHops, pathDirected, delta, contextId }) =>
      asTextResult(await smartContext({ task, intent, maxTokens, tokenBudget, entryFile, cwd, diff, detail, include, prefetch, paths, pathMaxHops, pathDirected, delta, contextId })),
  );
  registerTool(
    'smart_code',
    'Read-only JavaScript/TypeScript symbol navigation, diagnostics and impact. Experimental optional module.',
    {
      action: z.enum(['definition', 'references', 'implementations', 'diagnostics', 'impact']),
      filePath: z.string().optional(),
      symbol: z.string().optional(),
      line: z.number().int().min(0).optional(),
      character: z.number().int().min(0).optional(),
      includeTests: z.boolean().optional(),
      maxResults: z.number().int().min(1).max(100).optional(),
      maxHops: z.number().int().min(1).max(5).optional(),
    },
    async ({ action, filePath, symbol, line, character, includeTests, maxResults, maxHops }) =>
      asTextResult(await smartCode({ action, filePath, symbol, line, character, includeTests, maxResults, maxHops })),
  );
  return server;
};
export const runSearchServer = async () => {
  const check=spawnSync('rg',['--version'],{stdio:'ignore',timeout:3000});
  if(check.status!==0) throw new Error('Optional navigation requires ripgrep (rg) on PATH. The core smart-context-server does not require it.');
  const server=createSearchServer();
  await server.connect(new StdioServerTransport());
  return server;
};
