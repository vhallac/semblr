# 030 — Rare-anchor matching: token-run presence, trigger-word tokens, timestamp-only earlier filter

**Status:** proposed (rarity measurement amended by PR #171 review round 2, R2.F1 — phrase-level doc frequency)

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
  merged word.
- Rarity (amended by PR #171 review round 2, R2.F1): the cap is measured at
  phrase level — an anchor is rare when the number of corpus documents whose
  normalized term set contains **every** anchor term (the whole phrase) is at
  most `RARE_ANCHOR_MAX_DOC_FREQ`. The former per-subtoken cap rejected
  anchors whose subtokens are individually corpus-common but whose whole
  phrase is rare (e.g. `lib/eval-golden.ts` in a large code corpus), which is
  the opposite of the SC-7 intent; phrase frequency is the rarity measure.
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
- Fixtures must respect the corpus side-effects: the rarity cap counts
  whole-phrase document frequency over the per-doc BM25 term sets (rarity cap
  ≤ 3 documents containing every anchor term), and prompts below the 20-word
  floor are dropped before stratification.
- Related: 027 (expanded tier), 029 (corpus identity).