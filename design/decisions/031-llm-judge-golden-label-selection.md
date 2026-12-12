# 031 — LLM judge for golden-label round selection

**Status:** accepted

## Context

Decision 027's expanded tier made the worksheet labeling step a hard human pause: no relevance judgment was ever manufactured. In practice the gate was infeasible — roughly 18 relevance decisions per query across 300 queries, each from a 250-character excerpt with no retrieval-channel provenance. The maintainer's actual decision — whether a candidate round belongs in the query round's retrieval set — is answerable from the round data the pool already points at.

## Decision

**Golden-label round selection is pre-filled by an LLM judge over the actual round data; the maintainer spot-checks the worksheet before ingest.** This supersedes 027's "Human labeling stays a hard pause … no relevance judgment is ever manufactured" clause.

- `scripts/label-golden-pool.ts` reads the pool and the corpus rounds, judges each query's candidate rounds with a chat model (`deepseek/deepseek-v4.1-flash`, high reasoning, one call per query), and renders the worksheet with `[x]` on every candidate it judges a true retrieval label.
- The relevance bar is round selection: would this candidate round be useful prior context for the query? It is judged from prompts and responses, not surface overlap. Weak-label candidates (`parentId` / `get_round_details` expansion) pass through the same judge rather than being auto-accepted.
- Every verdict's reason is written to `golden-judge-report.*.local.json`. A judge error aborts the run instead of emitting all-negative labels; a candidate missing from the model's response is treated as not relevant.
- The worksheet remains the ingest input, so a maintainer can correct any mark. `ingest-golden-labels.ts` is unchanged and stays the only producer of labels.
- The judge's model, reasoning effort, candidate truncation budget and concurrency are flags; the pool, worksheet and report stay git-ignored local artifacts.

## Consequences

- The label step is feasible at 300 queries; the maintainer reviews rather than authors.
- The label set carries an LLM proxy for relevance. The report's per-candidate reasons make the proxy auditable, and the maintainer spot-check is the correction path.
- Cost: about one chat call per query on an expanded run, plus the maintainer's review.
- Related: 027 (expanded tier), 028 (uncertainty method).
