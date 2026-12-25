# Smart Context MCP 2.8 — DevCtx

**Persistent technical memory and ticket continuity for coding agents.** DevCtx stores what is not already in code or Git, and returns it when the agent needs it.

## Install

Requires Node.js 22.13+ (Node 24 recommended).

```bash
npm install -g smart-context-mcp@2.8.0
smart-context-init --target . --clients all
smart-context-server --version
```

The default MCP server exposes exactly three tools:

| Tool | Purpose |
| --- | --- |
| `smart_task` | Resume by ticket or branch, checkpoint, close a session, archive, record and inspect tests/activity |
| `smart_memory` | Search, list, get, save, replace, invalidate and explicitly delete durable knowledge |
| `smart_review` | Git diff review with changed symbols, potential callers/tests, heuristic findings and historical test evidence |

Use the agent's native shell, editor and test runner. No forced task calls, background code indexing or token-savings claims.

## Normal workflow

1. Say “Continue FRONT-1550” (or work on a named feature branch). A supported hook returns the status, next step, waiting-for, task branch (and current branch if different) and last test, explicitly marked when its snapshot is no longer current. A compact resume preview also includes recent decisions, failed attempts, pending questions and relevant traps; omitted items are counted. Otherwise the agent uses `smart_task(action="start", ticket="FRONT-1550", goal="...")`.
2. Save decisions, failed attempts, pending questions and blockers with `smart_task(action="save", taskId, expectedRevision, update)`. Fields omitted are preserved; an explicitly empty list clears it. Add explicitly curated reusable facts/failures using update.lessons (same fields as a memory save) to persist task and knowledge atomically.
3. Save durable technical knowledge separately with `smart_memory(action="save", key, text, evidence, outcome, files, symbols, tags)`. Use a stable key, attach `evidenceId` when appropriate, and tag known traps with `pitfall`.
4. Record externally run tests via `smart_task(action="record_test", taskId, test={command,exitCode,output})` if a hook did not capture them. External declarations are not independently observed tests.
5. On session close, checkpoint open items with `action="close"`; set `update.status="completed"` only when the ticket is actually resolved. `reset` and `archive` preserve the task, memory and evidence.

Shared/default branches require a ticket or explicit task ID. Prose similarity is never task identity. No implicit global active session; writes require the exact task ID and optimistic revision. `get`, `list`, `activity` and `evidence` expose details and pagination. Inspecting another task with `get` does not switch the automatic hook binding.

## Automatic hooks

`smart-context-init --target . --clients claude` installs non-blocking Claude Code hooks including task resume, edit warnings, file/commit observation and recognized native test results. The hook never forces an MCP call or changes tool permissions. An external watchdog bounds the worker even when synchronous SQLite or Git operations stall; timed-out hooks fail open. Ambiguous multi-ticket prompts pause automatic attribution until a ticket is selected. It receives only client-reported events. Test commands without an explicit exit code are marked incomplete, not proven passed. Changing branches pauses automatic attribution to the previous ticket until the new task is identified. Known failed approaches and explicit traps take precedence over newer ordinary notes.

Codex, Cursor and Qwen receive the MCP configuration and lightweight instructions; universal native-event interception is **not** possible through MCP alone. Managed configurations prefer the actual launch worktree only if Git proves it belongs to the configured repository; otherwise they keep the configured root. Other clients can use the standard MCP server with environment variable `DEVCTX_PROJECT_ROOT`. Manual checkpointing and test registration remain available. No automatic extraction of semantic decisions from private chat transcripts. The hook cannot guarantee capture of arbitrary shell edits, unusual test commands, external executions or events not delivered by the client.

`smart-context-init --target . --clients all --check` reports outdated managed files. Re-run after upgrading from 2.7; old managed hook commands are replaced without removing unrelated hooks. Review client files before committing.

## Storage and migration

One SQLite memory database per Git repository, stored under its **Git common directory** at `devctx/memory-2.8.sqlite`. Linked worktrees share it. Concurrent startup and checkpoints use bounded SQLite lock retries before the transaction begins (up to 30 seconds for ordinary calls, with a much shorter hook budget); stale revisions are rejected and writes are never replayed. Git checkpoint inspection happens before the writer lock for explicit checkpoints. Non-Git directories use `.devctx/memory-2.8.sqlite`. Keep the database local and private.

The first use imports existing 2.7 task snapshots, explicit knowledge, revisions, aliases and available test evidence from legacy state files in existing worktrees; sources are untouched. Routine checkpoint-derived lessons stay in the legacy database instead of being promoted as new durable facts. Conflicts preserve separate records, including colliding aliases. Older snapshots of the same legacy task remain explicitly accessible as archived records; ticket resume uses the latest snapshot. An unsuccessful migration rolls back atomically. The old database remains available for rollback; 2.7 and 2.8 do not synchronize their subsequent writes.

```bash
smart-context-doctor
smart-context-doctor --migrate
```

Set `DEVCTX_GLOBAL_MEMORY=true` to opt in to cross-repository knowledge via the same `smart_memory` tool with `scope="global"`. Old globally scoped notes migrate to the global store; project-specific entries migrate only when their original path matches the repository/worktree. Global notes never contain repository-relative file references. Review legacy import reports before removing any old source files.

Memory does not expire merely because it is old. Exact text duplicates alias to an existing key (case-sensitive technical content is preserved); aliases are searchable. Revisions are retained until an explicit deletion. Possible paraphrases and contradictions are flagged, not automatically merged. Search uses local lexical weighting, a limited bilingual technical vocabulary and exact file/symbol matching, not general semantic translation. When supplied, exact file/symbol context takes precedence over lexical matches; text search is the fallback when no relevant anchor matches. Derived SQLite indexes are populated from the authoritative memory records without rewriting their contents. The first lexical query after migration or a large batch of writes can take longer while changed records are indexed. All read paths flag possible contradictions consistently. A linked non-passing test cannot support a worked lesson; stale linked evidence downgrades a recommendation to recheck. File hashes detect changed evidence; unchanged files are not proof that a solution works today.

## Optional navigation (experimental)

Run `smart-context-navigation` as a separate MCP server if the agent needs the legacy read-only search/context/symbol navigation module. It is not started or advertised by the main MCP. It requires ripgrep (`rg`) on PATH and may build an index on demand. The core does not require ripgrep or download it during installation. Retention of this module is subject to measurable value versus native search. It cannot rename or edit files through its public API.

## Validation

```bash
npm ci
npm test
npm run test:core
npm run eval:reliability
npm run eval:navigation
# Optional, longer-running scale and endurance evaluations:
npm run eval:scale
npm run eval:year
```

Core tests use temporary repositories, linked worktrees, isolated databases and actual MCP stdio clients. They cover ticket resume, multilingual prompts with stable identity, reset, closing questions, one-datum writes, concurrency, migration, test evidence and synthetic hook events. The reliability evaluation simulates 100 tickets, 500 logical ticket sessions, 25 independent MCP servers and five worktrees, with real smoke-test executions, aged records and changed/deleted files. Regression tests also kill a process during an uncommitted transaction. The year evaluation models 1,000 tickets across 10,000 logical sessions, five linked worktrees and 5,000 knowledge records, including independent concurrent processes, real MCP stdio checks, simulated age, changes, revisions and explicit invalidation/deletion. The scale evaluation reports local operation latency and storage size at up to 5,000 seeded memories. These are reproducible synthetic evaluations, not a year of actual agent conversations. Real agent conversations and native hook delivery remain a separate acceptance step.

The 2.7 source and documentation are available in Git history. 2.8 intentionally removes the old public API; pin `smart-context-mcp@2.7.0` if you need it.

MIT
