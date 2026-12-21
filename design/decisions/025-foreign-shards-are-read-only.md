# 025 — Foreign shards are read-only; shared round files are kept and reported

**Status:** accepted (amended for SQLite — PR #174 R5.F1: marker-based adoption replaces claim-by-rename; see Amendment)

## Context
The compaction sweep and the index-rewriting migration scripts perform a read-modify-write over the index and, for some scripts, rename or delete round files. Applying that to a shard another host appends to would reintroduce the hazard decision 023 exists to remove. Round *files* are shared — a synced directory gives every host the same files — but the rows that reference them live in each host's own shard, so a file can be referenced from several shards at once. Issue #149 constraints D-005, D-006, D-007.

## Decision
- **A rewrite touches the host's own shard only.** While a legacy `index.csv` is still claimable, its rows are part of the rewrite — the write claims the legacy file by rename first (decision 024) so those rows land in the own shard instead of being stranded. Once the host owns a shard, a leftover legacy file stays a separate read artifact.
- **A round file that a foreign shard still references is kept in place**: not renamed (content-hash migration), not deleted (tool-id repair, duplicate prune). The row cannot be rewritten from this host, so renaming or deleting the file would leave the other host's rows dangling. The host that owns the rows performs the change when it runs the same script.
- **Every rewrite script reports the foreign shards** it found, with their row counts, in a one-line notice — the operator learns which rows still await the other host's run.
- **Outstanding foreign-shard work is recorded in `index.backlog.json`.** The backlog records one entry per script and foreign shard, including the shard name, row count, and referenced round files. It is advisory state: a failed backlog write does not fail the rewrite. The file is excluded from shard discovery so it is never read as an index shard.

## Consequences
- Foreign shards stay byte-identical across a rewrite by this host: the core multi-host safety property of the shard model.
- Migration is per-host. Running it on one host does not migrate another host's rows or round-file references; the operator must run it everywhere, and the report is the only signal that this is outstanding.
- Rows in a foreign shard keep their original model and timestamp until that host runs the rewrite, so the merged read mixes models and ages (decision 023).
- The outstanding backlog is durable until the host that owns a foreign shard runs the corresponding rewrite; the rewrite script's one-line notice remains transient reporting.
- A round file is removable only when no shard in the set references it — the orphan rule of decision 007, evaluated over the whole shard set instead of one file.

## Amendment (issue #158 — SQLite artifact; PR #174 R5.F1)

**Claim-by-rename is retired; adoption is marker-based.** A legacy
`index.csv` is no longer claimed by rename: it is adopted
import-on-first-write — the importer converts its rows into the host's own
artifact and records the conversion in the `import_marker` table in the
same transaction, renaming the CSV to `*.converted` after commit (decision
024 as amended, decision 033). A timed-out adoption loser fails and the
operation can be rerun; exactly-once holds via the in-transaction marker
re-check.

The accepted invariants are preserved:

- **A rewrite touches the host's own artifact only**; a foreign artifact is
  never rewritten. Read-only is now structural: foreign artifacts are
  ATTACHed with `?mode=ro` at query time (decision 033).
- **A shared round file a foreign artifact still references is kept in
  place** — not renamed, not deleted; the owning host performs the change.
- **Every rewrite reports the foreign artifacts** it found, with row counts.
- **Outstanding foreign work is recorded in `index.backlog.json`**, which
  stays excluded from artifact discovery.

