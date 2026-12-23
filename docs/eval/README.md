# Eval outputs

`baseline-weak.json` is the committed maintainer retrieval baseline produced by `scripts/eval-retrieval.ts`.
It was computed against a private maintainer corpus, so it is useful for tracking this repository's regression history but is not directly reproducible by users without those round files.

Weak labels come from `parentId` links and `get_round_details` expansions observed in session logs.
Treat the metrics as a noisy baseline, not as ground-truth relevance.

## Local baseline workflow

Create a frozen snapshot of your own rounds and pi sessions, then build a local baseline from that snapshot:

```sh
just snapshot
just build-baseline-weak ~/.pi/agent/semblr/snapshots/<snapshot-dir>
```

Both `just eval` and `just build-baseline-weak` pass `--sessions <corpus>/sessions`, matching the snapshot layout exactly. `scripts/eval-retrieval.ts` follows the same convention when `--sessions` is omitted.

The snapshot layout is:

```text
<snapshot>/rounds/index.<hostId>.sqlite
<snapshot>/rounds/index-tools.<hostId>.fulltext.csv
<snapshot>/chain-read-stats.json
<snapshot>/sessions/
```

The vector index is the per-host SQLite artifact set (`index.<hostId>.sqlite`); a legacy `index.csv` is adopted into the artifact on first write and renamed to `index.csv.converted`, so snapshots of a converted corpus carry the SQLite artifact, not the CSV.

`index-tools.<hostId>.fulltext.csv` is required only when golden labels contain tool-mode queries.

`just build-baseline-weak` writes `docs/eval/baseline-weak.local.json` by default, which is ignored by git.
Pass an explicit output path if you want to store the report elsewhere.

## Golden labels workflow

Golden labels are local maintainer artifacts. They include private prompt text and corpus-specific round hashes, so keep them out of git.
The selection pool, worksheet, and ingested labels are local-only artifacts ignored by git:

- `docs/eval/golden-pool.local.json`
- `docs/eval/golden-worksheet.local.md`
- `docs/eval/golden-labels.local.json`

Build the local pool and worksheet from a snapshot:

```sh
just build-golden-pool ~/.pi/agent/semblr/snapshots/<snapshot-dir>
```

Pass `--count` directly to `scripts/build-golden-pool.ts` to select more queries (the recipe has no `count` parameter); the default is 30. The build prints two stratum reports: the **stratum summary** compares each target band against the eligible count over the whole replayable universe, and the **selected strata summary** (also in the worksheet and the pool's `selected_strata` field) compares the bands against the counts the delivered worksheet actually composes. Selection is stratum-directed: each stratum fills up to its SC-7 band minimum first (hybrid-lexical, tool, text-match, then similarity), then the bounded strata (hybrid-lexical, tool, similarity) extend toward their band maxima before the unbounded text-match stratum absorbs the remainder, and a stratum below its minimum ships smaller — never padded.

Stratum tagging: a round is tagged `tool` when the baseline retrieval mode was `tool`, or — when the baseline recorded no mode — when its tool calls are causally related to the prompt (a call whose indexed text mentions one of the prompt's rare lexical anchors, matched as whole words; mere tool-call presence, or a call mentioning only prompt content words, never forces the tag). Weak cosine plus a rare lexical anchor in an earlier round earns `hybrid-lexical`. `text-match` is reserved for BM25-anchorable queries — an anchor-carrying prompt without the hybrid conditions — so that stratum stays meaningful without being silently padded. `similarity` is a real stratum: no causal tool signal and no lexical anchor at all. Because the bounded bands (hybrid-lexical 25–40, tool 15–25, similarity 80–120) sum above 30, a frozen-tier `--count` of 30 fills only the bounded strata; text-match — selected last — ships 0 at the default count. To cover every stratum, pass a `--count` large enough (e.g. 300 for the expanded tier).

The worksheet can be pre-filled by an LLM relevance judge that reads the actual round data (the candidate's full prompt and response, not the 250-char excerpt):

```sh
just label-golden-pool ~/.pi/agent/semblr/snapshots/<snapshot-dir>
```

The judge runs one model call per query (`deepseek/deepseek-v4.1-flash` with high reasoning by default; override with `--model`/`--reasoning` directly on `scripts/label-golden-pool.ts`), marks each candidate it judges a true retrieval label with `[x]`, and writes every verdict's reason to `docs/eval/golden-judge-report.local.json`. It judges weak-label candidates (`parentId` / expansion) on the same retrieval-usefulness bar rather than auto-accepting them. A candidate that fails to parse as a verdict is treated as not relevant. A query whose judge call keeps failing is recorded with a `judge error:` reason and the run exits non-zero after writing the artifacts — no labels are silently manufactured. Re-run the same command with `--merge <report>` added to reuse every successfully judged query and re-judge only the failures (a reused query must still have an identical candidate set, so a changed pool never carries a stale label across).

Then **spot-check** `docs/eval/golden-worksheet.local.md` and adjust the marks: change `- [ ] candidate.json` to `- [x] candidate.json` (or back). Each candidate includes a short excerpt under the hash, and you may mark one selected candidate as primary by adding `(primary)` on its checkbox line. The primary convention is **substance-first**: mark the round whose content the query depends on, not merely its thread parent/origin or trigger.
Finally ingest the local worksheet into local labels:

```sh
just ingest-golden-labels
```

`ingest-golden-labels` reads `golden-pool.local.json`, reads `golden-worksheet.local.md`, and writes `golden-labels.local.json` with both `labels` and optional `primary` per query.

Entries default to similarity retrieval. Retrieval modes live upstream in `golden-pool.local.json` (`mode` plus optional `tool_query` per query), so the taxonomy survives every re-ingest instead of being hand-patched into the labels artifact; the rendered worksheet shows a `Mode:` line for annotated queries. A pool rebuild over an existing pool file carries the declared `mode`/`tool_query` over for every surviving query, so a rebuild never strips the taxonomy. Annotations are keyed by query: a query dropped by a changed `--seed`/`--count` selection loses its annotation with the query itself, and newly selected queries start unannotated (similarity). An existing pool file that cannot be parsed warns, and the rebuild proceeds without carry-over. Declare one per query:

```json
{
  "query": "<origin-round>.json",
  "mode": "tool",
  "tool_query": "ssh prod-db-2",
  "difficulty": "tool"
}
```

`mode` is one of `similarity`, `text-match`, `hybrid`, or `tool`. `tool_query` is passed verbatim to the production tool-index matcher and is required for tool mode: a pool query with `mode: "tool"` and no `tool_query` is warned about and omitted from the labels artifact at ingest (the remaining queries still ingest, exit 0). Such an entry that reaches the labels artifact anyway (an older artifact or a hand edit) is skipped at eval with a reason recorded in `skipped_queries` and counted as `skipped_missing_tool_query`; the run completes and metrics are reported for the remaining queries. Hybrid ranks through the production BM25 blend; text-match ranks BM25 alone. Both need a corpus BM25 index — loaded from the rounds dir when present, otherwise rebuilt deterministically in memory from the round files (nothing is written into the snapshot); when neither is possible those queries are skipped with a reason while similarity and tool metrics still compute. Run all declared modes, or filter to one:

```sh
just eval-golden <snapshot>
just eval-golden-similarity <snapshot>
just eval-golden-tool <snapshot>
```

Golden reports expose each mode's metrics and query rows under `by_mode` (the row count per mode is that mode's N). The existing top-level `hit_at_5`, `recall_at_5`, `mrr`, and `per_query` fields remain similarity-only so older baselines stay directly comparable.

Pass `--corpus <snapshot>` to `ingest-golden-labels` to record a `snapshot_hash` in the output artifact — a sha256 over the snapshot's round files (derived `index*` artifacts excluded) plus `chain-read-stats.json` — so a re-baselined artifact states which frozen corpus it was computed against.

## Expanded local tier (issue #165)

The expanded tier runs the same scripts against a slim sampled corpus (built with `scripts/sample-eval-corpus.ts`) while keeping every artifact separate from the frozen tier. The frozen-tier commands above are unchanged; the expanded tier uses its own recipes and its own git-ignored paths:

- `docs/eval/golden-pool.expanded.local.json`
- `docs/eval/golden-worksheet.expanded.local.md`
- `docs/eval/golden-labels.expanded.local.json`
- `docs/eval/baseline-expanded.local.json`
- `docs/eval/golden-eval.expanded.local.json` (plus per-mode variants)

Workflow, in order — the labeling step is a judge pass followed by a maintainer spot-check:

```sh
# 1. Sample a slim corpus from the live rounds directory (writes a NEW snapshot dir).
npx tsx scripts/sample-eval-corpus.ts --rounds ~/.pi/agent/semblr/rounds \
    --out ~/.pi/agent/semblr/snapshots/<sampled-corpus> --seed 1 --target-chains 500

# 2. Expanded baseline report from the sampled corpus (optional, for comparison).
just build-baseline-expanded ~/.pi/agent/semblr/snapshots/<sampled-corpus>

# 3. Expanded pool + editable worksheet.
#    The expanded tier targets the SC-7 bands; pass a count that covers them
#    via a direct script call (the recipe has no count parameter), e.g.
#    npx tsx scripts/build-golden-pool.ts --corpus <sampled> --count 300.
just build-pool-expanded ~/.pi/agent/semblr/snapshots/<sampled-corpus>

# 4. JUDGE: pre-fill the worksheet from the actual round data. The judge marks
#    true retrieval labels with [x] and records a reason per candidate in
#    docs/eval/golden-judge-report.expanded.local.json; weak-label candidates
#    pass through the same judge. No judgment is manufactured on error (the run
#    aborts instead).
just label-pool-expanded ~/.pi/agent/semblr/snapshots/<sampled-corpus>

# 4b. SPOT-CHECK: review the pre-filled worksheet and adjust marks as needed
#     (optionally add (primary) to one candidate per query).

# 5. Ingest the labeled worksheet; pass the sampled corpus to record its snapshot hash.
just ingest-labels-expanded ~/.pi/agent/semblr/snapshots/<sampled-corpus>

# 6. Evaluate across all declared modes (or the per-mode variants).
just eval-expanded ~/.pi/agent/semblr/snapshots/<sampled-corpus>
```

Each expanded report names the sampled corpus it was evaluated against (`corpus_hash`), reports the actual per-mode N with the documented uncertainty method, and warns when a mode's N falls below the small-N floor. Declared modes and `tool_query` annotations survive ingestion exactly as in the frozen tier. All expanded artifacts match `docs/eval/*.expanded.local.*`, which `.gitignore` excludes — private prompt text and round hashes never enter git.

## Uncertainty and corpus identity

Two hashes name a corpus, and they are not the same thing:

- `corpus_hash` (every golden report; `computeCorpusHash` in `lib/eval-metrics.ts`): sha256 over the corpus `rounds/` tree plus `chain-read-stats.json`, identifying the exact corpus the report measured.
- `corpus-identity.json.corpusHash` (written by `scripts/sample-eval-corpus.ts`): a selection fingerprint over the sampler's identity inputs and the selected round files — it identifies how the sampled corpus was chosen, not the content that was evaluated.

Both content hashes (report `corpus_hash` and ingested `snapshot_hash`) exclude derived `index*` artifacts — vector shards, BM25 sidecars, tool-fulltext rows — because they are rebuildable state, not evaluated content (decision 029). Labels ingested with `--corpus` carry their corpus's `snapshot_hash`, echoed as `labels_snapshot_hash`; a mismatch makes the run flag headline comparisons across the two corpora as invalid.

Each mode in `by_mode` reports the actual evaluated query count (`uncertainty.n`) with a descriptive standard error (`se_hit_at_5`, `se_recall_at_5`, `se_mrr`) computed as per-query sample standard deviation / sqrt(N). Golden queries are intentionally correlated (shared earlier rounds, related prompts), so the intervals are descriptive spread, not correlation-robust. Below 10 evaluated queries every SE field is `null` and the mode is flagged `small_n: true` with a noise warning — no finite precision is reported for small modes. See design decisions 028 and 029.

## Committed maintainer baseline

Current committed baseline was computed against snapshot `corpus-2026-06-12`
(sha256 `fbb8088b7234641143ffc58b45f9506150776efdc9fc605d4f2a7af00dba19d7`,
2947 rounds; repo tag `corpus-2026-06-12`). Maintainers with that private snapshot can reproduce it with:

```sh
just eval ~/.pi/agent/semblr/snapshots/corpus-2026-06-12 docs/eval/baseline-weak.json
```

## SQLite vector storage benchmark (issue #178)

### Authorization and prebenchmark gate

The `benchmark-sqlite-vectors` recipe and this documentation prepare the offline spike; they do not authorize a real-corpus run. Unit-006 requires a separate explicit operator go for an idle/no-active-writer window, including the explicit source artifact and fresh output directory. Plan approval, a clean worktree, or a successful fixture test is not that authorization. Do not run against a live rounds directory or a foreign artifact, and do not write to the source.

The source must be an existing SQLite artifact and the output must be a new, non-overlapping directory; existing destinations and source/destination overlap are refused. The harness opens the source read-only, hashes the DB, WAL, SHM, and journal before opening and after the final close, creates one consistent copy through SQLite's backup API, and checks `integrity_check` plus row and distinct-round counts. Every variant is derived from that verified backup. Any source/sidecar hash change, unsafe write target, or missing integrity/count evidence aborts the run or marks it inconclusive; it must not be presented as a valid benchmark.

### Invocation and proposed defaults

```sh
# After the separate idle/no-active-writer go only:
just benchmark-sqlite-vectors <source-artifact> <fresh-output-directory> 20 3 15

# Equivalent direct CLI options:
npx tsx scripts/sqlite-vector-benchmark.ts \
  --source <source-artifact> --output <fresh-output-directory> --benchmark \
  --top-k 20 --warmups 3 --repetitions 15
```

`--source` and `--output` are required for a benchmark. `--top-k` must be a positive integer (driver default 20), `--warmups` a non-negative integer (default 3), and `--repetitions` a positive integer (default 15). The recipe exposes the same values positionally as `top-k`, `warmups`, and `repetitions`.

The proposed unit-006 measurement matrix is:

- 16 deterministic cached queries, frozen into one manifest and shared by every variant, top-k, warm-up, and measured run;
- three warm-ups plus 15 measured runs per query/variant, using fresh child processes and alternating variant order;
- DiskANN cosine distance with binary quantization, R/`n_neighbors=72`, and L/`search_list_size=128`, with an explicitly recorded int8 fallback when binary quantization cannot represent an odd dimension.

The 16-query value is a proposed target, not a guarantee that an arbitrary artifact yields 16 queries. The harness freezes the representative manifest it derives; inspect the report's `run.queryCount` and manifest hash before treating a run as the approved matrix. A different count is a deviation to reconcile, not something to silently accept. DiskANN requested and actual settings are recorded per partition. Creation, query, or proof failures are blockers with evidence; exact KNN must never be relabelled as ANN.

Every measured variant uses the same verified backup, queries, and top-k. Warm-ups are excluded from measured aggregates. The report records wall-time p50/p95/p99, user+system CPU ms per query and per run, peak RSS, build time, DB size, correctness, recall@k, ranking divergence, run counts, and variant order. Embedding API and network time are excluded (`embeddingApiCalls=0` and `networkCalls=0`).

### Raw local reports versus sanitized reports

The harness atomically writes four files under the selected output directory:

- `sqlite-vector-benchmark.local.json` and `sqlite-vector-benchmark.local.md`: raw reports with source/output paths, round identities, query vectors, raw samples, and raw ANN/blocker evidence. Keep these local and ignored; `.gitignore` excludes `docs/eval/*.local.json` and `docs/eval/*.local.md`. Never publish them.
- `sqlite-vector-benchmark.json` and `sqlite-vector-benchmark.md`: sanitized aggregate reports suitable for maintainer review. They omit private paths, round IDs, vectors, raw samples, and raw ANN/blocker evidence while retaining hashes, counts, metrics, blocker summaries, and recommendation evidence.

Validate a report before using it:

```sh
npx tsx scripts/sqlite-vector-benchmark.ts --check-report <report.json>
```

Use [the sanitized Markdown template](sqlite-vector-benchmark.md) for the deferred `docs/eval/sqlite-vector-benchmark.md` result. Fill it only from a validated, authorized run; do not paste raw reports or private corpus details into it.

### ANN blockers and recommendation criteria

An ANN result is valid only with DiskANN schema/query-plan and shadow/state proof evidence. If creation, querying, or proof fails, record the blocker and requested/actual settings, exclude the affected variant from a valid ANN claim, and use `follow-up-spike` when evidence is incomplete. Never substitute exact BLOB KNN for ANN.

The report validator accepts only one of `keep-current`, `adopt-BLOB-KNN`, `pursue-ANN`, or `follow-up-spike`, with measured evidence and limitations. Incomplete measurements, correctness, or ANN proof produce `follow-up-spike`. `pursue-ANN` requires complete evidence, DiskANN recall@k of at least 0.9, and a lower DiskANN p50 wall time than exact BLOB KNN. `adopt-BLOB-KNN` requires exact-BLOB parity/equivalence and a p50 no slower than the JSON baseline. Otherwise the result is `keep-current`. These are measurement recommendations, not production migration approvals.
