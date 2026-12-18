import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	appendIndexRowsToSqlite,
	appendIndexRowToSqlite,
	countIndexSqliteRows,
	openOwnIndexSqlite,
	readIndexSqliteRows,
} from "./index-sqlite-write.ts";

let tempDir: string;

function touch(name: string, content: string): string {
	const filePath = path.join(tempDir, name);
	fs.writeFileSync(filePath, content);
	return filePath;
}

function readBytes(filePath: string): Buffer {
	return fs.readFileSync(filePath);
}

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-write-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("appendIndexRowToSqlite", () => {
	// claim: sqlite-embedding-index-SC-2/2/writes-target-only-the-own-artifact
	// claim text: when one host appends rows, only its own artifact changes; the other host's artifact is byte-identical and is never loaded as the host's index
	it("leaves a foreign artifact byte-identical when the own host appends", () => {
		const foreignPath = touch("index.other.sqlite", "foreign artifact bytes");
		const foreignBefore = readBytes(foreignPath);

		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "abc123.json:prompt", vector: [0.1, 0.2], model: "m1" },
			{ configuredHostId: "cowork" },
		);

		expect(readBytes(foreignPath)).toEqual(foreignBefore);
		expect(fs.existsSync(path.join(tempDir, "index.cowork.sqlite"))).toBe(true);
		// The foreign artifact was never opened by the write path: no WAL/SHM
		// sidecar and no mtime change — it stays read-only by construction (D-025).
		expect(fs.existsSync(`${foreignPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${foreignPath}-shm`)).toBe(false);
	});

	it("writes only into the own artifact resolved for the host id", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "abc123.json:prompt", vector: [0.5, 0.5], model: "m1" },
			{ configuredHostId: "cowork" },
		);
		const ownRows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(ownRows).toEqual([{ filePath: "abc123.json:prompt", vector: [0.5, 0.5], model: "m1" }]);
	});

	it("stores the optional embedding-input hash and round-trips it", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "abc123.json:prompt", vector: [1, 2], model: "m1", embeddingInputHash: "assumed-deadbeef" },
			{ configuredHostId: "cowork" },
		);
		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows[0]?.embeddingInputHash).toBe("assumed-deadbeef");
	});

	it("creates the rounds directory and the artifact on the first write", () => {
		const freshDir = path.join(tempDir, "rounds", "nested");
		appendIndexRowToSqlite(
			freshDir,
			{ filePath: "abc123.json:prompt", vector: [0.1], model: "m1" },
			{ configuredHostId: "cowork" },
		);
		expect(fs.existsSync(path.join(freshDir, "index.cowork.sqlite"))).toBe(true);
	});
});

describe("label-guarded idempotency (D-006)", () => {
	// claim: sqlite-embedding-index-BR-2/issue-158-BR-2/label-guarded-reappend-is-idempotent
	// claim text: when the same label's row is appended again, no duplicate row is created and the stored row is the expected one
	it("re-appending the same label does not create a duplicate row", () => {
		const opts = { configuredHostId: "cowork" };
		const row = { filePath: "abc123.json:prompt", vector: [0.1, 0.2], model: "m1" };
		appendIndexRowToSqlite(tempDir, row, opts);
		appendIndexRowToSqlite(tempDir, row, opts);

		const artifact = path.join(tempDir, "index.cowork.sqlite");
		expect(countIndexSqliteRows(artifact)).toBe(1);
		expect(readIndexSqliteRows(artifact)).toEqual([
			{ filePath: "abc123.json:prompt", vector: [0.1, 0.2], model: "m1" },
		]);
	});

	it("re-append updates the stored row instead of duplicating it", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.9], model: "m1" }, opts);

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.vector).toEqual([0.9]);
	});

	it("keeps distinct labels of one round file as distinct rows", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:response", vector: [0.2], model: "m1" }, opts);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(2);
	});

	it("keeps rows of different models for the same label (model is part of the row key)", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.2], model: "m2" }, opts);

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.model).sort()).toEqual(["m1", "m2"]);
	});

	it("treats an absent model as its own key space (no collision with '' vs undefined)", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1] }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1] }, opts);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(1);
		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows[0]).toEqual({ filePath: "abc123.json:prompt", vector: [0.1] });
	});
});

describe("interrupted-write integrity (D-015 / EXT-6)", () => {
	// claim: sqlite-embedding-index-EXT-6/E4a/interrupted-write-leaves-the-artifact-intact
	// claim text: a write interrupted mid-transaction leaves the store equal to the previous committed state; the partial write is invisible
	it("a transaction interrupted mid-append leaves the previous committed state", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "committed1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const artifact = path.join(tempDir, "index.cowork.sqlite");
		const committedState = readIndexSqliteRows(artifact);

		// Simulate an interrupted write: begin a transaction, mutate, then
		// abandon the connection without commit or rollback — exactly what a
		// process crash mid-append does. Recovery (journal replay on the next
		// open) must discard the uncommitted row.
		const interrupted = new DatabaseSync(artifact, { allowExtension: true });
		interrupted.exec("BEGIN IMMEDIATE");
		interrupted
			.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			)
			.run("interrupted.json", ":prompt", "m1", "[0.9]", null);
		interrupted.close(); // no COMMIT — the process died here

		expect(readIndexSqliteRows(artifact)).toEqual(committedState);
		expect(countIndexSqliteRows(artifact)).toBe(1);
		expect(readIndexSqliteRows(artifact).some((row) => row.filePath === "interrupted.json")).toBe(false);
	});

	it("a multi-row transaction is atomic: failure partway leaves zero partial rows", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "committed1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const artifact = path.join(tempDir, "index.cowork.sqlite");

		// A batch where the second row violates the schema (NULL file_path):
		// the whole transaction must roll back — the first row must not land.
		const { db } = openOwnIndexSqlite(tempDir, opts);
		expect(() => {
			db.exec("BEGIN IMMEDIATE");
			db.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			).run("partial1.json", ":prompt", "m1", "[0.2]", null);
			db.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			).run(null as unknown as string, ":prompt", "m1", "[0.3]", null);
			db.exec("COMMIT");
		}).toThrow();
		db.close();

		const rows = readIndexSqliteRows(artifact);
		expect(rows.map((row) => row.filePath)).toEqual(["committed1.json:prompt"]);
	});

	it("the store still accepts writes after an interrupted transaction", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "committed1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const artifact = path.join(tempDir, "index.cowork.sqlite");

		const interrupted = new DatabaseSync(artifact, { allowExtension: true });
		interrupted.exec("BEGIN IMMEDIATE");
		interrupted.exec("DELETE FROM index_rows WHERE file_path = 'committed1.json:prompt'");
		interrupted.close(); // crash before COMMIT

		appendIndexRowToSqlite(tempDir, { filePath: "after.json:prompt", vector: [0.2], model: "m1" }, opts);
		const rows = readIndexSqliteRows(artifact);
		// The crashed DELETE is invisible; both rows survive.
		expect(rows.map((row) => row.filePath).sort()).toEqual(["after.json:prompt", "committed1.json:prompt"]);
	});
});

describe("batch append (D-005 merge phase)", () => {
	it("appends a batch as one transaction and reports the written count", () => {
		const opts = { configuredHostId: "cowork" };
		const written = appendIndexRowsToSqlite(
			tempDir,
			[
				{ filePath: "a1.json:prompt", vector: [0.1], model: "m1" },
				{ filePath: "a2.json:response", vector: [0.2], model: "m1" },
			],
			opts,
		);
		expect(written).toBe(2);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(2);
	});

	it("an empty batch is a no-op", () => {
		const opts = { configuredHostId: "cowork" };
		expect(appendIndexRowsToSqlite(tempDir, [], opts)).toBe(0);
	});

	it("re-running the same batch is idempotent (re-embed merge reruns)", () => {
		const opts = { configuredHostId: "cowork" };
		const batch = [
			{ filePath: "a1.json:prompt", vector: [0.1], model: "m1" },
			{ filePath: "a2.json:response", vector: [0.2], model: "m1" },
		];
		appendIndexRowsToSqlite(tempDir, batch, opts);
		appendIndexRowsToSqlite(tempDir, batch, opts);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(2);
	});
});

describe("read surface", () => {
	it("reads an absent artifact as an empty list and zero rows", () => {
		expect(readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toEqual([]);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(0);
	});

	it("reads a foreign artifact read-only without changing its bytes", () => {
		// The foreign artifact is another host's committed store.
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "f1.json:prompt", vector: [0.1], model: "m1" },
			{ configuredHostId: "other" },
		);
		const foreignPath = path.join(tempDir, "index.other.sqlite");

		const before = readBytes(foreignPath);
		const rows = readIndexSqliteRows(foreignPath);
		expect(rows).toEqual([{ filePath: "f1.json:prompt", vector: [0.1], model: "m1" }]);
		expect(readBytes(foreignPath)).toEqual(before);
	});
});
