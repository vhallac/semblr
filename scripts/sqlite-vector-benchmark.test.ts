import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { afterEach, describe, expect, it } from "vitest";
import { queryIndexSqliteRounds } from "../lib/index-sqlite-query.ts";
import {
	assertEquivalentRoundResults,
	captureDiskAnnProof,
	compareDerivativeVariants,
	compareDiskAnnResults,
	compareDiskAnnVariant,
	createVerifiedBackup,
	FLOAT32_SCORE_TOLERANCE,
	queryExactBlobRounds,
	runSqliteVectorBenchmark,
	SQLITE_BACKUP_FILENAME,
	selectCachedQueries,
	validateDiskAnnProof,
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
