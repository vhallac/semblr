import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { afterEach, describe, expect, it } from "vitest";
import { queryIndexSqliteRounds } from "../lib/index-sqlite-query.ts";
import {
	assertAlternatingVariantSchedule,
	assertEquivalentRoundResults,
	type BenchmarkReportFs,
	captureDiskAnnProof,
	compareDerivativeVariants,
	compareDiskAnnResults,
	compareDiskAnnVariant,
	createBenchmarkReport,
	createVerifiedBackup,
	type DiskAnnQueryEvidence,
	executeChildQuery,
	executeControlledMeasurement,
	FLOAT32_SCORE_TOLERANCE,
	manifestFromCachedQuerySelection,
	percentile,
	queryExactBlobRounds,
	type RawBenchmarkReport,
	runControlledBenchmarkDriver,
	runSqliteVectorBenchmark,
	SQLITE_BACKUP_FILENAME,
	sanitizeBenchmarkReport,
	selectCachedQueries,
	type VerifiedBackupEvidence,
	validateBenchmarkReport,
	validateDiskAnnProof,
	writeBenchmarkReports,
} from "./sqlite-vector-benchmark.ts";

const dirs: string[] = [];
const openDatabases: DatabaseSync[] = [];

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-vector-benchmark-test-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const db of openDatabases.splice(0)) {
		try {
			db.close();
		} catch {
			// The fixture may already have closed this connection.
		}
	}
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface WalFixture {
	root: string;
	sourceDir: string;
	outputDir: string;
	sourcePath: string;
}

/** Keep one read connection open so closing the writer cannot checkpoint away the WAL fixture. */
function makeWalFixture(): WalFixture {
	const root = tmpDir();
	const sourceDir = path.join(root, "source");
	const outputDir = path.join(root, "output");
	fs.mkdirSync(sourceDir, { recursive: true });
	const sourcePath = path.join(sourceDir, "index.host-fixture.sqlite");
	const writer = new DatabaseSync(sourcePath);
	writer.exec(`
		PRAGMA journal_mode=WAL;
		PRAGMA wal_autocheckpoint=0;
		CREATE TABLE index_rows (
			file_path TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			vector TEXT NOT NULL,
			embedding_input_hash TEXT,
			PRIMARY KEY (file_path, label, model)
		);
	`);
	const insert = writer.prepare("INSERT INTO index_rows (file_path, label, model, vector) VALUES (?, ?, ?, ?)");
	insert.run("rounds/a.json:prompt", "prompt", "model-a", "[1,0]");
	insert.run("rounds/a.json:response", "response", "model-a", "[0,1]");
	insert.run("rounds/b.json:prompt", "prompt", "model-b", "[1,1]");

	const guard = new DatabaseSync(sourcePath, { readOnly: true });
	guard.prepare("SELECT COUNT(*) FROM index_rows").get();
	writer.close();
	openDatabases.push(guard);
	if (!fs.existsSync(`${sourcePath}-wal`)) throw new Error("Fixture did not retain committed WAL content");
	return { root, sourceDir, outputDir, sourcePath };
}

interface VariantRow {
	filePath: string;
	vector: number[];
	model?: string;
	label?: string;
}

function insertRawRows(db: DatabaseSync, rows: readonly VariantRow[]): void {
	const insert = db.prepare(
		"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
	);
	for (const row of rows) insert.run(row.filePath, row.label ?? "", row.model ?? "", JSON.stringify(row.vector), null);
}

function writeRawArtifact(filePath: string, rows: readonly VariantRow[]): void {
	const db = new DatabaseSync(filePath, { allowExtension: true });
	try {
		load(db);
		db.exec(`CREATE TABLE index_rows (
			file_path TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			vector TEXT NOT NULL,
			embedding_input_hash TEXT,
			PRIMARY KEY (file_path, label, model)
		)`);
		insertRawRows(db, rows);
	} finally {
		db.close();
	}
}

function replaceRawRows(filePath: string, rows: readonly VariantRow[]): void {
	const db = new DatabaseSync(filePath);
	try {
		db.exec("DELETE FROM index_rows");
		insertRawRows(db, rows);
	} finally {
		db.close();
	}
}

/** A verified backup plus two derivative artifacts with adversarial retrieval shapes. */
async function makeVariantFixture(): Promise<{
	root: string;
	jsonDir: string;
	queries: Map<string, number[]>;
}> {
	const root = tmpDir();
	const sourceDir = path.join(root, "source");
	const backupDir = path.join(root, "backup");
	const jsonDir = path.join(root, "json");
	fs.mkdirSync(sourceDir, { recursive: true });
	fs.mkdirSync(jsonDir, { recursive: true });
	const sourcePath = path.join(sourceDir, "index.host-a.sqlite");
	writeRawArtifact(sourcePath, [
		{ filePath: "rounds/a.json:prompt", label: "prompt", model: "model-a", vector: [0, 1] },
		// Same merge key as the first row, but a better vector: dedupe must keep rowid 1.
		{ filePath: "rounds/a.json:prompt", label: "duplicate", model: "model-a", vector: [1, 0] },
		{ filePath: "rounds/a.json:response", label: "response", model: "model-a", vector: [0.9, 0.1] },
		{ filePath: "rounds/b.json:prompt", label: "prompt", model: "model-a", vector: [0, 1] },
		// This row must be skipped by the two-dimensional model-a query.
		{ filePath: "rounds/c.json:prompt", label: "prompt", model: "model-a", vector: [1, 0, 0] },
		{ filePath: "rounds/d.json:prompt", label: "prompt", model: "model-b", vector: [1, 0, 0] },
		// Model-less rows join model-a when it is the configured fallback.
		{ filePath: "rounds/e.json:prompt", label: "prompt", model: "", vector: [0.8, 0.2] },
	]);
	const backup = await createVerifiedBackup(sourcePath, backupDir);
	const ownPath = path.join(jsonDir, "index.host-a.sqlite");
	const foreignPath = path.join(jsonDir, "index.host-b.sqlite");
	fs.copyFileSync(backup.backup, ownPath);
	fs.copyFileSync(backup.backup, foreignPath);
	replaceRawRows(foreignPath, [
		{ filePath: "rounds/a.json:prompt", label: "foreign", model: "model-a", vector: [0, 1] },
		{ filePath: "rounds/f.json:prompt", label: "prompt", model: "model-a", vector: [0.5, 0.5] },
		{ filePath: "rounds/g.json:prompt", label: "prompt", model: "model-b", vector: [0, 1, 0] },
	]);
	return {
		root,
		jsonDir,
		queries: new Map<string, number[]>([
			["model-a", [1, 0]],
			["model-b", [1, 0, 0]],
		]),
	};
}

function makeDiskAnnFixture(): { root: string; jsonDir: string; queries: Map<string, number[]> } {
	const root = tmpDir();
	const jsonDir = path.join(root, "json");
	fs.mkdirSync(jsonDir, { recursive: true });
	const v8 = (first: number, second = 0): number[] => [first, second, 0, 0, 0, 0, 0, 0];
	const v16 = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
	writeRawArtifact(path.join(jsonDir, "index.host-a.sqlite"), [
		{ filePath: "rounds/a.json:prompt", label: "prompt", model: "model-a", vector: v8(1) },
		{ filePath: "rounds/a.json:response", label: "response", model: "model-a", vector: v8(0.9, 0.1) },
		{ filePath: "rounds/b.json:prompt", label: "prompt", model: "model-a", vector: v8(0, 1) },
		{ filePath: "rounds/c.json:prompt", label: "prompt", model: "model-a", vector: v8(0.8, 0.2) },
		{ filePath: "rounds/fallback.json:prompt", label: "prompt", model: "", vector: v8(0.7, 0.3) },
		{ filePath: "rounds/odd.json:prompt", label: "prompt", model: "model-a", vector: [1, 0, 0] },
		{ filePath: "rounds/b16.json:prompt", label: "prompt", model: "model-b", vector: v16 },
	]);
	writeRawArtifact(path.join(jsonDir, "index.host-b.sqlite"), [
		{ filePath: "rounds/a.json:prompt", label: "foreign", model: "model-a", vector: v8(1) },
		{ filePath: "rounds/d.json:prompt", label: "prompt", model: "model-a", vector: v8(0.6, 0.4) },
	]);
	return {
		root,
		jsonDir,
		queries: new Map<string, number[]>([
			["model-a", v8(1)],
			["model-b", v16],
		]),
	};
}

describe("sqlite vector benchmark backup foundation", () => {
	// claim: issue-178-SC-1/1/a-verified-backup-isolates-every-write
	// claim text: A verified backup isolates every write
	// scenario: Given a disposable source database with committed WAL content, when the harness creates a fresh backup through the SQLite backup API, then the copy passes an integrity check and has recorded row and round counts; the source DB, WAL, SHM, and journal hashes are identical before opening and after final close; and the report identifies only derivative paths as write targets.
	it("creates a verified backup with counts, hashes, and derivative-only write targets (SC-1)", async () => {
		const fixture = makeWalFixture();
		const stdout: string[] = [];
		const stderr: string[] = [];
		const exitCode = await runSqliteVectorBenchmark({
			args: ["--source", fixture.sourcePath, "--output", fixture.outputDir],
			stdout: { log: (line: string) => stdout.push(line) },
			stderr: { error: (line: string) => stderr.push(line) },
		});

		expect(exitCode).toBe(0);
		expect(stderr).toEqual([]);
		const evidence = JSON.parse(stdout.join("\n"));
		expect(evidence.integrityCheck).toBe("ok");
		expect(evidence.rowCount).toBe(3);
		expect(evidence.roundCount).toBe(2);
		expect(evidence.sourceHashes.beforeOpen).toEqual(evidence.sourceHashes.afterClose);
		expect(evidence.sourceHashes.beforeOpen[`${fixture.sourcePath}-wal`]).not.toBeNull();
		expect(evidence.sourceHashes.beforeOpen[`${fixture.sourcePath}-shm`]).not.toBeNull();
		expect(evidence.sourceHashes.beforeOpen[`${fixture.sourcePath}-journal`]).toBeNull();
		expect(evidence.writeTargets).toEqual([
			path.resolve(fixture.outputDir),
			path.join(path.resolve(fixture.outputDir), SQLITE_BACKUP_FILENAME),
		]);
		for (const target of evidence.writeTargets) {
			expect(
				target === path.resolve(fixture.outputDir) ||
					target.startsWith(`${path.resolve(fixture.outputDir)}${path.sep}`),
			).toBe(true);
		}

		const copy = new DatabaseSync(evidence.backup, { readOnly: true });
		try {
			const integrity = copy.prepare("PRAGMA integrity_check").get() as { integrity_check: unknown };
			const count = copy.prepare("SELECT COUNT(*) AS count FROM index_rows").get() as { count: number | bigint };
			expect(String(integrity.integrity_check)).toBe("ok");
			expect(Number(count.count)).toBe(3);
		} finally {
			copy.close();
		}
	});

	// claim: issue-178-EXT-1/1/unsafe-isolation-evidence-stops-the-run
	// claim text: Unsafe isolation evidence stops the run
	// scenario: Given an existing destination, an unsafe source destination relationship, or a changed source hash, when the harness starts or finishes the backup, then the run is refused or marked inconclusive and no variant benchmark is presented as valid.
	it("refuses existing and overlapping destinations before backup (EXT-1)", async () => {
		const existing = makeWalFixture();
		fs.mkdirSync(existing.outputDir);
		await expect(createVerifiedBackup(existing.sourcePath, existing.outputDir)).rejects.toThrow(
			/Destination already exists/,
		);
		expect(fs.existsSync(path.join(existing.outputDir, SQLITE_BACKUP_FILENAME))).toBe(false);

		const overlap = makeWalFixture();
		const nestedOutput = path.join(overlap.sourceDir, "derivative");
		await expect(createVerifiedBackup(overlap.sourcePath, nestedOutput)).rejects.toThrow(
			/Unsafe source\/destination overlap/,
		);
		expect(fs.existsSync(nestedOutput)).toBe(false);
	});

	// claim: issue-178-EXT-1/1/unsafe-isolation-evidence-stops-the-run
	// claim text: Unsafe isolation evidence stops the run
	// scenario: A source DB or sidecar hash changes while the backup is in progress, so the run must be marked inconclusive rather than returning valid evidence.
	it("rejects changed source and sidecar evidence (EXT-1)", async () => {
		const fixture = makeWalFixture();
		await expect(
			createVerifiedBackup(fixture.sourcePath, fixture.outputDir, {
				beforeBackup: (sourcePath) => {
					const writer = new DatabaseSync(sourcePath);
					try {
						writer
							.prepare("INSERT INTO index_rows (file_path, label, model, vector) VALUES (?, ?, ?, ?)")
							.run("rounds/changed.json:prompt", "prompt", "model-a", "[1,0]");
					} finally {
						writer.close();
					}
				},
			}),
		).rejects.toThrow(/Source hash changed during backup/);
	});

	// claim: issue-178-SC-2/1/the-baseline-exercises-production-round-retrieval
	// claim text: The baseline exercises production round retrieval
	// scenario: Given a verified derivative containing multiple models, dimensions, labels, and duplicate merge keys, when the baseline returns rounds for fixed cached query vectors, then the observed path is the public production round-level query surface and model filtering, dimension guards, merge-key dedupe, best-row round grouping, and top-k outcomes are recorded.
	it("selects deterministic cached queries and uses the public production JSON round baseline (SC-2)", async () => {
		const fixture = await makeVariantFixture();
		const artifactOpts = { hostname: "host-a", fallbackModel: "model-a" };
		const first = selectCachedQueries(fixture.jsonDir, artifactOpts);
		const second = selectCachedQueries(fixture.jsonDir, artifactOpts);
		expect([...first.queries]).toEqual([...second.queries]);
		expect(first.identities).toEqual(second.identities);
		expect(first.queries.get("model-a")).toEqual([0, 1]);
		expect(first.queries.get("model-b")).toEqual([1, 0, 0]);

		const report = compareDerivativeVariants(fixture.jsonDir, path.join(fixture.root, "blob-baseline"), {
			...artifactOpts,
			limit: 6,
			queries: fixture.queries,
		});
		const directBaseline = queryIndexSqliteRounds(fixture.jsonDir, fixture.queries, {
			...artifactOpts,
			limit: 6,
		});
		expect(report.baseline).toEqual(directBaseline);
		expect(report.baseline.map((row) => row.roundFile)).toEqual([
			"rounds/d.json",
			"rounds/e.json",
			"rounds/f.json",
			"rounds/b.json",
			"rounds/a.json",
			"rounds/g.json",
		]);
		expect(report.baseline.find((row) => row.roundFile === "rounds/a.json")?.label).toBe(":prompt");
		expect(report.baseline.some((row) => row.roundFile === "rounds/c.json")).toBe(false);
		expect(report.baseline.some((row) => row.roundFile === "rounds/e.json")).toBe(true);
	});

	// claim: issue-178-SC-3/1/exact-blob-knn-preserves-baseline-outcomes
	// claim text: Exact BLOB KNN preserves baseline outcomes
	// scenario: Given the same verified derivative and cached queries used by the baseline, when exact BLOB KNN returns rounds with a byte-length dimension guard, then returned round IDs match the baseline, scores match within the recorded float32 tolerance, and filtering, dedupe, grouping, and top-k outcomes match the baseline.
	it("matches exact BLOB KNN IDs, scores, grouping, scope, and top-k (SC-3)", async () => {
		const fixture = await makeVariantFixture();
		const artifactOpts = { hostname: "host-a", fallbackModel: "model-a" };
		const blobDir = path.join(fixture.root, "blob-exact");
		const report = compareDerivativeVariants(fixture.jsonDir, blobDir, {
			...artifactOpts,
			limit: 6,
			queries: fixture.queries,
		});
		expect(report.comparison.equivalent).toBe(true);
		expect(report.comparison.tolerance).toBe(FLOAT32_SCORE_TOLERANCE);
		expect(report.comparison.baselineRoundIds).toEqual(report.comparison.exactBlobRoundIds);
		for (const score of report.comparison.scores) {
			expect(score.absoluteDelta).not.toBeNull();
			if (score.absoluteDelta !== null) {
				expect(score.absoluteDelta).toBeLessThanOrEqual(FLOAT32_SCORE_TOLERANCE);
			}
		}
		expect(report.exactBlob.map((row) => row.roundFile)).toEqual(report.baseline.map((row) => row.roundFile));
		for (let index = 0; index < report.baseline.length; index += 1) {
			expect(report.exactBlob[index]?.entry).toEqual(report.baseline[index]?.entry);
			expect(report.exactBlob[index]?.label).toBe(report.baseline[index]?.label);
		}
		expect(report.build.map((item) => item.rowCount)).toEqual([7, 3]);
		for (const item of report.build) {
			expect(item.buildTimeMs).toBeGreaterThanOrEqual(0);
			expect(item.dbBytes).toBeGreaterThan(0);
		}

		const blob = new DatabaseSync(path.join(blobDir, "index.host-a.sqlite"), { readOnly: true });
		try {
			const rows = blob.prepare("SELECT vector, length(vector_blob) AS bytes FROM index_rows").all() as Array<{
				vector: string;
				bytes: number;
			}>;
			for (const row of rows) expect(Number(row.bytes)).toBe((JSON.parse(row.vector) as number[]).length * 4);
		} finally {
			blob.close();
		}

		const scopeOpts = { ...artifactOpts, limit: 10, scopeRoundFiles: new Set(["rounds/f.json"]) };
		const scopeBaseline = queryIndexSqliteRounds(fixture.jsonDir, fixture.queries, scopeOpts);
		const scopeExact = queryExactBlobRounds(blobDir, fixture.queries, scopeOpts);
		expect(assertEquivalentRoundResults(scopeBaseline, scopeExact).baselineRoundIds).toEqual(["rounds/f.json"]);

		const topOpts = { ...artifactOpts, limit: 3 };
		const topBaseline = queryIndexSqliteRounds(fixture.jsonDir, fixture.queries, topOpts);
		const topExact = queryExactBlobRounds(blobDir, fixture.queries, topOpts);
		expect(assertEquivalentRoundResults(topBaseline, topExact).baselineRoundIds).toEqual([
			"rounds/d.json",
			"rounds/e.json",
			"rounds/f.json",
		]);

		// A missing round is a named semantic-divergence failure, not a passing comparison.
		expect(() => assertEquivalentRoundResults(report.baseline, report.exactBlob.slice(1))).toThrow(
			/Variant semantic divergence/,
		);
	});

	// claim: issue-178-SC-4/1/ann-evidence-proves-approximate-retrieval-and-measures-divergence
	// claim text: ANN evidence proves approximate retrieval and measures divergence
	// scenario: Given a derivative with a durable mapping to source row keys, when the ANN variant returns rounds, then query-plan or statistics evidence distinguishes ANN from a full scan and recall at k and ranking divergence against the baseline are reported.
	it("builds mapped DiskANN partitions and reports proof, recall, and ranking divergence (SC-4)", () => {
		const fixture = makeDiskAnnFixture();
		const outputDir = path.join(fixture.root, "diskann");
		const report = compareDiskAnnVariant(fixture.jsonDir, outputDir, {
			hostname: "host-a",
			fallbackModel: "model-a",
			limit: 4,
			queries: fixture.queries,
			settings: { quantizer: "binary", nNeighbors: 8, searchListSize: 16 },
		});

		expect(report.blockers).toEqual([]);
		expect(report.build.map((item) => item.rowCount)).toEqual([7, 2]);
		const partitions = report.build.flatMap((item) => item.partitions);
		expect(partitions).toHaveLength(4);
		expect(partitions.find((item) => item.dimension === 3)?.settings.quantizer).toBe("int8");
		for (const partition of partitions) {
			expect(partition.requestedSettings).toEqual({ quantizer: "binary", nNeighbors: 8, searchListSize: 16 });
			expect(partition.settings.nNeighbors).toBe(8);
			expect(partition.settings.searchListSize).toBe(16);
		}
		expect(report.queryEvidence.length).toBeGreaterThan(0);
		expect(report.ann.length).toBeGreaterThan(0);
		for (const evidence of report.queryEvidence) {
			expect(evidence.proof.queryPlan.length).toBeGreaterThan(0);
			expect(evidence.proof.shadow.some((row) => row.table === `${evidence.proof.table}_diskann_nodes00`)).toBe(
				true,
			);
			expect(evidence.proof.state.some((row) => row.key === "diskann_medoid_00")).toBe(true);
			expect(evidence.mappedSourceRowIds).toHaveLength(evidence.returnedRowIds.length);
		}
		const firstProof = report.queryEvidence[0]?.proof;
		if (firstProof === undefined) throw new Error("Missing DiskANN proof evidence");
		expect(() => validateDiskAnnProof({ ...firstProof, queryPlan: [], shadow: [], state: [] })).toThrow(
			/missing query-plan\/statistics evidence/,
		);

		const missing = compareDiskAnnResults(report.baseline, report.baseline.slice(1), 4);
		expect(missing.recallAtK).toBeLessThan(1);
		expect(missing.rankingDivergence).toBeGreaterThan(0);
		expect(report.comparison.recallAtK).toBeGreaterThanOrEqual(0);
		expect(report.comparison.recallAtK).toBeLessThanOrEqual(1);
		expect(report.comparison.rankingDivergence).toBeGreaterThanOrEqual(0);
		expect(report.comparison.rankingDivergence).toBeLessThanOrEqual(1);

		const db = new DatabaseSync(path.join(outputDir, "index.host-a.sqlite"), { readOnly: true });
		openDatabases.push(db);
		const mappings = db
			.prepare("SELECT source_rowid, file_path, model FROM diskann_map ORDER BY source_rowid")
			.all() as Array<{ source_rowid: number; file_path: string; model: string }>;
		expect(mappings).toHaveLength(7);
		expect(mappings[0]).toMatchObject({ source_rowid: 1, file_path: "rounds/a.json:prompt", model: "model-a" });
		const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ann_0'").get() as { sql: string };
		expect(schema.sql).not.toMatch(/metadata|partition key/i);
	});

	// claim: issue-178-EXT-2/1/unavailable-or-unproven-ann-is-reported-as-a-blocker
	// claim text: Unavailable or unproven ANN is reported as a blocker
	// scenario: Given ANN creation, querying, or proof of use fails, when the harness finishes the ANN variant, then the report records the blocker and its evidence and no exact KNN result is labeled as ANN.
	it("records odd-dimension blockers with settings and rejects unindexed vec0 proof (EXT-2)", async () => {
		const fixture = await makeVariantFixture();
		const report = compareDiskAnnVariant(fixture.jsonDir, path.join(fixture.root, "diskann-blocked"), {
			hostname: "host-a",
			fallbackModel: "model-a",
			limit: 6,
			queries: fixture.queries,
			settings: { quantizer: "binary", nNeighbors: 8, searchListSize: 16 },
			fallbackToInt8: false,
		});
		expect(report.blockers.length).toBeGreaterThan(0);
		expect(report.blockers.every((blocker) => blocker.phase === "create")).toBe(true);
		expect(report.blockers.some((blocker) => blocker.error.includes("divisible by 8"))).toBe(true);
		for (const blocker of report.blockers) {
			expect(blocker.requestedSettings).toEqual({ quantizer: "binary", nNeighbors: 8, searchListSize: 16 });
			expect(blocker.actualSettings).toEqual(blocker.requestedSettings);
		}
		expect(report.ann).toEqual([]);
		expect(report.queryEvidence).toEqual([]);
		expect(report.comparison.recallAtK).toBe(0);

		const db = new DatabaseSync(":memory:", { allowExtension: true });
		openDatabases.push(db);
		load(db);
		db.exec("CREATE VIRTUAL TABLE flat USING vec0(id integer primary key, emb float[8] distance_metric=cosine)");
		const queryVector = [1, 0, 0, 0, 0, 0, 0, 0];
		db.prepare("INSERT INTO flat(id, emb) VALUES (?, vec_f32(?))").run(1n, JSON.stringify(queryVector));
		const proof = captureDiskAnnProof(db, "flat", "SELECT id, distance FROM flat WHERE emb MATCH ? AND k=1", [
			JSON.stringify(queryVector),
		]);
		expect(proof.queryPlan.length).toBeGreaterThan(0);
		expect(() => validateDiskAnnProof(proof)).toThrow(/not a DiskANN-indexed vec0 table/);
	});

	it("requires explicit source and output arguments", async () => {
		const stderr: string[] = [];
		const exitCode = await runSqliteVectorBenchmark({
			args: [],
			stdout: { log: () => undefined },
			stderr: { error: (line: string) => stderr.push(line) },
		});
		expect(exitCode).toBe(1);
		expect(stderr.join("\n")).toContain("Usage: sqlite-vector-benchmark.ts --source");
	});
});

async function makeControlledReportFixture() {
	const root = tmpDir();
	const sourceDir = path.join(root, "source");
	const output = path.join(root, "derivative");
	fs.mkdirSync(sourceDir, { recursive: true });
	fs.mkdirSync(output, { recursive: true });
	const sourcePath = path.join(sourceDir, "index.host-fixture.sqlite");
	fs.writeFileSync(sourcePath, "fixture");
	const sourceHashes = {
		[sourcePath]: "source-hash",
		[`${sourcePath}-wal`]: null,
		[`${sourcePath}-shm`]: null,
		[`${sourcePath}-journal`]: null,
	};
	const backup = path.join(output, "backup.sqlite");
	const safety: VerifiedBackupEvidence = {
		source: sourcePath,
		outputDirectory: output,
		backup,
		writeTargets: [output, backup],
		sourceHashes: { beforeOpen: sourceHashes, afterClose: { ...sourceHashes } },
		integrityCheck: "ok",
		rowCount: 3,
		roundCount: 2,
	};
	const identity = {
		effectiveModel: "model-a",
		storedModel: "model-a",
		filePath: "rounds/a.json:prompt",
		label: "prompt",
		artifact: "index.host-fixture.sqlite",
		rowId: 1,
		vector: [1, 0, 0, 0, 0, 0, 0, 0],
	};
	const manifest = manifestFromCachedQuerySelection({
		queries: new Map([["model-a", identity.vector]]),
		identities: [identity],
	});
	const annEvidence: DiskAnnQueryEvidence = {
		artifact: identity.artifact,
		partition: "partition-a",
		model: "model-a",
		dimension: 8,
		requestedSettings: { quantizer: "binary", nNeighbors: 8, searchListSize: 16 },
		settings: { quantizer: "binary", nNeighbors: 8, searchListSize: 16 },
		proof: {
			table: "ann_0",
			schemaSql:
				"CREATE VIRTUAL TABLE ann_0 USING vec0(id integer primary key, emb float[8], INDEXED BY diskann (ann_0))",
			queryPlan: [{ detail: "SCAN ann_0 VIRTUAL TABLE INDEX 2:" }],
			shadow: [{ table: "ann_0_diskann_nodes00", rowCount: 1 }],
			state: [{ key: "diskann_medoid_00", value: 0 }],
		},
		returnedRowIds: [1],
		mappedSourceRowIds: [1],
	};
	const measurement = await executeControlledMeasurement(manifest, {
		topK: 2,
		warmups: 1,
		repetitions: 2,
		variantRoundsDirs: { json: output, "exact-blob": output, diskann: output },
		runChild: (request) => ({
			wallMs:
				request.variant === "json"
					? 10 + request.run.repetition
					: request.variant === "exact-blob"
						? 20 + request.run.repetition
						: 30 + request.run.repetition,
			cpuUserMs: 2,
			cpuSystemMs: 1,
			peakRssBytes: 1000 + request.run.repetition,
			processId: 1000 + request.run.order,
			rounds: [],
			evidence: request.variant === "diskann" ? [annEvidence] : [],
			correctness: true,
			recallAtK: request.variant === "diskann" ? 0.5 : 1,
			rankingDivergence: request.variant === "diskann" ? 0.25 : 0,
		}),
	});
	const report = createBenchmarkReport({
		corpus: {
			sha256: "corpus-fixture-hash",
			rowCount: 3,
			distinctRounds: 2,
			models: ["model-a"],
			dimensions: [8],
			artifacts: [identity.artifact],
		},
		safety,
		manifest,
		measurement,
		builds: {
			json: { buildTimeMs: 5, dbBytes: 100, rowCount: 3 },
			"exact-blob": { buildTimeMs: 6, dbBytes: 200, rowCount: 3 },
			diskann: { buildTimeMs: 7, dbBytes: 300, rowCount: 3 },
		},
	});
	validateBenchmarkReport(report);
	return { report, root, output, sourcePath, measurement };
}

function cloneControlledReport(report: RawBenchmarkReport): RawBenchmarkReport {
	return JSON.parse(JSON.stringify(report)) as RawBenchmarkReport;
}

describe("controlled sqlite vector measurement and reports", () => {
	// claim: issue-178-SC-5/1/measurements-use-one-controlled-method
	// claim text: Measurements use one controlled method
	// scenario: Given one verified backup and a fixed representative cached query set, when variants are measured with warm-up and repeated fresh processes in alternating order, then every variant uses the same top-k and excludes embedding API and network time, and wall-time p50, p95, and p99, user plus system CPU ms per query, and peak RSS are reported, and index-build time and resulting DB size are reported.
	it("uses fresh alternating identities and aggregates wall, CPU, and RSS metrics (SC-5)", async () => {
		const fixture = await makeControlledReportFixture();
		const measured = fixture.measurement.samples.filter((sample) => sample.run.phase === "measured");
		expect(measured).toHaveLength(6);
		expect(fixture.measurement.samples).toHaveLength(9);
		expect(new Set(fixture.measurement.samples.map((sample) => sample.run.runId)).size).toBe(9);
		expect(fixture.measurement.samples.every((sample) => sample.run.freshProcess)).toBe(true);
		expect(fixture.measurement.samples.every((sample) => sample.run.topK === 2)).toBe(true);
		expect(() => assertAlternatingVariantSchedule(fixture.measurement.plan.runs)).not.toThrow();
		const json = fixture.report.variants.find((variant) => variant.variant === "json");
		if (json === undefined) throw new Error("Missing JSON aggregate");
		expect(json.wallMs).toEqual({ p50: 10, p95: 11, p99: 11 });
		expect(json.cpuMsPerQuery).toBe(6);
		expect(json.cpuMsPerRun).toBe(3);
		expect(json.peakRssBytes).toBe(1001);
		expect(json.buildTimeMs).toBe(5);
		expect(json.dbBytes).toBe(100);
		expect(percentile([40, 10, 30, 20], 0.5)).toBe(20);
		expect(percentile([40, 10, 30, 20], 0.95)).toBe(40);
	});

	// claim: issue-178-DATA-1/1/the-report-contains-all-decision-inputs
	// claim text: The report contains all decision inputs
	// scenario: Given completed or blocked variant runs, when the report is validated, then it records actual rows, distinct rounds, models, dimensions, query identities, run counts, and variant order, and it records correctness or recall, safety evidence, build cost, DB size, latency, CPU, and memory for every applicable variant.
	it("publishes complete raw and sanitized reports atomically and validates them (DATA-1)", async () => {
		const fixture = await makeControlledReportFixture();
		const events: string[] = [];
		const fsImpl: BenchmarkReportFs = {
			mkdirSync: fs.mkdirSync,
			writeFileSync: (target, data) => {
				events.push(`write:${target}`);
				fs.writeFileSync(target, data);
			},
			renameSync: (from, to) => {
				events.push(`rename:${from}->${to}`);
				fs.renameSync(from, to);
			},
		};
		const paths = writeBenchmarkReports(fixture.report, fixture.output, fsImpl);
		expect(events.filter((event) => event.startsWith("write:"))).toHaveLength(4);
		expect(events.filter((event) => event.startsWith("rename:"))).toHaveLength(4);
		expect(events.filter((event) => event.startsWith("write:")).every((event) => event.includes(".tmp."))).toBe(true);
		expect(fs.readdirSync(fixture.output).filter((name) => name.includes(".tmp."))).toEqual([]);
		const before = fs.readFileSync(paths.rawJson, "utf8");
		const failingFs: BenchmarkReportFs = {
			mkdirSync: fs.mkdirSync,
			writeFileSync: () => {
				throw new Error("injected write failure");
			},
			renameSync: fs.renameSync,
		};
		expect(() => writeBenchmarkReports(fixture.report, fixture.output, failingFs)).toThrow("injected write failure");
		expect(fs.readFileSync(paths.rawJson, "utf8")).toBe(before);
		const raw = JSON.parse(fs.readFileSync(paths.rawJson, "utf8")) as unknown;
		const sanitized = JSON.parse(fs.readFileSync(paths.sanitizedJson, "utf8")) as unknown;
		expect(() => validateBenchmarkReport(raw)).not.toThrow();
		expect(() => validateBenchmarkReport(sanitized)).not.toThrow();
		const serialized = JSON.stringify(sanitized);
		expect(serialized).not.toContain(fixture.sourcePath);
		expect(serialized).not.toContain("rounds/a.json");
		expect(serialized).not.toContain("queryEvidence");
		expect(serialized).not.toContain('"vector":');
		const stdout: string[] = [];
		const exitCode = await runSqliteVectorBenchmark({
			args: ["--check-report", paths.rawJson],
			stdout: { log: (line: string) => stdout.push(line) },
			stderr: { error: () => undefined },
		});
		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout.join("\n"))).toMatchObject({ valid: true, kind: "raw" });
	});

	// claim: issue-178-SC-6/1/the-recommendation-follows-the-measured-trade-offs
	// claim text: The recommendation follows the measured trade-offs
	// scenario: Given a validated results report, when the maintainer reviews the aggregate comparison, then the report states keep-current, adopt-BLOB-KNN, pursue-ANN, or follow-up-spike, and the recommendation cites the measured trade-offs and any unverified limitation.
	it("requires evidence-backed recommendations and rejects incomplete or unsafe reports (SC-6 and falsifiers)", async () => {
		const fixture = await makeControlledReportFixture();
		const unsupported = cloneControlledReport(fixture.report);
		unsupported.recommendation.choice = "pursue-ANN";
		expect(() => validateBenchmarkReport(unsupported)).toThrow(/pursue-ANN recommendation is not supported/);
		expect(() =>
			assertAlternatingVariantSchedule([{ variant: "json" }, { variant: "json" }, { variant: "exact-blob" }]),
		).toThrow(/consecutive json/);

		const missingHashes = cloneControlledReport(fixture.report);
		delete (missingHashes.safety as unknown as Record<string, unknown>).sourceHashes;
		const missingAnn = cloneControlledReport(fixture.report);
		const ann = missingAnn.variants.find((variant) => variant.variant === "diskann");
		if (ann === undefined) throw new Error("Missing ANN variant");
		delete (ann as unknown as Record<string, unknown>).queryEvidence;
		const missingRecall = cloneControlledReport(fixture.report);
		const json = missingRecall.variants.find((variant) => variant.variant === "json");
		if (json === undefined) throw new Error("Missing JSON variant");
		(json as unknown as Record<string, unknown>).recallAtK = null;
		const missingMetric = cloneControlledReport(fixture.report);
		const jsonForMetric = missingMetric.variants.find((variant) => variant.variant === "json");
		if (jsonForMetric === undefined) throw new Error("Missing JSON variant");
		delete (jsonForMetric.wallMs as unknown as Record<string, unknown>).p95;
		const changedHashes = cloneControlledReport(fixture.report);
		changedHashes.safety.sourceHashes.afterClose = {
			...changedHashes.safety.sourceHashes.beforeOpen,
			[fixture.sourcePath]: "changed",
		};
		const unsafeSanitized = sanitizeBenchmarkReport(fixture.report) as unknown as Record<string, unknown>;
		unsafeSanitized.samples = [];
		const cases: Array<{ name: string; value: unknown; expected: string }> = [
			{ name: "missing-hashes", value: missingHashes, expected: "source hashes are missing" },
			{ name: "missing-ann", value: missingAnn, expected: "raw ANN proof evidence is missing" },
			{ name: "missing-recall", value: missingRecall, expected: "variant recall/divergence is missing: json" },
			{ name: "missing-metric", value: missingMetric, expected: "required variant metrics are missing: json" },
			{ name: "changed-hashes", value: changedHashes, expected: "source hashes changed" },
			{
				name: "unsafe-sanitized",
				value: unsafeSanitized,
				expected: "sanitized report contains private field: samples",
			},
		];
		for (const testCase of cases) {
			const reportPath = path.join(fixture.root, `${testCase.name}.json`);
			fs.writeFileSync(reportPath, JSON.stringify(testCase.value));
			const stderr: string[] = [];
			const exitCode = await runSqliteVectorBenchmark({
				args: ["--check-report", reportPath],
				stdout: { log: () => undefined },
				stderr: { error: (line: string) => stderr.push(line) },
			});
			expect(exitCode).toBe(1);
			expect(stderr.join("\n")).toContain(testCase.expected);
		}
	});

	// claim: issue-178-SC-5/1/measurements-use-one-controlled-method
	// claim text: Measurements use one controlled method
	// scenario: Given one verified backup and a fixed representative cached query set, when variants are measured with warm-up and repeated fresh processes in alternating order, then every variant uses the same top-k and excludes embedding API and network time, and wall-time p50, p95, and p99, user plus system CPU ms per query, and peak RSS are reported, and index-build time and resulting DB size are reported.
	it("derives every variant from one verified backup with a fake runner", async () => {
		const root = tmpDir();
		const sourceDir = path.join(root, "source");
		fs.mkdirSync(sourceDir, { recursive: true });
		const sourcePath = path.join(sourceDir, "index.host-a.sqlite");
		const v8 = (first: number, second = 0): number[] => [first, second, 0, 0, 0, 0, 0, 0];
		writeRawArtifact(sourcePath, [
			{ filePath: "rounds/a.json:prompt", label: "prompt", model: "model-a", vector: v8(1) },
			{ filePath: "rounds/b.json:prompt", label: "prompt", model: "model-a", vector: v8(0, 1) },
			{ filePath: "rounds/c.json:prompt", label: "prompt", model: "model-b", vector: v8(1) },
		]);
		const output = path.join(root, "run");
		const result = await runControlledBenchmarkDriver({
			source: sourcePath,
			output,
			topK: 2,
			warmups: 1,
			repetitions: 2,
			hostname: "host-a",
			fallbackModel: "model-a",
			diskAnnSettings: { quantizer: "binary", nNeighbors: 8, searchListSize: 16 },
			runChild: (request) => ({
				...executeChildQuery(request),
				wallMs: request.variant === "json" ? 10 : request.variant === "exact-blob" ? 20 : 30,
				cpuUserMs: 2,
				cpuSystemMs: 1,
				peakRssBytes: 2048,
			}),
		});
		expect(result.report.run.topK).toBe(2);
		expect(result.report.manifest.queries).toHaveLength(2);
		expect(result.report.samples).toHaveLength(18);
		expect(result.report.samples.every((sample) => sample.run.manifestSha256 === result.report.manifest.sha256)).toBe(
			true,
		);
		expect(result.report.samples.every((sample) => sample.run.topK === 2)).toBe(true);
		expect(result.report.variants.every((variant) => variant.measuredRunCount === 4)).toBe(true);
		expect(result.report.safety.sourceHashes.beforeOpen).toEqual(result.report.safety.sourceHashes.afterClose);
		expect(() => validateBenchmarkReport(result.report)).not.toThrow();
		expect(() =>
			validateBenchmarkReport(JSON.parse(fs.readFileSync(result.paths.sanitizedJson, "utf8"))),
		).not.toThrow();
	});
});
