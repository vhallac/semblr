# SQLite vector benchmark — sanitized report template

> Template only; no real-corpus benchmark has been run. Replace placeholders only from a validated report produced after the separate explicit idle/no-active-writer authorization. Do not include source/output paths, round IDs, query vectors, raw samples, or raw ANN/blocker evidence.

## Run identity

- Run: `<run-id>`
- Corpus SHA-256: `<corpus-sha256>`
- Query manifest SHA-256: `<manifest-sha256>`
- Query count: `<query-count>` (proposed unit-006 matrix: 16)
- Top-k: `<top-k>` (proposed default: 20)
- Warm-ups / measured repetitions per query/variant: `<warmups>` / `<repetitions>` (proposed defaults: 3 / 15)
- Variants / blocked variants: `<variants>` / `<blocked-variants>`
- Measured runs / warm-up runs: `<measured-run-count>` / `<warmup-run-count>`
- Variant order: `<alternating-order>`
- Embedding API calls / network calls: `0` / `0`

## Controlled measurements

| Variant | Wall p50 ms | Wall p95 ms | Wall p99 ms | CPU ms/query | Peak RSS bytes | Build ms | DB bytes | Correctness | Recall@k | Ranking divergence | ANN proof | Blockers |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---|---|
| json | `<p50>` | `<p95>` | `<p99>` | `<cpu>` | `<rss>` | `<build>` | `<db-bytes>` | `<completed/equivalent>` | `<recall>` | `<divergence>` | `n/a` | `<summary>` |
| exact-blob | `<p50>` | `<p95>` | `<p99>` | `<cpu>` | `<rss>` | `<build>` | `<db-bytes>` | `<completed/equivalent>` | `<recall>` | `<divergence>` | `n/a` | `<summary>` |
| diskann | `<p50>` | `<p95>` | `<p99>` | `<cpu>` | `<rss>` | `<build>` | `<db-bytes>` | `<completed/equivalent>` | `<recall>` | `<divergence>` | `<valid/invalid/not-run>` | `<summary>` |

Use `n/a` for an unmeasured or blocked metric. Record the actual run count and order alongside these aggregates; do not infer them from the proposed defaults.

## Safety

- Integrity check: `<integrity-check>`
- DB/WAL/SHM/journal hashes match before open and after final close: `<true/false>`
- Source files hashed: `<count>`
- Backup row count / distinct-round count: `<rows>` / `<rounds>`
- Derivative-only write targets: `<true/false>`
- Source/output overlap and existing-destination checks: `<passed/refused>`

Any changed source hash, unsafe target, or failed integrity/count evidence makes the run inconclusive; do not fill in a recommendation as though it were valid.

## ANN blockers and proof

- Proposed settings: cosine / binary / R=72 / L=128
- Actual requested and fallback settings by partition: `<sanitized-setting-summary>`
- Blocker phase/count summary: `<summary>`
- Query-plan and shadow/state proof status: `<valid/invalid/not-run>`

If creation, querying, or proof fails, retain the blocker summary and do not present exact KNN as ANN.

## Recommendation

### `<keep-current|adopt-BLOB-KNN|pursue-ANN|follow-up-spike>`

- Measured evidence: `<JSON/exact-BLOB/DiskANN p50 wall times and DiskANN recall@k>`
- Rationale: `<measured trade-offs>`
- Limitations: `<unverified limitations and any ANN blocker>`

`pursue-ANN` requires complete evidence, recall@k >= 0.9, and DiskANN p50 faster than exact BLOB KNN. `adopt-BLOB-KNN` requires exact-BLOB equivalence and p50 no slower than JSON. Incomplete evidence produces `follow-up-spike`; otherwise use `keep-current` when the measured trade-offs do not justify a change. None of these choices approves a production migration.
