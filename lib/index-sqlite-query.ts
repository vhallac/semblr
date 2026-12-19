import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { indexRowMergeKey } from "./index-io.ts";
import { type IndexSqliteFs, resolveIndexArtifacts } from "./index-sqlite.ts";
import type { IndexEntry } from "./index-storage.ts";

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

/** Options of {@link queryIndexSqlite}. */
export interface QuerySqliteIndexOptions {
	/** Maximum number of scored rows to return across all models. */
	limit: number;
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

interface RawQueryRow {
	file_path: unknown;
	model: unknown;
	vector: unknown;
	embedding_input_hash: unknown;
	dist: unknown;
	src_order: unknown;
	src_rowid: unknown;
}

interface ScoredQueryRow extends ScoredIndexEntry {
	srcOrder: number;
	srcRowId: number;
}

/**
 * SQLite file URI for a read-only open/attach — every segment is
 * percent-encoded so `?`/`#`/spaces in a path cannot break URI parsing.
 */
function readOnlyUri(artifactPath: string): string {
	const encoded = artifactPath
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/");
	return `file:${encoded}?mode=ro`;
}

/** `vector <> '[]'` mirrors the CSV path's skip: an empty vector never matches a non-empty query vector's dimension. */
const DIMENSION_GUARD = `(length(vector) - length(replace(vector, ',', '')) + 1) = ? AND vector <> '[]'`;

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
	const limit = opts.limit;
	if (limit <= 0 || queryVectorsByModel.size === 0) return [];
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
	if (queryable.length === 0) return [];

	const db = new DatabaseSync(":memory:", { allowExtension: true });
	try {
		load(db);
		// One source of truth for the OI-4 merge key: the same function the
		// CSV read path's `dedupeIndexEntries` uses.
		db.function("merge_key", (filePath: unknown, model: unknown) =>
			indexRowMergeKey(String(filePath), typeof model === "string" ? model : ""),
		);

		const schemas: Array<{ name: string; order: number }> = [];
		for (const artifact of queryable) {
			const name = `artifact${schemas.length}`;
			try {
				db.exec(`ATTACH DATABASE '${readOnlyUri(artifact.path)}' AS "${name}"`);
				db.prepare(`SELECT 1 FROM "${name}".index_rows LIMIT 0`).all();
				schemas.push({ name, order: schemas.length });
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
		if (schemas.length === 0) return [];

		const fallbackModel = opts.fallbackModel ?? "";
		const scored: ScoredQueryRow[] = [];
		for (const [model, queryVector] of queryVectorsByModel) {
			scored.push(...queryOneModel(db, schemas, model, queryVector, fallbackModel, limit));
		}

		scored.sort((a, b) => b.similarity - a.similarity || a.srcOrder - b.srcOrder || a.srcRowId - b.srcRowId);
		return scored.slice(0, limit).map(({ similarity, filePath, vector, model, embeddingInputHash }) => {
			const entry: ScoredIndexEntry = { filePath, vector, similarity };
			if (model !== undefined) entry.model = model;
			if (embeddingInputHash !== undefined) entry.embeddingInputHash = embeddingInputHash;
			return entry;
		});
	} finally {
		db.close();
	}
}

/**
 * One model's top-`limit` rows: a UNION ALL of per-artifact branches, each
 * branch filtered in SQL (model + dimension guard) and scored in SQL
 * (`vec_distance_cosine` over the JSON-text vector column — A-1's proven
 * binding form). Dedupe by merge key runs as a window function *before*
 * ranking, so the first artifact in sorted order wins a duplicate exactly
 * as the CSV path's dedupe-then-score does.
 */
function queryOneModel(
	db: DatabaseSync,
	schemas: ReadonlyArray<{ name: string; order: number }>,
	model: string,
	queryVector: number[],
	fallbackModel: string,
	limit: number,
): ScoredQueryRow[] {
	const queryVectorJson = JSON.stringify(queryVector);
	// Decision 032's fallback: model-less rows (`''`) belong to the fallback
	// model only; every other model query filters them out.
	const modelPredicate = model === fallbackModel ? "(model = '' OR model = ?)" : "model = ?";
	const branches = schemas.map(({ name, order }) => {
		const modelArgs = [queryVectorJson, model, queryVector.length];
		return {
			order,
			sql: `SELECT file_path, model, vector, embedding_input_hash,
				vec_distance_cosine(?, vector) AS dist,
				${order} AS src_order, rowid AS src_rowid
				FROM "${name}".index_rows
				WHERE ${modelPredicate} AND ${DIMENSION_GUARD}`,
			args: modelArgs,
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
	SELECT file_path, model, vector, embedding_input_hash, dist, src_order, src_rowid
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
	const entry: IndexEntry = {
		filePath: String(row.file_path),
		vector: JSON.parse(String(row.vector)) as number[],
	};
	const model = row.model;
	if (typeof model === "string" && model !== "") entry.model = model;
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
