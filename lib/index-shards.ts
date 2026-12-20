import * as path from "node:path";

/**
 * Index naming vocabulary (issue #149, issue #158): the round index is split
 * into one SQLite artifact per host (`index.<hostId>.sqlite`) instead of a
 * single shared `index.csv`. The CSV-era shard machinery (discovery, own-shard
 * paths, legacy rename adoption) is retired with the unit-010 CSV teardown —
 * the A-2 importer (lib/index-sqlite-adopt.ts) converts a legacy CSV on first
 * write — and what remains is the naming contract the tooling still uses:
 *
 * - the legacy `index.csv` filename (importer input);
 * - the backlog state filename (excluded from artifact discovery);
 * - shard-name helpers for scripts that report which artifacts they read.
 */

/** Legacy headerless index filename, converted by the A-2 importer on first write. */
export const LEGACY_INDEX_FILENAME = "index.csv";

/**
 * Outstanding foreign-shard backlog (issue #149, OI-8) — a state file, never
 * an artifact. It lives in the shard root next to the artifacts and is
 * excluded from artifact discovery, like the other sibling artifacts.
 */
export const FOREIGN_BACKLOG_FILENAME = "index.backlog.json";

/**
 * The shard file names of a shard set (basenames), in the given order.
 * Used by scripts that report which shards they read (issue #149).
 */
export function shardNames(shards: readonly string[]): string[] {
	return shards.map((shardPath) => path.basename(shardPath));
}

/**
 * One-line, human-readable label of a shard set: the shard file names joined
 * by commas, or "none (empty shard set)" when the set is empty (issue #149).
 */
export function describeShardSet(shards: readonly string[]): string {
	const names = shardNames(shards);
	return names.length === 0 ? "none (empty shard set)" : names.join(", ");
}
