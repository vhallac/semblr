# 027 — Injection scores each row in its own model's vector space

**Status:** proposed

## Context
Decision 023's merged read surface returns rows from several embedding models, but the context-injection path scored the whole merged index with a single configured-model query vector: foreign-model rows were scored against a vector from a different space, and rows whose vector dimension did not match the query vector were scored as NaN (cosine similarity reads undefined lanes), contaminating the whole ranking. Issue #153. The `search_interactions` tool path already had the correct semantics — group the index by model, score each group with its own query vector, skip models whose query embedding failed (`prepareMultiModelQueryVectors` / `collectMultiModelSearchRoundScores`).

## Decision
**The injection path scores every merged row in its own embedding model's vector space**, mirroring the tool path's semantics:

- **One query vector per model present in the merged index.** The configured model reuses the exact cached query vector (never re-normalized — re-normalizing an already-unit vector would drift it); foreign models embed the same derived query input (decision 001's derivation) via their own provider client deps.
- **Per-prompt caching in `RoundState`**, next to the configured model's cached query vector, so a foreign model's successful query embedding is embedded at most once per prompt rather than once per tool turn; a rejected foreign embedding is not cached and is retried on the next pass for the same prompt. Models whose rows appear mid-cycle are embedded on cache hits too, never left unscored for the rest of the cycle.
- **A foreign model whose query embedding rejected is skipped** — the tool path's failed-model semantics. The configured model's embed is not settled: its rejection throws out of the seam and the context hook degrades the injection path to recency-only. A foreign shard is never rewritten (decision 025).
- **Dimension-mismatched rows are skipped by the scoring pass** — never scored, never NaN. The guard lives in `collectSearchRoundScoresWithVector`, the single scoring entry point; `lib/vector.ts` keeps its pure equal-length contract.
- **Selection, budget, and rendering are downstream and unchanged** — charged == injected holds by construction (decision 013). The `round.promptVec` / `promptVecHash` stash contract is unchanged (decision 001).

## Consequences
- Mixed-model stores no longer produce NaN or cross-space scores; foreign rounds stay in the injected context instead of being dropped or mis-scored.
- Single-model single-host behaviour is unchanged for well-formed rows on a clean corpus: the golden retrieval eval on a clean corpus is byte-identical between base and branch code. Dimension-mismatched rows are now skipped on every path (the intended NaN fix), so malformed-row behaviour changed on every path, by design. Evidence: the issue #153 account comment and PR #168.
- Cost: one extra embedding call per foreign model per prompt on mixed-model stores (cached per prompt).
- Malformed rows (dimension mismatch) are skipped silently at scoring time; they remain on disk and are repairable by the usual index sweeps.
- Related: 023 (per-host index shards), 025 (foreign shards are read-only), 001 (prompt embedding input derivation), 013 (context budget charging).