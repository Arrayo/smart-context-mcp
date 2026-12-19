# Adaptive Context Quality — audit and first implementation

Base: v1.21.0, commit `1ade0e74b95cf23dff5a5743fd36d63109602182`.
Audit date: 2026-12-19. This is a focused static and functional review of the
retrieval, turn orchestration, caching, packaging and evaluation pipeline, not
a comprehensive security audit of the full repository.

## Phase 1 — implemented

- Correct `smart_turn` instructions to use the actual `prompt` parameter;
  route blocked operations to the existing `smart_doctor` tool. Refresh
  recommendations use valid `smart_read_batch` / `smart_read` arguments.
  Map refactor/review workflow intents to valid retrieval intents.
- Infer common Spanish requests in retrieval and turn guidance; keep the
  existing explicit intent override. Search known literal markers in needle
  mode automatically instead of requiring a user command.
- Key the in-process read cache by content hash and selector, preventing
  outline ranges from contaminating each other or same-mtime edits from
  reusing stale content. Stop exhausted shared content budgets; respect
  tiny budgets instead of returning an over-budget truncation marker.
- Restore internal read metrics for accepted context content; keep public
  read result payloads compact. Bound the first context item too.
- Add a package-name executable alias so bare `npx smart-context-mcp` can
  resolve the server without an ambiguous set of binary names; retain all
  existing CLI names.
- Repair evaluation metrics: count serialized tool responses, count all
  follow-up reads, distinguish fixed-denominator precision@k from recall,
  include errored context scenarios in the denominator, weight means by
  sample count, and prevent comparing reports using incompatible metrics.
  Metric version 2 is intentionally not comparable to old values.
- Correct security and API docs to acknowledge explicit source edits and
  the absence of OS-level sandboxing of allowed project scripts.

## Verification to date

Run on Node 24, using npm ci from the original lockfile.

- 15 targeted cache, literal, budget, KPI and new tests passed.
- 34 targeted routing, continuity and new tests passed.
- 269 robustness tests passed after fixing a boolean regression found by
  the initial run. Test groups overlap; do not sum them as unique tests.
- Existing orchestration release gate: all 11 scenarios passed; all thresholds passed.
- Package dry run: server entry exists, package manifests have matching aliases.
- Corrected evaluator run on two separate worktrees, 18 repository-self tasks
  plus 10 realworld scenarios: both show precision@5 0.167, recall 0.833
  and zero observed context reruns. This is a sparse labeled corpus, not
  verified end-to-end coding success.
- Serialized response estimates for short tasks: reference 5123.294,
  candidate 5159.882 tokens; long: reference 3442.636, candidate 3445.091.
  No token-reduction claim for this phase. These self-evaluations index
  their respective code versions and have small samples, so use a fixed
  external corpus for subsequent comparisons. Runtime and tokenizer
  estimates are not equivalent to provider billing.
- Fixed fixture corpus, 26 tasks using metric version 2: both reference and
  candidate passed 25/26, precision@5 0.208, recall 0.962 and average 1277
  serialized-response tokens. One-run mean latency was 399 ms vs 376 ms;
  this is not sufficient evidence for a latency claim.
- Full candidate suite must finish and multi-Node CI must pass before release.

## Remaining work, ordered by evidence

1. **Evaluation gate**: fixed external JS/TS and Python/Go/C# projects,
   realistic prompts in multiple languages, baseline vs native vs MCP,
   paired task correctness (tests), token overhead and p50/p95. Make
   failed scenarios explicit; add a CI gate for retrieval and quality.
2. **Adaptive semantic retrieval**: use exact symbol evidence, task type,
   ambiguity and language coverage to decide when expansion is useful.
   Keep the existing default until a fixed corpus confirms quality/latency
   gains. Compare explicit semantic vs existing graph retrieval first.
3. **Context continuity**: determine session/branch/worktree identity;
   integrity-check content snapshots; support differential delivery only
   when a client confirms the prior context is still available. Avoid
   destructive automatic eviction or stale context after compaction.
4. **Validation and architecture**: coordinate existing smart_review,
   smart_code, smart_test and smart_context with actual project commands;
   infer conventions from repository evidence, not mandatory layers.
5. **Security**: comprehensive direct path/symlink containment, command
   argument audit (allowlisted executables can still expose paths or
   run project code), output redaction, state isolation, safe mutation
   previews and transactional rename. Do not equate an executable
   allowlist with a sandbox.
6. **Adoption and surface**: compare client-specific automatic hooks,
   tool descriptions and overhead before consolidating the 22 tools.
   No required slash commands or new configuration for existing users.

No additional runtime dependency, network service, tool or persisted
schema was added in phase 1.
