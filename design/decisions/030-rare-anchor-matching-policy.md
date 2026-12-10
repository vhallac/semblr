# 030 — Rare-anchor matching: token-run presence, trigger-word tokens, timestamp-only earlier filter

**Status:** proposed

## Context
Issue #165 SC-7 admits a query to the deliberate hybrid-lexical stratum when it
carries a rare lexical anchor (path, error string, quoted identifier, hostname)
that occurs in an earlier round. Review round 1 of PR #171 found the presence
check could never match multi-token anchors (raw `Set.has(token)` against
tokenized text), that error-string anchors carried a synthetic `error` token
instead of the trigger word, and that the "earlier round" search set was global
rather than per query (R1.F2, R1.F3).

## Decision
**Anchor presence matches normalized token runs; error-string anchors carry the
actual trigger word; the earlier-round filter keys on timestamp order only.**

- Presence: every `tokenize(anchor.token)` token must occur in the earlier
  text's token set. Raw membership cannot match anchors containing `/`, `.` or
  `-`, nor mixed-case identifiers whose camelCase-split text never yields the
  merged word. The rarity cap applies over the normalized anchor terms.
- Error-string anchors carry the trigger word that fired (`timeout`, `panic`,
  …), not a synthetic `error` token — the presence check looks for the word
  that actually occurred.
- Earlier filter (assumption A-1): the anchor search set is per candidate
  query — rounds with `userTimestamp` strictly earlier than the candidate only,
  matching `filterCandidatesAsOf`'s contract. Weak-baseline query rounds MAY
  carry the anchor when they are earlier than the candidate; the filter keys
  on timestamp order, not on query membership.

## Consequences
- All four anchor kinds are matchable; the deliberate hybrid stratum can be
  filled through the anchor kinds issue #165 names.
- Fixtures must respect the corpus side-effects: BM25-derived `corpusFreqs`
  counts anchor tokens corpus-wide (rarity cap ≤ 3 documents), and prompts
  below the 20-word floor are dropped before stratification.
- Related: 027 (expanded tier), 029 (corpus identity).