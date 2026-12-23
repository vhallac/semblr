# 007 — Orphan index entry preservation

**Status:** accepted (amended by issue #158 extension 3.a — R1.F1: orphan preservation does not survive a discarded artifact)

## Context
`replaceIndexEntriesForRoundFile` drops every existing row for a round file and writes a replacement list. If the replacement list omits a label suffix that exists in the current index (e.g., a `:summary` row that the reindex path does not reproduce), that information is silently lost. A crash between row append and marker write, or a session-scan path that doesn't derive `:summary`, would cause permanent data loss on the next reindex.

## Decision
**Never trade away information on replace.** Before dropping existing rows, identify any whose label suffix (`:prompt`, `:response`, `:round`, `:summary`, or bare) is not reproduced by the new entries. Those orphan rows are reported (`⚠️ Preserving non-reproduced index row: <label>`) and re-appended after the replacement.

The comparison is by **suffix**, not whole line — so legitimate replaces (old model's `:prompt` row dropped in favor of the new model's `:prompt` row) still work correctly.

The guard lives at the call site in `scripts/digest-all.ts`, not inside `lib/index-io.ts`, so `replaceIndexEntriesForRoundFile` keeps its exact "replace all rows for roundFile" contract for any other caller.

## Consequences
- A reindex never silently drops an index row it did not reproduce.
- Orphan `:summary` rows from session-scan rounds survive model-change reindexes.
- The guard is additive — it preserves, never blocks.
- The suffix comparison ensures model-change replacements are still effective (old row dropped, new row written).

## Amendment (issue #158, extension 3.a / R1.F1)

**Orphan preservation does not survive a discarded artifact.** The SQLite
migration added an absent/corrupt own-artifact recovery path: a corrupt store
is discarded outright (file plus `-wal`/`-shm`/`-journal` sidecars removed, no salvage,
no quarantine) and treated as empty, then rebuilt forward from the just-file
scan register (D-010). Orphan rows that are not reproducible from the scan
register are **forfeited** — there is no recovery source for them once the
artifact is discarded.

This is an accepted exception, not a gap: D-007's re-append mechanism operates
on rows inside an existing index and cannot apply to a discarded artifact. The
embedding index is not derivable from rounds, so a discarded store cannot be
reconstructed from its contents. The trade is deliberate — a corrupt artifact
must never be trusted or half-salvaged, and a quarantined copy of a multi-hundred-MB
corrupt file would be unbounded litter.

The preservation guarantee above still holds verbatim for every write path
that operates on an existing artifact (reindex replaces, maintenance rewrites,
label-guarded appends).