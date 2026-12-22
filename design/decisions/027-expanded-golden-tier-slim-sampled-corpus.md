# 027 — Expanded golden tier: slim sampled corpus and separate local recipes

**Status:** accepted

## Context
The frozen golden tier anchors a small, committed, byte-stable set of commands against snapshot `corpus-2026-06-12` and 29 hand-labeled queries (issue #165's starting point). Issue #165 asked for a larger, deliberately stratified golden tier over a sampled corpus of complete conversation chains — without disturbing the frozen anchor or exposing private prompt text.

## Decision
**The expanded tier is a separate workflow over a slim sampled corpus, expressed as distinct justfile recipes with distinct git-ignored artifact paths.**

- **Slim sampling, not full snapshots.** `scripts/sample-eval-corpus.ts` deterministically selects up to N distinct complete chains (seeded shuffle; a seed landing in an already-selected chain deduplicates to that chain), descends by the lexically smallest child id, includes the terminal round's full ancestor closure, excludes unreadable/malformed/missing-parent/cyclic data with recorded reasons, and retains readable defects (short, noisy, empty, interrupted rounds) with tags. The export copies only selected round files, filters the merged vector shard set into a snapshot-only shard, and rebuilds the BM25 SQLite artifact and tool-fulltext rows from the selected rounds only, without writing a legacy per-host BM25 JSON artifact. Source shards are never rewritten (decision 025).
- **Separate recipes, not parameters.** `build-baseline-expanded`, `build-pool-expanded`, `ingest-labels-expanded`, `eval-expanded{,-similarity,-tool}` write `docs/eval/*.expanded.local.*` — distinct pool, worksheet, labels, baseline and report paths. The frozen-tier recipes keep their defaults byte-for-byte; eval recipes gained overridable `golden`/`out` parameters whose defaults equal the previously hardcoded paths.
- **Human labeling stays a hard pause.** The worksheet is generated locally and a maintainer marks true labels; no relevance judgment is ever manufactured. (Clause superseded by 031: the worksheet is pre-filled by an LLM judge over the round data, then spot-checked by a maintainer.) `ingest-labels-expanded` is the only producer of expanded labels, and an optional positional corpus records the labels' `snapshot_hash`.
- **Private artifacts never enter git:** `docs/eval/*.expanded.local.{json,md}` are git-ignored.
- **Replay without sessions.** A round without a session entry is corpus-derived eligible (`semblrActive` defaults true, empty expansion set); the weak-baseline `per_query` entry is the replayability gate. This lets slim snapshots build pools and run evals from baseline+rounds alone.

## Consequences
- The frozen anchor stays byte-identical and runnable; the expanded tier can evolve independently.
- Worksheet-only labels carry no per-query mode and default to similarity in eval (documented, tested by SC-11).
- Cost: two recipe sets to maintain; the recipes — not script defaults — carry the tier split, so script behavior stays tier-agnostic.
- Related: 029 (corpus identity), 026 (per-host keyword artifacts reused by the snapshot export).
