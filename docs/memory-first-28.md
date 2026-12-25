# 2.8 acceptance evidence and limitations

The 2.7 audit identified state loss, cross-window writes, worktree isolation, stale questions, low-value checkpoint filtering, silent truncation, duplicate global notes and false confidence in test evidence. The 2.8 core tests reproduce these cases without real customer data.

The test suite includes new isolated stdio, migration and hook-contract tests. Tests whose targets were removed (shell, editor, old sessions, old forced hooks, runner orchestration and estimated token metrics) are retired; their 2.7 sources remain in Git history. Existing relevant review, parser, retrieval, path safety and SQLite cache tests remain.

Task identity is never guessed from textual similarity. A foreign-language prompt must identify the same ticket or feature branch. File/symbol recall and bounded bilingual lexical aliases help knowledge retrieval; general cross-language semantic retrieval remains unproven.

A client event can report only what that client provides. The automatic event adapter is tested using representative Claude Code hook JSON; a live installation of Claude Code, Codex, Cursor and OpenCode is not available in the automated CI. An MCP server cannot observe another client’s native operations without an integration. The independent field gate is five real tickets: log each useful recall unavailable or difficult to obtain from Git/plain notes, and confirm the agent can resume after moving a copy of the old ticket notes aside. Do not delete the original notes.

Older documentation in docs/ describes previous releases and is historical; the root README and tools/devctx/README.md define the supported 2.8 interface.

## Optional-module comparison

Local Node 24, 26 tasks from the existing synthetic retrieval corpus: literal ripgrep sorted by path found the expected file first in 19/26 and in the first five in 25/26; navigation found it first in 23/26 and in the first five in 26/26. Mean warm query latency was 20 ms vs 70 ms (index build 138 ms). Reproduce with `node evals/navigation-vs-grep.js`. This small comparison justifies retaining the read-only module separately, not loading it by default. It does not establish a real-agent productivity win.
