import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandIndexSqliteArtifact } from "./index-sqlite-migrate.ts";
import {
	loadForeignIndexSqlite,
	loadIndexSqliteMerged,
	queryIndexSqlite,
	queryIndexSqliteRounds,
} from "./index-sqlite-query.ts";
import { appendIndexRowsToSqlite, readIndexSqliteRows } from "./index-sqlite-write.ts";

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

describe("Issue #181/#182 mixed-schema compatibility", () => {
	// claim: issue-181-SC-6/4/mixed-old-expanded-artifacts-use-current-json
	// claim text: legacy JSON-only artifacts retain current original payloads for full-row reads
	// claim: issue-182-SC-3/3/derived-row-reads-are-authoritative
	// claim text: row-ranked consumers use required derived vectors without changing accepted ordering
	// scenario: Scenario: Row, round, and full-row parity stay within accepted bounds
	//   Given identical copies of the named parity fixture
	//   When row-ranked reads run with derived vectors
	//   Then ordered row IDs and accepted cosine outcomes are preserved
	// claim: issue-182-SC-9/4/named-row-fixture-retains-ordered-ids
	// claim text: named row fixtures retain ordered IDs with derived vectors
	// scenario: Scenario: Row, round, and full-row parity stay within accepted bounds
	//   Given identical copies of the named parity fixture
	//   When row-ranked reads run
	//   Then ordered row IDs match outside accepted Q4-B boundaries
	// claim: issue-182-BR-6/BVR-3/derived-cosine-drift-is-bounded
	// claim text: every admitted nonempty cosine pair differs by at most 0.00001
	// scenario: Scenario: Row, round, and full-row parity stay within accepted bounds
	//   Given identical copies of the named parity fixture
	//   When admitted row vectors are compared
	//   Then every nonempty cosine pair differs by at most 0.00001
	// claim: issue-182-SC-5/3/full-row-reads-use-required-derived-vectors
	// claim text: merged and own full-row reads use derived vectors without changing identities or metadata
	// claim: issue-182-BR-8/BVR-4/full-row-parity-is-rounding-only
	// claim text: full-row identities and metadata match and vectors differ only by accepted float32 rounding
	it("uses derived row, round, and full-row vectors while retaining legacy JSON compatibility", () => {
		appendHost(HOST, [{ filePath: "rounds/old.json:prompt", vector: [1, 0], model: "m" }]);
		appendHost(FOREIGN_HOST, [
			{ filePath: "rounds/expanded.json:prompt", vector: [0.8, 0.6], model: "m" },
			{ filePath: "rounds/expanded.json:response", vector: [0, 1], model: "m" },
		]);
		expandHost(FOREIGN_HOST);

		const rows = queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 });
		expect(rows.map((row) => [row.filePath, row.vector])).toEqual([
			["rounds/old.json:prompt", [1, 0]],
			["rounds/expanded.json:prompt", [Math.fround(0.8), Math.fround(0.6)]],
			["rounds/expanded.json:response", [0, 1]],
		]);
		for (const [index, expected] of [1, 0.8, 0].entries()) {
			expect(Math.abs((rows[index]?.similarity ?? Number.NaN) - expected)).toBeLessThanOrEqual(0.00001);
		}

		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), {
			hostname: HOST,
			limit: 10,
		});
		expect(rounds.map((round) => round.roundFile)).toEqual(["rounds/old.json", "rounds/expanded.json"]);
		expect(rounds[1]?.entry.vector).toEqual([Math.fround(0.8), Math.fround(0.6)]);

		const merged = loadIndexSqliteMerged(tempDir, { hostname: HOST });
		expect(merged.map((entry) => [entry.filePath, entry.vector])).toEqual([
			["rounds/old.json:prompt", [1, 0]],
			["rounds/expanded.json:prompt", [Math.fround(0.8), Math.fround(0.6)]],
			["rounds/expanded.json:response", [0, 1]],
		]);
		const foreign = loadForeignIndexSqlite(tempDir, { hostname: HOST });
		expect(foreign).toHaveLength(1);
		expect(foreign[0]?.entries.map((entry) => entry.vector)).toEqual([
			[Math.fround(0.8), Math.fround(0.6)],
			[0, 1],
		]);
	});

	// claim: issue-181-EXT-6/E2d/empty-derived-vector-is-skipped-at-query-time
	// claim text: an empty derived vector is skipped at query time without a distance error
	// claim: issue-182-BR-7/BVR-3/empty-derived-row-is-skipped
	// claim text: empty vectors stay skipped during row-ranked reads
	// scenario: Scenario: Empty vectors remain skipped
	//   Given a row has an empty original vector and a zero-length derived value
	//   When a row-ranked query runs
	//   Then that row contributes no result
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

	// claim: issue-182-EXT-6/E3a/missing-required-derived-full-row-fails
	// claim text: full-row reads fail without JSON fallback when a required derived value is missing
	// claim: issue-182-EXT-8/E3a/malformed-required-derived-full-row-fails
	// claim text: full-row reads fail without JSON fallback when a required derived value is malformed
	it("fails full-row reads for missing or malformed required derived values", () => {
		appendHost(HOST, [{ filePath: "rounds/full-row.json:prompt", vector: [1, 0], model: "m" }]);
		expandHost(HOST);
		updateDerived(HOST, "rounds/full-row.json:prompt", null);
		expect(() => readIndexSqliteRows(artifact(HOST))).toThrow(/missing required vector_blob/);

		updateDerived(HOST, "rounds/full-row.json:prompt", new Uint8Array([0, 0, 0]));
		expect(() => readIndexSqliteRows(artifact(HOST))).toThrow(/vector_blob/);
	});

	// claim: issue-182-EXT-6/E3a/missing-required-derived-row-fails
	// claim text: a missing required derived value fails the row read without fallback
	// scenario: Scenario: Missing derived values block cutover without fallback
	//   Given an original vector is present but its required derived value is missing
	//   When a required row read runs
	//   Then the read fails and no result is served through silent fallback
	it("fails a row read when a required derived value is missing", () => {
		appendHost(HOST, [{ filePath: "rounds/missing-row.json:prompt", vector: [1, 0], model: "m" }]);
		expandHost(HOST);
		updateDerived(HOST, "rounds/missing-row.json:prompt", null);

		expect(() => queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 })).toThrow(
			/NULL|vector_blob/i,
		);
	});

	// claim: issue-182-EXT-8/E3a/malformed-required-derived-row-fails
	// claim text: a malformed required derived value fails the row read without fallback
	// scenario: Scenario: Malformed derived values abort atomically
	//   Given a required nonempty derived value has an invalid byte length
	//   When a required row read runs
	//   Then the read fails and no result is served through silent fallback
	it("fails a row read when a required derived value is malformed", () => {
		appendHost(HOST, [{ filePath: "rounds/malformed-row.json:prompt", vector: [1, 0], model: "m" }]);
		expandHost(HOST);
		updateDerived(HOST, "rounds/malformed-row.json:prompt", new Uint8Array([0, 0, 0]));

		expect(() => queryIndexSqlite(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 })).toThrow(
			/divisible by 4|vector_blob/i,
		);
	});

	// claim: issue-182-EXT-6/E3a/missing-required-derived-round-fails
	// claim text: a missing required derived value fails the round read without fallback
	// scenario: Scenario: Missing derived values block cutover without fallback
	//   Given an original vector is present but its required derived value is missing
	//   When a required round read runs
	//   Then the read fails and no result is served through silent fallback
	it("fails a round read when a required derived value is missing", () => {
		appendHost(HOST, [{ filePath: "rounds/missing-round.json:prompt", vector: [1, 0], model: "m" }]);
		expandHost(HOST);
		updateDerived(HOST, "rounds/missing-round.json:prompt", null);

		expect(() => queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 })).toThrow(
			/NULL|vector_blob/i,
		);
	});

	// claim: issue-182-EXT-8/E3a/malformed-required-derived-round-fails
	// claim text: a malformed required derived value fails the round read without fallback
	// scenario: Scenario: Malformed derived values abort atomically
	//   Given a required nonempty derived value has an invalid byte length
	//   When a required round read runs
	//   Then the read fails and no result is served through silent fallback
	it("fails a round read when a required derived value is malformed", () => {
		appendHost(HOST, [{ filePath: "rounds/malformed-round.json:prompt", vector: [1, 0], model: "m" }]);
		expandHost(HOST);
		updateDerived(HOST, "rounds/malformed-round.json:prompt", new Uint8Array([0, 0, 0]));

		expect(() => queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), { hostname: HOST, limit: 10 })).toThrow(
			/divisible by 4|vector_blob/i,
		);
	});
});
