import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readForeignBacklog, recordForeignBacklog } from "../lib/foreign-backlog.ts";
import { expandIndexSqliteArtifact } from "../lib/index-sqlite-migrate.ts";
import { encodeVectorBlob } from "../lib/index-sqlite-vector.ts";
import { appendIndexRowsToSqlite, readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import type { SemblrConfig } from "../lib/semblr-config.ts";
import {
	type CutoverHostAttestation,
	type MigrationReport,
	type RunMigrateOptions,
	readArtifactSnapshot,
	runCutoverPreflight,
	runMigrate,
	scriptSnapshotFingerprint,
	verifyMigration,
} from "./migrate.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-migrate-test-"));
	dirs.push(dir);
	return dir;
}

function testConfig(root: string): SemblrConfig {
	const agentDir = path.join(root, "agent");
	return {
		agentDir,
		embeddingProvider: "openrouter",
		embeddingModel: "openai/text-embedding-3-small",
		embeddingMaxTokens: 8000,
		roundsDir: path.join(agentDir, "semblr", "rounds"),
		hostId: "host-a",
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

function ownPath(config: SemblrConfig): string {
	return path.join(config.roundsDir, `index.${config.hostId}.sqlite`);
}

function foreignPath(config: SemblrConfig): string {
	return path.join(config.roundsDir, "index.host-b.sqlite");
}

function createOwnArtifact(config: SemblrConfig): void {
	appendIndexRowsToSqlite(
		config.roundsDir,
		[
			{ filePath: "round-a.json:prompt", vector: [1, 0], model: "m" },
			{ filePath: "round-empty.json:response", vector: [], model: "m" },
		],
		{ hostname: config.hostId },
	);
}

function createForeignArtifact(config: SemblrConfig): void {
	appendIndexRowsToSqlite(config.roundsDir, [{ filePath: "foreign.json:prompt", vector: [0, 1], model: "m" }], {
		hostname: "host-b",
	});
}

function cutoverAttestation(hostId: string, overrides: Partial<CutoverHostAttestation> = {}): CutoverHostAttestation {
	return {
		hostId,
		version: "181",
		preExpandWriter: false,
		derivativeVerified: true,
		dualWriterAttested: true,
		...overrides,
	};
}

function invokePreflight(config: SemblrConfig, attestations: readonly CutoverHostAttestation[]) {
	const stdout: string[] = [];
	const report = runCutoverPreflight({
		config,
		attestations,
		stdout: { log: (line: string) => stdout.push(line) },
	});
	return { report, stdout };
}

function seedMigrationBacklog(config: SemblrConfig): void {
	recordForeignBacklog(config.roundsDir, "migrate", [
		{ shard: path.basename(ownPath(config)), rows: 2, roundFiles: ["round-a.json"] },
		{ shard: "index.host-c.sqlite", rows: 3, roundFiles: ["unrelated.json"] },
	]);
	recordForeignBacklog(config.roundsDir, "other-script", [{ shard: "index.host-d.sqlite", rows: 4, roundFiles: [] }]);
}

function expectMigrationBacklogPreserved(config: SemblrConfig): void {
	expect(readForeignBacklog(config.roundsDir)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ script: "migrate", shard: path.basename(ownPath(config)) }),
			expect.objectContaining({ script: "migrate", shard: "index.host-c.sqlite" }),
			expect.objectContaining({ script: "other-script", shard: "index.host-d.sqlite" }),
		]),
	);
}

async function invoke(
	config: SemblrConfig,
	args: string[] = [],
	extra: Partial<RunMigrateOptions> = {},
): Promise<{ code: number; report: MigrationReport; stdout: string[]; stderr: string[] }> {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const code = await runMigrate({
		config,
		args,
		...extra,
		stdout: { log: (line: string) => stdout.push(line) },
		stderr: {
			error: (line: string) => stderr.push(line),
			warn: (line: string) => stderr.push(line),
		},
	});
	const report = JSON.parse(stdout.at(-1) ?? "null") as MigrationReport;
	return { code, report, stdout, stderr };
}

function blobColumn(artifactPath: string): Record<string, unknown> | undefined {
	const db = new DatabaseSync(artifactPath, { readOnly: true });
	try {
		return (db.prepare("PRAGMA table_info(index_rows)").all() as Record<string, unknown>[]).find(
			(column) => column.name === "vector_blob",
		);
	} finally {
		db.close();
	}
}

function rowSnapshot(artifactPath: string): { rows: Record<string, unknown>[]; rowids: Record<string, unknown>[] } {
	const db = new DatabaseSync(artifactPath, { readOnly: true });
	try {
		return {
			rows: db
				.prepare(
					"SELECT file_path, label, model, vector, embedding_input_hash FROM index_rows ORDER BY file_path, label, model",
				)
				.all() as Record<string, unknown>[],
			rowids: db.prepare("SELECT file_path, rowid FROM index_rows ORDER BY file_path, label, model").all() as Record<
				string,
				unknown
			>[],
		};
	} finally {
		db.close();
	}
}

function reverseRowidOrder(artifactPath: string): void {
	const db = new DatabaseSync(artifactPath);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const rows = db
				.prepare("SELECT file_path, label, model, vector, embedding_input_hash FROM index_rows ORDER BY rowid DESC")
				.all() as Array<{
				file_path: string;
				label: string;
				model: string;
				vector: string;
				embedding_input_hash: string | null;
			}>;
			db.exec("DELETE FROM index_rows");
			const insert = db.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			);
			for (const row of rows) {
				insert.run(row.file_path, row.label, row.model, row.vector, row.embedding_input_hash);
			}
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally {
		db.close();
	}
}

function passingVerification() {
	return {
		passed: true,
		retention: true,
		dimensions: true,
		metadata: true,
		emptyAndMalformed: true,
		retrieval: { checked: true, orderedIdsEqual: true, maxCosineDrift: 0 },
		errors: [],
	};
}

function seedImportMarker(artifactPath: string): void {
	const db = new DatabaseSync(artifactPath);
	try {
		db.exec(
			`CREATE TABLE IF NOT EXISTS import_marker (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				imported_at TEXT NOT NULL,
				legacy_name TEXT
			)`,
		);
		db.prepare("INSERT OR REPLACE INTO import_marker (id, imported_at, legacy_name) VALUES (1, ?, ?)").run(
			"2026-01-01T00:00:00Z",
			"index.csv.converted",
		);
	} finally {
		db.close();
	}
}

function mutateArtifact(artifactPath: string, mutation: "vector" | "marker", revision = 0): void {
	const db = new DatabaseSync(artifactPath);
	try {
		if (mutation === "vector") {
			const vector = revision === 0 ? "[9,9]" : `[${9 + revision},9]`;
			db.prepare("UPDATE index_rows SET vector = ? WHERE file_path = ?").run(vector, "round-a.json:prompt");
		} else {
			const importedAt = revision === 0 ? "tampered" : `tampered-${revision}`;
			db.prepare("UPDATE import_marker SET imported_at = ? WHERE id = 1").run(importedAt);
		}
	} finally {
		db.close();
	}
}

function failedVerification() {
	return {
		passed: false,
		retention: true,
		dimensions: true,
		metadata: true,
		emptyAndMalformed: true,
		retrieval: { checked: true, orderedIdsEqual: true, maxCosineDrift: 0 },
		errors: ["injected verification failure"],
	};
}

describe("Issue #182 cutover preflight", () => {
	// claim: issue-182-SC-1/1/reports-eligibility-only-when-every-gate-passes
	// claim text: preflight reports every host, writer, backfill, derivative, dual-writer, and foreign gate and grants eligibility only when all pass
	it("reports eligibility only when every host, writer, and backfill gate passes", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		const before = fs.readFileSync(source);

		const { report, stdout } = invokePreflight(config, [cutoverAttestation(config.hostId)]);

		expect(report.status).toBe("passed");
		expect(report.cutover).toBe("eligible");
		expect(report.formatSwitchBlocked).toBe(false);
		expect(report.applyAllowed).toBe(false);
		expect(report.liveApplyApproval).toBe("required");
		expect(report.gates.map((gate) => gate.gate)).toEqual([
			"hosts",
			"writers",
			"backfill",
			"derivative_verification",
			"dual_writers",
			"foreign",
		]);
		expect(report.gates.every((gate) => gate.passed)).toBe(true);
		expect(report.artifacts).toHaveLength(1);
		expect(report.artifacts[0]).toMatchObject({
			owner: config.hostId,
			complete: true,
			current: true,
			verified: true,
		});
		expect(fs.readFileSync(source)).toEqual(before);
		expect(JSON.parse(stdout.at(-1) ?? "null")).toEqual(report);
	});

	// claim: issue-182-EXT-2/E1b/preflight-reports-foreign-owner-and-count-without-writes
	// claim text: preflight leaves a foreign artifact byte-identical and reports its owner, row count, and advisory backlog without letting backlog failure block an otherwise safe report
	it("reports foreign owner and count while leaving bytes unchanged and backlog advisory", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		expandIndexSqliteArtifact(ownPath(config));
		expandIndexSqliteArtifact(foreignPath(config));
		fs.mkdirSync(path.join(config.roundsDir, "index.backlog.json"));
		const foreign = foreignPath(config);
		const before = fs.readFileSync(foreign);

		const { report } = invokePreflight(config, [cutoverAttestation("host-a"), cutoverAttestation("host-b")]);

		expect(report.status).toBe("passed");
		expect(report.foreign).toEqual([
			expect.objectContaining({ shard: "index.host-b.sqlite", owner: "host-b", rows: 1, unchanged: true }),
		]);
		expect(fs.readFileSync(foreign)).toEqual(before);
	});

	// claim: issue-182-EXT-1/E1a/unsafe-attestation-blocks-cutover
	// claim text: a missing, wrong-version, or pre-expansion-writer attestation blocks cutover and leaves the source unchanged
	it("blocks cutover for missing or unsafe host and writer attestations", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		const before = fs.readFileSync(source);

		const missing = invokePreflight(config, []).report;
		expect(missing.status).toBe("failed");
		expect(missing.cutover).toBe("blocked");
		expect(missing.formatSwitchBlocked).toBe(true);
		expect(missing.applyAllowed).toBe(false);
		expect(missing.gates.find((gate) => gate.gate === "hosts")?.passed).toBe(false);

		const writer = invokePreflight(config, [cutoverAttestation(config.hostId, { preExpandWriter: true })]).report;
		expect(writer.status).toBe("failed");
		expect(writer.gates.find((gate) => gate.gate === "writers")?.passed).toBe(false);
		expect(fs.readFileSync(source)).toEqual(before);
	});

	// claim: issue-182-EXT-6/E3a/preflight-blocks-missing-null-and-malformed-derived-values
	// claim text: NULL, missing, and malformed required derived values block preflight without fallback or source changes
	it("blocks NULL and malformed derived values without changing the source", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		const db = new DatabaseSync(source);
		try {
			db.prepare("UPDATE index_rows SET vector_blob = NULL WHERE file_path = ?").run("round-a.json:prompt");
		} finally {
			db.close();
		}
		const nullBefore = fs.readFileSync(source);

		const missing = invokePreflight(config, [cutoverAttestation(config.hostId)]).report;
		expect(missing.status).toBe("failed");
		expect(missing.artifacts[0]).toMatchObject({ complete: false, current: false, verified: false });
		expect(missing.gates.find((gate) => gate.gate === "backfill")?.passed).toBe(false);
		expect(missing.error).toContain("missing vector_blob");
		expect(fs.readFileSync(source)).toEqual(nullBefore);

		const malformedDb = new DatabaseSync(source);
		try {
			malformedDb
				.prepare("UPDATE index_rows SET vector_blob = ? WHERE file_path = ?")
				.run(new Uint8Array([0, 0, 0]), "round-a.json:prompt");
		} finally {
			malformedDb.close();
		}
		const malformedBefore = fs.readFileSync(source);
		const malformed = invokePreflight(config, [cutoverAttestation(config.hostId)]).report;
		expect(malformed.status).toBe("failed");
		expect(malformed.error).toContain("dimension mismatch");
		expect(fs.readFileSync(source)).toEqual(malformedBefore);
	});

	// claim: issue-182-EXT-7/E3a/preflight-blocks-stale-derived-values
	// claim text: a stale required derived value blocks preflight without fallback or partial conversion
	it("blocks stale derived values without changing the source", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		const db = new DatabaseSync(source);
		try {
			db.prepare("UPDATE index_rows SET vector_blob = ? WHERE file_path = ?").run(
				encodeVectorBlob([9, 9]),
				"round-a.json:prompt",
			);
		} finally {
			db.close();
		}
		const before = fs.readFileSync(source);

		const { report } = invokePreflight(config, [cutoverAttestation(config.hostId)]);

		expect(report.status).toBe("failed");
		expect(report.artifacts[0]).toMatchObject({ complete: true, current: false, verified: false });
		expect(report.error).toContain("stale derived vector");
		expect(fs.readFileSync(source)).toEqual(before);
	});

	// claim: issue-182-BR-4/BVR-1/verified-requires-derivative-checks-and-dual-writers
	// claim text: an artifact is verified only when its current backfill also has derivative-check and later dual-writer attestations
	it("requires derivative verification and dual-writer attestation for verified artifacts", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		expandIndexSqliteArtifact(ownPath(config));

		const noDerivative = invokePreflight(config, [
			cutoverAttestation(config.hostId, { derivativeVerified: false }),
		]).report;
		expect(noDerivative.gates.find((gate) => gate.gate === "derivative_verification")?.passed).toBe(false);
		expect(noDerivative.artifacts[0]?.verified).toBe(false);
		expect(noDerivative.gates.find((gate) => gate.gate === "backfill")?.passed).toBe(true);

		const noDualWriter = invokePreflight(config, [
			cutoverAttestation(config.hostId, { dualWriterAttested: false }),
		]).report;
		expect(noDualWriter.gates.find((gate) => gate.gate === "dual_writers")?.passed).toBe(false);
		expect(noDualWriter.artifacts[0]?.verified).toBe(false);
	});

	// claim: issue-182-EXT-1/E1a/production-entry-blocked-preflight-leaves-sources-and-backlog-untouched
	// claim text: the standing migration entry runs a blocked opt-in preflight before any source, derivative, or backlog write
	it("blocks the standing entry before backlog or derivative writes when preflight fails", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);
		const sourceBefore = fs.readFileSync(source);
		const backlogPath = path.join(config.roundsDir, "index.backlog.json");
		const backlogBefore = fs.readFileSync(backlogPath);

		const { code, report } = await invoke(config, ["--preflight"]);

		expect(code).toBe(1);
		expect(report.preflight?.status).toBe("failed");
		expect(report.applyAllowed).toBe(false);
		expect(report.derivativePath).toBeUndefined();
		expect(fs.readFileSync(source)).toEqual(sourceBefore);
		expect(fs.readFileSync(backlogPath)).toEqual(backlogBefore);
	});

	// claim: issue-182-BR-12/BVR-5/passed-preflight-never-authorizes-live-apply
	// claim text: a passed production-entry preflight remains offline evidence and cannot bypass separate live approval
	it("does not let a passed preflight authorize an unapproved live apply", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		const before = fs.readFileSync(source);
		const attestation = JSON.stringify(cutoverAttestation(config.hostId));

		const { code, report } = await invoke(config, ["--apply", "--preflight", "--attestation", attestation]);

		expect(code).toBe(1);
		expect(report.preflight?.status).toBe("passed");
		expect(report.preflight?.applyAllowed).toBe(false);
		expect(report.applyAllowed).toBe(false);
		expect(report.liveExpansion).toBeUndefined();
		expect(fs.readFileSync(source)).toEqual(before);
	});
});

describe("standing migration rehearsal and approval gate", () => {
	it("exposes one parameterized just migrate entry", () => {
		const justfile = fs.readFileSync(new URL("../justfile", import.meta.url), "utf8");
		expect(justfile).toMatch(/^migrate \*args:/m);
		expect(justfile).toContain("npx tsx scripts/migrate.ts {{args}}");
	});

	// claim: issue-182-SC-2/2/cutover-rehearsal-includes-committed-wal-rows
	// claim text: cutover rehearsal includes committed WAL rows on a derivative and leaves the source artifact and sidecars unchanged
	// claim: issue-181-SC-1/1/consistent-derivative-rehearsal
	// claim text: a standing migration rehearsal copies every committed source row, expands only the derivative, and reports retention and retrieval verification while leaving the source unchanged
	// scenario: an own artifact with committed WAL rows is rehearsed through just migrate
	it("rehearses a consistent derivative without changing the source", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		const writer = new DatabaseSync(source);
		try {
			writer.exec("PRAGMA journal_mode=WAL");
			writer
				.prepare(
					"INSERT INTO index_rows(file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
				)
				.run("round-wal.json:prompt", "prompt", "m", "[0,1]", "wal-hash");
			const sourceBefore = fs.readFileSync(source);
			const walBefore = fs.readFileSync(`${source}-wal`);

			const { code, report } = await invoke(config);

			expect(code).toBe(0);
			expect(report.status).toBe("passed");
			expect(report.verification).toMatchObject({
				passed: true,
				retention: true,
				dimensions: true,
				metadata: true,
				emptyAndMalformed: true,
				retrieval: { checked: true, orderedIdsEqual: true },
			});
			expect(report.derivativePath).toBeTruthy();
			const derivative = report.derivativePath as string;
			expect(fs.existsSync(derivative)).toBe(true);
			expect(readIndexSqliteRows(derivative)).toEqual(
				expect.arrayContaining([
					{ filePath: "round-a.json:prompt", vector: [1, 0], model: "m" },
					{ filePath: "round-wal.json:prompt", vector: [0, 1], model: "m", embeddingInputHash: "wal-hash" },
				]),
			);
			expect(blobColumn(derivative)).toMatchObject({ type: "BLOB", notnull: 0 });
			expect(blobColumn(source)).toBeUndefined();
			expect(fs.readFileSync(source)).toEqual(sourceBefore);
			expect(fs.readFileSync(`${source}-wal`)).toEqual(walBefore);
			expect(JSON.parse(fs.readFileSync(report.reportPath as string, "utf8")).status).toBe("passed");
		} finally {
			writer.close();
		}
	});

	// claim: issue-182-SC-2/2/rollback-rehearsal-uses-wal-inclusive-derivative
	// claim text: rollback rehearsal copies committed WAL rows into a JSON-only derivative and leaves the expanded source untouched
	it("rehearses JSON-only rollback on a WAL-inclusive derivative without changing the source", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		const writer = new DatabaseSync(source);
		try {
			writer.exec("PRAGMA journal_mode=WAL");
			writer
				.prepare(
					"INSERT INTO index_rows(file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
				)
				.run("round-wal.json:prompt", "prompt", "m", "[0,1]", "wal-hash");
			expandIndexSqliteArtifact(source);
			const sourceBefore = fs.readFileSync(source);
			const walBefore = fs.existsSync(`${source}-wal`) ? fs.readFileSync(`${source}-wal`) : undefined;

			const { code, report } = await invoke(config, ["--rollback"]);

			expect(code).toBe(0);
			expect(report.rehearsal).toBe("rollback");
			expect(report.rollback?.rolledBack).toBe(true);
			expect(report.verification?.passed).toBe(true);
			const derivative = report.derivativePath as string;
			expect(blobColumn(derivative)).toBeUndefined();
			expect(readIndexSqliteRows(derivative)).toEqual(
				expect.arrayContaining([
					{ filePath: "round-a.json:prompt", vector: [1, 0], model: "m" },
					{ filePath: "round-wal.json:prompt", vector: [0, 1], model: "m", embeddingInputHash: "wal-hash" },
				]),
			);
			expect(blobColumn(source)).toBeDefined();
			expect(fs.readFileSync(source)).toEqual(sourceBefore);
			if (walBefore) expect(fs.readFileSync(`${source}-wal`)).toEqual(walBefore);
		} finally {
			writer.close();
		}
	});

	// claim: issue-185-SC-2/2/scaled-rehearsal-avoids-aggregate-serialization
	// claim: issue-185-SC-3/3/scaled-verification-preserves-content
	// claim: issue-185-SC-4/4/scaled-rehearsal-leaves-source-unchanged
	// claim: issue-185-GUAR/GUAR/scaled-rehearsal-avoids-aggregate-serialization
	// claim text: a full runMigrate rehearsal succeeds when the aggregate artifact contents exceed a runtime string-length ceiling while every row stays below it; verification proves retention, metadata, dimensions, and retrieval pairwise; the source artifact remains unchanged; the old aggregate serializations fail with Invalid string length
	// scenario: an own artifact whose aggregate contents exceed a serialized string ceiling is rehearsed through just migrate
	it("rehearses an artifact whose aggregate contents exceed a serialized string ceiling", async () => {
		const config = testConfig(tempDir());
		const vector = `[${Array.from({ length: 1024 }, (_, lane) => lane % 7).join(",")}]`;
		const vectorValues = JSON.parse(vector) as number[];
		const rowCount = 96;
		appendIndexRowsToSqlite(
			config.roundsDir,
			Array.from({ length: rowCount }, (_, index) => ({
				filePath: `round-${String(index).padStart(4, "0")}.json:prompt`,
				vector: vectorValues,
				model: "m",
			})),
			{ hostname: config.hostId },
		);
		const source = ownPath(config);
		const sourceBefore = fs.readFileSync(source);

		// Every individual row stays far below the ceiling; every aggregate
		// snapshot/verification serialization exceeds it and must fail.
		const ceiling = 8 * (vector.length + 512);
		expect(ceiling).toBeGreaterThan(vector.length + 512);
		const originalStringify = JSON.stringify;
		const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
			const serialized = originalStringify(...(args as Parameters<typeof JSON.stringify>));
			if (typeof serialized === "string" && serialized.length > ceiling) {
				throw new RangeError("Invalid string length");
			}
			return serialized;
		});
		try {
			const { code, report } = await invoke(config);
			expect(code).toBe(0);
			expect(report.status).toBe("passed");
			expect(report.verification).toMatchObject({
				passed: true,
				retention: true,
				dimensions: true,
				metadata: true,
				emptyAndMalformed: true,
				retrieval: { checked: true, orderedIdsEqual: true },
			});
			const derivative = report.derivativePath as string;
			expect(derivative).toBeTruthy();
			const entries = readIndexSqliteRows(derivative);
			expect(entries.length).toBe(rowCount);
			expect(entries.every((entry) => entry.vector.length === 1024)).toBe(true);
			expect(blobColumn(derivative)).toMatchObject({ type: "BLOB", notnull: 0 });
			expect(blobColumn(source)).toBeUndefined();
			// the source artifact is byte-for-byte unchanged by the rehearsal
			expect(fs.readFileSync(source)).toEqual(sourceBefore);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	// claim: issue-182-BR-12/BVR-5/live-resynchronization-requires-separate-exact-approval
	// claim text: migration remains check/rehearse and a live resynchronization without exact own-artifact approval is blocked
	// claim: issue-181-SC-7/5/refuses-live-apply-without-separate-explicit-approval
	// claim text: live expansion requires separate explicit approval and leaves the source unchanged when approval is missing
	// scenario: Scenario: Apply a separately approved expansion - unapproved attempt
	//   Given a passing rehearsal and an own artifact
	//   When live apply is requested without explicit approval
	//   Then apply is blocked and the source artifact remains unchanged
	it("refuses live apply without separate explicit approval", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		const before = fs.readFileSync(source);

		const { code, report, stderr } = await invoke(config, ["--apply"]);

		expect(code).toBe(1);
		expect(report.applyAllowed).toBe(false);
		expect(report.formatSwitchBlocked).toBe(true);
		expect(stderr.join("\n")).toContain("separate explicit --approve");
		expect(fs.readFileSync(source)).toEqual(before);
	});

	// claim: issue-181-EXT-7/E2e/reports-foreign-ownership-and-rows-without-modifying-the-foreign-artifact
	// claim text: migration leaves a foreign artifact byte-identical and reports its owner, row count, and advisory backlog work
	// scenario: Scenario: Leave a foreign artifact unchanged during migration
	//   Given an artifact owned by another host and a usable advisory backlog
	//   When migration runs
	//   Then the foreign artifact remains byte-identical
	//   And its owner and row count are reported
	//   And outstanding work is recorded through the advisory backlog
	it("reports foreign ownership and rows without modifying the foreign artifact", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		const foreign = foreignPath(config);
		const before = fs.readFileSync(foreign);

		const { code, stdout } = await invoke(config);

		expect(code).toBe(0);
		expect(fs.readFileSync(foreign)).toEqual(before);
		expect(stdout.join("\n")).toContain("Foreign shards left untouched: index.host-b.sqlite (1 rows)");
		const backlog = JSON.parse(fs.readFileSync(path.join(config.roundsDir, "index.backlog.json"), "utf8"));
		expect(backlog.entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ script: "migrate", shard: "index.host-b.sqlite", rows: 1 }),
			]),
		);
	});

	// claim: issue-182-EXT-3/E1b/backlog-failure-remains-advisory
	// claim text: backlog recording or clearing failure remains advisory and does not fail an otherwise safe migration
	// claim: issue-181-EXT-7/E2e/keeps-backlog-failures-advisory
	// claim text: an unusable advisory backlog does not fail the own-artifact operation or approved apply
	// scenario: Scenario: Leave a foreign artifact unchanged during migration
	//   Given an artifact owned by another host and an unusable advisory backlog
	//   When migration and an approved apply run
	//   Then a backlog failure does not fail the own-artifact operation
	//   And only the owner can apply expansion to that artifact
	it("keeps backlog failures advisory", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		fs.mkdirSync(path.join(config.roundsDir, "index.backlog.json"));

		const { code, stdout } = await invoke(config);

		expect(code).toBe(0);
		expect(stdout.join("\n")).toContain("Foreign shards left untouched: index.host-b.sqlite (1 rows)");

		const applied = await invoke(config, ["--apply", "--approve", ownPath(config)]);
		expect(applied.code).toBe(0);
	});

	// claim: issue-181-EXT-15/E4c/rehearsal-preserves-backlog
	// claim text: rehearsal-only migration preserves the own pending entry and unrelated backlog entries while foreign reporting remains advisory
	// scenario: a successful rehearsal starts with pre-existing own and unrelated pending entries
	it("preserves own and unrelated backlog entries through rehearsal", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		seedMigrationBacklog(config);

		const { code } = await invoke(config);

		expect(code).toBe(0);
		expectMigrationBacklogPreserved(config);
	});

	// claim: issue-181-EXT-15/E4d/invalid-apply-preserves-backlog
	// claim text: an invalid live apply preserves all pending backlog entries because no approved expansion completed
	// scenario: apply is requested without separate explicit approval while own and unrelated entries are pending
	it("preserves backlog entries when live apply is not approved", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		seedMigrationBacklog(config);

		const { code } = await invoke(config, ["--apply"]);

		expect(code).toBe(1);
		expectMigrationBacklogPreserved(config);
	});

	// claim: issue-181-EXT-15/E4e/failed-verification-preserves-backlog
	// claim text: failed derivative verification preserves own and unrelated pending entries during rehearsal and approved apply
	// scenario: verification fails before live expansion with pre-existing backlog entries
	it("preserves backlog entries after failed verification", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);

		const rehearsal = await invoke(config, [], { verifyExpansion: failedVerification });
		expect(rehearsal.code).toBe(1);
		expectMigrationBacklogPreserved(config);

		const apply = await invoke(config, ["--apply", "--approve", source], { verifyExpansion: failedVerification });
		expect(apply.code).toBe(1);
		expectMigrationBacklogPreserved(config);
	});

	// claim: issue-181-R2-F2/post-apply-revalidation-gates-backlog-and-current
	// claim text: the CLI revalidates the live artifact after the apply and must not clear the backlog entry or report current when that revalidation fails
	// scenario: derivative verification passes but the post-apply revalidation finds the live artifact stale
	it("fails the run and preserves backlog entries when post-apply revalidation fails", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);
		let call = 0;
		const verify = () => (++call === 1 ? passingVerification() : failedVerification());

		const apply = await invoke(config, ["--apply", "--approve", source], { verifyExpansion: verify });

		expect(apply.code).toBe(1);
		expect(apply.report.status).toBe("failed");
		expect(apply.report.applyAllowed).toBe(false);
		expect(apply.report.formatSwitchBlocked).toBe(true);
		expect(apply.report.postApplyVerification?.passed).toBe(false);
		expect(apply.report.error).toMatch(/post-apply verification failed/);
		expectMigrationBacklogPreserved(config);
	});

	// claim: issue-181-R3-F2/thrown-post-apply-verification-closes-gates
	// claim text: a post-apply verification that throws fails the run, preserves the backlog entry, and leaves the apply and format-switch gates closed
	// scenario: derivative verification passes but the post-apply revalidation throws
	it("closes the gates and preserves backlog when post-apply verification throws", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);
		let call = 0;
		const verify = () => {
			if (++call === 1) return passingVerification();
			throw new Error("post-apply read failure");
		};

		const apply = await invoke(config, ["--apply", "--approve", source], { verifyExpansion: verify });

		expect(apply.code).toBe(1);
		expect(apply.report.status).toBe("failed");
		expect(apply.report.applyAllowed).toBe(false);
		expect(apply.report.formatSwitchBlocked).toBe(true);
		expect(apply.report.error).toMatch(/post-apply verification failed/);
		expectMigrationBacklogPreserved(config);
	});

	// claim: issue-181-R2-F2/post-apply-revalidation-passes-clears-backlog
	// claim text: when the post-apply revalidation passes, the completed own backlog entry clears as before
	// scenario: an approved live apply whose post-apply revalidation passes
	it("clears the backlog entry when post-apply revalidation passes", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);
		let call = 0;
		const verify = () => {
			call++;
			return passingVerification();
		};

		const apply = await invoke(config, ["--apply", "--approve", source], { verifyExpansion: verify });

		expect(call).toBe(2);
		expect(apply.code).toBe(0);
		expect(apply.report.postApplyVerification?.passed).toBe(true);
		expect(readForeignBacklog(config.roundsDir)).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ script: "migrate", shard: path.basename(source) })]),
		);
	});

	// claim: issue-182-SC-7/3/approved-apply-writes-only-own-artifact
	// claim text: an approved migration changes only the approved own artifact and preserves the foreign artifact bytes
	// claim: issue-181-EXT-15/E4f/successful-apply-clears-own-only
	// claim text: only a successful approved live apply clears the completed own backlog entry and preserves unrelated pending entries
	// scenario: an approved live expansion completes with own and unrelated pending entries
	// claim: issue-181-SC-7/5/clears-only-the-completed-own-backlog-entry-after-successful-approved-apply
	// claim text: an approved live expansion changes only the approved own artifact and preserves unrelated pending work
	// scenario: Scenario: Apply a separately approved expansion - approved artifact
	//   Given a passing rehearsal and explicit operator approval for one own artifact
	//   When the live-apply path runs against that approved artifact
	//   Then only the approved artifact changes
	//   And unrelated pending work remains intact
	it("clears only the completed own backlog entry after successful approved apply", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);
		// "Then only the approved artifact changes" — the foreign artifact's bytes
		// must be captured before the apply and compared after it.
		const foreignBefore = fs.readFileSync(foreignPath(config));

		const { code } = await invoke(config, ["--apply", "--approve", source]);

		expect(code).toBe(0);
		expect(fs.readFileSync(foreignPath(config))).toEqual(foreignBefore);
		const entries = readForeignBacklog(config.roundsDir);
		expect(entries).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ script: "migrate", shard: path.basename(source) })]),
		);
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ script: "migrate", shard: "index.host-c.sqlite" }),
				expect.objectContaining({ script: "other-script", shard: "index.host-d.sqlite" }),
				expect.objectContaining({ script: "migrate", shard: "index.host-b.sqlite" }),
			]),
		);
	});

	// claim: issue-181-R2-F4/post-apply-backlog-clear-failure-is-reported
	// claim text: a failed post-apply backlog cleanup is warned and recorded while the applied commit and exit status stand and the backlog entry is preserved
	it("reports a post-apply backlog clear failure without failing the applied run", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedMigrationBacklog(config);

		let failBacklogWrites = false;
		const fsImpl = new Proxy(fs, {
			get(target, property, receiver) {
				if (property === "writeFileSync") {
					return (...args: unknown[]) => {
						const targetPath = String(args[0]);
						if (failBacklogWrites && targetPath.includes("index.backlog.json") && !targetPath.endsWith(".lock")) {
							throw new Error("injected backlog write failure");
						}
						return Reflect.apply(Reflect.get(target, property, receiver), target, args);
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
			},
		}) as typeof fs;
		// Flip the failure on for the post-apply revalidation call (expandedPath is
		// the live own artifact), after the live expansion has already committed.
		const verifyExpansion = (_sourcePath: string, expandedPath: string) => {
			if (expandedPath === source) failBacklogWrites = true;
			return passingVerification();
		};

		const { code, report, stderr } = await invoke(config, ["--apply", "--approve", source], {
			fsImpl,
			verifyExpansion,
		});

		expect(code).toBe(0);
		expect(report.status).toBe("passed");
		expect(report.backlogClearError).toContain("injected backlog write failure");
		expect(stderr.join("\n")).toContain("could not clear completed migration backlog entry");
		expect(readForeignBacklog(config.roundsDir)).toEqual(
			expect.arrayContaining([expect.objectContaining({ script: "migrate", shard: path.basename(source) })]),
		);
	});

	// claim: issue-182-EXT-3/E1b/only-owner-may-apply-foreign-artifact
	// claim text: migration approval cannot target a foreign artifact and leaves both owners' artifacts unchanged
	it("refuses approval of a foreign artifact", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		const own = ownPath(config);
		const foreign = foreignPath(config);
		const ownBefore = fs.readFileSync(own);
		const foreignBefore = fs.readFileSync(foreign);

		const { code } = await invoke(config, ["--apply", "--approve", foreign]);

		expect(code).toBe(1);
		expect(fs.readFileSync(own)).toEqual(ownBefore);
		expect(fs.readFileSync(foreign)).toEqual(foreignBefore);
	});

	// claim: issue-182-EXT-5/E2b/failed-cutover-verification-discards-derivative
	// claim text: failed cutover verification discards the derivative and closes apply and format-switch gates without changing the source
	// claim: issue-181-EXT-8/E3a/failed-verification-discards-and-blocks
	// claim text: failed derivative verification discards the derivative and blocks both live apply and the later format switch without changing the source
	// scenario: derivative verification fails during rehearsal and during an attempted approved apply
	it("discards a failed derivative and blocks apply and format switch", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		const before = fs.readFileSync(source);

		const rehearsal = await invoke(config, [], { verifyExpansion: failedVerification });
		expect(rehearsal.code).toBe(1);
		expect(rehearsal.report.derivativeDiscarded).toBe(true);
		expect(rehearsal.report.applyAllowed).toBe(false);
		expect(rehearsal.report.formatSwitchBlocked).toBe(true);
		expect(fs.existsSync(rehearsal.report.derivativePath as string)).toBe(false);
		expect(fs.readFileSync(source)).toEqual(before);
		expect(JSON.parse(fs.readFileSync(rehearsal.report.reportPath as string, "utf8")).status).toBe("failed");

		const apply = await invoke(config, ["--apply", "--approve", source], { verifyExpansion: failedVerification });
		expect(apply.code).toBe(1);
		expect(apply.report.applyAllowed).toBe(false);
		expect(apply.report.formatSwitchBlocked).toBe(true);
		expect(fs.readFileSync(source)).toEqual(before);
	});

	// claim: issue-182-EXT-5/E2b/failed-rollback-verification-discards-derivative
	// claim text: failed rollback verification discards the JSON-only derivative and blocks deployment while leaving the source unchanged
	it("discards a derivative when rollback verification fails", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		const before = fs.readFileSync(source);

		const { code, report } = await invoke(config, ["--rollback"], { verifyRollback: failedVerification });

		expect(code).toBe(1);
		expect(report.derivativeDiscarded).toBe(true);
		expect(fs.existsSync(report.derivativePath as string)).toBe(false);
		expect(report.applyAllowed).toBe(false);
		expect(report.formatSwitchBlocked).toBe(true);
		expect(fs.readFileSync(source)).toEqual(before);
	});

	it("applies only with exact approval and is a no-op when current", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);

		const first = await invoke(config, ["--apply", "--approve", source]);
		expect(first.code).toBe(0);
		expect(first.report.liveExpansion).toMatchObject({ expanded: true, schemaAdded: true });
		expect(blobColumn(source)).toMatchObject({ type: "BLOB", notnull: 0 });
		const afterFirst = fs.readFileSync(source);

		const second = await invoke(config, ["--apply", "--approve", source]);
		expect(second.code).toBe(0);
		expect(second.report.liveExpansion).toMatchObject({ expanded: false, updatedRows: 0 });
		expect(fs.readFileSync(source)).toEqual(afterFirst);
	});

	// claim: issue-181-EXT-13/E4/cli-rejects-own-foreign-artifact-aliases
	// claim text: migration rejects own and foreign main, WAL/SHM/journal, lock, and atomic-temp derivative aliases before copying or cleanup without changing either artifact
	// scenario: each protected alias form is requested through --derivative for both artifact owners
	it.each(
		["own", "foreign"].flatMap((owner) =>
			[
				["main", ""],
				["WAL sidecar", "-wal"],
				["SHM sidecar", "-shm"],
				["journal sidecar", "-journal"],
				["lock", ".lock"],
				["atomic temp", ".tmp.123"],
			].map(([label, suffix]) => ({ owner, label, suffix })),
		),
	)("rejects $owner $label derivative alias", async ({ owner, suffix }) => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		createForeignArtifact(config);
		const protectedArtifact = owner === "own" ? ownPath(config) : foreignPath(config);
		const derivative = `${protectedArtifact}${suffix}`;
		const ownBefore = fs.readFileSync(ownPath(config));
		const foreignBefore = fs.readFileSync(foreignPath(config));

		const { code, report } = await invoke(config, ["--derivative", derivative]);

		expect(code).toBe(1);
		expect(report.error).toMatch(/alias.*fresh derivative/);
		for (const fileSuffix of ["", "-wal", "-shm", "-journal"]) {
			expect(fs.existsSync(`${derivative}${fileSuffix}`)).toBe(suffix === "" && fileSuffix === "");
		}
		expect(fs.readFileSync(ownPath(config))).toEqual(ownBefore);
		expect(fs.readFileSync(foreignPath(config))).toEqual(foreignBefore);
	});

	// claim: issue-181-EXT-14/E4d/cli-rowid-reordering-revalidates-source
	// claim text: the CLI fingerprint includes retrieval rowids, so a content-identical source rewrite during rehearsal blocks stale derivative use
	// scenario: a public rewrite reverses rowids while preserving every indexed JSON field
	it("rejects a content-identical rowid reordering during rehearsal", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		const before = rowSnapshot(source);

		const { code, report } = await invoke(config, [], {
			verifyExpansion: (baselinePath, expandedPath) => {
				reverseRowidOrder(source);
				return verifyMigration(baselinePath, expandedPath);
			},
		});

		expect(code).toBe(1);
		expect(report.error).toContain("source changed during rehearsal");
		const after = rowSnapshot(source);
		expect(after.rows).toEqual(before.rows);
		expect(after.rowids).not.toEqual(before.rowids);
	});

	// claim: issue-181-EXT-16/E3b/post-commit-report-and-cleanup-failure
	// claim text: an approved live apply remains applied when post-commit report publication or cleanup fails, and atomic publication preserves the prior complete report
	// scenario: a committed apply encounters both an injected report-write failure and a baseline-cleanup failure with an existing report
	it("preserves the prior report and applied status after post-commit failures", async () => {
		const root = tempDir();
		const config = testConfig(root);
		createOwnArtifact(config);
		const source = ownPath(config);
		const runDir = path.join(root, "fixed-run");
		fs.mkdirSync(runDir);
		const priorReportPath = path.join(runDir, "report.json");
		const priorReport: MigrationReport = {
			mode: "apply",
			status: "passed",
			artifactPath: source,
			derivativeDiscarded: false,
			applyAllowed: true,
			formatSwitchBlocked: false,
		};
		const priorBytes = `${JSON.stringify(priorReport, null, 2)}\n`;
		fs.writeFileSync(priorReportPath, priorBytes);
		const baselinePath = path.join(runDir, "baseline.sqlite");
		const reportTmpPath = `${priorReportPath}.tmp.${process.pid}`;
		const failingFs = new Proxy(fs, {
			get(target, property, receiver) {
				if (property === "mkdtempSync") return () => runDir;
				if (property === "writeFileSync") {
					return (...args: unknown[]) => {
						const filePath = args[0];
						if (filePath === priorReportPath || filePath === reportTmpPath) {
							fs.writeFileSync(filePath as string, "partial");
							throw new Error("injected post-commit report failure");
						}
						return Reflect.apply(Reflect.get(target, property, receiver), target, args);
					};
				}
				if (property === "rmSync") {
					return (...args: unknown[]) => {
						const filePath = args[0];
						if (
							filePath === baselinePath ||
							filePath === `${baselinePath}-wal` ||
							filePath === `${baselinePath}-shm` ||
							filePath === `${baselinePath}-journal`
						) {
							throw new Error("injected post-commit cleanup failure");
						}
						return Reflect.apply(Reflect.get(target, property, receiver), target, args);
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
			},
		}) as typeof fs;

		const { code, report, stderr } = await invoke(config, ["--apply", "--approve", source], {
			fsImpl: failingFs,
		});

		expect(code).toBe(1);
		expect(report.status).toBe("passed");
		expect(report.liveExpansion).toMatchObject({ expanded: true, schemaAdded: true });
		expect(report.applyAllowed).toBe(true);
		expect(report.formatSwitchBlocked).toBe(false);
		expect(report.error).toContain("injected post-commit cleanup failure");
		expect(report.error).toContain("injected post-commit report failure");
		expect(stderr.join("\n")).toContain("injected post-commit report failure");
		expect(fs.readFileSync(priorReportPath, "utf8")).toBe(priorBytes);
		expect(fs.readdirSync(runDir).filter((file) => file.includes(".tmp."))).toEqual([]);
		expect(blobColumn(source)).toMatchObject({ type: "BLOB", notnull: 0 });
	});
	// claim: issue-182-EXT-9/E3b/concurrent-dual-written-row-survives-verification
	// claim: issue-182-EXT-10/E3b/source-change-during-verification-requires-fresh-derivative
	// claim text: a committed dual-written source row survives verification, and a source change rejects the old derivative and retries on a fresh derivative
	it("retries a changed source on a fresh derivative and preserves dual-written rows", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		expandIndexSqliteArtifact(source);
		let firstDerivative: string | undefined;
		let injectedBytes: Buffer | undefined;
		let calls = 0;

		const { code, report } = await invoke(config, [], {
			verifyExpansion: (baselinePath, expandedPath) => {
				calls++;
				if (calls === 1) {
					firstDerivative = expandedPath;
					appendIndexRowsToSqlite(
						config.roundsDir,
						[
							{
								filePath: "round-concurrent.json:prompt",
								vector: [0.25, 0.75],
								model: "m",
								embeddingInputHash: "concurrent-hash",
							},
						],
						{ hostname: config.hostId },
					);
					injectedBytes = fs.readFileSync(source);
				}
				return verifyMigration(baselinePath, expandedPath);
			},
		});

		expect(code).toBe(0);
		expect(calls).toBe(2);
		expect(report.rehearsalRetries).toBe(1);
		expect(firstDerivative).toBeDefined();
		expect(fs.existsSync(firstDerivative as string)).toBe(false);
		expect(report.derivativePath).not.toBe(firstDerivative);
		expect(readIndexSqliteRows(report.derivativePath as string)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					filePath: "round-concurrent.json:prompt",
					embeddingInputHash: "concurrent-hash",
				}),
			]),
		);
		expect(injectedBytes).toBeDefined();
		expect(fs.readFileSync(source)).toEqual(injectedBytes as Buffer);
		const db = new DatabaseSync(source, { readOnly: true });
		try {
			const row = db
				.prepare("SELECT vector, vector_blob FROM index_rows WHERE file_path = ?")
				.get("round-concurrent.json:prompt") as { vector: string; vector_blob: Uint8Array };
			expect(row.vector).toBe("[0.25,0.75]");
			expect(Buffer.from(row.vector_blob).equals(Buffer.from(encodeVectorBlob([0.25, 0.75])))).toBe(true);
		} finally {
			db.close();
		}
	});
});

describe("real migration verification against mutated derivatives", () => {
	// claim: issue-185-SC-3/3/real-verification-rejects-changed-content-and-markers
	// claim text: verifyMigration run against a derivative whose expanded original vector or import marker was changed reports the corresponding failure (retention or metadata), passes: false, and a nonempty error naming what differs
	// scenario: a derivative with one changed original vector is verified against the unchanged source
	//   Given an own artifact with a committed import marker and a passing rehearsal derivative
	//   When one original row's vector in the derivative is changed to different values
	//   Then verifyMigration reports passed false with retention false and an error that original rows or vectors differ
	// scenario: a derivative with one changed import marker is verified against the unchanged source
	//   Given an own artifact with a committed import marker and a passing rehearsal derivative
	//   When the derivative's import_marker row is changed
	//   Then verifyMigration reports passed false with metadata false and an error that metadata or import markers differ
	it("rejects a derivative with changed content and markers via real verification", async () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedImportMarker(source);

		const rehearsal = await invoke(config);
		expect(rehearsal.code).toBe(0);
		const derivative = rehearsal.report.derivativePath as string;
		expect(fs.existsSync(derivative)).toBe(true);

		mutateArtifact(derivative, "vector");
		const contentVerification = verifyMigration(source, derivative);
		expect(contentVerification.passed).toBe(false);
		expect(contentVerification.retention).toBe(false);
		expect(contentVerification.errors).toContain("original rows or vectors differ");

		mutateArtifact(derivative, "marker");
		const markerVerification = verifyMigration(source, derivative);
		expect(markerVerification.passed).toBe(false);
		expect(markerVerification.metadata).toBe(false);
		expect(markerVerification.errors).toContain("metadata or import markers differ");
	});

	// claim: issue-185-EXT-2/E2/real-mismatch-failure-closes-gates-and-preserves-source
	// claim text: when real verifyMigration detects a changed original vector or import marker in the derivative, the run fails with exit code 1, disposes the derivative, closes the apply and format-switch gates, and leaves the source artifact byte-identical through both the rehearsal and the attempted approved apply
	// scenario: a derivative whose vector is corrupted mid-rehearsal is verified by real verification
	//   Given an own artifact with a committed import marker
	//   When the derivative's original vector is changed before verification runs
	//   Then the run exits 1, discards the derivative, blocks apply and format switch, and the source stays byte-identical through the rehearsal and the attempted approved apply
	// scenario: a derivative whose import marker is corrupted mid-rehearsal is verified by real verification
	//   Given an own artifact with a committed import marker
	//   When the derivative's import_marker row is changed before verification runs
	//   Then the run exits 1, discards the derivative, blocks apply and format switch, and the source stays byte-identical through the rehearsal and the attempted approved apply
	it.each(["vector", "marker"] as const)(
		"closes the gates on real verification detecting a changed %s",
		async (mutation) => {
			const config = testConfig(tempDir());
			createOwnArtifact(config);
			const source = ownPath(config);
			seedImportMarker(source);
			const before = fs.readFileSync(source);

			const realVerificationOfMutatedDerivative = (baselinePath: string, expandedPath: string) => {
				mutateArtifact(expandedPath, mutation);
				return verifyMigration(baselinePath, expandedPath);
			};

			const rehearsal = await invoke(config, [], {
				verifyExpansion: realVerificationOfMutatedDerivative,
			});
			expect(rehearsal.code).toBe(1);
			expect(rehearsal.report.error).toContain("derivative verification failed");
			expect(rehearsal.report.derivativeDiscarded).toBe(true);
			expect(rehearsal.report.applyAllowed).toBe(false);
			expect(rehearsal.report.formatSwitchBlocked).toBe(true);
			expect(fs.existsSync(rehearsal.report.derivativePath as string)).toBe(false);
			expect(fs.readFileSync(source)).toEqual(before);
			expect(JSON.parse(fs.readFileSync(rehearsal.report.reportPath as string, "utf8")).status).toBe("failed");

			const apply = await invoke(config, ["--apply", "--approve", source], {
				verifyExpansion: realVerificationOfMutatedDerivative,
			});
			expect(apply.code).toBe(1);
			expect(apply.report.error).toContain("derivative verification failed");
			expect(apply.report.applyAllowed).toBe(false);
			expect(apply.report.formatSwitchBlocked).toBe(true);
			expect(fs.readFileSync(source)).toEqual(before);
		},
	);
});

describe("script source revalidation", () => {
	// claim: issue-185-EXT-3/PR186:R2.F1/rejects-a-source-change-during-rehearsal
	// claim text: an original-vector or import-marker change to the source during rehearsal exits 1, discards the derivative, closes both gates, performs no live expansion, and preserves the post-injection source bytes
	// scenario: Scenario: Source changes during rehearsal
	//   Given an own artifact with original rows and a committed import marker
	//   When an original vector or import marker is independently changed before derivative verification returns
	//   Then the run reports a rehearsal source change and blocks stale derivative use without further source writes
	it.each(["vector", "marker"] as const)("rejects a source %s change during rehearsal", async (mutation) => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedImportMarker(source);
		let injectedBytes: Buffer | undefined;
		let revision = 0;

		const { code, report } = await invoke(config, [], {
			verifyExpansion: (baselinePath, expandedPath) => {
				mutateArtifact(source, mutation, revision++);
				injectedBytes = fs.readFileSync(source);
				return verifyMigration(baselinePath, expandedPath);
			},
		});

		expect(injectedBytes).toBeDefined();
		expect(code).toBe(1);
		expect(report.status).toBe("failed");
		expect(report.rehearsalRetries).toBe(2);
		expect(report.error).toContain("source changed during rehearsal");
		expect(report.derivativeDiscarded).toBe(true);
		expect(fs.existsSync(report.derivativePath as string)).toBe(false);
		expect(report.applyAllowed).toBe(false);
		expect(report.formatSwitchBlocked).toBe(true);
		expect(report.liveExpansion).toBeUndefined();
		expect(fs.readFileSync(source)).toEqual(injectedBytes);
	});

	// claim: issue-185-EXT-5/PR186:R2.F1/rejects-a-source-change-before-live-apply
	// claim text: an original-vector or import-marker change after rehearsal but before live apply exits 1, discards the derivative, closes both gates, performs no live expansion, and preserves the post-injection source bytes
	// scenario: Scenario: Source changes before live apply
	//   Given an own artifact with original rows and a committed import marker
	//   When an original vector or import marker is independently changed after derivative verification and before pre-apply revalidation
	//   Then the run reports a pre-apply source change and aborts before any live write
	it.each(["vector", "marker"] as const)("rejects a source %s change before live apply", async (mutation) => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedImportMarker(source);
		let injectedBytes: Buffer | undefined;

		const { code, report } = await invoke(config, ["--apply", "--approve", source], {
			beforeApply: () => {
				mutateArtifact(source, mutation);
				injectedBytes = fs.readFileSync(source);
			},
		});

		expect(injectedBytes).toBeDefined();
		expect(code).toBe(1);
		expect(report.status).toBe("failed");
		expect(report.error).toContain("source changed before live apply");
		expect(report.derivativeDiscarded).toBe(true);
		expect(fs.existsSync(report.derivativePath as string)).toBe(false);
		expect(report.applyAllowed).toBe(false);
		expect(report.formatSwitchBlocked).toBe(true);
		expect(report.liveExpansion).toBeUndefined();
		expect(fs.readFileSync(source)).toEqual(injectedBytes);
	});
});

describe("script snapshot fingerprint normalization", () => {
	const columns = [{ name: "file_path", type: "TEXT" }];
	const rows = [{ rowid: 1, file_path: "a", label: "prompt", model: "m", vector: "[1,0]" }];
	const markers = [{ id: 1n, imported_at: "2026-01-01T00:00:00Z" }];

	// claim: issue-185-SC-2/PR186:R2.F1/normalizes-keys-blobs-bigints-and-detects-content-ordering-changes
	// claim text: the script snapshot fingerprint normalizes object key order, Uint8Array/ArrayBuffer blobs, and bigint values, while detecting original content, rowid, row-order, and import-marker changes
	// scenario: Scenario: Canonicalize and compare script snapshot sections
	//   Given equivalent script snapshot sections with different key insertion orders and buffer representations
	//   When their fingerprints are compared with independently changed content and ordering
	//   Then equivalent normal forms match and every logical change produces a different fingerprint
	it("normalizes keys, blobs, and bigints and detects content and ordering changes", () => {
		const baseline = scriptSnapshotFingerprint(columns, rows, markers);
		expect(
			scriptSnapshotFingerprint(
				[{ type: "TEXT", name: "file_path" }],
				[{ vector: "[1,0]", model: "m", label: "prompt", file_path: "a", rowid: 1 }],
				[{ imported_at: "2026-01-01T00:00:00Z", id: 1n }],
			),
		).toBe(baseline);

		const blobRow = { ...rows[0], vector_blob: new Uint8Array([1, 2, 3]) };
		const blob = scriptSnapshotFingerprint(columns, [blobRow], markers);
		expect(
			scriptSnapshotFingerprint(columns, [{ ...blobRow, vector_blob: new Uint8Array([1, 2, 3]).buffer }], markers),
		).toBe(blob);
		expect(
			scriptSnapshotFingerprint(columns, [{ ...blobRow, vector_blob: new Uint8Array([1, 2, 4]) }], markers),
		).not.toBe(blob);

		expect(scriptSnapshotFingerprint(columns, rows, [{ ...markers[0], id: 2n }])).not.toBe(baseline);
		expect(scriptSnapshotFingerprint(columns, rows, [{ ...markers[0], id: 1 }])).not.toBe(baseline);
		expect(scriptSnapshotFingerprint(columns, [{ ...rows[0], vector: "[9,9]" }], markers)).not.toBe(baseline);
		expect(scriptSnapshotFingerprint(columns, [{ ...rows[0], file_path: "b" }], markers)).not.toBe(baseline);
		expect(scriptSnapshotFingerprint(columns, [{ ...rows[0], rowid: 2 }], markers)).not.toBe(baseline);
		expect(scriptSnapshotFingerprint(columns, rows, [{ ...markers[0], imported_at: "tampered" }])).not.toBe(baseline);

		const secondRow = { ...rows[0], rowid: 2, file_path: "b" };
		const ordered = scriptSnapshotFingerprint(columns, [rows[0], secondRow], markers);
		expect(scriptSnapshotFingerprint(columns, [secondRow, rows[0]], markers)).not.toBe(ordered);
	});

	// claim: issue-185-SC-4/PR186:R2.F1/compares-real-sqlite-fingerprints-across-physical-reorder-and-logical-mutations
	// claim text: the script snapshot reader preserves fingerprint equality across physical storage reordering when rowids and values are unchanged, and detects original-vector, rowid, and import-marker changes in real SQLite copies
	// scenario: Scenario: Compare real SQLite source fingerprints
	//   Given an own artifact with original rows and a committed import marker
	//   When the reader fingerprints a physically reordered copy and independent vector, rowid, and marker mutations
	//   Then physical reordering preserves equality and every logical mutation produces inequality
	it("compares real sqlite fingerprints across physical reorder and logical mutations", () => {
		const config = testConfig(tempDir());
		createOwnArtifact(config);
		const source = ownPath(config);
		seedImportMarker(source);
		const baseline = readArtifactSnapshot(source).fingerprint;

		const reorderedCopy = path.join(tempDir(), "reordered.sqlite");
		fs.copyFileSync(source, reorderedCopy);
		const db = new DatabaseSync(reorderedCopy);
		try {
			const schema = (
				db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'index_rows'").get() as {
					sql: string;
				}
			).sql;
			const columnNames = (db.prepare("PRAGMA table_info(index_rows)").all() as Array<{ name: string }>).map(
				(column) => column.name,
			);
			db.exec(
				`CREATE TABLE reorder_tmp AS SELECT rowid AS rid, ${columnNames.join(", ")} FROM index_rows ORDER BY rowid DESC;
				DROP TABLE index_rows;
				${schema};
				INSERT INTO index_rows (rowid, ${columnNames.join(", ")}) SELECT rid, ${columnNames.join(", ")} FROM reorder_tmp;
				DROP TABLE reorder_tmp;`,
			);
		} finally {
			db.close();
		}
		expect(readArtifactSnapshot(reorderedCopy).fingerprint).toBe(baseline);

		for (const mutation of ["vector", "marker"] as const) {
			const mutatedCopy = path.join(tempDir(), `${mutation}.sqlite`);
			fs.copyFileSync(source, mutatedCopy);
			mutateArtifact(mutatedCopy, mutation);
			expect(readArtifactSnapshot(mutatedCopy).fingerprint).not.toBe(baseline);
		}

		const rowidCopy = path.join(tempDir(), "rowid.sqlite");
		fs.copyFileSync(source, rowidCopy);
		reverseRowidOrder(rowidCopy);
		expect(readArtifactSnapshot(rowidCopy).fingerprint).not.toBe(baseline);
	});
});
