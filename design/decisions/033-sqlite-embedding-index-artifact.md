# 033 — SQLite per-host embedding-index artifact

**Status:** accepted

## Context

The vector index was a set of per-host append-only CSV shards
(`index.<hostId>`, decision 023/024): one headerless line per embedding,
whole-store CSV parse on load, tmp+rename rewrites for compaction. Issue
#158 (Story A) moved the store to per-host SQLite artifacts. Constraints
that shaped the design: the repo has zero native dependencies (no
`better-sqlite3` native build burden on NixOS); retrieval ranking must stay
exactly equivalent to the CSV-era in-memory scoring (golden-eval acceptance);
the row format is architect's choice per issue Q1 — only this repo consumes
it, so it is not a contract.

## Decision

**One SQLite artifact per host — `index.<hostId>.sqlite` in the rounds
directory.** Ownership, discovery, and foreign read-only semantics inherit
the shard model (023/024/025 as amended); the artifact format is new:

- **Binding:** `node:sqlite` (Node >= 22.5, built in) with the `sqlite-vec`
  npm package loaded as an extension. Load recipe:
  `new DatabaseSync(path, { allowExtension: true })` +
  `import {load} from 'sqlite-vec'; load(db)` — sqlite-vec has named exports
  only, and extension loading requires `allowExtension: true`.
- **Schema** (both tables, `CREATE TABLE IF NOT EXISTS`):

  ```sql
  CREATE TABLE index_rows (
      file_path TEXT NOT NULL,          -- '<roundFile>.json:<label>'
      label TEXT NOT NULL DEFAULT '',   -- prompt | response | round | summary | ''
      model TEXT NOT NULL DEFAULT '',   -- '' = fallback (current configured) model
      vector TEXT NOT NULL,             -- JSON array text
      embedding_input_hash TEXT,
      PRIMARY KEY (file_path, label, model)
  );
  CREATE TABLE import_marker (          -- legacy CSV import, exactly once
      id INTEGER PRIMARY KEY CHECK (id = 1),
      imported_at TEXT NOT NULL,
      legacy_name TEXT
  );
  ```

  The primary key is the label-guarded append guard (D-006): a re-append of
  the same label/model upserts, never duplicates. The model is part of the
  key on purpose — rows of different models are not duplicates (D-032).
- **Vectors are JSON text**, the same serialization as the CSV vector
  column; a comma-count dimension guard plus `vector <> '[]'` replaces the
  CSV path's dimension-mismatch skip.
- **Retrieval pushes down into SQL** (filter-then-rank, A-3): foreign
  artifacts are ATTACHed read-only (`?mode=ro` — D-025 by construction), one
  `UNION ALL` query per model applies the model/dimension filters, the
  read-time dedupe (merge-key window, first artifact in sorted order wins),
  `vec_distance_cosine` ranking, and `LIMIT` in SQL; only top-k rows per
  model cross into JS. A vec0 KNN index is deliberately **not** used:
  filter-after-KNN would change candidate semantics. The round-level
  retrieval surface groups by round file in SQL (`GROUP BY` with best
  similarity per file, `LIMIT` counting distinct rounds).
- **Legacy CSV adoption is import-on-first-write** (024 amendment): the
  importer is the sole surviving CSV-format parser; conversion is exactly
  once via the `import_marker` in the same transaction; the CSV is renamed
  to `*.converted` after commit.
- **Durability is the database's** (015 amendment): transactions replace
  tmp+rename and the CSV lockfile for this artifact; `-wal`/`-shm`/`-journal`
  sidecars are excluded from discovery and removed on discard.
- **Recovery:** absent/corrupt own artifact (unreadable file, or no
  `index_rows` table) is discarded and rebuilt forward from the just-file
  scan register (D-010); orphan rows not reproducible from the register are
  forfeited (007 amendment / R1.F1).
- **Recovery concurrency** (PR-174 F7): the discard is a check-then-act on
  shared state, so all three discard sites (the write path's corrupt-tolerant
  open, the first-write importer, and the recovery surface) serialize it on
  the shared index-writer lockfile `<artifact>.lock` and **re-check artifact
  health under the lock**: a recovery process whose health check raced a
  concurrent rebuild discovers the fresh store and discards nothing. A lock
  that cannot be acquired fails the operation loudly (no unsynchronized
  discard). `BEGIN IMMEDIATE` on the artifact itself is deliberately **not**
  the serialization primitive: a genuinely corrupt file (garbage bytes) is
  not a database, so `BEGIN IMMEDIATE` on it fails with SQLITE_NOTADB and
  cannot serialize the discard; `BEGIN IMMEDIATE` remains the discipline of
  the recreate/import transactions that follow a discard. Mutual exclusion
  with an in-flight append holds because a healthy artifact — the only state
  a live append can leave — passes the under-lock health re-check.

## Consequences

- **Measured equivalence:** golden-eval over the frozen expanded-tier
  corpus (300 similarity queries) produces a zero per-query selection diff
  between the CSV-era baseline and the SQLite store (metrics identical to
  the digit: hit@5 0.81, recall@5 0.4871, MRR 0.3435).
- **Measured heap bound** on the real store (18,345 rows / 11,545 rounds,
  585 MB artifact, host cowork), in the two measurement regimes of the PR
  #174 acceptance measurements:
  - **Offline-script full-row regime:** offline script surfaces that
    materialize the full row set measure a merged store load of ~850 MB heap
    / ~1.05 GB RSS (~2.7 s); the BM25 lexical index — not the vector store —
    dominates the process footprint (~3–4 GB resident); the vector store
    alone stays near ~1 GB heap. Full-row merged-store materialization remains
    on these offline script surfaces by design; the startup pending scan uses
    the metadata-only read described below.
  - **Production aggregate regime:** every production aggregate surface —
    distinct models (`distinctIndexModelsSqlite`), the LIMIT 1 emptiness
    probe (`indexStoreHasRowsSqlite`), the round count
    (`countIndexedRoundsSqlite`), and scoped `search_interactions` probes —
    stays under ~2.5 MB heap and <80 ms. Call-site surfaces in
    `src/semblr.ts`: the startup status path (metadata-only pending-scan
    entries reused when fresh, otherwise COUNT (DISTINCT round) aggregate for
    the status line and session-start status) and the
    retrieval paths — prompt-time model/emptiness assembly, and the
    `search_interactions` handler's scoped probes over the push-down
    `queryIndexSqliteRounds` surface. The startup pending scan selects only
    `file_path` and `model` across the sorted read-only artifact set, without
    reading or parsing vector payloads; fresh metadata is reused for status
    counts. Production paths do not materialize the merged store. The inline
    own-shard label guard selects only `file_path` and `model` for the pending
    rounds' exact `:prompt`, `:response`, and `:summary` candidates and
    current/legacy models; it fetches neither unrelated rows nor vector
    payloads. Offline script consumers may still materialize full merged rows,
    but those full-row paths are deferred individually under the R9 scope
    amendment.
- One writer per artifact plus concurrent readers, serialized by SQLite;
  the short-lock merge model (D-005) survives as API-boundary semantics,
  not as a lockfile.
- The row format stays an internal detail: only this repo reads the
  artifact, and the scoring/ranking semantics (`IndexEntry`, hybrid blend)
  are untouched.
- Cost of the move: the general CSV reader is gone (A-2), so an unconverted
  legacy corpus is invisible to reads until its first write converts it
  (024 amendment).

## Amendment (PR #174 R9)

The published scope amendment is [issue #158 comment 7971932235](https://github.com/vhallac/semblr/issues/158#issuecomment-7971932235)
and [PR #174 comment 7971933889](https://github.com/vhallac/semblr/pull/174#issuecomment-7971933889).
R9.F1 temporarily accepts the merged pending scan's metadata heap; offline,
eval, import, and maintenance full-row paths are deferred for individual later
treatment, while legacy adoption and BM25 remain out of scope. R9.F2 makes the
inline own-artifact label guard metadata-only, removing the resolved inline
full-row exception described above.

## Temporary amendment (Issue #181 — dual-format expansion)

For Issue #181, an own SQLite artifact may additionally have a nullable
`vector_blob BLOB` column. The original JSON `vector` remains stored for
compatibility and rollback. The #181 JSON-authoritative read rule was a
temporary compatibility stage and is superseded for expanded artifacts by the
#182 amendment below.

- **Expanded own artifacts dual-write.** Append/upsert, wholesale rewrite,
  legacy adoption, and recovery rebuild write the original JSON and derived
  little-endian float32 BLOB together in the existing transaction. Unexpanded
  artifacts remain JSON-only and are never implicitly altered by reads or
  writes.
- **Migration is rehearsal-first.** `just migrate` defaults to a consistent
  derivative, including committed WAL rows, followed by expansion and
  retention/dimension/metadata/empty/malformed/retrieval verification. Live
  apply requires a separate exact `--apply --approve <own-artifact>` approval;
  a rehearsal or PR merge is not approval.
- **Foreign artifacts stay read-only.** Another host's artifact is never
  rewritten; owner/row-count reporting and advisory backlog behavior remain
  unchanged, and only the owner can approve its expansion.
- **Derived values can be resynchronized.** Missing or stale BLOBs are rebuilt
  from current JSON through approved migration. Current values are untouched,
  an already-current run is a byte-identical no-op, and malformed or failed
  expansion rolls back without changing the source.

## Amendment (Issue #182 — derived-authoritative reads with original dual-write)

For expanded own artifacts, required row-ranked, round-ranked, ranking,
filtering, merged full-row, eval, and maintenance reads use the derived
little-endian float32 `vector_blob` as the authoritative vector. Legacy
JSON-only artifacts continue to decode the original JSON `vector`; there is
no implicit schema expansion. The original JSON `vector` is retained and
written transactionally with the derived BLOB on every own append/upsert,
rewrite, adoption, and recovery path, preserving rollback media.

- **Required derived values fail closed.** Missing or malformed derived
  values fail the required read without JSON fallback; empty derived values
  remain skipped. Cutover verification and preflight reject missing, stale,
  or malformed values and block deployment.
- **Mixed deployments preserve read rules.** Expanded and legacy artifacts
  can be read together with the existing model fallback, filters, dedupe,
  grouping, limits, tie-breaks, metadata, hashes, and markers.
- **Rehearsal and rollback remain derivative-only.** `just migrate`
  defaults to WAL-inclusive consistent derivatives. `--preflight` requires
  explicit per-host `--attestation` evidence; `--rollback` rehearses JSON-only
  rollback on a derivative and cannot be combined with live apply. Failed
  verification discards the derivative and blocks cutover.
- **Live apply remains separately approved.** A passed rehearsal, preflight,
  acceptance report, PR, or merge does not approve live apply or production
  cutover. Exact `--apply --approve <own-artifact>` approval remains required;
  JSON removal and Issue #183 are not approved.

The offline `issue-182-parity-v1` acceptance evidence and the claim blocks
recorded in `docs/issue-182-claim-coverage.md` are the verification account;
they are not live deployment approval. Decision 035 records the compatible
expansion and cutover boundary.
