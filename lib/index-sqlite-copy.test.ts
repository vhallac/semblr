import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { copySqliteArtifact } from "./index-sqlite-copy.ts";

const dirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-copy-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createSource(filePath: string): void {
	const db = new DatabaseSync(filePath);
	db.exec("CREATE TABLE documents (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
	db.exec("INSERT INTO documents(id, body) VALUES (1, 'main')");
	db.close();
}

function openWalWriter(filePath: string): DatabaseSync {
	const db = new DatabaseSync(filePath);
	db.exec("PRAGMA journal_mode=WAL");
	return db;
}

function readDocuments(filePath: string): Array<{ id: number; body: string }> {
	const db = new DatabaseSync(filePath, { readOnly: true });
	try {
		return db.prepare("SELECT id, body FROM documents ORDER BY id").all() as Array<{ id: number; body: string }>;
	} finally {
		db.close();
	}
}

const MIB = 1024 * 1024;
const copyModuleUrl = new URL("./index-sqlite-copy.ts", import.meta.url).href;
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const rssProbeScript = `
const { copySqliteArtifact } = await import(process.env.SEMBLR_COPY_MODULE);
let copyError;
try {
	copySqliteArtifact(process.env.SEMBLR_PROBE_SOURCE, process.env.SEMBLR_PROBE_DERIVATIVE);
} catch (error) {
	copyError = error;
}
if (!copyError || !String(copyError).includes("SQLite derivative copy aborted")) {
	throw copyError || new Error("copy unexpectedly succeeded");
}
process.stdout.write(String(process.resourceUsage().maxRSS));
`;

function measurePeakRss(source: string, derivative: string): number {
	const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", rssProbeScript], {
		cwd: projectRoot,
		env: {
			...process.env,
			SEMBLR_COPY_MODULE: copyModuleUrl,
			SEMBLR_PROBE_SOURCE: source,
			SEMBLR_PROBE_DERIVATIVE: derivative,
		},
		encoding: "utf8",
	});
	if (result.status !== 0) {
		const detail = result.error?.message || result.stderr || result.stdout;
		throw new Error(`RSS probe failed: ${detail}`);
	}
	return Number(result.stdout) * 1024;
}

describe("consistent SQLite derivative copying", () => {
	// claim: issue-181-EXT-1/E1a/includes-committed-wal-rows-and-leaves-the-source-bytes-unchanged
	// claim text: a derivative includes every committed source row, including WAL-only commits, without changing the source
	// scenario: Scenario: Copy a consistent derivative with committed WAL rows
	//   Given an own artifact with committed rows in its WAL
	//   When derivative creation is attempted
	//   Then the derivative contains every committed source row
	//   And the source artifact remains unchanged
	it("includes committed WAL rows and leaves the source bytes unchanged", () => {
		const dir = tempDir();
		const source = path.join(dir, "source.sqlite");
		const derivative = path.join(dir, "derivative.sqlite");
		createSource(source);
		const writer = openWalWriter(source);
		writer.exec("INSERT INTO documents(id, body) VALUES (2, 'wal')");
		const sourceBefore = fs.readFileSync(source);
		const walBefore = fs.readFileSync(`${source}-wal`);
		const mainOnly = path.join(dir, "main-only.sqlite");
		fs.copyFileSync(source, mainOnly);
		expect(readDocuments(mainOnly)).toEqual([{ id: 1, body: "main" }]);

		try {
			copySqliteArtifact(source, derivative);

			expect(readDocuments(derivative)).toEqual([
				{ id: 1, body: "main" },
				{ id: 2, body: "wal" },
			]);
			expect(fs.readFileSync(source)).toEqual(sourceBefore);
			expect(fs.readFileSync(`${source}-wal`)).toEqual(walBefore);
		} finally {
			writer.close();
		}
	});

	// claim: issue-182-EXT-4/E2a/source-change-during-copy-aborts-without-live-changes
	// claim text: a source change during WAL-inclusive copying aborts and removes the derivative without modifying the source
	// claim: issue-181-EXT-1/E1a/aborts-and-removes-the-derivative-when-the-source-changes-during-copying
	// claim text: a source change during copying aborts without leaving a derivative or modifying the source
	// scenario: Scenario: Abort when derivative copying is unsafe
	//   Given a source change during copying
	//   When derivative creation is attempted
	//   Then the attempt aborts and requests a fresh derivative
	//   And the source artifact remains unchanged
	it("aborts and removes the derivative when the source changes during copying", () => {
		const dir = tempDir();
		const source = path.join(dir, "source.sqlite");
		const derivative = path.join(dir, "derivative.sqlite");
		createSource(source);
		const writer = openWalWriter(source);
		let expectedSource: Buffer[] = [];

		try {
			expect(() =>
				copySqliteArtifact(source, derivative, {
					beforeCopy: () => {
						writer.exec("INSERT INTO documents(id, body) VALUES (2, 'concurrent')");
						expectedSource = [fs.readFileSync(source), fs.readFileSync(`${source}-wal`)];
					},
				}),
			).toThrow(/source changed|fresh derivative/);

			expect(fs.existsSync(derivative)).toBe(false);
			expect([fs.readFileSync(source), fs.readFileSync(`${source}-wal`)]).toEqual(expectedSource);
		} finally {
			writer.close();
		}
	});

	// claim: issue-182-EXT-4/E2a/busy-source-aborts-without-live-changes
	// claim text: a busy source aborts the rehearsal copy without leaving a derivative or changing the source
	// claim: issue-181-EXT-1/E1a/aborts-a-busy-source-without-leaving-a-derivative
	// claim text: a busy source aborts without leaving a derivative or modifying the source
	// scenario: Scenario: Abort when derivative copying is unsafe
	//   Given a busy source
	//   When derivative creation is attempted
	//   Then the attempt aborts and requests a fresh derivative
	//   And the source artifact remains unchanged
	it("aborts a busy source without leaving a derivative", () => {
		const dir = tempDir();
		const source = path.join(dir, "source.sqlite");
		const derivative = path.join(dir, "derivative.sqlite");
		createSource(source);
		const sourceBefore = fs.readFileSync(source);
		const locker = new DatabaseSync(source);
		locker.exec("BEGIN EXCLUSIVE");

		try {
			expect(() => copySqliteArtifact(source, derivative)).toThrow(/fresh derivative/);
			expect(fs.existsSync(derivative)).toBe(false);
			expect(fs.readFileSync(source)).toEqual(sourceBefore);
		} finally {
			locker.exec("ROLLBACK");
			locker.close();
		}
	});

	// claim: issue-182-EXT-4/E2a/backup-failure-aborts-without-live-changes
	// claim text: a backup copy failure aborts and requests a fresh derivative without modifying the source
	// claim: issue-181-EXT-1/E1a/aborts-a-copy-failure-and-requests-a-fresh-derivative
	// claim text: a copy failure aborts and requests a fresh derivative without modifying the source
	// scenario: Scenario: Abort when derivative copying is unsafe
	//   Given a copy failure
	//   When derivative creation is attempted
	//   Then the attempt aborts and requests a fresh derivative
	//   And the source artifact remains unchanged
	it("aborts a copy failure and requests a fresh derivative", () => {
		const dir = tempDir();
		const source = path.join(dir, "source.sqlite");
		createSource(source);
		const beforeCopy = fs.readFileSync(source);

		expect(() => copySqliteArtifact(source, path.join(dir, "missing", "derivative.sqlite"))).toThrow(
			/fresh derivative/,
		);
		expect(fs.readFileSync(source)).toEqual(beforeCopy);
	});
});

describe("bounded fingerprint memory", () => {
	// claim: issue-181-EXT-1/E1b/bounded-fingerprint-memory
	// claim text: SQLite source fingerprints use fixed-size descriptor reads, so peak-RSS growth remains differentially bounded between 64 MiB and 585 MiB inputs
	// scenario: isolated child processes fingerprint sparse inputs and compare peak RSS without an absolute ceiling
	it("keeps peak-RSS growth differentially bounded for large artifacts", { timeout: 120_000 }, () => {
		const dir = tempDir();
		const smallSource = path.join(dir, "small.sqlite");
		const largeSource = path.join(dir, "large.sqlite");
		fs.writeFileSync(smallSource, "");
		fs.writeFileSync(largeSource, "");
		fs.truncateSync(smallSource, 64 * MIB);
		fs.truncateSync(largeSource, 585 * MIB);

		const smallPeak = measurePeakRss(smallSource, path.join(dir, "small-derivative.sqlite"));
		const largePeak = measurePeakRss(largeSource, path.join(dir, "large-derivative.sqlite"));
		const differential = largePeak - smallPeak;
		expect(
			differential,
			`peak RSS differential ${differential} bytes (small ${smallPeak}, large ${largePeak}); approved bound is 64 MiB`,
		).toBeLessThan(64 * MIB);
	});
});

describe("derivative alias isolation", () => {
	const aliasCases = ["index.host-a.sqlite", "index.host-b.sqlite"].flatMap((sourceName) =>
		[
			["main", ""],
			["WAL sidecar", "-wal"],
			["SHM sidecar", "-shm"],
			["journal sidecar", "-journal"],
			["lock", ".lock"],
			["atomic temp", ".tmp.123"],
		].map(([label, suffix]) => ({ sourceName, label, derivativeName: `${sourceName}${suffix}` })),
	);

	// claim: issue-181-EXT-13/E4/copy-rejects-artifact-aliases
	// claim text: the copy surface rejects main, WAL/SHM/journal, lock, and atomic-temp derivative aliases of its source without creating derivative files or changing source bytes
	// scenario: own- and foreign-named source artifacts use every protected alias form
	it.each(aliasCases)("rejects $sourceName $label derivative alias", ({ sourceName, derivativeName }) => {
		const dir = tempDir();
		const source = path.join(dir, sourceName);
		const derivative = `${dir}/./${derivativeName}`;
		createSource(source);
		const sourceBefore = fs.readFileSync(source);
		const mainAlias = path.resolve(derivative) === path.resolve(source);

		expect(() => copySqliteArtifact(source, derivative)).toThrow(/alias.*fresh derivative/);

		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			expect(fs.existsSync(`${derivative}${suffix}`)).toBe(mainAlias && suffix === "");
		}
		expect(fs.readFileSync(source)).toEqual(sourceBefore);
	});

	// claim: issue-181-R2-F1/symlinked-parent-cannot-alias-live-sidecars
	// claim text: a derivative reached through a symlinked parent directory must not alias a live artifact's main database or sidecars even when the lexical paths differ
	// scenario: an operator-supplied derivative path under a symlinked directory
	it("rejects derivative aliases through a symlinked parent directory", () => {
		const dir = tempDir();
		const roundsDir = path.join(dir, "rounds");
		fs.mkdirSync(roundsDir);
		const source = path.join(roundsDir, "index.host-a.sqlite");
		createSource(source);
		fs.symlinkSync(roundsDir, path.join(dir, "alias"));
		const sourceBefore = fs.readFileSync(source);

		// Main-database alias through the symlinked parent.
		expect(() => copySqliteArtifact(source, path.join(dir, "alias", "index.host-a.sqlite"))).toThrow(
			/alias.*fresh derivative/,
		);

		// The reported trigger: a sidecar-named derivative through the symlinked
		// parent must not write into the live artifact's sidecar namespace.
		expect(() => copySqliteArtifact(source, path.join(dir, "alias", "index.host-a.sqlite-shm"))).toThrow(
			/alias.*fresh derivative/,
		);
		expect(fs.existsSync(path.join(roundsDir, "index.host-a.sqlite-shm"))).toBe(false);
		expect(fs.readFileSync(source)).toEqual(sourceBefore);
	});

	// claim: issue-181-R3-F1/mixed-root-atomic-temp-alias-rejected
	// claim text: the disjointness check canonicalizes the artifact path before the temp-alias comparison, so a symlinked source cannot slip an atomic-temp derivative alias past it
	// scenario: source opened through a symlink alias while the derivative names the real directory's atomic-temp path, and the reverse direction
	it("rejects atomic-temp aliases when source and derivative roots lexically diverge", () => {
		const dir = tempDir();
		const roundsDir = path.join(dir, "rounds");
		fs.mkdirSync(roundsDir);
		const source = path.join(roundsDir, "index.host-a.sqlite");
		createSource(source);
		fs.symlinkSync(roundsDir, path.join(dir, "alias"));
		const sourceBefore = fs.readFileSync(source);

		// The reported trigger: source reached through the alias, derivative in
		// the real directory's atomic-temp namespace.
		expect(() =>
			copySqliteArtifact(
				path.join(dir, "alias", "index.host-a.sqlite"),
				path.join(roundsDir, "index.host-a.sqlite.tmp.123"),
			),
		).toThrow(/alias.*fresh derivative/);

		// Reverse direction: source in the real tree, derivative via the alias.
		expect(() => copySqliteArtifact(source, path.join(dir, "alias", "index.host-a.sqlite.tmp.456"))).toThrow(
			/alias.*fresh derivative/,
		);

		expect(fs.readdirSync(roundsDir).filter((file) => file.includes(".tmp."))).toEqual([]);
		expect(fs.readFileSync(source)).toEqual(sourceBefore);
	});

	// claim: issue-181-R2-F1/symlinked-parent-foreign-artifact-disjoint
	// claim text: the disjointness check rejects a symlinked-parent derivative aliasing a foreign protected artifact
	// scenario: a foreign artifact protected against a symlinked-parent derivative path
	it("rejects symlinked-parent aliases of foreign artifacts", () => {
		const dir = tempDir();
		const foreignDir = path.join(dir, "foreign");
		fs.mkdirSync(foreignDir);
		fs.symlinkSync(foreignDir, path.join(dir, "alias"));
		const foreign = path.join(foreignDir, "index.host-b.sqlite");

		expect(() => copySqliteArtifact(foreign, path.join(dir, "alias", "index.host-b.sqlite-wal"))).toThrow(
			/alias.*fresh derivative/,
		);
		expect(fs.existsSync(path.join(foreignDir, "index.host-b.sqlite-wal"))).toBe(false);
	});
});
