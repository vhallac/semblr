import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { load } from "sqlite-vec";
import { indexRoundFileFromPath, indexRowMergeKey } from "../lib/index-io.ts";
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

type ArtifactOptions = Pick<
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
				.prepare("SELECT rowid AS row_id, file_path, label, model, vector FROM index_rows ORDER BY rowid")
				.all() as unknown as Array<{
				row_id: number | bigint;
				file_path: unknown;
				label: unknown;
				model: unknown;
				vector: unknown;
			}>;
			for (const row of artifactRows) {
				rows.push({
					artifact: artifact.name,
					rowId: Number(row.row_id),
					filePath: String(row.file_path),
					label: typeof row.label === "string" ? row.label : "",
					model: typeof row.model === "string" ? row.model : "",
					vector: JSON.parse(String(row.vector)) as number[],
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

function parseArgs(args: readonly string[]): { source: string; output: string } {
	let source: string | undefined;
	let output: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg !== "--source" && arg !== "--output" && arg !== "--out") {
			throw new Error(`Unknown argument: ${arg}`);
		}
		const value = args[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`Missing value for ${arg}`);
		}
		if (arg === "--source") source = value;
		else output = value;
		index += 1;
	}
	if (source === undefined || output === undefined) {
		throw new Error("Usage: sqlite-vector-benchmark.ts --source <artifact> --output <fresh-directory>");
	}
	return { source, output };
}

export interface RunSqliteVectorBenchmarkOptions {
	args?: string[];
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
}

export async function runSqliteVectorBenchmark(options: RunSqliteVectorBenchmarkOptions = {}): Promise<number> {
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	try {
		const { source, output } = parseArgs(options.args ?? process.argv.slice(2));
		const evidence = await createVerifiedBackup(source, output);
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
