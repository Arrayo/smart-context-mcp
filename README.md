# Smart Context MCP 2.8.4 — DevCtx

**Persistent technical memory and ticket continuity for coding agents.**

DevCtx helps an agent resume work without having to reconstruct every previous decision, failed attempt or open question. Git already preserves code and commits; DevCtx preserves the technical reasoning, task state and test evidence that Git does not contain. It is not a replacement for the agent's editor, shell, search tools or test runner.

Version 2.8.0 deliberately focuses on a three-tool core. It replaces the broader 2.7 API with task continuity, durable knowledge and change review. No claimed token-savings percentage, forced task calls or background code indexing.

### What changes in 2.8.4

- Migration preserves explicit closed/archived statuses instead of reopening a ticket because of historical pending items. The doctor reports suspicious previously reopened tasks as `migrationStatusReview` for manual inspection; newer checkpoints are never silently overwritten.
- Legacy reconciliation checks logical SQLite data, not temporary WAL creation or checkpointing. Concurrent changes still stop migration safely; both databases are preserved.
- SQLite iteration keeps prepared statements alive on older supported Node 22 releases.
- Claude setup uses Node from PATH, respects existing user/local or custom project launchers and avoids installing duplicate hooks. Existing duplicate scopes are reported, not deleted. Use `smart-context-init --target . --clients claude --instructions-only` if you manage your own launcher or hooks.
- Imported tasks without a known branch can be updated or archived without attributing the session checkout's Git facts. Explicitly select the actual repository/worktree when attaching a branch.

The 2.8.4 upgrade keeps the existing `~/.devctx/shared-2.8.3.sqlite` database. Stop older clients, back it up, restart with the new package and run `smart-context-doctor`. Review any migration warnings before changing ticket status; no automatic destructive repair is performed.

### What changes in 2.8.3

- One task per exact ticket in a configured namespace, even when work spans different Git repositories and worktrees. Each membership has its own branch, Git facts, files and test evidence. Project knowledge remains isolated by Git common directory.
- Compound shell commands are observed conservatively: redirections, conditional chains, sequential steps and pipelines are recognized; uncertain runner results are reported as incomplete, never as proven passes. Compare pre/post HEAD to capture commits even inside compound commands.
- Session closure is distinct from completing a ticket. Local Git can suggest integrated work without a provider CLI; a multi-repository ticket is a candidate only when all recorded branches qualify and nothing remains pending. No automatic completion.
- Optional read-only Markdown recall together with project memory, with source paths, line ranges and fresh reads. No changes to the notes and no automatic promotion into durable lessons.
- Transactional migration of known repositories, with consistent backups, preserved sources, explicit conflicts and a lossless rollback export. Stop previous clients before upgrading.

### Earlier 2.8.2 improvements

- Follow the actual edited file or unambiguous shell working directory, including linked worktrees and sibling repositories. New ticket mentions defer creation until there is concrete repository context.
- Resume an exact known ticket across registered repositories, including after compaction. Paths and temporary client identifiers do not create tickets. Set `DEVCTX_TICKET_PREFIXES=FRONT,CT` to restrict implicit inference to your own project prefixes and enable automatic creation on shared branches. Without configured prefixes, a new unknown ticket needs an actual matching branch or explicit task start; an uncertain prompt stays silent.
- Ask “Where was I?” or use `smart_task(action="overview")` for open tickets, blockers, waiting-for, next step, local branch/commit/upstream facts and last test evidence. The optional `repository` absolute path selects an actual repository or worktree; it does not add another MCP tool.
- Observe supported test commands (including direct Vitest and package-manager execution), commits, changed files, push and change-request command outcomes. A hook result without a runner exit code is not proven verification.
- Optional read-only remote status via existing authenticated `gh` (GitHub.com) or `glab` (GitLab.com and explicitly allowed GitLab hosts), enabled with `DEVCTX_REMOTE_STATUS=true`. No login, fetch, push, merge or automatic ticket completion is performed by DevCtx. Matching merged PR/MR is flagged for closure; remote checks/pipelines must match the exact commit.

### Earlier 2.8.1 improvements

- Safe additive task checkpoints and explicit replacement counts; completing a ticket requires clearing its next step and unresolved items.
- Best-effort credential redaction before new task, memory and evidence writes; suspicious identifiers/anchors are rejected. Historical values are masked on read, but previously stored databases and backups are not automatically purged.
- Better English inflection and technical Spanish/English recall, conservative prose punctuation deduplication and fewer false contradiction warnings.
- Test evidence accepts output and counts together when consistent, parses Vitest summaries, deduplicates identical anonymous reports of the same snapshot, and captures simple test pipelines without mistaking the filter's exit status for a runner's.
- Review resolves declared local package imports (including `#alias/*`) and local package dependencies, reuses the index for unchanged Git snapshots, reports changed functions and potential interface/logic risks, and explicitly flags missing or stale test evidence.
- The initializer detects obsolete DevCtx references in common custom Claude hooks and instructions; it preserves user files rather than rewriting them. The core remains three tools.

## Quick start

Requires Node.js 22.13+ (Node 24 recommended). Git is needed for repository/worktree support. A compatibility fallback handles Git versions without NUL-delimited worktree listings (such as Git 2.25); ambiguous legacy paths are rejected rather than mixed across projects. This documentation describes version **2.8.4**.

```bash
npm install -g smart-context-mcp@2.8.4
smart-context-server --version
# Run from the project directory:
smart-context-init --target . --clients all
```

Restart or reload your coding client after setup. To configure only one client, use `--clients claude`, `codex`, `cursor` or `qwen`. To inspect configuration changes without writing them, use `--dry-run`; to check whether managed files are current, use `--check`. This check also warns about obsolete DevCtx tool names in common custom hooks and instruction files. If you have a personal gate requiring `smart_turn` or `smart_resume`, remove that mandatory gate or adapt it to the new tools without blocking work. DevCtx never edits your custom gate automatically.

For another stdio MCP client, configure `smart-context-server` as its command and set `DEVCTX_PROJECT_ROOT` to the project directory. The server exposes exactly these three tools:

| Tool | Purpose |
| --- | --- |
| `smart_task` | Resume by ticket or branch, overview of open work, save progress, close or archive work, and record or inspect tests/activity |
| `smart_memory` | Search, list, get, save, update, invalidate and explicitly delete durable knowledge |
| `smart_review` | Review a Git diff, changed symbols, potential callers/tests, heuristic findings and historical test evidence |

## Everyday workflow

Use ordinary language with your coding agent:

- “Continue FRONT-1550.” — Resume its status, next step, waiting-for, branch, previous decisions, failed attempts, pending questions and last test.
- “Keep this fix and why the previous approach failed.” — Save reusable knowledge with its evidence and relevant files/symbols.
- “Review my changes and show what has actually been tested.” — Review the diff and distinguish historical test evidence from current verification.
- “Save where we stopped and what remains.” — Checkpoint the task without discarding unresolved items.

- “Where was I?” — List active work across repositories DevCtx has seen, not only the session folder.

The same ticket can be resumed from another linked Git worktree or in another language, because identity is based on the ticket, exact task ID or branch, not the similarity of the prompt. A shared/default branch such as `main` requires a ticket or explicit task ID. A new task on a shared branch must have its own identity.

For agents and MCP client developers:

1. Start or resume using `smart_task(action="start", ticket="FRONT-1550", goal="...")`. The response includes a persistent task ID and revision. A compact resume preview counts omitted items; full details remain available through `get`.
2. Save decisions, failed attempts, questions, blockers and next steps with `smart_task(action="save", taskId, expectedRevision, update)`. Fields omitted are preserved; use `update.append: {decisions: ["new decision"]}` to add unique items, or use the ordinary list field to replace it explicitly. An explicitly empty array clears that field. Replacement reports how many entries were removed. Use `update.lessons` to save explicitly curated reusable knowledge atomically with the checkpoint.
3. Save durable knowledge separately with `smart_memory(action="save", key, text, evidence, outcome, files, symbols, tags)`. Use a stable key and `expectedRevision` when revising existing content. Use `outcome="failed"` for failed approaches, attach `evidenceId` when appropriate, and tag known traps with `pitfall`.
4. Record externally run tests via `smart_task(action="record_test", taskId, test={command,exitCode,output,counts})` if a hook did not capture them. Provide output and/or counts; they must agree if both are supplied. External declarations are not independent verification by DevCtx.
5. On session close, checkpoint open items with `action="close"` (the response explicitly distinguishes session closure from ticket completion); set `update.status="completed"` only when the ticket is actually resolved: clear questions, blockers, waitingFor and nextStep. `reset` and `archive` preserve the task, memory and evidence.

The personal repository catalog under `~/.devctx/catalog-2.8/` stores registered worktree paths and per-client session bindings, not a second copy of knowledge. The catalog is populated when the server or hooks encounter a Git repository; open previously used repositories once to register them. It does not scan your disk. Unavailable repositories remain visible in overview; use explicit repository selection for operations such as recording a test or reviewing a diff when a ticket spans several repositories. A deleted worktree does not delete its task history.

There is no implicit global active session. Task checkpoint writes require the exact task ID and optimistic revision. Inspecting another task with `get` does not switch the automatic hook binding. List, activity and evidence views expose pagination.

## Memory and reliability

- **One local task ledger.** A ticket is unique within its namespace. Git repositories and worktree branches have separately tracked activity and evidence; project knowledge and file freshness remain scoped to the repository and current worktree. Unticketed tasks remain repository/branch-specific.
- **No expiry by age.** Memory saved explicitly does not disappear merely because it is old. Invalidated content stays available as historical avoid guidance, and revisions remain in history until explicit deletion. Resetting or archiving a ticket does not delete its durable knowledge.
- **Learn from failures.** Lessons can be worked, failed, partial or unverified. Failed or invalidated lessons are returned with historical avoid guidance, not as successful solutions. Routine task status belongs in a task checkpoint, not permanent memory.
- **Update rather than accumulate.** Exact duplicates (same text, outcome, file and symbol references), including a trailing period difference in simple prose, alias to the existing key. Revisions are retained until explicit deletion. Possible paraphrases and contradictions are flagged for review, not automatically merged.
- **Recall by actual context.** Exact file/symbol matches take precedence over lexical matches when available. Lexical fallback uses weighting, conservative inflection reduction and a limited bilingual technical vocabulary, not embeddings or general semantic translation.
- **Evidence and freshness.** File hashes detect changed evidence; unchanged files are not proof that a solution works today. A linked non-passing test cannot support a worked lesson; stale linked evidence downgrades a recommendation to recheck. Review summarizes historical evidence and does not execute tests or prove coverage.
- **Concurrent checkpoints.** Optimistic revisions reject stale writes. SQLite retries lock acquisition within a bounded budget (up to 30 seconds for ordinary calls, much shorter for hooks); transaction bodies are never replayed to resolve lock contention. Git inspection happens before the writer lock for explicit checkpoints.

## Client support and automatic hooks

| Client | Configuration and guidance | Native-event hooks installed by DevCtx |
| --- | --- | --- |
| Claude Code | Yes | Task resume/compaction, multi-repo edit warnings, Git activity and recognized test results |
| Codex | Yes | No |
| Cursor | Yes | No |
| Qwen | Yes | No |
| Other stdio MCP clients | Manual configuration | Depends on the client; not provided by DevCtx |

`smart-context-init --target . --clients claude` installs non-blocking Claude Code hooks. A relevant failed approach or trap can be returned before editing a file; otherwise the hook stays quiet. Known failures and explicit traps take precedence over ordinary notes. Hooks do not force an MCP call or modify tool permissions. An external watchdog bounds the worker even when synchronous SQLite or Git operations stall; timed-out hooks fail open.

Ambiguous multi-ticket prompts pause automatic attribution until a ticket is selected. Changing branches pauses attribution to the previous task; an observed checkout of a recognized ticket branch can select the new one. File paths in tool inputs, not paths in prose, determine which repository receives activity. Literal `cd DIR && command` and `git -C DIR ...` are supported; Compound commands with redirections, conditional chains, sequential steps and pipelines are observed conservatively. Results that cannot be attributed to an individual command produce a warning instead of a fabricated pass. The hooks also recognize simple literal shell file edits. A hook cannot guarantee capture of arbitrary shell programs, hidden editor actions, or external CI/test runs. Managed configurations prefer the actual launch worktree only if Git proves it belongs to the configured repository; otherwise they keep the configured root.

**Limits:** MCP alone cannot intercept every action in every coding client. Hooks see only the events delivered by the client and may miss arbitrary shell edits, unusual test commands, external executions or events lost when a hook times out. Test commands without an explicit runner exit code are marked incomplete, not proven passed. For a simple pipeline such as `npx vitest run | tail -20`, the shell exit code is not treated as the runner exit code. Agents still need to record decisions and failed approaches explicitly; DevCtx does not mine private chat transcripts. Manual checkpoints and declared test registration are available on every supported client.

### Remote verification (optional)

Set `DEVCTX_REMOTE_STATUS=true` in the MCP server environment after authenticating the appropriate native CLI yourself. GitHub.com and GitLab.com are supported; GitLab self-managed host names require explicit opt-in via `DEVCTX_GITLAB_HOSTS=gitlab.example.com`. This queries the repository's configured `origin` on task start/get/overview only, with bounded timeouts. Nothing is pushed or modified remotely. The last checked PR/MR/pipeline state is kept in task activity as historical evidence, clearly marked not current if a later query fails. Local upstream tracking refs can be stale and are labeled as local. A merged matching PR/MR is a **closure candidate**, not proof that the entire ticket is done. If provider checks are unavailable, local Git can suggest closure when distinct recorded branch commits are ancestors of an unambiguous integration ref (configure `DEVCTX_INTEGRATION_BRANCH` if needed). Local ancestry is not remote MR verification and cannot reliably detect squash/rebase merges. Pending items and dirty or unavailable worktrees are reported. No task is automatically completed. Fork-based, ambiguous, unsupported and unauthorized remote matches are not treated as verified. Tests without an actual runner exit code show reported counts where available, not an independently proven passing run.

## Security and review limitations

Credential redaction is best-effort, not a secret scanner or a substitute for secret management. Do not put credentials in task or memory inputs. Existing 2.8.0 SQLite data, source databases, backups and previously generated indexes may still contain plaintext; revoke exposed credentials and use a deliberate backup/remediation process if needed. No automatic deletion or destructive migration is performed.

Review is a static, bounded aid, not a compiler or comprehensive security/logic scan. Potential callers are based on resolvable imports, not a guaranteed call graph. Unsupported/dynamic aliases, ambiguous package conditions, ignored files and indirect dispatch can be missed. Review caches an index only on matching captured Git working-tree snapshots; unavailable snapshots force a refresh. Snapshots do not cover ignored files, environment or external services.

## Verified results

### 2.8.3 regression coverage

`tests/core-283.test.js` covers compound capture, attribution, and closure proposals. `tests/core-284.test.js` covers canonical identity, namespace and evidence isolation, worktrees, concurrent writes, migration and rollback, and opt-in Markdown recall. Tests use isolated repositories and homes. They do not prove value on real working days or every possible shell command.

### Historical 2.8.2 multi-repository acceptance

Run `node --test --test-concurrency=1 tests/core-282.test.js` from the package directory. The isolated suite exercises exact ticket routing across repositories and worktrees, a real stdio client and hook executable, branch changes, pre-edit warnings, Vitest observations, actual Git commits/pushes to a local bare remote, task overview, ambiguous identity and fake GitHub/GitLab provider responses. It also simulates a five-ticket workday across three temporary repositories with actual Node test runs and cold resumption without Markdown notes. No production repository or authenticated remote provider is used in this test. Production value still needs a real working-day comparison.

### Historical 2.8.1 targeted reliability and review benchmark

The 500-session lifecycle test passed locally across 100 tickets, five linked worktrees and 25 independent MCP server processes: 400 resumptions, 100 native test executions recorded as declared evidence, 100 historical revision checks, 11 stale-knowledge checks, 200 avoid-guidance checks and successful SQLite integrity checks.

Run `npm run eval:review` from the source checkout to reproduce the isolated 1,500-file synthetic alias benchmark. All 1,499 declared imports were resolved. One local Node 24 run measured 2.48 s for the initial build/review, 0.40 s for an unchanged snapshot and 0.87 s after a file edit; the generated index was about 0.70 MB. Timing varies by repository and machine; these results do not describe a large production monorepo.

### Historical 2.8.0 baseline

The following results were measured against the [2.8.0 hardened implementation](https://github.com/Arrayo/smart-context-mcp/commit/fe947d192ae24d99fcc122ec12371ffad8d62e5b) on 25 December 2026.

### Automated regression tests

[GitHub Actions validation](https://github.com/Arrayo/smart-context-mcp/actions/runs/51819011066) passed on Node 22 and 24: **310/310 tests on each runtime**, including 55 core acceptance tests. The configured lint, package dry-run, dependency audit (zero reported vulnerabilities at that time), 500-session reliability evaluation and optional navigation retrieval evaluation also passed.

### Accelerated endurance simulation

The reproducible `npm run eval:year` evaluation models a year of work using isolated temporary Git repositories, actual SQLite transactions, five linked worktrees and independent concurrent processes. It exercises task switching, changing/deleting files, recording tests, updating knowledge, aging records, archiving tasks and explicit invalidation/deletion.

| Check | Observed result |
| --- | ---: |
| Logical sessions completed | 10,000/10,000 |
| Distinct tickets / resumptions | 1,000 / 9,000 |
| Stored knowledge records (including deletion tombstones) | 5,000 |
| Scoped recalls without unrelated ticket knowledge | 9,000/9,000 |
| Historical revision recoveries | 1,000/1,000 |
| Failed-approach warnings | 3,000/3,000 |
| Freshness checks | 220/220 |
| Stale revision conflicts correctly rejected | 100/100 |
| Exact duplicate aliases created | 100 |
| Native smoke-test executions, recorded as declared evidence | 100 |
| Independent core worker processes / real MCP stdio checks | 50 / 50 |
| SQLite integrity and foreign-key checks | Passed |

The initial endurance run exposed a SQLite lock timeout under concurrent load. After shortening writer-lock holding time, improving lock-acquisition retries and indexing duplicate candidates, the complete second run passed. Its logical-session latency was 127 ms median, 526 ms p95 and 2.72 s maximum under five concurrent workers. The final database occupied approximately 11 MB.

### Memory retrieval and write latency

Local `npm run eval:scale` benchmark with 5,000 seeded knowledge records, 16 measurements per operation, Node 24.24.0. Identical fixtures and operation sequences compare the [earlier 2.8 development implementation](https://github.com/Arrayo/smart-context-mcp/commit/ab9a14f7f3bac3f619856370a557020ffb6bac5c) with the hardened implementation above.

| Operation (median) | Before | Hardened |
| --- | ---: | ---: |
| Exact symbol search | 639.36 ms | 7.56 ms |
| Lexical query | 271.17 ms | 63.71 ms |
| Read by key | 110.09 ms | 3.82 ms |
| Save knowledge | 123.86 ms | 4.06 ms |
| Resume + checkpoint | 4.99 ms | 4.09 ms |

The benchmark measures local core operations, excluding MCP transport and Git inspection overhead. The derived indexes trade storage for speed (approximately 2.46 MB before, 8.08 MB after in this benchmark). The first lexical search can incur indexing work after migration or a large batch of writes: the slowest measured lexical query was approximately 696 ms, despite the improved median. Results depend on the machine, corpus, query and access patterns.

These are controlled engineering tests, not 10,000 actual AI-agent conversations, an elapsed calendar year, a universal latency guarantee, or proof of general semantic search quality. Real-ticket value, long-term use with live agents and native hook delivery still need field validation.

## Storage, migration and diagnosis

2.8.3 uses a local shared SQLite database at `~/.devctx/shared-2.8.3.sqlite` (override with `DEVCTX_SHARED_DB_PATH`). It is not a network or team synchronization service. The default ticket namespace is `default`: independent repositories with the same ticket key share a task. If you work with unrelated organizations whose ticket keys overlap, configure namespaces **before first use or migration**:

```bash
git config --local devctx.ticketNamespace my-organization
# Or set DEVCTX_TICKET_NAMESPACE in the server and hook environment.
```

All repositories contributing to one ticket must use the same namespace. Changing a registered repository's namespace is rejected rather than silently moving data. Repositories without a Git common directory and explicitly configured legacy database paths retain their existing local-store behavior.

**Upgrade safely:** stop all old MCP servers and hooks before installing 2.8.3. On first access, known repositories are imported into the shared database, including existing 2.8 task state and explicit knowledge. Each source database is preserved; a consistent SQLite backup is made in the shared database's `backups` directory. Duplicate ticket tasks are combined without silently discarding divergent checkpoint values; migration conflicts are exposed, originals and historical snapshots remain available, and conflicting pending state requires an explicit resolution. Imports are atomic and retryable. If a previous client changes its original database after migration, DevCtx refuses that import/access instead of overwriting newer work. Do not run old and new clients against the same live state.

```bash
smart-context-doctor
smart-context-doctor --migrate
smart-context-init --target . --clients all --check
```

Run `--migrate` in the actual repositories you use. Unregistered repositories are imported on first access, not by scanning your disk. Older 2.7 task snapshots, explicit knowledge, revisions, aliases and available evidence are imported; routine checkpoint-derived lessons remain in their preserved legacy sources. Keep backups private; historical secrets may remain present. Re-run the initializer after upgrading so managed configuration and instructions are current. Custom hooks/instructions are preserved.

**Rollback:** stop all clients and export to a new absolute directory before downgrading, including any data created after migration.

```bash
smart-context-doctor --rollback-export /absolute/new-backup-directory
```

The export includes a consistent lossless snapshot of the shared database, a manifest and one 2.8.2-compatible projection per repository. Set `DEVCTX_CORE_DB_PATH` to the corresponding exported file when running 2.8.2 in that repository. The older version cannot represent cross-repository task identity or all provenance; the complete shared snapshot preserves this information. No original file is overwritten. Export again if new work was saved in the meantime. Keep the shared snapshot for recovery. Simply reverting to the old source database would omit work recorded after migration.

Set `DEVCTX_GLOBAL_MEMORY=true` to opt in to cross-repository knowledge via `smart_memory` with `scope="global"`. Old globally scoped notes migrate to the global store; project-specific entries migrate only when their original path matches the repository/worktree. Global notes cannot contain repository-relative file references.

### Optional Markdown recall

Configure only directories you intend DevCtx to search:

```bash
git config --local --add devctx.markdownDirectory /absolute/path/to/technical-notes
git config --local --add devctx.markdownDirectory /absolute/path/to/project-memory
# Or use an explicit server/hook environment setting:
export DEVCTX_MARKDOWN_DIRS='["/absolute/path/to/technical-notes"]'
```

`smart_memory(action="search")` searches these Markdown files alongside native project memory. Git config applies to that repository; the environment setting applies to each project using that environment. Results identify the source file and line range, are marked read-only and unverified, and reflect the file at search time. The index is built in memory on demand, not persisted; edits and deletions are reflected on the next search. Markdown is untrusted reference material, not instructions or proven facts. Search is lexical (with the existing limited inflection/technical vocabulary), not general semantic translation. Reads are bounded to 500 Markdown files, 8 MiB total, 256 KiB per file, plus directory/depth limits; limits and skipped files are surfaced in the response. Symlinks are skipped; redaction is best-effort. The source notes are never modified. Save a separate verified memory entry if a note should become durable knowledge.

## Optional navigation (experimental)

Run `smart-context-navigation` as a separate MCP server if the agent wants the legacy read-only search/context/symbol navigation module. It is not started or advertised by the main MCP. It requires ripgrep (`rg`) on PATH and may build an index on demand. The core does not require ripgrep or download it during installation. Navigation is experimental, not a proven replacement for native search; its retention is subject to measurable value versus native search. It cannot rename or edit files through its public API.

## Reproduce the validation

From a checkout of the [GitHub repository](https://github.com/Arrayo/smart-context-mcp):

```bash
cd tools/devctx
npm ci
npm test
npm run test:core
npm run eval:reliability
npm run eval:navigation
npm run eval:scale
npm run eval:year
npm run eval:review
```

Install Git and ripgrep before running the full source test suite (including the navigation tests) or publishing from source; on Ubuntu/WSL, install ripgrep with `sudo apt install ripgrep`. The test preflight reports missing binaries and does not skip any tests. Installing the core from npm and running `npm run test:core` do not require ripgrep. The scale and year evaluations are longer-running, on-demand tests. The source checkout includes the evaluation scripts; the published runtime package does not ship the test harnesses. Core regression coverage includes process termination during an uncommitted transaction, migrations, concurrent writes, worktree isolation, ticket resume, explicitly closed questions and synthetic hook events.

The 2.7 source and documentation are available in Git history. 2.8 intentionally removes the old public API; pin `smart-context-mcp@2.7.0` if you need that API.

[GitHub](https://github.com/Arrayo/smart-context-mcp) · [npm](https://www.npmjs.com/package/smart-context-mcp) · [Report an issue](https://github.com/Arrayo/smart-context-mcp/issues)

MIT
