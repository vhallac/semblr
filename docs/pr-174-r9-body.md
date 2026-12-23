## Memory and scope — PR #174 R9

- **Published scope amendment:** [issue #158 comment 7971932235](https://github.com/vhallac/semblr/issues/158#issuecomment-7971932235) and [PR #174 comment 7971933889](https://github.com/vhallac/semblr/pull/174#issuecomment-7971933889).
- **Temporary acceptance (R9.F1):** the merged pending scan's metadata heap remains accepted for now; this change does not remediate that scan.
- **Inline recovery (R9.F2):** the own-artifact label guard now reads only `file_path` and `model` for exact pending `:prompt`, `:response`, and `:summary` candidates and current/legacy models. It does not fetch unrelated rows or vector payloads.
- **Deferred and out of scope:** offline, eval, import, and maintenance full-row paths are deferred for individual later treatment; legacy adoption and BM25 are out of scope.
- **Focused verification:** unit-001 passed 3 test files and 42 tests, including the unrelated-row regression and claim-block grep.
- **Full gate:** `npm run verify` passed typecheck, lint, knip, and coverage; 65 test files and 1,067 tests passed. Coverage was 92.33% statements, 85.47% branches, 93.06% functions, and 93.65% lines.
- **Real-store inline recovery memory measurement:** unrun — no declared measurement command or harness was available in the unit inputs or repository scripts; no new heap bound is claimed.
