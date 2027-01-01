import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-write.ts";
import { readCorpusRounds } from "../lib/eval-corpus.ts";
import { isSqliteArtifactFilename } from "../lib/index-sqlite.ts";
import { expandIndexSqliteArtifact } from "../lib/index-sqlite-migrate.ts";
import { decodeVectorBlob } from "../lib/index-sqlite-vector.ts";
import {
	loadIndexSqliteMerged,
	queryIndexSqlite,
	queryIndexSqliteRounds,
	type ScoredIndexEntry,
	type ScoredIndexRound,
} from "../lib/index-sqlite-query.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import type { RoundData } from "../lib/round-data.ts";
import { computeContextBudget, type SearchRoundScore, selectContextRounds } from "../lib/search-interactions.ts";
import { createDefaultStatsState } from "../lib/stats.ts";
import { cosineSimilarity, normalize } from "../lib/vector.ts";
import { type EvalRetrievalResult, evaluateRetrieval } from "./eval-retrieval.ts";
import type { GoldenLabelsFile } from "./ingest-golden-labels.ts";
import { type MigrationVerification, verifyMigration } from "./migrate.ts";

export const ISSUE_181_PARITY_FIXTURE = "issue-181-parity-v1";
export const ISSUE_181_BASE_REVISION = "763ae0bc71169f51ede7b4dc601c303fb6bade43";
export const ISSUE_181_COSINE_LIMIT = 0.00001;

const HOST = "host-a";
const FOREIGN_HOST = "host-b";
const MODEL = "m";
const OTHER_MODEL = "other";

type QueryModule = {
	queryIndexSqlite: typeof queryIndexSqlite;
	queryIndexSqliteRounds: typeof queryIndexSqliteRounds;
};

export interface ParityInput {
	baseIds: readonly string[];
	derivedIds: readonly string[];
	pairs: ReadonlyArray<{ id: string; baseScore: number; derivedScore: number }>;
}

export interface ParityComparison {
	accepted: boolean;
	orderedIdsMatch: boolean;
	maxCosineDrift: number;
	differences: string[];
}

export interface FrozenView {
	query: string;
	selection: string[];
	budget: number;
}

export interface FrozenComparison {
	accepted: boolean;
	differences: string[];
}

export interface BoundaryResult {
	kind: "admission" | "budget";
	baseScore: number;
	derivedScore: number;
	cosineDrift: number;
	baseOutcome: string | number;
	derivedOutcome: string | number;
	difference: string | null;
	accepted: boolean;
}

export interface AcceptanceReport {
	fixture: string;
	baseRevision: string;
	parity: {
		rules: string[];
		full: ParityComparison;
		limited: ParityComparison;
		reverseFull: ParityComparison;
		reverseLimited: ParityComparison;
		blobCosine: ParityComparison;
		rowCount: number;
		roundCount: number;
	};
	verification: MigrationVerification;
	q4b: {
		admission: BoundaryResult;
		budget: BoundaryResult;
		accepted: boolean;
	};
	failureAtomicity: {
		malformedRollback: string;
		forcedFailureRollback: string;
		concurrentWriter: string;
	};
	frozenGoldenEval: {
		accepted: boolean;
		differences: string[];
		baseline: FrozenView[];
		derived: FrozenView[];
		baselineMetrics: Pick<EvalRetrievalResult, "hit_at_5" | "recall_at_5" | "mrr">;
		derivedMetrics: Pick<EvalRetrievalResult, "hit_at_5" | "recall_at_5" | "mrr">;
	};
	cutover: "accepted" | "blocked";
}

interface QuerySnapshot {
	ids: string[];
	rows: ScoredIndexEntry[];
	rounds: ScoredIndexRound[];
}

function queryVectors(): Map<string, number[]> {
	return new Map([
		[MODEL, [1, 0]],
		[OTHER_MODEL, [0.6, 0.8]],
		["", [1, 0]],
	]);
}

function rowId(row: ScoredIndexEntry, index: number): string {
	return `row:${index}:${row.filePath}:${row.model ?? ""}`;
}

function querySnapshot(module: QueryModule, roundsDir: string, limit: number, roundLimit: number): QuerySnapshot {
	const rows = module.queryIndexSqlite(roundsDir, queryVectors(), { hostname: HOST, limit });
	const rounds = module.queryIndexSqliteRounds(roundsDir, queryVectors(), {
		hostname: HOST,
		limit: roundLimit,
	});
	return {
		ids: [...rows.map(rowId), ...rounds.map((round) => `round:${round.roundFile}`)],
		rows,
		rounds,
	};
}

function snapshotScores(snapshot: QuerySnapshot): Map<string, number> {
	const scores = new Map<string, number>();
	for (const [index, row] of snapshot.rows.entries()) scores.set(rowId(row, index), row.similarity);
	for (const round of snapshot.rounds) scores.set(`round:${round.roundFile}`, round.similarity);
	return scores;
}

function parityBetween(base: QuerySnapshot, derived: QuerySnapshot): ParityComparison {
	const derivedScores = snapshotScores(derived);
	return compareParity({
		baseIds: base.ids,
		derivedIds: derived.ids,
		pairs: [...snapshotScores(base)].map(([id, baseScore]) => ({
			id,
			baseScore,
			derivedScore: derivedScores.get(id) ?? Number.NaN,
		})),
	});
}

/** The cutover bound is exact ordered IDs plus a paired nonempty cosine bound. */
export function compareParity(input: ParityInput): ParityComparison {
	const orderedIdsMatch = JSON.stringify(input.baseIds) === JSON.stringify(input.derivedIds);
	const differences: string[] = [];
	if (!orderedIdsMatch) {
		differences.push(`ordered IDs differ: ${JSON.stringify(input.baseIds)} != ${JSON.stringify(input.derivedIds)}`);
	}
	let maxCosineDrift = 0;
	for (const pair of input.pairs) {
		const drift = Math.abs(pair.baseScore - pair.derivedScore);
		if (!Number.isFinite(drift)) {
			differences.push(`non-finite paired cosine for ${pair.id}`);
			continue;
		}
		maxCosineDrift = Math.max(maxCosineDrift, drift);
		if (drift > ISSUE_181_COSINE_LIMIT) {
			differences.push(`cosine drift ${drift} exceeds ${ISSUE_181_COSINE_LIMIT} for ${pair.id}`);
		}
	}
	return { accepted: differences.length === 0, orderedIdsMatch, maxCosineDrift, differences };
}

/** Frozen golden eval forbids every selection or score-scaled budget difference. */
export function compareFrozenSnapshot(
	baseline: readonly FrozenView[],
	derived: readonly FrozenView[],
): FrozenComparison {
	const baselineByQuery = new Map(baseline.map((view) => [view.query, view]));
	const derivedByQuery = new Map(derived.map((view) => [view.query, view]));
	const queries = [...new Set([...baselineByQuery.keys(), ...derivedByQuery.keys()])].sort();
	const differences: string[] = [];
	for (const query of queries) {
		const before = baselineByQuery.get(query);
		const after = derivedByQuery.get(query);
		if (!before || !after || JSON.stringify(before.selection) !== JSON.stringify(after.selection)) {
			differences.push(
				`selection differs for ${query}: ${JSON.stringify(before?.selection)} != ${JSON.stringify(after?.selection)}`,
			);
		}
		if (!before || !after || before.budget !== after.budget) {
			differences.push(`budget differs for ${query}: ${before?.budget} != ${after?.budget}`);
		}
	}
	return { accepted: differences.length === 0, differences };
}

function copyDirectory(source: string, destination: string): void {
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	fs.cpSync(source, destination, { recursive: true });
}

function artifactPaths(roundsDir: string): string[] {
	return fs
		.readdirSync(roundsDir)
		.filter((name) => isSqliteArtifactFilename(name))
		.sort()
		.map((name) => path.join(roundsDir, name));
}

function expandArtifacts(roundsDir: string): void {
	for (const artifactPath of artifactPaths(roundsDir)) expandIndexSqliteArtifact(artifactPath);
}

function vectorKey(filePath: string, model?: string): string {
	return `${filePath}\0${model ?? ""}`;
}

/** Read derived lanes directly, retaining first-artifact-wins dedupe order. */
function readDerivedVectors(roundsDir: string): Map<string, number[]> {
	const derived = new Map<string, number[]>();
	for (const artifactPath of artifactPaths(roundsDir)) {
		const db = new DatabaseSync(artifactPath, { readOnly: true });
		try {
			const columns = db.prepare("PRAGMA table_info(index_rows)").all() as Array<{ name: string }>;
			if (!columns.some((column) => column.name === "vector_blob")) continue;
			const rows = db.prepare("SELECT file_path, model, vector_blob FROM index_rows ORDER BY rowid").all() as Array<{
				file_path: unknown;
				model: unknown;
				vector_blob: unknown;
			}>;
			for (const row of rows) {
				if (row.vector_blob === null || row.vector_blob === undefined) continue;
				const key = vectorKey(String(row.file_path), typeof row.model === "string" ? row.model : "");
				if (!derived.has(key)) derived.set(key, decodeVectorBlob(row.vector_blob as Uint8Array));
			}
		} finally {
			db.close();
		}
	}
	return derived;
}

function blobCosineComparison(snapshot: QuerySnapshot, derived: ReadonlyMap<string, number[]>): ParityComparison {
	const vectors = queryVectors();
	const pairs: Array<{ id: string; baseScore: number; derivedScore: number }> = [];
	const addPair = (id: string, filePath: string, model: string | undefined, vector: number[]): void => {
		if (vector.length === 0) return;
		const query = vectors.get(model ?? "") ?? vectors.get("");
		if (!query) return;
		const derivedVector = derived.get(vectorKey(filePath, model));
		const baseScore = cosineSimilarity(normalize(query), normalize(vector));
		const derivedScore =
			derivedVector && derivedVector.length > 0
				? cosineSimilarity(normalize(query), normalize(derivedVector))
				: Number.NaN;
		pairs.push({ id, baseScore, derivedScore });
	};
	for (const [index, row] of snapshot.rows.entries()) {
		addPair(rowId(row, index), row.filePath, row.model, row.vector);
	}
	for (const round of snapshot.rounds) {
		addPair(`round:${round.roundFile}`, round.entry.filePath, round.entry.model, round.entry.vector);
	}
	return compareParity({ baseIds: snapshot.ids, derivedIds: snapshot.ids, pairs });
}

function createParityFixture(root: string): {
	oldRounds: string;
	baseExpandedRounds: string;
	prExpandedRounds: string;
} {
	const sourceRounds = path.join(root, "source", "rounds");
	fs.mkdirSync(sourceRounds, { recursive: true });
	appendIndexRowsToSqlite(
		sourceRounds,
		[
			{ filePath: "rounds/a.json:prompt", vector: [1, 0], model: MODEL },
			{ filePath: "rounds/a.json:response", vector: [0.9, 0.1], model: MODEL },
			{ filePath: "rounds/b.json:prompt", vector: [0.8, 0.6], model: MODEL },
			{ filePath: "rounds/b.json:prompt", vector: [1, 0], model: OTHER_MODEL },
			{ filePath: "rounds/c.json:prompt", vector: [1], model: MODEL },
			{ filePath: "rounds/empty.json:prompt", vector: [], model: MODEL },
			{ filePath: "rounds/tie-a.json:prompt", vector: [0.6, 0.8], model: MODEL },
			{ filePath: "rounds/tie-b.json:prompt", vector: [0.6, 0.8], model: MODEL },
			{ filePath: "rounds/legacy.json:prompt", vector: [0, 1], model: "" },
		],
		{ hostname: HOST },
	);
	appendIndexRowsToSqlite(
		sourceRounds,
		[
			{ filePath: "rounds/a.json:prompt", vector: [0, 1], model: MODEL },
			{ filePath: "rounds/d.json:prompt", vector: [0.6, 0.8], model: MODEL },
			{ filePath: "rounds/e.json:prompt", vector: [0.8, 0.6], model: OTHER_MODEL },
		],
		{ hostname: FOREIGN_HOST },
	);
	const oldRounds = path.join(root, "pr-old", "rounds");
	const baseExpandedRounds = path.join(root, "base-expanded", "rounds");
	const prExpandedRounds = path.join(root, "pr-expanded", "rounds");
	copyDirectory(sourceRounds, oldRounds);
	copyDirectory(sourceRounds, baseExpandedRounds);
	copyDirectory(sourceRounds, prExpandedRounds);
	expandArtifacts(baseExpandedRounds);
	expandArtifacts(prExpandedRounds);
	return { oldRounds, baseExpandedRounds, prExpandedRounds };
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
): BoundaryResult {
	const cosineDrift = Math.abs(baseScore - derivedScore);
	return {
		kind,
		baseScore,
		derivedScore,
		cosineDrift,
		baseOutcome,
		derivedOutcome,
		difference: baseOutcome === derivedOutcome ? null : `${kind} changed`,
		accepted: cosineDrift <= ISSUE_181_COSINE_LIMIT,
	};
}

function probeQ4b(): AcceptanceReport["q4b"] {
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
	);
	const budgetBase = 0.4749955;
	const budgetDerived = 0.4750045;
	const baseBudget = computeContextBudget(budgetBase, 1000, 0.3, 100, 0.5);
	const derivedBudget = computeContextBudget(budgetDerived, 1000, 0.3, 100, 0.5);
	const budget = boundaryResult("budget", budgetBase, budgetDerived, baseBudget, derivedBudget);
	return { admission, budget, accepted: admission.accepted && budget.accepted };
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

function probeFailureAtomicity(root: string): AcceptanceReport["failureAtomicity"] {
	const malformedRounds = path.join(root, "malformed", "rounds");
	fs.mkdirSync(malformedRounds, { recursive: true });
	appendIndexRowsToSqlite(malformedRounds, [{ filePath: "rounds/malformed.json:prompt", vector: [1], model: MODEL }], {
		hostname: HOST,
	});
	const malformedPath = path.join(malformedRounds, `index.${HOST}.sqlite`);
	const malformedDb = new DatabaseSync(malformedPath);
	malformedDb.exec("UPDATE index_rows SET vector = '[1, not-json]'");
	malformedDb.close();
	const malformedBefore = fs.readFileSync(malformedPath);
	let malformedMessage = "";
	try {
		expandIndexSqliteArtifact(malformedPath);
	} catch (error) {
		malformedMessage = error instanceof Error ? error.message : String(error);
	}
	if (!/malformed nonempty vector/.test(malformedMessage)) {
		throw new Error(`malformed rollback probe did not fail as named: ${malformedMessage || "no error"}`);
	}
	if (!fs.readFileSync(malformedPath).equals(malformedBefore)) {
		throw new Error("malformed rollback probe changed the artifact bytes");
	}

	const failureRounds = path.join(root, "forced-failure", "rounds");
	fs.mkdirSync(failureRounds, { recursive: true });
	appendIndexRowsToSqlite(failureRounds, [{ filePath: "rounds/failure.json:prompt", vector: [1], model: MODEL }], {
		hostname: HOST,
	});
	const failurePath = path.join(failureRounds, `index.${HOST}.sqlite`);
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
		forcedMessage = error instanceof Error ? error.message : String(error);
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
		{ hostname: HOST },
	);
	const concurrentPath = path.join(concurrentRounds, `index.${HOST}.sqlite`);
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
		if (result.retries <= 0) {
			throw new Error("concurrent source revalidation was not exercised");
		}
		const rows = originalRows(concurrentPath);
		if (!rows.some((row) => row.file_path === "rounds/new.json:prompt")) {
			throw new Error("concurrent committed write was lost");
		}
	} finally {
		writer.close();
	}
	return {
		malformedRollback: "passed: malformed nonempty vector rolled back byte-identically",
		forcedFailureRollback: "passed: forced update failure left no schema or row changes",
		concurrentWriter: "passed: concurrent commit preserved and expansion retried current state",
	};
}

function writeGoldenFixture(root: string): {
	corpusDir: string;
	roundsDir: string;
	sessionsDir: string;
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
		{ hostname: HOST },
	);
	fs.writeFileSync(
		path.join(corpusDir, "chain-read-stats.json"),
		JSON.stringify(createDefaultStatsState("2026-01-01T00:00:00.000Z"), null, 2),
	);
	return {
		corpusDir,
		roundsDir,
		sessionsDir,
		goldenLabels: {
			kind: "golden-labels",
			version: 1,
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
		},
	};
}

function frozenView(result: EvalRetrievalResult): FrozenView[] {
	return (result.by_mode?.similarity?.per_query ?? []).map((query) => ({
		query: query.query,
		selection: query.top5.map((entry) => entry.file),
		budget: computeContextBudget(query.top5[0]?.score ?? 0, 128_000, 0.3, 2000, 0.08),
	}));
}

function probeFrozenGoldenEval(root: string): AcceptanceReport["frozenGoldenEval"] {
	const fixture = writeGoldenFixture(root);
	const expandedRounds = path.join(root, "golden-expanded", "rounds");
	copyDirectory(fixture.roundsDir, expandedRounds);
	expandArtifacts(expandedRounds);
	const baselineIndex = loadIndexSqliteMerged(fixture.roundsDir, { hostname: HOST });
	const derivedVectors = readDerivedVectors(expandedRounds);
	const derivedIndex: IndexEntry[] = loadIndexSqliteMerged(expandedRounds, { hostname: HOST }).map((entry) => ({
		...entry,
		vector: derivedVectors.get(vectorKey(entry.filePath, entry.model)) ?? entry.vector,
	}));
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
	const comparison = compareFrozenSnapshot(baselineView, derivedView);
	if (baselineView.length === 0) throw new Error("frozen golden eval fixture produced no evaluated queries");
	return {
		accepted: comparison.accepted,
		differences: comparison.differences,
		baseline: baselineView,
		derived: derivedView,
		baselineMetrics: { hit_at_5: baseline.hit_at_5, recall_at_5: baseline.recall_at_5, mrr: baseline.mrr },
		derivedMetrics: { hit_at_5: derived.hit_at_5, recall_at_5: derived.recall_at_5, mrr: derived.mrr },
	};
}

/**
 * Falsifier seam for the "And any failed check prevents live apply" step:
 * when set, one derived BLOB in the expanded fixture is corrupted just before
 * verification so verification must fail and the cutover must be blocked.
 */
function corruptDerivedVectorBlob(artifactPath: string): void {
	const db = new DatabaseSync(artifactPath);
	try {
		db.exec("UPDATE index_rows SET vector_blob = X'00DEADBEEF' WHERE length(vector) > 0");
	} finally {
		db.close();
	}
}

/** Run only offline fixture probes; no live artifact or production ranking path is touched. */
export async function runIssue181Acceptance(
	options: { repoRoot?: string; baseRevision?: string; workRoot?: string; corruptDerivedBlob?: boolean } = {},
): Promise<AcceptanceReport> {
	const repoRoot = options.repoRoot ?? path.resolve(fileURLToPath(new URL("..", import.meta.url)));
	const baseRevision = options.baseRevision ?? ISSUE_181_BASE_REVISION;
	const workRoot = options.workRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "issue-181-acceptance-"));
	const runRoot = fs.mkdtempSync(path.join(workRoot, "run-"));
	try {
		const baseDir = path.join(runRoot, "base");
		archiveBaseRevision(repoRoot, baseRevision, baseDir);
		const baseQuery = await loadBaseQueryModule(baseDir);
		const currentQuery: QueryModule = { queryIndexSqlite, queryIndexSqliteRounds };
		const fixture = createParityFixture(runRoot);
		const baseExpandedFull = querySnapshot(baseQuery, fixture.baseExpandedRounds, 20, 20);
		const prOldFull = querySnapshot(currentQuery, fixture.oldRounds, 20, 20);
		const baseOldFull = querySnapshot(baseQuery, path.join(runRoot, "source", "rounds"), 20, 20);
		const prExpandedFull = querySnapshot(currentQuery, fixture.prExpandedRounds, 20, 20);
		const baseExpandedLimited = querySnapshot(baseQuery, fixture.baseExpandedRounds, 3, 2);
		const prOldLimited = querySnapshot(currentQuery, fixture.oldRounds, 3, 2);
		const baseOldLimited = querySnapshot(baseQuery, path.join(runRoot, "source", "rounds"), 3, 2);
		const prExpandedLimited = querySnapshot(currentQuery, fixture.prExpandedRounds, 3, 2);
		const full = parityBetween(baseExpandedFull, prOldFull);
		const limited = parityBetween(baseExpandedLimited, prOldLimited);
		const reverseFull = parityBetween(baseOldFull, prExpandedFull);
		const reverseLimited = parityBetween(baseOldLimited, prExpandedLimited);
		const blobCosine = blobCosineComparison(prOldFull, readDerivedVectors(fixture.prExpandedRounds));
		const q4b = probeQ4b();
		if (options.corruptDerivedBlob) {
			corruptDerivedVectorBlob(path.join(fixture.prExpandedRounds, `index.${HOST}.sqlite`));
		}
		const verification = verifyMigration(
			path.join(fixture.oldRounds, `index.${HOST}.sqlite`),
			path.join(fixture.prExpandedRounds, `index.${HOST}.sqlite`),
		);
		const failureAtomicity = probeFailureAtomicity(runRoot);
		const frozenGoldenEval = probeFrozenGoldenEval(runRoot);
		const parityAccepted = [full, limited, reverseFull, reverseLimited, blobCosine].every(
			(result) => result.accepted,
		);
		const accepted = parityAccepted && verification.passed && q4b.accepted && frozenGoldenEval.accepted;
		return {
			fixture: ISSUE_181_PARITY_FIXTURE,
			baseRevision,
			parity: {
				rules: [
					"per-model query vectors and model fallback",
					"dimension guards and empty-vector skipping",
					"read-time dedupe",
					"round grouping",
					"row/round limits",
					"deterministic similarity and row tie-breaks",
				],
				full,
				limited,
				reverseFull,
				reverseLimited,
				blobCosine,
				rowCount: prOldFull.rows.length,
				roundCount: prOldFull.rounds.length,
			},
			verification,
			q4b,
			failureAtomicity,
			frozenGoldenEval,
			cutover: accepted ? "accepted" : "blocked",
		};
	} finally {
		fs.rmSync(runRoot, { recursive: true, force: true });
		if (!options.workRoot) fs.rmSync(workRoot, { recursive: true, force: true });
	}
}

export function renderAcceptanceReport(report: AcceptanceReport): string {
	const lines = [
		"# Issue #181 acceptance — unit-007",
		"",
		`- Fixture: ${report.fixture}`,
		`- Base revision: ${report.baseRevision}`,
		`- Cutover: ${report.cutover}`,
		"",
		"## Parity",
		"",
		`- Ordered IDs and paired nonempty cosine bound: ${[report.parity.full, report.parity.limited, report.parity.reverseFull, report.parity.reverseLimited, report.parity.blobCosine].every((result) => result.accepted) ? "accepted" : "blocked"}`,
		`- Maximum derived-BLOB cosine drift: ${report.parity.blobCosine.maxCosineDrift}`,
		`- Retrieval rules: ${report.parity.rules.join("; ")}`,
		"",
		"## Migration verification",
		"",
		`- Passed: ${report.verification.passed}`,
		`- Retention: ${report.verification.retention}`,
		`- Dimensions: ${report.verification.dimensions}`,
		`- Metadata and import markers: ${report.verification.metadata}`,
		`- Empty and malformed handling: ${report.verification.emptyAndMalformed}`,
		`- Retrieval: ${JSON.stringify(report.verification.retrieval)}`,
		"",
		"## Q4-B",
		"",
		`- Admission: ${JSON.stringify(report.q4b.admission)}`,
		`- Budget: ${JSON.stringify(report.q4b.budget)}`,
		"",
		"## Failure atomicity",
		"",
		...Object.values(report.failureAtomicity).map((line) => `- ${line}`),
		"",
		"## Frozen golden eval",
		"",
		`- Selection/budget differences: ${report.frozenGoldenEval.differences.length}`,
		`- Baseline metrics: ${JSON.stringify(report.frozenGoldenEval.baselineMetrics)}`,
		`- Derived metrics: ${JSON.stringify(report.frozenGoldenEval.derivedMetrics)}`,
	];
	for (const [name, result] of Object.entries({
		full: report.parity.full,
		limited: report.parity.limited,
		reverseFull: report.parity.reverseFull,
		reverseLimited: report.parity.reverseLimited,
		blobCosine: report.parity.blobCosine,
	})) {
		if (!result.accepted) lines.push(`- ${name} differences: ${result.differences.join(" | ")}`);
	}
	if (report.frozenGoldenEval.differences.length > 0) {
		lines.push(`- Frozen eval differences: ${report.frozenGoldenEval.differences.join(" | ")}`);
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
	const outFile = path.resolve(parseArgValue(args, "--out") ?? "docs/eval/issue-181-acceptance.json");
	const markdownFile = path.resolve(parseArgValue(args, "--markdown-out") ?? outFile.replace(/\.json$/, ".md"));
	const report = await runIssue181Acceptance();
	writeAcceptanceReports(report, outFile, markdownFile);
	if (report.cutover !== "accepted") process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
