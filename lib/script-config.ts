import * as fs from "node:fs";
import * as path from "node:path";
import {
	createEmbeddingModelRegistry,
	type EmbeddingClientConfig,
	type EmbeddingModelRegistry,
	getApiKey,
} from "./embedding-client.ts";
import { clearForeignBacklog, describeForeignIndexArtifacts, recordForeignBacklog } from "./foreign-backlog.ts";
import type { VectorIndexEntry } from "./index-io.ts";
import { LEGACY_INDEX_FILENAME } from "./index-shards.ts";
import { ownSqliteArtifactPath } from "./index-sqlite.ts";
import {
	foreignSqliteShardsReferencing,
	loadIndexSqliteMerged,
	loadIndexSqliteMergedMetadata,
} from "./index-sqlite-query.ts";
import { appendIndexRowToSqlite, migrateOwnIndexRowsSqlite } from "./index-sqlite-write.ts";
import type { IndexEntryMetadata } from "./index-storage.ts";
import { loadSemblrConfig, type SemblrConfig, type SemblrConfigDeps } from "./semblr-config.ts";

export interface ScriptConfigOptions {
	config?: SemblrConfig;
	configDeps?: SemblrConfigDeps;
}

export interface ScriptEmbeddingOptions extends ScriptConfigOptions {
	apiKey?: string;
	modelRegistry?: EmbeddingModelRegistry;
}

export function resolveScriptConfig(options: ScriptConfigOptions = {}): SemblrConfig {
	return options.config ?? loadSemblrConfig(options.configDeps);
}

/** fs seam for the script shard context; defaults to node:fs. */
export type ScriptIndexFs = typeof fs;

export interface ScriptIndexContextDeps {
	/**
	 * Host id override for tests; defaults to `config.hostId` — the
	 * `SEMBLR_HOST_ID` env var, then the machine name; nothing is persisted
	 * (issue #149, OI-6).
	 */
	hostname?: string;
}

/**
 * The artifact-aware view of a script's index (issue #158): the embedding
 * index is the host's own SQLite artifact (`index.<hostId>.sqlite`).
 *
 * - **Reads** see the *merged* view: every row of every host's artifact.
 * - **Writes** go to the host's *own* artifact — a foreign artifact is never
 *   rewritten by this host (D-025).
 */
export interface ScriptIndexContext {
	/** Directory holding the index artifacts — the shard root. */
	readonly shardRoot: string;
	/** The resolved index path — reporting only. */
	readonly indexPath: string;
	/**
	 * The host's own SQLite embedding-index artifact (`index.<hostId>.sqlite`,
	 * issue #158) — where {@link appendRow}, {@link migrateOwnRows},
	 * {@link foreignShardsReferencing}, and {@link readMergedEntries} read and
	 * write.
	 */
	readonly ownArtifactPath: string;
	/** Parsed vector entries across every host's SQLite artifacts (corrupt artifacts are skipped). */
	readMergedEntries(): VectorIndexEntry[];
	/** Merged file-path/model metadata without reading or decoding vector payloads. */
	readMergedMetadata(): IndexEntryMetadata[];
	/**
	 * Rename the own artifact's rows that reference `oldRoundFile` to
	 * `newRoundFile` (the stale-round-file migration, SQLite form — issue
	 * #158). One atomic UPDATE under `BEGIN IMMEDIATE`: a crash leaves the
	 * artifact at the last committed state, and a concurrent append blocks on
	 * SQLite's write lock instead of racing the rewrite. A foreign artifact is
	 * never touched.
	 */
	migrateOwnRows(oldRoundFile: string, newRoundFile: string): void;
	/** Append one labeled row to the own SQLite artifact, idempotently (D-006). */
	appendRow(filePath: string, vector: number[], model?: string, embeddingInputHash?: string): void;
	/** Foreign SQLite artifacts that still hold a row for `filename` (own excluded). */
	foreignShardsReferencing(filename: string): string[];
}

/**
 * Resolve the script's index context (issue #158): the shard root is the
 * resolved rounds dir. Reads iterate every host's SQLite artifact; writes land
 * in the host's own artifact.
 */
export function resolveScriptIndexContext(
	config: SemblrConfig,
	roundsDir: string,
	deps: ScriptIndexContextDeps = {},
): ScriptIndexContext {
	// Issue #149 (OI-6): the own artifact is named after the resolved host id,
	// not after the raw machine name, so a renamed host keeps its artifact.
	const hostId = deps.hostname ?? config.hostId;
	const shardRoot = path.resolve(roundsDir);
	const resolvedIndexPath = path.resolve(shardRoot, LEGACY_INDEX_FILENAME);
	const ownArtifact = ownSqliteArtifactPath(shardRoot, { hostname: hostId });

	return {
		shardRoot,
		indexPath: resolvedIndexPath,
		ownArtifactPath: ownArtifact,
		readMergedEntries: () =>
			// Issue #158 (unit-018): the merged FULL-ROW read is the SQLite store;
			// legacy CSV shards stay out of surviving code (A-2) — an unadopted
			// corpus is converted by the first write.
			loadIndexSqliteMerged(shardRoot, { hostname: hostId }) as VectorIndexEntry[],
		readMergedMetadata: () => loadIndexSqliteMergedMetadata(shardRoot, { hostname: hostId }),
		migrateOwnRows: (oldRoundFile, newRoundFile) =>
			// Issue #158 (unit-018): the migration is an atomic UPDATE on the own
			// SQLite artifact; SQLite's write lock serializes it against concurrent
			// appends (the CSV lockfile protocol is retired for the DB artifact).
			migrateOwnIndexRowsSqlite(shardRoot, oldRoundFile, newRoundFile, { hostname: hostId }),
		appendRow: (filePath, vector, model, embeddingInputHash) =>
			// Issue #158 (unit-018): appends land in the host's own SQLite artifact
			// (D-006 upsert idempotency, D-005 short transaction). A foreign
			// artifact is never opened read-write (D-025).
			appendIndexRowToSqlite(shardRoot, { filePath, vector, model, embeddingInputHash }, { hostname: hostId }),
		foreignShardsReferencing: (filename) => foreignSqliteShardsReferencing(shardRoot, filename, { hostname: hostId }),
	};
}

/**
 * One-line notice naming the foreign shards a rewrite left untouched
 * (issue #149, D-005): a wholesale rewrite touches the host's own shard
 * only, so the rows another host holds are updated when that host runs the
 * same script.
 */
export function foreignShardNotice(shards: Array<{ shardPath: string; rows: number }>): string {
	if (shards.length === 0) return "";
	const summary = shards.map((shard) => `${path.basename(shard.shardPath)} (${shard.rows} rows)`).join(", ");
	return `Foreign shards left untouched: ${summary} — run this script on that host to update them.`;
}

/**
 * SQLite-era foreign backlog report (issue #158, unit-009): the rewrite
 * touched the host's own artifact (`index.<hostId>.sqlite`), so the
 * outstanding work is the set of foreign artifacts — each foreign host
 * updates its own rows when it runs the same script (D-025).
 */
export function reportForeignArtifacts(
	shardRoot: string,
	script: string,
	ownArtifactName: string,
	hostId: string,
	out: Pick<typeof console, "log">,
	options: { preserveBacklog?: boolean } = {},
): void {
	// Issue #149 (OI-8): the notice is transient, so the outstanding
	// foreign-artifact backlog is recorded in the backlog state file. The default
	// retains the legacy clear-and-replace behavior for other scripts. Migration
	// uses preserveBacklog while its outcome is unknown and clears the own entry
	// separately only after a successful approved apply. Backlog failures are advisory.
	if (options.preserveBacklog) {
		try {
			const foreign = describeForeignIndexArtifacts(shardRoot, { configuredHostId: hostId });
			const foreignNames = new Set(foreign.map((artifact) => artifact.shard));
			recordForeignBacklog(shardRoot, script, foreign, fs, new Date(), {
				preserve: (entry) =>
					entry.script !== script || entry.shard === ownArtifactName || !foreignNames.has(entry.shard),
			});
		} catch {
			// Advisory state.
		}
	} else {
		try {
			clearForeignBacklog(shardRoot, script, [ownArtifactName]);
			recordForeignBacklog(
				shardRoot,
				script,
				describeForeignIndexArtifacts(shardRoot, { configuredHostId: hostId }),
			);
		} catch {
			// Advisory state.
		}
	}
	const notice = foreignShardNotice(
		describeForeignIndexArtifacts(shardRoot, { configuredHostId: hostId }).map((artifact) => ({
			shardPath: path.join(shardRoot, artifact.shard),
			rows: artifact.rows,
		})),
	);
	if (notice) out.log(notice);
}

export function resolveScriptModelRegistry(
	config: SemblrConfig,
	options: Pick<ScriptEmbeddingOptions, "apiKey" | "modelRegistry"> = {},
): EmbeddingModelRegistry {
	return (
		options.modelRegistry ??
		createEmbeddingModelRegistry(config, { agentDir: config.agentDir, apiKey: options.apiKey })
	);
}

export async function resolveScriptApiKey(
	config: SemblrConfig,
	options: ScriptEmbeddingOptions = {},
): Promise<string | null> {
	if (options.apiKey !== undefined) return options.apiKey || null;
	return getApiKey(undefined, { config, modelRegistry: resolveScriptModelRegistry(config, options) });
}

export function scriptEmbeddingConfig(config: SemblrConfig): EmbeddingClientConfig {
	return {
		embeddingProvider: config.embeddingProvider,
		embeddingModel: config.embeddingModel,
		embeddingApiUrl: config.embeddingApiUrl,
		embedTimeoutMs: config.embedTimeoutMs,
		embedMaxRetries: config.embedMaxRetries,
		embedBackoffMs: config.embedBackoffMs,
	};
}
