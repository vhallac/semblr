# 014 — Hoist-once artifact loading

**Status:** accepted (amended by issue #158 — hoist-once becomes open-once for the SQLite embedding-index artifact; amended by PR #177 R3.F6 — BM25 uses SQLite transactions)

## Context
`processRound` (the digest-all worker) reloaded whole-store artifacts for every round in the sweep: `findStaleContentMatches` (all round files), `loadBm25Index`/`writeBm25Index` (315 MB), `loadToolIndexedRoundFiles` (54 MB), `loadIndexedRoundFiles` + `loadRoundFilesWithDifferentModel` (496 MB CSV parsed twice). For an N-round sweep, this was ~5N full-store loads — O(n²). A full backfill of thousands of rounds was impractically slow (~20s/round).

## Decision
**Single load + in-memory dedup sets.** Store-wide file artifacts are loaded exactly once at sweep start; SQLite artifacts use their own open and transaction rules:

- `index.csv` is parsed once; three in-memory structures (dedup set, model-mismatch set, response-vector map) are derived from that single parse.
- The BM25 store is opened lazily on the first mutated round as the host's own `index.bm25.<hostId>.sqlite`; each upsert/delete commits in a short SQLite transaction, with no final whole-index rewrite.
- `staleMatchesByTarget` is built from a single `buildStaleContentMatchMap` pass before the worker loop.
- Per-round reloads are eliminated entirely.

The sets stay current through in-loop updates: on stale-file migration, on tool-index append, and on row write (append adds the file; replace clears the mismatch flag).

The O(n²) reload pattern is outlawed for any future code touching the sweep path.

## Consequences
- Sweep performance is O(n) for store-wide artifact access.
- The `fsImpl` seam (015) is needed to make reads observable for testing, since ESM namespace exports cannot be `vi.spyOn`-ed.
- In-memory set currency is maintained by in-loop updates; no re-parse needed.
- Cross-size equality tests confirm O(1) artifact loads (N=3 and N=6 produce identical read/write counts).

## Amendment (issue #158 and PR #177 R3.F6 — SQLite artifacts)

The load-once principle remains for file artifacts; per-round reloads are
outlawed, and derived sets stay current through in-loop updates. SQLite
artifacts use their own open and transaction rules:

- The vector store is no longer a CSV parse. The sweep opens the host's
  `index.<hostId>.sqlite` artifact once (`ensureOwnIndexArtifact` at sweep
  start, rows read through the artifact's own surfaces) and derives the
  dedup set, model-mismatch set, and response-vector map from that single
  load.
- The CSV lockfile protocol around each row write is retired for the DB
  artifact — SQLite's transactional journal serializes appends (decision 015
  amendment); the load-once structure of the sweep is unaffected.
- The tool-index artifact keeps its original load-once shape (file load,
  tmp+rename writes). The BM25 artifact uses the SQLite store and transaction
  rules in decision 034, not file rewrites or tmp+rename.

The O(n²) reload prohibition still applies to any future code touching the
sweep path, in either format.