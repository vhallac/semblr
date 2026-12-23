import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { load } from "sqlite-vec";
import { type AtomicWriteFs, atomicWriteFileSync } from "../lib/atomic-write.ts";
import { indexRoundFileFromPath, indexRowMergeKey, indexRowSuffix } from "../lib/index-io.ts";
import { labelSuffixSql, metadataFromRow, resolveIndexArtifacts } from "../lib/index-sqlite.ts";
import {
	type QuerySqliteRoundsOptions,
	queryIndexSqliteRounds,
	type ScoredIndexRound,
} from "../lib/index-sqlite-query.ts";

export const SQLITE_BACKUP_FILENAME = "backup.sqlite";

const SOURCE_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

export type SourceHashSnapshot = Record<string, string | null>;

export interface VerifiedBackupEvidence {
	source: string;
	outputDirectory: string;
	backup: string;
	writeTargets: string[];
	sourceHashes: {
		beforeOpen: SourceHashSnapshot;
		afterClose: SourceHashSnapshot;
	};
	integrityCheck: string;
	rowCount: number;
	roundCount: number;
}

export interface CreateVerifiedBackupOptions {
	/** Test seam for proving that a source change is detected before success is returned. */
	beforeBackup?: (sourcePath: string) => void;
}

function isPathWithin(parent: string, candidate: string): boolean {
	const relative = path.relative(parent, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function validatePaths(source: string, outputDirectory: string): void {
	if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
		throw new Error(`Source SQLite artifact does not exist or is not a file: ${source}`);
	}
	if (fs.existsSync(outputDirectory)) {
		throw new Error(`Destination already exists; refusing to reuse it: ${outputDirectory}`);
	}

	// Derivatives must have their own directory, not share the source artifact's
	// directory or contain the source artifact.
	if (isPathWithin(outputDirectory, source) || isPathWithin(path.dirname(source), outputDirectory)) {
		throw new Error(`Unsafe source/destination overlap: ${source} and ${outputDirectory}`);
	}
}

/** Hash the DB and every possible SQLite sidecar, retaining missing files as null. */
export function hashSourceFiles(sourcePath: string): SourceHashSnapshot {
	const snapshot: SourceHashSnapshot = {};
	for (const suffix of SOURCE_FILE_SUFFIXES) {
		const filePath = `${sourcePath}${suffix}`;
		snapshot[filePath] = fs.existsSync(filePath)
			? crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")
			: null;
	}
	return snapshot;
}

function sourceHashesEqual(before: SourceHashSnapshot, after: SourceHashSnapshot): boolean {
	const beforeKeys = Object.keys(before);
	const afterKeys = Object.keys(after);
	return beforeKeys.length === afterKeys.length && beforeKeys.every((key) => before[key] === after[key]);
}

function inspectBackup(db: DatabaseSync): Pick<VerifiedBackupEvidence, "integrityCheck" | "rowCount" | "roundCount"> {
	const integrityRows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
	const integrityCheck = integrityRows.map((row) => String(row.integrity_check)).join("; ");
	if (integrityRows.length !== 1 || integrityRows[0].integrity_check !== "ok") {
		throw new Error(`Backup integrity_check failed: ${integrityCheck || "no result"}`);
	}

	const countRow = db.prepare("SELECT COUNT(*) AS count FROM index_rows").get() as { count: number | bigint };
	const pathRows = db.prepare("SELECT file_path FROM index_rows").all() as Array<{ file_path: unknown }>;
	const roundCount = new Set(pathRows.map((row) => indexRoundFileFromPath(String(row.file_path)))).size;
	return {
		integrityCheck,
		rowCount: Number(countRow.count),
		roundCount,
	};
}

/**
 * Create one consistent derivative through SQLite's backup API. The source is
 * opened read-only and all source/sidecar hashes are compared after the final
 * source connection closes; any change makes the evidence inconclusive.
 */
export async function createVerifiedBackup(
	sourcePath: string,
	outputDirectory: string,
	options: CreateVerifiedBackupOptions = {},
): Promise<VerifiedBackupEvidence> {
	const source = path.resolve(sourcePath);
	const output = path.resolve(outputDirectory);
	validatePaths(source, output);

	const beforeOpen = hashSourceFiles(source);
	fs.mkdirSync(output, { recursive: true });
	const backupPath = path.join(output, SQLITE_BACKUP_FILENAME);
	if (fs.existsSync(backupPath)) {
		throw new Error(`Backup destination already exists: ${backupPath}`);
	}

	let sourceDb: DatabaseSync | undefined;
	let operationError: unknown;
	let inspection: Pick<VerifiedBackupEvidence, "integrityCheck" | "rowCount" | "roundCount"> | undefined;
	try {
		sourceDb = new DatabaseSync(source, { readOnly: true });
		options.beforeBackup?.(source);
		await backup(sourceDb, backupPath);

		const copyDb = new DatabaseSync(backupPath, { readOnly: true });
		try {
			inspection = inspectBackup(copyDb);
		} finally {
			copyDb.close();
		}
	} catch (error) {
		operationError = error;
	} finally {
		if (sourceDb !== undefined) {
			try {
				sourceDb.close();
			} catch (error) {
				operationError ??= error;
			}
		}
	}

	const afterClose = hashSourceFiles(source);
	if (!sourceHashesEqual(beforeOpen, afterClose)) {
		throw new Error(`Source hash changed during backup; source evidence is inconclusive: ${source}`);
	}
	if (operationError !== undefined) throw operationError;
	if (inspection === undefined) throw new Error("Backup did not produce verification evidence");

	return {
		source,
		outputDirectory: output,
		backup: backupPath,
		writeTargets: [output, backupPath],
		sourceHashes: { beforeOpen, afterClose },
		...inspection,
	};
}

export const FLOAT32_SCORE_TOLERANCE = 1e-6;

export type ArtifactOptions = Pick<
	QuerySqliteRoundsOptions,
	"configuredHostId" | "hostname" | "fsImpl" | "warn" | "fallbackModel"
>;

export interface DerivativeIndexRow {
	artifact: string;
	rowId: number;
	filePath: string;
	label: string;
	model: string;
	vector: number[];
	embeddingInputHash?: string;
}

export interface CachedQueryIdentity {
	effectiveModel: string;
	storedModel: string;
	filePath: string;
	label: string;
	artifact: string;
	rowId: number;
	vector: number[];
}

export interface CachedQuerySelection {
	queries: ReadonlyMap<string, number[]>;
	identities: CachedQueryIdentity[];
}

export interface ExactBlobBuildEvidence {
	artifact: string;
	source: string;
	output: string;
	buildTimeMs: number;
	dbBytes: number;
	rowCount: number;
}

export interface RoundScoreComparison {
	roundFile: string;
	baselineSimilarity: number;
	exactBlobSimilarity: number | null;
	absoluteDelta: number | null;
}

export interface RoundComparison {
	equivalent: boolean;
	tolerance: number;
	baselineRoundIds: string[];
	exactBlobRoundIds: string[];
	scores: RoundScoreComparison[];
	differences: string[];
}

function readDerivativeRows(roundsDir: string, opts: ArtifactOptions = {}): DerivativeIndexRow[] {
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(roundsDir, opts);
	const rows: DerivativeIndexRow[] = [];
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const artifact of queryable) {
		const db = new DatabaseSync(artifact.path, { readOnly: true });
		try {
			const artifactRows = db
				.prepare(
					"SELECT rowid AS row_id, file_path, label, model, vector, embedding_input_hash FROM index_rows ORDER BY rowid",
				)
				.all() as unknown as Array<{
				row_id: number | bigint;
				file_path: unknown;
				label: unknown;
				model: unknown;
				vector: unknown;
				embedding_input_hash: unknown;
			}>;
			for (const row of artifactRows) {
				rows.push({
					artifact: artifact.name,
					rowId: Number(row.row_id),
					filePath: String(row.file_path),
					label: typeof row.label === "string" ? row.label : "",
					model: typeof row.model === "string" ? row.model : "",
					vector: JSON.parse(String(row.vector)) as number[],
					...(typeof row.embedding_input_hash === "string" && row.embedding_input_hash !== ""
						? { embeddingInputHash: row.embedding_input_hash }
						: {}),
				});
			}
		} finally {
			db.close();
		}
	}
	return rows;
}

/**
 * Select one deterministic cached query per effective model. Model-less rows
 * join the configured fallback model, matching the production filter. The
 * representative is the first row in artifact/row order for each round path;
 * other dimensions remain in the fixture as guard cases.
 */
export function selectCachedQueries(roundsDir: string, opts: ArtifactOptions = {}): CachedQuerySelection {
	const fallbackModel = opts.fallbackModel ?? "";
	const rows = readDerivativeRows(roundsDir, opts).map((row) => ({
		...row,
		effectiveModel: row.model === "" ? fallbackModel : row.model,
	}));
	rows.sort(
		(a, b) =>
			a.effectiveModel.localeCompare(b.effectiveModel) ||
			a.filePath.localeCompare(b.filePath) ||
			a.artifact.localeCompare(b.artifact) ||
			a.rowId - b.rowId,
	);
	const selected = new Map<string, (typeof rows)[number]>();
	for (const row of rows) {
		if (!selected.has(row.effectiveModel)) selected.set(row.effectiveModel, row);
	}
	const identities = [...selected.values()].map((row) => ({
		effectiveModel: row.effectiveModel,
		storedModel: row.model,
		filePath: row.filePath,
		label: row.label,
		artifact: row.artifact,
		rowId: row.rowId,
		vector: [...row.vector],
	}));
	const queries = new Map<string, number[]>();
	for (const identity of identities) queries.set(identity.effectiveModel, [...identity.vector]);
	return { queries, identities };
}

/** SQLite file URI for a read-only open/attach, including hostile path characters. */
function readOnlyUri(artifactPath: string): string {
	const encoded = artifactPath
		.split("/")
		.map((segment) => encodeURIComponent(segment).replaceAll("'", "''"))
		.join("/");
	return `file:${encoded}?mode=ro`;
}

function validateDerivativeOutput(
	sourceDirectory: string,
	outputDirectory: string,
): { source: string; output: string } {
	const source = path.resolve(sourceDirectory);
	const output = path.resolve(outputDirectory);
	if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
		throw new Error(`Derivative source directory does not exist: ${source}`);
	}
	if (fs.existsSync(output)) throw new Error(`Destination already exists; refusing to reuse it: ${output}`);
	if (isPathWithin(output, source) || isPathWithin(source, output)) {
		throw new Error(`Unsafe source/destination overlap: ${source} and ${output}`);
	}
	return { source, output };
}

/**
 * Build disposable BLOB variants of every JSON artifact. The original JSON
 * vector and source rowid are retained for row mapping and tie-break parity;
 * vec_f32(vector) supplies the exact float32 BLOB used by the KNN query.
 */
export function buildExactBlobVariants(
	roundsDir: string,
	outputDirectory: string,
	opts: ArtifactOptions = {},
): ExactBlobBuildEvidence[] {
	const { source, output } = validateDerivativeOutput(roundsDir, outputDirectory);
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(source, opts);
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	fs.mkdirSync(output, { recursive: true });
	const evidence: ExactBlobBuildEvidence[] = [];
	for (const artifact of queryable) {
		const destination = path.join(output, artifact.name);
		const started = performance.now();
		let db: DatabaseSync | undefined;
		let rowCount = 0;
		try {
			db = new DatabaseSync(destination, { allowExtension: true });
			load(db);
			db.exec(`ATTACH DATABASE '${readOnlyUri(artifact.path)}' AS source`);
			db.exec(`CREATE TABLE index_rows (
				file_path TEXT NOT NULL,
				label TEXT NOT NULL DEFAULT '',
				model TEXT NOT NULL DEFAULT '',
				vector TEXT NOT NULL,
				vector_blob BLOB NOT NULL,
				embedding_input_hash TEXT,
				source_rowid INTEGER NOT NULL,
				PRIMARY KEY (file_path, label, model)
			)`);
			db.prepare(`INSERT INTO index_rows
				(file_path, label, model, vector, vector_blob, embedding_input_hash, source_rowid)
				SELECT file_path, label, model, vector, vec_f32(vector), embedding_input_hash, rowid
				FROM source.index_rows ORDER BY rowid`).run();
			const countRow = db.prepare("SELECT COUNT(*) AS count FROM index_rows").get() as { count: number | bigint };
			rowCount = Number(countRow.count);
		} finally {
			db?.close();
		}
		evidence.push({
			artifact: artifact.name,
			source: artifact.path,
			output: destination,
			buildTimeMs: performance.now() - started,
			dbBytes: fs.statSync(destination).size,
			rowCount,
		});
	}
	return evidence;
}

const BLOB_DIMENSION_GUARD = "length(vector_blob) = ? AND length(vector_blob) > 0";

function roundKeySql(col: string): string {
	return `CASE
		WHEN instr(${col}, ':response') > 0 THEN substr(${col}, 1, instr(${col}, ':response') - 1)
		WHEN instr(${col}, ':prompt') > 0 THEN substr(${col}, 1, instr(${col}, ':prompt') - 1)
		WHEN instr(${col}, ':round') > 0 THEN substr(${col}, 1, instr(${col}, ':round') - 1)
		WHEN instr(${col}, ':summary') > 0 THEN substr(${col}, 1, instr(${col}, ':summary') - 1)
		ELSE ${col}
	END`;
}

const ROUND_KEY_SELECT = `${roundKeySql("file_path")} AS round_file, ${labelSuffixSql("file_path")} AS label`;

function modelPredicateSql(model: string, fallbackModel: string): { sql: string; args: string[] } {
	return model === fallbackModel
		? { sql: "(model = '' OR model = ?)", args: [model] }
		: { sql: "model = ?", args: [model] };
}

interface BlobArtifactContext {
	db: DatabaseSync;
	schemas: Array<{ name: string; order: number }>;
	fallbackModel: string;
}

function openBlobArtifacts(roundsDir: string, opts: ArtifactOptions): BlobArtifactContext | null {
	const warn = opts.warn ?? console.warn;
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(roundsDir, opts);
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (queryable.length === 0) return null;
	const db = new DatabaseSync(":memory:", { allowExtension: true });
	try {
		load(db);
		db.function("merge_key", (filePath: unknown, model: unknown) =>
			indexRowMergeKey(String(filePath), typeof model === "string" ? model : ""),
		);
		const schemas: Array<{ name: string; order: number }> = [];
		for (const artifact of queryable) {
			const name = `artifact${schemas.length}`;
			try {
				db.exec(`ATTACH DATABASE '${readOnlyUri(artifact.path)}' AS "${name}"`);
				db.prepare(`SELECT 1 FROM "${name}".index_rows LIMIT 0`).all();
				db.prepare(`SELECT vector_blob FROM "${name}".index_rows LIMIT 0`).all();
				schemas.push({ name, order: schemas.length });
			} catch (error) {
				try {
					db.exec(`DETACH DATABASE "${name}"`);
				} catch {
					// The artifact was not attached.
				}
				warn(
					`Skipping corrupt index artifact ${artifact.path}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (schemas.length === 0) {
			db.close();
			return null;
		}
		return { db, schemas, fallbackModel: opts.fallbackModel ?? "" };
	} catch (error) {
		db.close();
		throw error;
	}
}

interface RawBlobRoundRow {
	file_path: unknown;
	model: unknown;
	vector: unknown;
	embedding_input_hash: unknown;
	dist: unknown;
	src_order: unknown;
	src_rowid: unknown;
	round_file: unknown;
	label: unknown;
}

interface BlobRoundCandidate {
	roundFile: string;
	label: string;
	similarity: number;
	entry: ScoredIndexRound["entry"];
	srcOrder: number;
	srcRowId: number;
}

function toBlobRoundCandidate(row: RawBlobRoundRow): BlobRoundCandidate {
	const entry: ScoredIndexRound["entry"] = {
		...metadataFromRow(row),
		vector: JSON.parse(String(row.vector)) as number[],
	};
	const hash = row.embedding_input_hash;
	if (typeof hash === "string" && hash !== "") entry.embeddingInputHash = hash;
	return {
		roundFile: String(row.round_file),
		label: typeof row.label === "string" ? row.label : "",
		similarity: 1 - Number(row.dist),
		entry,
		srcOrder: Number(row.src_order),
		srcRowId: Number(row.src_rowid),
	};
}

function scoringSort(rows: Array<{ similarity: number; srcOrder: number; srcRowId: number }>): void {
	rows.sort((a, b) => b.similarity - a.similarity || a.srcOrder - b.srcOrder || a.srcRowId - b.srcRowId);
}

function blobRoundGroupBranches(
	schemas: ReadonlyArray<{ name: string; order: number }>,
	fallbackModel: string,
	model: string,
	queryVector: number[],
	opts: QuerySqliteRoundsOptions,
): Array<{ sql: string; args: unknown[] }> {
	const { sql: modelPredicate, args: modelArgs } = modelPredicateSql(model, fallbackModel);
	const scopeArgs = opts.scopeRoundFiles ? [...opts.scopeRoundFiles] : [];
	return schemas.map(({ name, order }) => {
		const sql = `WITH cand AS (
			SELECT file_path, model, vector, vector_blob, embedding_input_hash, source_rowid AS src_rowid
			FROM "${name}".index_rows
			WHERE ${modelPredicate} AND ${BLOB_DIMENSION_GUARD}
		), ranked AS (
			SELECT *, row_number() OVER (
				PARTITION BY merge_key(file_path, model) ORDER BY src_rowid
			) AS rn,
			row_number() OVER (
				PARTITION BY ${roundKeySql("file_path")} ORDER BY vec_distance_cosine(vec_f32(?), vector_blob) ASC, src_rowid ASC
			) AS best_rn
			FROM cand
		)
		SELECT ${ROUND_KEY_SELECT}, file_path, model, vector, embedding_input_hash, dist, ${order} AS src_order, src_rowid
		FROM (
			SELECT *, vec_distance_cosine(vec_f32(?), vector_blob) AS dist FROM ranked
		)
		WHERE rn = 1 AND best_rn = 1
			${scopeArgs.length > 0 ? `AND ${roundKeySql("file_path")} IN (${scopeArgs.map(() => "?").join(", ")})` : ""}
		ORDER BY dist ASC, src_rowid ASC
		LIMIT ?`;
		return {
			sql,
			args: [
				...modelArgs,
				queryVector.length * 4,
				JSON.stringify(queryVector),
				JSON.stringify(queryVector),
				...scopeArgs,
				opts.limit,
			],
		};
	});
}

/** Exact float32 BLOB KNN with the production round-level semantics. */
export function queryExactBlobRounds(
	roundsDir: string,
	queryVectorsByModel: ReadonlyMap<string, number[]>,
	opts: QuerySqliteRoundsOptions,
): ScoredIndexRound[] {
	if (opts.limit <= 0 || queryVectorsByModel.size === 0) return [];
	const ctx = openBlobArtifacts(roundsDir, opts);
	if (ctx === null) return [];
	try {
		const bestByRound = new Map<string, BlobRoundCandidate>();
		for (const [model, queryVector] of queryVectorsByModel) {
			for (const branch of blobRoundGroupBranches(ctx.schemas, ctx.fallbackModel, model, queryVector, opts)) {
				const rows = ctx.db.prepare(branch.sql).all(...(branch.args as [])) as unknown as RawBlobRoundRow[];
				for (const row of rows) {
					const candidate = toBlobRoundCandidate(row);
					const existing = bestByRound.get(candidate.roundFile);
					if (!existing || candidate.similarity > existing.similarity)
						bestByRound.set(candidate.roundFile, candidate);
				}
			}
		}
		const candidates = [...bestByRound.values()];
		scoringSort(candidates);
		return candidates.slice(0, opts.limit).map(({ roundFile, label, similarity, entry }) => ({
			roundFile,
			label,
			similarity,
			entry,
		}));
	} finally {
		ctx.db.close();
	}
}

export function compareRoundResults(
	baseline: readonly ScoredIndexRound[],
	exactBlob: readonly ScoredIndexRound[],
	tolerance = FLOAT32_SCORE_TOLERANCE,
): RoundComparison {
	const baselineRoundIds = baseline.map((row) => row.roundFile);
	const exactBlobRoundIds = exactBlob.map((row) => row.roundFile);
	const differences: string[] = [];
	if (baselineRoundIds.join("\0") !== exactBlobRoundIds.join("\0")) differences.push("round ID/order divergence");
	if (
		new Set(baselineRoundIds).size !== baselineRoundIds.length ||
		new Set(exactBlobRoundIds).size !== exactBlobRoundIds.length
	) {
		differences.push("duplicate round IDs");
	}
	const exactByRound = new Map(exactBlob.map((row) => [row.roundFile, row]));
	const baselineRoundSet = new Set(baselineRoundIds);
	const scores = baseline.map((row) => {
		const other = exactByRound.get(row.roundFile);
		const absoluteDelta = other === undefined ? null : Math.abs(row.similarity - other.similarity);
		if (other === undefined) differences.push(`missing exact round: ${row.roundFile}`);
		else if (absoluteDelta === null || !Number.isFinite(absoluteDelta) || absoluteDelta > tolerance) {
			differences.push(`score divergence: ${row.roundFile} (${absoluteDelta} > ${tolerance})`);
		}
		return {
			roundFile: row.roundFile,
			baselineSimilarity: row.similarity,
			exactBlobSimilarity: other?.similarity ?? null,
			absoluteDelta,
		};
	});
	for (const row of exactBlob) {
		if (!baselineRoundSet.has(row.roundFile)) differences.push(`unexpected exact round: ${row.roundFile}`);
	}
	return {
		equivalent: differences.length === 0,
		tolerance,
		baselineRoundIds,
		exactBlobRoundIds,
		scores,
		differences,
	};
}

export function assertEquivalentRoundResults(
	baseline: readonly ScoredIndexRound[],
	exactBlob: readonly ScoredIndexRound[],
	tolerance = FLOAT32_SCORE_TOLERANCE,
): RoundComparison {
	const comparison = compareRoundResults(baseline, exactBlob, tolerance);
	if (!comparison.equivalent) throw new Error(`Variant semantic divergence: ${comparison.differences.join("; ")}`);
	return comparison;
}

export interface DerivativeComparisonOptions extends QuerySqliteRoundsOptions {
	queries?: ReadonlyMap<string, number[]>;
	tolerance?: number;
}

export interface DerivativeComparisonReport {
	selection: CachedQuerySelection;
	build: ExactBlobBuildEvidence[];
	baseline: ScoredIndexRound[];
	exactBlob: ScoredIndexRound[];
	comparison: RoundComparison;
}

/** Build a disposable BLOB variant and compare it with the public JSON baseline. */
export function compareDerivativeVariants(
	jsonRoundsDir: string,
	outputDirectory: string,
	opts: DerivativeComparisonOptions,
): DerivativeComparisonReport {
	const { queries: suppliedQueries, tolerance = FLOAT32_SCORE_TOLERANCE, ...queryOpts } = opts;
	const build = buildExactBlobVariants(jsonRoundsDir, outputDirectory, queryOpts);
	const selection: CachedQuerySelection = suppliedQueries
		? { queries: suppliedQueries, identities: [] }
		: selectCachedQueries(jsonRoundsDir, queryOpts);
	const baseline = queryIndexSqliteRounds(jsonRoundsDir, selection.queries, queryOpts);
	const exactBlob = queryExactBlobRounds(outputDirectory, selection.queries, queryOpts);
	const comparison = assertEquivalentRoundResults(baseline, exactBlob, tolerance);
	return { selection, build, baseline, exactBlob, comparison };
}

export interface DiskAnnSettings {
	quantizer: "binary" | "int8";
	nNeighbors: number;
	searchListSize: number;
}

export type DiskAnnBuildOptions = ArtifactOptions & {
	settings?: Partial<DiskAnnSettings>;
	fallbackToInt8?: boolean;
};

export interface DiskAnnBlocker {
	phase: "create" | "query" | "proof";
	artifact: string;
	partition?: string;
	model?: string;
	dimension?: number;
	requestedSettings: DiskAnnSettings;
	actualSettings?: DiskAnnSettings;
	error: string;
}

export interface DiskAnnPartitionEvidence {
	artifact: string;
	partition: string;
	table: string;
	model: string;
	dimension: number;
	requestedSettings: DiskAnnSettings;
	settings: DiskAnnSettings;
	rowCount: number;
}

export interface DiskAnnBuildEvidence {
	artifact: string;
	source: string;
	output: string;
	buildTimeMs: number;
	dbBytes: number;
	rowCount: number;
	partitions: DiskAnnPartitionEvidence[];
}

export interface DiskAnnBuildReport {
	requestedSettings: DiskAnnSettings;
	build: DiskAnnBuildEvidence[];
	blockers: DiskAnnBlocker[];
}

export interface DiskAnnProofEvidence {
	table: string;
	schemaSql: string | null;
	queryPlan: Array<{ detail: string }>;
	shadow: Array<{ table: string; rowCount: number | null; error?: string }>;
	state: Array<{ key: string; value: unknown }>;
	stateError?: string;
}

export interface DiskAnnQueryEvidence {
	artifact: string;
	partition: string;
	model: string;
	dimension: number;
	requestedSettings: DiskAnnSettings;
	settings: DiskAnnSettings;
	proof: DiskAnnProofEvidence;
	returnedRowIds: number[];
	mappedSourceRowIds: number[];
}

export interface DiskAnnQueryReport {
	rounds: ScoredIndexRound[];
	evidence: DiskAnnQueryEvidence[];
	blockers: DiskAnnBlocker[];
}

export interface DiskAnnScoreComparison {
	roundFile: string;
	baselineSimilarity: number;
	annSimilarity: number | null;
	absoluteDelta: number | null;
}

export interface DiskAnnComparison {
	k: number;
	baselineRoundIds: string[];
	annRoundIds: string[];
	recallAtK: number;
	rankingDivergence: number;
	orderDivergence: boolean;
	scores: DiskAnnScoreComparison[];
	differences: string[];
}

export interface DiskAnnVariantOptions extends QuerySqliteRoundsOptions {
	queries?: ReadonlyMap<string, number[]>;
	settings?: Partial<DiskAnnSettings>;
	fallbackToInt8?: boolean;
}

export interface DiskAnnVariantReport {
	selection: CachedQuerySelection;
	requestedSettings: DiskAnnSettings;
	build: DiskAnnBuildEvidence[];
	baseline: ScoredIndexRound[];
	ann: ScoredIndexRound[];
	comparison: DiskAnnComparison;
	queryEvidence: DiskAnnQueryEvidence[];
	blockers: DiskAnnBlocker[];
}

const DEFAULT_DISKANN_SETTINGS: DiskAnnSettings = {
	quantizer: "binary",
	nNeighbors: 72,
	searchListSize: 128,
};
const DISKANN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function resolveDiskAnnSettings(settings?: Partial<DiskAnnSettings>): DiskAnnSettings {
	return {
		quantizer: settings?.quantizer ?? DEFAULT_DISKANN_SETTINGS.quantizer,
		nNeighbors: settings?.nNeighbors ?? DEFAULT_DISKANN_SETTINGS.nNeighbors,
		searchListSize: settings?.searchListSize ?? DEFAULT_DISKANN_SETTINGS.searchListSize,
	};
}

function makeDiskAnnBlocker(
	phase: DiskAnnBlocker["phase"],
	artifact: string,
	requestedSettings: DiskAnnSettings,
	error: unknown,
	context: Pick<DiskAnnBlocker, "partition" | "model" | "dimension" | "actualSettings"> = {},
): DiskAnnBlocker {
	return { phase, artifact, requestedSettings, error: errorMessage(error), ...context };
}

function assertDiskAnnSettings(settings: DiskAnnSettings): void {
	if (settings.quantizer !== "binary" && settings.quantizer !== "int8") {
		throw new Error(`Unsupported DiskANN quantizer: ${String(settings.quantizer)}`);
	}
	if (!Number.isInteger(settings.nNeighbors) || settings.nNeighbors <= 0 || settings.nNeighbors % 8 !== 0) {
		throw new Error(`DiskANN n_neighbors must be a positive multiple of 8: ${settings.nNeighbors}`);
	}
	if (!Number.isInteger(settings.searchListSize) || settings.searchListSize <= 0) {
		throw new Error(`DiskANN search_list_size must be a positive integer: ${settings.searchListSize}`);
	}
}

/** Capture the measured query plan and all available vec0 shadow/state statistics. */
export function captureDiskAnnProof(
	db: DatabaseSync,
	table: string,
	querySql: string,
	queryArgs: unknown[] = [],
): DiskAnnProofEvidence {
	if (!DISKANN_IDENTIFIER.test(table)) throw new Error(`Unsafe DiskANN table identifier: ${table}`);
	const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table) as
		| { sql?: unknown }
		| undefined;
	const queryPlan = db.prepare(`EXPLAIN QUERY PLAN ${querySql}`).all(...(queryArgs as [])) as unknown as Array<{
		detail: unknown;
	}>;
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{
		name: unknown;
	}>;
	const shadow: DiskAnnProofEvidence["shadow"] = [];
	for (const row of tables) {
		const name = String(row.name);
		if (!name.startsWith(`${table}_`)) continue;
		try {
			const count = db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as { count: number | bigint };
			shadow.push({ table: name, rowCount: Number(count.count) });
		} catch (error) {
			shadow.push({ table: name, rowCount: null, error: errorMessage(error) });
		}
	}
	let state: DiskAnnProofEvidence["state"] = [];
	let stateError: string | undefined;
	if (shadow.some((row) => row.table === `${table}_info`)) {
		try {
			state = db.prepare(`SELECT key, value FROM "${table}_info"`).all() as unknown as DiskAnnProofEvidence["state"];
		} catch (error) {
			stateError = errorMessage(error);
		}
	}
	return {
		table,
		schemaSql: typeof schema?.sql === "string" ? schema.sql : null,
		queryPlan: queryPlan.map((row) => ({ detail: String(row.detail) })),
		shadow,
		state,
		...(stateError === undefined ? {} : { stateError }),
	};
}

/** Reject exact/unindexed vec0 and any proof without plan plus DiskANN shadow/state evidence. */
export function validateDiskAnnProof(proof: DiskAnnProofEvidence): void {
	const schema = proof.schemaSql ?? "";
	if (!/\bvec0\b/i.test(schema) || !/\bINDEXED\s+BY\s+diskann\s*\(/i.test(schema)) {
		throw new Error(`ANN proof rejected: ${proof.table} is not a DiskANN-indexed vec0 table`);
	}
	// ann-proof mutation target: query plan plus DiskANN shadow/state statistics.
	if (
		proof.queryPlan.length === 0 ||
		!proof.queryPlan.some((row) => row.detail.toUpperCase().includes("VIRTUAL TABLE")) ||
		!proof.shadow.some((row) => row.table === `${proof.table}_diskann_nodes00`) ||
		!proof.state.some((row) => row.key === "diskann_medoid_00")
	) {
		throw new Error(`ANN proof rejected: missing query-plan/statistics evidence for ${proof.table}`);
	}
}

function diskAnnPartitionName(artifact: string, model: string, dimension: number): string {
	return JSON.stringify([artifact, model, dimension]);
}

/** Build disposable, explicitly partitioned DiskANN cosine tables with durable source-row mappings. */
export function buildDiskAnnVariants(
	roundsDir: string,
	outputDirectory: string,
	opts: DiskAnnBuildOptions = {},
): DiskAnnBuildReport {
	const { source, output } = validateDerivativeOutput(roundsDir, outputDirectory);
	const requestedSettings = resolveDiskAnnSettings(opts.settings);
	const fallbackToInt8 = opts.fallbackToInt8 ?? true;
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(source, opts);
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	const rows = readDerivativeRows(source, opts);
	fs.mkdirSync(output, { recursive: true });
	const build: DiskAnnBuildEvidence[] = [];
	const blockers: DiskAnnBlocker[] = [];

	for (const artifact of queryable) {
		const destination = path.join(output, artifact.name);
		const started = performance.now();
		let connection: DatabaseSync | undefined;
		const partitions: DiskAnnPartitionEvidence[] = [];
		let rowCount = 0;
		try {
			const db = new DatabaseSync(destination, { allowExtension: true });
			connection = db;
			load(db);
			db.exec(`CREATE TABLE diskann_partitions (
				name TEXT PRIMARY KEY,
				artifact TEXT NOT NULL,
				model TEXT NOT NULL,
				dimension INTEGER NOT NULL,
				vector_table TEXT NOT NULL,
				requested_settings TEXT NOT NULL,
				settings TEXT NOT NULL,
				row_count INTEGER NOT NULL
			);
			CREATE TABLE diskann_map (
				partition TEXT NOT NULL,
				vector_id INTEGER NOT NULL,
				source_artifact TEXT NOT NULL,
				source_rowid INTEGER NOT NULL,
				file_path TEXT NOT NULL,
				label TEXT NOT NULL,
				model TEXT NOT NULL,
				vector TEXT NOT NULL,
				embedding_input_hash TEXT,
				PRIMARY KEY (partition, vector_id),
				UNIQUE (partition, source_rowid)
			)`);
			const artifactRows = rows.filter((row) => row.artifact === artifact.name);
			rowCount = artifactRows.length;
			const groups = new Map<string, { model: string; dimension: number; rows: DerivativeIndexRow[] }>();
			for (const row of artifactRows) {
				const model = row.model === "" ? (opts.fallbackModel ?? "") : row.model;
				const key = JSON.stringify([model, row.vector.length]);
				const group = groups.get(key);
				if (group === undefined) groups.set(key, { model, dimension: row.vector.length, rows: [row] });
				else group.rows.push(row);
			}
			let partitionIndex = 0;
			for (const group of groups.values()) {
				const table = `ann_${partitionIndex++}`;
				const partition = diskAnnPartitionName(artifact.name, group.model, group.dimension);
				const actualSettings = { ...requestedSettings };
				if (actualSettings.quantizer === "binary" && group.dimension % 8 !== 0 && fallbackToInt8) {
					actualSettings.quantizer = "int8";
				}
				try {
					assertDiskAnnSettings(actualSettings);
					db.exec(`CREATE VIRTUAL TABLE "${table}" USING vec0(
						id integer primary key,
						embedding float[${group.dimension}] distance_metric=cosine
						INDEXED BY diskann(
							neighbor_quantizer=${actualSettings.quantizer},
							n_neighbors=${actualSettings.nNeighbors},
							search_list_size=${actualSettings.searchListSize}
						)
					)`);
					const insertVector = db.prepare(`INSERT INTO "${table}"(id, embedding) VALUES (?, vec_f32(?))`);
					const insertMap = db.prepare(`INSERT INTO diskann_map
						(partition, vector_id, source_artifact, source_rowid, file_path, label, model, vector, embedding_input_hash)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
					for (const row of group.rows) {
						const vector = JSON.stringify(row.vector);
						insertVector.run(BigInt(row.rowId), vector);
						insertMap.run(
							partition,
							BigInt(row.rowId),
							artifact.name,
							BigInt(row.rowId),
							row.filePath,
							row.label,
							row.model,
							vector,
							row.embeddingInputHash ?? null,
						);
					}
					db.prepare(`INSERT INTO diskann_partitions
						(name, artifact, model, dimension, vector_table, requested_settings, settings, row_count)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
						partition,
						artifact.name,
						group.model,
						group.dimension,
						table,
						JSON.stringify(requestedSettings),
						JSON.stringify(actualSettings),
						group.rows.length,
					);
					partitions.push({
						artifact: artifact.name,
						partition,
						table,
						model: group.model,
						dimension: group.dimension,
						requestedSettings: { ...requestedSettings },
						settings: { ...actualSettings },
						rowCount: group.rows.length,
					});
				} catch (error) {
					try {
						db.exec(`DROP TABLE IF EXISTS "${table}"`);
						db.prepare("DELETE FROM diskann_map WHERE partition = ?").run(partition);
						db.prepare("DELETE FROM diskann_partitions WHERE name = ?").run(partition);
					} catch {
						// Preserve the original creation error as the blocker evidence.
					}
					blockers.push(
						makeDiskAnnBlocker("create", artifact.name, requestedSettings, error, {
							partition,
							model: group.model,
							dimension: group.dimension,
							actualSettings: { ...actualSettings },
						}),
					);
				}
			}
		} catch (error) {
			blockers.push(makeDiskAnnBlocker("create", artifact.name, requestedSettings, error));
		} finally {
			connection?.close();
		}
		if (fs.existsSync(destination)) {
			build.push({
				artifact: artifact.name,
				source: artifact.path,
				output: destination,
				buildTimeMs: performance.now() - started,
				dbBytes: fs.statSync(destination).size,
				rowCount,
				partitions,
			});
		}
	}
	return { requestedSettings, build, blockers };
}

interface StoredDiskAnnPartition {
	name: string;
	artifact: string;
	model: string;
	dimension: number;
	vectorTable: string;
	requestedSettings: DiskAnnSettings;
	settings: DiskAnnSettings;
	rowCount: number;
}

interface DiskAnnMapRow {
	vector_id: unknown;
	source_rowid: unknown;
	file_path: unknown;
	label: unknown;
	model: unknown;
	vector: unknown;
	embedding_input_hash: unknown;
}

function readStoredDiskAnnPartitions(db: DatabaseSync): StoredDiskAnnPartition[] {
	const rows = db
		.prepare(`SELECT name, artifact, model, dimension, vector_table, requested_settings, settings, row_count
			FROM diskann_partitions ORDER BY name`)
		.all() as unknown as Array<Record<string, unknown>>;
	return rows.map((row) => ({
		name: String(row.name),
		artifact: String(row.artifact),
		model: String(row.model),
		dimension: Number(row.dimension),
		vectorTable: String(row.vector_table),
		requestedSettings: JSON.parse(String(row.requested_settings)) as DiskAnnSettings,
		settings: JSON.parse(String(row.settings)) as DiskAnnSettings,
		rowCount: Number(row.row_count),
	}));
}

function toDiskAnnCandidate(row: DiskAnnMapRow, distance: unknown, srcOrder: number): BlobRoundCandidate {
	const filePath = String(row.file_path);
	const entry: ScoredIndexRound["entry"] = {
		...metadataFromRow({ file_path: filePath, model: row.model }),
		vector: JSON.parse(String(row.vector)) as number[],
	};
	const hash = row.embedding_input_hash;
	if (typeof hash === "string" && hash !== "") entry.embeddingInputHash = hash;
	return {
		roundFile: indexRoundFileFromPath(filePath),
		label: indexRowSuffix(filePath),
		similarity: 1 - Number(distance),
		entry,
		srcOrder,
		srcRowId: Number(row.source_rowid),
	};
}

function readDiskAnnMap(db: DatabaseSync, partition: string): Map<number, DiskAnnMapRow> {
	const rows = db
		.prepare(`SELECT vector_id, source_rowid, file_path, label, model, vector, embedding_input_hash
			FROM diskann_map WHERE partition = ?`)
		.all(partition) as unknown as DiskAnnMapRow[];
	return new Map(rows.map((row) => [Number(row.vector_id), row]));
}

/** Query only DiskANN partitions; proof or query failures become blockers, never exact-KNN fallback. */
export function queryDiskAnnRounds(
	roundsDir: string,
	queryVectorsByModel: ReadonlyMap<string, number[]>,
	opts: QuerySqliteRoundsOptions,
): DiskAnnQueryReport {
	const report: DiskAnnQueryReport = { rounds: [], evidence: [], blockers: [] };
	if (opts.limit <= 0 || queryVectorsByModel.size === 0) return report;
	const fsImpl = opts.fsImpl ?? fs;
	const { artifacts } = resolveIndexArtifacts(roundsDir, opts);
	const queryable = artifacts
		.filter((artifact) => artifact.ownership !== "legacy" && fsImpl.existsSync(artifact.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	const candidatesByModel = new Map<string, BlobRoundCandidate[]>();
	const bestByRound = new Map<string, BlobRoundCandidate>();

	for (const [srcOrder, artifact] of queryable.entries()) {
		let connection: DatabaseSync | undefined;
		try {
			connection = new DatabaseSync(artifact.path, { readOnly: true, allowExtension: true });
			load(connection);
		} catch (error) {
			report.blockers.push(makeDiskAnnBlocker("query", artifact.name, { ...DEFAULT_DISKANN_SETTINGS }, error));
			continue;
		}
		const db = connection;
		if (db === undefined) continue;
		try {
			let partitions: StoredDiskAnnPartition[];
			try {
				partitions = readStoredDiskAnnPartitions(db);
			} catch (error) {
				report.blockers.push(makeDiskAnnBlocker("query", artifact.name, { ...DEFAULT_DISKANN_SETTINGS }, error));
				continue;
			}
			for (const partition of partitions) {
				for (const [model, queryVector] of queryVectorsByModel) {
					if (partition.model !== model || partition.dimension !== queryVector.length) continue;
					if (!DISKANN_IDENTIFIER.test(partition.vectorTable)) {
						report.blockers.push(
							makeDiskAnnBlocker(
								"proof",
								artifact.name,
								partition.requestedSettings,
								"Unsafe vector table identifier",
								{
									partition: partition.name,
									model,
									dimension: partition.dimension,
									actualSettings: partition.settings,
								},
							),
						);
						continue;
					}
					const querySql = `SELECT id, distance FROM "${partition.vectorTable}" WHERE embedding MATCH ? AND k = ${opts.limit}`;
					let proof: DiskAnnProofEvidence;
					try {
						proof = captureDiskAnnProof(db, partition.vectorTable, querySql, [JSON.stringify(queryVector)]);
						validateDiskAnnProof(proof);
					} catch (error) {
						report.blockers.push(
							makeDiskAnnBlocker("proof", artifact.name, partition.requestedSettings, error, {
								partition: partition.name,
								model,
								dimension: partition.dimension,
								actualSettings: partition.settings,
							}),
						);
						continue;
					}
					let rows: Array<{ id: unknown; distance: unknown }>;
					let mapped: Map<number, DiskAnnMapRow>;
					try {
						rows = db.prepare(querySql).all(JSON.stringify(queryVector)) as unknown as Array<{
							id: unknown;
							distance: unknown;
						}>;
						mapped = readDiskAnnMap(db, partition.name);
					} catch (error) {
						report.blockers.push(
							makeDiskAnnBlocker("query", artifact.name, partition.requestedSettings, error, {
								partition: partition.name,
								model,
								dimension: partition.dimension,
								actualSettings: partition.settings,
							}),
						);
						continue;
					}
					const returnedRowIds = rows.map((row) => Number(row.id));
					const mappedSourceRowIds: number[] = [];
					const candidates: BlobRoundCandidate[] = [];
					for (const row of rows) {
						const mapRow = mapped.get(Number(row.id));
						if (mapRow === undefined) {
							report.blockers.push(
								makeDiskAnnBlocker(
									"query",
									artifact.name,
									partition.requestedSettings,
									`Unmapped DiskANN rowid: ${String(row.id)}`,
									{
										partition: partition.name,
										model,
										dimension: partition.dimension,
										actualSettings: partition.settings,
									},
								),
							);
							continue;
						}
						mappedSourceRowIds.push(Number(mapRow.source_rowid));
						candidates.push(toDiskAnnCandidate(mapRow, row.distance, srcOrder));
					}
					report.evidence.push({
						artifact: artifact.name,
						partition: partition.name,
						model,
						dimension: partition.dimension,
						requestedSettings: partition.requestedSettings,
						settings: partition.settings,
						proof,
						returnedRowIds,
						mappedSourceRowIds,
					});
					const modelCandidates = candidatesByModel.get(model) ?? [];
					modelCandidates.push(...candidates);
					candidatesByModel.set(model, modelCandidates);
				}
			}
		} finally {
			db.close();
		}
	}

	for (const candidates of candidatesByModel.values()) {
		const deduped = new Map<string, BlobRoundCandidate>();
		for (const candidate of candidates) {
			if (opts.scopeRoundFiles !== undefined && !opts.scopeRoundFiles.has(candidate.roundFile)) continue;
			const key = indexRowMergeKey(candidate.entry.filePath, candidate.entry.model);
			const existing = deduped.get(key);
			if (
				existing === undefined ||
				candidate.srcOrder < existing.srcOrder ||
				(candidate.srcOrder === existing.srcOrder && candidate.srcRowId < existing.srcRowId)
			) {
				deduped.set(key, candidate);
			}
		}
		const bestForModel = new Map<string, BlobRoundCandidate>();
		for (const candidate of deduped.values()) {
			const existing = bestForModel.get(candidate.roundFile);
			if (
				existing === undefined ||
				candidate.similarity > existing.similarity ||
				(candidate.similarity === existing.similarity &&
					(candidate.srcOrder < existing.srcOrder ||
						(candidate.srcOrder === existing.srcOrder && candidate.srcRowId < existing.srcRowId)))
			) {
				bestForModel.set(candidate.roundFile, candidate);
			}
		}
		for (const candidate of bestForModel.values()) {
			const existing = bestByRound.get(candidate.roundFile);
			if (existing === undefined || candidate.similarity > existing.similarity)
				bestByRound.set(candidate.roundFile, candidate);
		}
	}
	const candidates = [...bestByRound.values()];
	scoringSort(candidates);
	report.rounds = candidates.slice(0, opts.limit).map(({ roundFile, label, similarity, entry }) => ({
		roundFile,
		label,
		similarity,
		entry,
	}));
	return report;
}

/** Recall and same-position ranking divergence against the production JSON baseline. */
export function compareDiskAnnResults(
	baseline: readonly ScoredIndexRound[],
	ann: readonly ScoredIndexRound[],
	k = baseline.length,
): DiskAnnComparison {
	const limit = Math.max(0, Math.floor(k));
	const baselineTop = baseline.slice(0, limit);
	const annTop = ann.slice(0, limit);
	const baselineRoundIds = baselineTop.map((row) => row.roundFile);
	const annRoundIds = annTop.map((row) => row.roundFile);
	const baselineSet = new Set(baselineRoundIds);
	const annSet = new Set(annRoundIds);
	const hits = annRoundIds.filter((roundFile) => baselineSet.has(roundFile)).length;
	const recallAtK = baselineRoundIds.length === 0 ? 1 : hits / baselineRoundIds.length;
	const comparedLength = Math.max(baselineRoundIds.length, annRoundIds.length);
	let samePosition = 0;
	for (let index = 0; index < comparedLength; index += 1) {
		if (baselineRoundIds[index] !== undefined && baselineRoundIds[index] === annRoundIds[index]) samePosition += 1;
	}
	const rankingDivergence = comparedLength === 0 ? 0 : 1 - samePosition / comparedLength;
	const annByRound = new Map(annTop.map((row) => [row.roundFile, row]));
	const scores = baselineTop.map((row) => {
		const other = annByRound.get(row.roundFile);
		return {
			roundFile: row.roundFile,
			baselineSimilarity: row.similarity,
			annSimilarity: other?.similarity ?? null,
			absoluteDelta: other === undefined ? null : Math.abs(row.similarity - other.similarity),
		};
	});
	const differences: string[] = [];
	const orderDivergence = baselineRoundIds.join("\0") !== annRoundIds.join("\0");
	if (orderDivergence) differences.push("round ID/order divergence");
	for (const roundFile of baselineRoundIds)
		if (!annSet.has(roundFile)) differences.push(`missing ANN round: ${roundFile}`);
	for (const roundFile of annRoundIds)
		if (!baselineSet.has(roundFile)) differences.push(`unexpected ANN round: ${roundFile}`);
	return {
		k: limit,
		baselineRoundIds,
		annRoundIds,
		recallAtK,
		rankingDivergence,
		orderDivergence,
		scores,
		differences,
	};
}

/** Build and query a disposable DiskANN variant, retaining all proof and blocker evidence. */
export function compareDiskAnnVariant(
	jsonRoundsDir: string,
	outputDirectory: string,
	opts: DiskAnnVariantOptions,
): DiskAnnVariantReport {
	const { queries: suppliedQueries, settings, fallbackToInt8, ...queryOpts } = opts;
	const buildReport = buildDiskAnnVariants(jsonRoundsDir, outputDirectory, {
		...queryOpts,
		settings,
		fallbackToInt8,
	});
	const selection: CachedQuerySelection = suppliedQueries
		? { queries: suppliedQueries, identities: [] }
		: selectCachedQueries(jsonRoundsDir, queryOpts);
	const baseline = queryIndexSqliteRounds(jsonRoundsDir, selection.queries, queryOpts);
	const annReport = queryDiskAnnRounds(outputDirectory, selection.queries, queryOpts);
	return {
		selection,
		requestedSettings: buildReport.requestedSettings,
		build: buildReport.build,
		baseline,
		ann: annReport.rounds,
		comparison: compareDiskAnnResults(baseline, annReport.rounds, queryOpts.limit),
		queryEvidence: annReport.evidence,
		blockers: [...buildReport.blockers, ...annReport.blockers],
	};
}

export const BENCHMARK_VARIANTS = ["json", "exact-blob", "diskann"] as const;
export type BenchmarkVariant = (typeof BENCHMARK_VARIANTS)[number];
export const CACHED_QUERY_MANIFEST_VERSION = 1;

export interface CachedQueryManifestEntry extends CachedQueryIdentity {
	id: string;
}

export interface CachedQueryManifest {
	version: typeof CACHED_QUERY_MANIFEST_VERSION;
	selection: "first-row-per-effective-model";
	queries: CachedQueryManifestEntry[];
	sha256: string;
}

export interface SanitizedCachedQueryManifest {
	version: typeof CACHED_QUERY_MANIFEST_VERSION;
	selection: string;
	queries: Array<{
		id: string;
		model: string;
		dimension: number;
		vectorSha256: string;
	}>;
	sha256: string;
}

function sha256Json(value: unknown): string {
	return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Freeze the deterministic representative selection into a serializable manifest. */
export function manifestFromCachedQuerySelection(selection: CachedQuerySelection): CachedQueryManifest {
	const identities = [...selection.identities].sort(
		(a, b) =>
			a.effectiveModel.localeCompare(b.effectiveModel) ||
			a.filePath.localeCompare(b.filePath) ||
			a.artifact.localeCompare(b.artifact) ||
			a.rowId - b.rowId,
	);
	const body: Omit<CachedQueryManifest, "sha256"> = {
		version: CACHED_QUERY_MANIFEST_VERSION,
		selection: "first-row-per-effective-model",
		queries: identities.map((identity, index) => ({
			...identity,
			id: `query-${String(index + 1).padStart(2, "0")}`,
		})),
	};
	return { ...body, sha256: sha256Json(body) };
}

/** Select once from a verified derivative; every variant receives this same object. */
export function createFixedCachedQueryManifest(roundsDir: string, opts: ArtifactOptions = {}): CachedQueryManifest {
	return manifestFromCachedQuerySelection(selectCachedQueries(roundsDir, opts));
}

export function cachedQueryMap(manifest: CachedQueryManifest): Map<string, number[]> {
	const queries = new Map<string, number[]>();
	for (const query of manifest.queries) {
		if (queries.has(query.effectiveModel)) throw new Error(`Duplicate cached query model: ${query.effectiveModel}`);
		queries.set(query.effectiveModel, [...query.vector]);
	}
	return queries;
}

function cachedQueryHash(query: CachedQueryManifestEntry): string {
	return sha256Json({ model: query.effectiveModel, vector: query.vector });
}

export interface CorpusIdentity {
	rowCount: number;
	distinctRounds: number;
	models: string[];
	dimensions: number[];
	artifacts: string[];
}

/** Inspect actual derivative contents rather than inferring corpus identity from the query manifest. */
export function inspectDerivativeCorpus(roundsDir: string, opts: ArtifactOptions = {}): CorpusIdentity {
	const rows = readDerivativeRows(roundsDir, opts);
	const fallbackModel = opts.fallbackModel ?? "";
	return {
		rowCount: rows.length,
		distinctRounds: new Set(rows.map((row) => indexRoundFileFromPath(row.filePath))).size,
		models: [...new Set(rows.map((row) => (row.model === "" ? fallbackModel : row.model)))].sort(),
		dimensions: [...new Set(rows.map((row) => row.vector.length))].sort((a, b) => a - b),
		artifacts: [...new Set(rows.map((row) => row.artifact))].sort(),
	};
}

export type MeasurementPhase = "warmup" | "measured";

export interface MeasurementRunIdentity {
	runId: string;
	cycleId: string;
	queryId: string;
	querySha256: string;
	variant: BenchmarkVariant;
	phase: MeasurementPhase;
	repetition: number;
	order: number;
	manifestSha256: string;
	topK: number;
	freshProcess: true;
}

export interface ControlledCycleIdentity {
	cycleId: string;
	queryId: string;
	phase: MeasurementPhase;
	repetition: number;
	order: BenchmarkVariant[];
}

export interface ControlledMeasurementPlan {
	manifestSha256: string;
	topK: number;
	warmups: number;
	repetitions: number;
	variants: BenchmarkVariant[];
	cycles: ControlledCycleIdentity[];
	runs: MeasurementRunIdentity[];
}

export interface BenchmarkArtifactOptions {
	configuredHostId?: string;
	hostname?: string;
	fallbackModel?: string;
}

export interface ChildRunRequest {
	run: MeasurementRunIdentity;
	query: CachedQueryManifestEntry;
	variant: BenchmarkVariant;
	roundsDir: string;
	topK: number;
	artifactOptions: BenchmarkArtifactOptions;
}

export interface ChildRunResult {
	/** Wall time is measured by the parent around the fresh child process. */
	wallMs?: number;
	cpuUserMs: number;
	cpuSystemMs: number;
	peakRssBytes: number;
	processId?: number;
	rounds?: ScoredIndexRound[];
	evidence?: DiskAnnQueryEvidence[];
	blockers?: DiskAnnBlocker[];
	correctness?: boolean;
	recallAtK?: number;
	rankingDivergence?: number;
}

export type BenchmarkChildRunner = (request: ChildRunRequest) => ChildRunResult | Promise<ChildRunResult>;

export interface MeasurementSample extends ChildRunResult {
	run: MeasurementRunIdentity;
	wallMs: number;
	cpuMs: number;
}

export interface ControlledMeasurementPlanOptions {
	topK: number;
	warmups?: number;
	repetitions?: number;
	variants?: readonly BenchmarkVariant[];
}

export interface ControlledMeasurementOptions extends ControlledMeasurementPlanOptions {
	variantRoundsDirs: Record<BenchmarkVariant, string>;
	artifactOptions?: BenchmarkArtifactOptions;
	runChild: BenchmarkChildRunner;
}

export interface ControlledMeasurementResult {
	plan: ControlledMeasurementPlan;
	samples: MeasurementSample[];
}

function rotateVariants(variants: readonly BenchmarkVariant[], offset: number): BenchmarkVariant[] {
	return variants.map((_, index) => variants[(index + offset) % variants.length] as BenchmarkVariant);
}

/** Alternate direction where possible, while never allowing a consecutive variant at a cycle boundary. */
function nextVariantOrder(
	variants: readonly BenchmarkVariant[],
	cycleIndex: number,
	previous: BenchmarkVariant | undefined,
): BenchmarkVariant[] {
	const base = cycleIndex % 2 === 0 ? [...variants] : [...variants].reverse();
	for (let offset = 0; offset < base.length; offset += 1) {
		const order = rotateVariants(base, offset);
		if (previous === undefined || order[0] !== previous) return order;
	}
	throw new Error("Controlled schedule requires at least two distinct variants");
}

export function planControlledMeasurement(
	manifest: CachedQueryManifest,
	options: ControlledMeasurementPlanOptions,
): ControlledMeasurementPlan {
	const warmups = options.warmups ?? 3;
	const repetitions = options.repetitions ?? 15;
	if (!Number.isInteger(options.topK) || options.topK <= 0) throw new Error("topK must be a positive integer");
	if (!Number.isInteger(warmups) || warmups < 0) throw new Error("warmups must be a non-negative integer");
	if (!Number.isInteger(repetitions) || repetitions <= 0) throw new Error("repetitions must be a positive integer");
	const variants = [...(options.variants ?? BENCHMARK_VARIANTS)];
	if (variants.length < 2 || new Set(variants).size !== variants.length) {
		throw new Error("Controlled schedule requires at least two distinct variants");
	}
	const cycles: ControlledCycleIdentity[] = [];
	const runs: MeasurementRunIdentity[] = [];
	let previous: BenchmarkVariant | undefined;
	let cycleIndex = 0;
	let order = 0;
	for (const query of manifest.queries) {
		for (const phase of ["warmup", "measured"] as const) {
			const count = phase === "warmup" ? warmups : repetitions;
			for (let repetition = 0; repetition < count; repetition += 1) {
				const cycleId = `${query.id}:${phase}:${repetition}`;
				const variantOrder = nextVariantOrder(variants, cycleIndex, previous);
				cycles.push({ cycleId, queryId: query.id, phase, repetition, order: variantOrder });
				for (const variant of variantOrder) {
					runs.push({
						runId: `${cycleId}:${variant}:${order}`,
						cycleId,
						queryId: query.id,
						querySha256: cachedQueryHash(query),
						variant,
						phase,
						repetition,
						order,
						manifestSha256: manifest.sha256,
						topK: options.topK,
						freshProcess: true,
					});
					previous = variant;
					order += 1;
				}
				cycleIndex += 1;
			}
		}
	}
	return {
		manifestSha256: manifest.sha256,
		topK: options.topK,
		warmups,
		repetitions,
		variants,
		cycles,
		runs,
	};
}

function assertMeasurementMetric(value: number, label: string): void {
	if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a finite non-negative number`);
}

/** Execute every warm-up and measured identity through the injected fresh-process runner. */
export async function executeControlledMeasurement(
	manifest: CachedQueryManifest,
	options: ControlledMeasurementOptions,
): Promise<ControlledMeasurementResult> {
	const plan = planControlledMeasurement(manifest, options);
	const queries = new Map(manifest.queries.map((query) => [query.id, query]));
	const samples: MeasurementSample[] = [];
	for (const run of plan.runs) {
		const query = queries.get(run.queryId);
		if (query === undefined) throw new Error(`Missing cached query identity: ${run.queryId}`);
		const started = performance.now();
		const result = await options.runChild({
			run,
			query,
			variant: run.variant,
			roundsDir: options.variantRoundsDirs[run.variant],
			topK: plan.topK,
			artifactOptions: options.artifactOptions ?? {},
		});
		const wallMs = result.wallMs ?? performance.now() - started;
		assertMeasurementMetric(wallMs, "wallMs");
		assertMeasurementMetric(result.cpuUserMs, "cpuUserMs");
		assertMeasurementMetric(result.cpuSystemMs, "cpuSystemMs");
		assertMeasurementMetric(result.peakRssBytes, "peakRssBytes");
		samples.push({ ...result, wallMs, cpuMs: result.cpuUserMs + result.cpuSystemMs, run });
	}
	return { plan, samples };
}

/** Nearest-rank percentile, with the method fixed for reproducible reports. */
export function percentile(values: readonly number[], probability: number): number {
	if (values.length === 0) throw new Error("Cannot calculate a percentile without samples");
	if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
		throw new Error("Percentile probability must be between 0 and 1");
	}
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.max(1, Math.ceil(probability * sorted.length));
	const value = sorted[rank - 1];
	if (value === undefined) throw new Error("Percentile rank is outside the sample");
	return value;
}

export interface VariantBuildMeasurement {
	buildTimeMs: number;
	dbBytes: number;
	rowCount: number;
}

export interface VariantCorrectness {
	completed: boolean;
	equivalent: boolean;
	failedRunIds: string[];
}

export interface VariantBlockerSummary {
	phase: DiskAnnBlocker["phase"];
	count: number;
}

export interface VariantAggregate {
	variant: BenchmarkVariant;
	buildTimeMs: number | null;
	dbBytes: number | null;
	rowCount: number | null;
	queryCount: number;
	measuredRunCount: number;
	wallMs: { p50: number | null; p95: number | null; p99: number | null };
	cpuMsPerQuery: number | null;
	cpuMsPerRun: number | null;
	peakRssBytes: number | null;
	correctness: VariantCorrectness;
	recallAtK: number | null;
	rankingDivergence: number | null;
	blockers: VariantBlockerSummary[];
	blockerEvidence?: DiskAnnBlocker[];
	queryEvidence?: DiskAnnQueryEvidence[];
	annProofValid: boolean | null;
}

function average(values: readonly number[]): number {
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function summarizeBlockers(blockers: readonly DiskAnnBlocker[]): VariantBlockerSummary[] {
	const counts = new Map<DiskAnnBlocker["phase"], number>();
	for (const blocker of blockers) counts.set(blocker.phase, (counts.get(blocker.phase) ?? 0) + 1);
	return [...counts].map(([phase, count]) => ({ phase, count }));
}

function validAnnProof(evidence: readonly DiskAnnQueryEvidence[]): boolean {
	if (evidence.length === 0) return false;
	try {
		for (const item of evidence) validateDiskAnnProof(item.proof);
		return true;
	} catch {
		return false;
	}
}

export function aggregateVariantMeasurements(
	manifest: CachedQueryManifest,
	plan: ControlledMeasurementPlan,
	samples: readonly MeasurementSample[],
	builds: Partial<Record<BenchmarkVariant, VariantBuildMeasurement>> = {},
	buildBlockers: Partial<Record<BenchmarkVariant, readonly DiskAnnBlocker[]>> = {},
): VariantAggregate[] {
	return BENCHMARK_VARIANTS.map((variant) => {
		const measured = samples.filter((sample) => sample.run.variant === variant && sample.run.phase === "measured");
		const expectedRuns = plan.variants.includes(variant) ? manifest.queries.length * plan.repetitions : 0;
		const blockers = [...(buildBlockers[variant] ?? []), ...measured.flatMap((sample) => sample.blockers ?? [])];
		const build = builds[variant];
		const complete =
			expectedRuns > 0 &&
			measured.length === expectedRuns &&
			measured.every(
				(sample) =>
					sample.correctness !== false &&
					typeof sample.recallAtK === "number" &&
					typeof sample.rankingDivergence === "number",
			);
		const recalls = measured.map((sample) => sample.recallAtK);
		const divergences = measured.map((sample) => sample.rankingDivergence);
		const hasRecalls = measured.length > 0 && recalls.every((value): value is number => typeof value === "number");
		const hasDivergences =
			measured.length > 0 && divergences.every((value): value is number => typeof value === "number");
		const queryEvidence = measured.flatMap((sample) => sample.evidence ?? []);
		return {
			variant,
			buildTimeMs: build?.buildTimeMs ?? null,
			dbBytes: build?.dbBytes ?? null,
			rowCount: build?.rowCount ?? null,
			queryCount: manifest.queries.length,
			measuredRunCount: measured.length,
			wallMs:
				measured.length === 0
					? { p50: null, p95: null, p99: null }
					: {
							p50: percentile(
								measured.map((sample) => sample.wallMs),
								0.5,
							),
							p95: percentile(
								measured.map((sample) => sample.wallMs),
								0.95,
							),
							p99: percentile(
								measured.map((sample) => sample.wallMs),
								0.99,
							),
						},
			cpuMsPerQuery:
				measured.length === 0 || manifest.queries.length === 0
					? null
					: measured.reduce((sum, sample) => sum + sample.cpuMs, 0) / manifest.queries.length,
			cpuMsPerRun: measured.length === 0 ? null : average(measured.map((sample) => sample.cpuMs)),
			peakRssBytes: measured.length === 0 ? null : Math.max(...measured.map((sample) => sample.peakRssBytes)),
			correctness: {
				completed: complete,
				equivalent: measured.length > 0 && measured.every((sample) => sample.correctness === true),
				failedRunIds: measured.filter((sample) => sample.correctness !== true).map((sample) => sample.run.runId),
			},
			recallAtK: hasRecalls ? average(recalls as number[]) : null,
			rankingDivergence: hasDivergences ? average(divergences as number[]) : null,
			blockers: summarizeBlockers(blockers),
			blockerEvidence: blockers,
			queryEvidence,
			annProofValid: variant === "diskann" ? validAnnProof(queryEvidence) : null,
		};
	});
}

export type RecommendationChoice = "keep-current" | "adopt-BLOB-KNN" | "pursue-ANN" | "follow-up-spike";

export interface BenchmarkRecommendation {
	choice: RecommendationChoice;
	rationale: string;
	limitations: string[];
	evidence: {
		jsonWallP50Ms: number | null;
		exactBlobWallP50Ms: number | null;
		diskAnnWallP50Ms: number | null;
		diskAnnRecallAtK: number | null;
	};
}

export interface CorpusIdentityWithHash extends CorpusIdentity {
	sha256: string;
}

export interface SanitizedCorpusIdentity {
	sha256: string;
	rowCount: number;
	distinctRounds: number;
	models: string[];
	dimensions: number[];
}

export interface BenchmarkRunMetadataBase {
	runId: string;
	corpus: CorpusIdentityWithHash | SanitizedCorpusIdentity;
	topK: number;
	warmups: number;
	repetitions: number;
	variants: BenchmarkVariant[];
	blockedVariants: BenchmarkVariant[];
	queryCount: number;
	measuredRunCount: number;
	warmupRunCount: number;
	cycles: ControlledCycleIdentity[];
	runs: MeasurementRunIdentity[];
	order: BenchmarkVariant[];
	embeddingApiCalls: 0;
	networkCalls: 0;
	measurementIncludesEmbeddingApi: false;
	measurementIncludesNetwork: false;
}

export interface RawBenchmarkRunMetadata extends BenchmarkRunMetadataBase {
	corpus: CorpusIdentityWithHash;
}

export interface SanitizedBenchmarkRunMetadata extends BenchmarkRunMetadataBase {
	corpus: SanitizedCorpusIdentity;
}

export interface SanitizedSafetyEvidence {
	integrityCheck: string;
	rowCount: number;
	roundCount: number;
	sourceHashMatch: boolean;
	sourceFilesHashed: number;
	writeTargetsWithinDerivatives: boolean;
}

export type SanitizedVariantAggregate = Omit<VariantAggregate, "blockerEvidence" | "queryEvidence">;

export interface RawBenchmarkReport {
	schemaVersion: 1;
	kind: "raw";
	manifest: CachedQueryManifest;
	run: RawBenchmarkRunMetadata;
	safety: VerifiedBackupEvidence;
	variants: VariantAggregate[];
	samples: MeasurementSample[];
	recommendation: BenchmarkRecommendation;
}

export interface SanitizedBenchmarkReport {
	schemaVersion: 1;
	kind: "sanitized";
	manifest: SanitizedCachedQueryManifest;
	run: SanitizedBenchmarkRunMetadata;
	safety: SanitizedSafetyEvidence;
	variants: SanitizedVariantAggregate[];
	recommendation: BenchmarkRecommendation;
}

export type BenchmarkReport = RawBenchmarkReport | SanitizedBenchmarkReport;

function metricText(value: number | null): string {
	return value === null ? "n/a" : value.toFixed(3);
}

/** Choose only from the recorded controlled evidence; incomplete evidence always needs a follow-up. */
export function recommendBenchmark(variants: readonly VariantAggregate[]): BenchmarkRecommendation {
	const json = variants.find((variant) => variant.variant === "json");
	const exact = variants.find((variant) => variant.variant === "exact-blob");
	const ann = variants.find((variant) => variant.variant === "diskann");
	if (json === undefined || exact === undefined || ann === undefined) throw new Error("Missing benchmark variants");
	const evidence = {
		jsonWallP50Ms: json.wallMs.p50,
		exactBlobWallP50Ms: exact.wallMs.p50,
		diskAnnWallP50Ms: ann.wallMs.p50,
		diskAnnRecallAtK: ann.recallAtK,
	};
	const incomplete = variants.some(
		(variant) =>
			variant.measuredRunCount === 0 ||
			!variant.correctness.completed ||
			(variant.variant === "diskann" && variant.annProofValid !== true),
	);
	let choice: RecommendationChoice;
	let limitations: string[];
	if (incomplete) {
		choice = "follow-up-spike";
		limitations = ["One or more variants lacks complete measurements, correctness, or ANN proof evidence."];
	} else if (
		ann.wallMs.p50 !== null &&
		exact.wallMs.p50 !== null &&
		ann.recallAtK !== null &&
		ann.recallAtK >= 0.9 &&
		ann.wallMs.p50 < exact.wallMs.p50
	) {
		choice = "pursue-ANN";
		limitations = ["Review ANN recall, ranking divergence, and production safety before adoption."];
	} else if (
		exact.wallMs.p50 !== null &&
		json.wallMs.p50 !== null &&
		exact.wallMs.p50 <= json.wallMs.p50 &&
		exact.correctness.equivalent
	) {
		choice = "adopt-BLOB-KNN";
		limitations = ["Exact BLOB parity is fixture/measurement evidence, not a production migration approval."];
	} else {
		choice = "keep-current";
		limitations = ["The measured trade-offs do not justify changing the current JSON path."];
	}
	return {
		choice,
		rationale: `Controlled p50 wall ms — JSON: ${metricText(json.wallMs.p50)}, exact BLOB: ${metricText(exact.wallMs.p50)}, DiskANN: ${metricText(ann.wallMs.p50)}; DiskANN recall@k: ${metricText(ann.recallAtK)}.`,
		limitations,
		evidence,
	};
}

export interface BenchmarkReportInput {
	runId?: string;
	corpus: CorpusIdentityWithHash;
	safety: VerifiedBackupEvidence;
	manifest: CachedQueryManifest;
	measurement: ControlledMeasurementResult;
	builds?: Partial<Record<BenchmarkVariant, VariantBuildMeasurement>>;
	blockers?: Partial<Record<BenchmarkVariant, readonly DiskAnnBlocker[]>>;
}

export function createBenchmarkReport(input: BenchmarkReportInput): RawBenchmarkReport {
	const { plan, samples } = input.measurement;
	const variants = aggregateVariantMeasurements(input.manifest, plan, samples, input.builds, input.blockers);
	const measuredRuns = plan.runs.filter((run) => run.phase === "measured");
	const warmupRuns = plan.runs.filter((run) => run.phase === "warmup");
	return {
		schemaVersion: 1,
		kind: "raw",
		manifest: input.manifest,
		run: {
			runId: input.runId ?? `run-${input.manifest.sha256.slice(0, 16)}`,
			corpus: input.corpus,
			topK: plan.topK,
			warmups: plan.warmups,
			repetitions: plan.repetitions,
			variants: [...plan.variants],
			blockedVariants: BENCHMARK_VARIANTS.filter((variant) => !plan.variants.includes(variant)),
			queryCount: input.manifest.queries.length,
			measuredRunCount: measuredRuns.length,
			warmupRunCount: warmupRuns.length,
			cycles: plan.cycles,
			runs: plan.runs,
			order: measuredRuns.map((run) => run.variant),
			embeddingApiCalls: 0,
			networkCalls: 0,
			measurementIncludesEmbeddingApi: false,
			measurementIncludesNetwork: false,
		},
		safety: input.safety,
		variants,
		samples,
		recommendation: recommendBenchmark(variants),
	};
}

export function sanitizeBenchmarkReport(report: RawBenchmarkReport): SanitizedBenchmarkReport {
	validateBenchmarkReport(report);
	const { corpus, ...run } = report.run;
	return {
		schemaVersion: 1,
		kind: "sanitized",
		manifest: {
			version: report.manifest.version,
			selection: report.manifest.selection,
			queries: report.manifest.queries.map((query) => ({
				id: query.id,
				model: query.effectiveModel,
				dimension: query.vector.length,
				vectorSha256: cachedQueryHash(query),
			})),
			sha256: report.manifest.sha256,
		},
		run: {
			...run,
			corpus: {
				sha256: corpus.sha256,
				rowCount: corpus.rowCount,
				distinctRounds: corpus.distinctRounds,
				models: [...corpus.models],
				dimensions: [...corpus.dimensions],
			},
		},
		safety: {
			integrityCheck: report.safety.integrityCheck,
			rowCount: report.safety.rowCount,
			roundCount: report.safety.roundCount,
			sourceHashMatch:
				JSON.stringify(report.safety.sourceHashes.beforeOpen) ===
				JSON.stringify(report.safety.sourceHashes.afterClose),
			sourceFilesHashed: Object.keys(report.safety.sourceHashes.beforeOpen).length,
			writeTargetsWithinDerivatives: report.safety.writeTargets.every(
				(target) =>
					isPathWithin(report.safety.outputDirectory, target) &&
					target !== report.safety.source &&
					!isPathWithin(path.dirname(report.safety.source), target),
			),
		},
		variants: report.variants.map((variant) => ({
			variant: variant.variant,
			buildTimeMs: variant.buildTimeMs,
			dbBytes: variant.dbBytes,
			rowCount: variant.rowCount,
			queryCount: variant.queryCount,
			measuredRunCount: variant.measuredRunCount,
			wallMs: { ...variant.wallMs },
			cpuMsPerQuery: variant.cpuMsPerQuery,
			cpuMsPerRun: variant.cpuMsPerRun,
			peakRssBytes: variant.peakRssBytes,
			correctness: { ...variant.correctness, failedRunIds: [...variant.correctness.failedRunIds] },
			recallAtK: variant.recallAtK,
			rankingDivergence: variant.rankingDivergence,
			blockers: variant.blockers.map((blocker) => ({ ...blocker })),
			annProofValid: variant.annProofValid,
		})),
		recommendation: {
			...report.recommendation,
			limitations: [...report.recommendation.limitations],
			evidence: { ...report.recommendation.evidence },
		},
	};
}

export function renderBenchmarkMarkdown(report: BenchmarkReport): string {
	if (report.kind === "raw") {
		return `# SQLite vector benchmark raw report\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
	}
	const rows = report.variants
		.map((variant) =>
			[
				variant.variant,
				metricText(variant.wallMs.p50),
				metricText(variant.wallMs.p95),
				metricText(variant.wallMs.p99),
				metricText(variant.cpuMsPerQuery),
				metricText(variant.peakRssBytes),
				metricText(variant.buildTimeMs),
				metricText(variant.dbBytes),
				metricText(variant.recallAtK),
			].join(" | "),
		)
		.join("\n");
	return `# SQLite vector benchmark\n\n## Run identity\n\n- Run: ${report.run.runId}\n- Corpus SHA-256: ${report.run.corpus.sha256}\n- Query manifest SHA-256: ${report.manifest.sha256}\n- Top-k: ${report.run.topK}\n- Warm-ups / repetitions: ${report.run.warmups} / ${report.run.repetitions}\n- Embedding API calls: ${report.run.embeddingApiCalls}; network calls: ${report.run.networkCalls}\n\n## Controlled measurements\n\n| Variant | Wall p50 ms | Wall p95 ms | Wall p99 ms | CPU ms/query | Peak RSS bytes | Build ms | DB bytes | Recall@k |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|\n${rows}\n\n## Safety\n\n- Integrity: ${report.safety.integrityCheck}; source hashes match: ${report.safety.sourceHashMatch}; derivative-only write targets: ${report.safety.writeTargetsWithinDerivatives}\n\n## Recommendation\n\n### ${report.recommendation.choice}\n\n${report.recommendation.rationale}\n\n${report.recommendation.limitations.map((limitation) => `- ${limitation}`).join("\n")}\n`;
}

export interface BenchmarkReportPaths {
	rawJson: string;
	rawMarkdown: string;
	sanitizedJson: string;
	sanitizedMarkdown: string;
}

export type BenchmarkReportFs = AtomicWriteFs & Pick<typeof fs, "mkdirSync">;

export function benchmarkReportPaths(outputDirectory: string): BenchmarkReportPaths {
	return {
		rawJson: path.join(outputDirectory, "sqlite-vector-benchmark.local.json"),
		rawMarkdown: path.join(outputDirectory, "sqlite-vector-benchmark.local.md"),
		sanitizedJson: path.join(outputDirectory, "sqlite-vector-benchmark.json"),
		sanitizedMarkdown: path.join(outputDirectory, "sqlite-vector-benchmark.md"),
	};
}

/** Publish each raw and sanitized artifact through decision-015 tmp+rename. */
export function writeBenchmarkReports(
	report: RawBenchmarkReport,
	outputDirectory: string,
	fsImpl: BenchmarkReportFs = fs,
): BenchmarkReportPaths {
	validateBenchmarkReport(report);
	const sanitized = sanitizeBenchmarkReport(report);
	const paths = benchmarkReportPaths(outputDirectory);
	fsImpl.mkdirSync(outputDirectory, { recursive: true });
	atomicWriteFileSync(paths.rawJson, `${JSON.stringify(report, null, 2)}\n`, fsImpl);
	atomicWriteFileSync(paths.rawMarkdown, renderBenchmarkMarkdown(report), fsImpl);
	atomicWriteFileSync(paths.sanitizedJson, `${JSON.stringify(sanitized, null, 2)}\n`, fsImpl);
	atomicWriteFileSync(paths.sanitizedMarkdown, renderBenchmarkMarkdown(sanitized), fsImpl);
	return paths;
}

function reportFailure(message: string): never {
	throw new Error(`Report validation failed: ${message}`);
}

function requireReport(condition: unknown, message: string): asserts condition {
	if (!condition) reportFailure(message);
}

function isReportRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMetric(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isUnitMetric(value: unknown): value is number {
	return isMetric(value) && value <= 1;
}

export function assertAlternatingVariantSchedule(runs: readonly { variant: BenchmarkVariant }[]): void {
	for (let index = 1; index < runs.length; index += 1) {
		if (runs[index]?.variant === runs[index - 1]?.variant) {
			throw new Error(
				`Non-alternating schedule: consecutive ${String(runs[index]?.variant)} runs at order ${index}`,
			);
		}
	}
}

function validateRunMetadata(
	run: BenchmarkRunMetadataBase,
	manifestSha256: string,
	queryIds: ReadonlySet<string>,
): void {
	requireReport(isReportRecord(run), "run metadata must be an object");
	requireReport(isMetric(run.topK) && Number.isInteger(run.topK) && run.topK > 0, "run topK must be positive");
	requireReport(Number.isInteger(run.warmups) && run.warmups >= 0, "run warmups must be non-negative");
	requireReport(Number.isInteger(run.repetitions) && run.repetitions > 0, "run repetitions must be positive");
	requireReport(run.queryCount === queryIds.size && run.queryCount > 0, "run query count does not match manifest");
	requireReport(Array.isArray(run.variants) && run.variants.length >= 2, "run variants are incomplete");
	requireReport(new Set(run.variants).size === run.variants.length, "run variants contain duplicates");
	requireReport(Array.isArray(run.blockedVariants), "run blocked variants are missing");
	requireReport(
		run.variants.every((variant) => BENCHMARK_VARIANTS.includes(variant)) &&
			run.blockedVariants.every((variant) => BENCHMARK_VARIANTS.includes(variant)) &&
			new Set([...run.variants, ...run.blockedVariants]).size === BENCHMARK_VARIANTS.length &&
			run.variants.every((variant) => !run.blockedVariants.includes(variant)),
		"run must account for every benchmark variant exactly once",
	);
	requireReport(run.embeddingApiCalls === 0 && run.networkCalls === 0, "embedding/network calls must be zero");
	requireReport(
		run.measurementIncludesEmbeddingApi === false && run.measurementIncludesNetwork === false,
		"measurement must exclude embedding API and network time",
	);
	requireReport(isReportRecord(run.corpus), "run corpus identity is missing");
	const corpus = run.corpus as unknown as CorpusIdentityWithHash;
	requireReport(typeof corpus.sha256 === "string" && corpus.sha256.length > 0, "corpus hash is missing");
	requireReport(
		Number.isInteger(corpus.rowCount) &&
			corpus.rowCount >= 0 &&
			Number.isInteger(corpus.distinctRounds) &&
			corpus.distinctRounds >= 0,
		"corpus row/round counts are invalid",
	);
	requireReport(
		Array.isArray(corpus.models) && corpus.models.every((model) => typeof model === "string"),
		"corpus models are invalid",
	);
	requireReport(
		Array.isArray(corpus.dimensions) &&
			corpus.dimensions.every((dimension) => Number.isInteger(dimension) && dimension > 0),
		"corpus dimensions are invalid",
	);
	requireReport(
		Array.isArray(run.cycles) && Array.isArray(run.runs) && Array.isArray(run.order),
		"run schedule is missing",
	);
	const cycles = new Map<string, ControlledCycleIdentity>();
	for (const cycle of run.cycles) {
		requireReport(isReportRecord(cycle) && typeof cycle.cycleId === "string", "invalid run cycle");
		requireReport(!cycles.has(cycle.cycleId), `duplicate run cycle: ${cycle.cycleId}`);
		requireReport(queryIds.has(cycle.queryId), `cycle has unknown query: ${cycle.queryId}`);
		requireReport(cycle.phase === "warmup" || cycle.phase === "measured", "invalid cycle phase");
		requireReport(Number.isInteger(cycle.repetition) && cycle.repetition >= 0, "invalid cycle repetition");
		requireReport(
			Array.isArray(cycle.order) &&
				cycle.order.length === run.variants.length &&
				new Set(cycle.order).size === cycle.order.length &&
				cycle.order.every((variant) => run.variants.includes(variant)),
			`cycle ${cycle.cycleId} does not contain every scheduled variant`,
		);
		cycles.set(cycle.cycleId, cycle);
	}
	const runsByCycle = new Map<string, MeasurementRunIdentity[]>();
	const runIds = new Set<string>();
	for (const [index, identity] of run.runs.entries()) {
		requireReport(isReportRecord(identity) && typeof identity.runId === "string", "invalid run identity");
		requireReport(!runIds.has(identity.runId), `duplicate run id: ${identity.runId}`);
		runIds.add(identity.runId);
		requireReport(identity.order === index, `run order is not contiguous at ${identity.runId}`);
		requireReport(identity.manifestSha256 === manifestSha256, `run manifest mismatch: ${identity.runId}`);
		requireReport(
			identity.topK === run.topK && identity.freshProcess === true,
			`run is not a fresh controlled process: ${identity.runId}`,
		);
		requireReport(queryIds.has(identity.queryId), `run has unknown query: ${identity.runId}`);
		requireReport(
			typeof identity.querySha256 === "string" && identity.querySha256.length > 0,
			"run query hash is missing",
		);
		const cycle = cycles.get(identity.cycleId);
		requireReport(cycle !== undefined, `run has unknown cycle: ${identity.runId}`);
		requireReport(
			identity.queryId === cycle.queryId &&
				identity.phase === cycle.phase &&
				identity.repetition === cycle.repetition &&
				cycle.order.includes(identity.variant),
			`run/cycle identity mismatch: ${identity.runId}`,
		);
		const cycleRuns = runsByCycle.get(identity.cycleId) ?? [];
		cycleRuns.push(identity);
		runsByCycle.set(identity.cycleId, cycleRuns);
	}
	for (const cycle of run.cycles) {
		const cycleRuns = runsByCycle.get(cycle.cycleId) ?? [];
		requireReport(
			cycleRuns.length === cycle.order.length &&
				cycleRuns.every((identity, index) => identity.variant === cycle.order[index]),
			`cycle run order mismatch: ${cycle.cycleId}`,
		);
	}
	assertAlternatingVariantSchedule(run.runs);
	const measured = run.runs.filter((identity) => identity.phase === "measured");
	const warmups = run.runs.filter((identity) => identity.phase === "warmup");
	requireReport(run.measuredRunCount === measured.length, "measured run count mismatch");
	requireReport(run.warmupRunCount === warmups.length, "warm-up run count mismatch");
	requireReport(
		run.order.length === measured.length && run.order.every((variant, index) => variant === measured[index]?.variant),
		"run order identity mismatch",
	);
}

function validateRawManifest(manifest: CachedQueryManifest): void {
	requireReport(
		isReportRecord(manifest) && manifest.version === CACHED_QUERY_MANIFEST_VERSION,
		"unsupported query manifest",
	);
	requireReport(manifest.selection === "first-row-per-effective-model", "query manifest selection changed");
	requireReport(Array.isArray(manifest.queries) && manifest.queries.length > 0, "query manifest is empty");
	const body = { version: manifest.version, selection: manifest.selection, queries: manifest.queries };
	requireReport(manifest.sha256 === sha256Json(body), "query manifest hash mismatch");
	const ids = new Set<string>();
	const models = new Set<string>();
	for (const query of manifest.queries) {
		requireReport(
			isReportRecord(query) && typeof query.id === "string" && query.id.length > 0,
			"query identity is missing",
		);
		requireReport(!ids.has(query.id) && !models.has(query.effectiveModel), `duplicate query identity: ${query.id}`);
		ids.add(query.id);
		models.add(query.effectiveModel);
		requireReport(
			typeof query.effectiveModel === "string" && typeof query.filePath === "string",
			"query source identity is incomplete",
		);
		requireReport(
			typeof query.artifact === "string" && Number.isInteger(query.rowId),
			"query artifact identity is incomplete",
		);
		requireReport(
			Array.isArray(query.vector) && query.vector.length > 0 && query.vector.every((value) => isFiniteNumber(value)),
			"query vector is invalid",
		);
	}
}

function validateSanitizedManifest(manifest: SanitizedCachedQueryManifest): void {
	requireReport(
		isReportRecord(manifest) && manifest.version === CACHED_QUERY_MANIFEST_VERSION,
		"unsupported sanitized query manifest",
	);
	requireReport(
		typeof manifest.sha256 === "string" && manifest.sha256.length > 0,
		"sanitized manifest hash is missing",
	);
	requireReport(Array.isArray(manifest.queries) && manifest.queries.length > 0, "sanitized query manifest is empty");
	const ids = new Set<string>();
	for (const query of manifest.queries) {
		requireReport(
			isReportRecord(query) && typeof query.id === "string" && !ids.has(query.id),
			"sanitized query identity is invalid",
		);
		ids.add(query.id);
		requireReport(
			typeof query.model === "string" && Number.isInteger(query.dimension) && query.dimension > 0,
			"sanitized query metadata is incomplete",
		);
		requireReport(
			typeof query.vectorSha256 === "string" && query.vectorSha256.length > 0,
			"sanitized query vector hash is missing",
		);
	}
}

function validateRawSafety(safety: VerifiedBackupEvidence): void {
	requireReport(isReportRecord(safety), "safety evidence is missing");
	requireReport(safety.integrityCheck === "ok", "backup integrity check is not ok");
	requireReport(Number.isInteger(safety.rowCount) && safety.rowCount >= 0, "safety row count is invalid");
	requireReport(Number.isInteger(safety.roundCount) && safety.roundCount >= 0, "safety round count is invalid");
	requireReport(isReportRecord(safety.sourceHashes), "source hashes are missing");
	const before = safety.sourceHashes.beforeOpen;
	const after = safety.sourceHashes.afterClose;
	requireReport(isReportRecord(before) && isReportRecord(after), "source hash snapshots are missing");
	requireReport(JSON.stringify(before) === JSON.stringify(after), "source hashes changed");
	requireReport(Object.keys(before).length > 0, "source hash snapshot is empty");
	requireReport(
		typeof safety.source === "string" && typeof safety.outputDirectory === "string",
		"safety paths are missing",
	);
	requireReport(Array.isArray(safety.writeTargets) && safety.writeTargets.length > 0, "write targets are missing");
	for (const target of safety.writeTargets) {
		requireReport(
			typeof target === "string" &&
				isPathWithin(safety.outputDirectory, target) &&
				target !== safety.source &&
				!isPathWithin(path.dirname(safety.source), target),
			`unsafe write target: ${target}`,
		);
	}
}

function validateSamples(report: RawBenchmarkReport): void {
	requireReport(Array.isArray(report.samples), "raw measurement samples are missing");
	const identities = new Map(report.run.runs.map((identity) => [identity.runId, identity]));
	let measured = 0;
	let warmups = 0;
	for (const sample of report.samples) {
		requireReport(
			isReportRecord(sample) && typeof sample.run?.runId === "string",
			"measurement sample identity is missing",
		);
		const identity = identities.get(sample.run.runId);
		requireReport(
			identity !== undefined && identity.variant === sample.run.variant,
			`sample/run mismatch: ${sample.run.runId}`,
		);
		requireReport(
			isMetric(sample.wallMs) && isMetric(sample.cpuUserMs) && isMetric(sample.cpuSystemMs),
			"sample wall/CPU metrics are invalid",
		);
		requireReport(isMetric(sample.peakRssBytes) && isMetric(sample.cpuMs), "sample RSS/CPU total is invalid");
		requireReport(sample.cpuMs === sample.cpuUserMs + sample.cpuSystemMs, "sample CPU total is not user plus system");
		if (sample.run.phase === "measured") {
			measured += 1;
			requireReport(typeof sample.correctness === "boolean", `sample correctness is missing: ${sample.run.runId}`);
			requireReport(isUnitMetric(sample.recallAtK), `sample recall is missing: ${sample.run.runId}`);
			requireReport(
				isUnitMetric(sample.rankingDivergence),
				`sample ranking divergence is missing: ${sample.run.runId}`,
			);
			if (sample.run.variant === "diskann" && (sample.blockers?.length ?? 0) === 0) {
				requireReport(
					Array.isArray(sample.evidence) && sample.evidence.length > 0,
					`ANN proof is missing: ${sample.run.runId}`,
				);
				for (const evidence of sample.evidence) validateDiskAnnProof(evidence.proof);
			}
		} else {
			warmups += 1;
		}
	}
	requireReport(measured === report.run.measuredRunCount, "raw measured sample count mismatch");
	requireReport(warmups === report.run.warmupRunCount, "raw warm-up sample count mismatch");
}

function validateVariants(report: RawBenchmarkReport | SanitizedBenchmarkReport, raw: boolean): void {
	requireReport(
		Array.isArray(report.variants) && report.variants.length === BENCHMARK_VARIANTS.length,
		"variant report is incomplete",
	);
	for (const name of BENCHMARK_VARIANTS) {
		const variant = report.variants.find((item) => item.variant === name);
		requireReport(variant !== undefined, `missing variant: ${name}`);
		requireReport(variant.queryCount === report.run.queryCount, `variant query count mismatch: ${name}`);
		const expected = report.run.runs.filter(
			(identity) => identity.variant === name && identity.phase === "measured",
		).length;
		requireReport(variant.measuredRunCount === expected, `variant measured run count mismatch: ${name}`);
		requireReport(Array.isArray(variant.blockers), `variant blocker summary is missing: ${name}`);
		requireReport(
			variant.blockers.every((blocker) =>
				blocker.phase === "create" || blocker.phase === "query" || blocker.phase === "proof"
					? Number.isInteger(blocker.count) && blocker.count > 0
					: false,
			),
			`variant blocker summary is invalid: ${name}`,
		);
		requireReport(Array.isArray(variant.correctness.failedRunIds), `correctness failures are missing: ${name}`);
		const blocked = report.run.blockedVariants.includes(name) || variant.blockers.length > 0;
		if (expected === 0) {
			requireReport(blocked, `variant has no measurements or blockers: ${name}`);
			requireReport(
				variant.wallMs.p50 === null &&
					variant.wallMs.p95 === null &&
					variant.wallMs.p99 === null &&
					variant.cpuMsPerQuery === null &&
					variant.cpuMsPerRun === null &&
					variant.peakRssBytes === null &&
					variant.recallAtK === null &&
					variant.rankingDivergence === null &&
					!variant.correctness.completed,
				`blocked variant has incomplete metrics presented as complete: ${name}`,
			);
			continue;
		}
		requireReport(!blocked, `measured variant is marked blocked: ${name}`);
		requireReport(
			isMetric(variant.wallMs.p50) &&
				isMetric(variant.wallMs.p95) &&
				isMetric(variant.wallMs.p99) &&
				isMetric(variant.cpuMsPerQuery) &&
				isMetric(variant.cpuMsPerRun) &&
				isMetric(variant.peakRssBytes) &&
				isMetric(variant.buildTimeMs) &&
				isMetric(variant.dbBytes) &&
				isMetric(variant.rowCount),
			`required variant metrics are missing: ${name}`,
		);
		requireReport(
			variant.correctness.completed && variant.correctness.failedRunIds.length === 0,
			`variant correctness is incomplete: ${name}`,
		);
		requireReport(
			isUnitMetric(variant.recallAtK) && isUnitMetric(variant.rankingDivergence),
			`variant recall/divergence is missing: ${name}`,
		);
		if (name !== "diskann")
			requireReport(variant.correctness.equivalent, `exact/baseline correctness diverged: ${name}`);
		if (name === "diskann") {
			requireReport(variant.annProofValid === true, "ANN proof is missing or invalid");
			if (raw) {
				const rawVariant = variant as VariantAggregate;
				requireReport(
					Array.isArray(rawVariant.queryEvidence) && rawVariant.queryEvidence.length > 0,
					"raw ANN proof evidence is missing",
				);
				for (const evidence of rawVariant.queryEvidence) validateDiskAnnProof(evidence.proof);
			}
		}
	}
}

function validateRecommendation(variants: readonly VariantAggregate[], recommendation: BenchmarkRecommendation): void {
	requireReport(isReportRecord(recommendation), "recommendation is missing");
	requireReport(
		["keep-current", "adopt-BLOB-KNN", "pursue-ANN", "follow-up-spike"].includes(recommendation.choice),
		"recommendation choice is unsupported",
	);
	requireReport(
		typeof recommendation.rationale === "string" && recommendation.rationale.trim().length > 0,
		"recommendation rationale is missing",
	);
	requireReport(
		Array.isArray(recommendation.limitations) &&
			recommendation.limitations.every((item) => typeof item === "string" && item.length > 0),
		"recommendation limitations are missing",
	);
	const evidence = recommendation.evidence;
	requireReport(isReportRecord(evidence), "recommendation evidence is missing");
	for (const value of Object.values(evidence))
		requireReport(value === null || isMetric(value), "recommendation evidence metric is invalid");
	const json = variants.find((variant) => variant.variant === "json");
	const exact = variants.find((variant) => variant.variant === "exact-blob");
	const ann = variants.find((variant) => variant.variant === "diskann");
	requireReport(
		json !== undefined && exact !== undefined && ann !== undefined,
		"recommendation variants are incomplete",
	);
	requireReport(
		evidence.jsonWallP50Ms === json.wallMs.p50 &&
			evidence.exactBlobWallP50Ms === exact.wallMs.p50 &&
			evidence.diskAnnWallP50Ms === ann.wallMs.p50 &&
			evidence.diskAnnRecallAtK === ann.recallAtK,
		"recommendation evidence does not match variant measurements",
	);
	if (recommendation.choice === "pursue-ANN") {
		requireReport(
			ann.recallAtK !== null &&
				ann.recallAtK >= 0.9 &&
				ann.wallMs.p50 !== null &&
				exact.wallMs.p50 !== null &&
				ann.wallMs.p50 < exact.wallMs.p50,
			"pursue-ANN recommendation is not supported by measured recall/latency",
		);
	}
	if (recommendation.choice === "adopt-BLOB-KNN") {
		requireReport(
			exact.correctness.equivalent &&
				exact.wallMs.p50 !== null &&
				json.wallMs.p50 !== null &&
				exact.wallMs.p50 <= json.wallMs.p50,
			"adopt-BLOB-KNN recommendation is not supported by measured parity/latency",
		);
	}
	if (recommendation.choice === "follow-up-spike")
		requireReport(recommendation.limitations.length > 0, "follow-up recommendation lacks a limitation");
}

const PRIVATE_REPORT_KEYS = new Set([
	"source",
	"output",
	"sourcePath",
	"outputPath",
	"filePath",
	"roundFile",
	"roundIds",
	"vector",
	"vectors",
	"samples",
	"queryEvidence",
	"blockerEvidence",
	"sourceHashes",
	"writeTargets",
	"backup",
]);

function assertSanitizedValue(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) assertSanitizedValue(item);
		return;
	}
	if (!isReportRecord(value)) {
		if (typeof value === "string") {
			requireReport(
				!path.isAbsolute(value) && !value.includes("rounds/") && !/^[A-Za-z]:[\\/]/.test(value),
				"sanitized report contains a private path or round identity",
			);
		}
		return;
	}
	for (const [key, item] of Object.entries(value)) {
		requireReport(!PRIVATE_REPORT_KEYS.has(key), `sanitized report contains private field: ${key}`);
		assertSanitizedValue(item);
	}
}

function validateRawReport(report: RawBenchmarkReport): void {
	validateRawManifest(report.manifest);
	validateRunMetadata(report.run, report.manifest.sha256, new Set(report.manifest.queries.map((query) => query.id)));
	validateRawSafety(report.safety);
	validateSamples(report);
	validateVariants(report, true);
	validateRecommendation(report.variants, report.recommendation);
}

function validateSanitizedReport(report: SanitizedBenchmarkReport): void {
	validateSanitizedManifest(report.manifest);
	validateRunMetadata(report.run, report.manifest.sha256, new Set(report.manifest.queries.map((query) => query.id)));
	requireReport(isReportRecord(report.safety), "sanitized safety evidence is missing");
	requireReport(
		report.safety.integrityCheck === "ok" && report.safety.sourceHashMatch === true,
		"sanitized safety evidence is unsafe",
	);
	requireReport(report.safety.writeTargetsWithinDerivatives === true, "sanitized write-target evidence is unsafe");
	requireReport(
		Number.isInteger(report.safety.rowCount) &&
			report.safety.rowCount >= 0 &&
			Number.isInteger(report.safety.roundCount) &&
			report.safety.roundCount >= 0 &&
			Number.isInteger(report.safety.sourceFilesHashed) &&
			report.safety.sourceFilesHashed > 0,
		"sanitized safety counts are invalid",
	);
	validateVariants(report, false);
	validateRecommendation(report.variants, report.recommendation);
	assertSanitizedValue(report);
}

export function validateBenchmarkReport(report: unknown): void {
	try {
		requireReport(isReportRecord(report), "report must be an object");
		requireReport(report.schemaVersion === 1, "unsupported report schema");
		if (report.kind === "raw") validateRawReport(report as unknown as RawBenchmarkReport);
		else if (report.kind === "sanitized") validateSanitizedReport(report as unknown as SanitizedBenchmarkReport);
		else reportFailure("report kind must be raw or sanitized");
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Report validation failed:")) throw error;
		throw new Error(`Report validation failed: ${errorMessage(error)}`);
	}
}

export function checkBenchmarkReportFile(filePath: string): BenchmarkReport {
	const report = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
	validateBenchmarkReport(report);
	return report as BenchmarkReport;
}

function childPeakRssBytes(): number {
	const maxRss = process.resourceUsage().maxRSS;
	return process.platform === "linux" ? maxRss * 1024 : maxRss;
}

/** Execute one local query in the child; no embedding or network surface is involved. */
export function executeChildQuery(request: ChildRunRequest): ChildRunResult {
	const queries = new Map([[request.query.effectiveModel, request.query.vector]]);
	const opts: QuerySqliteRoundsOptions = { ...request.artifactOptions, limit: request.topK };
	const cpuStart = process.cpuUsage();
	let rounds: ScoredIndexRound[] = [];
	let evidence: DiskAnnQueryEvidence[] = [];
	let blockers: DiskAnnBlocker[] = [];
	if (request.variant === "json") {
		rounds = queryIndexSqliteRounds(request.roundsDir, queries, opts);
	} else if (request.variant === "exact-blob") {
		rounds = queryExactBlobRounds(request.roundsDir, queries, opts);
	} else {
		const ann = queryDiskAnnRounds(request.roundsDir, queries, opts);
		rounds = ann.rounds;
		evidence = ann.evidence;
		blockers = ann.blockers;
	}
	const cpu = process.cpuUsage(cpuStart);
	return {
		wallMs: 0,
		cpuUserMs: cpu.user / 1000,
		cpuSystemMs: cpu.system / 1000,
		peakRssBytes: childPeakRssBytes(),
		processId: process.pid,
		rounds,
		evidence,
		blockers,
	};
}

/** Spawn a fresh Node process and measure its wall time in the parent. */
export function runFreshChildProcess(request: ChildRunRequest): ChildRunResult {
	const scriptPath = path.resolve(process.argv[1] ?? "scripts/sqlite-vector-benchmark.ts");
	const started = performance.now();
	const child = spawnSync(process.execPath, ["--experimental-transform-types", scriptPath, "--child-run"], {
		input: JSON.stringify({ request }),
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	const wallMs = performance.now() - started;
	if (child.error !== undefined) throw child.error;
	if (child.status !== 0) {
		throw new Error(`Benchmark child failed (${child.status ?? child.signal ?? "unknown"}): ${child.stderr}`);
	}
	const result = JSON.parse(child.stdout) as ChildRunResult;
	return { ...result, wallMs, processId: child.pid ?? result.processId };
}

function readChildRequest(): ChildRunRequest {
	const payload = JSON.parse(fs.readFileSync(0, "utf8")) as { request?: ChildRunRequest };
	if (payload.request === undefined) throw new Error("Child request payload is missing");
	return payload.request;
}

export interface ControlledBenchmarkDriverOptions {
	source: string;
	output: string;
	topK?: number;
	warmups?: number;
	repetitions?: number;
	hostname?: string;
	configuredHostId?: string;
	fallbackModel?: string;
	diskAnnSettings?: Partial<DiskAnnSettings>;
	fallbackToInt8?: boolean;
	reportDirectory?: string;
	/** Test seam: synthetic metrics with local fixture queries, never a real-corpus run. */
	runChild?: BenchmarkChildRunner;
}

export interface ControlledBenchmarkDriverResult {
	report: RawBenchmarkReport;
	paths: BenchmarkReportPaths;
}

function sumBuildEvidence(
	build: readonly ExactBlobBuildEvidence[] | readonly DiskAnnBuildEvidence[],
): VariantBuildMeasurement {
	return {
		buildTimeMs: build.reduce((sum, item) => sum + item.buildTimeMs, 0),
		dbBytes: build.reduce((sum, item) => sum + item.dbBytes, 0),
		rowCount: build.reduce((sum, item) => sum + item.rowCount, 0),
	};
}

/** Build all variants from one verified backup, then execute the controlled schedule. */
export async function runControlledBenchmarkDriver(
	options: ControlledBenchmarkDriverOptions,
): Promise<ControlledBenchmarkDriverResult> {
	const source = path.resolve(options.source);
	const output = path.resolve(options.output);
	if (fs.existsSync(output)) throw new Error(`Destination already exists; refusing to reuse it: ${output}`);
	const topK = options.topK ?? 20;
	if (!Number.isInteger(topK) || topK <= 0) throw new Error("topK must be a positive integer");
	const backup = await createVerifiedBackup(source, path.join(output, "backup"));
	const sourceName = path.basename(source);
	const sourceHost = /^index\.(.+)\.sqlite$/.exec(sourceName)?.[1];
	const hostId = options.configuredHostId ?? sourceHost ?? options.hostname ?? "benchmark";
	const artifactName = sourceName.startsWith("index.") ? sourceName : `index.${hostId}.sqlite`;
	const artifactOptions: BenchmarkArtifactOptions = {
		configuredHostId: hostId,
		hostname: options.hostname ?? hostId,
		fallbackModel: options.fallbackModel,
	};
	const artifactOpts: ArtifactOptions = artifactOptions;
	const jsonDir = path.join(output, "json");
	fs.mkdirSync(jsonDir, { recursive: true });
	const jsonArtifact = path.join(jsonDir, artifactName);
	const copyStarted = performance.now();
	fs.copyFileSync(backup.backup, jsonArtifact);
	const jsonBuild: VariantBuildMeasurement = {
		buildTimeMs: performance.now() - copyStarted,
		dbBytes: fs.statSync(jsonArtifact).size,
		rowCount: backup.rowCount,
	};
	const manifest = createFixedCachedQueryManifest(jsonDir, artifactOpts);
	if (manifest.queries.length === 0) throw new Error("Verified backup contains no cached query identities");
	const corpus = {
		...inspectDerivativeCorpus(jsonDir, artifactOpts),
		sha256: sha256Json(backup.sourceHashes.beforeOpen),
	};
	const exactDir = path.join(output, "exact-blob");
	const exactBuild = buildExactBlobVariants(jsonDir, exactDir, artifactOpts);
	const annDir = path.join(output, "diskann");
	const annBuild = buildDiskAnnVariants(jsonDir, annDir, {
		...artifactOpts,
		settings: options.diskAnnSettings,
		fallbackToInt8: options.fallbackToInt8,
	});
	const builds: Partial<Record<BenchmarkVariant, VariantBuildMeasurement>> = {
		json: jsonBuild,
		"exact-blob": sumBuildEvidence(exactBuild),
	};
	if (annBuild.build.length > 0) builds.diskann = sumBuildEvidence(annBuild.build);
	const variantsToRun: BenchmarkVariant[] =
		annBuild.blockers.length === 0 ? [...BENCHMARK_VARIANTS] : ["json", "exact-blob"];
	const baselineByQuery = new Map<string, ScoredIndexRound[]>();
	for (const query of manifest.queries) {
		baselineByQuery.set(
			query.id,
			queryIndexSqliteRounds(jsonDir, new Map([[query.effectiveModel, query.vector]]), {
				...artifactOpts,
				limit: topK,
			}),
		);
	}
	const baseRunner = options.runChild ?? runFreshChildProcess;
	const runner: BenchmarkChildRunner = async (request) => {
		const result = await baseRunner(request);
		const baseline = baselineByQuery.get(request.query.id) ?? [];
		let correctness = result.correctness;
		let recallAtK = result.recallAtK;
		let rankingDivergence = result.rankingDivergence;
		if (request.variant === "json") {
			correctness ??= (result.blockers?.length ?? 0) === 0;
			recallAtK ??= 1;
			rankingDivergence ??= 0;
		} else if (result.rounds !== undefined) {
			const comparison = compareDiskAnnResults(baseline, result.rounds, topK);
			recallAtK ??= comparison.recallAtK;
			rankingDivergence ??= comparison.rankingDivergence;
			if (request.variant === "exact-blob") {
				correctness ??= compareRoundResults(baseline, result.rounds).equivalent;
			} else {
				correctness ??= (result.blockers?.length ?? 0) === 0;
			}
		}
		return { ...result, correctness, recallAtK, rankingDivergence };
	};
	const measurement = await executeControlledMeasurement(manifest, {
		topK,
		warmups: options.warmups,
		repetitions: options.repetitions,
		variants: variantsToRun,
		variantRoundsDirs: { json: jsonDir, "exact-blob": exactDir, diskann: annDir },
		artifactOptions,
		runChild: runner,
	});
	const report = createBenchmarkReport({
		corpus,
		safety: backup,
		manifest,
		measurement,
		builds,
		blockers: { diskann: annBuild.blockers },
	});
	const reportDirectory = path.resolve(options.reportDirectory ?? output);
	if (isPathWithin(path.dirname(source), reportDirectory) || isPathWithin(reportDirectory, source)) {
		throw new Error(`Unsafe report/source overlap: ${source} and ${reportDirectory}`);
	}
	const paths = writeBenchmarkReports(report, reportDirectory);
	return { report, paths };
}

const BENCHMARK_USAGE =
	"Usage: sqlite-vector-benchmark.ts --source <artifact> --output <fresh-directory> [--benchmark] | --check-report <report.json>";

interface ParsedBenchmarkArgs {
	source?: string;
	output?: string;
	checkReport?: string;
	benchmark: boolean;
	topK?: number;
	warmups?: number;
	repetitions?: number;
	hostname?: string;
	configuredHostId?: string;
	fallbackModel?: string;
}

function parseArgs(args: readonly string[]): ParsedBenchmarkArgs {
	const parsed: ParsedBenchmarkArgs = { benchmark: false };
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--benchmark") {
			parsed.benchmark = true;
			continue;
		}
		if (
			arg !== "--source" &&
			arg !== "--output" &&
			arg !== "--out" &&
			arg !== "--check-report" &&
			arg !== "--top-k" &&
			arg !== "--warmups" &&
			arg !== "--repetitions" &&
			arg !== "--hostname" &&
			arg !== "--configured-host-id" &&
			arg !== "--fallback-model"
		) {
			throw new Error(`Unknown argument: ${arg}`);
		}
		const value = args[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
		if (arg === "--source") parsed.source = value;
		else if (arg === "--output" || arg === "--out") parsed.output = value;
		else if (arg === "--check-report") parsed.checkReport = value;
		else if (arg === "--hostname") parsed.hostname = value;
		else if (arg === "--configured-host-id") parsed.configuredHostId = value;
		else if (arg === "--fallback-model") parsed.fallbackModel = value;
		else {
			const number = Number(value);
			if (!Number.isInteger(number)) throw new Error(`${arg} must be an integer`);
			if (arg === "--top-k") parsed.topK = number;
			else if (arg === "--warmups") parsed.warmups = number;
			else parsed.repetitions = number;
		}
		index += 1;
	}
	if (parsed.checkReport !== undefined) {
		if (parsed.benchmark || parsed.source !== undefined || parsed.output !== undefined) {
			throw new Error(`--check-report cannot be combined with benchmark arguments: ${BENCHMARK_USAGE}`);
		}
	} else if (parsed.benchmark) {
		if (parsed.source === undefined || parsed.output === undefined) throw new Error(BENCHMARK_USAGE);
	} else if ((parsed.source === undefined) !== (parsed.output === undefined)) {
		throw new Error(BENCHMARK_USAGE);
	}
	return parsed;
}

export interface RunSqliteVectorBenchmarkOptions {
	args?: string[];
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	runChild?: BenchmarkChildRunner;
}

export async function runSqliteVectorBenchmark(options: RunSqliteVectorBenchmarkOptions = {}): Promise<number> {
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	try {
		const args = options.args ?? process.argv.slice(2);
		if (args[0] === "--child-run") {
			out.log(JSON.stringify(executeChildQuery(readChildRequest())));
			return 0;
		}
		const parsed = parseArgs(args);
		if (parsed.checkReport !== undefined) {
			const report = checkBenchmarkReportFile(parsed.checkReport);
			out.log(JSON.stringify({ valid: true, kind: report.kind, runId: report.run.runId }));
			return 0;
		}
		if (parsed.benchmark) {
			if (parsed.source === undefined || parsed.output === undefined) throw new Error(BENCHMARK_USAGE);
			const result = await runControlledBenchmarkDriver({
				source: parsed.source,
				output: parsed.output,
				topK: parsed.topK,
				warmups: parsed.warmups,
				repetitions: parsed.repetitions,
				hostname: parsed.hostname,
				configuredHostId: parsed.configuredHostId,
				fallbackModel: parsed.fallbackModel,
				runChild: options.runChild,
			});
			out.log(
				JSON.stringify(
					{
						raw: result.paths.rawJson,
						sanitized: result.paths.sanitizedJson,
						recommendation: result.report.recommendation,
					},
					null,
					2,
				),
			);
			return 0;
		}
		if (parsed.source === undefined || parsed.output === undefined) throw new Error(BENCHMARK_USAGE);
		const evidence = await createVerifiedBackup(parsed.source, parsed.output);
		out.log(JSON.stringify(evidence, null, 2));
		return 0;
	} catch (error) {
		err.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main(): Promise<void> {
	const exitCode = await runSqliteVectorBenchmark();
	if (exitCode !== 0) process.exitCode = exitCode;
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exitCode = 1;
	});
}
