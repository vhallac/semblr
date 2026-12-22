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
  (lock-serialized, Story A's guard) and rebuilt from rounds through
  short transactions. Recovery scans outside the write transaction and
  uses generation-check-and-retry/rescan-merge so concurrent writer rows
  survive while historical rows are restored. A foreign artifact is never
  opened through the write surface (D-025) — `Bm25Store` is own-artifact
  by construction.

## Consequences

Query memory is bounded by query result size; the ~463 MiB legacy JSON on
disk is inert (discovered, never consumed). Ranking equivalence with the
legacy path is protected by the differential-equivalence tests (frozen
formula and tokenizer, score-identical to 1e-10). The tool-call fulltext
index is unaffected and keeps its CSV form. Legacy JSON files accumulate
on disk as inert leftovers until an explicit operator cleanup. The plan's
superseded D-d contingency (Story B planned standalone-capable) is moot —
Story B stacks on PR 174 (decision 033 plumbing).

## Amendments (PR #177 review round 2 — proposed)

- **Recovery precedence (R2.F1).** On the write path, an absent, empty, or
corrupt artifact is rebuilt from the round files BEFORE the incremental
upsert; the rebuild wins, and the legacy import on that recovery path runs
insert-if-absent — it fills only filenames with no round-derived row. A
healthy, non-empty artifact skips the rebuild entirely. (Amends the recovery
bullet above: the rebuild is not only a read-path behavior.)
- **Import-once critical section (R2.F2).** The import marker re-check, the
legacy JSON read/parse, candidate selection, row inserts, and the marker
commit all run inside ONE write transaction — the parse-before-transaction
window is removed, so a blocked-while-locked attempt parses the source zero
times. A host with no legacy JSON commits the marker anyway (empty candidate
set marked done), so a late-appearing legacy JSON is never imported
afterwards. A vanished source or lock contention still aborts with nothing
committed.
- **Legacy import is insert-if-absent (R2.F4, amends D-c).** The imported
legacy rows are no longer inserted "verbatim" over existing content: a
legacy row whose filename already carries a round-derived row is skipped,
because the read-path rebuild persists to the artifact and round-derived
rows are always fresher than legacy content. On a plain first write the
store is empty, so every legacy row is admitted there — behavior on that
path is unchanged.
- **Ordered empty-store rebuild (R2.F5, superseded by R3.F1).** The previous
in-transaction emptiness re-check skipped the historical rebuild when a
concurrent writer made the store nonempty. R3.F1 replaces that skip with
generation-check-and-retry/rescan-merge while retaining the short-transaction
shape and the round-file scan outside the write transaction.

## Amendments (PR #177 review round 3 — proposed)

- **Wrong-schema recovery (R3.F3).** BM25 artifact health requires the complete schema: `docs(id, file_name, length)`, `postings(doc_id, term, tf)`, and `meta(key, value)`. A readable SQLite artifact with an incompatible or incomplete schema is discarded under the same recovery guard as a corrupt artifact and rebuilt from round files; the under-lock health re-check uses the BM25 predicate.
- **Generation-checked recovery merge (R3.F1).** Each recovery attempt captures SQLite
`PRAGMA data_version` before scanning round files outside the write transaction.
The short merge transaction re-checks the generation: a concurrent commit causes
a fresh scan and retry, while a stable generation replaces an empty store or
merges scanned round rows into the latest non-empty store. Thus both historical
and concurrent writer documents survive. After one retry, repeated generation
changes fail fast with a re-run error rather than holding a long lock.

- **Vanished or unreadable legacy source aborts (R3.F2).** An existing legacy
JSON source that vanishes or cannot be read before parsing aborts the import
with no rows or marker committed, so a later write retries. Invalid JSON
remains an accepted empty import whose marker commits; it is not retried.

## Enforced by

- invariant | frozen scoring/tokenizer equivalence (<lib/bm25-store.test.ts — differential vs scoreBm25Query>) | golden (score-map differential over the frozen snapshot, unit-006 acceptance evidence)
- invariant | import-once marker, never re-parsed (<lib/bm25-store-migration.test.ts>)
- invariant | heap growth bounded across corpus sizes (<lib/bm25-store.test.ts — SC-2 probe under --expose-gc>)
- invariant | own-artifact-only writes (<lib/multi-host-keyword-integration.test.ts>)
- invariant | wrong-schema artifact recovery (<lib/bm25-store.test.ts — R3.F3 read/write opener tests>)
- invariant | concurrent recovery preserves history and writer (<lib/bm25-store.test.ts — SC-1 read/write opener tests>)