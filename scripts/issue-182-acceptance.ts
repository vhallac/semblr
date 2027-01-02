import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-write.ts";
import { readCorpusRounds } from "../lib/eval-corpus.ts";
import { computeCorpusHash } from "../lib/eval-metrics.ts";
import { copySqliteArtifact } from "../lib/index-sqlite-copy.ts";
import {
	expandIndexSqliteArtifact,
	rollbackIndexSqliteArtifact,
	verifyIndexSqliteBackfill,
} from "../lib/index-sqlite-migrate.ts";
import {
	loadIndexSqliteMerged,
	queryIndexSqlite,
	queryIndexSqliteRounds,
	type ScoredIndexEntry,
	type ScoredIndexRound,
} from "../lib/index-sqlite-query.ts";
import { appendIndexRowsToSqlite, readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import type { RoundData } from "../lib/round-data.ts";
import { computeContextBudget, type SearchRoundScore, selectContextRounds } from "../lib/search-interactions.ts";
import type { SemblrConfig } from "../lib/semblr-config.ts";
import { createDefaultStatsState } from "../lib/stats.ts";
import { cosineSimilarity, normalize } from "../lib/vector.ts";
import { type EvalRetrievalResult, evaluateRetrieval } from "./eval-retrieval.ts";
import type { GoldenLabelsFile } from "./ingest-golden-labels.ts";
import {
	type BoundaryResult,
	compareFrozenSnapshot,
	compareParity,
	type FrozenView,
	type ParityComparison,
} from "./issue-181-acceptance.ts";
import { type MigrationReport, type MigrationVerification, runMigrate, verifyRollback } from "./migrate.ts";

export { compareFrozenSnapshot };

export const ISSUE_182_PARITY_FIXTURE = "issue-182-parity-v1";
export const ISSUE_182_BASE_REVISION = "198483ffc697ad99ddc0124f671d3db196b65b1a";
export const ISSUE_182_COSINE_LIMIT = 0.00001;

const OWN_HOST = "host-z";
const FOREIGN_HOST = "host-a";
const MODEL = "m";
const OTHER_MODEL = "other";
const SCOPE = new Set(["rounds/a.json", "rounds/b.json"]);

interface QueryModule {
	queryIndexSqlite: typeof queryIndexSqlite;
	queryIndexSqliteRounds: typeof queryIndexSqliteRounds;
	loadIndexSqliteMerged: typeof loadIndexSqliteMerged;
}

interface RankedSnapshot {
	rows: ScoredIndexEntry[];
	rounds: ScoredIndexRound[];
}

interface StoreSnapshot {
	fullRows: IndexEntry[];
	fullRowRaw: IndexEntry[];
}

export interface ExactComparison {
	accepted: boolean;
	differences: string[];
}

export interface VectorComparison {
	accepted: boolean;
	maxDrift: number;
	differences: string[];
}

export interface FullRowComparison {
	accepted: boolean;
	orderedIdsMatch: boolean;
	metadata: ExactComparison;
	vectors: VectorComparison;
	differences: string[];
}

export interface RankedComparison {
	accepted: boolean;
	row: ParityComparison;
	round: ParityComparison;
	roundWinners: ExactComparison;
	differences: string[];
	rowCount: number;
	roundCount: number;
}

export interface CosineComparison extends ParityComparison {
	pairCount: number;
}

export interface MatrixComparison {
	accepted: boolean;
	variants: Record<"full" | "limited" | "scoped" | "modelFiltered", RankedComparison>;
	fullRow: FullRowComparison;
	fullRowRaw: FullRowComparison;
	cosine: CosineComparison;
	checks: Record<string, boolean>;
	differences: string[];
	rowCount: number;
	roundCount: number;
	fullRowCount: number;
	cosinePairCount: number;
}

export interface Q4bBoundaryResult extends BoundaryResult {
	expectedBaseOutcome: string | number;
	expectedDerivedOutcome: string | number;
	expectationMatch: boolean;
	errors: string[];
}

export interface Q4bMatrixResult {
	admission: Q4bBoundaryResult;
	budget: Q4bBoundaryResult;
	accepted: boolean;
}

export interface FailureAtomicityReport {
	malformedRollback: string;
	missingDerivedBlocked: string;
	malformedDerivedBlocked: string;
	forcedFailureRollback: string;
	concurrentWriter: string;
	unsafeCopyBlocked: string;
}

export interface RollbackMediaReport {
	accepted: boolean;
	differences: string[];
	rollbackMediaRestored: string;
	failedVerificationDiscardsDerivative: string;
	damagedBackupRestored: string;
	currentOriginalValuesRestored: string;
	liveApplyApproved: false;
}

export interface FrozenGoldenEvalReport {
	accepted: boolean;
	differences: string[];
	corpus_hash: string;
	labels_snapshot_hash: string;
	baseline: FrozenView[];
	derived: FrozenView[];
	baselineMetrics: Pick<EvalRetrievalResult, "hit_at_5" | "recall_at_5" | "mrr">;
	derivedMetrics: Pick<EvalRetrievalResult, "hit_at_5" | "recall_at_5" | "mrr">;
}

export interface AcceptanceReport {
	fixture: string;
	baseRevision: string;
	matrices: Record<string, MatrixComparison>;
	q4b: Q4bMatrixResult & { matrices: Record<string, Q4bMatrixResult> };
	failureAtomicity: FailureAtomicityReport;
	rollback: RollbackMediaReport;
	frozenGoldenEval: FrozenGoldenEvalReport;
	liveApplyApproved: false;
	liveApplyAttempted: false;
	cutover: "accepted" | "blocked";
	differences: string[];
}

function queryVectors(): Map<string, number[]> {
	return new Map([
		[MODEL, [1, 0]],
		[OTHER_MODEL, [0.6, 0.8]],
		["", [1, 0]],
	]);
}

function rowId(row: ScoredIndexEntry, index: number): string {
	return `row:${index}:${row.filePath}:${row.model ?? ""}:${row.embeddingInputHash ?? ""}`;
}

function roundWinnerId(round: ScoredIndexRound): string {
	return `round:${round.roundFile}:${round.label}:${round.entry.filePath}:${round.entry.model ?? ""}:${round.entry.embeddingInputHash ?? ""}`;
}

function fullRowId(row: IndexEntry, index: number): string {
	return `full:${index}:${row.filePath}:${row.model ?? ""}`;
}

function entryMetadata(row: IndexEntry): [string, string | null, string | null] {
	return [row.filePath, row.model ?? null, row.embeddingInputHash ?? null];
}

function readStore(module: QueryModule, roundsDir: string): StoreSnapshot {
	return {
		fullRows: module.loadIndexSqliteMerged(roundsDir, { hostname: OWN_HOST }),
		fullRowRaw: module.loadIndexSqliteMerged(roundsDir, { hostname: OWN_HOST, dedupe: false }),
	};
}

function readRanked(
	module: QueryModule,
	roundsDir: string,
	options: {
		limit: number;
		roundLimit: number;
		scope?: ReadonlySet<string>;
		vectors?: ReadonlyMap<string, number[]>;
	},
): RankedSnapshot {
	const vectors = options.vectors ?? queryVectors();
	const fallbackModel = MODEL;
	return {
		rows: module.queryIndexSqlite(roundsDir, vectors, { hostname: OWN_HOST, limit: options.limit, fallbackModel }),
		rounds: module.queryIndexSqliteRounds(roundsDir, vectors, {
			hostname: OWN_HOST,
			limit: options.roundLimit,
			fallbackModel,
			...(options.scope ? { scopeRoundFiles: options.scope } : {}),
		}),
	};
}

function exactComparison(base: readonly unknown[], derived: readonly unknown[]): ExactComparison {
	const accepted = JSON.stringify(base) === JSON.stringify(derived);
	return {
		accepted,
		differences: accepted ? [] : [`metadata differs: ${JSON.stringify(base)} != ${JSON.stringify(derived)}`],
	};
}

function compareVectors(base: readonly IndexEntry[], derived: readonly IndexEntry[]): VectorComparison {
	const differences: string[] = [];
	let maxDrift = 0;
	const length = Math.max(base.length, derived.length);
	for (let index = 0; index < length; index++) {
		const before = base[index];
		const after = derived[index];
		if (!before || !after) {
			differences.push(`full-row vector count differs at ${index}`);
			continue;
		}
		if (before.vector.length !== after.vector.length) {
			differences.push(`vector dimension differs for ${before.filePath}`);
			continue;
		}
		for (let lane = 0; lane < before.vector.length; lane++) {
			const original = before.vector[lane];
			const actual = after.vector[lane];
			if (original === undefined || actual === undefined || !Number.isFinite(original) || !Number.isFinite(actual)) {
				differences.push(`non-finite vector lane for ${before.filePath}`);
				continue;
			}
			const drift = Math.abs(original - actual);
			maxDrift = Math.max(maxDrift, drift);
			// Expanded rows may contain either the original JSON number or its
			// exact float32 rounding; any other numeric change is disallowed.
			if (actual !== original && actual !== Math.fround(original)) {
				differences.push(`vector rounding differs for ${before.filePath} lane ${lane}: ${original} != ${actual}`);
			}
		}
	}
	return { accepted: differences.length === 0, maxDrift, differences };
}

function compareFullRows(base: readonly IndexEntry[], derived: readonly IndexEntry[]): FullRowComparison {
	const baseIds = base.map(fullRowId);
	const derivedIds = derived.map(fullRowId);
	const orderedIdsMatch = JSON.stringify(baseIds) === JSON.stringify(derivedIds);
	const metadata = exactComparison(base.map(entryMetadata), derived.map(entryMetadata));
	const vectors = compareVectors(base, derived);
	const differences = [
		...(orderedIdsMatch
			? []
			: [`ordered full-row IDs differ: ${JSON.stringify(baseIds)} != ${JSON.stringify(derivedIds)}`]),
		...metadata.differences,
		...vectors.differences,
	];
	return { accepted: differences.length === 0, orderedIdsMatch, metadata, vectors, differences };
}

function compareRanked(
	base: RankedSnapshot,
	derived: RankedSnapshot,
	options: { orderedIdMismatch?: boolean } = {},
): RankedComparison {
	const baseRowIds = base.rows.map(rowId);
	const originalDerivedRowIds = derived.rows.map(rowId);
	const derivedRowIds = [...originalDerivedRowIds];
	if (options.orderedIdMismatch && derivedRowIds.length > 0) derivedRowIds[0] = "row:ordered-id-mismatch";
	const baseRowScores = new Map(baseRowIds.map((id, index) => [id, base.rows[index]?.similarity ?? Number.NaN]));
	const derivedRowScores = new Map(
		originalDerivedRowIds.map((id, index) => [id, derived.rows[index]?.similarity ?? Number.NaN]),
	);
	const row = compareParity({
		baseIds: baseRowIds,
		derivedIds: derivedRowIds,
		pairs: baseRowIds.map((id) => ({
			id,
			baseScore: baseRowScores.get(id) ?? Number.NaN,
			derivedScore: derivedRowScores.get(id) ?? Number.NaN,
		})),
	});

	const baseRoundIds = base.rounds.map((round) => round.roundFile);
	const derivedRoundIds = derived.rounds.map((round) => round.roundFile);
	const baseRoundScores = new Map(baseRoundIds.map((id, index) => [id, base.rounds[index]?.similarity ?? Number.NaN]));
	const derivedRoundScores = new Map(
		derivedRoundIds.map((id, index) => [id, derived.rounds[index]?.similarity ?? Number.NaN]),
	);
	const round = compareParity({
		baseIds: baseRoundIds,
		derivedIds: derivedRoundIds,
		pairs: baseRoundIds.map((id) => ({
			id,
			baseScore: baseRoundScores.get(id) ?? Number.NaN,
			derivedScore: derivedRoundScores.get(id) ?? Number.NaN,
		})),
	});
	const roundWinners = exactComparison(base.rounds.map(roundWinnerId), derived.rounds.map(roundWinnerId));
	const differences = [
		...row.differences.map((difference) => `row: ${difference}`),
		...round.differences.map((difference) => `round: ${difference}`),
		...roundWinners.differences.map((difference) => `round winners: ${difference}`),
	];
	return {
		accepted: differences.length === 0,
		row,
		round,
		roundWinners,
		differences,
		rowCount: base.rows.length,
		roundCount: base.rounds.length,
	};
}

function admittedCosines(
	store: StoreSnapshot,
	vectors: ReadonlyMap<string, number[]>,
	fallbackModel: string,
): Map<string, number> {
	const result = new Map<string, number>();
	for (const [queryModel, queryVector] of vectors) {
		for (const row of store.fullRows) {
			const rowModel = row.model ?? "";
			const modelMatches =
				queryModel === fallbackModel ? rowModel === "" || rowModel === queryModel : rowModel === queryModel;
			if (!modelMatches || row.vector.length === 0 || row.vector.length !== queryVector.length) continue;
			const id = `cosine:${queryModel}\0${row.filePath}\0${rowModel}`;
			if (!result.has(id)) {
				result.set(id, cosineSimilarity(normalize(queryVector), normalize(row.vector)));
			}
		}
	}
	return result;
}

function compareAllCosines(
	base: StoreSnapshot,
	derived: StoreSnapshot,
	vectors: ReadonlyMap<string, number[]>,
	fallbackModel: string,
): CosineComparison {
	const baseScores = admittedCosines(base, vectors, fallbackModel);
	const derivedScores = admittedCosines(derived, vectors, fallbackModel);
	const baseIds = [...baseScores.keys()];
	const derivedIds = [...derivedScores.keys()];
	const ids = [...new Set([...baseIds, ...derivedIds])];
	return {
		...compareParity({
			baseIds,
			derivedIds,
			pairs: ids.map((id) => ({
				id,
				baseScore: baseScores.get(id) ?? Number.NaN,
				derivedScore: derivedScores.get(id) ?? Number.NaN,
			})),
		}),
		pairCount: baseIds.length,
	};
}

function tiedRowPaths(snapshot: RankedSnapshot): string[] {
	return snapshot.rows.filter((row) => row.filePath.includes("tie-")).map((row) => row.filePath);
}

function compareMatrix(
	baseModule: QueryModule,
	derivedModule: QueryModule,
	roundsDir: string,
	options: { derivedRoundsDir?: string; orderedIdMismatch?: boolean } = {},
): MatrixComparison {
	const derivedRoundsDir = options.derivedRoundsDir ?? roundsDir;
	const baseStore = readStore(baseModule, roundsDir);
	const derivedStore = readStore(derivedModule, derivedRoundsDir);
	const baseFull = readRanked(baseModule, roundsDir, { limit: 50, roundLimit: 50 });
	const derivedFull = readRanked(derivedModule, derivedRoundsDir, { limit: 50, roundLimit: 50 });
	const baseLimited = readRanked(baseModule, roundsDir, { limit: 3, roundLimit: 2 });
	const derivedLimited = readRanked(derivedModule, derivedRoundsDir, { limit: 3, roundLimit: 2 });
	const baseScoped = readRanked(baseModule, roundsDir, { limit: 50, roundLimit: 50, scope: SCOPE });
	const derivedScoped = readRanked(derivedModule, derivedRoundsDir, {
		limit: 50,
		roundLimit: 50,
		scope: SCOPE,
	});
	const modelVectors = new Map([[MODEL, [1, 0]]]);
	const baseModelFiltered = readRanked(baseModule, roundsDir, {
		limit: 50,
		roundLimit: 50,
		vectors: modelVectors,
	});
	const derivedModelFiltered = readRanked(derivedModule, derivedRoundsDir, {
		limit: 50,
		roundLimit: 50,
		vectors: modelVectors,
	});
	const variants = {
		full: compareRanked(baseFull, derivedFull, { orderedIdMismatch: options.orderedIdMismatch }),
		limited: compareRanked(baseLimited, derivedLimited),
		scoped: compareRanked(baseScoped, derivedScoped),
		modelFiltered: compareRanked(baseModelFiltered, derivedModelFiltered),
	};
	const fullRow = compareFullRows(baseStore.fullRows, derivedStore.fullRows);
	const fullRowRaw = compareFullRows(baseStore.fullRowRaw, derivedStore.fullRowRaw);
	const cosine = compareAllCosines(baseStore, derivedStore, queryVectors(), MODEL);
	const checks = {
		rowLimit: baseLimited.rows.length <= 3 && baseFull.rows.length > baseLimited.rows.length,
		roundLimit: baseLimited.rounds.length <= 2 && baseFull.rounds.length > baseLimited.rounds.length,
		scope:
			baseScoped.rounds.length > 0 &&
			baseScoped.rounds.every((round) => SCOPE.has(round.roundFile)) &&
			derivedScoped.rounds.every((round) => SCOPE.has(round.roundFile)),
		dedupe:
			new Set(baseStore.fullRows.map((row) => `${row.filePath}\0${row.model ?? ""}`)).size ===
				baseStore.fullRows.length &&
			baseStore.fullRowRaw.length > baseStore.fullRows.length &&
			new Set(derivedStore.fullRows.map((row) => `${row.filePath}\0${row.model ?? ""}`)).size ===
				derivedStore.fullRows.length &&
			derivedStore.fullRowRaw.length > derivedStore.fullRows.length,
		grouping:
			new Set(baseFull.rounds.map((round) => round.roundFile)).size === baseFull.rounds.length &&
			baseFull.rounds.length < baseFull.rows.length,
		tieBreak:
			tiedRowPaths(baseFull).length >= 2 &&
			JSON.stringify(tiedRowPaths(baseFull)) === JSON.stringify(tiedRowPaths(derivedFull)),
		emptySkipped:
			[baseFull, derivedFull].every(
				(snapshot) =>
					snapshot.rows.every((row) => !row.filePath.includes("empty.json")) &&
					snapshot.rounds.every((round) => !round.roundFile.includes("empty.json")),
			) &&
			[baseStore, derivedStore].every((store) =>
				store.fullRows.some((row) => row.filePath.includes("empty.json") && row.vector.length === 0),
			),
		modelFilter:
			baseModelFiltered.rows.length > 0 &&
			baseModelFiltered.rows.every((row) => row.model === MODEL || row.model === undefined) &&
			derivedModelFiltered.rows.every((row) => row.model === MODEL || row.model === undefined),
		beyondTopK: cosine.pairCount > baseLimited.rows.length,
	};
	const differences = [
		...Object.entries(variants).flatMap(([name, result]) =>
			result.differences.map((difference) => `${name}: ${difference}`),
		),
		...fullRow.differences.map((difference) => `full-row: ${difference}`),
		...fullRowRaw.differences.map((difference) => `full-row raw: ${difference}`),
		...cosine.differences.map((difference) => `all admitted cosines: ${difference}`),
		...Object.entries(checks)
			.filter(([, passed]) => !passed)
			.map(([name]) => `check failed: ${name}`),
	];
	return {
		accepted: differences.length === 0,
		variants,
		fullRow,
		fullRowRaw,
		cosine,
		checks,
		differences,
		rowCount: baseFull.rows.length,
		roundCount: baseFull.rounds.length,
		fullRowCount: baseStore.fullRows.length,
		cosinePairCount: cosine.pairCount,
	};
}

function copyDirectory(source: string, destination: string): void {
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	fs.cpSync(source, destination, { recursive: true });
}

function createParityFixture(root: string): Record<string, string> {
	const sourceRounds = path.join(root, "source", "rounds");
	fs.mkdirSync(sourceRounds, { recursive: true });
	appendIndexRowsToSqlite(
		sourceRounds,
		[
			{ filePath: "rounds/a.json:prompt", vector: [1, 0], model: MODEL, embeddingInputHash: "own-a-prompt" },
			{ filePath: "rounds/a.json:response", vector: [0.9, 0.1], model: MODEL, embeddingInputHash: "own-a-response" },
			{ filePath: "rounds/b.json:prompt", vector: [0.8, 0.6], model: MODEL, embeddingInputHash: "own-b-prompt" },
			{ filePath: "rounds/b.json:prompt", vector: [1, 0], model: OTHER_MODEL, embeddingInputHash: "own-b-other" },
			{ filePath: "rounds/c.json:prompt", vector: [1], model: MODEL, embeddingInputHash: "own-c-dimension" },
			{ filePath: "rounds/empty.json:prompt", vector: [], model: MODEL, embeddingInputHash: "own-empty" },
			{ filePath: "rounds/tie-a.json:prompt", vector: [0.6, 0.8], model: MODEL, embeddingInputHash: "own-tie-a" },
			{ filePath: "rounds/tie-b.json:prompt", vector: [0.6, 0.8], model: MODEL, embeddingInputHash: "own-tie-b" },
			{ filePath: "rounds/legacy.json:prompt", vector: [0, 1], model: "", embeddingInputHash: "own-legacy" },
		],
		{ hostname: OWN_HOST },
	);
	appendIndexRowsToSqlite(
		sourceRounds,
		[
			{ filePath: "rounds/a.json:prompt", vector: [0, 1], model: MODEL, embeddingInputHash: "foreign-a-prompt" },
			{ filePath: "rounds/d.json:prompt", vector: [0.6, 0.8], model: MODEL, embeddingInputHash: "foreign-d" },
			{ filePath: "rounds/e.json:prompt", vector: [0.8, 0.6], model: OTHER_MODEL, embeddingInputHash: "foreign-e" },
		],
		{ hostname: FOREIGN_HOST },
	);
	const rounds: Record<string, string> = {};
	for (const name of ["181-legacy", "182-derived", "mixed-own", "mixed-foreign"]) {
		rounds[name] = path.join(root, name, "rounds");
		copyDirectory(sourceRounds, rounds[name]);
	}
	for (const host of [OWN_HOST, FOREIGN_HOST]) {
		expandIndexSqliteArtifact(path.join(rounds["182-derived"], `index.${host}.sqlite`));
	}
	expandIndexSqliteArtifact(path.join(rounds["mixed-own"], `index.${OWN_HOST}.sqlite`));
	expandIndexSqliteArtifact(path.join(rounds["mixed-foreign"], `index.${FOREIGN_HOST}.sqlite`));
	return rounds;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function originalRows(artifactPath: string): Record<string, unknown>[] {
	const db = new DatabaseSync(artifactPath, { readOnly: true });
	try {
		return db
			.prepare("SELECT file_path, label, model, vector, embedding_input_hash FROM index_rows ORDER BY rowid")
			.all() as Record<string, unknown>[];
	} finally {
		db.close();
	}
}

function hasBlobColumn(artifactPath: string): boolean {
	const db = new DatabaseSync(artifactPath, { readOnly: true });
	try {
		return (db.prepare("PRAGMA table_info(index_rows)").all() as Array<{ name: string }>).some(
			(column) => column.name === "vector_blob",
		);
	} finally {
		db.close();
	}
}

function expectReadFailure(artifactPath: string, expected: RegExp): void {
	let message = "";
	try {
		readIndexSqliteRows(artifactPath);
	} catch (error) {
		message = errorText(error);
	}
	if (!expected.test(message)) throw new Error(`required read did not fail as named: ${message || "no error"}`);
}

function probeFailureAtomicity(root: string): FailureAtomicityReport {
	const malformedRounds = path.join(root, "malformed", "rounds");
	fs.mkdirSync(malformedRounds, { recursive: true });
	appendIndexRowsToSqlite(malformedRounds, [{ filePath: "rounds/malformed.json:prompt", vector: [1], model: MODEL }], {
		hostname: OWN_HOST,
	});
	const malformedPath = path.join(malformedRounds, `index.${OWN_HOST}.sqlite`);
	const malformedDb = new DatabaseSync(malformedPath);
	malformedDb.exec("UPDATE index_rows SET vector = '[1, not-json]'");
	malformedDb.close();
	const malformedBefore = fs.readFileSync(malformedPath);
	let malformedMessage = "";
	try {
		expandIndexSqliteArtifact(malformedPath);
	} catch (error) {
		malformedMessage = errorText(error);
	}
	if (!/malformed nonempty vector/.test(malformedMessage)) {
		throw new Error(`malformed rollback probe did not fail as named: ${malformedMessage || "no error"}`);
	}
	if (!fs.readFileSync(malformedPath).equals(malformedBefore)) {
		throw new Error("malformed rollback probe changed the artifact bytes");
	}

	const missingRounds = path.join(root, "missing-derived", "rounds");
	fs.mkdirSync(missingRounds, { recursive: true });
	appendIndexRowsToSqlite(missingRounds, [{ filePath: "rounds/missing.json:prompt", vector: [1], model: MODEL }], {
		hostname: OWN_HOST,
	});
	const missingPath = path.join(missingRounds, `index.${OWN_HOST}.sqlite`);
	expandIndexSqliteArtifact(missingPath);
	const missingDb = new DatabaseSync(missingPath);
	missingDb.exec("UPDATE index_rows SET vector_blob = NULL");
	missingDb.close();
	const missingBefore = fs.readFileSync(missingPath);
	const missingVerification = verifyIndexSqliteBackfill(missingPath);
	if (
		missingVerification.verified ||
		!missingVerification.errors.some((error) => error.includes("missing vector_blob"))
	) {
		throw new Error(`missing derived value was not blocked: ${missingVerification.errors.join("; ")}`);
	}
	expectReadFailure(missingPath, /missing required vector_blob/);
	if (!fs.readFileSync(missingPath).equals(missingBefore)) {
		throw new Error("missing derived value probe changed the artifact bytes");
	}

	const malformedDerivedRounds = path.join(root, "malformed-derived", "rounds");
	fs.mkdirSync(malformedDerivedRounds, { recursive: true });
	appendIndexRowsToSqlite(
		malformedDerivedRounds,
		[{ filePath: "rounds/malformed-derived.json:prompt", vector: [1, 0], model: MODEL }],
		{ hostname: OWN_HOST },
	);
	const malformedDerivedPath = path.join(malformedDerivedRounds, `index.${OWN_HOST}.sqlite`);
	expandIndexSqliteArtifact(malformedDerivedPath);
	const malformedDerivedDb = new DatabaseSync(malformedDerivedPath);
	malformedDerivedDb.exec("UPDATE index_rows SET vector_blob = X'00'");
	malformedDerivedDb.close();
	const malformedDerivedBefore = fs.readFileSync(malformedDerivedPath);
	const malformedDerivedVerification = verifyIndexSqliteBackfill(malformedDerivedPath);
	if (
		malformedDerivedVerification.verified ||
		!malformedDerivedVerification.errors.some((error) => /dimension mismatch|malformed vector_blob/.test(error))
	) {
		throw new Error(`malformed derived value was not blocked: ${malformedDerivedVerification.errors.join("; ")}`);
	}
	expectReadFailure(malformedDerivedPath, /malformed vector_blob/);
	if (!fs.readFileSync(malformedDerivedPath).equals(malformedDerivedBefore)) {
		throw new Error("malformed derived value probe changed the artifact bytes");
	}

	const failureRounds = path.join(root, "forced-failure", "rounds");
	fs.mkdirSync(failureRounds, { recursive: true });
	appendIndexRowsToSqlite(failureRounds, [{ filePath: "rounds/failure.json:prompt", vector: [1], model: MODEL }], {
		hostname: OWN_HOST,
	});
	const failurePath = path.join(failureRounds, `index.${OWN_HOST}.sqlite`);
	const failureDb = new DatabaseSync(failurePath);
	failureDb.exec(
		"CREATE TRIGGER reject_expansion_update BEFORE UPDATE ON index_rows BEGIN SELECT RAISE(ABORT, 'acceptance forced failure'); END;",
	);
	failureDb.close();
	const failureRows = originalRows(failurePath);
	let forcedMessage = "";
	try {
		expandIndexSqliteArtifact(failurePath);
	} catch (error) {
		forcedMessage = errorText(error);
	}
	if (!/acceptance forced failure/.test(forcedMessage)) {
		throw new Error(`forced failure probe did not fail as named: ${forcedMessage || "no error"}`);
	}
	if (hasBlobColumn(failurePath) || JSON.stringify(originalRows(failurePath)) !== JSON.stringify(failureRows)) {
		throw new Error("forced failure probe left partial schema or row changes");
	}

	const concurrentRounds = path.join(root, "concurrent", "rounds");
	fs.mkdirSync(concurrentRounds, { recursive: true });
	appendIndexRowsToSqlite(
		concurrentRounds,
		[
			{ filePath: "rounds/concurrent.json:prompt", vector: [1], model: MODEL },
			{ filePath: "rounds/other.json:prompt", vector: [0], model: MODEL },
		],
		{ hostname: OWN_HOST },
	);
	const concurrentPath = path.join(concurrentRounds, `index.${OWN_HOST}.sqlite`);
	const writer = new DatabaseSync(concurrentPath);
	try {
		const result = expandIndexSqliteArtifact(concurrentPath, {
			beforeWrite: () => {
				writer.exec("UPDATE index_rows SET vector = '[9,8]' WHERE file_path = 'rounds/concurrent.json:prompt'");
				writer.exec(
					"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES ('rounds/new.json:prompt', 'prompt', 'm', '[4]', NULL)",
				);
			},
		});
		if (result.retries <= 0) throw new Error("concurrent source revalidation was not exercised");
		const backfill = verifyIndexSqliteBackfill(concurrentPath);
		if (!backfill.verified) throw new Error(`concurrent rows were not dual-written: ${backfill.errors.join("; ")}`);
		const rows = readIndexSqliteRows(concurrentPath);
		if (!rows.some((row) => row.filePath === "rounds/new.json:prompt")) {
			throw new Error("concurrent committed write was lost");
		}
	} finally {
		writer.close();
	}

	const unsafeRounds = path.join(root, "unsafe-copy", "rounds");
	fs.mkdirSync(unsafeRounds, { recursive: true });
	appendIndexRowsToSqlite(unsafeRounds, [{ filePath: "rounds/unsafe.json:prompt", vector: [1], model: MODEL }], {
		hostname: OWN_HOST,
	});
	const unsafePath = path.join(unsafeRounds, `index.${OWN_HOST}.sqlite`);
	const unsafeBefore = fs.readFileSync(unsafePath);
	let unsafeMessage = "";
	try {
		copySqliteArtifact(unsafePath, path.join(root, "unsafe-copy", "missing", "derivative.sqlite"));
	} catch (error) {
		unsafeMessage = errorText(error);
	}
	if (!/fresh derivative/.test(unsafeMessage)) {
		throw new Error(`unsafe copy probe did not fail as named: ${unsafeMessage || "no error"}`);
	}
	if (!fs.readFileSync(unsafePath).equals(unsafeBefore)) throw new Error("unsafe copy changed the source bytes");

	return {
		malformedRollback: "passed: malformed nonempty vector rolled back byte-identically",
		missingDerivedBlocked: "passed: missing derived value blocked the required read without fallback",
		malformedDerivedBlocked: "passed: malformed derived value blocked the required read without fallback",
		forcedFailureRollback: "passed: forced update failure left no schema or row changes",
		concurrentWriter: "passed: concurrent commit preserved and expansion retried current state",
		unsafeCopyBlocked: "passed: backup copy failure aborted without live changes",
	};
}

function writeGoldenFixture(root: string): {
	corpusDir: string;
	roundsDir: string;
	sessionsDir: string;
	corpusHash: string;
	goldenLabels: GoldenLabelsFile;
} {
	const corpusDir = path.join(root, "golden");
	const roundsDir = path.join(corpusDir, "rounds");
	const sessionsDir = path.join(corpusDir, "sessions");
	fs.mkdirSync(roundsDir, { recursive: true });
	fs.mkdirSync(sessionsDir, { recursive: true });
	const rounds: Array<[string, RoundData]> = [
		[
			"a.json",
			{
				userPrompt: "primary candidate prompt has enough words to remain in this frozen acceptance corpus",
				responseSequence: "primary response",
				turnIndex: 0,
				userTimestamp: 10,
			},
		],
		[
			"b.json",
			{
				userPrompt: "supporting candidate prompt has enough words to remain in this frozen acceptance corpus",
				responseSequence: "supporting response",
				turnIndex: 1,
				userTimestamp: 20,
			},
		],
		[
			"query.json",
			{
				userPrompt:
					"golden query prompt has enough words to produce deterministic retrieval ordering for the primary and supporting labels in this evaluation",
				responseSequence: "query response",
				turnIndex: 2,
				userTimestamp: 30,
				promptEmbedding: [1, 0],
			},
		],
	];
	for (const [fileName, round] of rounds)
		fs.writeFileSync(path.join(roundsDir, fileName), JSON.stringify(round, null, 2));
	appendIndexRowsToSqlite(
		roundsDir,
		[
			{ filePath: "a.json:prompt", vector: [1, 0], model: MODEL },
			{ filePath: "b.json:prompt", vector: [0.8, 0.6], model: MODEL },
			{ filePath: "query.json:prompt", vector: [1, 0], model: MODEL },
		],
		{ hostname: OWN_HOST },
	);
	fs.writeFileSync(
		path.join(corpusDir, "chain-read-stats.json"),
		JSON.stringify(createDefaultStatsState("2026-01-01T00:00:00.000Z"), null, 2),
	);
	const corpusHash = computeCorpusHash(corpusDir);
	const goldenLabels: GoldenLabelsFile = {
		kind: "golden-labels",
		version: 1,
		snapshot_hash: corpusHash,
		source_pool: "issue-181-acceptance-fixture",
		queries: [
			{
				query: "query.json",
				prompt: rounds[2]?.[1].userPrompt ?? "",
				difficulty: "hard",
				primary: "a.json",
				labels: ["a.json", "b.json"],
				mode: "similarity",
			},
		],
	};
	return { corpusDir, roundsDir, sessionsDir, corpusHash, goldenLabels };
}

function frozenView(result: EvalRetrievalResult): FrozenView[] {
	return (result.by_mode?.similarity?.per_query ?? []).map((query) => ({
		query: query.query,
		selection: query.top5.map((entry) => entry.file),
		budget: computeContextBudget(query.top5[0]?.score ?? 0, 128_000, 0.3, 2000, 0.08),
	}));
}

function probeFrozenGoldenEval(
	root: string,
	mismatch: { selection?: boolean; budget?: boolean } = {},
): FrozenGoldenEvalReport {
	const fixture = writeGoldenFixture(root);
	const expandedRounds = path.join(root, "golden-expanded", "rounds");
	copyDirectory(fixture.roundsDir, expandedRounds);
	expandIndexSqliteArtifact(path.join(expandedRounds, `index.${OWN_HOST}.sqlite`));
	const baselineIndex = loadIndexSqliteMerged(fixture.roundsDir, { hostname: OWN_HOST });
	const derivedIndex = loadIndexSqliteMerged(expandedRounds, { hostname: OWN_HOST });
	const rounds = readCorpusRounds(fixture.roundsDir);
	const common = {
		corpusDir: fixture.corpusDir,
		sessionsDir: fixture.sessionsDir,
		rounds,
		statsPath: path.join(fixture.corpusDir, "chain-read-stats.json"),
		configHash: "issue-181-unit-007-frozen-fixture",
		goldenLabels: fixture.goldenLabels,
		modeFilter: "similarity" as const,
		bm25Index: null,
		toolIndex: [],
	};
	const baseline = evaluateRetrieval({ ...common, index: baselineIndex });
	const derived = evaluateRetrieval({ ...common, index: derivedIndex });
	const baselineView = frozenView(baseline);
	const derivedView = frozenView(derived);
	if (baselineView.length === 0 || derivedView.length === 0) {
		throw new Error("frozen golden eval fixture produced no evaluated queries");
	}
	if (mismatch.selection) {
		const first = derivedView[0];
		if (first) derivedView[0] = { ...first, selection: [...first.selection].reverse() };
	}
	if (mismatch.budget) {
		const first = derivedView[0];
		if (first) derivedView[0] = { ...first, budget: first.budget + 1 };
	}
	const comparison = compareFrozenSnapshot(baselineView, derivedView);
	const differences = [...comparison.differences];
	if (baseline.corpus_hash !== fixture.corpusHash || derived.corpus_hash !== fixture.corpusHash) {
		differences.push("corpus hash differs from the decision-029 frozen corpus identity");
	}
	if (baseline.labels_snapshot_hash !== fixture.corpusHash || derived.labels_snapshot_hash !== fixture.corpusHash) {
		differences.push("labels snapshot hash differs from the frozen corpus identity");
	}
	return {
		accepted: comparison.accepted && differences.length === 0,
		differences,
		corpus_hash: fixture.corpusHash,
		labels_snapshot_hash: fixture.goldenLabels.snapshot_hash ?? "",
		baseline: baselineView,
		derived: derivedView,
		baselineMetrics: { hit_at_5: baseline.hit_at_5, recall_at_5: baseline.recall_at_5, mrr: baseline.mrr },
		derivedMetrics: { hit_at_5: derived.hit_at_5, recall_at_5: derived.recall_at_5, mrr: derived.mrr },
	};
}

function rollbackConfig(root: string): SemblrConfig {
	const agentDir = path.join(root, "rollback", "agent");
	return {
		agentDir,
		embeddingProvider: "openrouter",
		embeddingModel: "openai/text-embedding-3-small",
		embeddingMaxTokens: 8000,
		roundsDir: path.join(agentDir, "semblr", "rounds"),
		hostId: OWN_HOST,
		groupThreshold: 0.77,
		minSimilarity: 0.3,
		embedTimeoutMs: 15_000,
		embedMaxRetries: 3,
		embedBackoffMs: 1000,
		hybridSemanticWeight: 0.7,
		summaryThresholdExtra: 40_000,
		contextPromptHeadChars: 260,
		contextPromptTailChars: 140,
		contextBudgetRatio: 0.08,
		contextRelevanceMaxEntries: 20,
		contextRecencyMaxEntries: 20,
		promptNoiseFenceMaxChars: 600,
		promptNoiseJsonMaxChars: 600,
		promptNoiseRepeatMaxChars: 200,
	};
}

async function invokeRollbackRehearsal(
	config: SemblrConfig,
	verifyRollbackImpl?: typeof verifyRollback,
): Promise<{ code: number; report: MigrationReport }> {
	const stdout: string[] = [];
	const code = await runMigrate({
		config,
		args: [],
		rollback: true,
		...(verifyRollbackImpl ? { verifyRollback: verifyRollbackImpl } : {}),
		stdout: { log: (line) => stdout.push(line) },
		stderr: { error: () => undefined, warn: () => undefined },
	});
	return { code, report: JSON.parse(stdout.at(-1) ?? "null") as MigrationReport };
}

function failedRollbackVerification(): MigrationVerification {
	return {
		passed: false,
		retention: false,
		dimensions: false,
		metadata: false,
		emptyAndMalformed: false,
		retrieval: {
			checked: false,
			orderedIdsEqual: false,
			maxCosineDrift: null,
			error: "acceptance forced rollback verification failure",
		},
		errors: ["acceptance forced rollback verification failure"],
	};
}

async function probeRollbackMedia(root: string): Promise<RollbackMediaReport> {
	const config = rollbackConfig(root);
	appendIndexRowsToSqlite(
		config.roundsDir,
		[
			{ filePath: "round-a.json:prompt", vector: [1, 0], model: MODEL, embeddingInputHash: "rollback-a" },
			{ filePath: "round-empty.json:response", vector: [], model: MODEL, embeddingInputHash: "rollback-empty" },
		],
		{ hostname: OWN_HOST },
	);
	const source = path.join(config.roundsDir, `index.${OWN_HOST}.sqlite`);
	expandIndexSqliteArtifact(source);
	appendIndexRowsToSqlite(
		config.roundsDir,
		[{ filePath: "round-current.json:prompt", vector: [0, 1], model: MODEL, embeddingInputHash: "rollback-current" }],
		{ hostname: OWN_HOST },
	);
	const sourceBefore = fs.readFileSync(source);
	const successful = await invokeRollbackRehearsal(config);
	if (successful.code !== 0 || !successful.report.verification?.passed || successful.report.applyAllowed) {
		throw new Error(`rollback media rehearsal failed: ${successful.report.error ?? "unknown error"}`);
	}
	const derivative = successful.report.derivativePath;
	if (!derivative || !fs.existsSync(derivative) || hasBlobColumn(derivative)) {
		throw new Error("rollback rehearsal did not retain verified JSON-only media");
	}
	if (!readIndexSqliteRows(derivative).some((row) => row.filePath === "round-current.json:prompt")) {
		throw new Error("rollback media lost the current dual-written original row");
	}
	if (!verifyRollback(source, derivative).passed) throw new Error("rollback media verification did not pass");
	if (!fs.readFileSync(source).equals(sourceBefore)) throw new Error("rollback rehearsal changed the source bytes");

	const failed = await invokeRollbackRehearsal(config, failedRollbackVerification);
	const failedDerivative = failed.report.derivativePath;
	if (
		failed.code !== 1 ||
		!failed.report.derivativeDiscarded ||
		failed.report.applyAllowed ||
		!failed.report.formatSwitchBlocked ||
		!failedDerivative ||
		fs.existsSync(failedDerivative)
	) {
		throw new Error("failed rollback verification did not discard the derivative and block apply");
	}
	if (!fs.readFileSync(source).equals(sourceBefore))
		throw new Error("failed rollback verification changed the source");

	const currentBackup = path.join(root, "rollback", "current-backup.sqlite");
	copySqliteArtifact(source, currentBackup);
	rollbackIndexSqliteArtifact(currentBackup);
	if (!verifyRollback(source, currentBackup).passed) throw new Error("consistent rollback backup did not verify");
	const damaged = path.join(root, "rollback", "damaged.sqlite");
	copySqliteArtifact(currentBackup, damaged);
	const damageDb = new DatabaseSync(damaged);
	damageDb.exec("UPDATE index_rows SET vector = '[9,9]' WHERE file_path = 'round-a.json:prompt'");
	damageDb.close();
	if (verifyRollback(source, damaged).passed) throw new Error("damaged rollback media was accepted");
	const restored = path.join(root, "rollback", "restored.sqlite");
	copySqliteArtifact(currentBackup, restored);
	if (!verifyRollback(source, restored).passed) throw new Error("consistent backup restoration did not verify");
	if (!fs.readFileSync(source).equals(sourceBefore)) throw new Error("backup restoration changed the source bytes");

	return {
		accepted: true,
		differences: [],
		rollbackMediaRestored: "passed: JSON-only rollback media restored with verified original rows",
		failedVerificationDiscardsDerivative:
			"passed: failed verification discarded the derivative and blocked live apply",
		damagedBackupRestored:
			"passed: writers stayed stopped; damaged media was rejected and a consistent backup restored current original values",
		currentOriginalValuesRestored: "passed: current dual-written original values survived rollback rehearsal",
		liveApplyApproved: false,
	};
}

async function loadBaseQueryModule(baseDir: string): Promise<QueryModule> {
	const modulePath = pathToFileURL(path.join(baseDir, "lib", "index-sqlite-query.ts")).href;
	return (await import(modulePath)) as QueryModule;
}

function archiveBaseRevision(repoRoot: string, baseRevision: string, baseDir: string): void {
	fs.mkdirSync(baseDir, { recursive: true });
	const archive = execFileSync("git", ["archive", baseRevision], {
		cwd: repoRoot,
		maxBuffer: 64 * 1024 * 1024,
	});
	execFileSync("tar", ["-x", "-C", baseDir], { input: archive });
	fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(baseDir, "node_modules"), "dir");
}

function scoreRound(fileName: string, bestScore: number): SearchRoundScore {
	return {
		fileName,
		bestScore,
		data: { userPrompt: `boundary prompt for ${fileName}`, responseSequence: "boundary response", turnIndex: 0 },
	};
}

function selectedIds(rounds: readonly SearchRoundScore[]): string[] {
	return rounds.map((round) => round.fileName);
}

function boundaryResult(
	kind: BoundaryResult["kind"],
	baseScore: number,
	derivedScore: number,
	baseOutcome: string | number,
	derivedOutcome: string | number,
	expectedBaseOutcome: string | number,
	expectedDerivedOutcome: string | number,
): Q4bBoundaryResult {
	const cosineDrift = Math.abs(baseScore - derivedScore);
	const expectationMatch =
		Object.is(baseOutcome, expectedBaseOutcome) && Object.is(derivedOutcome, expectedDerivedOutcome);
	const errors: string[] = [];
	if (!Number.isFinite(cosineDrift) || cosineDrift > ISSUE_182_COSINE_LIMIT) {
		errors.push(`${kind} cosine drift ${cosineDrift} exceeds ${ISSUE_182_COSINE_LIMIT}`);
	}
	if (!expectationMatch) errors.push(`${kind} outcome differs from its named expectation`);
	return {
		kind,
		baseScore,
		derivedScore,
		cosineDrift,
		baseOutcome,
		derivedOutcome,
		difference: baseOutcome === derivedOutcome ? null : `${kind} changed`,
		accepted: errors.length === 0,
		expectedBaseOutcome,
		expectedDerivedOutcome,
		expectationMatch,
		errors,
	};
}

function probeQ4b(): Q4bMatrixResult {
	const admissionBase = 0.3 - 0.0000045;
	const admissionDerived = 0.3 + 0.0000045;
	const baseAdmission = selectContextRounds([scoreRound("admission.json", admissionBase)], {
		minSimilarity: 0.3,
		budgetTokens: 100_000,
		estimateTokensFn: () => 1,
	});
	const derivedAdmission = selectContextRounds([scoreRound("admission.json", admissionDerived)], {
		minSimilarity: 0.3,
		budgetTokens: 100_000,
		estimateTokensFn: () => 1,
	});
	const admission = boundaryResult(
		"admission",
		admissionBase,
		admissionDerived,
		selectedIds(baseAdmission).length > 0 ? "selected" : "rejected",
		selectedIds(derivedAdmission).length > 0 ? "selected" : "rejected",
		"rejected",
		"selected",
	);
	const budgetBase = 0.4749955;
	const budgetDerived = 0.4750045;
	const baseBudget = computeContextBudget(budgetBase, 1000, 0.3, 100, 0.5);
	const derivedBudget = computeContextBudget(budgetDerived, 1000, 0.3, 100, 0.5);
	const budget = boundaryResult("budget", budgetBase, budgetDerived, baseBudget, derivedBudget, 199, 200);
	return { admission, budget, accepted: admission.accepted && budget.accepted };
}

/** Run only offline fixture probes; no live artifact or production ranking path is touched. */
export async function runIssue182Acceptance(
	options: {
		repoRoot?: string;
		baseRevision?: string;
		workRoot?: string;
		orderedIdMismatch?: boolean;
		frozenSelectionMismatch?: boolean;
		frozenBudgetMismatch?: boolean;
	} = {},
): Promise<AcceptanceReport> {
	const repoRoot = options.repoRoot ?? path.resolve(fileURLToPath(new URL("..", import.meta.url)));
	const baseRevision = options.baseRevision ?? ISSUE_182_BASE_REVISION;
	const temporaryWorkRoot = !options.workRoot;
	const workRoot = options.workRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "issue-182-acceptance-"));
	fs.mkdirSync(workRoot, { recursive: true });
	const runRoot = fs.mkdtempSync(path.join(workRoot, "run-"));
	try {
		const baseDir = path.join(runRoot, "base");
		archiveBaseRevision(repoRoot, baseRevision, baseDir);
		const baseModule = await loadBaseQueryModule(baseDir);
		const derivedModule: QueryModule = { queryIndexSqlite, queryIndexSqliteRounds, loadIndexSqliteMerged };
		const fixture = createParityFixture(runRoot);
		const matrixSpecs = [
			{ name: "181-legacy", base: "181-legacy", derived: "181-legacy" },
			{ name: "182-derived", base: "182-derived", derived: "182-derived" },
			{ name: "mixed-own", base: "mixed-own", derived: "mixed-own" },
			{ name: "mixed-foreign", base: "mixed-foreign", derived: "mixed-foreign" },
			{ name: "cross-revision", base: "181-legacy", derived: "182-derived" },
		];
		const matrices: Record<string, MatrixComparison> = {};
		for (const spec of matrixSpecs) {
			matrices[spec.name] = compareMatrix(baseModule, derivedModule, fixture[spec.base], {
				derivedRoundsDir: fixture[spec.derived],
				orderedIdMismatch: options.orderedIdMismatch === true && spec.name === "181-legacy",
			});
		}
		const q4bProbe = probeQ4b();
		const q4bMatrices = Object.fromEntries(Object.keys(matrices).map((name) => [name, probeQ4b()]));
		const q4b = {
			...q4bProbe,
			matrices: q4bMatrices,
			accepted: q4bProbe.accepted && Object.values(q4bMatrices).every((result: Q4bMatrixResult) => result.accepted),
		};
		const failureAtomicity = probeFailureAtomicity(runRoot);
		const rollback = await probeRollbackMedia(runRoot);
		const frozenGoldenEval = probeFrozenGoldenEval(runRoot, {
			selection: options.frozenSelectionMismatch === true,
			budget: options.frozenBudgetMismatch === true,
		});
		const differences: string[] = Object.entries(matrices).flatMap(([name, matrix]) =>
			matrix.differences.map((difference) => `${name}: ${difference}`),
		);
		for (const [name, result] of Object.entries(q4bMatrices)) {
			for (const boundary of [result.admission, result.budget]) {
				differences.push(...boundary.errors.map((error) => `${name} Q4-B: ${error}`));
			}
		}
		differences.push(...rollback.differences.map((difference) => `rollback: ${difference}`));
		differences.push(...frozenGoldenEval.differences.map((difference) => `frozen eval: ${difference}`));
		const accepted =
			Object.values(matrices).every((matrix) => matrix.accepted) &&
			q4b.accepted &&
			rollback.accepted &&
			frozenGoldenEval.accepted;
		return {
			fixture: ISSUE_182_PARITY_FIXTURE,
			baseRevision,
			matrices,
			q4b,
			failureAtomicity,
			rollback,
			frozenGoldenEval,
			liveApplyApproved: false,
			liveApplyAttempted: false,
			cutover: accepted ? "accepted" : "blocked",
			differences,
		};
	} finally {
		fs.rmSync(runRoot, { recursive: true, force: true });
		if (temporaryWorkRoot) fs.rmSync(workRoot, { recursive: true, force: true });
	}
}

export function renderAcceptanceReport(report: AcceptanceReport): string {
	const lines = [
		"# Issue #182 acceptance — unit-010",
		"",
		`- Fixture: ${report.fixture}`,
		`- Base revision: ${report.baseRevision}`,
		`- Cutover: ${report.cutover}`,
		`- Live apply approved/attempted: ${report.liveApplyApproved}/${report.liveApplyAttempted}`,
		"",
		"## Named matrices",
		"",
	];
	for (const [name, matrix] of Object.entries(report.matrices)) {
		lines.push(
			`### ${name}`,
			"",
			`- Accepted: ${matrix.accepted}`,
			`- Row/round/full-row/cosine: ${matrix.variants.full.row.accepted}/${matrix.variants.full.round.accepted}/${matrix.fullRow.accepted}/${matrix.cosine.accepted}`,
			`- Counts (rows/rounds/full-rows/admitted-cosines): ${matrix.rowCount}/${matrix.roundCount}/${matrix.fullRowCount}/${matrix.cosinePairCount}`,
			`- Checks: ${JSON.stringify(matrix.checks)}`,
		);
		for (const difference of matrix.differences) lines.push(`- Difference: ${difference}`);
	}
	lines.push("", "## Q4-B", "");
	for (const [name, result] of Object.entries(report.q4b.matrices)) {
		lines.push(
			`- ${name} admission: ${JSON.stringify(result.admission)}`,
			`- ${name} budget: ${JSON.stringify(result.budget)}`,
		);
	}
	lines.push("", "## Failure atomicity", "", ...Object.values(report.failureAtomicity).map((line) => `- ${line}`));
	lines.push(
		"",
		"## Rollback media",
		"",
		`- Accepted: ${report.rollback.accepted}`,
		...Object.entries(report.rollback)
			.filter(([, value]) => typeof value === "string")
			.map(([, value]) => `- ${value}`),
	);
	lines.push(
		"",
		"## Frozen golden eval",
		"",
		`- Corpus hash (decision 029): ${report.frozenGoldenEval.corpus_hash}`,
		`- Labels snapshot hash: ${report.frozenGoldenEval.labels_snapshot_hash}`,
		`- Selection/budget differences: ${report.frozenGoldenEval.differences.length}`,
		`- Baseline: ${JSON.stringify(report.frozenGoldenEval.baseline)}`,
		`- Derived: ${JSON.stringify(report.frozenGoldenEval.derived)}`,
		`- Baseline metrics: ${JSON.stringify(report.frozenGoldenEval.baselineMetrics)}`,
		`- Derived metrics: ${JSON.stringify(report.frozenGoldenEval.derivedMetrics)}`,
	);
	if (report.differences.length > 0) {
		lines.push("", "## Blocking differences", "", ...report.differences.map((difference) => `- ${difference}`));
	}
	return `${lines.join("\n")}\n`;
}

function parseArgValue(args: readonly string[], name: string): string | null {
	const index = args.indexOf(name);
	return index >= 0 ? (args[index + 1] ?? null) : null;
}

function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

export function writeAcceptanceReports(
	report: AcceptanceReport,
	outFile: string,
	markdownFile: string,
	fsImpl: typeof fs = fs,
): void {
	fsImpl.mkdirSync(path.dirname(outFile), { recursive: true });
	fsImpl.mkdirSync(path.dirname(markdownFile), { recursive: true });
	atomicWriteFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, fsImpl);
	atomicWriteFileSync(markdownFile, renderAcceptanceReport(report), fsImpl);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--apply") || args.includes("--approve")) {
		throw new Error("live apply is not permitted by the offline Issue #182 acceptance harness");
	}
	const outFile = path.resolve(parseArgValue(args, "--out") ?? "docs/eval/issue-182-acceptance.json");
	const markdownFile = path.resolve(parseArgValue(args, "--markdown-out") ?? outFile.replace(/\.json$/, ".md"));
	const report = await runIssue182Acceptance({
		orderedIdMismatch: args.includes("--ordered-id-mismatch"),
		frozenSelectionMismatch: args.includes("--frozen-selection-mismatch"),
		frozenBudgetMismatch: args.includes("--frozen-budget-mismatch"),
	});
	writeAcceptanceReports(report, outFile, markdownFile);
	if (report.cutover !== "accepted") process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
