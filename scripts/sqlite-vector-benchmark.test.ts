import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifiedBackup, runSqliteVectorBenchmark, SQLITE_BACKUP_FILENAME } from "./sqlite-vector-benchmark.ts";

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
