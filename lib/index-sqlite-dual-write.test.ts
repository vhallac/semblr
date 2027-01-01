import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeVectorIndexLine } from "./index-io.ts";
import { ensureOwnIndexArtifact } from "./index-sqlite-adopt.ts";
import { expandIndexSqliteArtifact } from "./index-sqlite-migrate.ts";
import { rebuildFromScanRegister } from "./index-sqlite-recovery.ts";
import {
	appendIndexRowsToSqlite,
	appendIndexRowToSqlite,
	type IndexSqliteWriteRow,
	readIndexSqliteRows,
	rewriteOwnIndexSqlite,
} from "./index-sqlite-write.ts";

let tempDir: string;

const HOST = { configuredHostId: "cowork" };

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-dual-write-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function ownPath(root: string): string {
	return path.join(root, "index.cowork.sqlite");
}

function makeExpanded(root: string, rows: readonly IndexSqliteWriteRow[]): void {
	fs.mkdirSync(root, { recursive: true });
	appendIndexRowsToSqlite(root, rows, HOST);
	expect(expandIndexSqliteArtifact(ownPath(root)).schemaAdded).toBe(true);
}

function withDb<T>(root: string, read: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(ownPath(root), { readOnly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

function storedRows(root: string): Record<string, unknown>[] {
	return withDb(root, (db) =>
		(
			db
				.prepare(
					`SELECT file_path, label, model, vector, embedding_input_hash, vector_blob
					 FROM index_rows ORDER BY file_path, label, model`,
				)
				.all() as Record<string, unknown>[]
		).map((row) => ({
			...row,
			vector_blob:
				row.vector_blob === null || row.vector_blob === undefined
					? null
					: Buffer.from(row.vector_blob as Uint8Array).toString("hex"),
		})),
	);
}

function importMarker(root: string): Record<string, unknown> | undefined {
	return withDb(root, (db) => db.prepare("SELECT * FROM import_marker WHERE id = 1").get() as Record<string, unknown>);
}

function hasVectorBlob(root: string): boolean {
	return withDb(root, (db) =>
		(db.prepare("PRAGMA table_info(index_rows)").all() as Record<string, unknown>[]).some(
			(column) => column.name === "vector_blob",
		),
	);
}

function writeImportMarker(root: string): void {
	const db = new DatabaseSync(ownPath(root));
	try {
		db.exec(`CREATE TABLE import_marker (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			imported_at TEXT NOT NULL,
			legacy_name TEXT
		)`);
		db.prepare("INSERT INTO import_marker (id, imported_at, legacy_name) VALUES (1, ?, ?)").run(
			"2026-01-01T00:00:00Z",
			"legacy.csv",
		);
	} finally {
		db.close();
	}
}

describe("issue-181 compatible dual-write paths", () => {
	// claim: issue-182-SC-6/3/own-artifacts-dual-write-transactionally
	// claim text: own artifacts commit original JSON and derived BLOBs in one transaction
	// claim: issue-182-BR-3/BVR-1/metadata-hashes-and-markers-are-preserved
	// claim text: rewrite, adoption, and recovery preserve metadata, hashes, and import markers
	// claim: issue-181-SC-5/4/dual-writes-rewrite-adoption-and-recovery-through-an-expanded-own-artifact
	// claim text: Expanded own artifacts retain original payloads, metadata, import markers, and required preserved rows while every affected row has its derived representation.
	// scenario: Scenario: Rewrite, adopt, or recover through an expanded own artifact
	//   Given deployed code and an expanded own artifact
	//   When a wholesale rewrite, legacy adoption, or recovery rebuild commits
	//   Then every affected original payload and derived representation reflects the same committed rows
	//   And metadata, import markers, and required preserved rows survive
	it("dual-writes rewrite, adoption, and recovery through an expanded own artifact", () => {
		const rewriteRoot = path.join(tempDir, "rewrite");
		makeExpanded(rewriteRoot, [{ filePath: "base.json:prompt", vector: [1], model: "m1" }]);
		writeImportMarker(rewriteRoot);
		const foreignPath = path.join(rewriteRoot, "index.other.sqlite");
		fs.writeFileSync(foreignPath, "foreign artifact bytes");
		const foreignBefore = fs.readFileSync(foreignPath);
		const baseline = readIndexSqliteRows(ownPath(rewriteRoot)).map((entry) => ({
			filePath: entry.filePath,
			vector: entry.vector,
			model: entry.model,
		}));
		appendIndexRowToSqlite(rewriteRoot, { filePath: "live.json:response", vector: [2], model: "m1" }, HOST);

		rewriteOwnIndexSqlite(
			rewriteRoot,
			[{ filePath: "new.json:prompt", vector: [3, 4], model: "m2", embeddingInputHash: "new" }],
			{ ...HOST, baselineEntries: baseline },
		);

		expect(storedRows(rewriteRoot)).toEqual([
			{
				file_path: "live.json:response",
				label: "response",
				model: "m1",
				vector: "[2]",
				embedding_input_hash: null,
				vector_blob: "00000040",
			},
			{
				file_path: "new.json:prompt",
				label: "prompt",
				model: "m2",
				vector: "[3,4]",
				embedding_input_hash: "new",
				vector_blob: "0000404000008040",
			},
		]);
		expect(importMarker(rewriteRoot)).toMatchObject({
			id: 1,
			imported_at: "2026-01-01T00:00:00Z",
			legacy_name: "legacy.csv",
		});
		expect(fs.readFileSync(foreignPath)).toEqual(foreignBefore);

		const oldRoot = path.join(tempDir, "old");
		appendIndexRowToSqlite(oldRoot, { filePath: "old.json:prompt", vector: [1], model: "m1" }, HOST);
		rewriteOwnIndexSqlite(oldRoot, [{ filePath: "old.json:prompt", vector: [2], model: "m1" }], HOST);
		expect(hasVectorBlob(oldRoot)).toBe(false);
		expect(readIndexSqliteRows(ownPath(oldRoot))).toEqual([
			{ filePath: "old.json:prompt", vector: [2], model: "m1" },
		]);

		const adoptionRoot = path.join(tempDir, "adoption");
		makeExpanded(adoptionRoot, [
			{ filePath: "existing.json:prompt", vector: [1], model: "m1", embeddingInputHash: "old" },
			{ filePath: "orphan.json:summary", vector: [9], model: "m1" },
		]);
		fs.writeFileSync(
			path.join(adoptionRoot, "index.csv"),
			`${encodeVectorIndexLine([2, 3], "existing.json:prompt", "m1", "new")}\n${encodeVectorIndexLine([4], "legacy.json:response", "m2", "legacy-hash")}\n`,
		);

		const adopted = ensureOwnIndexArtifact(adoptionRoot, HOST, () => {});
		expect(adopted).toMatchObject({ imported: true, importedRows: 2 });
		expect(storedRows(adoptionRoot)).toEqual([
			{
				file_path: "existing.json:prompt",
				label: "prompt",
				model: "m1",
				vector: "[2,3]",
				embedding_input_hash: "new",
				vector_blob: "0000004000004040",
			},
			{
				file_path: "legacy.json:response",
				label: "response",
				model: "m2",
				vector: "[4]",
				embedding_input_hash: "legacy-hash",
				vector_blob: "00008040",
			},
			{
				file_path: "orphan.json:summary",
				label: "summary",
				model: "m1",
				vector: "[9]",
				embedding_input_hash: null,
				vector_blob: "00001041",
			},
		]);
		expect(importMarker(adoptionRoot)).toMatchObject({ id: 1, legacy_name: "index.csv.converted" });
		expect(fs.existsSync(path.join(adoptionRoot, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(adoptionRoot, "index.csv.converted"))).toBe(true);
		expect(ensureOwnIndexArtifact(adoptionRoot, HOST, () => {})).toMatchObject({ imported: false, importedRows: 0 });

		const recoveryRoot = path.join(tempDir, "recovery");
		makeExpanded(recoveryRoot, [
			{ filePath: "keep.json:prompt", vector: [1], model: "alpha" },
			{ filePath: "dup.json:prompt", vector: [2], model: "alpha" },
			{ filePath: "orphan.json:summary", vector: [9], model: "alpha" },
		]);
		const recovered = rebuildFromScanRegister(
			recoveryRoot,
			[
				{ filePath: "dup.json:prompt", vector: [3, 4], model: "alpha", embeddingInputHash: "new" },
				{ filePath: "scan.json:response", vector: [5], model: "alpha" },
			],
			HOST,
			() => {},
		);
		expect(recovered).toEqual({ state: "healthy", rows: 3, writtenRows: 2 });
		expect(storedRows(recoveryRoot)).toEqual([
			{
				file_path: "dup.json:prompt",
				label: "prompt",
				model: "alpha",
				vector: "[3,4]",
				embedding_input_hash: "new",
				vector_blob: "0000404000008040",
			},
			{
				file_path: "keep.json:prompt",
				label: "prompt",
				model: "alpha",
				vector: "[1]",
				embedding_input_hash: null,
				vector_blob: "0000803f",
			},
			{
				file_path: "orphan.json:summary",
				label: "summary",
				model: "alpha",
				vector: "[9]",
				embedding_input_hash: null,
				vector_blob: "00001041",
			},
			{
				file_path: "scan.json:response",
				label: "response",
				model: "alpha",
				vector: "[5]",
				embedding_input_hash: null,
				vector_blob: "0000a040",
			},
		]);
		expect(importMarker(recoveryRoot)).toMatchObject({ id: 1, legacy_name: null });
	});

	it("preserves the decision-007 corrupt-artifact recovery exception", () => {
		const root = path.join(tempDir, "corrupt");
		makeExpanded(root, [{ filePath: "orphan.json:summary", vector: [9], model: "alpha" }]);
		fs.writeFileSync(ownPath(root), "this is not a sqlite database at all");
		const warnings: string[] = [];

		const result = rebuildFromScanRegister(
			root,
			[{ filePath: "fresh.json:prompt", vector: [1], model: "alpha" }],
			HOST,
			(message) => warnings.push(message),
		);

		expect(result).toEqual({ state: "discarded", rows: 0, writtenRows: 1 });
		expect(readIndexSqliteRows(ownPath(root))).toEqual([
			{ filePath: "fresh.json:prompt", vector: [1], model: "alpha" },
		]);
		expect(warnings.some((message) => message.includes("Discarding corrupt embedding-index artifact"))).toBe(true);
	});
});
