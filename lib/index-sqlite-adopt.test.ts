import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeVectorIndexLine, splitVectorIndexMetadata } from "./index-io.ts";
import {
	CONVERTED_LEGACY_NAME,
	ensureOwnIndexArtifact,
	forEachIndexLine,
	readOwnIndexSqlite,
} from "./index-sqlite-adopt.ts";
import { expandIndexSqliteArtifact } from "./index-sqlite-migrate.ts";
import {
	appendIndexRowToSqlite,
	countIndexSqliteRows,
	openOwnIndexSqlite,
	readIndexSqliteRows,
} from "./index-sqlite-write.ts";

let tempDir: string;

const HOST = { configuredHostId: "cowork" };
const OWN_ARTIFACT = "index.cowork.sqlite";

/** Write a legacy CSV file (headerless vector lines) into the rounds dir. */
function touchCsv(name: string, lines: string[]): string {
	const filePath = path.join(tempDir, name);
	fs.writeFileSync(filePath, lines.length > 0 ? `${lines.join("\n")}\n` : "");
	return filePath;
}

function csvLine(vector: number[], filePath: string, model?: string, hash?: string): string {
	return encodeVectorIndexLine(vector, filePath, model, hash);
}

function countRows(name: string): number {
	return countIndexSqliteRows(path.join(tempDir, name));
}

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-adopt-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("ensureOwnIndexArtifact — first-write import (EXT-1)", () => {
	// claim: sqlite-embedding-index-EXT-1/E1a/legacy-csv-imported-exactly-once-on-first-write
	// claim text: when a host with no SQLite artifact and a legacy CSV present performs its first write, the CSV rows are imported into the new SQLite artifact exactly once, and imported rows are equivalent to the CSV reader's output for the same file
	it("imports the legacy index.csv into the new own artifact on first write", () => {
		touchCsv("index.csv", [
			csvLine([0.1, 0.2], "aaa111.json:prompt", "m1"),
			csvLine([0.3, 0.4], "bbb222.json:response", "m1", "assumed-deadbeef"),
		]);

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.ownPath).toBe(path.join(tempDir, OWN_ARTIFACT));
		expect(result.imported).toBe(true);
		expect(result.importedRows).toBe(2);
		expect(fs.existsSync(path.join(tempDir, OWN_ARTIFACT))).toBe(true);
		// The CSV is renamed out of the read path after conversion.
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);
		const rows = readIndexSqliteRows(path.join(tempDir, OWN_ARTIFACT));
		expect(rows).toEqual([
			{ filePath: "aaa111.json:prompt", vector: [0.1, 0.2], model: "m1" },
			{ filePath: "bbb222.json:response", vector: [0.3, 0.4], model: "m1", embeddingInputHash: "assumed-deadbeef" },
		]);
	});

	it("stores imported rows' labels as the kind suffix (PR-174 F3, D-033)", () => {
		// anchor: design/decisions/033 — index_rows.label holds
		// `prompt | response | round | summary | ''`, never the round-file name.
		touchCsv("index.csv", [
			csvLine([0.1, 0.2], "aaa111.json:prompt", "m1"),
			csvLine([0.3, 0.4], "bbb222.json:round", "m1"),
			csvLine([0.5, 0.6], "ccc333.json", "m1"),
		]);

		ensureOwnIndexArtifact(tempDir, HOST);

		const db = new DatabaseSync(path.join(tempDir, OWN_ARTIFACT), { allowExtension: true, readOnly: true });
		try {
			const rows = db.prepare("SELECT file_path, label FROM index_rows ORDER BY file_path").all() as {
				file_path: string;
				label: string;
			}[];
			expect(rows.map((row) => [row.file_path, row.label])).toEqual([
				["aaa111.json:prompt", "prompt"],
				["bbb222.json:round", "round"],
				["ccc333.json", ""],
			]);
		} finally {
			db.close();
		}
	});

	it("imports the host's own CSV-format shard index.<hostId> on first write", () => {
		touchCsv("index.cowork", [csvLine([0.5, 0.5], "ccc333.json:prompt", "m1")]);

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.imported).toBe(true);
		expect(result.renamedTo).toBe("index.cowork.converted");
		expect(fs.existsSync(path.join(tempDir, "index.cowork"))).toBe(false);
		expect(countRows(OWN_ARTIFACT)).toBe(1);
	});

	it("imports rows equivalent to the CSV reader's parse output for the same file", () => {
		const lines = [
			csvLine([0.1, 0.2, 0.3], "aaa111.json:prompt", "text-embedding-3-small"),
			csvLine([0.4, 0.5], "bbb222.json:response"),
			csvLine([0.6, 0.7], "ccc333.json:round", "text-embedding-3-small", "stamp-1"),
			csvLine([-1, 0], "ddd444.json:prompt", "m1", "assumed-cafe"),
		];
		const csvPath = touchCsv("index.csv", lines);

		// An independent parse of the documented CSV line format (base64url
		// vector, then the metadata columns), captured before conversion
		// renames the CSV out of the read path.
		const reference: Array<{ filePath: string; vector: number[]; model?: string; embeddingInputHash?: string }> = [];
		forEachIndexLine(csvPath, fs, (line) => {
			const comma = line.indexOf(",");
			const vector = JSON.parse(Buffer.from(line.slice(0, comma), "base64url").toString("utf-8")) as number[];
			const { filePath, model, embeddingInputHash } = splitVectorIndexMetadata(line.slice(comma + 1));
			reference.push({
				filePath,
				vector,
				...(model !== undefined ? { model } : {}),
				...(embeddingInputHash !== undefined ? { embeddingInputHash } : {}),
			});
		});

		ensureOwnIndexArtifact(tempDir, HOST);

		expect(readOwnIndexSqlite(tempDir, HOST)).toEqual(reference);
	});

	it("skips corrupt lines with a warning, matching the CSV reader's tolerance", () => {
		const warnings: string[] = [];
		touchCsv("index.csv", [
			csvLine([0.1], "aaa111.json:prompt", "m1"),
			"not-a-valid-line,,,",
			csvLine([0.2], "bbb222.json:prompt", "m1"),
		]);

		const result = ensureOwnIndexArtifact(tempDir, HOST, (message) => warnings.push(message));

		expect(result.importedRows).toBe(2);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("Skipping corrupt index row");
	});

	it("imports a multi-host CSV without dedupe — read-time dedupe is preserved (OI-4)", () => {
		// The same round embedded under two models exists as two CSV rows; the
		// importer keeps both (dedupe is a read-time concern, OI-4).
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1"), csvLine([0.2], "aaa111.json:prompt", "m2")]);

		ensureOwnIndexArtifact(tempDir, HOST);

		expect(countRows(OWN_ARTIFACT)).toBe(2);
	});

	it("imports nothing and creates an empty artifact when no legacy CSV exists", () => {
		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.imported).toBe(false);
		expect(result.importedRows).toBe(0);
		expect(fs.existsSync(path.join(tempDir, OWN_ARTIFACT))).toBe(true);
		expect(countRows(OWN_ARTIFACT)).toBe(0);
	});
});

describe("import exactly once (import-once guard)", () => {
	it("a second ensure after conversion does not re-import or duplicate rows", () => {
		touchCsv("index.csv", [csvLine([0.1, 0.2], "aaa111.json:prompt", "m1")]);
		ensureOwnIndexArtifact(tempDir, HOST);

		const second = ensureOwnIndexArtifact(tempDir, HOST);

		expect(second.imported).toBe(false);
		expect(second.importedRows).toBe(0);
		expect(countRows(OWN_ARTIFACT)).toBe(1);
	});

	it("a new row appended after the import coexists with the imported rows", () => {
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1")]);
		ensureOwnIndexArtifact(tempDir, HOST);

		// The caller's first write continues with its own append after
		// ensureOwnIndexArtifact returns (flow unit-004).
		appendIndexRowToSqlite(tempDir, { filePath: "eee555.json:prompt", vector: [0.9], model: "m1" }, HOST);

		expect(countRows(OWN_ARTIFACT)).toBe(2);
	});

	it("a concurrent second writer that sees the committed artifact skips the import (interleaving 1)", () => {
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1"), csvLine([0.2], "bbb222.json:prompt", "m1")]);

		// Writer A performs the first write: import + marker commit, CSV renamed.
		const first = ensureOwnIndexArtifact(tempDir, HOST);
		expect(first.imported).toBe(true);

		// Writer B (the process that saw no artifact a moment earlier) now runs
		// its own ensure: the artifact exists, so SQLite-wins — no import, no
		// duplicate rows, no CSV touched.
		const second = ensureOwnIndexArtifact(tempDir, HOST);

		expect(second.imported).toBe(false);
		expect(second.importedRows).toBe(0);
		expect(countRows(OWN_ARTIFACT)).toBe(2);
	});
});

describe("SQLite artifact wins over legacy CSV (EXT-2)", () => {
	// claim: sqlite-embedding-index-EXT-2/E1b/sqlite-artifact-wins-and-csv-is-never-read-again
	// claim text: when both a legacy CSV and a converted SQLite artifact are present, any read or write uses the SQLite artifact and the CSV is never read again by that host
	it("renames index.csv out of the read path after conversion", () => {
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1")]);
		ensureOwnIndexArtifact(tempDir, HOST);

		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);
	});

	it("a foreign host's ensure imports the shared index.csv and renames it for everyone", () => {
		// A host with no own shard and no own artifact may claim the shared
		// index.csv (D-024: only an own shard is never claimed by another
		// host). After its conversion the CSV is out of the read path.
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1")]);

		const other = ensureOwnIndexArtifact(tempDir, { configuredHostId: "other-host" });

		expect(other.imported).toBe(true);
		expect(other.renamedTo).toBe(CONVERTED_LEGACY_NAME);
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(countIndexSqliteRows(path.join(tempDir, "index.other-host.sqlite"))).toBe(1);
	});

	it("a host with its own CSV shard never imports the shared index.csv (D-024 guard)", () => {
		touchCsv("index.cowork", [csvLine([0.5], "own.json:prompt", "m1")]);
		touchCsv("index.csv", [csvLine([0.1], "foreign.json:prompt", "m1")]);

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.importedRows).toBe(1);
		expect(readOwnIndexSqlite(tempDir, HOST)).toEqual([{ filePath: "own.json:prompt", vector: [0.5], model: "m1" }]);
		// The shared index.csv is not this host's to claim: untouched.
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(true);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(false);
	});

	it("readOwnIndexSqlite serves the artifact and never the CSV (SQLite-wins)", () => {
		touchCsv("index.csv", [csvLine([0.1, 0.2], "aaa111.json:prompt", "m1")]);
		ensureOwnIndexArtifact(tempDir, HOST);

		const rows = readOwnIndexSqlite(tempDir, HOST);

		expect(rows).toEqual([{ filePath: "aaa111.json:prompt", vector: [0.1, 0.2], model: "m1" }]);
		// The CSV is gone from the read path — a CSV-only read finds nothing.
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
	});

	// claim: issue-182-SC-5/3/own-full-row-reads-use-derived-vectors
	// claim text: own full-row reads return derived values with metadata and hashes intact
	// claim: issue-182-BR-8/BVR-4/own-full-row-parity-is-rounding-only
	// claim text: own full-row identities and metadata are preserved with accepted float32 rounding
	it("readOwnIndexSqlite uses derived vectors for expanded artifacts", () => {
		appendIndexRowToSqlite(
			tempDir,
			{
				filePath: "expanded.json:prompt",
				vector: [0.1, 0.2],
				model: "m1",
				embeddingInputHash: "hash-expanded",
			},
			HOST,
		);
		expect(expandIndexSqliteArtifact(path.join(tempDir, OWN_ARTIFACT)).schemaAdded).toBe(true);

		expect(readOwnIndexSqlite(tempDir, HOST)).toEqual([
			{
				filePath: "expanded.json:prompt",
				vector: [Math.fround(0.1), Math.fround(0.2)],
				model: "m1",
				embeddingInputHash: "hash-expanded",
			},
		]);
	});

	it("readOwnIndexSqlite preserves vectors and hashes for legacy and current models", () => {
		touchCsv("index.csv", [
			csvLine([0.1, 0.2], "legacy.json:prompt", "", "hash-legacy"),
			csvLine([0.3], "current.json:response", "m1", "hash-current"),
		]);
		ensureOwnIndexArtifact(tempDir, HOST);

		const rows = readOwnIndexSqlite(tempDir, HOST);

		expect(rows).toHaveLength(2);
		expect(rows).toEqual(
			expect.arrayContaining([
				{
					filePath: "legacy.json:prompt",
					vector: [0.1, 0.2],
					embeddingInputHash: "hash-legacy",
				},
				{
					filePath: "current.json:response",
					vector: [0.3],
					model: "m1",
					embeddingInputHash: "hash-current",
				},
			]),
		);
	});

	it("the CSV stays byte-identical until conversion commits", () => {
		const csvPath = touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1")]);
		const before = fs.readFileSync(csvPath);

		ensureOwnIndexArtifact(tempDir, HOST);

		// After conversion the original name is gone; the content lives on
		// under the converted name, byte-identical.
		expect(fs.existsSync(csvPath)).toBe(false);
		expect(fs.readFileSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toEqual(before);
	});
});

describe("forEachIndexLine chunked reads (importer vocabulary)", () => {
	it("yields every line even when chunks split mid-line", () => {
		const csvPath = touchCsv("index.csv", [
			csvLine([0.1], "aaa111.json:prompt", "m1"),
			csvLine([0.2], "bbb222.json:prompt", "m1"),
			csvLine([0.3], "ccc333.json:prompt", "m1"),
		]);

		const seen: string[] = [];
		// A tiny chunk size forces chunk boundaries inside every line.
		forEachIndexLine(csvPath, fs, (line) => seen.push(line), 8);

		expect(seen).toHaveLength(3);
		expect(seen.map((line) => splitVectorIndexMetadata(line.slice(line.indexOf(",") + 1)).filePath)).toEqual([
			"aaa111.json:prompt",
			"bbb222.json:prompt",
			"ccc333.json:prompt",
		]);
	});
});

describe("EXT-1 ordering — extension-append-first, script-second (PR-174 F1)", () => {
	// The review's stranding repro: the extension appends before any script
	// runs. Before the fix the append created a bare artifact (no
	// import_marker) and every later ensure hit the SQLite-wins early return —
	// the legacy corpus was stranded forever. The production append now routes
	// through ensureOwnIndexArtifact first.
	it("an extension append as the host's first write adopts the legacy CSV", async () => {
		touchCsv("index.csv", [csvLine([0.9, 0.8], "oldround.json:prompt", "m1")]);
		// ROUNDS_DIR and the host id resolve from the env at module load —
		// pin both before importing the extension (the startup-backfill
		// pattern). HOST ("cowork") keeps the artifact name stable.
		process.env.SEMBLR_ROUNDS_DIR = tempDir;
		process.env.SEMBLR_HOST_ID = HOST.configuredHostId;
		const { appendToIndex } = await import("../src/semblr.ts");

		// The extension's first write of this host: a completed round appends.
		appendToIndex("newround.json:prompt", [0.4, 0.5], "m1");

		// The append itself adopted the corpus: both rows are in the own
		// artifact and the legacy CSV is renamed out of the read path.
		expect(
			readIndexSqliteRows(path.join(tempDir, OWN_ARTIFACT))
				.map((row) => row.filePath)
				.sort(),
		).toEqual(["newround.json:prompt", "oldround.json:prompt"]);
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);

		// Script-second: the ensure finds the marker — the import ran exactly once.
		const result = ensureOwnIndexArtifact(tempDir, HOST);
		expect(result.imported).toBe(false);
		expect(result.importedRows).toBe(0);
	});
});

describe("marker-based fast path (PR-174 R2.F1)", () => {
	// The old SQLite-wins early return keyed on artifact health alone: a bare
	// artifact (no import_marker — the state the pre-fix import-claude-code
	// left behind) stranded the legacy CSV forever. The fast path now keys on
	// the marker: healthy AND marked early-returns; healthy but unmarked
	// falls through to the exactly-once import.
	it("a healthy but markerless artifact adopts the stranded legacy CSV on the next ensure", () => {
		// The write path (openOwnIndexSqlite/appendIndexRowToSqlite) creates the
		// artifact WITHOUT the import_marker table — exactly the bare-artifact
		// state the pre-fix script left behind.
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1")]);
		openOwnIndexSqlite(tempDir, HOST);

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.imported).toBe(true);
		expect(result.importedRows).toBe(1);
		expect(readOwnIndexSqlite(tempDir, HOST)).toEqual([
			{ filePath: "aaa111.json:prompt", vector: [0.1], model: "m1" },
		]);
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);
	});

	it("a healthy AND marked artifact keeps the early return — a later CSV is never touched", () => {
		ensureOwnIndexArtifact(tempDir, HOST); // creates the marked artifact (no CSV yet)

		touchCsv("index.csv", [csvLine([0.9], "stranded.json:prompt", "m1")]);

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.imported).toBe(false);
		expect(result.importedRows).toBe(0);
		expect(countRows(OWN_ARTIFACT)).toBe(0);
		// SQLite-wins holds for marked artifacts: the CSV is untouched.
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(true);
	});

	it("the PR finding's state — a bare artifact from the import script's first write — is recovered", () => {
		// PR-174 R2.F1 exact repro: the pre-fix import-claude-code wrote its
		// first row through the write path, creating a bare artifact (no
		// import_marker) while the legacy corpus sat beside it. Reproduce that
		// artifact state through the same write path the pre-fix script used —
		// the script-side hole itself is closed by unit-001 (and protected by
		// its regression test), so the finding's end state is reconstructed
		// rather than produced by running the script again.
		touchCsv("index.csv", [csvLine([0.2], "aaa111.json:prompt", "m1")]);
		appendIndexRowToSqlite(tempDir, { filePath: "session-round.json:prompt", vector: [0.9], model: "m1" }, HOST);

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.imported).toBe(true);
		expect(result.importedRows).toBe(1);
		expect(
			readIndexSqliteRows(path.join(tempDir, OWN_ARTIFACT))
				.map((row) => row.filePath)
				.sort(),
		).toEqual(["aaa111.json:prompt", "session-round.json:prompt"]);
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);
	});

	it("a bare artifact with no CSV is marked in place — nothing to import", () => {
		openOwnIndexSqlite(tempDir, HOST); // bare artifact, no legacy CSV

		const result = ensureOwnIndexArtifact(tempDir, HOST);

		expect(result.imported).toBe(false);
		expect(result.importedRows).toBe(0);
		expect(countRows(OWN_ARTIFACT)).toBe(0);
		// The fall-through marked the artifact, so the next ensure takes the
		// cheap marked fast path.
		const second = ensureOwnIndexArtifact(tempDir, HOST);
		expect(second.imported).toBe(false);
	});
});

describe("ensureOwnIndexArtifact — import-connection serialization (PR-174 R3.F2)", () => {
	// claim: sqlite-embedding-index-EXT-1/E1a/loser-waits-and-skips-via-in-transaction-marker-recheck
	// claim text: when two adopters race on the first write, the loser waits on the busy timeout instead of failing immediately, and once it holds the write lock it re-checks the import marker inside its transaction and skips the import — the legacy corpus is imported exactly once
	it("waits on a held write lock instead of failing immediately with database-is-locked", () => {
		const ownPath = path.join(tempDir, OWN_ARTIFACT);
		const holder = new DatabaseSync(ownPath, { allowExtension: true });
		holder.exec("BEGIN IMMEDIATE");
		try {
			const busyMs = 300;
			// Force the absent-artifact path (the holder's open created the file):
			// ensureOwnIndexArtifact must open its own connection and try to write
			// against the held lock, where busy_timeout makes it wait.
			const fsImpl = {
				...fs,
				existsSync: (p: string) => (p === ownPath ? false : fs.existsSync(p)),
			};
			const started = Date.now();
			expect(() => ensureOwnIndexArtifact(tempDir, { ...HOST, fsImpl, importBusyTimeoutMs: busyMs })).toThrow(
				/database is locked/i,
			);
			// The wait itself is the regression guard: without the busy timeout the
			// failure arrives immediately (< 100ms even for large busy values).
			expect(Date.now() - started).toBeGreaterThanOrEqual(busyMs - 100);
		} finally {
			holder.exec("ROLLBACK");
			holder.close();
		}
	});

	it("skips the import when the winner's marker lands between the pre-check and BEGIN IMMEDIATE", () => {
		// Deterministic interleaving of the race's loser-skips half (PR-174 R4.F2):
		// ensureOwnIndexArtifact probes the CSV candidates through fsImpl between
		// its pre-transaction marker check and BEGIN IMMEDIATE. Inject the winner's
		// commit into exactly that window — when the legacy CSV path is probed, a
		// second connection writes the marker and the imported row in one
		// transaction and renames the CSV, what a winner committing while this
		// process was en route to BEGIN IMMEDIATE would have left behind. The
		// loser's in-transaction re-check must then skip the import: no second
		// import, no duplicate row, no rename of its own.
		touchCsv("index.csv", [csvLine([0.1], "aaa111.json:prompt", "m1")]);
		const legacyCsv = path.join(tempDir, "index.csv");
		let winnerCommitted = false;
		const fsImpl = {
			...fs,
			existsSync: (p: string) => {
				if (!winnerCommitted && p === legacyCsv) {
					winnerCommitted = true;
					const winner = new DatabaseSync(path.join(tempDir, OWN_ARTIFACT), { allowExtension: true });
					try {
						winner.exec("BEGIN IMMEDIATE");
						winner
							.prepare(
								`INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash)
								 VALUES (?, ?, ?, ?, ?)`,
							)
							.run("aaa111.json:prompt", "prompt", "m1", JSON.stringify([0.1]), null);
						winner
							.prepare("INSERT INTO import_marker (id, imported_at, legacy_name) VALUES (1, ?, ?)")
							.run(new Date().toISOString(), CONVERTED_LEGACY_NAME);
						winner.exec("COMMIT");
					} finally {
						winner.close();
					}
					// The winner's post-commit step: the CSV leaves the read path.
					fs.renameSync(legacyCsv, path.join(tempDir, CONVERTED_LEGACY_NAME));
					return fs.existsSync(p);
				}
				return fs.existsSync(p);
			},
		};

		const result = ensureOwnIndexArtifact(tempDir, { ...HOST, fsImpl });

		// The interleaving actually fired — without this guard the test could pass
		// vacuously if the fsImpl call order changed.
		expect(winnerCommitted).toBe(true);
		expect(result.imported).toBe(false);
		expect(result.importedRows).toBe(0);
		// Exactly once: only the winner's row, no loser duplicate.
		expect(readOwnIndexSqlite(tempDir, HOST)).toEqual([
			{ filePath: "aaa111.json:prompt", vector: [0.1], model: "m1" },
		]);
		// The skipped import renames nothing itself — the winner owns the rename.
		expect(fs.existsSync(legacyCsv)).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);
	});
});
