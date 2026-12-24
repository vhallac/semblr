# 035 — Compatible SQLite BLOB expansion with JSON-authoritative reads

**Status:** proposed

## Context

Issue #181 adds an additive derived representation to the per-host SQLite
embedding index so a later format switch does not require a flag-day rewrite.
Decision 033 remains the artifact, ownership, discovery, and retrieval design;
its temporary #181 amendment keeps the original JSON `vector` authoritative.
The durable implementation findings from units 001–007 are:

- consistent SQLite derivatives must include committed WAL rows and abort when
  the source is busy or changes;
- rehearsal and live apply are separate operator decisions;
- expanded own artifacts need transactional dual-write on every existing own
  write path, while old artifacts remain supported without implicit schema
  changes;
- pre-expand JSON-only writes can leave stale or missing derived values, so
  approved resynchronization is required before a later switch;
- foreign artifacts remain read-only with advisory owner/count/backlog
  reporting; and
- offline named-fixture parity, Q4-B boundary, failure-atomicity, and frozen
  evaluation evidence gates any later BLOB-authoritative switch.

## Decision

**Use a temporary dual-format, JSON-authoritative expansion stage.** Expand
only an explicitly selected derivative or a separately approved own artifact.
Keep the original JSON payloads, metadata, import markers, label/model
idempotency, and existing recovery exceptions unchanged. Dual-write derived
little-endian float32 BLOBs on expanded own append/upsert, rewrite, adoption,
and recovery paths; do not implicitly expand old artifacts.

**Rehearse through one standing `just migrate` entry.** The default copies a
consistent derivative, expands and verifies it, and reports the result. Live
apply requires a separate exact per-artifact `--approve` decision. Unsafe copy,
failed verification, malformed input, or failed expansion aborts without a
partial source change; failed derivative verification blocks apply and the
later switch.

**Preserve mixed deployment and foreign ownership.** Production reads use the
current JSON in old and expanded artifacts. Missing or stale derived values are
resynchronized from current JSON only through approved migration. Foreign
artifacts are never written; their owner and row count are reported and
backlog failures remain advisory.

**Gate any later switch on offline evidence.** The named `issue-181-parity-v1`
fixture and its committed report provide ordered-ID, paired-cosine, Q4-B,
failure-atomicity, and frozen-selection/budget checks. BLOB-authoritative
production reads, JSON removal, and Issue #182 are not approved by this
proposal.

## Consequences

The stage permits rolling deployment without changing retrieval semantics,
but it also retains two representations temporarily. A pre-expand writer can
make a derived value stale; JSON remains readable and the approved migration
is the resynchronization mechanism. Q4-B admission/budget changes are explicit
boundary outcomes, not silent equivalence; frozen selection and budget
differences remain blocking.

## Enforced by

- invariant | consistent derivative and unsafe-source abort (<lib/index-sqlite-copy.test.ts — issue-181-EXT-1>)
- invariant | transactional backfill, rollback, no-op, resynchronization, and concurrent-write preservation (<lib/index-sqlite-migrate.test.ts — issue-181-SC-2, EXT-2–EXT-5, EXT-11, BR-1>)
- invariant | derivative rehearsal, approval gate, foreign reporting, and failed-verification disposal (<scripts/migrate.test.ts — issue-181-SC-1, EXT-7, EXT-8>)
- invariant | append/upsert and rewrite/adoption/recovery dual-write (<lib/index-sqlite-write.test.ts — issue-181-SC-4>; <lib/index-sqlite-dual-write.test.ts — issue-181-SC-5>)
- invariant | mixed-schema JSON reads and empty/stale/missing derived handling (<lib/index-sqlite-compatibility.test.ts — issue-181-SC-6, EXT-6, EXT-9, EXT-10>)
- acceptance | named-fixture parity, Q4-B, atomicity, and frozen evaluation (<scripts/issue-181-acceptance.test.ts — issue-181-SC-3, SC-7, EXT-12, BR-2–BR-4>)

The complete claim-to-block account is in `docs/issue-181-claim-coverage.md`.
