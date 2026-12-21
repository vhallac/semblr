# 006 — Label-guarded index appends for idempotency

**Status:** accepted (amended for SQLite — PR #174 R5.F1: transactional upsert guard replaces the append-then-check protocol; see Amendment)

## Context
Index rows carry a `fileName:label` composite key (e.g., `abc123.json:prompt`). When a round is re-indexed — due to a model change, digest sweep, or recovery re-run — appending rows naively would produce duplicate `fileName:label` entries. The alternative ("write `promptEmbedding` marker first, then append") trades duplicate rows for silently lost rows when a crash lands between the marker write and the row appends.

## Decision
**Label-guarded index appends:** before appending a row, check whether a row with the same `fileName:label` already exists in the index. If it does, skip the append. This makes re-runs idempotent regardless of append order.

Index writes use `appendLineWithLock` (tmp+rename inside a lockfile protocol), and the guard operates on the in-memory view after the lock is acquired but before the append.

## Consequences
- Reindexing is idempotent: running it twice produces the same index state.
- Crash safety: a crash between row appends leaves partial rows, but a re-run skips duplicates.
- No dependency on marker ordering (the `promptEmbedding` field in the round file).
- The guard compares by `fileName:label` suffix, not whole line — matching the replace-before-append semantics of `replaceIndexEntriesForRoundFile`.

## Amendment (issue #158 — SQLite artifact; PR #174 R5.F1)

**The append mechanism is retired; the label guard moves into the schema.**
`appendLineWithLock` (lockfile + tmp+rename per append) and the
check-then-append guard over the in-memory view no longer exist for the
store: writes are transactional upserts against the `index_rows` primary
key `(file_path, label, model)` (decision 033). Re-appending the same
label/model upserts the existing row — the guard is the primary key,
enforced by the database, not a pre-append scan.

The accepted invariants are preserved:

- Reindexing is idempotent: running it twice produces the same store state.
- Crash safety: an interrupted write leaves the store at the last committed
  state; a re-run upserts, never duplicates.
- No dependency on marker ordering (the `promptEmbedding` field in the round
  file).

The guard key gains the model dimension: rows of different embedding models
are not duplicates and coexist in the store (decision 032), so idempotence
is per `(file, label, model)`, not per `(file, label)`.
