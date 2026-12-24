---
guard: |
  STOP — READ BEFORE TOUCHING ANYTHING

  This plan is managed by the **large-task-slicing** skill.

  - Do NOT hand-edit `task_plan.md`; all plan changes go through `plan.py`
    (see the large-task-slicing skill for the exact commands and repair procedure).
  - `findings.md` and `progress.md` are free-form and hand-edited.
  - This file is protected: `plan.py` recreates it if it is ever deleted.
---
# PR 184 round-1 remediation

## Goal memory

Final artefacts: remediate PR #184 round-1 findings F1-F6 on feature/181-compatible-blob in /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob, with one coherent commit per unit, externally anchored regression tests, and emitted claim blocks.
Source inputs: PR #184 round-1 review range 763ae0b..e395a638; design decisions 010, 015, 023, 025, 033, and 035; the existing PR worktree and its test surfaces.
Quality expectations: no new red relative to 763ae0b; recorded green baseline 71 files/1,100 tests; run each unit verify and applicable commit gates; record verbatim evidence and falsifier outcomes in .todo/progress.md.
Must not lose: JSON-authoritative retrieval, own-shard writes and foreign read-only behavior, merged reads, recovery exceptions, separate live approval, advisory backlog-failure semantics, and ranking semantics. U1 remains declined. No live production apply, BLOB-authoritative reads, JSON removal, Issues #182/#183, production-corpus certification, or unrelated refactoring. No push, PR comment, or other remote transition without separate explicit user approval.

## Bounds

Work unit: exactly one coherent plan unit per agent round and exactly one commit after plan.py complete; stop immediately on a blocked unit or failed verification.
Stop rule: the supervisor dispatches one unit at a time through unit-007, then stops before unit-008 for user review and explicit remote-transition approval.
Verification per unit: run the contract verify command from /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob, run every declared falsifier, record verbatim output and outcomes, and require no new red relative to 763ae0b.

## Work units
- [x] unit-001 — F1 derivative isolation
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: scripts/migrate.ts, scripts/migrate.test.ts, lib/index-sqlite-copy.ts, lib/index-sqlite-copy.test.ts, .todo/findings.md#extra-information.
  - scope: Reject own/foreign main, sidecar, lock, and temp derivative aliases in both CLI and copy surfaces. Apply the scope lock must-not-change constraints; use minimal alias rejection rather than requiring derivatives outside the rounds directory.
  - output: Derivative-alias rejection in CLI and copy surfaces with regression tests and claim issue-181-EXT-13 emitted above the realizing tests; one coherent unit commit.
  - verify: for f in scripts/migrate.test.ts lib/index-sqlite-copy.test.ts; do grep -q "claim: issue-181-EXT-13/" "$f" || exit 1; done && npm test -- scripts/migrate.test.ts lib/index-sqlite-copy.test.ts
  - falsify: input: sidecar alias: own and foreign sidecar-alias inputs are rejected without creating the derivative.
  - added 2026-12-24T21:42:24Z: appended at tail
  - blocked 2026-12-24T21:48:18Z [test]: npm run verify failed in unrelated lib/round-capture.test.ts perf smoke: AssertionError: expected 537 to be less than 500; unit-001 verify and sidecar-alias falsifier completed, but the full repository gate is red.
  - done 2026-12-24T23:04:55Z: Declared verify after guard restoration: 2 test files passed, 36 tests passed. Repository gate: typecheck, lint, and knip passed; unrelated round-capture performance smoke reported expected 537 to be less than 500, and the operator approved the extra 37 ms as timing drift under medium system load.
    falsify-outcome: sidecar alias: 12 expected own/foreign WAL, SHM, and journal alias failures; verify exit 1; guard restored and declared verify passed again
- [x] unit-002 — F6 bounded fingerprinting
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: lib/index-sqlite-copy.ts, lib/index-sqlite-copy.test.ts, .todo/findings.md#extra-information. F6 memory bound requires user decision before this unit starts.
  - scope: Replace whole-file buffers with fixed-size descriptor/chunk hashing and add the approved large-file memory probe. Do not change fingerprint semantics beyond bounding memory; claim-block emission waits for the F6 threshold decision.
  - output: Bounded-memory fingerprinting with the approved large-file RSS probe and realizing claim block; one coherent unit commit.
  - verify: npm test -- lib/index-sqlite-copy.test.ts
  - falsify: mutation: whole-file fingerprint: reintroducing whole-file reads at the fingerprint read site fails the approved large-file RSS probe.
  - added 2026-12-24T21:42:24Z: appended at tail
  - done 2026-12-24T23:07:27Z: Declared verify: Test Files 1 passed (1); Tests 17 passed (17). Repository gate: typecheck, lint, and knip passed; Test Files 71 passed (71); Tests 1125 passed (1125); coverage statements 91.42%, branches 84.02%, functions 92.81%, lines 92.87%. F6 probe used sparse 64 MiB and 585 MiB inputs in isolated child processes with a 64 MiB differential assertion and no absolute RSS ceiling.
    falsify-outcome: whole-file fingerprint: AssertionError: peak RSS differential 544530432 bytes (small 168710144, large 713240576); approved bound is 64 MiB: expected 544530432 to be less than 67108864; falsifier exit 1; chunked implementation restored and verify passed again
- [x] unit-003 — F5 retrieval-order revalidation
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: lib/index-sqlite-migrate.ts, lib/index-sqlite-migrate.test.ts, scripts/migrate.ts, scripts/migrate.test.ts, .todo/findings.md#extra-information.
  - scope: Include rowid and other retrieval tie-break inputs in expansion and CLI fingerprints so content-identical rowid reordering triggers revalidation. Preserve ranking semantics and JSON-authoritative retrieval.
  - output: Rowid-aware expansion and CLI fingerprints with regression tests and claim issue-181-EXT-14 emitted above the realizing tests; one coherent unit commit.
  - verify: for f in lib/index-sqlite-migrate.test.ts scripts/migrate.test.ts; do grep -q "claim: issue-181-EXT-14/" "$f" || exit 1; done && npm test -- lib/index-sqlite-migrate.test.ts scripts/migrate.test.ts
  - falsify: input: rowid reordering: the public content-identical reordering rewrite produces a retry.
  - falsify: mutation: omit rowid: removing rowid from the fingerprint makes the reordering regression test fail.
  - added 2026-12-24T21:42:24Z: appended at tail
  - done 2026-12-24T23:13:35Z: Declared verify (restored implementation):
    for f in lib/index-sqlite-migrate.test.ts scripts/migrate.test.ts; do grep -q "claim: issue-181-EXT-14/" "$f" || exit 1; done && npm test -- lib/index-sqlite-migrate.test.ts scripts/migrate.test.ts
     Test Files  2 passed (2)
          Tests  27 passed (27)
    Repository gate:
    npm run verify
     Test Files  71 passed (71)
          Tests  1127 passed (1127)
    Statements   : 91.44% ( 5245/5736 )
    Branches     : 84.04% ( 3260/3879 )
    Functions    : 92.81% ( 892/961 )
    Lines        : 92.89% ( 4708/5068 )
    falsify-outcome: rowid reordering:  Test Files  1 passed (1); Tests  1 passed | 5 skipped (6)
    falsify-outcome: omit rowid: AssertionError: expected 0 to be greater than 0;  Test Files  1 failed (1); Tests  1 failed | 5 skipped (6); falsifier exit 1; rowid fingerprint restored and declared verify passed again
- [x] unit-004 — F4 backlog outcome semantics
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: scripts/migrate.ts, scripts/migrate.test.ts, lib/foreign-backlog.ts, lib/foreign-backlog.test.ts, lib/script-config.ts, lib/script-config.test.ts, .todo/findings.md#extra-information.
  - scope: Preserve the own and unrelated backlog entries through rehearsal and every failure; clear only the completed own entry after successful approved apply. Preserve advisory backlog-failure semantics and other scripts behavior.
  - output: Outcome-correct backlog mutation with regression tests and claim issue-181-EXT-15 emitted above the realizing tests; one coherent unit commit.
  - verify: for f in scripts/migrate.test.ts lib/foreign-backlog.test.ts lib/script-config.test.ts; do grep -q "claim: issue-181-EXT-15/" "$f" || exit 1; done && npm test -- scripts/migrate.test.ts lib/foreign-backlog.test.ts lib/script-config.test.ts
  - falsify: mutation: early backlog clear: moving the own-entry clear before approved apply fails the rehearsal, failure, and unrelated-entry preservation tests.
  - added 2026-12-24T21:42:24Z: appended at tail
  - done 2026-12-24T23:20:26Z: Declared verify: for f in scripts/migrate.test.ts lib/foreign-backlog.test.ts lib/script-config.test.ts; do grep -q "claim: issue-181-EXT-15/" "$f" || exit 1; done && npm test -- scripts/migrate.test.ts lib/foreign-backlog.test.ts lib/script-config.test.ts — Test Files 3 passed (3); Tests 45 passed (45). Full repository gate: npm run verify — Test Files 71 passed (71); Tests 1134 passed (1134); Statements 91.45% (5254/5745); Branches 84.07% (3269/3888); Functions 92.83% (894/963); Lines 92.9% (4717/5077). No new red relative to 763ae0b.
    falsify-outcome: early backlog clear: rehearsal, unapproved-apply, and failed-verification preservation tests failed (3 failed | 41 passed (44)); exit 1; post-apply clear restored completely and declared verify passed again
- [x] unit-009 — F3 report atomicity and commit truth
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: scripts/migrate.ts, scripts/migrate.test.ts, scripts/issue-181-acceptance.ts, scripts/issue-181-acceptance.test.ts, lib/atomic-write.ts, lib/atomic-write.test.ts, .todo/findings.md#extra-information.
  - scope: Reuse lib/atomic-write.ts for durable reports and distinguish post-commit report/cleanup errors as applied. Same-target reports remain latest-run snapshots; atomic rename prevents torn reads rather than merging concurrent reports.
  - output: Atomic durable reports and truthful post-commit status with regression tests and claims issue-181-EXT-16 and issue-181-EXT-17 emitted above the realizing tests; one coherent unit commit.
  - verify: for c in EXT-16 EXT-17; do grep -q "claim: issue-181-$c/" scripts/migrate.test.ts scripts/issue-181-acceptance.test.ts || exit 1; done && npm test -- scripts/migrate.test.ts scripts/issue-181-acceptance.test.ts lib/atomic-write.test.ts
  - falsify: input: post-commit report failure: injected report/cleanup failure after commit preserves the prior complete report and reports the committed state accurately.
  - added 2026-12-24T21:42:43Z: placed after unit-004
  - done 2026-12-24T23:25:58Z: Declared verify (restored implementation):
    for c in EXT-16 EXT-17; do grep -q "claim: issue-181-$c/" scripts/migrate.test.ts scripts/issue-181-acceptance.test.ts || exit 1; done && npm test -- scripts/migrate.test.ts scripts/issue-181-acceptance.test.ts lib/atomic-write.test.ts
     Test Files  3 passed (3)
          Tests  37 passed (37)
    
    Declared falsifier (post-commit report failure):
    npm test -- scripts/migrate.test.ts -t "preserves the prior report and applied status after post-commit failures"
    AssertionError: expected 'partial' to be '{\n  "mode": "apply",\n  "status": "p…' // Object.is equality
     Test Files  1 failed (1)
          Tests  1 failed | 25 skipped (26)
    Command exited with code 1
    
    Repository gate:
    npm run verify
     Test Files  71 passed (71)
          Tests  1136 passed (1136)
    Statements   : 91.61% ( 5280/5763 )
    Branches     : 84.01% ( 3284/3909 )
    Functions    : 93.15% ( 898/964 )
    Lines        : 93.12% ( 4743/5093 )
    falsify-outcome: post-commit report failure: AssertionError expected 'partial' instead of the prior complete report; Test Files 1 failed (1), Tests 1 failed | 25 skipped (26), Command exited with code 1; atomic publication restored and declared verify passed again
- [-] unit-005 — F3 report atomicity and commit truth
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: scripts/migrate.ts, scripts/migrate.test.ts, scripts/issue-181-acceptance.ts, scripts/issue-181-acceptance.test.ts, lib/atomic-write.ts, lib/atomic-write.test.ts, .todo/findings.md#extra-information.
  - scope: Reuse lib/atomic-write.ts for durable reports and distinguish post-commit report/cleanup errors as applied. Same-target reports remain latest-run snapshots; atomic rename prevents torn reads rather than merging concurrent reports.
  - output: Atomic durable reports and truthful post-commit status with regression tests and claims issue-181-EXT-16 and issue-181-EXT-17 emitted above the realizing tests; one coherent unit commit.
  - verify: for c in EXT-16 EXT-17; do for f in scripts/migrate.test.ts scripts/issue-181-acceptance.test.ts; do grep -q "claim: issue-181-$c/" "$f" || exit 1; done; done && npm test -- scripts/migrate.test.ts scripts/issue-181-acceptance.test.ts lib/atomic-write.test.ts
  - falsify: input: post-commit report failure: injected report/cleanup failure after commit preserves the prior complete report and reports the committed state accurately.
  - added 2026-12-24T21:42:25Z: appended at tail
  - cancelled 2026-12-24T21:42:43Z: Mechanical plan-creation correction before execution: the nested claim/file grep required both EXT-16 and EXT-17 in both test files, exceeding the approved requirement that each claim be present in its realizing test. Output and scope are unchanged.
- [x] unit-006 — F2 claim fidelity
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: .todo/specs/issue-181.feature, scripts/issue-181-acceptance.ts, scripts/issue-181-acceptance.test.ts, scripts/audit-issue-181-claims.ts, scripts/audit-issue-181-claims.test.ts, docs/issue-181-claim-coverage.md, docs/eval/issue-181-acceptance.json, docs/eval/issue-181-acceptance.md.
  - scope: Stage derived scenarios in .todo/specs/issue-181.feature; correct EXT-1, BR-1, SC-4/EXT-9, EXT-7, and SC-3/SC-7/EXT-12 mappings; add direct SC-3 retention/metadata evidence; replace presence counting with scenario-step/falsifier auditing. Label semantic Given/When/Then-to-assertion walks as inspection evidence, not automated proof.
  - output: Claim-to-scenario fidelity, direct SC-3 evidence, focused claim-audit executable and tests, and corrected claim mappings; one coherent unit commit.
  - verify: npm test -- scripts/audit-issue-181-claims.test.ts scripts/issue-181-acceptance.test.ts && ./node_modules/.bin/tsx scripts/audit-issue-181-claims.ts
  - falsify: input: invalid claim mapping: a legacy or sibling-test claim mapping fails the audit.
  - added 2026-12-24T21:42:25Z: appended at tail
  - done 2026-12-24T23:34:46Z: Declared verify (restored implementation):
    npm test -- scripts/audit-issue-181-claims.test.ts scripts/issue-181-acceptance.test.ts && ./node_modules/.bin/tsx scripts/audit-issue-181-claims.ts
     Test Files  2 passed (2)
          Tests  9 passed (9)
    FULL_SCENARIO_BLOCKS=18
    INSPECTION_ONLY_LEGACY_BLOCKS=27
    SCENARIO_RULES=18
    SEMANTIC_GIVEN_WHEN_THEN_WALKS=inspection-evidence-not-automated-proof
    CLAIM_FIDELITY_AUDIT=PASS
    
    Declared falsifier (invalid legacy EXT-12 claim mapping):
    FULL_SCENARIO_BLOCKS=17
    INSPECTION_ONLY_LEGACY_BLOCKS=28
    SCENARIO_RULES=18
    SEMANTIC_GIVEN_WHEN_THEN_WALKS=inspection-evidence-not-automated-proof
    ERROR: issue-181-EXT-12/E5a/blocks-cutover-for-any-ordered-id-difference: legacy scenario record; full Given/When/Then steps are required
    falsifier exit: 1
    
    Repository gate:
    npm run verify
     Test Files  72 passed (72)
          Tests  1140 passed (1140)
    Statements   : 91.33% ( 5442/5958 )
    Branches     : 83.78% ( 3384/4039 )
    Functions    : 93.21% ( 921/988 )
    Lines        : 92.81% ( 4884/5262 )
    falsify-outcome: invalid claim mapping: legacy EXT-12 mapping failed with the named legacy scenario error (exit 1); restored declared verify passed
- [x] unit-007 — Documentation and final gate
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: README.md, design/decisions/035-compatible-sqlite-blob-expansion.md, docs/issue-181-claim-coverage.md, docs/eval/issue-181-acceptance.json, docs/eval/issue-181-acceptance.md, .todo/findings.md, .todo/progress.md.
  - scope: Reconcile README, decision 035, claim-coverage documentation, and generated acceptance reports with the implemented behavior. Record estimate-versus-actual and promote only durable findings before the tail; do not make remote transitions.
  - output: Reconciled durable documentation and acceptance artifacts, estimate-versus-actual and claim-grep records, full verification evidence, and one coherent unit commit.
  - verify: npm run verify && git diff --check && git diff --cached --check
  - falsify: none: documentation and final-gate unit; the declared repository gate and diff checks are the external verification.
  - added 2026-12-24T21:42:25Z: appended at tail
  - done 2026-12-24T23:38:43Z: npm run verify && git diff --check && git diff --cached --check
    Checked 141 files in 392ms. No fixes applied.
     Test Files  72 passed (72)
          Tests  1140 passed (1140)
    Statements   : 91.33% ( 5442/5958 )
    Branches     : 83.78% ( 3384/4039 )
    Functions    : 93.21% ( 921/988 )
    Lines        : 92.81% ( 4884/5262 )
- [ ] unit-008 — Tail: push and PR account
  - input: Working directory: /home/vedat/work/personal/semblr-wt/issue-181-compatible-blob. Inputs: all completed unit evidence in .todo/progress.md, .todo/findings.md#extra-information, and explicit user approval for this remote transition.
  - scope: Execute only after units 001-007 are done and the user separately approves this unit. Push feature/181-compatible-blob and comment on PR #184 with one short entry per finding F1-F6; make no other remote transition.
  - output: Pushed remediation commits and a fetched PR #184 comment referencing every F1-F6 finding; final plan archival through plan.py.
  - verify: gh pr view 184 --json url,comments,headRefName
  - falsify: none: remote tail unit; fetched PR URL and comment are the verification and failure injection would create unwanted remote state.
  - added 2026-12-24T21:42:25Z: appended at tail
