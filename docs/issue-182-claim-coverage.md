# Issue #182 claim coverage

## Audit result

The groomed traceability contains 36 executable claims, three non-behavioral
constraints (BR-5, BR-10, and BR-13), and 22 scenarios. A repository-wide audit
of the committed `lib/**/*.test.ts` and `scripts/**/*.test.ts` files found at
least one `claim: issue-182-.../` block for every executable claim (36/36).
The non-behavioral constraints are not runtime claims and intentionally have
no behavioral claim block.

The unit verification repeats the claim-id loop over all 36 executable IDs;
presence of a block is a durable record check, while the realizing tests and
acceptance reports provide the behavioral evidence.

## Committed claim blocks

| Claim | Committed claim block |
|---|---|
| issue-182-SC-1 | `scripts/migrate.test.ts` — `issue-182-SC-1/1/reports-eligibility-only-when-every-gate-passes` |
| issue-182-SC-2 | `lib/index-sqlite-migrate.test.ts` — `issue-182-SC-2/2/rollback-derivative-restores-json-only-schema`; `scripts/migrate.test.ts` — cutover and rollback WAL rehearsal blocks |
| issue-182-SC-3 | `lib/index-sqlite-compatibility.test.ts` — `issue-182-SC-3/3/derived-row-reads-are-authoritative`; `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-3/3/parity-row-reads` |
| issue-182-SC-4 | `lib/index-sqlite-round-query.test.ts` — `issue-182-SC-4/3/derived-round-reads-are-authoritative`; `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-4/3/parity-round-and-full-row-reads` |
| issue-182-SC-5 | `lib/index-sqlite-compatibility.test.ts` — `issue-182-SC-5/3/full-row-reads-use-required-derived-vectors`; `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-5/3/parity-round-and-full-row-reads`; additional own-artifact, script, digest, eval, maintenance, and snapshot blocks |
| issue-182-SC-6 | `lib/index-sqlite-dual-write.test.ts` — `issue-182-SC-6/3/own-artifacts-dual-write-transactionally` |
| issue-182-SC-7 | `scripts/migrate.test.ts` — `issue-182-SC-7/3/approved-apply-writes-only-own-artifact` |
| issue-182-SC-8 | `lib/index-sqlite-query.test.ts` — `issue-182-SC-8/4/derived-row-dedupe-order-and-limit-rules-remain-unchanged`; `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-8/4/mixed-deployment-preserves-named-read-rules`; additional round, metadata, digest, eval, import, maintenance, and snapshot blocks |
| issue-182-SC-9 | `lib/index-sqlite-compatibility.test.ts` — `issue-182-SC-9/4/named-row-fixture-retains-ordered-ids`; `lib/index-sqlite-round-query.test.ts` — named-round block; `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-9/4/parity-row-reads` |
| issue-182-SC-10 | `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-10/4/q4-b-admission-and-budget-boundaries` |
| issue-182-SC-11 | `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-11/5/parity-emits-acceptance-evidence` |
| issue-182-SC-12 | `scripts/issue-182-acceptance.test.ts` — `issue-182-SC-12/5/retains-verified-rollback-media` |
| issue-182-EXT-1 | `scripts/migrate.test.ts` — `issue-182-EXT-1/E1a/unsafe-attestation-blocks-cutover` and the blocked-production-entry block |
| issue-182-EXT-2 | `scripts/migrate.test.ts` — `issue-182-EXT-2/E1b/preflight-reports-foreign-owner-and-count-without-writes` |
| issue-182-EXT-3 | `scripts/migrate.test.ts` — advisory-backlog and owner-only-apply blocks |
| issue-182-EXT-4 | `lib/index-sqlite-copy.test.ts` — source-change, busy-source, and backup-failure blocks; `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-4/E2a/unsafe-copy-aborts-without-live-changes` |
| issue-182-EXT-5 | `scripts/migrate.test.ts` — failed cutover and rollback verification blocks; `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-5/E2b/failed-rollback-verification-discards-derivative` |
| issue-182-EXT-6 | `lib/index-sqlite-compatibility.test.ts` — missing full-row, row, and round blocks; `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-6/E3a/missing-derived-value-blocks-without-fallback`; `scripts/migrate.test.ts` — preflight block |
| issue-182-EXT-7 | `scripts/migrate.test.ts` — `issue-182-EXT-7/E3a/preflight-blocks-stale-derived-values` |
| issue-182-EXT-8 | `lib/index-sqlite-compatibility.test.ts` — malformed full-row, row, and round blocks; `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-8/E3a/malformed-derived-values-abort-atomically` |
| issue-182-EXT-9 | `lib/index-sqlite-write.test.ts` — `issue-182-EXT-9/E3b/concurrent-expanded-rows-survive-canonical-baseline-rewrite`; `scripts/migrate.test.ts` and `scripts/issue-182-acceptance.test.ts` — concurrent-row blocks |
| issue-182-EXT-10 | `scripts/migrate.test.ts` — `issue-182-EXT-10/E3b/source-change-during-verification-requires-fresh-derivative` |
| issue-182-EXT-11 | `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-11/E4a/parity-blocks-ordered-id-mismatch` |
| issue-182-EXT-12 | `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-12/E5a/failed-post-deployment-verification-restores-current-original-values` |
| issue-182-EXT-13 | `scripts/issue-182-acceptance.test.ts` — `issue-182-EXT-13/E5b/damage-restores-consistent-backup-with-writers-stopped` |
| issue-182-BR-1 | `lib/index-sqlite-migrate.test.ts` — `issue-182-BR-1/BVR-1/complete-current-backfill-boundaries` |
| issue-182-BR-2 | `lib/index-sqlite-migrate.test.ts` — `issue-182-BR-2/BVR-1/current-lanes-match-current-original` |
| issue-182-BR-3 | `lib/index-sqlite-dual-write.test.ts` — `issue-182-BR-3/BVR-1/metadata-hashes-and-markers-are-preserved`; `lib/index-sqlite-migrate.test.ts` — metadata/hash/marker preservation; additional script and digest/import blocks |
| issue-182-BR-4 | `scripts/migrate.test.ts` — `issue-182-BR-4/BVR-1/verified-requires-derivative-checks-and-dual-writers` |
| issue-182-BR-6 | `lib/index-sqlite-compatibility.test.ts` and `lib/index-sqlite-round-query.test.ts` — bounded derived-cosine blocks; `scripts/issue-182-acceptance.test.ts` — `issue-182-BR-6/BVR-3/parity-row-reads` |
| issue-182-BR-7 | `lib/index-sqlite-compatibility.test.ts` and `lib/index-sqlite-round-query.test.ts` — empty-derived-row blocks; `scripts/issue-182-acceptance.test.ts` — `issue-182-BR-7/BVR-3/parity-row-reads` |
| issue-182-BR-8 | `lib/index-sqlite-compatibility.test.ts` — `issue-182-BR-8/BVR-4/full-row-parity-is-rounding-only`; `scripts/issue-182-acceptance.test.ts` — `issue-182-BR-8/BVR-4/parity-round-and-full-row-reads`; additional own-artifact, eval, maintenance, and snapshot blocks |
| issue-182-BR-9 | `scripts/issue-182-acceptance.test.ts` — `issue-182-BR-9/BVR-4/frozen-eval-reuses-workload-labels-and-corpus-hash` |
| issue-182-BR-11 | `scripts/issue-182-acceptance.test.ts` — `issue-182-BR-11/BVR-5/malformed-nonempty-vectors-abort-atomically` |
| issue-182-BR-12 | `scripts/migrate.test.ts` — passed-preflight and exact-approval blocks |
| issue-182-GUAR-1 | `scripts/issue-182-acceptance.test.ts` — `issue-182-GUAR-1/GUAR/derived-authoritative-with-original-value-rollback` |

## Evidence

- `docs/eval/issue-182-acceptance.json` and
  `docs/eval/issue-182-acceptance.md` record fixture `issue-182-parity-v1`,
  base revision `198483ffc697ad99ddc0124f671d3db196b65b1a`, accepted named
  matrices, Q4-B expectations, failure atomicity, rollback media, and frozen
  evaluation evidence.
- The frozen evaluation records decision-029 corpus and labels hash
  `cf63fd19d149f42bb31bff33533505637b1210d661f302ce9e78c56a6b8e86df` and zero
  selection/budget differences.
- The reports explicitly record `liveApplyApproved: false` and
  `liveApplyAttempted: false`; their `cutover: accepted` value is an offline
  fixture result, not deployment approval.
- The committed test blocks above cover derived row/round/full-row reads,
  transactional dual-write, preflight and foreign ownership, WAL-copy and
  rollback rehearsal, concurrent writes, failure atomicity, and frozen eval.

## Non-behavioral dispositions

| Claim | Disposition |
|---|---|
| issue-182-BR-5 | Internal four-byte little-endian codec/direct-decode constraint, verified by the shared codec tests; it is not an actor-observable behavior claim. |
| issue-182-BR-10 | Verification obligation carried by the named-matrix, concurrency, failure, and rollback test units; it is not a separate system behavior. |
| issue-182-BR-13 | Repository quality gate (`npm run verify`); it remains a verification constraint and is not claimed as green while the gates below are red. |

## Durable finding dispositions

- Decision 033 now records derived-authoritative reads on expanded artifacts,
  original JSON retention and transactional dual-write, fail-closed required
  derived values, derivative-only rehearsal/rollback, and separate live
  approval. Its ownership, discovery, recovery, and scoring invariants remain
  unchanged.
- Decision 035 is reconciled as a proposed compatible-expansion decision with
  the Issue #182 read authority and offline evidence boundary. It does not
  approve live apply, production cutover, JSON removal, or #183.
- The durable WAL-copying, attestation, dual-write, concurrent-source,
  failure-atomicity, rollback-media, and frozen-eval findings are promoted
  into decisions 033/035 and the committed claim blocks rather than left only
  in task-local notes.

## Gate evidence and requirement conflict

The unit-011 diagnostic gates did not produce a green full repository gate:

- `npm run verify` exited 1 after typecheck passed. Biome reported the
  documented pre-existing import-order finding in
  `scripts/issue-181-acceptance.ts`; Knip passed when run separately.
- `npm run test:coverage` exited 1 with the documented Issue #181 acceptance
  failure (`cutover=blocked`; the established retrieval anchor is
  `orderedIdsEqual=false`). The run also emitted a worker-fork timeout; the
  isolated `scripts/issue-181-acceptance.test.ts` run reproduced the acceptance
  assertion without that timeout, so the timeout is classified as
  load-sensitive infrastructure rather than a new product regression.
- No Issue #181 test, source file, or expectation was weakened or hidden to
  make the gate green. Because this unit explicitly requires full repository
  gates to pass, these pre-existing red results are a requirement blocker and
  require a separately approved scope/plan resolution rather than silent
  expansion.

## Evidence boundaries and unverified risks

- The acceptance evidence is an offline named-fixture probe, not a live
  production-corpus or live-database certification. No live apply, production
  cutover, or JSON retirement is approved or performed.
- A pre-expand JSON-only writer can leave derived values missing or stale.
  Expanded required reads fail without fallback for missing/malformed values;
  approved migration and preflight verification are required before cutover.
- Coverage timing can be load-sensitive. The isolated acceptance reproduction
  and the coverage worker timeout are reported separately from the known
  Issue #181 acceptance failure.
- Any claim outside the groomed traceability remains unverified and must not
  be inferred from the presence of a green focused test or from this account.
