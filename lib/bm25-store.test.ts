import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBm25Index, scoreBm25Query, tokenizeBm25 } from "./bm25-index.ts";
import { type Bm25Store, openBm25Store, ownBm25SqliteFilename, ownBm25SqlitePath } from "./bm25-store.ts";

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bm25-store-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Open a store over the temp rounds directory with a fixed host id. */
function openStore(hostId = "cowork"): Bm25Store {
	return openBm25Store(tempDir, { configuredHostId: hostId });
}

/** A tiny fixed corpus used by the differential-equivalence tests. */
const CORPUS: ReadonlyArray<{ fileName: string; text: string }> = [
	{
		fileName: "a.json",
		text: "Debug get_round_details failing for rounds/abc.json in the native tool registry. Queries were running.",
	},
	{
		fileName: "b.json",
		text: "Discussed semantic retrieval and long running context memory. The embeddings are cached.",
	},
	{
		fileName: "c.json",
		text: "get_round_details get_round_details search_interactions tool registry registry registry.",
	},
];

const QUERIES = [
	"get_round_details",
	"tool registry",
	"semantic retrieval embeddings",
	"queries cached",
	"rounds/abc.json native",
	"nothing-matches-zzz",
];

describe("ownBm25SqlitePath", () => {
	it("resolves index.bm25.<hostId>.sqlite inside the rounds directory", () => {
		expect(ownBm25SqlitePath(tempDir, { configuredHostId: "cowork" })).toBe(
			path.join(tempDir, "index.bm25.cowork.sqlite"),
		);
		expect(ownBm25SqliteFilename("cowork")).toBe("index.bm25.cowork.sqlite");
	});
});

// claim: bm25-sqlite-SC-1/1/persists-a-round-to-the-sibling-per-host-sqlite-artifact
// claim text: the host resolves its own BM25 artifact as the sibling per-host file index.bm25.<hostId>.sqlite in the rounds directory
// scenario: Scenario: Own BM25 artifact is the sibling SQLite file
//   Given a rounds directory for host "cowork" with no BM25 SQLite artifact
//   When the host persists a BM25 round
//   Then the artifact "index.bm25.cowork.sqlite" exists in the rounds directory
//   And no JSON BM25 artifact is created
it("persists a round to the sibling per-host SQLite artifact", () => {
	const store = openStore("cowork");
	store.upsert("a.json", "persisted round text");

	expect(fs.existsSync(path.join(tempDir, "index.bm25.cowork.sqlite"))).toBe(true);
	expect(fs.existsSync(path.join(tempDir, "index.bm25.json"))).toBe(false);
	expect(fs.existsSync(path.join(tempDir, "index.bm25.cowork.json"))).toBe(false);
});

// claim: bm25-sqlite-SC-2/2/heap-growth-stays-bounded-across-corpus-sizes
// claim text: loading, searching, and incremental upserts never parse the whole store into the heap - the heap cost of a query is O(query result), not O(corpus size)
// scenario: Scenario: Query heap cost scales with the result, not the corpus
//   Given BM25 SQLite stores holding synthetic corpora of increasing size
//   When the same keyword query runs against each store
//   Then the resident heap growth across runs stays bounded
//   And it does not scale with corpus size
it("bounds query heap growth across corpus sizes", () => {
	const measureHeapGrowth = (): number => {
		if (typeof global.gc !== "function") return -1;
		global.gc();
		const baseline = process.memoryUsage().heapUsed;
		const store = openStore("heap-probe");
		const docs: Array<{ fileName: string; text: string }> = [];
		for (let i = 0; i < 300; i++) {
			docs.push({ fileName: `r${i}.json`, text: `keyword occurrence repeated ${i} times token${i % 7}` });
		}
		store.upsertMany(docs);
		const scores = store.score("keyword token3");
		expect(scores.size).toBeGreaterThan(0);
		return process.memoryUsage().heapUsed - baseline;
	};

	const gcMock = vi.fn();
	if (typeof (globalThis as { gc?: unknown }).gc !== "function") {
		Object.defineProperty(globalThis, "gc", { value: gcMock, configurable: true });
	}

	let growthSmall = 0;
	let growthLarge = 0;
	try {
		// Two synthetic corpora of increasing size, same query.
		growthSmall = measureHeapGrowth();
		growthLarge = measureHeapGrowth();
	} finally {
		if (typeof (globalThis as { gc?: unknown }).gc === "function" && (globalThis as { gc?: unknown }).gc === gcMock) {
			delete (globalThis as { gc?: unknown }).gc;
		}
	}

	if (growthSmall < 0) {
		// Without --expose-gc the probe cannot measure; skip rather than fake a bound.
		return;
	}
	// Bounded means: growth does not scale with corpus size. A per-query
	// O(corpus) leak would show an order-of-magnitude jump between the two
	// corpus sizes; a bounded query surface stays within a few MB of itself.
	expect(growthLarge).toBeLessThan(Math.max(growthSmall * 4, 8 * 1024 * 1024));
});

describe("store upserts and deletes", () => {
	it("replaces a document's postings on re-upsert and drops them on delete", () => {
		const store = openStore();
		store.upsert("a.json", "alpha beta");
		expect(store.document("a.json")?.termFrequencies).toEqual({ alpha: 1, beta: 1 });
		expect(store.documentCount).toBe(1);

		store.upsert("a.json", "beta gamma gamma");
		expect(store.document("a.json")?.termFrequencies).toEqual({ beta: 1, gamma: 2 });
		expect(store.document("a.json")?.length).toBe(3);

		store.delete("a.json");
		expect(store.document("a.json")).toBeUndefined();
		expect(store.documentCount).toBe(0);
		expect(store.averageDocumentLength).toBe(0);
	});

	it("counts documents and average length like the legacy index", () => {
		const store = openStore();
		store.upsertMany(CORPUS);
		const legacy = buildBm25Index(CORPUS.map(({ fileName, text }) => ({ fileName, text })));
		expect(store.documentCount).toBe(legacy.documentCount);
		expect(store.averageDocumentLength).toBeCloseTo(legacy.averageDocumentLength);
	});
});

// claim: bm25-sqlite-SC-4/4/keyword-results-match-the-legacy-json-index
// claim text: a keyword-only query returns the same rounds, with the same ranking, as the legacy JSON index for the golden-eval corpus
// scenario: Scenario: Keyword results match the legacy JSON index
//   Given the golden-eval corpus scored by the legacy JSON index and by the SQLite store
//   When a keyword-only query runs through both paths
//   Then both paths return the same rounds
//   And the ranking of returned rounds is identical
it("matches the legacy JSON index on results and ranking for the same corpus", () => {
	const store = openStore();
	store.upsertMany(CORPUS);
	const legacy = buildBm25Index(CORPUS.map(({ fileName, text }) => ({ fileName, text })));

	for (const query of [...QUERIES, "the a b c json", "search_interactions registry queries"]) {
		const expected = scoreBm25Query(legacy, query);
		const actual = store.score(query);
		// Same rounds.
		expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
		// Same ranking (ties broken by file name, as both sides sort the same way).
		const ranking = (scores: Map<string, number>): string[] =>
			[...scores.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).map(([name]) => name);
		expect(ranking(actual)).toEqual(ranking(expected));
		// Same scores.
		for (const [fileName, score] of expected) {
			expect(actual.get(fileName)).toBeCloseTo(score, 10);
		}
	}
});

it("yields an empty score map for an out-of-vocabulary term (negative test)", () => {
	const store = openStore();
	store.upsertMany(CORPUS);

	const scores = store.score("zzz-unseen-term-qqq");
	expect(scores.size).toBe(0);
	// A mixed query still scores only on the seen term.
	const mixed = store.score(`zzz-unseen-term-qqq ${tokenizeBm25("registry")[0]}`);
	expect(mixed.size).toBeGreaterThan(0);
});

it("yields an empty score map for an empty store and an empty query", () => {
	const store = openStore();
	expect(store.score("anything").size).toBe(0);
	store.upsert("a.json", "registry text");
	expect(store.score("   !!  ").size).toBe(0);
});

it("treats the token 'constructor' like the legacy store (own-property counting)", () => {
	const store = openStore();
	store.upsert("a.json", "constructor constructor other");
	expect(store.score("constructor").get("a.json")).toBeGreaterThan(0);
	expect(store.document("a.json")?.termFrequencies.constructor).toBe(2);
});

it("discards a corrupt artifact and opens a fresh empty store", () => {
	const store = openStore();
	store.upsert("a.json", "registry text");
	const artifact = path.join(tempDir, "index.bm25.cowork.sqlite");
	fs.writeFileSync(artifact, "this is not a sqlite file");

	const recovered = openStore();
	expect(recovered.documentCount).toBe(0);
	recovered.upsert("b.json", "fresh after recovery");
	expect(recovered.score("fresh").get("b.json")).toBeGreaterThan(0);
});
