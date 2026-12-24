# SQLite vector benchmark

> Sanitized aggregate report from the validated unit-006 run. Raw reports remain local and ignored. This is a measurement result, not a production migration approval.

## Run identity

- Run: `run-50c3f807181d4af6`
- Corpus SHA-256: `949582e992865eb4595dff4f9c4f4988ee79b1fc3a2fed71a3c586409baa5caf`
- Query manifest SHA-256: `50c3f807181d4af63b28c0a08f5f01e3b6a91e67cbaf34848a375addbb6d73e0`
- Query count: **1 actual** (operator-proposed matrix: 16; see the deviation below)
- Top-k: **20**
- Warm-ups / measured repetitions per query/variant: **3 / 15**
- Variants / blocked variants: **json, exact-blob, diskann** / **none**
- Measured runs / warm-up runs: **45 / 9** (15 measured cycles and 3 warm-up cycles, each with 3 variants)
- Variant order: measured cycles alternate `exact-blob → json → diskann` and `json → exact-blob → diskann`, beginning with `exact-blob`; warm-up cycles alternate `json → exact-blob → diskann` and `exact-blob → json → diskann`, beginning with `json`.
- Embedding API calls / network calls: **0 / 0**
- Corpus identity: **18,347 rows**, **11,547 distinct rounds**, model `openai/text-embedding-3-small`, dimension **1536**.

## Controlled measurements

| Variant | Wall p50 ms | Wall p95 ms | Wall p99 ms | CPU ms/query | CPU ms/run | Peak RSS bytes | Build ms | DB bytes | Correctness | Recall@k | Ranking divergence | ANN proof | Blockers |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---|---|
| json | 12937.376 | 13557.380 | 13557.380 | 157076.795 | 10471.786 | 186961920 | 1978.054 | 613343232 | completed / equivalent | 1.000 | 0.000 | n/a | none |
| exact-blob | 4262.224 | 5514.422 | 5514.422 | 39460.674 | 2630.712 | 196739072 | 6142.569 | 754176000 | completed / equivalent | 1.000 | 0.000 | n/a | none |
| diskann | 1114.867 | 1357.320 | 1357.320 | 10715.627 | 714.375 | 823918592 | 2013174.093 | 1065181184 | completed / equivalent | 0.950 | 0.050 | valid | none |

Each variant used the same verified backup, cached query manifest, top-k, and fresh-process schedule. The exact-BLOB variant matched the JSON baseline IDs and scores within the recorded tolerance; DiskANN reported recall@k 0.950 and ranking divergence 0.050.

## Safety

- Integrity check: **ok**
- DB/WAL/SHM/journal hashes match before open and after final close: **true** (external before/after snapshots also matched)
- Source files hashed: **4** (DB plus WAL/SHM/journal entries; absent sidecars were recorded as absent)
- Backup row count / distinct-round count: **18,347 / 11,547**
- Derivative-only write targets: **true**
- Fresh destination and source/output overlap checks: **passed**; the operator-provided pre-existing parent directory was preserved and a fresh child was used.

Any changed source hash, unsafe target, or failed integrity/count evidence would make the run inconclusive. No such safety-inconclusive result occurred in this run.

## ANN blockers and proof

- Proposed settings: cosine / binary / R=72 / L=128
- Actual requested and fallback settings by partition: one partition for `openai/text-embedding-3-small`, dimension 1536; requested and actual settings were **cosine / binary / R=72 / L=128**, with **no int8 fallback**.
- Blocker phase/count summary: **0 blockers; no blocked variants**.
- Query-plan and shadow/state proof status: **valid**. The evidence identifies a DiskANN-indexed vec0 table, its query plan, DiskANN shadow/state tables, and sqlite-vec `v0.1.10-alpha.4`.

## Recommendation

### pursue-ANN

- Measured evidence: For run `run-50c3f807181d4af6` and manifest `50c3f807181d4af63b28c0a08f5f01e3b6a91e67cbaf34848a375addbb6d73e0`, p50 wall times were JSON **12937.376 ms**, exact BLOB **4262.224 ms**, and DiskANN **1114.867 ms**; DiskANN recall@k was **0.950**, with valid ANN proof and exact-BLOB parity.
- Rationale: DiskANN was faster than exact BLOB and JSON at the measured p50 and met the report's recall threshold, so the measured trade-off supports a conditional ANN follow-up. Exact BLOB also improved p50 over JSON with equivalent results, but its build and storage cost were lower than DiskANN's.
- Limitations:
  - **Matrix deviation:** the operator proposed 16 deterministic cached queries, but the derived manifest contains **1** query because the corpus has one effective model and dimension. `run.queryCount` and the manifest length agree at 1; this is not a validated 16-query matrix.
  - Only one model/dimension and one cached query were measured; repeat the approved matrix before making a production storage decision.
  - Review ANN recall, ranking divergence, build cost, memory, and production safety before adoption. This recommendation does not approve or perform a production migration.
