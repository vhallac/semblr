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

Degraded lexical channel: if the BM25 store build fails during the pool build (for example on a transient I/O error), the build does not abort — it falls back to a scoped naive token-overlap ranking, prints a stderr warning, records `bm25_status: "degraded-naive-overlap"` in the pool file, and renders an explicit `BM25 lexical channel: DEGRADED` line in the worksheet so a degraded pool is never mistaken for a fully-scored one. An active build records `bm25_status: "active"`.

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
