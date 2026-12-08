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
<snapshot>/rounds/index.csv
<snapshot>/rounds/index-tools.fulltext.csv
<snapshot>/chain-read-stats.json
<snapshot>/sessions/
```

`index-tools.fulltext.csv` is required only when golden labels contain tool-mode queries.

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

Then edit `docs/eval/golden-worksheet.local.md`, marking true labels by changing `- [ ] candidate.json` to `- [x] candidate.json`.
Each candidate now includes a short excerpt under the hash, and you may mark one selected candidate as primary by adding `(primary)` on its checkbox line.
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

Pass `--corpus <snapshot>` to `ingest-golden-labels` to record a `snapshot_hash` in the output artifact — a sha256 over the snapshot's `rounds/` files plus `chain-read-stats.json` — so a re-baselined artifact states which frozen corpus it was computed against.

## Committed maintainer baseline

Current committed baseline was computed against snapshot `corpus-2026-06-12`
(sha256 `fbb8088b7234641143ffc58b45f9506150776efdc9fc605d4f2a7af00dba19d7`,
2947 rounds; repo tag `corpus-2026-06-12`). Maintainers with that private snapshot can reproduce it with:

```sh
just eval ~/.pi/agent/semblr/snapshots/corpus-2026-06-12 docs/eval/baseline-weak.json
```
