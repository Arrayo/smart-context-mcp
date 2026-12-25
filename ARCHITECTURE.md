# 2.8 architecture

- Core MCP transport: three public tools, small start responses and explicit detail endpoints.
- Repository identity: Git common directory, not terminal directory or prompt similarity.
- Task state: ticket/feature branch/explicit ID; optimistic revisions; no shared active session pointer. Client hook bindings are separate and do not increment task revisions.
- Knowledge: explicit durable facts and failures, per-key revision history and exact duplicate aliases; global scope is opt-in. No age expiry.
- Verification: historical client observations and agent declarations, marked by provenance and snapshot freshness. No claims of verified execution from a supplied command alone.
- Persistence: SQLite transactions with WAL and bounded lock waiting. Legacy state is read and imported transactionally without modification. Original 2.7 data is retained.
- Hooks: optional client event adapters invoke the same core service, never force a checkpoint, never veto a native tool. Git events and file observations are attributed to the bound task, not all unrelated dirty files.
- Review: on-demand import-graph and diff heuristics; no background index on server startup.
- Navigation: opt-in separate read-only MCP. The compatibility cache uses its own path and not the 2.8 memory database.
