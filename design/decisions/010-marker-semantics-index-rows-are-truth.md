# 010 — Marker semantics: index rows are retrieval truth

**Status:** accepted (amended for SQLite — PR #174 R5.F1: rows-are-truth redefined to SQLite store rows; see Amendment)

## Context
The `promptEmbedding` field in round JSON files was historically treated as a "done" signal — both the startup pending count and embed-deferral logic keyed on its absence. However, this field is derived state written after index rows are appended. A crash between row append and marker write leaves a round with current-model index rows but no marker; a marker written without rows (impossible under normal ordering, but possible if a path writes the marker without writing rows) would look "done" while lacking retrieval data.

The sweep (`just index`) used `index.csv` rows as its predicate, while the startup backfill used the `promptEmbedding` marker. These predicates disagreed, causing rounds to be double-counted or silently skipped.

## Decision
**`index.csv` rows are retrieval truth.** The `promptEmbedding` marker in the round file is **derived state, never a done-signal**.

- A round covered by current-model `index.csv` rows is **not counted pending** even when the marker is missing.
- A marker present with rows missing is a real gap and is re-embedded.
- Only a missing marker (with rows present) is healed from the `:response` row vector — zero API calls.

Both startup backfill (`planStartupPendingScan` + `embedRecoveredRounds`) and the sweep use the same row-based predicate (`buildCurrentModelRowPredicate`: covered if the round has current-model forcing rows AND no stale-only forcing rows). The startup scan is **rows-only** (R5.F1): it reads no round file and never consults the `promptEmbedding` marker as a done-signal — a round whose marker survived a crash (marker present, rows missing or stale) is pending and is re-embedded. Legacy model-less rows count as current.

## Consequences
- Startup pending count and sweep agree by construction — the two predicates cannot drift.
- Crashes between row append and marker write are harmless: the rows are the truth, and the marker is re-derived on the next run.
- Rounds with mixed rows (some current, some mismatched) are treated as not covered — matching the sweep's reindex-on-any-mismatch behavior.
- A marker present with rows missing or stale is a real retrieval gap: the round is pending, embedded or deferred like any uncovered round. The marker is never read as a done-signal.
- The inline embed pass's per-run label-guard snapshot counts only current-model rows (legacy model-less rows count as current): a stale-model row does not suppress the current-model row the scan says is missing (decision 006 same-model idempotence is preserved).

## Amendment (issue #158 — SQLite artifact; PR #174 R5.F1)

**"Rows" means SQLite store rows.** Retrieval truth is the `index_rows`
rows of the per-host artifact set — `index.<hostId>.sqlite`, read as the
merged set across every discovered artifact (decisions 023/033) — not
`index.csv` lines. The predicates keep their shape:

- A round covered by current-model store rows is **not counted pending**
  even when the marker is missing.
- A marker present with rows missing is a real gap and is re-embedded.
- Only a missing marker (with rows present) is healed from the `:response`
  row vector — zero API calls.

The accepted invariants are preserved verbatim: the rows are the truth and
the `promptEmbedding` marker is derived state, never a done-signal; startup
backfill and the sweep agree by construction on the row-based predicate.
