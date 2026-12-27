# Issue #181 claim coverage

## Audit result

The Issue #181 groomed traceability contains 23 executable claims and four
non-behavioral claims. The focused executable audits full `scenario:`
continuation blocks against the realizing test title, scenario name, and
falsifier/assertion anchors. Legacy blocks are reported separately as
`INSPECTION_ONLY_LEGACY_BLOCKS`; semantic Given/When/Then-to-assertion walks
are inspection evidence, not automated proof. The committed claim blocks below
are the durable claim record.

A repository-wide claim grep also resolves five remediation claim families
added after the groomed traceability: EXT-13 (derivative aliases), EXT-14
(rowid-aware revalidation), EXT-15 (backlog outcomes), EXT-16 (atomic
migration reports), and EXT-17 (atomic acceptance reports); plus the
round-2/round-3 review remediation families R2-F1 (symlinked alias roots),
R2-F2 (post-apply revalidation and gate derivation), R2-F4 (backlog clear
failure reporting), R3-F1 (mixed-root atomic-temp alias rejection), and
R3-F2 (thrown post-apply verification closes the gates). They are additional
remediation evidence, not silently reclassified as groomed claims.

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

### Additional remediation claim blocks

| Claim | Committed claim block |
|---|---|
| issue-181-EXT-13 | `lib/index-sqlite-copy.test.ts` — `issue-181-EXT-13/E4/copy-rejects-artifact-aliases`; `scripts/migrate.test.ts` — `issue-181-EXT-13/E4/cli-rejects-own-foreign-artifact-aliases` |
| issue-181-EXT-14 | `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-14/E4d/rowid-reordering-triggers-expansion-retry`; `scripts/migrate.test.ts` — `issue-181-EXT-14/E4d/cli-rowid-reordering-revalidates-source` |
| issue-181-EXT-15 | `lib/foreign-backlog.test.ts` — `issue-181-EXT-15/E4a/clear-only-completed-own-entry`; `lib/script-config.test.ts` — `issue-181-EXT-15/E4b/transient-report-preserves-backlog`; `scripts/migrate.test.ts` — `issue-181-EXT-15/E4c/rehearsal-preserves-backlog`, `issue-181-EXT-15/E4d/invalid-apply-preserves-backlog`, `issue-181-EXT-15/E4e/failed-verification-preserves-backlog`, and `issue-181-EXT-15/E4f/successful-apply-clears-own-only` |
| issue-181-EXT-16 | `scripts/migrate.test.ts` — `issue-181-EXT-16/E3b/post-commit-report-and-cleanup-failure` |
| issue-181-EXT-17 | `scripts/issue-181-acceptance.test.ts` — `issue-181-EXT-17/E5b/atomic-report-snapshots` |
| issue-181-R2-F1 | `lib/index-sqlite-copy.test.ts` — `issue-181-R2-F1/symlinked-parent-cannot-alias-live-sidecars`, `issue-181-R2-F1/symlinked-parent-foreign-artifact-disjoint` |
| issue-181-R2-F2 | `scripts/migrate.test.ts` — `issue-181-R2-F2/post-apply-revalidation-gates-backlog-and-current`, `issue-181-R2-F2/post-apply-revalidation-passes-clears-backlog`; `lib/index-sqlite-migrate.test.ts` — `issue-181-R2-F2/noop-revalidates-concurrent-json-writer`, `issue-181-R2-F2/noop-still-takes-write-lock` |
| issue-181-R2-F4 | `scripts/migrate.test.ts` — `issue-181-R2-F4/post-apply-backlog-clear-failure-is-reported` |
| issue-181-R3-F1 | `lib/index-sqlite-copy.test.ts` — `issue-181-R3-F1/mixed-root-atomic-temp-alias-rejected` |
| issue-181-R3-F2 | `scripts/migrate.test.ts` — `issue-181-R3-F2/thrown-post-apply-verification-closes-gates` (the returned-failure case also asserts `applyAllowed`/`formatSwitchBlocked` under `issue-181-R2-F2/post-apply-revalidation-gates-backlog-and-current`) |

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
| issue-181-BR-6 | Developer quality gate: the required final `npm run verify && git diff --check && git diff --cached --check` is run for unit-007. |
| issue-181-DATA-1 | Internal codec contract, not an operator behavior claim: unit-002's committed migration tests check nullable BLOB storage, zero-length empty values, little-endian float32 lanes, and malformed-byte rejection. |
| issue-181-GUAR | Value statement rather than a separate runtime claim: its observable components are SC-6 JSON-authoritative mixed reads and SC-7 separately approved expansion. |

## Durable-finding dispositions

- Decision 033 receives only the temporary Issue #181 dual-format,
  JSON-authoritative amendment; its ownership, discovery, recovery, and
  scoring invariants remain unchanged.
- The durable remediation findings are promoted as proposed decision 035:
  consistent and alias-safe derivatives, bounded and rowid-aware revalidation,
  rehearsal-first approval, mixed-schema dual writes and resynchronization,
  outcome-correct backlog handling, atomic reports, foreign read-only behavior,
  and offline acceptance gating.
- The unit-004/006/009 decisions preserve decisions 005/006/007/013/015/023/
  024/025/032; no scope-lock invariant is changed.
- The unit-007 fixture name `issue-181-parity-v1` and base revision
  `763ae0bc71169f51ede7b4dc601c303fb6bade43` are recorded in the committed
  acceptance report rather than left as an undocumented choice.

## Accepted risks and tail-account inputs

- No live database apply, BLOB-authoritative production read path, JSON
  retirement, or Issue #182 implementation is performed or approved by unit-007.
  Unit-008 remains a separately gated remote-transition unit; unit-007 performs
  no push, PR comment, or other remote transition. A rehearsal, push, PR comment,
  or merge is not live apply approval.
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

The plan's recorded estimate was 19 existing files and approximately 1,300
changed lines. At the unit-007 starting commit `0149a8f6c28db91432840937ffc2c73b4795c625`,
the external `git diff --shortstat 763ae0bc71169f51ede7b4dc601c303fb6bade43..0149a8f6c28db91432840937ffc2c73b4795c625`
reported `30 files changed, 5007 insertions(+), 46 deletions(-)`; excluding the
script-owned plan file, it reported `29 files changed, 4846 insertions(+), 46
deletions(-)`. The actual starting diff therefore exceeded the estimate in both
file count and changed-line count. The earlier draft's 16-file/800–1,200-line
and 23-file/3,425-line figures did not describe this starting diff and are
superseded by these measurements.

Unit-007 is limited to documentation and generated-report reconciliation. Its
final tracked diff, including the script-owned completion mark, is measured at
the unit commit. The required final gate is
`npm run verify && git diff --check && git diff --cached --check`.
