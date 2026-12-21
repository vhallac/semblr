# 024 — Legacy index adoption by rename and shard discovery exclusions

**Status:** accepted (amended by issue #158 — rename adoption is replaced by import-on-first-write into the SQLite artifact; discovery exclusions cover both formats. Amended by 034 — legacy BM25 JSON adoption is an import-once content migration into `index.bm25.<hostId>.sqlite`, not a rename)

## Context
Every existing store holds one headerless `index.csv`. The shard model (decision 023) has to absorb those rows without re-embedding them and without changing the file format. Issue #149 asked how a legacy index is adopted (Q1 — option b: adopt by rename) and whether a shard carries a header of its own (Q2 — option 3: no header).

## Decision
**Discovery.** An entry of the rounds directory is an index shard if and only if its name starts with `index.` and it is not an excluded artifact. Excluded: `index.bm25.json` (the BM25 keyword index), `index-tools.fulltext.csv` (the tool-call fulltext index), the foreign-shard backlog (`index.backlog.json`), migration backups (`index.*.bak*` in every naming variant the scripts write), lockfiles (`index.*.lock`), and atomic-write temps (`index.*.tmp.*`). The legacy `index.csv` counts as a shard until it is adopted.

**Adoption.** On the first write by a host that has no shard of its own, a legacy `index.csv` in the shard root is renamed to `index.<hostId>` — an atomic same-directory rename (decision 015). The renamed rows become that host's own shard rows: no row is rewritten and no round is re-embedded.

**Guard against clobbering.** A host that already owns a shard leaves a legacy `index.csv` untouched: POSIX rename overwrites, so renaming would clobber the host's own shard. The legacy file stays part of the read shard set until a host without a shard claims it.

**Lost race.** If another host claimed the legacy file between the existence check and the rename, the rename failure is swallowed and the host proceeds with its own shard.

## Consequences
- No format migration: adoption is a rename, and the shard format *is* the legacy format. A reader upgrade needs no conversion step.
- No reader gap: the legacy rows stay visible until the rename, and the rename itself never loses a row (unlike copy-then-delete).
- The claim is not coordinated across hosts. The first writing host wins; a host that loses starts with an empty shard of its own and re-embeds its rounds. Accepted for now (issue #149 non-goal, first-time adoption race).
- The exclusion rule is a naming contract, not a type marker — every artifact that shares the `index.` prefix must be excluded explicitly, and a new sibling artifact that is not listed is read as a shard. That failure mode was real: the migration backup naming `index.csv.bak-<ts>` was discovered as a shard until the rule was widened to `index.*.bak*`.

## Amendment (issue #158 — import-on-first-write)

The vector index migrated from CSV shards to per-host SQLite artifacts
(`index.<hostId>.sqlite`). Rename adoption is replaced by **import-on-first-write**:

- **Import, not rename.** On the first write by a host that has no SQLite
  artifact of its own, the legacy CSV (`index.csv`, or the CSV-format
  `index.<hostId>` shard) is imported row-for-row into the new artifact —
  exactly once, race-safe. An `import_marker` row inside the artifact records
  completion in the **same transaction** as the imported rows, so a crash
  mid-import rolls back both: the import is retried, never half-applied nor
  skipped forever. Two processes that both see no artifact serialize on
  `BEGIN IMMEDIATE`; the loser re-checks the marker inside its write
  transaction and skips the import. The skip is bounded by the loser's busy
  timeout (30 s by default): if the winner commits within it the loser skips
  and proceeds; beyond it the loser's wait expires and its write fails with
  SQLITE_BUSY after stalling — still exactly once (the timed-out loser never
  imported), and the operation can be rerun: a later adoption call imports
  when the winner has not committed, or skips when it has (PR-174 R4.F5).
- **The conversion rename replaces the adoption rename.** After a successful
  conversion the legacy CSV is renamed out of the read path
  (`index.csv` → `index.csv.converted`; an own CSV shard → `<hostId>.converted`).
  The rename is non-fatal: losing the race only leaves a stale CSV beside a
  committed import. The CSV stays byte-identical until the import is durable.
- **SQLite wins for marked artifacts.** Once the host's SQLite artifact exists
  and carries the `import_marker` row, the write path never looks at any CSV
  file again for that host, and the renamed CSV is out of the read path.
  (Amended by PR-174 R2.F1 — originally "SQLite wins unconditionally": a
  health-only early return stranded the legacy corpus when a bare artifact
  was written by a path that skipped adoption. A healthy but unmarked
  artifact now falls through to the exactly-once import, so it is recovered
  on the next adoption call.) The D-024 guard against clobbering a
  host's own files carries over: an own CSV shard is never imported by
  another host, and `index.csv` is importable by any host without an own CSV
  shard whose own SQLite artifact is absent or bare — a healthy AND marked
  artifact blocks the import (as amended above).
- **Discovery exclusions cover both formats.** SQLite artifacts, their
  `-wal`/`-shm` sidecars, their extensionless rollback-journal sidecars
  (`-journal`), backups, lockfiles, and atomic-write temps are never
  classified as legacy CSV shards, and vice versa. The exclusion list grew
  accordingly (the naming-contract caveat above applies to the SQLite
  siblings as well).
- **Migration-window visibility trade.** The general CSV reader is retired
  (assumption A-2 of the plan): the importer is the sole surviving
  CSV-format parser. Steady-state reads see SQLite artifacts only, so a
  legacy CSV that no host has converted yet is invisible to reads until its
  owning host's first write converts it. A corpus with only legacy shards
  presents an empty index, not an error.

The consequences above that depended on the rename mechanism ("no format
migration", "no reader gap") are superseded: the conversion **is** a format
migration, and the reader gap during the migration window is the accepted
cost (an unconverted corpus is converted by its first write; nothing is lost
— the CSV stays byte-identical until the import commits). The ownership
model (own-shard writes, merged reads, foreign read-only) is unchanged.
