# 028 — Golden uncertainty method: descriptive SE with a small-N floor

**Status:** accepted

## Context
Issue #165 asked for interpretable uncertainty on golden eval metrics. The queries in a golden tier are intentionally correlated — they share earlier rounds and related prompts, and the expanded tier deliberately samples chains — so no estimator may imply that query independence is established.

## Decision
**Per-mode standard error as per-query sample standard deviation / sqrt(N), reported descriptively with an explicit small-N floor.**

- Each mode's `by_mode.<mode>.uncertainty` carries `n` (the actual evaluated query count), `se_hit_at_5`, `se_recall_at_5`, `se_mrr`, `small_n`, and a `method` string.
- The `method` text itself carries the assumption: queries are intentionally correlated, so the intervals are descriptive spread, not correlation-robust, and never imply independence is established.
- **Small-N floor = 10.** Below it every SE field is `null` (no finite precision, not a misleading zero) and the mode carries `small_n: true` plus a stderr noise warning. Measured justification: the live corpus has a median inter-round gap of ~36 hours, so a 29-query tier spans weeks; ten is a descriptive floor for "point estimates are indicative", not a significance claim.
- **No bootstrap.** Resampling queries would imply the very independence the corpus denies.
- The legacy top-level similarity aggregates keep their shapes untouched; uncertainty lives only under `by_mode`. Weak runs have no `by_mode` and therefore no uncertainty block.

## Consequences
- Comparisons across runs of different sizes read the SE lines with a uniform, honest caveat.
- Modes with few queries are explicitly flagged noisy instead of appearing precise.
- Related: 029 (corpus identity pairing with uncertainty for valid comparisons).
