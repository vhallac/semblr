import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandIndexSqliteArtifact } from "./index-sqlite-migrate.ts";
import { queryIndexSqlite, queryIndexSqliteRounds } from "./index-sqlite-query.ts";
import { encodeVectorBlob } from "./index-sqlite-vector.ts";
import { appendIndexRowsToSqlite } from "./index-sqlite-write.ts";

/**
 * Round-level retrieval surface (issue #158, unit-015): the retrieval budget
 * is enforced in SQL — GROUP BY round file with best similarity per round,
 * LIMIT counts DISTINCT ROUNDS — so a round carrying many rows (today 2:
 * prompt+response; future: N segment rows once rounds are chopped into
 * segments and embedded individually) can never eat the caller's budget.
 * The row-level unit-005 API (`queryIndexSqlite`) stays untouched for
 * row-level consumers.
 */

let tempDir = "";
const HOST = "test-host";

const warnings: string[] = [];
const warn = (message: string) => warnings.push(message);

function writeOwnRows(rows: ReadonlyArray<{ filePath: string; vector: number[]; model?: string }>) {
	appendIndexRowsToSqlite(
		tempDir,
		rows.map((row) => ({
			filePath: row.filePath,
			vector: row.vector,
			model: row.model ?? "m",
		})),
		{ hostname: HOST },
	);
}

function expandOwn(): void {
	expect(expandIndexSqliteArtifact(path.join(tempDir, `index.${HOST}.sqlite`)).schemaAdded).toBe(true);
}

function updateOwnDerived(filePath: string, blob: Uint8Array): void {
	const db = new DatabaseSync(path.join(tempDir, `index.${HOST}.sqlite`));
	try {
		db.prepare("UPDATE index_rows SET vector_blob = ? WHERE file_path = ?").run(blob, filePath);
	} finally {
		db.close();
	}
}

/** Strip the label suffix exactly like indexRoundFileFromPath (basename-anchored). */
function stripLabelSuffix(filePath: string): string {
	const base = filePath.slice(filePath.lastIndexOf("/") + 1);
	return filePath.slice(0, filePath.length - base.length) + base.replace(/(:prompt|:response|:round|:summary)$/, "");
}

/**
 * The round-grouping mutation applied to the row-level surface: fetch the
 * rows, group by round file in JS, slice to the round budget — the
 * call-site fallback the SQL round grouping replaces. This is the mutant
 * the starved-round fixture falsifies: on a fixture where one round carries
 * more rows than the fetch width, the JS grouping returns fewer distinct
 * rounds than the SQL grouping.
 */
function groupedInJsOverFetch(vectorsByModel: ReadonlyMap<string, number[]>, fetchWidth: number): string[] {
	const rows = queryIndexSqlite(tempDir, vectorsByModel, {
		limit: fetchWidth,
		hostname: HOST,
		warn,
	});
	const seen = new Set<string>();
	for (const row of rows) {
		seen.add(stripLabelSuffix(row.filePath));
	}
	return [...seen];
}

/** Write rows straight into the own artifact — bypasses the label-split so a
 * future segment-style row (one round, many rows, one label) can be staged
 * before the segment work lands. */
function writeRawOwnRows(rows: ReadonlyArray<{ filePath: string; vector: number[] }>) {
	const db = new DatabaseSync(path.join(tempDir, `index.${HOST}.sqlite`), { allowExtension: true });
	try {
		load(db);
		db.exec(`CREATE TABLE IF NOT EXISTS index_rows (
			file_path TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			vector TEXT NOT NULL,
			embedding_input_hash TEXT,
			PRIMARY KEY (file_path, label, model)
		)`);
		const upsert = db.prepare(
			`INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (file_path, label, model) DO UPDATE SET vector = excluded.vector`,
		);
		for (const row of rows) upsert.run(row.filePath, "", "m", JSON.stringify(row.vector), null);
	} finally {
		db.close();
	}
}

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-round-query-"));
	warnings.length = 0;
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("queryIndexSqliteRounds — round-level budget (unit-015)", () => {
	it("a starved round cannot eat the round budget: the round-level query returns the limit in distinct rounds while the row-level call returns fewer", () => {
		// The round-level budget is in ROUNDS, enforced in SQL (GROUP BY round
		// file, LIMIT counts distinct rounds) — not by over-fetch width at the
		// call site. This fixture starves the row-level budget: one round's
		// rows fill the whole fetch, while the round-level call still yields
		// the limit in distinct rounds.
		const others = [
			{ filePath: "rounds/b.json:prompt", vector: [0, 1, 0] },
			{ filePath: "rounds/c.json:prompt", vector: [0, 0, 1] },
			{ filePath: "rounds/d.json:prompt", vector: [0.5, 0.5, 0.5] },
		];
		writeOwnRows(others);
		// The starved round: prompt + response rows plus simulated segment
		// rows (the future shape: a round chopped into segments, each segment
		// embedded individually — one round then carries N rows). The 8 rows
		// fill the fallback's entire 2x over-fetch (8), so the call-site
		// grouping cannot reach the round budget; every label is canonical
		// (the label-strip rule matches them) so the round grouping sees ONE
		// round for all 8 rows.
		const starvedRows = [
			{ filePath: "rounds/starved.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/starved.json:response", vector: [1, 0.001, 0] },
		];
		for (let i = 0; i < 6; i++) {
			starvedRows.push({
				filePath: `rounds/starved.json:seg${String(i).padStart(2, "0")}`,
				vector: [1, 0.002 * i, 0],
			});
		}
		writeRawOwnRows(starvedRows);

		const queryVectors = new Map([["m", [1, 0, 0]]]);
		const rounds = queryIndexSqliteRounds(tempDir, queryVectors, { hostname: HOST, limit: 4, warn });
		expect(rounds).toHaveLength(4);
		expect(new Set(rounds.map((r) => r.roundFile)).size).toBe(4);
		expect(rounds.map((r) => r.roundFile)).toContain("rounds/starved.json");

		// Same fixture, row-level: the 4 fetched rows are the starved round's
		// top rows — the round-level call still returns the limit in distinct
		// rounds while the row-level call collapses into fewer.
		const rowLevel = queryIndexSqlite(tempDir, queryVectors, { hostname: HOST, limit: 4, warn });
		const distinctRows = new Set(rowLevel.map((r) => stripLabelSuffix(r.filePath)));
		expect(distinctRows.size).toBeLessThan(rounds.length);

		// The over-fetch call-site fallback (fetch rows, group in JS) is
		// exactly what fails on this fixture: the starved round's rows fill
		// the fetch and leave it short of the round budget.
		expect(groupedInJsOverFetch(queryVectors, 4).length).toBeLessThan(4);
	});

	it("groups a round's rows into one entry carrying the best similarity", () => {
		// The :prompt row is closer to the query than the :response row; the
		// round entry scores the :prompt row's similarity and carries that
		// row's vector (the row the round won on).
		writeOwnRows([
			{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/a.json:response", vector: [0, 1, 0] },
			{ filePath: "rounds/b.json:prompt", vector: [0.8, 0.6, 0] },
		]);

		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0, 0]]]), {
			hostname: HOST,
			limit: 5,
			warn,
		});
		expect(rounds.map((r) => [r.roundFile, Number(r.similarity.toFixed(6))])).toEqual([
			["rounds/a.json", 1],
			["rounds/b.json", 0.8],
		]);
		const a = rounds.find((r) => r.roundFile === "rounds/a.json");
		expect(a?.entry.vector).toEqual([1, 0, 0]);
		expect(a?.label).toBe(":prompt");
	});

	// claim: issue-182-SC-4/3/derived-round-reads-are-authoritative
	// claim text: round-ranked consumers use required derived vectors without changing accepted grouping or ordering
	// claim: issue-182-SC-9/4/named-round-fixture-retains-ordered-ids
	// claim text: the named round fixture retains ordered IDs with derived vectors
	// claim: issue-182-BR-6/BVR-3/derived-round-cosine-drift-is-bounded
	// claim text: every admitted nonempty round cosine pair differs by at most 0.00001
	// scenario: Scenario: Row, round, and full-row parity stay within accepted bounds
	//   Given a named round fixture with derived vectors
	//   When round-ranked reads run
	//   Then ordered round IDs match and every admitted cosine pair stays within 0.00001
	it("uses derived round vectors for scoring, grouping, and winning-row decoding", () => {
		writeOwnRows([
			{ filePath: "rounds/a.json:prompt", vector: [1, 0] },
			{ filePath: "rounds/a.json:response", vector: [0, 1] },
			{ filePath: "rounds/b.json:prompt", vector: [0.8, 0.6] },
		]);
		expandOwn();
		// The original JSON would choose a:prompt (similarity 1) and b (0.8).
		// Derived values instead choose a:response (similarity 1) and b (0).
		updateOwnDerived("rounds/a.json:prompt", encodeVectorBlob([0, 1]));
		updateOwnDerived("rounds/a.json:response", encodeVectorBlob([1, 0]));
		updateOwnDerived("rounds/b.json:prompt", encodeVectorBlob([0, 1]));

		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), {
			hostname: HOST,
			limit: 5,
			warn,
		});
		expect(
			rounds.map((round) => [round.roundFile, round.label, Number(round.similarity.toFixed(6)), round.entry.vector]),
		).toEqual([
			["rounds/a.json", ":response", 1, [1, 0]],
			["rounds/b.json", ":prompt", 0, [0, 1]],
		]);
		for (const [index, expected] of [1, 0].entries()) {
			expect(Math.abs((rounds[index]?.similarity ?? Number.NaN) - expected)).toBeLessThanOrEqual(0.00001);
		}
	});

	it("scopes to the given round files via SQL", () => {
		writeOwnRows([
			{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/b.json:prompt", vector: [0, 1, 0] },
			{ filePath: "rounds/c.json:prompt", vector: [0.5, 0.5, 0.5] },
		]);

		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [0, 1, 0]]]), {
			hostname: HOST,
			limit: 10,
			scopeRoundFiles: new Set(["rounds/b.json"]),
			warn,
		});
		expect(rounds.map((r) => r.roundFile)).toEqual(["rounds/b.json"]);
	});

	// claim: issue-182-SC-8/4/derived-round-dedupe-order-and-limit-rules-remain-unchanged
	// claim text: round-ranked filters, dedupe, grouping, limits, and deterministic tie-breaks remain unchanged with derived vectors
	// scenario: Scenario: Row, round, and full-row parity stay within accepted bounds
	//   Given identical query vectors, model filters, scopes, dedupe, grouping, limits, and tie-breaks
	//   When round-ranked reads run on derived artifacts
	//   Then ordered outcomes retain the named rules
	it("sees rows across every host's artifacts, deduped, foreign read-only", () => {
		writeOwnRows([
			{ filePath: "rounds/own.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/own.json:response", vector: [0, 1, 0] },
			{ filePath: "rounds/excluded.json:prompt", vector: [1, 0, 0] },
		]);
		// A foreign artifact holding the same labeled row (duplicate — own
		// wins, sorted order) plus a foreign-only round tied with the own round.
		const foreignDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-round-query-foreign-"));
		try {
			appendIndexRowsToSqlite(
				foreignDir,
				[
					{ filePath: "rounds/own.json:prompt", vector: [0, 1, 0], model: "m" },
					{ filePath: "rounds/foreign.json:prompt", vector: [1, 0, 0], model: "m" },
				],
				{ hostname: "host-b" },
			);
			for (const name of fs.readdirSync(foreignDir))
				fs.copyFileSync(path.join(foreignDir, name), path.join(tempDir, name));
			expandOwn();
			expect(expandIndexSqliteArtifact(path.join(tempDir, "index.host-b.sqlite")).schemaAdded).toBe(true);

			const scopeRoundFiles = new Set(["rounds/own.json", "rounds/foreign.json"]);
			const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0, 0]]]), {
				hostname: HOST,
				limit: 10,
				scopeRoundFiles,
				warn,
			});
			expect(rounds.map((r) => [r.roundFile, r.label])).toEqual([
				["rounds/foreign.json", ":prompt"],
				["rounds/own.json", ":prompt"],
			]);
			expect(rounds.find((r) => r.roundFile === "rounds/own.json")?.entry.vector).toEqual([1, 0, 0]);
			expect(rounds.map((r) => r.roundFile)).not.toContain("rounds/excluded.json");

			// Equal scores retain sorted artifact order, and the limit counts distinct rounds.
			const limited = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0, 0]]]), {
				hostname: HOST,
				limit: 1,
				scopeRoundFiles,
				warn,
			});
			expect(limited.map((r) => r.roundFile)).toEqual(["rounds/foreign.json"]);
			// The foreign artifact is untouched by the reads.
			expect(warnings).toEqual([]);
		} finally {
			fs.rmSync(foreignDir, { recursive: true, force: true });
		}
	});

	// claim: issue-182-BR-7/BVR-3/empty-derived-round-row-is-skipped
	// claim text: empty derived vectors stay skipped during round-ranked reads
	// scenario: Scenario: Empty vectors remain skipped
	//   Given a row has an empty original vector and a zero-length derived value
	//   When a round-ranked query runs
	//   Then that row contributes no result
	it("skips empty derived rows during round retrieval", () => {
		writeOwnRows([
			{ filePath: "rounds/empty.json:prompt", vector: [] },
			{ filePath: "rounds/nonempty.json:prompt", vector: [1, 0] },
		]);
		expandOwn();
		const rounds = queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0]]]), {
			hostname: HOST,
			limit: 10,
			warn,
		});
		expect(rounds.map((round) => round.roundFile)).toEqual(["rounds/nonempty.json"]);
	});

	it("returns no rounds for non-positive limits, no query vectors, or an empty store", () => {
		writeOwnRows([{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0] }]);
		expect(queryIndexSqliteRounds(tempDir, new Map([["m", [1, 0, 0]]]), { hostname: HOST, limit: 0, warn })).toEqual(
			[],
		);
		expect(queryIndexSqliteRounds(tempDir, new Map(), { hostname: HOST, limit: 5, warn })).toEqual([]);
		expect(
			queryIndexSqliteRounds(path.join(tempDir, "missing"), new Map([["m", [1, 0, 0]]]), {
				hostname: HOST,
				limit: 5,
				warn,
			}),
		).toEqual([]);
	});
});
