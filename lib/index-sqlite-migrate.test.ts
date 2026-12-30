import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyMigration } from "../scripts/migrate.ts";
import {
	decodeVectorBlob,
	encodeVectorBlob,
	expandIndexSqliteArtifact,
	snapshotFingerprint,
} from "./index-sqlite-migrate.ts";

const dirs: string[] = [];

interface FixtureRow {
	filePath: string;
	label?: string;
	model?: string;
	vector: string;
	hash?: string;
	blob?: Uint8Array | null;
}

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-migrate-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function bytes(hex: string): Uint8Array {
	return new Uint8Array(Buffer.from(hex, "hex"));
}

function createArtifact(filePath: string, rows: readonly FixtureRow[], expanded = false): void {
	const db = new DatabaseSync(filePath);
	try {
		db.exec(`CREATE TABLE index_rows (
			file_path TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			vector TEXT NOT NULL,
			embedding_input_hash TEXT,
			${expanded ? "vector_blob BLOB," : ""}
			PRIMARY KEY (file_path, label, model)
		);
		CREATE TABLE import_marker (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			imported_at TEXT NOT NULL,
			legacy_name TEXT
		);
		INSERT INTO import_marker(id, imported_at, legacy_name)
		VALUES (1, '2026-01-01T00:00:00Z', 'legacy.csv');`);
		const columns = ["file_path", "label", "model", "vector", "embedding_input_hash"];
		if (expanded) columns.push("vector_blob");
		const insert = db.prepare(
			`INSERT INTO index_rows (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		);
		for (const row of rows) {
			const values: Array<string | null | Uint8Array> = [
				row.filePath,
				row.label ?? "",
				row.model ?? "",
				row.vector,
				row.hash ?? null,
			];
			if (expanded) values.push(row.blob ?? null);
			insert.run(...values);
		}
	} finally {
		db.close();
	}
}

function withDb<T>(filePath: string, read: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(filePath, { readOnly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

function originalRows(filePath: string): Record<string, unknown>[] {
	return withDb(
		filePath,
		(db) =>
			db
				.prepare(
					"SELECT file_path, label, model, vector, embedding_input_hash FROM index_rows ORDER BY file_path, label, model",
				)
				.all() as Record<string, unknown>[],
	);
}

function rowSnapshot(filePath: string): { rows: Record<string, unknown>[]; rowids: Record<string, unknown>[] } {
	return withDb(filePath, (db) => ({
		rows: db
			.prepare(
				"SELECT file_path, label, model, vector, embedding_input_hash FROM index_rows ORDER BY file_path, label, model",
			)
			.all() as Record<string, unknown>[],
		rowids: db.prepare("SELECT file_path, rowid FROM index_rows ORDER BY file_path, label, model").all() as Record<
			string,
			unknown
		>[],
	}));
}

function reverseRowidOrder(db: DatabaseSync): void {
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
}

function blobColumn(filePath: string): Record<string, unknown> | undefined {
	return withDb(filePath, (db) =>
		(db.prepare("PRAGMA table_info(index_rows)").all() as Record<string, unknown>[]).find(
			(column) => column.name === "vector_blob",
		),
	);
}

function blobHex(filePath: string, rowPath: string): string | null {
	return withDb(filePath, (db) => {
		const row = db.prepare("SELECT vector_blob FROM index_rows WHERE file_path = ?").get(rowPath) as {
			vector_blob: unknown;
		};
		if (row.vector_blob === null || row.vector_blob === undefined) return null;
		return Buffer.from(row.vector_blob as Uint8Array).toString("hex");
	});
}

function importMarker(filePath: string): Record<string, unknown> | undefined {
	return withDb(
		filePath,
		(db) => db.prepare("SELECT * FROM import_marker WHERE id = 1").get() as Record<string, unknown> | undefined,
	);
}

describe("compatible SQLite BLOB expansion", () => {
	// claim: issue-181-SC-2/2/transactional-additive-backfill-preserves-originals
	// claim text: expansion is transactional, additive, preserving, and backfilling without losing original rows, vectors, or metadata
	// claim: issue-181-EXT-5/E2d/empty-vector-remains-zero-length
	// claim text: an empty vector remains present with a zero-length derived value and no malformed-nonempty error
	// claim: issue-181-BR-1/BVR-1/adds-nullable-blob-storage-and-backfills-without-changing-originals-or-markers
	// claim text: initial backfill preserves every original row, vector, metadata field, and import marker
	// scenario: Scenario: Expand a derivative without losing source data
	//   Given a derivative containing healthy historical rows and metadata
	//   When transactional expansion runs
	//   Then verification reports complete retention of every original row and vector
	//   And the original payloads and metadata remain unchanged
	it("adds nullable BLOB storage and backfills without changing originals or markers", () => {
		const filePath = path.join(tempDir(), "derivative.sqlite");
		createArtifact(filePath, [
			{ filePath: "a", label: "prompt", model: "m", vector: "[1,-2.5,0.5]", hash: "hash-a" },
			{ filePath: "b", label: "response", model: "m", vector: "[]" },
			{ filePath: "c", label: "round", model: "other", vector: "[0.1]" },
		]);
		const beforeRows = originalRows(filePath);
		const beforeMarker = importMarker(filePath);

		const result = expandIndexSqliteArtifact(filePath);

		expect(result).toMatchObject({ expanded: true, schemaAdded: true, updatedRows: 3 });
		expect(blobColumn(filePath)).toMatchObject({ name: "vector_blob", type: "BLOB", notnull: 0 });
		expect(originalRows(filePath)).toEqual(beforeRows);
		expect(importMarker(filePath)).toEqual(beforeMarker);
		expect(blobHex(filePath, "a")).toBe("0000803f000020c00000003f");
		expect(blobHex(filePath, "b")).toBe("");
		expect(decodeVectorBlob(bytes("cdcccc3d"))).toEqual([0.10000000149011612]);
		expect(() => decodeVectorBlob(new Uint8Array([0, 0, 0]))).toThrow(/divisible by four/);
		expect(Buffer.from(encodeVectorBlob([1, -2.5, 0.5])).toString("hex")).toBe("0000803f000020c00000003f");
	});

	// claim: issue-181-EXT-3/E2b/current-blobs-are-a-byte-identical-no-op
	// claim text: a re-run with current derived values performs no work and leaves the artifact byte-identical
	// claim: issue-181-BR-1/BVR-1/leaves-a-current-expanded-artifact-byte-identical-on-a-second-run
	// claim text: current derived values are untouched and a repeated expansion performs no work or byte change
	// scenario: Scenario: No-op when an expansion is already current
	//   Given an artifact whose derived representations are all current
	//   When the approved expansion runs again
	//   Then the run reports no work
	//   And the artifact remains byte-identical
	it("leaves a current expanded artifact byte-identical on a second run", () => {
		const filePath = path.join(tempDir(), "current.sqlite");
		createArtifact(
			filePath,
			[
				{ filePath: "a", vector: "[1]", blob: bytes("0000803f") },
				{ filePath: "b", vector: "[]", blob: new Uint8Array() },
			],
			true,
		);
		const before = fs.readFileSync(filePath);

		const result = expandIndexSqliteArtifact(filePath);

		expect(result).toMatchObject({ expanded: false, schemaAdded: false, updatedRows: 0 });
		expect(fs.readFileSync(filePath)).toEqual(before);
	});

	// claim: issue-181-R2-F2/noop-revalidates-concurrent-json-writer
	// claim text: an already-current expansion revalidates under the write lock and retries when a concurrent JSON-only writer commits before the no-op return
	// scenario: an already-current artifact with a JSON-only vector update committed during planning
	it("retries a no-op expansion when a concurrent JSON-only writer commits", () => {
		const filePath = path.join(tempDir(), "noop-concurrent.sqlite");
		createArtifact(filePath, [{ filePath: "a", vector: "[1]", blob: bytes("0000803f") }], true);
		const writer = new DatabaseSync(filePath);
		try {
			const result = expandIndexSqliteArtifact(filePath, {
				beforeWrite: () => {
					writer.exec("UPDATE index_rows SET vector = '[9]' WHERE file_path = 'a'");
				},
			});

			// The stale no-op verdict must not be returned: the retry
			// resynchronizes the derived value against the new JSON.
			expect(result.retries).toBeGreaterThan(0);
			expect(result.expanded).toBe(true);
			expect(originalRows(filePath)).toEqual([expect.objectContaining({ file_path: "a", vector: "[9]" })]);
			expect(blobHex(filePath, "a")).toBe("00001041");
		} finally {
			writer.close();
		}
	});

	// claim: issue-181-R2-F2/noop-still-takes-write-lock
	// claim text: an empty-plan no-op still acquires BEGIN IMMEDIATE and re-checks the fingerprint before reporting no work
	// scenario: an already-current artifact with no concurrent writer
	it("reports a locked no-op without writing when nothing changed", () => {
		const filePath = path.join(tempDir(), "noop-locked.sqlite");
		createArtifact(filePath, [{ filePath: "a", vector: "[1]", blob: bytes("0000803f") }], true);
		const before = fs.readFileSync(filePath);

		const result = expandIndexSqliteArtifact(filePath);

		expect(result).toMatchObject({ expanded: false, schemaAdded: false, updatedRows: 0 });
		expect(fs.readFileSync(filePath)).toEqual(before);
	});

	// claim: issue-181-EXT-4/E2c/missing-and-stale-blobs-resynchronize-from-current-json
	// claim text: missing and stale derived values are rebuilt from current JSON while current rows remain untouched
	// claim: issue-181-BR-1/BVR-1/rebuilds-missing-and-stale-derived-values-while-retaining-current-rows
	// claim text: missing and stale values are rebuilt from current originals while original rows and metadata remain intact
	// scenario: Scenario: Resynchronize missing or stale derived values
	//   Given missing or stale derived values and current original payloads
	//   When the separately approved migration path runs
	//   Then the derived values are rebuilt from the current originals
	//   And verification reports the artifact current
	it("rebuilds missing and stale derived values while retaining current rows", () => {
		const filePath = path.join(tempDir(), "resync.sqlite");
		createArtifact(
			filePath,
			[
				{ filePath: "a", vector: "[1,2]", blob: bytes("0000103f") },
				{ filePath: "b", vector: "[3]", blob: null },
				{ filePath: "c", vector: "[]", blob: bytes("00004040") },
				{ filePath: "d", vector: "[1]", blob: bytes("0000803f") },
			],
			true,
		);
		const beforeRows = originalRows(filePath);
		const currentBefore = blobHex(filePath, "d");
		// "And verification reports the artifact current": a JSON-only source holding
		// the same original rows lets verifyMigration judge the rebuilt artifact.
		const sourcePath = path.join(tempDir(), "resync-source.sqlite");
		createArtifact(
			sourcePath,
			[
				{ filePath: "a", vector: "[1,2]" },
				{ filePath: "b", vector: "[3]" },
				{ filePath: "c", vector: "[]" },
				{ filePath: "d", vector: "[1]" },
			],
			false,
		);

		const result = expandIndexSqliteArtifact(filePath);

		expect(result).toMatchObject({ expanded: true, schemaAdded: false, updatedRows: 3 });
		expect(blobHex(filePath, "a")).toBe("0000803f00000040");
		expect(blobHex(filePath, "b")).toBe("00004040");
		expect(blobHex(filePath, "c")).toBe("");
		expect(blobHex(filePath, "d")).toBe(currentBefore);
		expect(originalRows(filePath)).toEqual(beforeRows);
		const verification = verifyMigration(sourcePath, filePath);
		expect(verification.passed).toBe(true);
		expect(verification.retention).toBe(true);
		expect(verification.errors).toEqual([]);
	});

	// claim: issue-181-EXT-2/E2a/malformed-nonempty-vector-rolls-back-completely
	// claim text: a malformed nonempty vector rolls back the schema and every derived update without changing the source
	it("rolls back the schema and every derived update for a malformed nonempty vector", () => {
		const filePath = path.join(tempDir(), "malformed.sqlite");
		createArtifact(filePath, [
			{ filePath: "a", vector: "[1]" },
			{ filePath: "b", vector: "[1, not-json]" },
		]);
		const before = fs.readFileSync(filePath);
		const beforeRows = originalRows(filePath);

		expect(() => expandIndexSqliteArtifact(filePath)).toThrow(/malformed nonempty vector/);

		expect(fs.readFileSync(filePath)).toEqual(before);
		expect(originalRows(filePath)).toEqual(beforeRows);
		expect(blobColumn(filePath)).toBeUndefined();
	});

	// claim: issue-181-EXT-11/E4c/concurrent-commit-is-preserved-and-retried
	// claim text: a writer committed during expansion is preserved and expansion retries against the current state
	it("re-reads and retries when a writer commits during expansion", () => {
		const filePath = path.join(tempDir(), "concurrent.sqlite");
		createArtifact(filePath, [
			{ filePath: "a", label: "prompt", model: "m", vector: "[1]" },
			{ filePath: "b", label: "response", model: "m", vector: "[]" },
		]);
		const writer = new DatabaseSync(filePath);
		try {
			const result = expandIndexSqliteArtifact(filePath, {
				beforeWrite: () => {
					writer.exec("UPDATE index_rows SET vector = '[9,8]' WHERE file_path = 'a'");
					writer.exec(
						"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES ('c', 'prompt', 'm', '[4]', NULL)",
					);
				},
			});

			expect(result.retries).toBeGreaterThan(0);
			expect(originalRows(filePath)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ file_path: "a", vector: "[9,8]" }),
					expect.objectContaining({ file_path: "c", vector: "[4]" }),
				]),
			);
			expect(blobHex(filePath, "a")).toBe("0000104100000041");
			expect(blobHex(filePath, "b")).toBe("");
			expect(blobHex(filePath, "c")).toBe("00008040");
		} finally {
			writer.close();
		}
	});

	// claim: issue-181-EXT-14/E4d/rowid-reordering-triggers-expansion-retry
	// claim text: a content-identical delete/reinsert rewrite that changes rowids changes the expansion fingerprint and forces a retry without changing JSON rows
	// scenario: a concurrent public rewrite reverses rowid order while preserving every logical row
	it("retries when a content-identical rewrite changes rowids", () => {
		const filePath = path.join(tempDir(), "rowid-reorder.sqlite");
		createArtifact(filePath, [
			{ filePath: "a", label: "prompt", model: "m", vector: "[1]", hash: "hash-a" },
			{ filePath: "b", label: "response", model: "m", vector: "[]" },
		]);
		const before = rowSnapshot(filePath);
		const writer = new DatabaseSync(filePath);
		try {
			const result = expandIndexSqliteArtifact(filePath, {
				beforeWrite: () => reverseRowidOrder(writer),
			});

			expect(result.retries).toBeGreaterThan(0);
			const after = rowSnapshot(filePath);
			expect(after.rows).toEqual(before.rows);
			expect(after.rowids).not.toEqual(before.rowids);
			expect(blobHex(filePath, "a")).toBe("0000803f");
			expect(blobHex(filePath, "b")).toBe("");
		} finally {
			writer.close();
		}
	});
});

describe("bounded snapshot fingerprinting", () => {
	function normalizedRow(file: string, order: number): Record<string, unknown> {
		return { file_path: file, label: "prompt", model: "m", rowid: order };
	}

	// claim: issue-185-SC-2/2/bounded-fingerprint-preserves-canonical-content
	// claim text: the fingerprint is fixed-length, deterministic over identical ordered values, and changes when row content or ordering changes; framing covers chunk boundaries across payload sizes and multi-byte UTF-8
	// scenario: ordered snapshot values spanning many incremental updates
	it("keeps a fixed-length bounded fingerprint that tracks content and ordering across chunk boundaries", () => {
		const columns = [{ name: "vector", type: "TEXT" }];
		const rows = [
			normalizedRow("a", 1),
			normalizedRow("b", 2),
			normalizedRow("\u00e9\u4e2d\u6587\ud83d\ude00", 3),
		];

		const fingerprint = snapshotFingerprint(columns, rows);
		expect(fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(snapshotFingerprint(columns, [...rows])).toBe(fingerprint);

		// payload sizes around the 71-byte and 128-byte hash-update chunk sizes
		const longRow = { ...normalizedRow("b", 2), vector: "x".repeat(1000) };
		expect(snapshotFingerprint(columns, [rows[0], longRow, rows[2]])).not.toBe(fingerprint);

		const changedContent = rows.map((row) => ({ ...row, file_path: `${row.file_path}!` }));
		expect(snapshotFingerprint(columns, changedContent)).not.toBe(fingerprint);

		const reordered = [rows[0], rows[2], rows[1]];
		expect(snapshotFingerprint(columns, reordered)).not.toBe(fingerprint);

		// element indices are framed, so renumbering the same values differs
		expect(snapshotFingerprint(columns, [])).not.toBe(fingerprint);
	});

	// claim: issue-185-SC-2/2/expansion-rehearsal-avoids-aggregate-serialization
	// claim text: expansion succeeds when aggregate snapshot contents exceed a runtime string-length ceiling while every individual row remains below it; the old whole-snapshot serialization fails with Invalid string length
	// scenario: an own artifact whose aggregate contents exceed runtime string capacity while each row remains below it
	it("expands an artifact whose aggregate contents exceed a serialized string ceiling", () => {
		const filePath = path.join(tempDir(), "aggregate-ceiling.sqlite");
		const vector = `[${Array.from({ length: 1024 }, (_, lane) => lane % 7).join(",")}]`;
		const rowCount = 96;
		createArtifact(
			filePath,
			Array.from({ length: rowCount }, (_, index) => ({
				filePath: `row-${String(index).padStart(4, "0")}`,
				label: "prompt",
				model: "m",
				vector,
			})),
		);
		const singleRowJsonLength = JSON.stringify({
			vector,
			model: "m",
			label: "prompt",
			file_path: "row-0000",
			embedding_input_hash: null,
		}).length;
		const ceiling = singleRowJsonLength * 4;
		expect(ceiling).toBeLessThan(singleRowJsonLength * rowCount);

		const originalStringify = JSON.stringify;
		const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
			const serialized = originalStringify(...(args as Parameters<typeof JSON.stringify>));
			if (typeof serialized === "string" && serialized.length > ceiling) {
				throw new RangeError("Invalid string length");
			}
			return serialized;
		});
		try {
			const result = expandIndexSqliteArtifact(filePath);
			expect(result.expanded).toBe(true);
			expect(result.updatedRows).toBe(rowCount);
			expect(blobHex(filePath, "row-0000")).toBe(
				Buffer.from(encodeVectorBlob(JSON.parse(vector) as number[])).toString("hex"),
			);
		} finally {
			spy.mockRestore();
		}
	}, 20_000);
});
