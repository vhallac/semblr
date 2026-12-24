# 005 — Short-lock merge model for reindexing

**Status:** accepted (amended for SQLite — PR #174 R5.F1: single-writer transaction contract replaces the lockfile merge protocol; PR #177 R4.F3: bounded recovery before fail-fast; see Amendments)

## Context
Reindexing sweeps (migration, digest-all) rewrite the entire `index.csv` after potentially minutes of re-embedding work with thousands of API calls. The original approach held no lock during the re-embed phase and then did a bare `fs.writeFileSync` for the final write — a concurrent session appending rows during the re-embed window would have its rows clobbered by the sweep's write, while the sweep's result could also be clobbered by a session's atomic rename. A whole-RMW lock would have blocked live sessions for the entire re-embed duration, which is unacceptable.

## Decision
**Short-lock merge** instead of whole-RMW lock:
1. The re-embed loop (minutes, thousands of API calls) runs **outside the lock**.
2. Only the final merge phase acquires `index.csv.lock` (same protocol as `appendLineWithLock`: wx-create, retry/backoff, stale takeover).
3. Inside the lock: re-read the index, merge appended lines by exact-string set-difference, write tmp + atomic rename, release.
4. **Fail-fast** on lock exhaustion — no bare-append fallback for a wholesale rewrite.

The residual window narrows to the few-second merge phase. A session appending during that phase waits on the same lock and lands after the rename. Live sessions never block during the re-embed phase.

## Consequences
- Live sessions are never blocked during long re-embedding runs.
- The merge phase is short (seconds) and uses the same locking protocol as normal appends.
- Lock exhaustion is a hard error (suggest re-run), not a silent data-loss path.
- The merge-by-set-difference approach means appends during the re-embed phase are correctly incorporated.

## Amendment (issue #158 — SQLite artifact; PR #174 R5.F1)

**The lockfile merge protocol is retired for the SQLite artifact; the
short-lock merge model survives as API-boundary semantics** (decision 033).

`index.csv.lock` (wx-create, retry/backoff, stale takeover) and the tmp +
atomic rename of the merge write no longer exist for the store. The merge
phase runs as a **single-writer transaction** on the host's own artifact
(`BEGIN IMMEDIATE`, re-read committed rows, merge, `COMMIT`); SQLite
serializes writers itself, so no lockfile is needed.

The accepted invariants are preserved:

1. The re-embed phase (minutes, thousands of API calls) runs **outside** the
   serialization; only the merge phase is serialized.
2. The merge phase is short (seconds) and remains a read-merge-write of the
   store, never a wholesale clobber of concurrent work.
3. **Fail fast when failure is inevitable.** Potentially transient write
   contention may use bounded retries or waits; once the deadline expires,
   fail promptly with an actionable error suggesting re-run. Non-retryable
   failures fail immediately; there is no bare-append fallback for a
   wholesale rewrite.

Live sessions are never blocked during the re-embed phase; the residual
window is the few-second merge transaction.

## Amendment (PR #177 review round 4 — R4.F3)

**Fail fast when failure is inevitable, not when the first contention error
appears.** Potentially transient failures may use bounded retries or waits.
For SQLite write contention, the established 30-second busy timeout is the
permitted recovery window; once that deadline expires, fail promptly with an
actionable error. Non-retryable failures fail immediately. This clarifies
invariant 3 above and does not permit a bare-append fallback or a wholesale
clobber of concurrent work.
