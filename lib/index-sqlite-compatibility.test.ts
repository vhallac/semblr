import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandIndexSqliteArtifact } from "./index-sqlite-migrate.ts";
import { decodeVectorBlob, encodeVectorBlob } from "./index-sqlite-vector.ts";
import {
	loadForeignIndexSqlite,
	loadIndexSqliteMerged,
	queryIndexSqlite,
	queryIndexSqliteRounds,
} from "./index-sqlite-query.ts";
import { appendIndexRowsToSqlite } from "./index-sqlite-write.ts";

const HOST = "host-a";
const FOREIGN_HOST = "host-b";

interface Row {
	filePath: string;
	vector: number[];
	model?: string;
}

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-compatibility-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function artifact(host: string): string {
	return path.join(tempDir, `index.${host}.sqlite`);
}

function appendHost(host: string, rows: Row[]): void {
	appendIndexRowsToSqlite(tempDir, rows, { hostname: host });
}

function expandHost(host: string): void {
	expect(expandIndexSqliteArtifact(artifact(host)).schemaAdded).toBe(true);
}

function withDb<T>(host: string, read: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(artifact(host), { readOnly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

function hasBlobColumn(host: string): boolean {
	return withDb(host, (db) =>
		(db.prepare("PRAGMA table_info(index_rows)").all() as Array<{ name: string }>).some(
			(column) => column.name === "vector_blob",
		),
	);
}

function storedDerived(host: string, filePath: string): Buffer | null {
	return withDb(host, (db) => {
		const row = db.prepare("SELECT vector_blob FROM index_rows WHERE file_path = ?").get(filePath) as {
			vector_blob: unknown;
		};
		return row.vector_blob === null ? null : Buffer.from(row.vector_blob as Uint8Array);
	});
}

function updateDerived(host: string, filePath: string, blob: Uint8Array | null): void {
	const db = new DatabaseSync(artifact(host));
	try {
		db.prepare("UPDATE index_rows SET vector_blob = ? WHERE file_path = ?").run(blob, filePath);
	} finally {
		db.close();
	}
}

describe("Issue #181 mixed-schema JSON-authoritative compatibility", () => {
	// claim: issue-181-SC-6/4/mixed-old-expanded-artifacts-use-current-json
	// claim text: old and expanded artifacts are served from their current original payloads with matching ordered IDs
	it("serves old and expanded artifacts from JSON across row, round, and full-row reads", () => {
		appendHost(HOST, [{ filePath: "rounds/old.json:prompt", vector: [1, 0], model: "m" }]);
		appendHost(FOREIGN_HOST, [
			{ filePath: "rounds/expanded.json:prompt", vector: [0.8, 0.6], model: "m" },
			{ filePath: "rounds/expanded.json:response", vector: [0, 1], model: "m" },
		]);
		expandHost(FOREIGN_HOST);

		const rows = queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 });
		expect(rows.map((row) => [row.filePath, row.vector])).toEqual([
			["rounds/old.json:prompt", [1, 0]],
			["rounds/expanded.json:prompt", [0.8, 0.6]],
			["rounds/expanded.json:response", [0, 1]],
		]);
		expect(rows[0]?.similarity).toBeCloseTo(1, 5);
		expect(rows[1]?.similarity).toBeCloseTo(0.8, 5);

		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), {
			hostname: HOST,
			limit: 10,
		});
		expect(rounds.map((round) => round.roundFile)).toEqual(["rounds/old.json", "rounds/expanded.json"]);
		expect(rounds[1]?.entry.vector).toEqual([0.8, 0.6]);

		const merged = loadIndexSqliteMerged(tempDir, { hostname: HOST });
		expect(merged.map((entry) => [entry.filePath, entry.vector])).toEqual([
			["rounds/old.json:prompt", [1, 0]],
			["rounds/expanded.json:prompt", [0.8, 0.6]],
			["rounds/expanded.json:response", [0, 1]],
		]);
		const foreign = loadForeignIndexSqlite(tempDir, { hostname: HOST });
		expect(foreign).toHaveLength(1);
		expect(foreign[0]?.entries.map((entry) => entry.vector)).toEqual([
			[0.8, 0.6],
			[0, 1],
		]);
	});

	// claim: issue-181-EXT-6/E2d/empty-derived-vector-is-skipped-at-query-time
	// claim text: an empty derived vector is skipped at query time without a distance error
	it("skips empty derived vectors in row and round retrieval without a distance error", () => {
		appendHost(HOST, [
			{ filePath: "rounds/empty.json:prompt", vector: [], model: "m" },
			{ filePath: "rounds/nonempty.json:prompt", vector: [1, 0], model: "m" },
		]);
		expandHost(HOST);
		expect(storedDerived(HOST, "rounds/empty.json:prompt")?.byteLength).toBe(0);

		const rows = queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 });
		expect(rows.map((row) => row.filePath)).toEqual(["rounds/nonempty.json:prompt"]);
		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), {
			hostname: HOST,
			limit: 10,
		});
		expect(rounds.map((round) => round.roundFile)).toEqual(["rounds/nonempty.json"]);
	});

	// claim: issue-181-EXT-9/E4a/keeps-an-unexpanded-own-artifact-json-only-without-implicit-alter
	// claim text: an unexpanded own artifact continues JSON-only reads and writes without implicit ALTER
	// scenario: Scenario: Continue using an unexpanded own artifact after deployment
	//   Given deployed code and an own artifact that has not been expanded
	//   When reads and writes run
	//   Then existing behavior continues without automatic expansion
	//   And no format error is produced
	it("keeps an unexpanded own artifact JSON-only without implicit ALTER", () => {
		appendHost(HOST, [{ filePath: "rounds/old.json:prompt", vector: [1, 0], model: "m" }]);
		expect(hasBlobColumn(HOST)).toBe(false);

		queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 });
		loadIndexSqliteMerged(tempDir, { hostname: HOST });

		expect(hasBlobColumn(HOST)).toBe(false);
	});

	// claim: issue-181-EXT-10/E4b/pre-expand-json-write-remains-readable-and-stale
	// claim text: a pre-expand JSON-only write remains readable and its stale or missing derived value is detectable
	it("uses current original JSON when derived values are stale or missing", () => {
		appendHost(HOST, [
			{ filePath: "rounds/stale.json:prompt", vector: [1, 0], model: "m" },
			{ filePath: "rounds/missing.json:prompt", vector: [0, 1], model: "missing" },
		]);
		expandHost(HOST);
		updateDerived(HOST, "rounds/stale.json:prompt", encodeVectorBlob([0, 1]));
		updateDerived(HOST, "rounds/missing.json:prompt", null);

		const staleBlob = storedDerived(HOST, "rounds/stale.json:prompt");
		expect(staleBlob).not.toBeNull();
		expect(decodeVectorBlob(staleBlob ?? new Uint8Array())).toEqual([0, 1]);
		expect(storedDerived(HOST, "rounds/missing.json:prompt")).toBeNull();

		const rows = queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 });
		expect(rows.map((row) => row.filePath)).toEqual(["rounds/stale.json:prompt"]);
		expect(rows[0]?.vector).toEqual([1, 0]);
		expect(rows[0]?.similarity).toBeCloseTo(1, 5);

		const missingRows = queryIndexSqlite(tempDir, new Map([["missing", [0, 1]]]), {
			hostname: HOST,
			limit: 10,
		});
		expect(missingRows.map((row) => row.filePath)).toEqual(["rounds/missing.json:prompt"]);
		expect(missingRows[0]?.vector).toEqual([0, 1]);
		expect(missingRows[0]?.similarity).toBeCloseTo(1, 5);

		const merged = loadIndexSqliteMerged(tempDir, { hostname: HOST });
		expect(merged.find((entry) => entry.filePath === "rounds/stale.json:prompt")?.vector).toEqual([1, 0]);
		expect(merged.find((entry) => entry.filePath === "rounds/missing.json:prompt")?.vector).toEqual([0, 1]);
	});
});
