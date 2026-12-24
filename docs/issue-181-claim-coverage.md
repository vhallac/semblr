# Issue #181 claim coverage

## Audit result

The Issue #181 groomed traceability contains 23 executable claims and four
non-behavioral claims. The focused executable audits full `scenario:`
continuation blocks against the realizing test title, scenario name, and
falsifier/assertion anchors. Legacy blocks are reported separately as
`INSPECTION_ONLY_LEGACY_BLOCKS`; semantic Given/When/Then-to-assertion walks
are inspection evidence, not automated proof. The staging feature remains in
`.todo/specs/issue-181.feature` and is not a committed claim record.

| Claim | Committed claim block |
|---|---|
| issue-181-SC-1 | `scripts/migrate.test.ts` — `issue-181-SC-1/1/consistent-derivative-rehearsal` |
| issue-181-SC-2 | `lib/index-sqlite-migrate.test.ts` — `issue-181-SC-2/2/transactional-additive-backfill-preserves-originals` |
| issue-181-SC-3 | `scripts/issue-181-acceptance.test.ts` — `issue-181-SC-3/3/runs-the-named-fixture-a-b-atomicity-q4-b-and-frozen-golden-acceptance-probes` (direct `report.verification` assertions) |
| issue-181-SC-4 | `lib/index-sqlite-write.test.ts` — `issue-181-SC-4/4/writes-original-and-derived-values-for-expanded-appends-and-upserts` |
| issue-181-SC-5 | `lib/index-sqlite-dual-write.test.ts` — `issue-181-SC-5/4/dual-writes-rewrite-adoption-and-recovery-through-an-expanded-own-artifact` |
| issue-181-SC-6 | `lib/index-sqlite-compatibility.test.ts` — `issue-181-SC-6/4/mixed-old-expanded-artifacts-use-current-json` |
| issue-181-SC-7 | `scripts/migrate.test.ts` — `issue-181-SC-7/5/refuses-live-apply-without-separate-explicit-approval`; `issue-181-SC-7/5/clears-only-the-completed-own-backlog-entry-after-successful-approved-apply` |
| issue-181-EXT-1 | `lib/index-sqlite-copy.test.ts` — E1a WAL, source-change, busy-source, and copy-failure blocks; E1b bounded-fingerprint block |
| issue-181-EXT-2 | `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-2/E2a/malformed-nonempty-vector-rolls-back-completely` |
| issue-181-EXT-3 | `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-3/E2b/current-blobs-are-a-byte-identical-no-op` |
| issue-181-EXT-4 | `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-4/E2c/missing-and-stale-blobs-resynchronize-from-current-json` |
| issue-181-EXT-5 | `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-5/E2d/empty-vector-remains-zero-length` |
| issue-181-EXT-6 | `lib/index-sqlite-compatibility.test.ts` — `issue-181-EXT-6/E2d/empty-derived-vector-is-skipped-at-query-time` |
| issue-181-EXT-7 | `scripts/migrate.test.ts` — `issue-181-EXT-7/E2e/reports-foreign-ownership-and-rows-without-modifying-the-foreign-artifact`; `issue-181-EXT-7/E2e/keeps-backlog-failures-advisory` |
| issue-181-EXT-8 | `scripts/migrate.test.ts` — `issue-181-EXT-8/E3a/failed-verification-discards-and-blocks` |
| issue-181-EXT-9 | `lib/index-sqlite-write.test.ts` — old-schema JSON-only and derived-write rollback blocks; `lib/index-sqlite-compatibility.test.ts` — `issue-181-EXT-9/E4a/keeps-an-unexpanded-own-artifact-json-only-without-implicit-alter` |
| issue-181-EXT-10 | `lib/index-sqlite-compatibility.test.ts` — `issue-181-EXT-10/E4b/pre-expand-json-write-remains-readable-and-stale` |
| issue-181-EXT-11 | `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-11/E4c/concurrent-commit-is-preserved-and-retried` |
| issue-181-EXT-12 | `scripts/issue-181-acceptance.test.ts` — `issue-181-EXT-12/E5a/blocks-cutover-for-any-ordered-id-difference` |
| issue-181-BR-1 | `lib/index-sqlite-migrate.test.ts` — initial-backfill, current-value no-op, and missing/stale resynchronization blocks |
| issue-181-BR-2 | `scripts/issue-181-acceptance.test.ts` — `issue-181-BR-2/BVR-2/exact-ids-and-bounded-cosine` |
| issue-181-BR-3 | `scripts/issue-181-acceptance.test.ts` — `issue-181-BR-3/BVR-3/concurrency-failure-and-rollback` |
| issue-181-BR-4 | `scripts/issue-181-acceptance.test.ts` — `issue-181-BR-4/BVR-4/q4b-and-frozen-eval` |

## Evidence boundaries

- The executable audit checks the declared full-scenario rules and their
  realizing test bodies; it does not infer semantic equivalence from keyword
  presence alone.
- SC-7's approval tests and the offline parity/Q4-B report are separate
  evidence. Their end-to-end semantic linkage remains inspection evidence,
  not an automated live-apply proof.
- Direct SC-3 evidence comes from `runIssue181Acceptance` calling
  `verifyMigration` and asserting retention, dimensions, metadata/import
  markers, empty/malformed handling, and retrieval parity in the report.

## Non-behavioral dispositions

| Claim | Disposition |
|---|---|
| issue-181-BR-5 | Process gate, not runtime behavior: neither a PR merge nor this change approves live apply; the tail account must state that explicitly. |
| issue-181-BR-6 | Developer quality gate: the required final `npm run verify` and diff checks are run for unit-008. |
| issue-181-DATA-1 | Internal codec contract, not an operator behavior claim: unit-002's committed migration tests check nullable BLOB storage, zero-length empty values, little-endian float32 lanes, and malformed-byte rejection. |
| issue-181-GUAR | Value statement rather than a separate runtime claim: its observable components are SC-6 JSON-authoritative mixed reads and SC-7 separately approved expansion. |

## Durable-finding dispositions

- Decision 033 receives only the temporary Issue #181 dual-format,
  JSON-authoritative amendment; its ownership, discovery, recovery, and
  scoring invariants remain unchanged.
- The durable unit-001/003/006/007 findings are promoted as proposed decision
  035: consistent derivatives, rehearsal-first approval, mixed-schema dual
  writes and resynchronization, foreign read-only behavior, and offline
  acceptance gating.
- The unit-004/005/006 decisions preserve decisions 005/006/007/013/015/023/
  024/025/032; no scope-lock invariant is changed.
- The unit-007 fixture name `issue-181-parity-v1` and base revision
  `763ae0bc71169f51ede7b4dc601c303fb6bade43` are recorded in the committed
  acceptance report rather than left as an undocumented choice.

## Accepted risks and tail-account inputs

- No live database apply, BLOB-authoritative production read path, JSON
  retirement, Issue #182 implementation, push, PR, or merge is performed by
  unit-008. A rehearsal or merge is not live approval.
- The committed acceptance evidence is an offline named-fixture probe, not a
  live production-corpus or live-database certification. Its maximum decoded
  BLOB paired cosine drift is `9.536742839877377e-9`; Q4-B admission changed
  from rejected to selected and budget from 199 to 200 within the accepted
  `0.00001` bound, while frozen selection/budget differences were zero in that
  fixture.
- A pre-expand JSON-only writer can leave a derived value stale or missing.
  JSON reads remain current, but approved resynchronization is required before
  any later format switch.
- Any additional claim outside the groomed traceability is unverified and must
  remain explicit in the tail account rather than being inferred from the green
  verification suite.

## Estimate versus actual

The planning estimate was approximately 16 files and 800–1,200 changed lines.
The implementation before this documentation unit had 18 files, 3,196
insertions, and 26 deletions. Including unit-008, the complete branch-to-index
diff is 23 files, 3,425 insertions, and 31 deletions. The estimate was therefore
exceeded in both file count and changed-line count, with the additional surface
confined to the approved migration, compatibility, acceptance, and documentation
work. The required final gate is `npm run verify && git diff --check`.
