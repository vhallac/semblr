# Issue #185 claim coverage

## Account

Issue #185 fixes a runtime resource-limit violation: both migration snapshot
paths and the verification comparison serialized whole artifacts with
`JSON.stringify`, which fails with `RangeError: Invalid string length` on the
affected ~685 MB own artifact (~20.5k rows). The fix replaces aggregate
serialization with a deterministic incremental length-framed SHA-256
fingerprint (`framedFingerprint`/`snapshotFingerprint` in
`lib/index-sqlite-migrate.ts` and `scriptSnapshotFingerprint` in
`scripts/migrate.ts`) and pairwise per-row equality (`rowsEqual` in
`scripts/migrate.ts`), preserving sorted-key canonicalization, blob/bigint
normalization, and the `file_path, label, model, rowid` / marker `id` orderings.

No aggregate artifact-sized JSON string remains in either snapshot path or in
retention/metadata verification. Live apply was not performed and remains a
separate exact per-artifact decision (issue-181 SC-7 gate unchanged).

## Claim-to-test account

| Claim | Source | Committed evidence |
|---|---|---|
| issue-185-SC-1 | Operator starts rehearsal | Rehearsal-only run: `just migrate` → `mode:"rehearse"`, `status:"passed"`, `applyAllowed:false`, `formatSwitchBlocked:false` (see command evidence below) |
| issue-185-SC-2 | Read ordered state and compute source fingerprint without artifact-sized serialization | `lib/index-sqlite-migrate.test.ts` — `issue-185-SC-2/2/bounded-fingerprint-preserves-canonical-content`; `issue-185-SC-2/2/expansion-rehearsal-avoids-aggregate-serialization`; `issue-185-SC-2/2/independent-reference-matches-framed-fingerprint-at-byte-boundaries` (24 boundary fixtures against an aggregate `Buffer.concat` reference independent of the production incremental hash); `issue-185-SC-2/2/fingerprint-canonicalization-invariants` (key-order, Uint8Array/ArrayBuffer, blob bytes, BigInt, section/row/marker ordering); `scripts/migrate.test.ts` — `issue-185-SC-2/2/scaled-rehearsal-avoids-aggregate-serialization`; `issue-185-SC-2/PR186:R2.F1/normalizes-keys-blobs-bigints-and-detects-content-ordering-changes` (direct script-helper key-order, Uint8Array/ArrayBuffer, BigInt, original-content, rowid/order, and marker equality/inequality) |
| issue-185-SC-3 | Expand and verify an isolated derivative preserving JSON, metadata, markers, retrieval | `scripts/migrate.test.ts` — `issue-185-SC-3/3/scaled-verification-preserves-content`; `issue-185-SC-3/3/real-verification-rejects-changed-content-and-markers` (real `verifyMigration` against derivatives with a changed original vector / changed import-marker row); plus existing issue-181 SC-1/SC-2/SC-3 coverage |
| issue-185-SC-4 | Revalidate source and report; own artifact unchanged | `scripts/migrate.test.ts` — `issue-185-SC-4/4/scaled-rehearsal-leaves-source-unchanged`; `issue-185-SC-4/PR186:R2.F1/compares-real-sqlite-fingerprints-across-physical-reorder-and-logical-mutations` (direct reader fingerprints: physical reorder equal; vector, rowid, and marker mutations unequal); plus existing issue-181 EXT-14/R2-F2 coverage |
| issue-185-SC-5 | Operator separately approves live apply | Existing coverage: `scripts/migrate.test.ts` — `issue-181-SC-7/5/refuses-live-apply-without-separate-explicit-approval` |
| issue-185-SC-6 | Revalidate, transactionally apply, verify | Existing issue-181 SC-2/SC-7 and BR-3 coverage; no live apply in this fix |
| issue-185-EXT-1 | Reading or normalization fails | Existing coverage: `lib/index-sqlite-migrate.test.ts` — `issue-181-EXT-2/E2a/...` and copy failure blocks |
| issue-185-EXT-2 | Expansion or derivative verification fails | Existing coverage: `scripts/migrate.test.ts` — `issue-181-EXT-8/E3a/failed-verification-discards-and-blocks`; new end-to-end: `issue-185-EXT-2/E2/real-mismatch-failure-closes-gates-and-preserves-source` (retention/metadata failure → `status` failure, exit 1, derivative disposed, apply/format-switch gates closed, source artifacts byte-identical) |
| issue-185-EXT-3 | Source changed during rehearsal | `scripts/migrate.test.ts` — `issue-185-EXT-3/PR186:R2.F1/rejects-a-source-change-during-rehearsal` (independent vector/marker source injection → exit 1, source-changed error, derivative disposed, gates closed, no live expansion, post-injection source bytes preserved); plus existing issue-181 EXT-14 rowid coverage |
| issue-185-EXT-4 | Exact approval absent | Existing coverage: issue-181 SC-7 approval-gate blocks |
| issue-185-EXT-5 | Source changed before apply | `scripts/migrate.test.ts` — `issue-185-EXT-5/PR186:R2.F1/rejects-a-source-change-before-live-apply` (independent vector/marker injection through the pre-apply seam → exit 1, pre-apply source-changed error, derivative disposed, gates closed, no live expansion/write, post-injection source bytes preserved) |
| issue-185-EXT-6 | Post-apply verification fails | Existing coverage: `scripts/issue-181-acceptance.test.ts` — `issue-181-EXT-15` and R2-F4/R3-F2 blocks |
| issue-185-GUAR | Guardrail: no aggregate artifact-sized JSON strings in migration paths | `scripts/migrate.test.ts` — `issue-185-GUAR/GUAR/scaled-rehearsal-avoids-aggregate-serialization` (injected `JSON.stringify` ceiling: 96 rows × 1024 lanes; aggregate exceeds it, every row is below it) |

## Command evidence

- `npm run verify` → 72 test files, 1198 tests passed; coverage 91.39%
  statements / 84.09% branches (80% threshold met); biome check clean.
- R2.F1 focused run: `npm test -- scripts/migrate.test.ts` → 40 tests passed.
- R2.F1 falsifiers: reversibly omitting original-vector data and then import
  markers from `scriptSnapshotFingerprint` each produced 4 failed / 36 passed
  tests, including both source-revalidation phases and direct fingerprint
  assertions; the clean source was restored after each run.
- Every emitted claim ID above is grep-verifiable in the committed test files
  (`grep -rhn "claim: issue-185" scripts/migrate.test.ts
  lib/index-sqlite-migrate.test.ts` → 14 IDs, all matching the table).
- `just migrate` (rehearsal, no apply/approve flags) → the report below is a
  **redacted schematic**, not captured output: it shows the `MigrationReport`
  shape from `scripts/migrate.ts` with all required top-level gate fields
  (`derivativeDiscarded`, `applyAllowed`, `formatSwitchBlocked`); numeric
  values other than those recorded in the artifact-mtime evidence are
  illustrative placeholders.
  ```json
  {
    "mode": "rehearse",
    "status": "passed",
    "artifactPath": "<own artifact path>",
    "derivativeDiscarded": true,
    "applyAllowed": false,
    "formatSwitchBlocked": false,
    "expansion": {
      "artifactPath": "<derivative path>",
      "expanded": true,
      "schemaAdded": false,
      "updatedRows": 20512,
      "retries": 0
    },
    "verification": {
      "passed": true,
      "retention": true,
      "dimensions": true,
      "metadata": true,
      "emptyAndMalformed": true,
      "retrieval": { "checked": true, "orderedIdsEqual": true, "maxCosineDrift": 0 },
      "errors": []
    }
  }
  ```
- Own artifact untouched: `rounds/index.cowork.sqlite` mtime (01:36:11 UTC)
  precedes the rehearsal run (01:44 UTC); report written to the isolated
  `.migrate-KZaZZb/` scratch directory, not the artifact.

## Estimate vs actual

Refined estimate was 5 files / ~350-450 changed lines. Actual: 4 files
(`lib/index-sqlite-migrate.ts`, `scripts/migrate.ts`,
`lib/index-sqlite-migrate.test.ts`, `scripts/migrate.test.ts`) plus this
document — in line with the estimate. One deviation: the full gate surfaced
two biome format errors in the unit-001/unit-002 files; fixed mechanically
(no behavior change).

## Documentation reconciliation

- No user-visible commands, env vars, or report shapes changed; README and
  VISION sections on migration are unchanged.
- `docs/issue-181-claim-coverage.md` remains the authority for inherited
  issue-181 claims; this document accounts only for issue-185 deltas.

## Unverified / boundary

- Live apply of the affected artifact: NOT performed, requires separate exact
  per-artifact approval.
- Idempotent re-run behavior on the real artifact after apply: covered by
  existing tests, not observed live.
