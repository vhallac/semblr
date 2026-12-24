# Design decisions

One indexed line per decision. Newest at the top.

## Golden evaluation

- 031 — LLM judge for golden-label round selection — accepted
- 030 — Rare-anchor matching: token-run presence, trigger-word tokens, timestamp-only earlier filter — accepted (rarity measurement amended by PR #171 review round 2: phrase-level doc frequency)
- 029 — Corpus identity: snapshot hash on every eval run — accepted
- 028 — Golden uncertainty method: descriptive SE with a small-N floor — accepted
- 027 — Expanded golden tier: slim sampled corpus and separate local recipes — accepted

## Multi-host index layout

- 034 — BM25 keyword store as a per-host SQLite artifact (postings schema, not FTS5) — proposed (amended by #177 R2: rebuild-first recovery, insert-if-absent legacy import, in-transaction import/rebuild guards; R3: generation-checked recovery, source-error abort, wrong-schema recovery; R4: exact round coverage reconciliation, transactional candidate selection, 30 s busy timeout, explicit frozen-snapshot failure, current main/recovery documentation)
- 033 — SQLite per-host embedding-index artifact — accepted
- 026 — Per-host keyword indexes: BM25 and tool-index shards — accepted
- 025 — Foreign shards are read-only; shared round files are kept and reported — accepted (amended for SQLite, PR #174 R5.F1: marker-based adoption replaces claim-by-rename)
- 024 — Legacy index adoption by rename and shard discovery exclusions — accepted (amended by #158: import-on-first-write)
- 023 — Per-host index shards: own-shard writes, merged reads — accepted (amended for SQLite, PR #174 R5.F1: shards are index.<hostId>.sqlite artifacts)

## Context-provider contract

- 022 — Two-kind dependencies with render-time resolution — accepted
- 021 — Two-phase provider render with a frozen SectionsView — accepted
- 020 — Provider contract public surface: package-entry named exports — accepted
- 019 — Provider contract: registration validation and fail-by-omission in the base contract — accepted

## Context formatting

- 018 — Follow-up and checkpoint injection on all context paths — accepted
- 017 — Fenced-envelope fallback for prompt extraction — accepted
- 016 — Raw prompt recovery via exact prefix strip — accepted

## Performance and correctness invariants

- 032 — Injection scores each row in its own model's vector space — accepted
- 015 — Atomic file writes: tmp+rename — accepted (amended by #158: SQLite journal for the DB artifact)
- 014 — Hoist-once artifact loading — accepted (amended by #158: open-once DB handle)
- 013 — Context budget charging: charged == injected — accepted
- 012 — Depth cap in findMatchingBracket — accepted

## Round recovery and startup

- 011 — Startup embedding deferral — accepted
- 010 — Marker semantics: index rows are retrieval truth — accepted (amended for SQLite, PR #174 R5.F1: rows-are-truth over the SQLite store)
- 009 — Session-JSONL backfill — accepted
- 008 — Write-first + defensive-catch round persistence — accepted

## Index consistency and concurrency

- 007 — Orphan index entry preservation — accepted (amended by #158: R1.F1 forfeiture on discarded artifact)
- 006 — Label-guarded index appends for idempotency — accepted (amended for SQLite, PR #174 R5.F1: transactional upsert guard)
- 005 — Short-lock merge model for reindexing — accepted (amended for SQLite, PR #174 R5.F1: single-writer transaction contract)

## Embedding pipeline

- 004 — import-claude-code.ts exemption from shared derivation — accepted
- 003 — Prompt embedding convention — accepted
- 002 — Round file naming hash contract — accepted
- 001 — Prompt embedding input derivation — accepted