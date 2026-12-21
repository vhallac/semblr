# 034 — BM25 keyword store as a per-host SQLite artifact

**Status:** proposed

## Context

Decision 026 made the BM25 keyword index a per-host JSON artifact
(`index.bm25.<hostId>.json`): a whole-store JSON parse on load, tmp+rename
rewrites, and a shared `index.bm25.json` adopted by rename. Issue #159
(Story B of epic #157) moves the keyword index onto the sibling per-host
SQLite artifact `index.bm25.<hostId>.sqlite` (shape fixed at review R1.F4),
consuming Story A's landed `node:sqlite` plumbing (decision 033).
Constraints that shaped the design: the non-goals of #159 freeze the
tokenizer (`tokenizeBm25`) and the scoring formula (k1 = 1.2, b = 0.75),
golden-eval equivalence with the legacy JSON path is the acceptance anchor
on the real ~412 MB corpus, and resident memory must be bounded by query
size — the corpus JSON is never parsed at query time (D-010: round files
are truth, the index is a derived cache).

## Decision

**One SQLite artifact per host — `index.bm25.<hostId>.sqlite` in the rounds
directory**, with:

- **Postings schema, not FTS5 (D-a).** `docs` (file_name + length),
  `postings` (term, doc_id, tf), `meta` (import marker). FTS5's tokenizer
  and `bm25()` would change the frozen scoring semantics; the store keeps
  a term → doc → tf postings table and evaluates the exact Okapi formula
  pushed down to SQL, so only positive-scoring (doc, score) rows enter the
  heap. Alternative rejected: FTS5 — cannot satisfy "same results as the
  legacy JSON index".
- **Import-once content migration, no rename (D-c, amending 024 for this
  artifact).** On the host's first write, whichever legacy JSON exists
  (`index.bm25.<hostId>.json` first, else the shared `index.bm25.json`) is
  parsed once and inserted verbatim, guarded by a `meta` marker row —
  race-safe (the loser swallows a lost race), and no code path parses the
  JSON again. The importer retains the sole legacy JSON parser; the
  runtime JSON reader/writer surface is deleted (D-e, mirroring Story A's
  importer-is-the-sole-parser rule).
- **On-disk legacy JSON stays (D-b).** Only code paths are deleted;
  removing the on-disk legacy artifacts is a destructive operator action
  outside the migration.
- **SQLite journal transactions replace tmp+rename (D-015 invariant
  transfers).** Every write is one short transaction; a crash mid-write
  leaves the previous committed state intact.
- **Rebuild-from-rounds recovery.** BM25 is derivable from the round
  files, so an absent, empty, or corrupt artifact is discarded
  (lock-serialized, Story A's guard) and rebuilt whole-set in one
  transaction. A foreign artifact is never opened through the write
  surface (D-025) — `Bm25Store` is own-artifact by construction.

## Consequences

Query memory is bounded by query result size; the ~463 MiB legacy JSON on
disk is inert (discovered, never consumed). Ranking equivalence with the
legacy path is protected by the differential-equivalence tests (frozen
formula and tokenizer, score-identical to 1e-10). The tool-call fulltext
index is unaffected and keeps its CSV form. Legacy JSON files accumulate
on disk as inert leftovers until an explicit operator cleanup. The plan's
superseded D-d contingency (Story B planned standalone-capable) is moot —
Story B stacks on PR 174 (decision 033 plumbing).

## Enforced by

- invariant | frozen scoring/tokenizer equivalence (<lib/bm25-store.test.ts — differential vs scoreBm25Query>) | golden (score-map differential over the frozen snapshot, unit-006 acceptance evidence)
- invariant | import-once marker, never re-parsed (<lib/bm25-store-migration.test.ts>)
- invariant | heap growth bounded across corpus sizes (<lib/bm25-store.test.ts — SC-2 probe under --expose-gc>)
- invariant | own-artifact-only writes (<lib/multi-host-keyword-integration.test.ts>)