# smart-context-mcp

## Release 2.7.0 — verified development workflows

- **Verification:** `smart_test(action="plan")` detects the nearest application and its available runner/check scripts without executing anything. `run` supports project-scoped cwd and explicit file targets; it separates process completion from observed test success, reports test counts, and treats empty/unknown-count suites as incomplete. `verification` retrieves the latest observed run and detects Git snapshot changes. Ignored files, dependencies, environment and external services are not part of this snapshot.
- **Playbooks:** stop on failed test/review/shell outcomes, not just tool errors. Preflight plans by default; `args.runTests=true` explicitly requests an actual suite, optionally with `args.cwd`. A planning-only preflight is not verification. Project scripts run local code; approve only trusted commands.
- **Safe editing:** `smart_edit` validates the whole batch before writing, previews the changed region, and accepts `expectedHashes` (SHA-256 per file) and `expectedMatches`. Semantic rename rejects ambiguous targets; provide filePath and, when needed, exact 0-based line/character. Supply preview hashes for safe reapplication. Writes are atomic per file, with guarded best-effort batch rollback, not a filesystem-wide transaction. A concurrent edit may still require manual reconciliation.
- **Architecture/context:** index version 9 resolves local TypeScript/JavaScript module aliases from project configuration and recognizes JS module test extensions. Curated context can include relevant project rules (untrusted repository data), application scripts, tests and literal HTTP method/path matches. Contract matches are heuristic, not runtime routing or schema proof.
- **Debugging:** failed test runs include a bounded, project-local stack-frame and assertion bundle with prior relevant knowledge. It does not infer a root cause or promise that a proposed fix works.
- **Persistent knowledge:** SQLite schema 12 migrates in place. At an ordinary checkpoint, a reusable worked lesson may include `testEvidenceId` from a passing `smart_test` verification on the same Git snapshot. The association is agent-reported, not causal proof. Historical lessons and negative outcomes remain available indefinitely; previous evidence is not current verification.
- **Incremental delivery:** opt in with `smart_context(delta=true)`, then pass the returned `contextDelta.id` as `contextId` for the same task while the client retains earlier content. Only unchanged delivered items are omitted. Expired, unknown or mismatched IDs return full context; omit the ID after context loss. Receipts are bounded in process memory, not persisted project knowledge.
- **Additional runner adapters:** installed Pytest, Go, Maven, Gradle and .NET commands can be invoked explicitly; the MCP does not install runners; invoked tools may fetch dependencies according to project configuration. Individual file filters are supported only where the adapter can honor them; unknown test counts remain incomplete. Semantic navigation is still JS/TS-based.

## Release 2.6.0 — evidence-aware project memory

- Durable project knowledge never expires solely because of age. Schema 11 migrates surviving knowledge in place; old reports without explicit evidence of outcome are marked `unverified`. Previously deleted text cannot be recovered.
- Ordinary checkpoints accept `update.knowledge` with a stable key, summary, evidence, files and `outcome: worked | failed | partial | unverified`. Reuse the current key and revision for material improvements. Identical retries are idempotent. Exact duplicates in the same file scope resolve to a canonical key; similar entries are flagged for agent review, not silently merged.
- Failed or invalidated lessons remain available as anti-patterns (`recommendation: avoid`), not positive advice. Invalidation retains the original lesson and a reason. The last eight previous material revisions are inspectable; the current knowledge has no time limit.
- `smart_knowledge` is read-only: `action: get` with a key (including aliases), `search` with a query, or `list` with optional status/outcome/freshness filters and pagination. `smart_summary get` also recalls relevant prior knowledge. Retrieval uses technical content and files, not unrelated session goals, and conservative inflection/alias matching.
- Freshness: `unchanged_files` means all named file hashes match, `needs_review` means a fingerprint changed or disappeared, and `unverified` means full fingerprints are unavailable. Historical agent reports and test runs are not current verification. The MCP cannot infer which edit fixed a test; report the change and evidence at a checkpoint.
- `smart_doctor` distinguishes a healthy older schema awaiting migration from damaged storage and never recommends deleting the database. Back up state before upgrades. Existing global memory remains opt-in and separate.

## Release 2.4.0 — search precision and workspace context

- Natural-language search ignores common grammatical words (English and Spanish), weights distinct terms by their observed file frequency, and favors relevant filenames, directories and declared symbols over repeated text. Exact `mode="needle"` remains literal.
- `retrievalConfidence` always reports high/medium/low/none based on ranking separation, evidence and freshness; it is a retrieval heuristic, not a probability.
- `smart_context` can start from a clearly leading conceptual filename/symbol and expand its real import graph and tests; ambiguous and explicit multi-file tasks retain broader retrieval.
- `smart_code(action="diagnostics")` reports syntax/type coverage, warns when JavaScript type checking is disabled, and honors `jsconfig.json`, `tsconfig.json`, `@ts-check` and `@ts-nocheck`.
- Search and context default to the nearest identifiable application when launched inside a workspace subproject. Explicit `cwd: "."` searches the configured workspace root; `cwd` may also target a nested app. Cross-project requests remain broad.

## Release 2.3.0 — continuity and reliability

- Relevant project-local history is recalled automatically in `smart_turn(start)` and `smart_context`: decisions, completed work, blockers and observed test failures/recoveries. Historical evidence is data, not instructions; it does not verify today's code. Older test outcomes include the latest observed outcome of the same command when it differs, so a resolved failure is not presented alone.
- Checkpoint lessons were bounded (160 entries, 180 days; superseded by 2.5.0); resetting a session removes its lessons. Recent test observations are separate (80 runs). Evidence is scrubbed before storage. Global memory remains opt-in.
- Explicit task/session IDs take precedence over the active session; conflicts fail rather than resuming unrelated work.
- Shared budgets charge serialized context, turn and batch-read responses once; individual reads retain content-budget semantics. A minimal failure envelope may exceed an impossibly small remaining budget.
- MCP progress is request-scoped. Blocked/unavailable test runs are distinct from executed failures; local Node, Vitest and Jest runners do not require a general shell executable allowlist.
- Delivery metrics count one MCP response per request, distinguish internal events and report signed theoretical savings rather than claiming billing savings.
- Cross-project searches report coverage and search up to 50 eligible projects by default (`maxProjects` can be set up to 500; use `includeProjects` to target specific projects). Relative imports across configured roots are resolved when indexes are available; incomplete coverage is reported.


MCP server for code-aware context retrieval, compression, and task checkpointing for AI coding agents.

<p align="center">
  <a href="https://www.npmjs.com/package/smart-context-mcp">
    <img src="https://img.shields.io/npm/v/smart-context-mcp.svg" alt="npm version">
  </a>
  <a href="https://opensource.org/licenses/MIT">
    <img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="MIT License">
  </a>
</p>

<p align="center">
  <a href="https://mcprush.com/to/arrayo-smart-context-mcp?ref=badge">
    <img src="https://mcprush.com/badge/arrayo-smart-context-mcp/card.svg" alt="Smart Context MCP on MCPRush">
  </a>
</p>

## Release 2.2.1

- The CLI now responds promptly to `--help` and `--version`; package metadata declares the existing Node.js 22+ server requirement.

- Plain-word searches such as `order mobile detail` can retrieve filenames and declared symbols in camelCase, snake_case or kebab-case without inventing literal text matches. Name coverage outranks repeated text; `didYouMean` provides bounded symbol suggestions, including known local technical aliases.
- `smart_search(mode="semantic")` reports `semanticAvailable`, `semanticApplied` and `semanticStatus`. Local similarity can add candidates; unavailable, bounded or unchanged rankings are explicit. This is local lexical similarity, not a neural translation model. `needle` stays literal.
- `smart_test(action="affected", files=[...])` analyses explicit existing files and their import graph instead of Git changes. Conflicting `ref`/`diff` inputs are rejected; unused action parameters are listed.
- Explicit `maxFiles` is honored beyond the five-file default; response budgets and search scope/ignore rules still apply.

## Release 2.2.0

- `smart_read_batch` applies a response-wide budget from the first file; partial content or an explicit budget error replaces oversized responses.
- `smart_context` compacts optional metadata before dropping related files; `smart_search` rejects budgets too small for a useful response. A minimal error envelope can exceed an impossibly small limit. Individual `smart_read` budgets still limit content, not the entire response.
- Intent classification uses whole words rather than substring matches. A bounded local dictionary expands common technical terms (Spanish, French, Portuguese and German); it is not a general translation model. Empty or uniformly low-confidence retrieval triggers a limited retry and reports that no code was inspected if still empty.
- Explicit file paths and declarations receive priority; evaluation artifacts are demoted, and npm binary names can resolve to verified manifest entrypoints without claiming literal source matches.
- Context explanations and metrics keep estimates distinct from measured agent usage. Existing client rules still work; run `smart-context-init --check` after updating.

## Release 2.1.0

Reliability, diagnostics and more trustworthy context retrieval, without new mandatory commands.

- Git review and affected-test analysis validate the commit ref with Git itself (including `HEAD~3`, `HEAD^` and `@`). They compare the selected commit with the current working tree, including untracked files. Missing repositories or invalid refs return errors. `smart_test(action="run")` always runs the current working tree.
- Review results distinguish no changes, incomplete review and heuristic findings. A heuristic review is not proof of correctness.
- With no explicit project-root setting, the server uses the nearest Git working-tree root. Explicit configuration is preserved. `smart_doctor` warns when Git is unavailable, when its bounded directory sample sees multiple repositories, or when different installed versions are visible on PATH.
- `smart_metrics` reports estimated theoretical savings, not actual agent input-token savings. New search events use at most five returned files and twenty matches per file; context events use up to five returned files (up to 128 KiB per file). Historical events retain their original baselines; boundedRetrievalSavings reports new comparable retrieval estimates separately.
- Planning sessions with no progress are flagged stale after 24 hours; other sessions after 72 hours. The default 30-day retention remains unchanged. Use `smart_summary(action="close")` to archive a session without deleting its history; archived sessions are excluded from implicit resume.
- Use `smart-context-init --target . --check` to check generated configuration and rules without writes. A nonzero exit indicates missing or changed files. Re-run without `--check` to update them.
- To enable automatic command-output capture, set `DEVCTX_OUTPUT_STORE=true` in the MCP server environment. Explicit smart_output calls remain available without this setting.
- Search ranking caps repeated-match influence; import-path search penalizes intermediate barrel files, and minimal context uses remaining budget for the primary symbol when it fits. Import paths are not proof of runtime calls.
- Dry-run edits report zero actual modifications and expose proposed changes separately.
- If cross-project configuration is missing, `cross_project` explains how to create `.devctx-projects.json`.
- Turn startup avoids an implicit broad index refresh; a hard cancellable timeout is not yet implemented.

Node.js 22+ is required for the MCP server and SQLite-backed workflows. See the [release history](https://github.com/Arrayo/smart-context-mcp/blob/main/CHANGELOG.md) for details.

## Automatic workspace scoping

When a normal task names an unambiguous nested project (for example, `Fix loadUser in user-service` or `Fix apps/user-service/src/api.ts`), smart_context can select that project and create its own index on demand. Paths returned in context and the graph remain relative to the original workspace. Explicit entry files can also select a project. No recursive project catalog is required. Ambiguous or cross-project tasks, diff and prefetch retain workspace-wide retrieval. A configured DEVCTX_INDEX_DIR also retains workspace-wide retrieval. Scoped graph coverage is limited to that project's indexed files; query the workspace for cross-project dependencies.

Index schema v8 stores raw import specifiers, refreshes derived graph structures once per incremental batch, and automatically rebuilds older indices. Scoped indices are revalidated on a short interval as they are accessed.


## What it is

An MCP (Model Context Protocol) server that provides specialized tools for reading, searching, and managing code context efficiently. Instead of loading full files or returning massive search results, it compresses information while preserving what matters for the task.

**Interpreting metrics:**
- Tool-level savings are estimated compression against a comparison baseline, not actual agent usage or billing.
- Use `smart_metrics.boundedRetrievalSavings` for the newer bounded search/context estimates; historical rows use earlier baselines.
- Context overhead is tracked separately for gross and net estimates.

**Real adoption in non-trivial tasks:**
- Approximately 70-75% of complex tasks use devctx tools
- Most used: `smart_read` (850+ uses), `smart_search` (280+ uses), `smart_shell` (220+ uses)
- Primary reasons for non-usage: task too simple, no index built, native tools preferred

See [Workflow Metrics](./docs/workflow-metrics.md) and [Adoption Metrics](./docs/adoption-metrics-design.md) for details.

### Highlights from `2.0.0`

- Automatic scope selection for unambiguous nested projects, preserving workspace-relative paths.
- Incremental index schema v8, bounded index caching, batched dependency graph updates, and corrected cross-project retrieval.
- Automatic semantic expansion for explicit, unambiguous JS/TS relationship queries when within size and token limits.
- Improved Spanish task routing, read-cache identity, budget handling, and dependency-manifest discovery.
- Quality gates: 966 local tests passed; the Node 20/22/24 CI matrix, 26-task fixed retrieval/context corpus, and synthetic 15,000-project workspace gate passed.
- Existing indexes rebuild automatically; no new mandatory tool parameters. Node.js 20+ is required following the security dependency update (22+ recommended for SQLite).

See [CHANGELOG.md](./CHANGELOG.md) for details. Scale and retrieval results are measured on synthetic fixtures, not a universal performance guarantee.

### Highlights from `1.21.0`

Minor release built around a **semantic engine**. MCP grows from **20 → 22 tools** (`smart_code` + `smart_output`). SQLite schema bumps 8 → 9 (new `outputs` table; auto-migrates on first run). **Zero new runtime dependencies** — the TypeScript LanguageService comes from the `typescript` package you already have, and degrades to a fallback provider when it isn't there.

- **`smart_code` (new tool).** Semantic code navigation for JS/TS via the TypeScript LanguageService, resolving by **symbol name** (plus optional `filePath`) instead of forcing you to know a line and column. Actions: `definition`, `references`, `implementations`, `diagnostics`, `impact`, `rename`. Returns compact locations (file + 1-based start/end), never full file bodies. `includeTests=false` drops test paths; `maxResults` caps the payload.
- **Impact analysis.** `smart_code(action='impact')` splits **direct** hits (semantic: definitions, references, implementations) from **transitive** files (import graph, `maxHops` default 2) and related tests, plus coverage flags. `risk.level` is labelled `basis: 'heuristic'` and says so in its own `note` — it is a ranking aid, not semantic certainty.
- **Scope-aware rename, dry run by default.** `smart_code(action='rename')` uses `findRenameLocations` and **`dryRun: true` is the default**: the first call returns the planned per-file diff hunks (`before`/`after` per line) and writes nothing. Error conflicts (invalid or reserved `newName`, same name, unresolved target, path escape, missing file, blast radius over `maxFiles`) always block the write. `name-collision` is a heuristic warning that only blocks with `strict: true`, because the check doesn't verify scope overlap. After a real write, `diagnosticsAfter` reports remaining TypeScript errors in the touched files. `smart_edit` remains the tool for non-semantic textual replacements.
- **`smart_output` (new tool).** Persistent output/artifact store (`shell`, `test`, `build`, `lint`, `diff`) so a stack trace from twenty turns ago is recoverable **without rerunning the command**. Actions: `save`, `search`, `excerpt`, `summary`, `list`, `stats`, `prune`. Content is scrubbed for likely secrets before persistence and truncated head+tail above `DEVCTX_OUTPUT_MAX_BYTES` (256KB) so the failing tail always survives. Retention via `DEVCTX_OUTPUT_RETENTION_DAYS` (14) and `DEVCTX_OUTPUT_MAX_PER_KIND` (50). Identical output for the same `kind`+`command` is deduped into `repeat_count`. Automatic capture from `smart_shell`/`smart_test` is opt-in via `DEVCTX_OUTPUT_STORE=true` (then `smart_shell` returns an `outputRef`); explicit `save`/`search` always work. Degrades with `degraded: true` instead of throwing when SQLite is unavailable or locked.
- **Semantic expansion in `smart_context`.** `include: ['semantic']` expands context through real definitions, references and implementations rather than text similarity, and every item gains a `whyIncluded` explanation. Automatic for explicit caller/reference/implementation questions with a unique indexed JS/TS symbol in projects of up to 500 indexed files and a context budget of at least 3,000 tokens. Explicit include options override automatic selection.
- **Richer ADR/spec awareness and graph paths** carried over from the same roadmap: ADR sections are indexed as `kind='adr'` / `'adr-section'`, and `smart_context` can return graph **paths** between two files or symbols.

- **Shared `tokenBudget` across tools.** `smart_read`, `smart_read_batch`, `smart_context`, `smart_turn` (`start` + `end`) and `smart_resume` now accept `tokenBudget: number | { id?, maxTokens, shared? }`. When `shared:true` (or `id` set), the budget is reused across calls inside the same task — so a multi-step agent flow can stay under a hard token ceiling without per-call bookkeeping. Responses include `taskBudget`, `remainingBudget`, and `budgetDetails` (`scope`, `actions`, degraded mode) when the budget actually changed the output.
- **`smart_search` search modes.** New `mode: 'needle' | 'balanced' | 'semantic'` (default `balanced`). `needle` = literal exact only (no regex / no term expansion) — kills noise on debug queries. `balanced` = exact + regex + term expansion. `semantic` = local similarity with explicit availability, application and fallback diagnostics (since 2.2.1). The previous `semantic: true` flag remains as a legacy alias for `mode: 'semantic'`. Default `maxFiles` tightened 15 → 5. New `maxTokens` caps the whole response and compacts intelligently (matches first, then diagnostics, then semantic block). Per-file ranking is now inspectable via `matchedBy`, `boostSource`, `scoreBreakdown`, `whyRanked`. Response also returns `hasMore` / `totalFiles` / `nextSuggestedMaxFiles` and actionable `suggestions` when the query is too broad or empty.
- **`smart_read` persistent cache + budget-aware `full` degradation.** New SQLite `read_cache` table keyed by `(filePath, mode, selector, content_hash)`. Second read of an unchanged file is virtually free. Mode `full` is now an **explicit last resort**: if a `tokenBudget`/`maxTokens` is set, it degrades to lighter modes first (outline → signatures → truncated) and reports the real mode used in `fullMode` + `budgetDetails`. New `clearReadCachePersistent` + GC integration in `runStorageMaintenance`.
- **`smart_turn` simple-task skip heuristic.** When the prompt is short (≤ 40 chars after normalization), classified as a simple task, and no session/task is pinned, `smart_turn(start)` now returns `skipSmartTurn: true` with `recommendedPath.mode='simple_task_skip'` instead of paying the full orchestration cost. Saves continuity-resolution overhead on trivial prompts. `minimal` verbosity additionally compacts summary/refreshedContext to the fields agents actually consume.
- **`global_memory` noise hints.** Per-project, scrubbed noise telemetry persisted to `~/.devctx/global.db` (`noise_hints` table). New actions `noise_stats` and `noise_reset` (full or via `query`). Lets `smart_search` learn which queries the agent already discovered to be noisy in a given repo and adjust ranking, without ever leaking content.
- **KPI baseline infrastructure.** New scripts `evals/kpi-baseline.js` + `evals/kpi-utils.js` aggregate `harness.js` and `realworld-eval.js` runs into a single JSON snapshot with **top-5 precision, recall, reread task/call rate, and per-task-size buckets (short / long)**. Persists `kpi-baseline-latest.json` for regression detection across releases. New test suite `tests/eval-kpis.test.js`.

### Highlights from `1.20.0`

Same tool count as `1.19.0`, but several tools gained hard token-budget control, search-mode discipline and second-read cache reuse.

- **Shared `tokenBudget` across tools.** `smart_read`, `smart_read_batch`, `smart_context`, `smart_turn` and `smart_resume` accept `tokenBudget: number | { id?, maxTokens, shared? }`, reusable across calls inside one task so a multi-step flow stays under a hard ceiling.
- **`smart_search` modes.** `mode: 'needle' | 'balanced' | 'semantic'` (default `balanced`), `maxTokens` capping the whole response, and inspectable ranking via `matchedBy` / `scoreBreakdown` / `whyRanked`.
- **`smart_read` persistent cache.** SQLite `read_cache` keyed by `(filePath, mode, selector, content_hash)`; a second read of an unchanged file is virtually free. Mode `full` degrades to lighter modes under a budget and reports the real mode used.
- **`smart_turn` simple-task skip** on short trivial prompts, and **`global_memory` noise hints** that let `smart_search` learn which queries proved noisy per repo.
- **KPI baseline infrastructure** (`evals/kpi-baseline.js`) snapshotting precision@5, recall, reread rate and latency for regression detection.

### Highlights from `1.19.0`

Five-step quality jump executed as sequential commits with full dogfooding. MCP grew from **18 → 20 tools**, +68 tests, **zero new dependencies**.

- **`smart_playbook` (new tool).** Declarative composite workflows that run multiple `smart_*` tools in a single MCP call. Five built-in playbooks ship with the package: `preflight-merge` (review + affected tests + checkpoint), `debug-flake` (last failure + curated debug context + affected), `refactor-safe` (curated context + affected + checkpoint), `doc-sync` (ADR search + docs context), `ramp-up` (status + doctor + ADR overview). Project-level overrides via `.devctx/playbooks/*.{yaml,json}` with `{{args.X}}` interpolation, `when` / `label` / `stopOnFail` / `dryRun`. Tool allowlist restricted to `smart_*`. Zero deps: built-in minimal YAML parser.
- **Reactive FS watcher for the index.** `fs.watch` (native, recursive, debounced 600ms + batch flush every 2s) keeps the symbol index hot between calls. Filters `.git`, `node_modules`, `.devctx`, `dist`, `build`, lockfiles, `.min.*`, `.map`, `.snap`, and non-indexable extensions. Stats surface in `smart_status` (`enabled`, `flushes`, `eventsObserved`, `filesReindexed`, `filesRemoved`, `errors`, `lastFlushAt`, `pending`). Opt-out via `DEVCTX_WATCH_INDEX=false`. Wired to MCP shutdown for clean close + final flush.
- **Richer Python / Go parsers + pluggable parser registry.** Python now captures decorators (`decorators: ["dataclass", ...]`), `async def` (kinds `async-function` / `async-method`), `TypeAlias` and `TypeVar` / `NewType` / `ParamSpec` / `TypeVarTuple` as `kind="type"`, and respects class indent for accurate scope. Go now captures methods with receiver type as `parent`, interfaces as `kind="interface"`, top-level `const` / `var`. `src/parsers/registry.js` exposes `registerParser` / `getParser` so future tree-sitter parsers can plug in without touching `index.js`. `INDEX_VERSION` bumped 6 → 7 (auto-reindex).
- **Local semantic re-rank on `smart_search`.** Opt-in `semantic: true` (with `semanticLimit`) returns a `semantic: { embedder, symbols[], files[] }` block ranked by hashing/TF-IDF embeddings (256-dim, FNV-1a buckets, L2-normalized, cosine similarity, <5ms). Default behavior unchanged. Pluggable embedder interface (`id`, `dimensions`, `embed`, `similarity`) ready to swap in ONNX/transformers without touching callers.
- **`global_memory` (new tool, opt-in).** Cross-project memory persisted to `~/.devctx/global.db` (override via `DEVCTX_GLOBAL_DB`, gated by `DEVCTX_GLOBAL_MEMORY=true`). Stores canonical decisions, recurring patterns, playbook drafts, and notes across repos. Content scrubbed for likely API keys / bearer tokens / JWT / PEM private keys / AWS / OpenAI / GitHub / Slack / Google API / DB URLs / emails / home paths before persistence. Project paths stored as FNV-1a hash, not raw path. Recall uses the local hashing/TF-IDF embedder for semantic ranking.

See [CHANGELOG.md](./CHANGELOG.md) for full release history.

## When to Use (and When Not To)

**Use devctx when:**
- You're exploring an unfamiliar codebase
- The task spans multiple sessions (checkpoints save context)
- You need to understand how files relate to each other (graph/imports)
- The context is too large to manage manually
- You're doing complex multi-file refactors or debugging across layers

**Skip devctx when:**
- You already know exactly which files to touch
- It's a single-file or surgical change (2-3 edits max)
- You have the full mental map from a recent exploration
- Native tools (Grep, Read, StrReplace) are more direct for the task

**Honest verdict from real users:**

> "The MCP shines in long, multi-session tasks or when you don't know the codebase. For contained refactors where you already know what to touch, native tools are just as fast or faster. The real value was `smart_read(outline)` for the initial analysis and checkpoints to not lose the thread between sessions."

Compression depends on the task, selected content, baseline and response size. Tool-level estimates do not measure actual agent token consumption.

---

## Why it exists

AI agents waste tokens in three ways:

1. **Reading full files** when they only need structure or specific functions
2. **Massive search results** with hundreds of irrelevant matches
3. **Repeating context** across conversation turns

This MCP solves all three by providing tools that return compressed, ranked, and cached context.

---

## 🚨 Agent Ignored devctx? → Paste This Next

<table>
<tr>
<td width="100%" bgcolor="#FFF3CD">

### 📋 Official Prompt (Copy & Paste)

```
Use smart-context-mcp for this task.
Start with smart_turn(start), then use smart_context or smart_search before reading full files.
End with smart_turn(end) if you make progress.
```

### ⚡ Ultra-Short Version

```
Use devctx: smart_turn(start) → smart_context → smart_turn(end)
```

</td>
</tr>
</table>

**When to use:** Agent read large files with `Read`, used `Grep` repeatedly, or you see no devctx tools in a complex task.

**Why this happens:** Task seemed simple, no index built, native tools appeared more direct, or rules weren't strong enough.

---

## Quick Start: Which Client Should I Use?

### 🎯 Best Default: Cursor

**Use if:** You work in Cursor IDE and want the best balance of guidance and flexibility.

**Workflow:**
```
1. Install MCP → rules auto-load
2. Start task → agent reads .cursorrules
3. Agent decides when to use devctx
4. Use /prompt commands to force usage if needed
```

**Automaticity:** Medium by default. Medium-High if you use the assisted launcher `./.devctx/bin/cursor-devctx` for task-runner workflows.

---

### 🔄 Best Continuity: Claude Desktop

**Use if:** You want highest session continuity with automatic context recovery.

**Workflow:**
```
1. Install MCP + hooks
2. Start task → hook auto-triggers smart_turn(start)
3. Work with devctx tools
4. End task → hook auto-triggers smart_turn(end)
```

**Automaticity:** High (with hooks) - Can auto-trigger `smart_turn` on session start/end.

---

### 💻 Best Terminal: Codex CLI / Qwen Code

**Use if:** You prefer terminal-based workflows or scripting.

**Workflow:**
```
1. Install MCP
2. Rules embedded in prompts
3. Agent reads rules, decides when to use
4. Explicit instructions work best
```

**Automaticity:** Low-Medium - Rules are visible but require explicit prompting.

---

### 📊 Quick Comparison

| Client | Automaticity | Best For |
|--------|--------------|----------|
| **Cursor** | Medium | Complex IDE tasks |
| **Claude Desktop** | High (hooks) | Session continuity |
| **Codex CLI** | Low-Medium | Terminal workflows |
| **Qwen Code** | Low-Medium | Alternative to Cursor |

**Important:** Agent always decides whether to use devctx. Rules increase probability, but don't guarantee it.

**If you want a more repeatable path:** use the task runner or the assisted launcher instead of relying on rules alone. See [Task Runner Workflows](./docs/task-runner.md).

**📖 Full setup:** [Client Compatibility](./docs/client-compatibility.md)

---

## 🚀 How to Invoke the MCP

**Key point:** The MCP does not intercept prompts. Generated client rules guide the agent to select tools from ordinary task prompts; explicit prompts are optional.

### 1️⃣ Use MCP Prompts (Easiest - Cursor only)

```
/prompt use-devctx

[Your task here]
```

**Other prompts:**
- `/prompt devctx-workflow` - Full workflow
- `/prompt devctx-preflight` - Build index + start session

### 2️⃣ Explicit Instruction (Any client)

```
Use smart_turn(start) to recover context, then [your task]
```

For a more guided CLI path:

```bash
smart-context-task task --prompt "your task"
smart-context-task implement --prompt "your task"
smart-context-task continue --session-id <session-id>
smart-context-task doctor
```

### 3️⃣ Automatic via Rules (Not guaranteed)

Agent *should* use devctx for complex tasks if rules are active:
- Cursor: `.cursorrules`
- Claude Desktop: `CLAUDE.md`
- Others: `AGENTS.md`

**But:** Agent decides based on task complexity.

### ⚡ Quick Reference

| Scenario | Command |
|----------|---------|
| Start new task | `/prompt devctx-workflow` |
| Guided terminal workflow | `smart-context-task task --prompt "..."` |
| Guided implementation | `smart-context-task implement --prompt "..."` |
| Continue previous task | `smart_turn(start) and continue` |
| Continue via runner | `smart-context-task continue --session-id <id>` |
| Force MCP usage | `/prompt use-devctx` |
| First time in project | `/prompt devctx-preflight` |
| Trust automatic rules | Just describe your task normally |

---


## Recommended Workflow

### ✅ Setup Checklist (First Time in Project)

Before starting complex tasks, ensure:

```bash
# 1. MCP is installed
npm list -g smart-context-mcp  # or check your MCP client

# 2. Build the index (IMPORTANT)
npm run build-index
# or tell the agent: "Run build_index tool"

# 3. Rules are active
# - Cursor: .cursorrules exists
# - Claude Desktop: CLAUDE.md exists
# - Other clients: AGENTS.md exists

# 4. Start with smart_turn
# Tell the agent: "Use smart_turn(start) to begin"
```

**Copy-paste to agent (first time):**
```
Run build_index, then use smart_turn(start) to begin this task.
```

---

### ⚠️ Why Index Matters

**Without index:**
- ❌ `smart_search` returns unranked results
- ❌ `smart_context` can't build optimal context
- ❌ Agent may prefer native tools → no savings

**With index:**
- ✅ `smart_search` ranks by relevance
- ✅ `smart_context` includes related files
- ✅ Reduced retrieval payloads when appropriate

**When to rebuild:**
- ✅ First time in project
- ✅ After major refactors (file moves, renames)
- ✅ After adding many new files
- ❌ Not needed every session (index persists in `.devctx/`)

---

### The Entry Point: `smart_turn(start)`

For **non-trivial tasks** (debugging, review, refactor, testing, architecture), the optimal flow is:

```
0. build_index (if first time in project)
   ↓ enables search ranking and context quality
   
1. smart_turn(start, userPrompt, ensureSession=true)
   ↓ recovers previous context, classifies task, checks repo safety
   
2. smart_context(...) or smart_search(intent=...)
   ↓ builds context or finds relevant code
   
3. smart_read(mode=outline|signatures|symbol)
   ↓ reads compressed, cascades to full only if needed
   
4. [work: make changes, analyze, review]
   
5. smart_shell('npm test')
   ↓ verifies changes safely
   
6. smart_turn(end, event=milestone|blocker|task_complete)
   ↓ checkpoints progress for recovery
```

**Why start with `smart_turn`?**
- ✅ Recovers previous task checkpoint (goal, status, decisions)
- ✅ Classifies task continuation vs new task
- ✅ Provides repo safety check
- ✅ Enables task recovery if interrupted
- ✅ Tracks metrics for optimization

**When to skip `smart_turn`:**
- ❌ Trivial tasks (read single file, simple search)
- ❌ One-off questions (no continuity needed)
- ❌ Quick diagnostics (no session context)

### The Product Entry Point: `smart-context-task`

If you want the same lifecycle packaged into named workflows, use the task runner:

```bash
smart-context-task task --prompt "inspect the auth flow and continue the bugfix"
smart-context-task implement --prompt "add a token guard to loginHandler"
smart-context-task review --prompt "review the latest diff"
smart-context-task doctor
```

This layer runs the same `smart_turn(start)` / context / checkpoint flow, but adds:

- workflow-specific preflight (`smart_context` or `smart_search`)
- continuity-aware prompt guidance
- blocked-state routing to `smart_doctor`
- measured `task_runner` quality signals

For the full command set and client-specific usage, see [Task Runner Workflows](./docs/task-runner.md).

---

## How it Works in Practice

### The Reality

This MCP **does not intercept** your prompts magically. Here's what actually happens:

1. **You write a prompt:** "Fix the login bug"
2. **Agent reads rules:** Sees debugging workflow suggestion
3. **Agent decides:** "This is a debugging task, I'll start with `smart_turn(start)`"
4. **Agent calls:** `smart_turn({ phase: 'start', userPrompt: '...', ensureSession: true })`
5. **MCP returns:** Previous task checkpoint (if exists) + repo safety check
6. **Agent continues:** Calls `smart_search(intent=debug)` for error location
7. **Agent reads:** Calls `smart_read(mode=symbol)` for specific function
8. **Agent fixes bug:** Makes changes
9. **Agent verifies:** Calls `smart_shell('npm test')`
10. **Agent checkpoints:** Calls `smart_turn(end)` to persist progress

**Key points:**
- ✅ Agent **chooses** to use devctx tools (not forced)
- ✅ Rules **guide** the agent (not enforce)
- ✅ `smart_turn(start)` is **recommended entry point** for non-trivial tasks
- ✅ Agent can skip workflow for trivial tasks
- ✅ You control nothing directly—the agent decides

### What You Get

**Tools (22):** Efficient alternatives to built-in operations
- `smart_read` / `smart_read_batch` - Compressed file reading (outline, signatures, symbol, explain)
- `smart_search` - Intent-aware code search with ranking, ADR filtering, and opt-in semantic re-rank
- `smart_context` - One-call context builder with graph + `paths: { from, to }` traversal
- `smart_test` - Affected tests via graph + sandboxed runner + persisted `last_failure`
- `smart_review` - Code review preflight: diff + callers + heuristic findings
- `smart_code` - Semantic navigation by symbol name: definition, references, implementations, diagnostics, impact, dry-run rename
- `smart_output` - Persistent output store (shell/test/build/lint/diff): search, excerpt, summary without rerunning
- `smart_playbook` - Declarative composite workflows (5 built-in: preflight-merge, debug-flake, refactor-safe, doc-sync, ramp-up)
- `smart_shell` - Safe diagnostic commands (TAP/git-log/diff compression)
- `smart_turn` / `smart_resume` - Session persistence + `nextActions[]` machine-readable plan
- `smart_summary` / `smart_status` / `smart_doctor` / `smart_metrics` / `smart_edit`
- `global_memory` - Opt-in cross-project memory in `~/.devctx/global.db` (scrubbed, semantic recall)
- `build_index` / `warm_cache` / `git_blame` / `cross_project`

**Rules (5 profiles):** Task-specific workflows
- Debugging: Error-first, symbol-focused
- Code Review: Diff-aware, API-focused
- Refactoring: Graph-aware, test-verified
- Testing: Coverage-aware, TDD-friendly
- Architecture: Index-first, minimal-detail

**Storage (`.devctx/`):** Local context database
- `index.json` - Symbol index (functions, classes, imports, ADRs, sections) — `INDEX_VERSION 8`
- `state.sqlite` - Sessions, metrics, patterns, task handoffs, test failures, explain/read caches, persisted outputs (Node 22+, `node:sqlite`, schema 9)
- `metrics.jsonl` - Opt-in legacy file, only when `DEVCTX_METRICS_FILE=path.jsonl` is set
- `~/.devctx/global.db` - Cross-project memory (opt-in via `DEVCTX_GLOBAL_MEMORY=true`)

### Persistent Task Context (When Supported)

**What gets persisted:**
- Task checkpoints (goal, status, decisions, blockers)
- File access patterns (for prediction)
- Token metrics (for optimization)
- Session summaries (~100 tokens compressed)

**When it's consulted:**
- Agent calls `smart_turn(start)` - Recovers task checkpoint
- Agent calls `smart_context` - Uses patterns for prediction
- Agent calls `smart_summary` - Gets task summary

**What is NOT persisted:**
- ❌ Full conversation transcript
- ❌ Complete message history
- ❌ Agent reasoning or thoughts
- ❌ User prompts verbatim

**Limitations:**
- Only works if agent calls `smart_turn` (not automatic)
- Only persists within project (`.devctx/` is local)
- Only recovers if session ID matches (manual or auto)
- Client must support MCP (Cursor, Codex, Claude Desktop, Qwen)

**Honest truth:** Task context persistence is **opt-in** via agent behavior, not **automatic** via client interception.

### What This Means for You

**Best case scenario:**
- Agent follows rules consistently
- Uses devctx tools for 50-80% of operations
- Reduced tool-response size can lower context consumption
- Responses often faster due to less data to process (inferred from token savings)

**Typical scenario:**
- Agent uses devctx tools for complex tasks
- Uses built-in tools for simple tasks
- Savings vary with the task and tool usage
- Noticeable improvement in efficiency

**Worst case scenario:**
- Agent ignores rules (rare but possible)
- Uses built-in tools exclusively
- Token usage unchanged
- No harm done (MCP is passive)

**You can check:** `npm run report:metrics` shows actual tool usage and measured `smart_turn` quality signals.

### What "Better Context" Means

**What we improve:**
- ✅ Context relevance (right files for the task)
- ✅ Signal-to-noise ratio (less boilerplate, more signal)
- ✅ Context efficiency (more relevant info in less space)
- ✅ Response speed (less data to process)

**What we don't guarantee:**
- ❌ Agent will always be correct
- ❌ Responses will be perfect
- ❌ Tasks will always succeed
- ❌ Responses will be "more accurate" (accuracy depends on agent, not just context)

**The benefit:** Agents work with better input, but output quality still depends on agent capability and task complexity.

**Honest claim:** We provide **better context** (more relevant, less noise), which **can help** agents respond more efficiently in complex tasks when the workflow is followed. 

**What's measured:** Tool usage and estimated compression against documented baselines, not actual agent input-token savings.
**What's inferred:** Quality improvement (better input → potentially better output, but not explicitly measured).  
**What we don't control:** Agent correctness, task success, response accuracy.

---

## Workflow Examples

### Debugging

```javascript
// 1. Start session
smart_turn({ 
  phase: 'start', 
  userPrompt: 'TypeError: Cannot read property "user" of undefined',
  ensureSession: true 
})
// → Recovers: "Last worked on auth system, checked validateToken()"

// 2. Find error
smart_search({ 
  query: 'TypeError user undefined',
  intent: 'debug'
})
// → Returns: src/auth.js (error handling), src/routes/login.js (recent change)

// 3. Read structure
smart_read({ 
  filePath: 'src/routes/login.js',
  mode: 'signatures'
})
// → Returns: loginHandler, validateCredentials, generateToken

// 4. Extract failing function
smart_read({ 
  filePath: 'src/routes/login.js',
  mode: 'symbol',
  symbol: 'loginHandler'
})
// → Returns: Full function code (250 tokens vs 5K for full file)

// 5. Reproduce error
smart_shell({ command: 'npm test -- login.test.js' })
// → Returns: Test failure output

// [Fix bug]

// 6. Verify fix
smart_shell({ command: 'npm test -- login.test.js' })
// → Returns: Tests pass

// 7. Checkpoint
smart_turn({ 
  phase: 'end',
  event: 'milestone',
  summary: 'Fixed TypeError in loginHandler - null check added',
  nextStep: 'Consider adding integration tests'
})
```

**Illustrative token comparison:** 150K → 15K

---

### Code Review

```javascript
// 1. Start session
smart_turn({ 
  phase: 'start',
  userPrompt: 'Review PR #123 - Add JWT refresh token support',
  ensureSession: true
})

// 2. Get changed files context
smart_context({ 
  diff: true,
  detail: 'balanced'
})
// → Returns: Changed files with graph, prioritizes API surface

// 3. Review API surface
smart_read({ 
  filePath: 'src/auth.js',
  mode: 'signatures'
})
// → Returns: Exported functions only

// 4. Check implementation
smart_read({ 
  filePath: 'src/auth.js',
  mode: 'symbol',
  symbol: 'refreshToken'
})

// 5. Check authorship
git_blame({ 
  mode: 'symbol',
  filePath: 'src/auth.js'
})
// → Returns: Who wrote each function

// 6. Verify tests
smart_shell({ command: 'npm test' })

// 7. Checkpoint
smart_turn({ 
  phase: 'end',
  event: 'milestone',
  summary: 'PR #123 approved - JWT refresh implemented correctly',
  nextStep: 'Monitor production metrics after deploy'
})
```

**Illustrative token comparison:** 200K → 25K

---

### Refactoring

```javascript
// 1. Start session
smart_turn({ 
  phase: 'start',
  userPrompt: 'Extract authentication logic into separate service',
  ensureSession: true
})

// 2. Build dependency graph
smart_context({ 
  entryFile: 'src/routes/login.js',
  detail: 'balanced'
})
// → Returns: Dependencies, imports, exports

// 3. Understand current structure
smart_read({ 
  filePath: 'src/routes/login.js',
  mode: 'signatures'
})

// 4. Extract target function
smart_read({ 
  filePath: 'src/routes/login.js',
  mode: 'symbol',
  symbol: 'validateCredentials'
})

// 5. Check authorship
git_blame({ 
  mode: 'symbol',
  filePath: 'src/routes/login.js'
})

// [Refactor: create src/services/auth.js, move logic]

// 6. Verify tests still pass
smart_shell({ command: 'npm test' })

// 7. Checkpoint
smart_turn({ 
  phase: 'end',
  event: 'milestone',
  summary: 'Extracted auth logic to AuthService - tests pass',
  nextStep: 'Update other routes to use AuthService'
})
```

**Illustrative token comparison:** 180K → 20K

---

### Testing

```javascript
// 1. Start session
smart_turn({ 
  phase: 'start',
  userPrompt: 'Write tests for validateToken function',
  ensureSession: true
})

// 2. Find existing test patterns
smart_search({ 
  query: 'validateToken test',
  intent: 'tests'
})
// → Returns: Existing test files, test patterns

// 3. Read function to test
smart_read({ 
  filePath: 'src/auth.js',
  mode: 'symbol',
  symbol: 'validateToken'
})

// 4. Understand dependencies
smart_context({ 
  entryFile: 'src/auth.js',
  detail: 'minimal'
})
// → Returns: Dependencies (jwt, bcrypt, db)

// [Write test]

// 5. Run tests
smart_shell({ command: 'npm test -- auth.test.js' })

// 6. Checkpoint
smart_turn({ 
  phase: 'end',
  event: 'milestone',
  summary: 'Added 5 tests for validateToken - all pass',
  nextStep: 'Add edge case tests for expired tokens'
})
```

**Illustrative token comparison:** 120K → 12K

---

### Architecture Exploration

```javascript
// 1. Start session
smart_turn({ 
  phase: 'start',
  userPrompt: 'Understand how authentication works in this codebase',
  ensureSession: true
})

// 2. Get high-level overview
smart_context({ 
  detail: 'minimal'
})
// → Returns: Project structure, key modules

// 3. Find auth-related code
smart_search({ 
  query: 'authentication authorization',
  intent: 'explore'
})
// → Returns: Ranked files by relevance

// 4. Review API surface
smart_read({ 
  filePath: 'src/auth.js',
  mode: 'signatures'
})
// → Returns: Exported functions only

// 5. Check cross-project patterns (if monorepo)
cross_project({ 
  mode: 'search',
  query: 'AuthService'
})
// → Returns: Similar auth patterns in other projects

// 6. Checkpoint
smart_turn({ 
  phase: 'end',
  event: 'milestone',
  summary: 'Auth uses JWT with 1h expiry, refresh tokens in Redis',
  nextStep: 'Document auth flow in architecture.md'
})
```

**Illustrative token comparison:** 300K → 30K

---

## Core Tools

These are the essential tools you should understand first:

### smart_read

Read files in compressed modes instead of loading full content.

```javascript
// Outline mode: structure only (~90% savings)
{ filePath: 'src/server.js', mode: 'outline' }

// Signatures mode: exported API only
{ filePath: 'src/api.js', mode: 'signatures' }

// Symbol mode: extract specific function/class
{ filePath: 'src/auth.js', mode: 'symbol', symbol: 'validateToken' }
```

**Modes:** `outline`, `signatures`, `symbol`, `range`, `full`

**When to use:** Any time you need to understand file structure without reading everything.

---

### smart_search

Intent-aware code search with ranked, deduplicated results and index boosting.

```javascript
// Find where a symbol is used
{ query: 'validateToken', intent: 'implementation' }

// Debug intent: prioritizes errors, logs, exception handling
{ query: 'authentication error', intent: 'debug' }

// Limit results
{ query: 'UserModel', maxFiles: 5 }
```

**Intents:** `implementation`, `debug`, `tests`, `config`, `docs`, `explore`

**Best for:** Finding symbol definitions/usages, understanding call chains, locating implementations.

**NOT ideal for:** Exact string matching (use Grep), finding files by name (use Glob), broad multi-word queries (generates noise — results include a hint when >30 files match).

---

### smart_context

One-call context builder: search + read + graph expansion.

```javascript
{
  task: 'Fix login authentication bug',
  detail: 'balanced'  // minimal | balanced | deep
}
```

Returns relevant files with compressed content, symbol details, and relationship graph.

**Smart pattern detection:** Automatically detects literal patterns in your task (TODO, FIXME, /**, console.log, debugger) and prioritizes them in search results.

**When to use:** Starting a new task and need comprehensive context.

---

### build_index

Build a symbol index for the project (functions, classes, imports).

```javascript
{ incremental: true }  // Only reindex changed files
```

**When to use:** Once after checkout, or after major changes. Improves search ranking and context relevance.

---

### smart_metrics

Inspect estimated compression and tool usage statistics.

```javascript
{ window: '24h' }  // or '7d', '30d', 'all'
```

**When to use:** Verify tool usage and inspect theoretical savings estimates.

## Advanced Tools

These tools provide specialized capabilities for specific workflows:

### smart_summary

Maintain compressed task state across sessions.

```javascript
// Save checkpoint (flat API - recommended)
{ action: 'update', goal: '...', status: 'in_progress', nextStep: '...' }

// Or nested format (backward compatible)
{ action: 'update', update: { goal: '...', status: 'in_progress', nextStep: '...' }}

// Resume later
{ action: 'get' }
```

Compresses task context to ~100 tokens (goal, status, decisions, blockers). Critical for long tasks. Supports both flat and nested formats.
When git hygiene or SQLite health affects local state, responses also surface `mutationSafety`, `repoSafety`, `degradedMode`, and `storageHealth`.

### smart_doctor

Run one operational preflight across repo hygiene, SQLite health, compaction, and legacy cleanup.

```javascript
smart_doctor({})
smart_doctor({ verifyIntegrity: false })
```

Use this before release, after long-lived local usage, or whenever `.devctx/state.sqlite` looks suspicious.

---

### smart_status

Display current session context with progress visibility.

```javascript
{ format: 'detailed' }  // Full formatted output with emojis
{ format: 'compact' }   // Minimal JSON
```

Shows goal, status, recent decisions, touched files, pinned context, and progress stats. Updates automatically with each MCP operation.
When repo safety or SQLite health affects state, `smart_status` stays useful via degraded mode and surfaces `storageHealth` plus the same `mutationSafety` contract as `smart_turn`.

---

### smart_edit

Batch edit multiple files with pattern replacement.

```javascript
{
  pattern: 'console.log',
  replacement: 'logger.info',
  files: ['src/a.js', 'src/b.js'],
  mode: 'literal'  // or 'regex'
}
```

Supports `dryRun: true` for preview. Useful for bulk refactoring, removing patterns, or renaming across files.

---

### smart_turn

Orchestrate turn start/end with automatic task checkpoint recovery.

```javascript
{ phase: 'start', prompt: '...' }  // Recovers task checkpoint
{ phase: 'end', event: 'milestone', update: {...} }  // Saves checkpoint
```

Recovers task state (goal, status, decisions, next step), not full conversation history.

---

### smart_read_batch

Read multiple files in one call.

```javascript
{
  files: [
    { path: 'src/a.js', mode: 'outline' },
    { path: 'src/b.js', mode: 'signatures' }
  ]
}
```

Reduces round-trip latency when you know you need several files.

---

### smart_shell

Safe diagnostic command execution (allowlisted commands only).

```javascript
{ command: 'git status' }
```

Blocks shell operators and unsafe commands by design.

---

### Diff-Aware Context

Analyze git changes intelligently (part of `smart_context`):

```javascript
{ task: 'Review changes', diff: 'main' }
```

Returns changed files prioritized by impact + related files (tests, importers).

---

### Context Prediction

Learn from usage patterns and predict needed files (part of `smart_context`):

```javascript
{ task: 'Implement authentication', prefetch: true }
```

After 3+ similar tasks: 40-60% fewer round-trips, 15-20% additional savings.

---

### warm_cache

Preload frequently accessed files into OS cache.

```javascript
{}  // No parameters
```

First query: 250ms → 50ms (5x faster cold start).

---

### git_blame

Function-level code attribution.

```javascript
// Who wrote each function?
{ mode: 'symbol', filePath: 'src/server.js' }

// Find code by author
{ mode: 'author', authorQuery: 'alice@example.com' }

// Recent changes
{ mode: 'recent', daysBack: 7 }
```

---

### cross_project

Share context across monorepos and microservices.

```javascript
// Search all related projects
{ mode: 'search', query: 'AuthService' }

// Find symbol across projects
{ mode: 'symbol', symbolName: 'validateToken' }
```

Requires `.devctx-projects.json` config file.

## Client Compatibility

| Client | MCP | Rules | Hooks | `smart_turn` | Persistence | Near-Automatic | Key Limitations |
|--------|-----|-------|-------|--------------|-------------|----------------|-----------------|
| **Cursor** | ✅ Full | ✅ Conditional<br>(`.cursor/rules/*.mdc`) | ❌ No | ✅ Manual call | ✅ SQLite<br>(Node 22+) | 🟡 **Medium**<br>Agent decides when | • No auto `smart_turn`<br>• Agent must follow rules<br>• Requires Agent mode |
| **Claude Desktop** | ✅ Full | ✅ Embedded<br>(`CLAUDE.md`) | ✅ SessionStart<br>PostToolUse<br>Stop | ✅ Can auto-trigger<br>via hooks | ✅ SQLite<br>(Node 22+) | 🟢 **High**<br>Hooks auto-trigger | • Hooks are opt-in<br>• No conditional rules<br>• Fixed context: 200t |
| **Codex CLI** | ✅ Full | ✅ Embedded<br>(`AGENTS.md`) | ❌ No | ✅ Manual call | ✅ SQLite<br>(Node 22+) | 🟡 **Low-Medium**<br>Agent decides when | • No auto `smart_turn`<br>• No conditional rules<br>• No hooks |
| **Qwen Code** | ✅ Full | ✅ Embedded<br>(`AGENTS.md`) | ❌ No | ✅ Manual call | ✅ SQLite<br>(Node 22+) | 🟡 **Low-Medium**<br>Agent decides when | • No auto `smart_turn`<br>• No conditional rules<br>• No hooks |

**Legend:**
- 🟢 High: Hooks can auto-trigger tools at specific moments
- 🟡 Medium/Low: Agent reads rules and decides when to use tools
- ✅ Supported | ⚠️ Partial | ❌ Not supported

---

### What "Near-Automatic" Means

**🟢 High (Claude Desktop with hooks):**
- Hooks can auto-trigger `smart_turn(start)` when you start a session
- Hooks can auto-checkpoint after significant tool use
- Agent still decides which devctx tools to use for each task
- **This is the closest to "automatic" behavior available**

**🟡 Medium (Cursor):**
- Agent reads base rules automatically (always active, 150 tokens)
- Conditional profiles activate based on file globs (debugging, review, etc.)
- Agent decides when to use devctx tools based on task
- Agent must manually call `smart_turn` (not auto-triggered)

**🟡 Low-Medium (Codex, Qwen):**
- Agent reads embedded rules automatically (always active, 200 tokens)
- Agent decides when to use devctx tools based on task
- Agent must manually call `smart_turn` (not auto-triggered)
- No conditional activation or hooks

---

### What "Near-Automatic" Does NOT Mean

❌ **Not automatic prompt interception** - MCP cannot intercept or modify your prompts before the agent sees them  
❌ **Not forced tool usage** - Agent always has autonomy to decide which tools to use  
❌ **Not guaranteed workflow** - Agent may skip devctx tools for simple tasks (this is fine)  
❌ **Not client-level magic** - Behavior depends on agent following rules and making good decisions

---

### The Reality

**All clients work the same way:**
1. Agent reads rules (guidance about when devctx tools are useful)
2. Agent decides tool usage (autonomy to choose best approach)
3. MCP provides tools (passive, only responds when called)
4. You verify with metrics (`npm run report:metrics`)

**The differences:**
- **Hooks** (Claude Desktop) can auto-trigger specific tools at specific moments (e.g., `smart_turn(start)` on session start)
- **Conditional rules** (Cursor) reduce fixed context cost and activate task-specific profiles when relevant
- **Embedded rules** (Codex, Qwen) are simple, always active, and work everywhere

---

### Which Client Should I Use?

**Choose Cursor if:**
- ✅ You want lowest fixed context cost (150 tokens base + 120 tokens profile when active)
- ✅ You work on complex, multi-file tasks (debugging, refactoring, architecture)
- ✅ You want conditional rules that activate based on file patterns

**Choose Claude Desktop if:**
- ✅ You want closest to "automatic" behavior (hooks can auto-trigger `smart_turn`)
- ✅ You want session-aware workflows with automatic checkpointing
- ✅ You're okay with opt-in hook configuration

**Choose Codex or Qwen if:**
- ✅ You want simple, embedded rules (no separate config files)
- ✅ You prefer lightweight setup (single `AGENTS.md` file)
- ✅ You're okay with manual `smart_turn` calls and no conditional activation

**Bottom line:** All clients work well. The choice depends on your preference for automation level vs simplicity.

See [Client Compatibility Guide](./docs/client-compatibility.md) for detailed comparison.

---

## Installation

### Step 1: Install the MCP Server

#### Minimal (Any Client)

```bash
npm install -g smart-context-mcp
npx smart-context-init --target .
```

Restart your AI client. Done.

#### Verify Installation

```bash
# Check installed version
npm list -g smart-context-mcp

# Should show: smart-context-mcp@2.7.0 (or later)

# Update to latest version
npm update -g smart-context-mcp

# Or reinstall from scratch
npm uninstall -g smart-context-mcp
npm install -g smart-context-mcp
```

**After updating:** The binary is updated globally, but agent rules (`.cursorrules`, `CLAUDE.md`, `AGENTS.md`) in each project are generated from the installed version and are **not updated automatically**.

Check the generated files for your selected client(s) after each update, then re-run init if needed:

```bash
# Check without writing (exit 1 if files need updating)
smart-context-init --target . --clients cursor --check

# Re-apply rules to a project after updating
npx smart-context-init --target /path/to/your/project --clients cursor
# or for all clients
npx smart-context-init --target /path/to/your/project --clients all
```

Then restart your AI client to load the new version.

---

### Cursor

```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients cursor
```

Restart Cursor. Tools appear in Agent mode.

**Files created:**
- `.cursor/mcp.json` - MCP server config
- `.cursor/rules/devctx.mdc` - Base agent rules (10 lines, always active)
- `.cursor/rules/profiles-compact/*.mdc` - Task profiles (conditional)
- `.devctx/bin/cursor-devctx` - Optional assisted launcher for long tasks
- `.git/hooks/pre-commit` - Safety hook
- `.gitignore` - Adds `.devctx/`

---

### Codex CLI

```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients codex
```

Restart Codex.

**Files created:**
- `.codex/config.toml` - MCP server config
- `AGENTS.md` - Agent rules
- `.git/hooks/pre-commit` - Safety hook
- `.gitignore` - Adds `.devctx/`

---

### Claude Desktop

```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients claude
```

Restart Claude Desktop.

**Files created:**
- `.mcp.json` - MCP server config
- `.claude/settings.json` - Hook config
- `CLAUDE.md` - Agent rules
- `.git/hooks/pre-commit` - Safety hook
- `.gitignore` - Adds `.devctx/`

---

### Qwen Code

```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients qwen
```

Restart Qwen Code.

**Files created:**
- `.qwen/settings.json` - MCP server config
- `AGENTS.md` - Agent rules
- `.git/hooks/pre-commit` - Safety hook
- `.gitignore` - Adds `.devctx/`

## Agent Rules: The Secret Sauce

What makes this MCP different is **task-specific agent guidance**. Installation generates rules that teach agents optimal workflows:

### Debugging Profile
```
smart_turn(start) → smart_search(intent=debug) → smart_read(symbol) → 
smart_shell('npm test') → fix → smart_turn(end)
```
**Illustrative compression:** 90% (150K → 15K tokens)

### Code Review Profile
```
smart_turn(start) → smart_context(diff=true) → smart_read(signatures) → 
review → smart_turn(end)
```
**Illustrative compression:** 87% (200K → 25K tokens)

### Refactoring Profile
```
smart_turn(start) → smart_context(entryFile) → smart_read(signatures) → 
refactor → smart_shell('npm test') → smart_turn(end)
```
**Illustrative compression:** 89% (180K → 20K tokens)

### Testing Profile
```
smart_turn(start) → smart_search(intent=tests) → smart_read(symbol) → 
write test → smart_shell('npm test') → smart_turn(end)
```
**Illustrative compression:** 90% (120K → 12K tokens)

### Architecture Profile
```
smart_turn(start) → smart_context(detail=minimal) → smart_read(signatures) → 
analyze → smart_turn(end)
```
**Illustrative compression:** 90% (300K → 30K tokens)

**Key insight:** The value isn't just in the tools—it's in teaching agents **when** and **how** to use them.

---

### Step 2: Set Up Agent Rules (Recommended)

To ensure agents use devctx automatically, set up client-specific rules:

#### Cursor Users

Already included: `.cursorrules` is committed in the project.

**Verify it's working:**
- Agent should mention devctx usage policy
- Agent should use devctx tools automatically
- For long tasks, prefer `./.devctx/bin/cursor-devctx task --prompt "..." -- <agent-command>`

#### Claude Desktop Users

Create `CLAUDE.md` in your project root:

```bash
# Copy template
cp docs/agent-rules-template.md CLAUDE.md
# Edit to keep only the CLAUDE.md section
```

Or copy the content from `docs/agent-rules-template.md`.

#### Other Agent Clients

Create `AGENTS.md` in your project root using the same template.

**Why these rules matter:**
- ✅ Agents use devctx automatically (no manual forcing)
- ✅ Consistent behavior across all clients
- ✅ Visible feedback when devctx is used
- ✅ Warnings when devctx should be used but isn't

See [Agent Rules Template](./docs/agent-rules-template.md) for complete setup.

---

### Feedback When Not Used

If the agent doesn't use devctx tools in a non-trivial task, it will add a note:

```
Note: devctx not used because: [reason]
To use devctx next time: "Use smart-context-mcp: smart_turn(start) → ..."
```

**Why this matters:**
- Makes non-usage visible
- Educates about when devctx adds value
- Provides forcing prompt for next turn
- Identifies setup issues (MCP unavailable, index not built)

---

### How to Force devctx Usage

**When to use these prompts:**
- Agent didn't use devctx in a non-trivial task
- You want to recover persisted task context
- Task is complex (debugging, review, refactor, testing, architecture)

**Official prompt (complete workflow):**
```
Use smart-context-mcp for this task:
1. Start with smart_turn(start, userPrompt, ensureSession=true) to recover context
2. Use smart_context or smart_search before reading files
3. Use smart_read(outline|signatures|symbol) instead of full reads
4. Close with smart_turn(end) when you reach a milestone
```

**Ultra-short prompt (copy-paste ready):**
```
Use devctx: smart_turn(start) → smart_context/smart_search → smart_read → smart_turn(end)
```

**Example usage:**
```
User: "Debug the authentication error"
Agent: [uses native tools]
Agent: "Note: devctx not used because: already had sufficient context..."

User: "Use devctx: smart_turn(start) → smart_context/smart_search → smart_read → smart_turn(end)"
Agent: [uses smart_turn, smart_search, smart_read]
Agent: "Found the issue in validateToken()..."
```

See [agent-rules/](./tools/devctx/agent-rules/) for complete profiles.

## Getting Started

### Day 1: Install + Build Index (Critical)

1. **Install:**
   ```bash
   npm install smart-context-mcp
   npx smart-context-init --target .
   ```

2. **Build index (REQUIRED for quality):**
   ```bash
   npm run build-index
   # or tell agent: "Run build_index tool"
   ```
   
   **Why critical:** Without index, `smart_search` and `smart_context` are degraded. Agent may prefer native tools. No token savings.

3. **Use core tools:**
   - `smart_read` for file structure
   - `smart_search` for finding code
   - `smart_context` for comprehensive context
   - `smart_metrics` to inspect estimated compression

4. **Let the agent decide:** Don't force tool usage. The generated rules will guide the agent naturally.

### After 1 week: Add advanced tools

- `smart_summary` if you work on long tasks
- `smart_turn` if using Claude Code CLI
- `git_blame` for code attribution
- `cross_project` if working in monorepos

### After 1 month: Optimize

- Check `smart_metrics` for usage patterns
- Enable `warm_cache` if cold starts are slow
- Enable `prefetch` in `smart_context` for repetitive tasks

## Metrics & Verification

### Run full benchmark

```bash
npm run benchmark
```

Runs all verification suites:
- 740+ unit tests
- 14 feature verifications
- Synthetic corpus evaluation
- Real project evaluation
- Orchestration regression benchmark (5 core scenarios)
- Production metrics report

Takes 3-4 minutes. See [Benchmark Documentation](./docs/verification/benchmark.md) for details.

Release gating for orchestration quality is also available with `npm run benchmark:orchestration:release`, and `npm publish` now blocks on that gate via `prepublishOnly`.

### Check it's working

```bash
npm run report:metrics
```

**Good signs:**
- Tool usage > 0 (agent using devctx)
- Inspect bounded retrieval estimates and response sizes
- Multiple tools used (workflows followed)

**Bad signs:**
- Tool usage = 0 (agent not using devctx)
- Check: Rules installed? MCP running? Task complexity?

**Example output:**

```
devctx metrics report

Entries:      3,696
Raw tokens:   14,492,131
Final tokens: 1,641,051
Saved tokens: 13,024,099 (89.87%)

By tool:
  smart_search   count=692  saved=5,817,485 (95.45%)
  smart_read     count=2108 saved=2,355,809 (70.52%)
  smart_summary  count=449  saved=1,897,628 (97.89%)

Adoption Analysis (Inferred from Tool Usage)

Total sessions:        156
Sessions with devctx:  89 (57%)
Sessions without:      67 (43%)

Non-Trivial Tasks Only:
Total:                 112
With devctx:           78 (70%)
Without devctx:        34 (30%)

By Inferred Complexity:
- complex      56/68 (82%)
- moderate     25/52 (48%)
- simple       8/36 (22%)

When devctx IS used:
Avg tools/session:     2.8
Avg token savings:     146,337 tokens

Top Tools Used:
- smart_read            89 sessions
- smart_search          67 sessions
- smart_context         45 sessions

Limitations:
- Complexity inferred from operation count (not actual task complexity)
- Can only measure when devctx IS used (tool calls visible)
- Cannot measure feedback shown or forcing prompts (requires agent cooperation)
- Sessions without devctx may be simple tasks (not adoption failures)
```

### Adoption Metrics (Experimental)

The metrics report now includes **adoption analysis** to measure how often devctx is actually used.

**What we measure:**
- ✅ Sessions with devctx tool usage (automatic, from tool calls)
- ✅ Adoption rate overall and by inferred complexity
- ✅ Top tools used per session
- ✅ Average token savings when devctx is used

**What we DON'T measure:**
- ❌ Feedback frequency (requires agent to report it)
- ❌ Feedback reasons (requires agent cooperation)
- ❌ Forcing prompt usage (can't detect from metrics)
- ❌ Actual task complexity (only inferred from operation count)

**Limitations:**
- Complexity is inferred (operation count), not actual
- Can only measure when devctx IS used (tool calls visible)
- Can't detect non-usage unless agent reports it
- Sessions without devctx may be simple tasks (not failures)

**Why this is useful:**
- See if devctx is being adopted in practice
- Identify patterns (complex tasks → higher adoption)
- Verify rules and onboarding are working
- Complement compression metrics with usage metrics

See [Adoption Metrics Design](./docs/adoption-metrics-design.md) for complete analysis.

---

### Real-Time Usage Feedback (New!)

Get **immediate visibility** into devctx tool usage in every agent response.

**ENABLED BY DEFAULT** - Shows feedback after every devctx tool call.

**Disable if too verbose:**
```bash
export DEVCTX_SHOW_USAGE=false
```

**What you'll see:**
```markdown
---

📊 **devctx usage this session:**
- **smart_read**: 3 calls | ~45.0K tokens saved (file1.js, file2.js, file3.js)
- **smart_search**: 1 call | ~12.0K tokens saved (query)

**Total estimated theoretical savings:** ~57.0K tokens

*To disable this message: `export DEVCTX_SHOW_USAGE=false`*
```

**Benefits:**
- ✅ Know immediately if agent is using devctx
- ✅ See estimated compression in real time
- ✅ Verify forcing prompts worked
- ✅ Debug adoption issues instantly

**When to use:**
- Verifying agent follows rules
- Debugging why devctx isn't used
- Measuring real-time impact
- Validating setup after installation

See [Usage Feedback Documentation](./docs/usage-feedback.md) for complete guide.

---

### Decision Explanations (New!)

Understand **why** the agent chose devctx tools and what benefits are expected.

**ENABLED BY DEFAULT** - Shows decision explanations for every devctx tool call.

**Disable if too verbose:**
```bash
export DEVCTX_EXPLAIN=false
```

**What you'll see:**
```markdown
---

🤖 **Decision explanations:**

**smart_read** (read src/server.js (outline mode))
- **Why:** File is large (2500 lines), outline mode extracts structure only
- **Instead of:** Read (full file)
- **Expected benefit:** ~45.0K tokens saved
- **Context:** 2500 lines, 50000 tokens → 5000 tokens

**smart_search** (search "authentication" (intent: debug))
- **Why:** Intent-aware search prioritizes relevant results
- **Instead of:** Grep (unranked results)
- **Expected benefit:** ~12.0K tokens saved, Better result ranking

*To disable: `export DEVCTX_EXPLAIN=false`*
```

**Benefits:**
- ✅ Understand agent decision-making
- ✅ Learn when to use which tool
- ✅ Debug tool selection issues
- ✅ Validate agent is making good choices

**When to use:**
- Learning how devctx works
- Debugging why certain tools were chosen
- Validating agent behavior
- Understanding best practices

**Combine with usage feedback** for maximum visibility:
```bash
export DEVCTX_SHOW_USAGE=true
export DEVCTX_EXPLAIN=true
```

See [Decision Explainer Documentation](./docs/decision-explainer.md) for complete guide.

---

### Missed Opportunities Detection (New!)

Detect when devctx **should have been used but wasn't**.

**ENABLED BY DEFAULT** - Shows warnings when devctx adoption is low.

**Disable if not needed:**
```bash
export DEVCTX_DETECT_MISSED=false
```

**What you'll see:**
```markdown
---

⚠️ **Missed devctx opportunities detected:**

**Session stats:**
- Duration: 420s
- devctx operations: 2
- Estimated total operations: 25
- devctx adoption: 8%

🟡 **low devctx adoption**
- **Issue:** Low devctx adoption: 2/25 operations (8%). Target: >50%.
- **Suggestion:** Agent may be using native tools. Consider forcing prompt.
- **Potential savings:** ~184.0K tokens

**How to fix:**
1. Use forcing prompt
2. Check if index is built
3. Verify MCP is active
```

**Detects:**
- 🔴 No devctx usage in long sessions (>5 min)
- 🟡 Low adoption (<30% of operations)
- 🟡 Usage dropped (no calls for >3 min)

**Benefits:**
- ✅ Identify adoption gaps
- ✅ Quantify potential savings
- ✅ Validate forcing prompts worked
- ✅ Detect when agent switches to native tools

**Limitations:**
- Total operations are estimated (not measured)
- May have false positives for simple tasks
- Session-scoped only (resets on restart)

**All features enabled by default.** To disable all:
```bash
export DEVCTX_SHOW_USAGE=false
export DEVCTX_EXPLAIN=false
export DEVCTX_DETECT_MISSED=false
```

See [Missed Opportunities Documentation](./docs/missed-opportunities.md) for complete guide.

---

### Agent Rules (Multi-Client Support)

The project includes **agent rules** that enforce devctx usage across different clients:

- **Cursor:** `.cursorrules` (committed to git)
- **Claude Desktop:** `CLAUDE.md` (create from template in `docs/agent-rules-template.md`)
- **Other agents:** `AGENTS.md` (create from template in `docs/agent-rules-template.md`)

**All rules enforce the same policy:**
- Use `smart_read` instead of `Read`
- Use `smart_search` instead of `Grep`
- Use `smart_context` instead of multiple reads
- Explain if native tools are used

See [Agent Rules Template](./docs/agent-rules-template.md) for setup instructions.

---

### MCP Prompts (Automatic Forcing)

The MCP server provides **prompts** that automatically inject forcing instructions:

**Quick forcing:**
```
/prompt use-devctx
```

This injects: `Use devctx: smart_turn(start) → smart_context/smart_search → smart_read → smart_turn(end)`

**Available prompts:**
- `/prompt use-devctx` - Ultra-short forcing prompt
- `/prompt devctx-workflow` - Complete workflow template
- `/prompt devctx-preflight` - Preflight checklist (index + session init)

**Benefits:**
- ✅ No need to remember/type forcing syntax
- ✅ Centrally managed (updates automatically)
- ✅ Discoverable in Cursor prompts menu
- ✅ No typos

See [MCP Prompts Documentation](./docs/mcp-prompts.md) for complete guide.

---

### Quick verification

```bash
npm run verify  # Feature verification (22 tools)
npm test        # Unit tests (extensive automated tests)
npm run eval    # Synthetic corpus
npm run eval:self  # Real project
```

## Troubleshooting

### Agent not using devctx tools

**Check:**
```bash
# 1. Rules installed?
cat .cursor/rules/devctx.mdc

# 2. MCP running?
# Cursor: Settings → MCP → Check "smart-context" active

# 3. Index built?
ls .devctx/index.json

# 4. Metrics show usage?
npm run report:metrics
```

**Possible causes:**
- Rules not installed → Run `npx smart-context-init --target .`
- MCP not running → Restart client
- Index not built → Run `npm run build-index` or tell agent "Run build_index tool"
- Task too simple → Built-in tools sufficient (this is fine)
- Agent in Ask mode → Read-only, no MCP access

**Force devctx usage (copy-paste ready):**
```
Use devctx: smart_turn(start) → smart_context/smart_search → smart_read → smart_turn(end)
```

See [How to Force devctx Usage](#how-to-force-devctx-usage) for complete workflow.

---

### Enable Workflow Tracking

To track complete workflows (debugging, review, refactor, testing, architecture):

```bash
export DEVCTX_WORKFLOW_TRACKING=true
```

Then restart your AI client. View workflow metrics:

```bash
npm run report:workflows -- --summary
```

See [Workflow Metrics](./docs/workflow-metrics.md) for details.

---

### High token usage despite devctx

**Check:**
```bash
npm run report:metrics
```

**Look for:**
- Low tool usage (< 20% of operations)
- High `full` mode usage (agent not cascading)
- Low compression ratios (< 50%)

**Possible causes:**
- Agent not following workflows
- Task doesn't benefit from compression
- Rules unclear for this task type

---

### Context not persisting

**Check:**
```bash
# 1. Node version (need 22+ for SQLite)
node --version

# 2. SQLite exists?
ls -lh .devctx/state.sqlite

# 3. Agent calling smart_turn?
sqlite3 .devctx/state.sqlite "SELECT COUNT(*) FROM sessions"
```

**Possible causes:**
- Node 20 → No SQLite (upgrade to 22+)
- Agent not calling `smart_turn` → No task checkpoints
- Session ID mismatch → Can't recover checkpoint
- `.devctx/state.sqlite` tracked/staged → runtime context writes are intentionally blocked until git hygiene is fixed
- `.devctx/state.sqlite` locked/corrupted/oversized → inspect `storageHealth` from `smart_status` or `smart_metrics`
- broader local-state preflight → run `smart_doctor` or `smart-context-doctor --json`

**Recovery flow:**
- `missing` → run a persisted action like `smart_summary update` or `smart_turn end`
- `oversized` → run `smart_summary compact`
- `locked` → stop competing devctx processes, then retry
- `corrupted` → back up `.devctx/state.sqlite`, remove it, and let devctx recreate local state

---

### Rules not applied

**Check:**
```bash
cat .cursor/rules/devctx.mdc  # or AGENTS.md, CLAUDE.md
```

**If missing:**
```bash
npx smart-context-init --target .
```

**If exists but agent ignores:**
- This is expected (rules are guidance, not enforcement)
- Agent decides based on task
- Check metrics to see actual usage

## Supported Languages

**First-class (AST parsing):** JavaScript, TypeScript, JSX, TSX

**Heuristic parsing:** Python, Go, Rust, Java, C#, Kotlin, PHP, Swift

**Structural extraction:** Shell, Terraform, HCL, Dockerfile, SQL, JSON, YAML, TOML

## Configuration

### Environment Variables

```bash
# Point to different project
export DEVCTX_PROJECT_ROOT=/path/to/project

# Disable cache warming
export DEVCTX_CACHE_WARMING=false

# Change warm file count
export DEVCTX_WARM_FILES=100
```

### Cross-Project Setup

Create `.devctx-projects.json`:

```json
{
  "version": "1.0",
  "projects": [
    { "name": "main-app", "path": ".", "type": "main" },
    { "name": "shared-lib", "path": "../shared-lib", "type": "library" },
    { "name": "api-service", "path": "../api-service", "type": "service" }
  ]
}
```

Build indexes for each project:

```bash
cd main-app && npx build-index
cd ../shared-lib && npx build-index
cd ../api-service && npx build-index
```

## Storage

All data stored in `.devctx/`:

- `index.json` - Symbol index (`INDEX_VERSION 8`: ADR + ADR sections, richer Python/Go)
- `state.sqlite` - Sessions, metrics, patterns, task handoffs, test failures, explain cache (Node 22+)
- `metrics.jsonl` - Opt-in legacy file, only when `DEVCTX_METRICS_FILE=path.jsonl` is set

Cross-project (opt-in via `DEVCTX_GLOBAL_MEMORY=true`):

- `~/.devctx/global.db` - Scrubbed decisions, patterns, playbooks, notes with semantic recall

Add to `.gitignore`:

```
.devctx/
```

## Security

This MCP is **secure by default**:

- ✅ **Allowlist-only commands** - Only safe diagnostic commands (`ls`, `git status`, `npm test`, etc.)
- ✅ **No shell operators** - Blocks `|`, `&`, `;`, `>`, `<`, `` ` ``, `$()`
- ✅ **Path validation** - Cannot escape project root
- ✅ **Controlled source edits** - Explicit smart_edit and semantic rename (dry-run by default for rename); shell commands are not unrestricted
- ✅ **Repository safety** - Prevents accidental commit of local state
- ✅ **Resource limits** - 15s timeout, 10MB buffer

**What `smart_shell` can run:**

```bash
# Allowed
git status              # ✓ Safe git read operations
npm test                # ✓ Safe package manager scripts
find . -name "*.js"     # ✓ File discovery
rg "pattern"            # ✓ Code search

# Blocked
git commit              # ✗ Write operations blocked
npm install pkg         # ✗ Package changes blocked
ls | grep secret        # ✗ Shell operators blocked
rm -rf /                # ✗ Dangerous commands blocked
```

**Real rejection examples:**

```javascript
// Shell operator blocked
smartShell({ command: "ls | grep secret" })
→ { exitCode: 126, blocked: true, output: "Shell operators are not allowed..." }

// Dangerous command blocked
smartShell({ command: "rm -rf /" })
→ { exitCode: 126, blocked: true, output: "Dangerous pattern detected..." }

// Git write blocked
smartShell({ command: "git commit -m 'test'" })
→ { exitCode: 126, blocked: true, output: "Git subcommand not allowed: commit..." }

// Package install blocked
smartShell({ command: "npm install malicious" })
→ { exitCode: 126, blocked: true, output: "Package manager subcommand not allowed: install..." }
```

**Verification:**

```bash
# Run 60+ security tests to verify behavior
cd tools/devctx && npm test -- tests/smart-shell-security.test.js
```

**Configuration:**

```bash
# Disable shell execution entirely
export DEVCTX_SHELL_DISABLED=true

# Disable cache warming
export DEVCTX_CACHE_WARMING=false
```

**Complete security documentation:**
- [SECURITY.md](./SECURITY.md) - Full security policy
- [Security Rejection Examples](./docs/security/rejection-examples.md) - 50+ concrete examples

## Requirements

- **Node.js:** 20+ (22+ recommended for SQLite features)
- **Git:** For diff-aware context and git blame
- **ripgrep:** Included via `@vscode/ripgrep` (no system install needed)

## Illustrative Performance Comparison

Example comparison only; not a current measured agent benchmark or a guaranteed speedup.

| Operation | Without MCP | With MCP | Savings |
|-----------|-------------|----------|---------|
| Read file | 4,000 tokens | 400 tokens | 90% |
| Search code | 10,000 tokens | 500 tokens | 95% |
| Session resume | 5,000 tokens | 100 tokens | 98% |
| Cold start | 250ms | 50ms | 5x faster |

## Documentation

### Features
- [Streaming Progress](./docs/features/streaming.md) - Real-time progress notifications
- [Context Prediction](./docs/features/context-prediction.md) - Intelligent file prediction
- [Diff-Aware Context](./docs/features/diff-aware.md) - Smart change analysis
- [Cache Warming](./docs/features/cache-warming.md) - Cold-start optimization
- [Git Blame](./docs/features/git-blame.md) - Code attribution
- [Cross-Project Context](./docs/features/cross-project.md) - Multi-project support

### Security
- [Security Policy](./SECURITY.md) - Security guarantees and threat model
- [Threat Model](./docs/security/threat-model.md) - Attack surface analysis
- [Security Configuration](./docs/security/configuration.md) - Hardening and profiles

### Verification
- [Benchmark](./docs/verification/benchmark.md) - Reproducible benchmark
- [E2E Test Report](./docs/verification/e2e-test-report.md) - Production usage analysis
- [Verification Report](./docs/verification/verification-report.md) - Feature verification
- [Workflow Metrics](./docs/workflow-metrics.md) - Complete workflow savings

### Development
- [Architecture](./ARCHITECTURE.md) - Repository structure and development guide
- [Contributing](./CONTRIBUTING.md) - How to contribute
- [Changelog](./CHANGELOG.md) - Version history

## API Reference

### Core Tools

**smart_read**
```typescript
{
  filePath: string;
  mode?: 'outline' | 'signatures' | 'symbol' | 'range' | 'full';
  symbol?: string | string[];
  startLine?: number;
  endLine?: number;
  maxTokens?: number;
  context?: boolean;
}
```

**smart_search**
```typescript
{
  query: string;
  intent?: 'implementation' | 'debug' | 'tests' | 'config' | 'docs' | 'explore';
  cwd?: string;
  maxFiles?: number; // 1-50, default 5
}
```

**smart_context**
```typescript
{
  task: string;
  intent?: string;
  detail?: 'minimal' | 'balanced' | 'deep';
  maxTokens?: number;
  entryFile?: string;
  diff?: boolean | string;
  prefetch?: boolean;
  include?: string[];
}
```

**build_index**
```typescript
{
  incremental?: boolean;
  warmCache?: boolean;
}
```

**smart_metrics**
```typescript
{
  window?: '24h' | '7d' | '30d' | 'all';
  tool?: string;
  sessionId?: string;
}
```

### Advanced Tools

**smart_summary**
```typescript
{
  action: 'get' | 'update' | 'append' | 'checkpoint' | 'reset' | 'list_sessions';
  sessionId?: string;
  update?: {
    goal?: string;
    status?: 'planning' | 'in_progress' | 'blocked' | 'completed';
    nextStep?: string;
    completed?: string[];
    decisions?: string[];
  };
  maxTokens?: number;
}
```

**smart_turn**
```typescript
{
  phase: 'start' | 'end';
  prompt?: string;
  event?: string;
  update?: object;
}
```

**smart_read_batch**
```typescript
{
  files: Array<{
    path: string;
    mode?: string;
    symbol?: string;
  }>;
  maxTokens?: number;
}
```

**smart_shell**
```typescript
{
  command: string;
}
```

**warm_cache**
```typescript
{}  // No parameters
```

**git_blame**
```typescript
{
  mode: 'symbol' | 'file' | 'author' | 'recent';
  filePath?: string;
  authorQuery?: string;
  limit?: number;
  daysBack?: number;
}
```

**cross_project**
```typescript
{
  mode: 'discover' | 'search' | 'read' | 'symbol' | 'deps' | 'stats';
  query?: string;
  symbolName?: string;
  maxResultsPerProject?: number;
}
```

## Core Capabilities

- ✅ **Smaller retrieval payloads** through intelligent compression
- ✅ **Automatic orchestration** with shared layer and client adapters
- ✅ **Session continuity** via SQLite state persistence
- ✅ **Workflow tracking** (debugging, code review, refactoring, testing, architecture)
- ✅ **Task runner CLI** with continuity-aware workflows
- ✅ **Comparative metrics** for cross-client benchmarking
- ✅ **Production-ready** with extensive automated tests and release-gated benchmarks

See [CHANGELOG.md](./CHANGELOG.md) for full release history.

## Repository Structure

This repository contains the `smart-context-mcp` npm package in `tools/devctx/`:

```
/
├── tools/devctx/          ← Publishable package
│   ├── src/               ← Source code
│   ├── tests/             ← 740+ unit tests
│   ├── evals/             ← Benchmarks & scenarios
│   ├── scripts/           ← CLI binaries
│   └── package.json       ← Package metadata
├── docs/                  ← Documentation (GitHub only)
├── .github/workflows/     ← CI/CD with release gating
└── README.md              ← This file
```

**What gets published to npm:** Only `tools/devctx/` contents (src + scripts)

**Development:** All work happens in `tools/devctx/`

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup.

## Contributing

Pull requests welcome for:
- Additional language parsers
- Performance optimizations
- Bug fixes

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

## Author

**Francisco Caballero Portero**  
Email: fcp1978@hotmail.com  
GitHub: [@Arrayo](https://github.com/Arrayo)

## License

MIT License - see [LICENSE](./LICENSE) file for details.

## Links

- [GitHub Repository](https://github.com/Arrayo/smart-context-mcp)
- [npm Package](https://www.npmjs.com/package/smart-context-mcp)
- [Issue Tracker](https://github.com/Arrayo/smart-context-mcp/issues)
