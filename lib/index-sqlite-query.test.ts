import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandIndexSqliteArtifact } from "./index-sqlite-migrate.ts";
import {
	countIndexedRoundsSqlite,
	distinctIndexModelsSqlite,
	foreignSqliteShardsReferencing,
	indexStoreHasRowsSqlite,
	loadForeignIndexSqlite,
	loadIndexSqliteMerged,
	loadIndexSqliteMergedMetadata,
	queryIndexSqlite,
} from "./index-sqlite-query.ts";
import { appendIndexRowsToSqlite } from "./index-sqlite-write.ts";
import { countUniqueIndexedRounds } from "./index-storage.ts";
import { buildCurrentModelRowPredicate, planStartupPendingScan } from "./session-backfill.ts";

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-query-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function appendHost(host: string, rows: Array<{ filePath: string; vector: number[]; model?: string }>): void {
	appendIndexRowsToSqlite(
		tempDir,
		rows.map((row) => ({ ...row })),
		{ hostname: host },
	);
}

function expandHost(host: string): void {
	expect(expandIndexSqliteArtifact(path.join(tempDir, `index.${host}.sqlite`)).schemaAdded).toBe(true);
}

function readBytes(filePath: string): Buffer {
	return fs.readFileSync(filePath);
}

/**
 * Count every row fetched from SQLite into the process (`StatementSync.all`
 * results) while `fn` runs — the observable form of SC-3's bounded-fetch
 * clause: rows fetched are bounded by the query limit, not the store size.
 */
function withFetchedRowCount<T>(fn: () => T): { result: T; fetchedRows: number } {
	const spy = vi.spyOn(StatementSync.prototype, "all");
	const result = fn();
	const fetchedRows = spy.mock.results.reduce(
		(sum, recorded) =>
			sum + (recorded.type === "return" && Array.isArray(recorded.value) ? recorded.value.length : 0),
		0,
	);
	return { result, fetchedRows };
}

describe("queryIndexSqlite — retrieval over SQLite (SC-3)", () => {
	// claim: sqlite-embedding-index-SC-3/3/top-k-under-cosine-ranking-across-artifacts
	// claim text: a retrieval query with a limit k returns the top-k rows under cosine ranking among the candidates the query admits, merged across own and foreign artifacts
	it("returns the top-k rows under cosine ranking across own and foreign artifacts", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }, // sim 1.0
			{ filePath: "a2.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" }, // sim 0.6
			{ filePath: "a3.json:prompt", vector: [0, 1, 0], model: "alpha" }, // sim 0.0
		]);
		appendHost("hostb", [{ filePath: "b1.json:prompt", vector: [0.8, 0.6, 0], model: "alpha" }]); // sim 0.8

		const results = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 3,
			hostname: "hosta",
		});

		expect(results.map((entry) => entry.filePath)).toEqual(["a1.json:prompt", "b1.json:prompt", "a2.json:prompt"]);
		expect(results[0]?.similarity).toBeCloseTo(1, 5);
		expect(results[1]?.similarity).toBeCloseTo(0.8, 5);
		expect(results[2]?.similarity).toBeCloseTo(0.6, 5);
	});

	// claim: sqlite-embedding-index-SC-3/3/fetch-is-bounded-by-the-query-limit
	// claim text: the rows fetched into the process are bounded by the query limit, not the store size
	it("fetches at most `limit` rows into the process no matter how large the store is", () => {
		const many = Array.from({ length: 60 }, (_, i) => ({
			filePath: `filler${String(i).padStart(3, "0")}.json:prompt`,
			vector: [1, i / 1000, 0],
			model: "alpha",
		}));
		appendHost("hosta", many.slice(0, 40));
		appendHost("hostb", many.slice(40));

		const limit = 4;
		const { result, fetchedRows } = withFetchedRowCount(() =>
			queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), { limit, hostname: "hosta" }),
		);

		expect(result).toHaveLength(limit);
		expect(fetchedRows).toBeLessThanOrEqual(limit);
	});

	it("returns [] for an empty store, zero query vectors, or a non-positive limit", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		const opts = { limit: 5, hostname: "hosta" };
		expect(queryIndexSqlite(tempDir, new Map(), opts)).toEqual([]);
		expect(queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), { ...opts, limit: 0 })).toEqual([]);
		expect(queryIndexSqlite(path.join(tempDir, "missing"), new Map([["alpha", [1, 0, 0]]]), opts)).toEqual([]);
	});

	it("skips a corrupt artifact with a warning and still answers from healthy ones", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		fs.writeFileSync(path.join(tempDir, "index.corrupt.sqlite"), "this is not a sqlite database");
		const warnings: string[] = [];

		const results = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 5,
			hostname: "hosta",
			warn: (message) => warnings.push(message),
		});

		expect(results.map((entry) => entry.filePath)).toEqual(["a1.json:prompt"]);
		expect(warnings.some((message) => message.includes("index.corrupt.sqlite"))).toBe(true);
	});

	it("leaves foreign artifacts byte-identical after a merged read (D-025)", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "b1.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" }]);
		const foreignPath = path.join(tempDir, "index.hostb.sqlite");
		const foreignBefore = readBytes(foreignPath);

		queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), { limit: 5, hostname: "hosta" });

		expect(readBytes(foreignPath)).toEqual(foreignBefore);
	});
});

describe("queryIndexSqlite — per-model behavior across mismatched shards (EXT-4)", () => {
	// claim: sqlite-embedding-index-EXT-4/E2b/one-model-query-returns-only-that-model-scored-in-its-space
	// claim text: shards whose rows carry different embedding models; a query for one index model retrieves only rows of that model, scored in that model's vector space
	it("scores each model's rows with that model's own query vector, never another's", () => {
		// bb would score 1.0 if (wrongly) scored with alpha's query vector;
		// correctly scored with beta's query vector it scores 0.
		appendHost("hosta", [{ filePath: "aa.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "bb.json:prompt", vector: [1, 0, 0], model: "beta" }]);

		const results = queryIndexSqlite(
			tempDir,
			new Map([
				["alpha", [1, 0, 0]],
				["beta", [0, 1, 0]],
			]),
			{ limit: 5, hostname: "hosta" },
		);

		expect(results.map((entry) => entry.filePath)).toEqual(["aa.json:prompt", "bb.json:prompt"]);
		expect(results[0]?.model).toBe("alpha");
		expect(results[0]?.similarity).toBeCloseTo(0.6, 5);
		expect(results[1]?.model).toBe("beta");
		expect(results[1]?.similarity).toBeCloseTo(0, 5);
	});

	it("retrieves only the queried model's rows when a single model is queried", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a2.json:prompt", vector: [1, 0, 0], model: "beta" },
		]);
		appendHost("hostb", [{ filePath: "b1.json:prompt", vector: [1, 0, 0], model: "beta" }]);

		const results = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 5,
			hostname: "hosta",
		});

		expect(results.map((entry) => entry.filePath)).toEqual(["a1.json:prompt"]);
		expect(results.every((entry) => entry.model === "alpha")).toBe(true);
	});

	it("sees model-less rows only through the fallback model key (D-032)", () => {
		appendHost("hosta", [
			{ filePath: "legacy.json:prompt", vector: [1, 0, 0] },
			{ filePath: "a1.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" },
		]);

		const withoutFallback = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 5,
			hostname: "hosta",
			fallbackModel: "",
		});
		expect(withoutFallback.map((entry) => entry.filePath)).toEqual(["a1.json:prompt"]);

		const withFallback = queryIndexSqlite(tempDir, new Map([["", [1, 0, 0]]]), {
			limit: 5,
			hostname: "hosta",
			fallbackModel: "",
		});
		expect(withFallback.map((entry) => entry.filePath)).toEqual(["legacy.json:prompt"]);
	});

	it("skips dimension-mismatched rows instead of scoring them (D-032 NaN guard)", () => {
		appendHost("hosta", [
			{ filePath: "ok.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "wide.json:prompt", vector: [1, 0, 0, 0], model: "alpha" },
			{ filePath: "empty.json:prompt", vector: [], model: "alpha" },
		]);

		const results = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 5,
			hostname: "hosta",
		});

		expect(results.map((entry) => entry.filePath)).toEqual(["ok.json:prompt"]);
	});
});

describe("queryIndexSqlite — merged-read dedupe (issue #149, OI-4)", () => {
	// claim: issue-182-SC-8/4/derived-row-dedupe-order-and-limit-rules-remain-unchanged
	// claim text: row-ranked filters, dedupe, limits, and deterministic tie-breaks remain unchanged with derived vectors
	// scenario: Scenario: Row, round, and full-row parity stay within accepted bounds
	//   Given identical query vectors, model filters, dedupe, limits, and tie-breaks
	//   When row-ranked reads run on derived artifacts
	//   Then ordered outcomes retain the named filter, dedupe, limit, and tie-break rules
	it("returns a round embedded by two hosts once, first artifact in sorted order winning", () => {
		// Same labeled row in both artifacts with different vectors; the
		// artifact sorting first (index.hosta.sqlite) is the winner, exactly
		// as the CSV path's dedupe-then-score reads the merged shard set.
		appendHost("hosta", [{ filePath: "dup.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "dup.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" }]);
		expandHost("hosta");
		expandHost("hostb");

		const results = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 5,
			hostname: "hosta",
		});

		expect(results).toHaveLength(1);
		expect(results[0]?.filePath).toBe("dup.json:prompt");
		expect(results[0]?.vector).toEqual([1, 0, 0]);
	});

	it("keeps same-round rows of different models distinct (model is part of the merge key)", () => {
		appendHost("hosta", [
			{ filePath: "dup.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "dup.json:prompt", vector: [0, 1, 0], model: "beta" },
		]);

		const results = queryIndexSqlite(
			tempDir,
			new Map([
				["alpha", [1, 0, 0]],
				["beta", [0, 1, 0]],
			]),
			{ limit: 5, hostname: "hosta" },
		);

		expect(results).toHaveLength(2);
		expect(new Set(results.map((entry) => entry.model))).toEqual(new Set(["alpha", "beta"]));
	});
});

describe("loadIndexSqliteMerged — merged full-row read (unit-016)", () => {
	it("returns every row across artifacts in sorted order with read-time dedupe (first artifact wins)", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a2.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" },
		]);
		appendHost("hostb", [
			{ filePath: "a1.json:prompt", vector: [0, 1, 0], model: "alpha" }, // duplicate merge key — loses to hosta
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "beta" }, // different model — a distinct row
			{ filePath: "b1.json:prompt", vector: [0, 0, 1] }, // model-less row
		]);

		const entries = loadIndexSqliteMerged(tempDir, { hostname: "hosta" });

		expect(entries).toEqual([
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a2.json:prompt", vector: [0.6, 0.8, 0], model: "alpha" },
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "beta" },
			{ filePath: "b1.json:prompt", vector: [0, 0, 1] },
		]);
	});

	it("does not read legacy CSV shards (A-2: the first write converts them)", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		const b64 = Buffer.from(JSON.stringify([0, 1, 0])).toString("base64url");
		fs.writeFileSync(path.join(tempDir, "index.hostz"), `${b64},z1.json:prompt\n`);

		const entries = loadIndexSqliteMerged(tempDir, { hostname: "hosta" });

		expect(entries.map((entry) => entry.filePath)).toEqual(["a1.json:prompt"]);
	});

	it("returns [] for an empty or missing rounds directory", () => {
		expect(loadIndexSqliteMerged(tempDir)).toEqual([]);
		expect(loadIndexSqliteMerged(path.join(tempDir, "absent"))).toEqual([]);
	});

	it("skips a corrupt artifact with a warning and still returns the healthy rows", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		fs.writeFileSync(path.join(tempDir, "index.corrupt.sqlite"), "this is not a sqlite database");
		const warnings: string[] = [];

		const entries = loadIndexSqliteMerged(tempDir, { hostname: "hosta", warn: (message) => warnings.push(message) });

		expect(entries.map((entry) => entry.filePath)).toEqual(["a1.json:prompt"]);
		expect(warnings.some((message) => message.includes("index.corrupt.sqlite"))).toBe(true);
	});

	it("keeps duplicates when dedupe is disabled", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "a1.json:prompt", vector: [0, 1, 0], model: "alpha" }]);

		const entries = loadIndexSqliteMerged(tempDir, { hostname: "hosta", dedupe: false });

		expect(entries).toHaveLength(2);
	});
});

describe("loadIndexSqliteMergedMetadata — metadata-only merged read", () => {
	it("matches full-row pending and count results across artifact and model cases", () => {
		appendHost("hosta", [
			{ filePath: "current.json:prompt", vector: [1, 0], model: "current" },
			{ filePath: "current.json:response", vector: [0, 1], model: "current" },
			{ filePath: "stale.json:prompt", vector: [1, 0], model: "old" },
			{ filePath: "stale.json:response", vector: [0, 1], model: "current" },
			{ filePath: "legacy.json:prompt", vector: [1, 0] },
			{ filePath: "duplicate.json:prompt", vector: [1, 0], model: "current" },
		]);
		appendHost("hostb", [
			{ filePath: "duplicate.json:prompt", vector: [0, 1], model: "current" },
			{ filePath: "foreign.json:prompt", vector: [1, 0], model: "current" },
			{ filePath: "current.json:prompt", vector: [0, 1], model: "current" },
			{ filePath: "foreign-legacy.json:prompt", vector: [0, 1] },
		]);

		const full = loadIndexSqliteMerged(tempDir, { hostname: "hosta" });
		const metadata = loadIndexSqliteMergedMetadata(tempDir, { hostname: "hosta" });
		expect(metadata).toEqual(
			full.map(({ filePath, model }) => ({ filePath, ...(model === undefined ? {} : { model }) })),
		);
		expect(metadata.every((entry) => !("vector" in entry))).toBe(true);

		const files = [
			"current.json",
			"stale.json",
			"legacy.json",
			"foreign.json",
			"duplicate.json",
			"foreign-legacy.json",
			"missing.json",
		];
		const fullPlan = planStartupPendingScan(files, buildCurrentModelRowPredicate(full, "current"));
		const metadataPlan = planStartupPendingScan(files, buildCurrentModelRowPredicate(metadata, "current"));
		expect(metadataPlan).toEqual(fullPlan);
		expect(metadataPlan.pendingFiles).toEqual(["stale.json", "missing.json"]);
		expect(countUniqueIndexedRounds(metadata)).toBe(countUniqueIndexedRounds(full));
		expect(countUniqueIndexedRounds(metadata)).toBe(6);
	});

	it("skips corrupt artifacts with the existing warning semantics", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0], model: "alpha" }]);
		fs.writeFileSync(path.join(tempDir, "index.corrupt.sqlite"), "this is not a sqlite database");
		const warnings: string[] = [];

		const entries = loadIndexSqliteMergedMetadata(tempDir, {
			hostname: "hosta",
			warn: (message) => warnings.push(message),
		});

		expect(entries).toEqual([{ filePath: "a1.json:prompt", model: "alpha" }]);
		expect(warnings.some((message) => message.includes("index.corrupt.sqlite"))).toBe(true);
	});
});

describe("foreign read surface (issue #158 unit-018)", () => {
	it("returns every foreign artifact's rows in sorted artifact order, own and legacy excluded", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "b1.json:response", vector: [0, 1, 0], model: "alpha" }]);
		appendHost("hostc", [{ filePath: "c1.json:prompt", vector: [0, 0, 1], model: "alpha" }]);
		// A legacy CSV shard is not foreign SQLite work — it stays out.
		fs.writeFileSync(path.join(tempDir, "index.csv"), "bm90LWpzb24=,legacy.json:prompt\n");

		const foreign = loadForeignIndexSqlite(tempDir, { hostname: "hosta" });

		expect(foreign.map((artifact) => artifact.name)).toEqual(["index.hostb.sqlite", "index.hostc.sqlite"]);
		expect(foreign[0]?.entries).toEqual([{ filePath: "b1.json:response", vector: [0, 1, 0], model: "alpha" }]);
		expect(foreign[1]?.entries).toEqual([{ filePath: "c1.json:prompt", vector: [0, 0, 1], model: "alpha" }]);
	});

	it("skips a corrupt foreign artifact with a warning and still returns the healthy ones", () => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "b1.json:prompt", vector: [0, 1, 0], model: "alpha" }]);
		fs.writeFileSync(path.join(tempDir, "index.corrupt.sqlite"), "this is not a sqlite database");
		const warnings: string[] = [];

		const foreign = loadForeignIndexSqlite(tempDir, {
			hostname: "hosta",
			warn: (message) => warnings.push(message),
		});

		expect(foreign.map((artifact) => artifact.name)).toEqual(["index.hostb.sqlite"]);
		expect(foreign).toHaveLength(1);
		expect(warnings.some((message) => message.includes("index.corrupt.sqlite"))).toBe(true);
	});

	it("reports the foreign artifacts that still hold a row for a round file, by basename", () => {
		appendHost("hosta", [{ filePath: "stale.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		appendHost("hostb", [{ filePath: "stale.json:response", vector: [0, 1, 0], model: "alpha" }]);
		appendHost("hostc", [{ filePath: "other.json:prompt", vector: [0, 0, 1], model: "alpha" }]);

		const referencing = foreignSqliteShardsReferencing(tempDir, "stale.json", { hostname: "hosta" });

		expect(referencing).toEqual([path.join(tempDir, "index.hostb.sqlite")]);
		expect(foreignSqliteShardsReferencing(tempDir, "gone.json", { hostname: "hosta" })).toEqual([]);
	});
});

describe("hostile artifact filenames cannot break ATTACH (PR-174 F5)", () => {
	/**
	 * Both probe shapes from review F5 (comment 7880218470): a single quote
	 * in an artifact filename reaches `ATTACH DATABASE '${uri}'` on the
	 * query surfaces. Without `''` escaping, shape 1 breaks the string
	 * literal (`unrecognized token`) and shape 2 comments out
	 * `AS "artifact0"` — the artifact is skipped as corrupt or attached
	 * under a truncated name. With the escaping, both attach as themselves
	 * and their rows are retrievable. (The merged full-row read surface is
	 * not exercised here: it opens each artifact directly, no SQL
	 * interpolation — `readIndexSqliteRows`.)
	 */
	it.each([
		["index.evil'; ATTACH x.sqlite", "quote terminates the literal, leaving bare SQL tokens"],
		["index.evil'--rest.sqlite", "quote + double-dash comments out the rest of the statement"],
	])("retrieves rows from %s via the ATTACH query surface (%s)", (hostileName, _rationale) => {
		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		// The hostile name is a discovered foreign artifact of the same shape
		// the sync mechanism can deliver: `index.<hostId>.sqlite`.
		fs.renameSync(path.join(tempDir, "index.hosta.sqlite"), path.join(tempDir, hostileName));
		const warnings: string[] = [];

		const results = queryIndexSqlite(tempDir, new Map([["alpha", [1, 0, 0]]]), {
			limit: 5,
			hostname: "anotherhost",
			warn: (message) => warnings.push(message),
		});

		expect(warnings).toEqual([]);
		expect(results.map((entry) => entry.filePath)).toEqual(["a1.json:prompt"]);
	});
});

describe("aggregate query surface (PR-174 F2)", () => {
	// The four full-index load sites of review F2 (comment 7880218470) are
	// replaced by these aggregates: SELECT DISTINCT model, COUNT(DISTINCT
	// round key), and a LIMIT 1 emptiness probe. Only the aggregate result
	// (or a ranked retrieval's top-k) is fetched into the process.

	it("discovers the distinct models across artifacts, mapping model-less rows to the fallback", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a2.json:response", vector: [1, 0, 0] }, // model-less
		]);
		appendHost("hostb", [
			{ filePath: "b1.json:prompt", vector: [1, 0, 0], model: "beta" },
			{ filePath: "a2.json:response", vector: [1, 0, 0] }, // same model-less row, foreign copy
		]);

		const models = distinctIndexModelsSqlite(tempDir, { hostname: "hosta", fallbackModel: "current" });

		expect(models).toEqual(["alpha", "current", "beta"]);
	});

	it("restricts model discovery to the scoped round files", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a2.json:prompt", vector: [0, 1, 0], model: "beta" },
		]);

		const models = distinctIndexModelsSqlite(tempDir, {
			hostname: "hosta",
			fallbackModel: "current",
			scopeRoundFiles: new Set(["a2.json"]),
		});

		expect(models).toEqual(["beta"]);
	});

	it("returns no models for an empty or missing store", () => {
		expect(distinctIndexModelsSqlite(tempDir, { hostname: "hosta" })).toEqual([]);
	});

	it("counts DISTINCT rounds — labeled rows of one round once, shared rounds across hosts once", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a1.json:response", vector: [0, 1, 0], model: "alpha" },
			{ filePath: "a2.json:prompt", vector: [0, 0, 1], model: "alpha" },
		]);
		appendHost("hostb", [
			{ filePath: "b1.json:prompt", vector: [1, 0, 0], model: "beta" },
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }, // dedupes against hosta
		]);

		const count = countIndexedRoundsSqlite(tempDir, { hostname: "hosta" });

		expect(count).toBe(3); // a1, a2, b1 — not 5 rows
		// Equivalence anchor: the aggregate count equals the JS distinct-round
		// count over the merged full-row read it replaces.
		expect(count).toBe(countUniqueIndexedRounds(loadIndexSqliteMerged(tempDir, { hostname: "hosta" })));
	});

	it("restricts the round count to the scoped round files", () => {
		appendHost("hosta", [
			{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
			{ filePath: "a2.json:prompt", vector: [0, 1, 0], model: "alpha" },
		]);

		expect(countIndexedRoundsSqlite(tempDir, { hostname: "hosta", scopeRoundFiles: new Set(["a2.json"]) })).toBe(1);
	});

	it("probes emptiness with LIMIT 1 — false for empty, true for any row, scoped for scope presence", () => {
		expect(indexStoreHasRowsSqlite(tempDir, { hostname: "hosta" })).toBe(false);

		appendHost("hosta", [{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" }]);

		expect(indexStoreHasRowsSqlite(tempDir, { hostname: "hosta" })).toBe(true);
		expect(indexStoreHasRowsSqlite(tempDir, { hostname: "hosta", scopeRoundFiles: new Set(["a1.json"]) })).toBe(true);
		expect(indexStoreHasRowsSqlite(tempDir, { hostname: "hosta", scopeRoundFiles: new Set(["nope.json"]) })).toBe(
			false,
		);
	});

	it("fetches only the aggregate result regardless of store size", () => {
		const many = Array.from({ length: 5000 }, (_, i) => ({
			filePath: `filler${String(i).padStart(4, "0")}.json:prompt`,
			vector: [1, i / 5000, 0],
			model: "alpha",
		}));
		appendHost("hosta", many);

		const { result: models, fetchedRows: modelRows } = withFetchedRowCount(() =>
			distinctIndexModelsSqlite(tempDir, { hostname: "hosta" }),
		);
		const { result: count, fetchedRows: countRows } = withFetchedRowCount(() =>
			countIndexedRoundsSqlite(tempDir, { hostname: "hosta" }),
		);
		const { result: hasRows, fetchedRows: probeRows } = withFetchedRowCount(() =>
			indexStoreHasRowsSqlite(tempDir, { hostname: "hosta" }),
		);

		expect(models).toEqual(["alpha"]);
		expect(count).toBe(5000);
		expect(hasRows).toBe(true);
		// 5000-row store: the DISTINCT probe fetches 1 model, COUNT 1 number,
		// emptiness 1 row — never the rows themselves.
		expect(modelRows + countRows + probeRows).toBeLessThanOrEqual(3);
	});
});
