import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHostId } from "./host-id.ts";
import type { IndexEntryMetadata } from "./index-storage.ts";

/**
 * Per-host SQLite embedding-index artifacts (issue #158, Story A): the
 * vector index moves from CSV shards (`index.<hostId>`) to one SQLite
 * artifact per host (`index.<hostId>.sqlite`) in the rounds directory.
 *
 * Ownership and discovery inherit the shard model:
 *
 * - The host's own artifact is `index.<hostId>.sqlite`, resolved from the
 *   host id (configured `SEMBLR_HOST_ID`, else the machine name) — the same
 *   identity that names the legacy CSV shard (decision 023).
 * - The own path resolves whether or not the artifact exists: an absent
 *   artifact is created by the first write (unit-003); recovery treats an
 *   absent/corrupt artifact as empty (unit-008, D-010).
 * - Discovery lists every host's SQLite artifacts alongside the legacy CSV
 *   shards during the migration window (decision 024 exclusions apply to
 *   both formats), sorted for deterministic merge order. A missing or empty
 *   rounds directory is an empty artifact set, not an error.
 * - Classification is by filename: the own artifact is `own`, every other
 *   SQLite artifact is `foreign`, legacy CSV entries stay `legacy`.
 * - Foreign artifacts are read-only (decision 025). This module never opens
 *   any database; foreign artifacts must never be opened read-write by any
 *   consumer.
 */

/**
 * Map the shared SQLite metadata columns to their public representation.
 * Model-less rows (`''`, legacy NULL, and other non-string values) keep an
 * undefined model; only a non-empty string is propagated (PR-174 R10.F1).
 */
export function metadataFromRow(row: { file_path?: unknown; model?: unknown }): IndexEntryMetadata {
	const entry: IndexEntryMetadata = { filePath: String(row.file_path) };
	if (typeof row.model === "string" && row.model !== "") entry.model = row.model;
	return entry;
}

/**
 * The label suffix of an index row (`:prompt`, `:response`, `:round`,
 * `:summary`, or `''` when bare) — the SQL form of `splitLabel` in the write
 * path. The read path derives the scored row's label from it.
 */
export function labelSuffixSql(col: string): string {
	return `CASE
		WHEN instr(${col}, ':response') > 0 THEN ':response'
		WHEN instr(${col}, ':prompt') > 0 THEN ':prompt'
		WHEN instr(${col}, ':round') > 0 THEN ':round'
		WHEN instr(${col}, ':summary') > 0 THEN ':summary'
		ELSE ''
	END`;
}

/** File extension of the per-host SQLite embedding-index artifact. */
export const SQLITE_ARTIFACT_EXTENSION = ".sqlite";

/** SQLite WAL sidecar of an artifact — never an artifact itself. */
const WAL_SUFFIX = "-wal";

/** SQLite shared-memory sidecar of an artifact — never an artifact itself. */
const SHM_SUFFIX = "-shm";

/**
 * SQLite rollback-journal sidecar of an artifact — never an artifact itself.
 * The journal carries no extension, so it is a suffix-based rule: it covers
 * both `<name>.sqlite-journal` (SQLite artifact) and `<name>-journal` of an
 * extensionless database.
 */
const JOURNAL_SUFFIX = "-journal";

/** Migration backup artifacts — never a SQLite artifact. */
const BACKUP_PATTERN = /^index\..*\.bak(?:[.-]|$)/;

/** Lockfile protocol artifact (`<artifact>.lock`) — never a SQLite artifact. */
const LOCK_PATTERN = /^index\..+\.lock$/;

/** Atomic-write temp artifact (`<artifact>.tmp.<pid>`) — never a SQLite artifact. */
const TMP_PATTERN = /^index\..+\.tmp\./;

/** fs surface needed for SQLite artifact discovery. */
export interface IndexSqliteFs {
	existsSync(filePath: string): boolean;
	readdirSync(filePath: string): string[];
}

/**
 * Classify a rounds-directory filename as a SQLite embedding-index artifact.
 * Artifacts are `index.<name>.sqlite` files; WAL/SHM sidecars, migration
 * backups, lockfiles, and atomic-write temps are explicitly excluded. The
 * legacy CSV formats (`index.csv`, `index.<hostId>`) are not SQLite
 * artifacts — they are discovered separately as legacy shards.
 */
export function isSqliteArtifactFilename(filename: string): boolean {
	if (!filename.startsWith("index.") || !filename.endsWith(SQLITE_ARTIFACT_EXTENSION)) return false;
	// Issue #159: `index.bm25.<hostId>.sqlite` is the BM25 keyword store's
	// artifact (a different schema, never vector rows) — it is never an
	// embedding-index artifact of any host, own or foreign.
	if (filename.startsWith("index.bm25.")) return false;
	if (filename.endsWith(WAL_SUFFIX) || filename.endsWith(SHM_SUFFIX)) return false;
	if (BACKUP_PATTERN.test(filename) || LOCK_PATTERN.test(filename) || TMP_PATTERN.test(filename)) return false;
	return true;
}

/**
 * Absolute path of the host's own SQLite artifact (`index.<hostId>.sqlite`)
 * inside `roundsDir`. The host id resolves like the legacy shard's (env
 * `SEMBLR_HOST_ID`, else `os.hostname()`); it is only ever used as a
 * filename component. The path resolves regardless of existence — an
 * absent artifact is created by the first write.
 */
export function ownSqliteArtifactPath(
	roundsDir: string,
	deps: { configuredHostId?: string; hostname?: string } = {},
): string {
	const { hostId } = resolveHostId({
		configuredHostId: deps.configuredHostId,
		hostname: deps.hostname,
	});
	return path.join(roundsDir, `index.${hostId}${SQLITE_ARTIFACT_EXTENSION}`);
}

/** How one discovered artifact relates to this host. */
export type ArtifactOwnership = "own" | "foreign" | "legacy";

/** One discovered index artifact of a rounds directory. */
export interface DiscoveredIndexArtifact {
	/** Absolute path of the artifact. */
	path: string;
	/** Basename of the artifact. */
	name: string;
	/** own = this host's SQLite artifact; foreign = another host's SQLite artifact; legacy = CSV shard (migration window). */
	ownership: ArtifactOwnership;
}

/**
 * Discover the index artifacts of `roundsDir`: every host's SQLite artifacts
 * plus the legacy CSV shards (migration window), sorted for deterministic
 * merge order. Returns an empty list for a missing or empty rounds directory
 * (an empty artifact set is not an error).
 */
export function discoverIndexArtifacts(roundsDir: string, fsImpl: IndexSqliteFs = fs): DiscoveredIndexArtifact[] {
	if (!fsImpl.existsSync(roundsDir)) return [];
	return fsImpl
		.readdirSync(roundsDir)
		.filter((filename) => isSqliteArtifactFilename(filename) || isLegacyShardFilename(filename))
		.sort()
		.map((filename) => {
			const artifactPath = path.join(roundsDir, filename);
			return {
				path: artifactPath,
				name: filename,
				ownership: isSqliteArtifactFilename(filename) ? "foreign" : "legacy",
			};
		});
}

/**
 * The resolved artifact set of one host: its own SQLite artifact plus the
 * discovered artifacts of every other host (foreign SQLite artifacts and
 * legacy CSV shards during the migration window).
 */
export interface ResolvedIndexArtifacts {
	/** The host's own artifact path — `index.<hostId>.sqlite`, whether it exists or not. */
	ownPath: string;
	/** Every discovered artifact, sorted; excludes the own artifact when it does not exist yet. */
	artifacts: DiscoveredIndexArtifact[];
}

/**
 * Resolve the host's embedding-index artifacts (D-023 own-shard model,
 * SQLite form): the own artifact path is always `index.<hostId>.sqlite` in
 * the rounds directory; foreign artifacts are reported read-only (D-025)
 * and never opened read-write. When the own artifact does not exist yet it
 * is simply absent from the discovered set — the first write creates it
 * (unit-003); no rename or import happens here (that is unit-004).
 */
export function resolveIndexArtifacts(
	roundsDir: string,
	deps: { configuredHostId?: string; hostname?: string; fsImpl?: IndexSqliteFs } = {},
): ResolvedIndexArtifacts {
	const ownPath = ownSqliteArtifactPath(roundsDir, deps);
	const ownName = path.basename(ownPath);
	const artifacts = discoverIndexArtifacts(roundsDir, deps.fsImpl ?? fs).map((artifact) =>
		artifact.name === ownName ? { ...artifact, ownership: "own" as const } : artifact,
	);
	return { ownPath, artifacts };
}

/**
 * Is the filename a legacy CSV shard (`index.csv` or `index.<hostId>`)?
 * Mirrors the legacy side of decision 024's naming contract, extended with
 * the SQLite-format exclusions so SQLite artifacts and their sidecars are
 * never discovered as legacy CSV shards during the migration window.
 */
function isLegacyShardFilename(filename: string): boolean {
	if (!filename.startsWith("index.")) return false;
	if (isSqliteArtifactFilename(filename)) return false;
	if (filename.endsWith(WAL_SUFFIX) || filename.endsWith(SHM_SUFFIX) || filename.endsWith(JOURNAL_SUFFIX))
		return false;
	// Sibling artifacts of the index (decision 024 exclusions, pattern-based
	// per decision 026): the BM25 keyword-store artifacts — the retired legacy
	// and per-host JSON forms (issue #159 unit-005) and the per-host SQLite
	// form (decision 034) — are never vector-index shards, in any format.
	// Leftover JSON files stay on disk (D-034 D-b) but are no longer
	// discovered as legacy CSV shards (PR #177 F8).
	if (/^index\.bm25(?:\..+)?\.json$/.test(filename)) return false;
	if (/^index\.bm25(?:\..+)?\.sqlite$/.test(filename)) return false;
	if (/^index-tools(?:\..+)?\.fulltext\.csv$/.test(filename)) return false;
	if (filename === "index.backlog.json") return false;
	if (BACKUP_PATTERN.test(filename) || LOCK_PATTERN.test(filename) || TMP_PATTERN.test(filename)) return false;
	return true;
}
