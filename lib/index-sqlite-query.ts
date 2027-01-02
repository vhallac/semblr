import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { dedupeIndexEntries, indexRoundFileFromPath, indexRowMergeKey } from "./index-io.ts";
import { type IndexSqliteFs, labelSuffixSql, metadataFromRow, resolveIndexArtifacts } from "./index-sqlite.ts";
import {
	assertVectorBlobSchema,
	decodeVectorBlob,
	encodeVectorBlob,
	hasVectorBlobColumn,
	parseVectorJson,
	vectorBlobFromValue,
} from "./index-sqlite-vector.ts";
import { readIndexSqliteRows } from "./index-sqlite-write.ts";
import type { IndexEntry, IndexEntryMetadata } from "./index-storage.ts";

/**
 * SQLite retrieval query path for the per-host embedding-index artifacts
 * (issue #158, Story A, unit-005): vector scoring and candidate filtering
 * push down into sqlite-vec (assumption A-3, filter-then-rank), replacing
 * the CSV-era pattern of materializing the whole merged index in JS before
 * scoring.
 *
 * Semantics preserved from the CSV read path, mechanism changed:
 *
 * - Merged read across every host's SQLite artifacts, sorted for
 *   deterministic merge order (decision 023's shard model, SQLite form).
 *   Foreign artifacts are ATTACHed read-only (`file:...?mode=ro`, decision
 *   025); no artifact is ever opened read-write by a query.
 * - Read-time dedupe (issue #149, OI-4): the same labeled round row embedded
 *   by two hosts exists in both artifacts; the merged query returns it once,
 *   first artifact in sorted order winning — the same rule as
 *   `dedupeIndexEntries`/`indexRowMergeKey`. The dedupe runs in SQL
 *   (window function partitioned by the real merge key, registered as a
 *   scalar function over `indexRowMergeKey` so there is one source of truth)
 *   *before* ranking, mirroring the CSV path's dedupe-then-score order.
 * - Marker semantics (decision 010): index rows are retrieval truth — the
 *   query path never consults round-file markers; there is no marker filter
 *   to preserve here.
 * - Per-model query vectors (decision 032): each row carries its model; the
 *   caller supplies one (already-normalized) query vector per model. Rows
 *   are filtered to the queried model in SQL (`model = ?`; model-less rows —
 *   stored as `''` — count as the fallback model only), and rows whose
 *   vector dimension does not match the query vector are skipped in SQL,
 *   never scored — the same NaN guard as `collectSearchRoundScoresWithVector`.
 * - Bounded fetch (extension 3.a / SC-3): ranking (`vec_distance_cosine`)
 *   and the `LIMIT` run in SQL; only the top-k rows per model are fetched
 *   into the process. Nothing else is materialized — heap stays O(query
 *   result), independent of store size.
 *
 * The caller receives exactly `limit` scored rows (or fewer when the store
 * holds fewer candidates), sorted by similarity descending with a
 * deterministic tie-break on (artifact order, row order) — the stable-order
 * equivalent of the CSV path's `sort((a, b) => b.similarity - a.similarity)`
 * over the merged index. Round-level grouping (one score per round file) is
 * the consumer's concern (`collectSearchRoundScoresWithVector`), untouched.
 */

/** One retrieved index row with its cosine similarity (higher is better). */
export interface ScoredIndexEntry extends IndexEntry {
	/** Cosine similarity, `1 - vec_distance_cosine(queryVector, rowVector)`. */
	similarity: number;
}

/**
 * One round's best row: the highest-similarity row of that round file
 * (issue #158 unit-015). `vector`/`model`/`embeddingInputHash`/`similarity`
 * belong to the winning row (the row the round scored on); `label` is that
 * row's label suffix (`":prompt"`, `":response"`, …, or `""` when bare).
 */
export interface ScoredIndexRound {
	/** The round file path (`filePath` with the label suffix stripped). */
	roundFile: string;
	/** Label suffix of the winning row. */
	label: string;
	/** Cosine similarity of the winning row (higher is better). */
	similarity: number;
	/** The winning row's vector, model, and hash — an {@link IndexEntry}. */
	entry: IndexEntry;
}

/** Options shared by the row-level and round-level query surfaces. */
interface QuerySqliteIndexBaseOptions {
	/** Host id for own-artifact resolution; defaults via `resolveHostId` (SEMBLR_HOST_ID, else hostname). */
	configuredHostId?: string;
	/** Hostname override for own-artifact resolution; tests use this. */
	hostname?: string;
	/**
	 * The model that model-less rows (stored as `''`, written before the
	 * model column existed) count as — decision 032's fallback. A query for
	 * any other model never sees model-less rows. Defaults to `""`.
	 */
	fallbackModel?: string;
	/** fs surface for artifact discovery/existence; defaults to `node:fs`. */
	fsImpl?: IndexSqliteFs;
	/** Warning sink for skipped corrupt artifacts; defaults to `console.warn`. */
	warn?: (message: string) => void;
}

/** Options of {@link queryIndexSqlite}. */
export interface QuerySqliteIndexOptions extends QuerySqliteIndexBaseOptions {
	/** Maximum number of scored rows to return across all models. */
	limit: number;
}

/** Options of {@link queryIndexSqliteRounds}. */
export interface QuerySqliteRoundsOptions extends QuerySqliteIndexBaseOptions {
	/** Maximum number of distinct ROUNDS to return (the budget counts rounds, not rows). */
	limit: number;
	/**
	 * Restrict retrieval to these round files (scope, e.g. a search's
	 * `rounds[]`). Filtered in SQL on the derived round key; the round file
	 * path is matched as stored (`rounds/x.json`, matching the label-strip
	 * rule over the row's `file_path`).
	 */
	scopeRoundFiles?: ReadonlySet<string>;
}

interface QueryableSchema {
	name: string;
	order: number;
	hasVectorBlob: boolean;
}

interface RawQueryRow {
	file_path: unknown;
	model: unknown;
	vector: unknown;
	vector_derived?: unknown;
	embedding_input_hash: unknown;
	dist: unknown;
	src_order: unknown;
	src_rowid: unknown;
}

interface RawRoundRow extends RawQueryRow {
	round_file: unknown;
	label: unknown;
}

interface ScoredQueryRow extends ScoredIndexEntry {
	srcOrder: number;
	srcRowId: number;
}

/**
 * SQLite file URI for a read-only open/attach — every segment is
 * percent-encoded so `?`/`#`/spaces in a path cannot break URI parsing.
 * Single quotes are escaped as `''` (SQL string-literal form): the URI is
 * interpolated into `ATTACH DATABASE '...'`, and `encodeURIComponent`
 * deliberately does not escape `'` — a hostile artifact filename would
 * otherwise terminate the literal early (PR-174 F5). SQLite un-escapes the
 * pair when parsing the statement, so the URI still carries the real quote.
 */
function readOnlyUri(artifactPath: string): string {
	const encoded = artifactPath
		.split("/")
		.map((segment) => encodeURIComponent(segment).replaceAll("'", "''"))
		.join("/");
	return `file:${encoded}?mode=ro`;
}

/** `vector <> '[]'` mirrors the CSV path's skip: an empty vector never matches a non-empty query vector's dimension. */
const DIMENSION_GUARD = `(length(vector) - length(replace(vector, ',', '')) + 1) = ? AND vector <> '[]'`;

/**
 * Derived rows use their byte length for the dimension guard. Invalid required
 * representations stay eligible for sqlite-vec to reject; only valid empty and
 * valid dimension-mismatched rows are skipped.
 */
const DERIVED_DIMENSION_GUARD = `(
	vector_blob IS NULL
	OR typeof(vector_blob) != 'blob'
	OR length(vector_blob) % 4 != 0
	OR (length(vector_blob) > 0 AND length(vector_blob) = ? * 4)
)`;

/**
 * Round key of an index row — the row's `file_path` with the label suffix
 * (`:prompt`/`:response`/`:round`/`:summary`) stripped, the SQL form of
 * `indexRoundFileFromPath` (lib/index-io.ts). node:sqlite ships no REGEXP
 * functions, so the suffix is located with `instr` (a negative `substr`
 * start measures from length+1 and would drop the colon). Rows of the same
 * round file share this key; the round-level grouping partitions by it.
 */
function roundKeySql(col: string): string {
	return `CASE
		WHEN instr(${col}, ':response') > 0 THEN substr(${col}, 1, instr(${col}, ':response') - 1)
		WHEN instr(${col}, ':prompt') > 0 THEN substr(${col}, 1, instr(${col}, ':prompt') - 1)
		WHEN instr(${col}, ':round') > 0 THEN substr(${col}, 1, instr(${col}, ':round') - 1)
		WHEN instr(${col}, ':summary') > 0 THEN substr(${col}, 1, instr(${col}, ':summary') - 1)
		ELSE ${col}
	END`;
}

/** SQL expression aliasing the round key + label suffix columns. */
const ROUND_KEY_SELECT = `${roundKeySql("file_path")} AS round_file, ${labelSuffixSql("file_path")} AS label`;

/**
 * Decision 032's model filter: the queried model's rows, plus the model-less
 * rows (`''`) when the queried model IS the fallback model.
 */
function modelPredicateSql(model: string, fallbackModel: string): { sql: string; args: string[] } {
	return model === fallbackModel
		? { sql: "(model = '' OR model = ?)", args: [model] }
		: { sql: "model = ?", args: [model] };
}

/**
 * Retrieve the top-`limit` index rows for one query vector per index model,
 * merged across every host's SQLite artifact (own + foreign, read-only).
 *
 * For each entry of `queryVectorsByModel` the store is asked, in SQL, for
 * the rows of that model ordered by `vec_distance_cosine` distance under the
 * dimension guard — SQL fetches at most `limit` rows per model. The merged
 * result is sorted by similarity descending (tie-break: artifact order, then
 * row order) and sliced to `limit`. Models absent from the map are skipped —
 * the failed-model semantics of decision 032.
 *
 * An empty/missing rounds directory, no SQLite artifacts, or zero query
 * vectors all yield `[]`. A corrupt artifact (no `index_rows` table) is
 * skipped with a warning — the recovery path (unit-008, D-010) decides what
 * a corrupt artifact means; readers must not crash on it.
 */
export function queryIndexSqlite(
	roundsDir: string,
	queryVectorsByModel: ReadonlyMap<string, number[]>,
	opts: QuerySqliteIndexOptions,
): ScoredIndexEntry[] {
	if (opts.limit <= 0 || queryVectorsByModel.size === 0) return [];
	const ctx = openQueryableArtifacts(roundsDir, opts);
	if (ctx === null) return [];

	try {
		const scored: ScoredQueryRow[] = [];
		for (const [model, queryVector] of queryVectorsByModel) {
			scored.push(...queryOneModel(ctx.db, ctx.schemas, model, queryVector, ctx.fallbackModel, opts.limit));
		}

		scoringSort(scored);
		return scored.slice(0, opts.limit).map(({ similarity, filePath, vector, model, embeddingInputHash }) => {
			const entry: ScoredIndexEntry = { filePath, vector, similarity };
			if (model !== undefined) entry.model = model;
			if (embeddingInputHash !== undefined) entry.embeddingInputHash = embeddingInputHash;
			return entry;
		});
	} finally {
		ctx.db.close();
	}
}

/** Options of {@link loadIndexSqliteMerged}. */
export interface LoadIndexSqliteMergedOptions extends QuerySqliteIndexBaseOptions {
	/**
	 * When `false`, the read-time dedupe is skipped (mirrors
	 * `loadIndexFromShards`' `dedupe: false`). Defaults to deduping.
	 */
	dedupe?: boolean;
}

/**
 * The merged FULL-ROW read surface of the SQLite store (issue #158,
 * unit-016): every row of every SQLite artifact, in deterministic sorted
 * artifact order, with the CSV read path's read-time dedupe (OI-4) applied —
 * the SQLite analogue of `loadIndexFromShards` + `dedupeIndexEntries`.
 *
 * Consumers that need the whole candidate set before ranking (the golden
 * eval's strictly-earlier filter, the pool builder's candidate pool) use
 * this surface; ranked retrieval with a bounded fetch stays on
 * {@link queryIndexSqlite} / {@link queryIndexSqliteRounds}.
 *
 * Rules mirrored from the CSV merged read:
 * - SQLite artifacts only. Legacy CSV shards are NOT read here: the
 *   general CSV reader is retired by the unit-010 teardown (assumption
 *   A-2), and an unadopted corpus is converted by the first write
 *   (unit-004's adopt-and-convert importer).
 * - Sorted artifact order, first artifact wins in the read-time dedupe —
 *   the same merge-key rule (`indexRowMergeKey`) as the CSV path.
 * - A corrupt artifact (unreadable file, missing `index_rows` table) is
 *   skipped with a warning, never fatal — readers must not crash on it
 *   (recovery is unit-008's concern).
 *
 * An empty/missing rounds directory or no SQLite artifacts yields `[]`.
 */
export function loadIndexSqliteMerged(roundsDir: string, opts: LoadIndexSqliteMergedOptions = {}): IndexEntry[] {
	const warn = opts.warn ?? console.warn;
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(roundsDir, {
		configuredHostId: opts.configuredHostId,
		hostname: opts.hostname,
		fsImpl,
	});
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	const entries: IndexEntry[] = [];
	for (const artifact of queryable) {
		try {
			entries.push(...readIndexSqliteRows(artifact.path));
		} catch (err) {
			warn(`Skipping corrupt index artifact ${artifact.path}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return opts.dedupe === false ? entries : dedupeIndexEntries(entries);
}

/**
 * Merged metadata-only read for startup coverage and fresh status counts.
 * Each artifact is attached read-only in the same sorted order as the full-row
 * reader, and only `file_path` and `model` are selected. Model-less rows keep
 * their undefined-model representation, and the existing merge-key dedupe and
 * corrupt-artifact warning behavior are preserved. No vector payload is read
 * or JSON-parsed.
 */
export function loadIndexSqliteMergedMetadata(
	roundsDir: string,
	opts: LoadIndexSqliteMergedOptions = {},
): IndexEntryMetadata[] {
	const ctx = openQueryableArtifacts(roundsDir, opts);
	if (ctx === null) return [];
	try {
		const entries: IndexEntryMetadata[] = [];
		for (const { name } of ctx.schemas) {
			const rows = ctx.db
				.prepare(`SELECT file_path, model FROM "${name}".index_rows ORDER BY rowid`)
				.all() as Array<{ file_path: unknown; model: unknown }>;
			for (const row of rows) {
				entries.push(metadataFromRow(row));
			}
		}
		return opts.dedupe === false ? entries : dedupeIndexEntries(entries);
	} finally {
		ctx.db.close();
	}
}

/** Options of the aggregate query surface (PR-174 F2). */
export interface AggregateSqliteOptions extends QuerySqliteIndexBaseOptions {
	/**
	 * Restrict the aggregate to these round files (the SQL form of the
	 * JS search path's round scoping): the comparison runs on the derived
	 * round key, matched as stored.
	 */
	scopeRoundFiles?: ReadonlySet<string>;
}

/** The `WHERE` clause restricting an aggregate to `scopeRoundFiles`, when set. */
function aggregateScopeFilter(opts: AggregateSqliteOptions): { sql: string; args: string[] } {
	if (!opts.scopeRoundFiles || opts.scopeRoundFiles.size === 0) return { sql: "", args: [] };
	const scopeArgs = [...opts.scopeRoundFiles];
	return {
		sql: `WHERE ${roundKeySql("file_path")} IN (${scopeArgs.map(() => "?").join(", ")})`,
		args: scopeArgs,
	};
}

/**
 * The DISTINCT embedding models present in the store (PR-174 F2) — the
 * aggregate replacement for deriving the model set from a materialized
 * merged index. Model-less rows (`''`) map to `fallbackModel`, the same
 * rule `getIndexEmbeddingModels` applies to model-less entries. Models are
 * collected per artifact in merge order (sorted artifact order); no row is
 * fetched beyond the distinct model strings.
 */
export function distinctIndexModelsSqlite(roundsDir: string, opts: AggregateSqliteOptions = {}): string[] {
	const ctx = openQueryableArtifacts(roundsDir, opts);
	if (ctx === null) return [];
	try {
		const { sql: scopeSql, args: scopeArgs } = aggregateScopeFilter(opts);
		const models: string[] = [];
		const seen = new Set<string>();
		for (const { name } of ctx.schemas) {
			const rows = ctx.db
				.prepare(
					`SELECT DISTINCT CASE WHEN model <> '' THEN model ELSE ? END AS model
					 FROM "${name}".index_rows
					 ${scopeSql}`,
				)
				.all(ctx.fallbackModel, ...scopeArgs) as Array<{ model: unknown }>;
			for (const row of rows) {
				const model = String(row.model);
				if (!seen.has(model)) {
					seen.add(model);
					models.push(model);
				}
			}
		}
		return models;
	} finally {
		ctx.db.close();
	}
}

/**
 * The number of DISTINCT indexed rounds in the store (PR-174 F2) — the
 * aggregate replacement for counting distinct round files over a
 * materialized merged index. `COUNT(DISTINCT round-key)` runs in SQL over
 * every artifact (UNION ALL of per-artifact key projections); only the
 * final count is fetched. The count equals `countUniqueIndexedRounds` over
 * the merged read: read-time dedupe only drops rows whose merge key
 * survives earlier, and a surviving row carries the same round key.
 */
export function countIndexedRoundsSqlite(roundsDir: string, opts: AggregateSqliteOptions = {}): number {
	const ctx = openQueryableArtifacts(roundsDir, opts);
	if (ctx === null) return 0;
	try {
		const { sql: scopeSql, args: scopeArgs } = aggregateScopeFilter(opts);
		const parts = ctx.schemas.map(
			({ name }) => `SELECT ${roundKeySql("file_path")} AS rk FROM "${name}".index_rows ${scopeSql}`,
		);
		const row = ctx.db
			.prepare(`SELECT COUNT(DISTINCT rk) AS rounds FROM (${parts.join(" UNION ALL ")})`)
			.get(...ctx.schemas.flatMap(() => [...scopeArgs])) as { rounds: number };
		return Number(row.rounds);
	} finally {
		ctx.db.close();
	}
}

/**
 * Emptiness probe (PR-174 F2): does the store hold at least one row —
 * the `LIMIT 1` replacement for the materialized index's length witness.
 */
export function indexStoreHasRowsSqlite(roundsDir: string, opts: AggregateSqliteOptions = {}): boolean {
	const ctx = openQueryableArtifacts(roundsDir, opts);
	if (ctx === null) return false;
	try {
		const { sql: scopeSql, args: scopeArgs } = aggregateScopeFilter(opts);
		for (const { name } of ctx.schemas) {
			const row = ctx.db
				.prepare(`SELECT 1 AS present FROM "${name}".index_rows ${scopeSql} LIMIT 1`)
				.get(...scopeArgs);
			if (row !== undefined) return true;
		}
		return false;
	} finally {
		ctx.db.close();
	}
}

/** One foreign SQLite artifact with its rows (issue #158, unit-018). */
export interface ForeignIndexArtifact {
	/** Absolute path of the foreign artifact. */
	path: string;
	/** Basename of the artifact. */
	name: string;
	/** The artifact's rows; corrupt artifacts never appear here. */
	entries: IndexEntry[];
}

/**
 * The foreign read surface of the SQLite store (issue #158, unit-018): every
 * row of every *foreign* SQLite artifact, in deterministic sorted artifact
 * order. Own and legacy CSV artifacts are excluded (the own artifact is read
 * through {@link readIndexSqliteRows} / `readOwnIndexSqlite`; legacy CSV
 * shards stay out of surviving code per A-2). Foreign artifacts are never
 * opened read-write (D-025); a corrupt artifact is skipped with a warning,
 * never fatal.
 */
export function loadForeignIndexSqlite(
	roundsDir: string,
	opts: QuerySqliteIndexBaseOptions = {},
): ForeignIndexArtifact[] {
	const warn = opts.warn ?? console.warn;
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(roundsDir, {
		configuredHostId: opts.configuredHostId,
		hostname: opts.hostname,
		fsImpl,
	});
	const foreign = artifacts
		.filter((artifact) => artifact.ownership === "foreign")
		.sort((a, b) => a.name.localeCompare(b.name));
	const result: ForeignIndexArtifact[] = [];
	for (const artifact of foreign) {
		if (!fsImpl.existsSync(artifact.path)) continue;
		try {
			result.push({ path: artifact.path, name: artifact.name, entries: readIndexSqliteRows(artifact.path) });
		} catch (err) {
			warn(`Skipping corrupt index artifact ${artifact.path}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return result;
}

/** One foreign SQLite artifact with metadata-only rows. */
export interface ForeignIndexMetadataArtifact {
	/** Absolute path of the foreign artifact. */
	path: string;
	/** Basename of the artifact. */
	name: string;
	/** Metadata rows; no vector payload is selected or decoded. */
	entries: IndexEntryMetadata[];
}

/**
 * Metadata-only foreign read for reference probes and backlog descriptions.
 * Artifact discovery, ordering, schema checks, read-only opens, and corrupt
 * artifact warnings match {@link loadForeignIndexSqlite}; only file path and
 * model columns are fetched.
 */
export function loadForeignIndexSqliteMetadata(
	roundsDir: string,
	opts: QuerySqliteIndexBaseOptions = {},
): ForeignIndexMetadataArtifact[] {
	const warn = opts.warn ?? console.warn;
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(roundsDir, {
		configuredHostId: opts.configuredHostId,
		hostname: opts.hostname,
		fsImpl,
	});
	const foreign = artifacts
		.filter((artifact) => artifact.ownership === "foreign")
		.sort((a, b) => a.name.localeCompare(b.name));
	const result: ForeignIndexMetadataArtifact[] = [];
	for (const artifact of foreign) {
		if (!fsImpl.existsSync(artifact.path)) continue;
		try {
			const db = new DatabaseSync(artifact.path, { allowExtension: true, readOnly: true });
			try {
				const columns = db.prepare("PRAGMA table_info(index_rows)").all() as Array<{
					name?: unknown;
					type?: unknown;
					notnull?: unknown;
				}>;
				assertVectorBlobSchema(columns);
				const rows = db.prepare("SELECT file_path, model FROM index_rows ORDER BY rowid").all() as Array<{
					file_path: unknown;
					model: unknown;
				}>;
				result.push({ path: artifact.path, name: artifact.name, entries: rows.map(metadataFromRow) });
			} finally {
				db.close();
			}
		} catch (err) {
			warn(`Skipping corrupt index artifact ${artifact.path}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return result;
}

/**
 * Foreign SQLite artifacts that still hold a row for `filename` (own and
 * legacy excluded) — the DB form of the CSV shard's
 * `foreignShardsReferencing`. The comparison is by round-file basename, so
 * a labeled row (`<file>.json:prompt`) matches its round file.
 */
export function foreignSqliteShardsReferencing(
	roundsDir: string,
	filename: string,
	opts: QuerySqliteIndexBaseOptions = {},
): string[] {
	const base = filename.split(path.sep).pop() ?? filename;
	return loadForeignIndexSqliteMetadata(roundsDir, opts)
		.filter((artifact) =>
			artifact.entries.some((entry) => path.basename(indexRoundFileFromPath(entry.filePath)) === base),
		)
		.map((artifact) => artifact.path);
}

/** Similarity-desc merge order with the deterministic (artifact, row) tie-break. */
function scoringSort(rows: Array<{ similarity: number; srcOrder: number; srcRowId: number }>): void {
	rows.sort((a, b) => b.similarity - a.similarity || a.srcOrder - b.srcOrder || a.srcRowId - b.srcRowId);
}

/**
 * The open-artifact context both query surfaces share: in-memory DB with
 * sqlite-vec loaded, every queryable artifact ATTACHed read-only (decision
 * 025), corrupt artifacts skipped with a warning, and the merge-key scalar
 * function registered once. Returns `null` when nothing is queryable (the
 * caller yields `[]`).
 */
function openQueryableArtifacts(
	roundsDir: string,
	opts: QuerySqliteIndexBaseOptions,
): { db: DatabaseSync; schemas: QueryableSchema[]; fallbackModel: string } | null {
	const warn = opts.warn ?? console.warn;
	const fsImpl = opts.fsImpl ?? fs;

	const { artifacts } = resolveIndexArtifacts(roundsDir, {
		configuredHostId: opts.configuredHostId,
		hostname: opts.hostname,
		fsImpl,
	});
	// Legacy CSV shards stay on the CSV read path until the unit-010
	// teardown; the first-write adopt-and-convert importer (A-2) moves their
	// rows here. The query path reads SQLite artifacts only.
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (queryable.length === 0) return null;

	const db = new DatabaseSync(":memory:", { allowExtension: true });
	try {
		load(db);
		// One source of truth for the OI-4 merge key: the same function the
		// CSV read path's `dedupeIndexEntries` uses.
		db.function("merge_key", (filePath: unknown, model: unknown) =>
			indexRowMergeKey(String(filePath), typeof model === "string" ? model : ""),
		);

		const schemas: QueryableSchema[] = [];
		for (const artifact of queryable) {
			const name = `artifact${schemas.length}`;
			try {
				db.exec(`ATTACH DATABASE '${readOnlyUri(artifact.path)}' AS "${name}"`);
				db.prepare(`SELECT 1 FROM "${name}".index_rows LIMIT 0`).all();
				const columns: Array<{ name?: unknown; type?: unknown; notnull?: unknown }> = [];
				for (const column of db.prepare(`PRAGMA "${name}".table_info(index_rows)`).iterate()) {
					columns.push(column);
				}
				assertVectorBlobSchema(columns);
				schemas.push({ name, order: schemas.length, hasVectorBlob: hasVectorBlobColumn(columns) });
			} catch (err) {
				try {
					db.exec(`DETACH DATABASE "${name}"`);
				} catch {
					/* nothing attached */
				}
				warn(
					`Skipping corrupt index artifact ${artifact.path}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		if (schemas.length === 0) {
			db.close();
			return null;
		}
		return { db, schemas, fallbackModel: opts.fallbackModel ?? "" };
	} catch (err) {
		db.close();
		throw err;
	}
}

/**
 * Retrieve the top-`limit` ROUNDS for one query vector per index model —
 * issue #158 unit-015's round-level retrieval surface. The budget counts
 * DISTINCT ROUNDS: SQL groups the deduped candidates by round file (the
 * `file_path` with the label suffix stripped), keeps the best similarity per
 * round, and `LIMIT` applies to that grouped result — so a round carrying
 * many rows (today prompt+response; future: N segment rows once rounds are
 * chopped into segments and embedded individually) can never eat more than
 * its share of the budget. The row-level {@link queryIndexSqlite} is
 * untouched for row-level consumers.
 *
 * Same pipeline as the row-level surface (merge order, read-only foreign
 * artifacts, dedupe-before-rank, per-model query vectors, dimension guard);
 * the grouping runs per artifact so the LIMIT stays pushed down (heap
 * O(query result)), then JS merges the per-artifact groups by the same
 * (similarity desc, artifact order) order and slices to `limit`.
 *
 * An empty/missing rounds directory, no SQLite artifacts, or zero query
 * vectors all yield `[]`; corrupt artifacts are skipped with a warning
 * exactly as the row-level surface does.
 */
/** One retrieved round candidate carrying its merge-order tie-break fields. */
interface RoundCandidate extends ScoredQueryRow {
	roundFile: string;
	label: string;
}

export function queryIndexSqliteRounds(
	roundsDir: string,
	queryVectorsByModel: ReadonlyMap<string, number[]>,
	opts: QuerySqliteRoundsOptions,
): ScoredIndexRound[] {
	if (opts.limit <= 0 || queryVectorsByModel.size === 0) return [];
	const ctx = openQueryableArtifacts(roundsDir, opts);
	if (ctx === null) return [];

	try {
		// Per round file: the best row across every model's branch. The JS
		// merge keeps one round entry per round file (the CSV path's
		// collectSearchRoundScores collapses rows per round the same way), so
		// a round retrieved under two models appears once, on its best row.
		const bestByRound = new Map<string, RoundCandidate>();
		for (const [model, queryVector] of queryVectorsByModel) {
			for (const branch of roundGroupBranches(ctx.schemas, ctx.fallbackModel, model, queryVector, opts)) {
				const rows = ctx.db.prepare(branch.sql).all(...(branch.args as [])) as unknown as RawRoundRow[];
				for (const row of rows) {
					const candidate: RoundCandidate = {
						...toScoredRow(row),
						roundFile: String(row.round_file),
						label: typeof row.label === "string" ? row.label : "",
					};
					const existing = bestByRound.get(candidate.roundFile);
					if (!existing || candidate.similarity > existing.similarity)
						bestByRound.set(candidate.roundFile, candidate);
				}
			}
		}

		const candidates = [...bestByRound.values()];
		// Same merge order as the row-level surface: similarity desc, then
		// artifact order, then row order (the winning row's position).
		scoringSort(candidates);
		return candidates
			.slice(0, opts.limit)
			.map(({ similarity, filePath, vector, model, embeddingInputHash, roundFile, label }) => {
				const entry: IndexEntry = { filePath, vector };
				if (model !== undefined) entry.model = model;
				if (embeddingInputHash !== undefined) entry.embeddingInputHash = embeddingInputHash;
				return { roundFile, label, similarity, entry } satisfies ScoredIndexRound;
			});
	} finally {
		ctx.db.close();
	}
}

/** One model's per-artifact round-grouped branch: dedupe, score in SQL,
 * GROUP BY round file keeping the best (first) row per round, LIMIT counts
 * the DISTINCT ROUNDS — the budget is pushed down, never over-fetched. */
function roundGroupBranches(
	schemas: ReadonlyArray<QueryableSchema>,
	fallbackModel: string,
	model: string,
	queryVector: number[],
	opts: QuerySqliteRoundsOptions,
): Array<{ sql: string; args: unknown[] }> {
	const { sql: modelPredicate, args: modelArgs } = modelPredicateSql(model, fallbackModel);
	const scopeArgs = opts.scopeRoundFiles ? [...opts.scopeRoundFiles] : [];
	const queryVectorJson = JSON.stringify(queryVector);
	const queryVectorBlob = encodeVectorBlob(queryVector);
	// The scope filter runs in the final SELECT (on the derived round key),
	// never in `cand` — filtering candidates before the merge-key dedupe
	// would resurrect duplicate rows the dedupe is meant to drop.

	return schemas.map(({ name, order, hasVectorBlob }) => {
		const vectorGuard = hasVectorBlob ? DERIVED_DIMENSION_GUARD : DIMENSION_GUARD;
		const vectorSelection = hasVectorBlob
			? "vector_blob AS vector, 1 AS vector_derived"
			: "vector, 0 AS vector_derived";
		const queryVectorValue = hasVectorBlob ? queryVectorBlob : queryVectorJson;
		const sql = `WITH cand AS (
			SELECT file_path, model, ${vectorSelection}, embedding_input_hash, rowid AS src_rowid
			FROM "${name}".index_rows
			WHERE ${modelPredicate} AND ${vectorGuard}
		), ranked AS (
			SELECT *, row_number() OVER (
				PARTITION BY merge_key(file_path, model) ORDER BY src_rowid
			) AS rn,
			row_number() OVER (
				PARTITION BY ${roundKeySql("file_path")} ORDER BY vec_distance_cosine(?, vector) ASC, src_rowid ASC
			) AS best_rn
			FROM cand
		)
		SELECT ${ROUND_KEY_SELECT}, file_path, model, vector, vector_derived, embedding_input_hash, dist, ${order} AS src_order, src_rowid
		FROM (
			SELECT *, vec_distance_cosine(?, vector) AS dist FROM ranked
		)
		WHERE rn = 1 AND best_rn = 1
			${scopeArgs.length > 0 ? `AND ${roundKeySql("file_path")} IN (${scopeArgs.map(() => "?").join(", ")})` : ""}
		ORDER BY dist ASC, src_rowid ASC
		LIMIT ?`;
		return {
			sql,
			args: [...modelArgs, queryVector.length, queryVectorValue, queryVectorValue, ...scopeArgs, opts.limit],
		};
	});
}

function queryOneModel(
	db: DatabaseSync,
	schemas: ReadonlyArray<QueryableSchema>,
	model: string,
	queryVector: number[],
	fallbackModel: string,
	limit: number,
): ScoredQueryRow[] {
	const queryVectorJson = JSON.stringify(queryVector);
	const queryVectorBlob = encodeVectorBlob(queryVector);
	const { sql: modelPredicate, args: modelArgs } = modelPredicateSql(model, fallbackModel);
	const branches = schemas.map(({ name, order, hasVectorBlob }) => {
		const vectorColumn = hasVectorBlob ? "vector_blob" : "vector";
		const vectorGuard = hasVectorBlob ? DERIVED_DIMENSION_GUARD : DIMENSION_GUARD;
		const vectorSelection = hasVectorBlob
			? "vector_blob AS vector, 1 AS vector_derived"
			: "vector, 0 AS vector_derived";
		return {
			order,
			sql: `SELECT file_path, model, ${vectorSelection}, embedding_input_hash,
				vec_distance_cosine(?, ${vectorColumn}) AS dist,
				${order} AS src_order, rowid AS src_rowid
				FROM "${name}".index_rows
				WHERE ${modelPredicate} AND ${vectorGuard}`,
			args: [hasVectorBlob ? queryVectorBlob : queryVectorJson, ...modelArgs, queryVector.length],
		};
	});

	const sql = `WITH cand AS (
		${branches.map((branch) => branch.sql).join("\n\t\tUNION ALL\n\t\t")}
	), ded AS (
		SELECT *, row_number() OVER (
			PARTITION BY merge_key(file_path, model) ORDER BY src_order, src_rowid
		) AS rn
		FROM cand
	)
	SELECT file_path, model, vector, vector_derived, embedding_input_hash, dist, src_order, src_rowid
	FROM ded
	WHERE rn = 1
	ORDER BY dist ASC, src_order ASC, src_rowid ASC
	LIMIT ?`;

	const args: unknown[] = [];
	for (const branch of branches) args.push(...branch.args);
	args.push(limit);

	const rows = db.prepare(sql).all(...(args as [])) as unknown as RawQueryRow[];
	return rows.map((row) => toScoredRow(row));
}

function toScoredRow(row: RawQueryRow): ScoredQueryRow {
	let vector: number[];
	if (row.vector_derived === 1) {
		const blob = vectorBlobFromValue(row.vector);
		if (blob === null) throw new Error("missing required vector_blob");
		vector = decodeVectorBlob(blob);
	} else {
		vector = parseVectorJson(row.vector);
	}
	const entry: IndexEntry = {
		...metadataFromRow(row),
		vector,
	};
	const hash = row.embedding_input_hash;
	if (typeof hash === "string" && hash !== "") entry.embeddingInputHash = hash;
	return {
		...entry,
		// vec_distance_cosine = 1 - cosine similarity for the ranking order;
		// the subtraction only perturbs the similarity value at float epsilon
		// (selection is by order, and golden equivalence compares selections).
		similarity: 1 - Number(row.dist),
		srcOrder: Number(row.src_order),
		srcRowId: Number(row.src_rowid),
	};
}
