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

[![npm version](https://img.shields.io/npm/v/smart-context-mcp.svg)](https://www.npmjs.com/package/smart-context-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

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


## Installation

### Cursor
```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients cursor
```
Restart Cursor. Done.

Optional assisted mode for long tasks:
```bash
./.devctx/bin/cursor-devctx task --prompt "your task" -- <agent-command> [args...]
./.devctx/bin/cursor-devctx implement --prompt "implement the auth guard" -- <agent-command> [args...]
./.devctx/bin/cursor-devctx review --prompt "review the latest diff" -- <agent-command> [args...]
./.devctx/bin/cursor-devctx doctor
```

### Codex CLI
```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients codex
```
Restart Codex. Done.

### Claude Desktop
```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients claude
```
Restart Claude Desktop. Done.

### Qwen Code
```bash
npm install -g smart-context-mcp
npx smart-context-init --target . --clients qwen
```
Restart Qwen Code. Done.

### All Clients
```bash
npm install -g smart-context-mcp
npx smart-context-init --target .
```
Restart your AI client. Done.

### Verify Installation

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

## Task Runner

`smart-context-task` is a workflow-oriented CLI on top of the raw MCP tools.

Use it when you want a more repeatable path than “agent reads rules and hopefully picks the right flow”.

```bash
smart-context-task task --prompt "inspect the auth flow and continue the bugfix"
smart-context-task implement --prompt "add a token guard to loginHandler"
smart-context-task continue --session-id my-session-id
smart-context-task review --prompt "review the latest diff"
smart-context-task doctor
```

The runner now covers:

- `task`
- `implement`
- `continue`
- `resume`
- `review`
- `debug`
- `refactor`
- `test`
- `doctor`
- `status`
- `checkpoint`
- `cleanup`

For Cursor projects, `smart-context-init` also generates `./.devctx/bin/cursor-devctx`, which routes through the same runner/policy stack.

See [Task Runner Workflows](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/task-runner.md) for the full behavior and command guidance.

---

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

## Metrics

Use `smart_metrics` to inspect estimated compression and usage. Its `boundedRetrievalSavings` field separates newer bounded retrieval estimates from historical baselines. These estimates are not actual agent or billing token savings.

**Real adoption:**
- Approximately 70-75% of complex tasks use devctx
- Top tools: `smart_read` (850+), `smart_search` (280+), `smart_shell` (220+)
- Non-usage: task too simple, no index built, native tools preferred

---

## 🚀 How to Invoke the MCP

The MCP does not intercept prompts. Generated client rules guide tool selection for ordinary task prompts; explicit prompts are optional.

### Option 1: Use MCP Prompts (Easiest)

In Cursor, type in the chat:

```
/prompt use-devctx

[Your task here]
```

**Available prompts:**
- `/prompt use-devctx` - Force devctx tools for current task
- `/prompt devctx-workflow` - Full workflow (start → context → work → end)
- `/prompt devctx-preflight` - Preflight only (build_index + smart_turn start)

### Option 2: Explicit Instruction

Just tell the agent directly:

```
Use smart_turn(start) to recover context, then [your task]
```

Or:

```
Use the MCP to review this code
```

### Option 3: Automatic (via Rules)

The agent *should* use devctx automatically for complex tasks because:
- ✅ `.cursorrules` is active in Cursor
- ✅ `CLAUDE.md` is active in Claude Desktop (if you created it)
- ✅ `AGENTS.md` is active in other clients (if you created it)

**But it's not guaranteed** - the agent decides based on task complexity.

### ⚡ Quick Reference

| Scenario | Command |
|----------|---------|
| Start new task | `/prompt devctx-workflow` |
| Continue previous task | `smart_turn(start) and continue` |
| Force MCP usage | `/prompt use-devctx` |
| First time in project | `/prompt devctx-preflight` |
| Trust automatic rules | Just describe your task normally |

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

### ⚡ Ultra-Short

```
Use devctx: smart_turn(start) → smart_context → smart_turn(end)
```

</td>
</tr>
</table>

**When:** Agent read large files with `Read`, used `Grep` repeatedly, or no devctx tools in complex task.

**Why:** Task seemed simple, no index built, native tools appeared more direct, or rules weren't strong enough.

---

## How it Works in Practice

**The reality:** This MCP does not intercept prompts automatically. Here's the actual flow:

1. **You:** "Fix the login bug"
2. **Agent reads rules:** Sees debugging workflow
3. **Agent decides:** Uses `smart_search(intent=debug)`
4. **MCP returns:** Ranked results (errors prioritized)
5. **Agent continues:** Calls `smart_read(symbol)` for function
6. **Agent fixes:** Makes changes
7. **Agent verifies:** Calls `smart_shell('npm test')`
8. **Agent checkpoints:** Calls `smart_turn(end)`

**Key points:**
- ✅ Agent **chooses** to use devctx tools (not forced)
- ✅ Rules **guide** the agent (not enforce)
- ✅ Agent can use built-in tools when appropriate
- ✅ Context compression estimates vary with the task
- ✅ Reports can show both gross savings and net savings after context overhead
- ✅ Workflow JSON/reporting now exposes net-metrics coverage, so historical rows without persisted overhead are explicit
- ✅ `smart_metrics` now exposes measured orchestration-quality signals from `smart_turn` (continuity recovery, blocked-state remediation coverage, context-refresh signals)
- ✅ If `.devctx/state.sqlite` is tracked or staged, runtime SQLite mutations pause across checkpoints, workflow tracking, hook state, and pattern learning

Check actual usage:
- **Real-time feedback** - Enabled by default (disable with `export DEVCTX_SHOW_USAGE=false`)
- `npm run report:metrics` - Tool-level savings + adoption analysis
- `npm run report:workflows` - Workflow-level savings (requires `DEVCTX_WORKFLOW_TRACKING=true`)
- `npm run benchmark:orchestration` - Repeatable orchestration regression suite for continuity, refresh, blocked-state remediation, and checkpoint quality
- `npm run benchmark:orchestration:release` - Same suite with a checked-in release baseline, used by CI and `prepublishOnly`

## What it does

Provides **two key components**:

### 1. Specialized Tools (22 tools)

| Tool | Purpose |
|------|---------|
| `smart_read` | Read files in outline / signatures / symbol / explain mode |
| `smart_read_batch` | Read multiple files in one call |
| `smart_search` | Intent-aware code search with ranking and `kinds` filter (incl. ADRs) |
| `smart_context` | One-call context builder; `paths: { from, to }` mode traverses the import graph |
| `smart_shell` | Safe command execution (TAP / git-log / diff compression) |
| `smart_test` | Affected tests via graph + sandboxed runner + persisted `last_failure` |
| `smart_review` | One-call review preflight: diff + callers + tests + heuristic findings |
| `smart_code` | Semantic navigation by symbol name: definition / references / implementations / diagnostics / impact / dry-run rename |
| `smart_output` | Persistent output store (shell / test / build / lint / diff): search, excerpt, summary without rerunning |
| `build_index` | Symbol index builder (incremental) |
| `warm_cache` | File preloading |
| `git_blame` | Function-level code attribution |
| `cross_project` | Multi-project context |
| `smart_summary` | Task checkpoint management with rolling window |
| `smart_status` | Quick session / project state inspection |
| `smart_doctor` | Health checks for storage, index, hooks |
| `smart_edit` | Targeted symbol-aware edits |
| `smart_turn` | Turn boundary + `nextActions[]` machine-readable plan |
| `smart_resume` | Lightweight alias for `smart_turn(phase: 'start', verbosity: 'minimal')` |
| `smart_metrics` | Token usage inspection |
| `smart_playbook` | Declarative workflows: composes `smart_*` tools in one call (preflight-merge, debug-flake, refactor-safe, doc-sync, ramp-up) |
| `global_memory` | Cross-project memory in `~/.devctx/global.db` (opt-in, scrubbed for secrets, semantic recall) |

### 2. Agent Rules (Task-Specific Guidance)

Installation generates rules that teach agents optimal workflows:

- **Debugging:** `smart_search(intent=debug)` → `smart_read(symbol)` → fix
- **Code Review:** `smart_context(diff=true)` → `smart_read(signatures)` → review
- **Refactoring:** `smart_context(entryFile)` → `smart_read(signatures)` → refactor
- **Testing:** `smart_search(intent=tests)` → `smart_read(symbol)` → write test
- **Architecture:** `smart_context(detail=minimal)` → `smart_read(signatures)` → analyze

**Key insight:** The value isn't just in the tools—it's in teaching agents **when** and **how** to use them.

## Verify It's Working

### Real-Time Feedback (Enabled by Default)

Feedback is **enabled by default** and shows after every devctx tool call.

**To disable:**
```bash
export DEVCTX_SHOW_USAGE=false
```

You'll see at the end of agent responses:

```markdown
---

📊 **devctx usage this session:**
- **smart_read**: 3 calls | ~45.0K tokens saved (file1.js, file2.js, file3.js)
- **smart_search**: 1 call | ~12.0K tokens saved (query)

**Total estimated theoretical savings:** ~57.0K tokens

*To disable this message: `export DEVCTX_SHOW_USAGE=false`*
```

**Why this is useful:**
- ✅ Verify agent is following rules
- ✅ See estimated compression in real time
- ✅ Debug adoption issues instantly
- ✅ Validate forcing prompts worked

### Historical Metrics

```bash
npm run report:metrics
```

Shows adoption analysis + token savings over time.

### Decision Explanations (Optional)

Understand **why** the agent chose devctx tools:

```bash
export DEVCTX_EXPLAIN=true
```

You'll see explanations like:

```markdown
🤖 **Decision explanations:**

**smart_read** (read server.js (outline mode))
- **Why:** File is large (2500 lines), outline mode extracts structure only
- **Instead of:** Read (full file)
- **Expected benefit:** ~45.0K tokens saved

**smart_search** (search "bug" (intent: debug))
- **Why:** Intent-aware search prioritizes relevant results
- **Expected benefit:** Better result ranking
```

**When to use:**
- Learning how devctx works
- Debugging tool selection
- Understanding best practices

### Missed Opportunities Detection (Optional)

Detect when devctx **should have been used but wasn't**:

```bash
export DEVCTX_DETECT_MISSED=true
```

You'll see warnings like:

```markdown
⚠️ **Missed devctx opportunities detected:**

**Session stats:**
- devctx operations: 2
- Estimated total: 25
- Adoption: 8%

🟡 **low devctx adoption**
- **Issue:** Low adoption (8%). Target: >50%
- **Potential savings:** ~184.0K tokens
```

**Detects:**
- No devctx usage in long sessions
- Low adoption (<30%)
- Usage dropped mid-session

**All features enabled by default.** To disable:

```bash
export DEVCTX_SHOW_USAGE=false
export DEVCTX_EXPLAIN=false
export DEVCTX_DETECT_MISSED=false
```

## MCP Prompts

The MCP server provides **prompts** for automatic forcing:

```
/prompt use-devctx
```

**Available prompts:**
- `use-devctx` - Ultra-short forcing prompt
- `devctx-workflow` - Complete workflow template
- `devctx-preflight` - Preflight checklist

**Benefits:**
- No manual typing
- Centrally managed
- No typos

See [MCP Prompts Documentation](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/mcp-prompts.md).

## Core Tools

### smart_read

Read files without full content:

```javascript
// Outline mode: structure only (~400 tokens vs 4000)
{ filePath: 'src/server.js', mode: 'outline' }

// Extract specific function
{ filePath: 'src/auth.js', mode: 'symbol', symbol: 'validateToken' }
```

**Modes**: `outline`, `signatures`, `symbol`, `range`, `full`

### smart_search

Intent-aware search with ranking:

```javascript
{ query: 'authentication', intent: 'debug' }  // Prioritizes errors, logs
{ query: 'UserModel', intent: 'implementation' }  // Prioritizes source
```

**Intents**: `implementation`, `debug`, `tests`, `config`, `docs`, `explore`

### smart_context

Get everything for a task in one call:

```javascript
{
  task: 'Fix authentication bug',
  detail: 'balanced',  // minimal | balanced | deep
  maxTokens: 8000
}
```

Returns: relevant files + compressed content + symbol details + graph relationships

**Smart pattern detection:** Automatically detects literal patterns (TODO, FIXME, /**, console.log, debugger) and prioritizes them in search.

### smart_summary

Maintain task checkpoint:

```javascript
// Save checkpoint (flat API - recommended)
{ action: 'update', goal: 'Implement OAuth', status: 'in_progress', nextStep: '...' }

// Or nested format (backward compatible)
{ action: 'update', update: { goal: 'Implement OAuth', status: 'in_progress', nextStep: '...' }}

// Resume task
{ action: 'get' }
```

Stores compressed task state (~100 tokens: goal, status, decisions, blockers), not full conversation. Supports both flat and nested parameter formats.
When git hygiene or SQLite storage health affects persisted state, responses expose `mutationSafety`, `repoSafety`, `degradedMode`, and `storageHealth` so clients can remediate consistently.

### smart_doctor

Run a single operational health check across repo hygiene, SQLite state, compaction hygiene, and legacy cleanup:

```javascript
smart_doctor({})
smart_doctor({ verifyIntegrity: false })
```

CLI:

```bash
smart-context-doctor --json
smart-context-doctor --no-integrity
```

### smart_status

Display current session context:

```javascript
{ format: 'detailed' }  // Full output with progress stats
{ format: 'compact' }   // Minimal JSON
```

Shows goal, status, recent decisions, touched files, and progress. Updates automatically with each MCP operation.
When repo safety or SQLite health blocks normal state access, `smart_status` still exposes the same safety contract plus `storageHealth`.

### SQLite Recovery

If `.devctx/state.sqlite` is unhealthy, use the surfaced `storageHealth.issue`:

- `missing`: initialize local state with a persisted action
- `oversized`: run `smart_summary compact`
- `locked`: stop competing devctx writers, then retry
- `corrupted`: back up and remove the file so devctx can recreate it
- broader inspection: run `smart_doctor` / `smart-context-doctor`

### smart_edit

Batch edit multiple files:

```javascript
{
  pattern: 'console.log',
  replacement: 'logger.info',
  files: ['src/a.js', 'src/b.js'],
  mode: 'literal'  // or 'regex'
}
```

Use `dryRun: true` for preview. Max 50 files per call.

## New Features

### Diff-Aware Context

Analyze git changes intelligently:

```javascript
{ task: 'Review changes', diff: 'main' }
```

Returns changed files prioritized by impact + related files (importers, tests).

### Context Prediction

Learn from usage and predict needed files:

```javascript
{ task: 'Implement auth', prefetch: true }
```

After 3+ similar tasks: 40-60% fewer round-trips, 15-20% additional savings.

### Cache Warming

Eliminate cold-start latency:

```javascript
{ incremental: true, warmCache: true }
```

First query: 250ms → 50ms (5x faster).

### Git Blame

Function-level attribution:

```javascript
// Who wrote each function?
{ mode: 'symbol', filePath: 'src/server.js' }

// Find code by author
{ mode: 'author', authorQuery: 'alice@example.com' }

// Recent changes
{ mode: 'recent', daysBack: 7 }
```

### Cross-Project Context

Work across monorepos:

```javascript
// Search all projects
{ mode: 'search', query: 'AuthService' }

// Find symbol across projects
{ mode: 'symbol', symbolName: 'validateToken' }
```

Requires `.devctx-projects.json` config.

## Supported Languages

**AST parsing**: JavaScript, TypeScript, JSX, TSX

**Heuristic**: Python, Go, Rust, Java, C#, Kotlin, PHP, Swift

**Structural**: Shell, Terraform, HCL, Dockerfile, SQL, JSON, YAML, TOML

## Client Support

- Cursor (`.cursor/mcp.json`)
- Codex CLI (`.codex/config.toml`)
- Claude Code (`.mcp.json` + `.claude/settings.json`)
- Qwen Code (`.qwen/settings.json`)

## Commands

```bash
# Start server
smart-context-server

# Against another repo
smart-context-server --project-root /path/to/repo

# Generate configs
smart-context-init --target /path/to/project

# View metrics
smart-context-report

# Verify features
npm run verify
```

## Storage

Data stored in `.devctx/`:
- `index.json` - Symbol index (`INDEX_VERSION 8`: ADR + ADR sections, richer Python/Go)
- `state.sqlite` - Sessions, metrics, patterns, task handoffs, test failures, explain/read caches, persisted outputs (Node 22+, schema 9)
- `metrics.jsonl` - Opt-in legacy file, only when `DEVCTX_METRICS_FILE=path.jsonl` is set

Cross-project (opt-in via `DEVCTX_GLOBAL_MEMORY=true`):
- `~/.devctx/global.db` - Scrubbed decisions, patterns, playbooks, notes with semantic recall

Add to `.gitignore`:
```
.devctx/
```

## Requirements

- Node.js 22+
- Git (for diff and blame features)

## Security

This MCP is **secure by default**:

- ✅ **Allowlist-only commands** - Only safe diagnostic commands (`ls`, `git status`, `npm test`, etc.)
- ✅ **No shell operators** - Blocks `|`, `&`, `;`, `>`, `<`, `` ` ``, `$()`
- ✅ **Path validation** - Cannot escape project root
- ✅ **Controlled source edits** - Explicit smart_edit and semantic rename (dry-run by default for rename); shell commands are not unrestricted
- ✅ **Repository safety** - Prevents accidental commit of local state
- ✅ **Resource limits** - 15s timeout, 10MB buffer

**Configuration:**

```bash
# Disable shell execution entirely
export DEVCTX_SHELL_DISABLED=true

# Disable cache warming
export DEVCTX_CACHE_WARMING=false
```

See [SECURITY.md](https://github.com/Arrayo/smart-context-mcp/blob/main/SECURITY.md) for complete security documentation.

## Documentation

Full documentation in [GitHub repository](https://github.com/Arrayo/smart-context-mcp):

- [Streaming Progress](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/features/streaming.md) - Progress notifications
- [Context Prediction](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/features/context-prediction.md) - File prediction
- [Diff-Aware Context](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/features/diff-aware.md) - Change analysis
- [Cache Warming](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/features/cache-warming.md) - Cold-start optimization
- [Git Blame](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/features/git-blame.md) - Code attribution
- [Cross-Project Context](https://github.com/Arrayo/smart-context-mcp/blob/main/docs/features/cross-project.md) - Multi-project support

## Links

- [GitHub](https://github.com/Arrayo/smart-context-mcp)
- [npm](https://www.npmjs.com/package/smart-context-mcp)
- [Issues](https://github.com/Arrayo/smart-context-mcp/issues)

## Author

**Francisco Caballero Portero**  
fcp1978@hotmail.com  
[@Arrayo](https://github.com/Arrayo)

## License

MIT
