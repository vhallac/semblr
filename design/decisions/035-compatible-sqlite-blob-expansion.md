# 035 — Compatible SQLite BLOB expansion and derived-authoritative reads

**Status:** proposed — Issue #182 derived-authoritative implementation; no live apply, production cutover, or #183 JSON removal is approved.

## Context

Issue #181 adds an additive derived representation to the per-host SQLite
embedding index so a later format switch does not require a flag-day rewrite.
Decision 033 remains the artifact, ownership, discovery, and retrieval design;
its #181 amendment introduced dual-format storage, and its #182 amendment makes
derived BLOBs authoritative for required reads on expanded artifacts while
retaining original JSON for dual-write and rollback.
The durable implementation findings from the completed remediation units are:

- consistent SQLite derivatives must include committed WAL rows and abort when
  the source is busy or changes; own/foreign derivative aliases are rejected
  (including through symlinked roots and atomic-temp names), fingerprint reads
  are bounded, and rowid-aware snapshots detect reordering;
- rehearsal and live apply are separate operator decisions;
- expanded own artifacts need transactional dual-write on every existing own
  write path, while old artifacts remain supported without implicit schema
  changes;
- pre-expand JSON-only writes can leave stale or missing derived values, so
  approved resynchronization is required before a later switch;
- foreign artifacts remain read-only with advisory owner/count/backlog
  reporting; rehearsal, unapproved apply, and failed verification preserve
  backlog entries, only successful approved apply clears the completed own
  entry, a post-apply revalidation failure (returned or thrown) preserves that
  entry and closes the apply and format-switch gates, and a backlog clear
  failure is warned and recorded without unapplying the commit;
- migration and acceptance reports are published atomically, with truthful
  post-commit status; and
- offline named-fixture parity, Q4-B boundary, failure-atomicity, and frozen
  evaluation evidence gates any later BLOB-authoritative switch.

## Decision

**Use dual-format storage with derived-authoritative expanded reads.** Expand
only an explicitly selected derivative or a separately approved own artifact.
Keep the original JSON payloads, metadata, import markers, label/model
idempotency, and existing recovery exceptions unchanged. Dual-write derived
little-endian float32 BLOBs on expanded own append/upsert, rewrite, adoption,
and recovery paths; do not implicitly expand old artifacts. Required row,
round, ranking, filtering, and full-row reads use derived BLOBs on expanded
artifacts; legacy JSON-only artifacts continue to use original JSON. Missing
or malformed required derived values fail without fallback, and stale values
block verification and preflight.

**Rehearse through one standing `just migrate` entry.** The default copies a
consistent, WAL-inclusive derivative, expands and verifies it, and reports the
result. `--preflight` requires explicit per-host `--attestation` JSON and checks
host/version, writer, backfill, derivative, and dual-writer gates before writes;
`--rollback` rehearses JSON-only rollback on a derivative and cannot be
combined with live apply. Live apply requires a separate exact per-artifact
`--approve` decision. Unsafe copy, failed verification, malformed input, or
failed expansion aborts without a partial source change; failed derivative
verification blocks apply and the later switch.

**Preserve mixed deployment and foreign ownership.** Expanded and legacy
artifacts can be read together with the existing named read rules. Missing or
stale derived values are resynchronized from current JSON only through
approved migration; expanded required reads do not silently fall back. Foreign
artifacts are never written; their owner and row count are reported and backlog
failures remain advisory.

**Gate any later switch on offline evidence.** The named `issue-182-parity-v1`
fixture and its committed reports provide ordered-ID, paired-cosine, Q4-B,
failure-atomicity, rollback-media, and frozen-selection/budget checks. Live
apply, production cutover, JSON removal, and #183 are not approved by this
proposal.

## Consequences

The stage permits rolling deployment without changing accepted retrieval
semantics, but it retains two representations. Expanded reads use float32-derived
values, so accepted numeric rounding is explicit; legacy JSON-only reads remain
available. A pre-expand writer can make a derived value stale: expanded required
reads fail closed for missing or malformed values, verification blocks stale
values, and approved migration is the resynchronization mechanism. Q4-B
admission/budget changes are explicit boundary outcomes, not silent equivalence;
frozen selection and budget differences remain blocking.

## Enforced by

- invariant | derived row/round/full-row reads, mixed-schema behavior, and
  missing/malformed fail-closed handling (<lib/index-sqlite-compatibility.test.ts —
  issue-182-SC-3, SC-4, SC-5, EXT-6, EXT-8>)
- invariant | transactional original+derived dual-write and metadata/hash/marker
  preservation (<lib/index-sqlite-dual-write.test.ts — issue-182-SC-6, BR-3>)
- invariant | preflight gates, foreign ownership, advisory backlog, and separate
  live approval (<scripts/migrate.test.ts — issue-182-SC-1, SC-7, EXT-1, EXT-2,
  EXT-3, BR-4, BR-12>)
- invariant | WAL-inclusive copying, derivative rollback, concurrent-source
  preservation, and fresh-derivative retry (<lib/index-sqlite-copy.test.ts —
  issue-182-EXT-4>; <scripts/migrate.test.ts — issue-182-SC-2, EXT-5, EXT-9, EXT-10>)
- acceptance | named parity, Q4-B, failure atomicity, rollback media, and frozen
  evaluation (<scripts/issue-182-acceptance.test.ts — issue-182-SC-3–SC-12,
  EXT-4–EXT-13, BR-6–BR-9, BR-11, GUAR-1>)
- invariant | atomic migration and acceptance report publication (<scripts/migrate.test.ts — issue-181-EXT-16>; <scripts/issue-181-acceptance.test.ts — issue-181-EXT-17>)

The complete claim-to-block account is in `docs/issue-182-claim-coverage.md`.
