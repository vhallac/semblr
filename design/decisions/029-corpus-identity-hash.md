# 029 — Corpus identity: snapshot hash on every eval run

**Status:** accepted

## Context
Golden metrics are only comparable across runs evaluated against the same corpus. The frozen tier compares against a committed baseline computed on `corpus-2026-06-12`; the expanded tier evaluates against a locally sampled corpus whose contents differ per maintainer. Without a corpus fingerprint, headline deltas across corpora look like regressions when they are just different data.

## Decision
**Every eval report records a `corpus_hash`: sha256 over the corpus `rounds/` tree (sorted relative path + per-file sha256) plus `chain-read-stats.json` when present.**

- The algorithm matches ingest's snapshot hash but is duplicated in `lib/eval-metrics.ts` (`computeCorpusHash`) to keep `lib` free of a `scripts` dependency.
- Labels ingested with `--corpus` carry their corpus's hash as `snapshot_hash`; the eval run echoes it as `labels_snapshot_hash`.
- When the two hashes differ, the run emits a stderr flag that headline comparisons across the mismatch are invalid.
- Round-file content, not the vector index, is hashed: the index is derived state (decision 010), and derived artifacts can be rebuilt without changing what was evaluated.

## Consequences
- A report is self-identifying: it names the corpus it measured, so cross-run comparisons are auditable.
- Reproducing a committed baseline requires the same private corpus — an honest, recorded limitation.
- Related: 027 (expanded tier), 028 (uncertainty method).
