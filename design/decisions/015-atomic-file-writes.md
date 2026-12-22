# 015 — Atomic file writes: tmp+rename

**Status:** accepted (amended by issue #158 and PR #177 R3.F6 — SQLite transactional journals replace tmp+rename for embedding and BM25 artifacts; tmp+rename remains for non-DB files)

## Context
Multiple write paths in semblr used in-place `fs.writeFileSync` — including index rewrites and round file writes. An in-place write can produce a partial file visible to concurrent readers, and a crash mid-write leaves a corrupted file. The `appendLineWithLock` function already used tmp+rename inside a lockfile protocol.

## Decision
**All durable non-DB writes use tmp+rename, never in-place overwrite.** The pattern is: write to a temporary file, then `fs.rename(tmp, target)` — an atomic operation on the same filesystem. This applies to:

- Index rewrites for non-DB artifacts (short-lock merge, 005).
- Round file writes (`writeRoundEmbedding` closure in digest-all).
- Tool-index writes.
- Any future non-DB path that writes a file that concurrent readers may open.

SQLite artifacts instead use short transactions and SQLite's journal: `index.<hostId>.sqlite` and `index.bm25.<hostId>.sqlite`. In-place `writeFileSync` remains banned for non-DB files larger than trivial config writes.

## Consequences
- Concurrent readers never see a partial non-DB file or uncommitted SQLite rows.
- A crash mid-write leaves either the old non-DB file intact or the new file complete; SQLite artifacts retain the last committed state — never a corrupted intermediate.
- The `fsImpl` seam (dependency-injected filesystem interface) is needed for testing: ESM `vi.spyOn` cannot intercept `node:fs` namespace exports.
- Tests assert that in-place writes of non-DB `.json` paths never occur; tmp+rename pairing is verified by spying on the injected filesystem.

## Amendment (issue #158 and PR #177 R3.F6 — SQLite artifacts)

tmp+rename is replaced by SQLite's transactional journal for SQLite
artifacts (`index.<hostId>.sqlite` and `index.bm25.<hostId>.sqlite`):

- **Atomicity comes from the database.** Every write path (appends, the
  import, wholesale rewrites) runs in a transaction; an interrupted write
  leaves the store equal to the last committed state, and concurrent readers
  never see uncommitted rows. A partially written artifact file is treated as
  corrupt by the recovery path and discarded — never read.
- **The lockfile protocol goes with it.** The CSV-era `appendLineWithLock`
  (lockfile + tmp+rename per append) is retired for the DB artifact; SQLite
  serializes writers itself.
- **Sidecars are recognized, never written as artifacts.** The `-wal`,
  `-shm`, and `-journal` files SQLite may produce beside the database are
  excluded from artifact discovery and removed together with the artifact
  on discard.

The rule stands unchanged for every non-DB file: tool-index writes, round-file
writes, and stats flushes still use tmp+rename (or their existing atomic
surface). Both SQLite artifact families use the transactional-journal rule above.
In-place `writeFileSync` remains banned for non-DB files larger than trivial config writes.