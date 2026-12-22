import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBm25Index, roundTextForBm25, scoreBm25Query, tokenizeBm25 } from "./bm25-index.ts";
import {
	type Bm25Store,
	loadOrRebuildBm25StoreForRead,
	openBm25Store,
	openBm25StoreWithImport,
	ownBm25SqliteFilename,
	ownBm25SqlitePath,
	rebuildBm25StoreFromRounds,
} from "./bm25-store.ts";
import type { RoundData } from "./round-data.ts";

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

/** Write one round fixture file into the temp rounds directory. */
function writeRound(fileName: string, round: Pick<RoundData, "userPrompt" | "responseSequence">): void {
	fs.writeFileSync(path.join(tempDir, fileName), JSON.stringify(round));
}

/** Create a valid SQLite artifact whose docs table lacks the required length column. */
function writeWrongSchemaArtifact(hostId = "cowork"): void {
	const artifact = ownBm25SqlitePath(tempDir, { configuredHostId: hostId });
	const db = new DatabaseSync(artifact);
	try {
		db.exec("CREATE TABLE docs (id INTEGER PRIMARY KEY, file_name TEXT NOT NULL UNIQUE)");
		db.prepare("INSERT INTO docs (file_name) VALUES (?)").run("stale.json");
	} finally {
		db.close();
	}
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
	// F5: the probe measures the query surface only — gc immediately around
	// `score`, fixture setup outside the delta — on genuinely different corpus
	// sizes with an identical result set, so any corpus-sized heap growth is
	// attributable to the query, not to fixture construction.
	if (typeof global.gc !== "function") {
		// Without --expose-gc the probe cannot measure; skip rather than fake a
		// bound. vitest.config.ts passes --expose-gc via test.execArgv, so the
		// suite always measures.
		return;
	}

	const buildCorpus = (hostId: string, fillerCount: number): Bm25Store => {
		const store = openBm25Store(path.join(tempDir, hostId), { configuredHostId: hostId });
		const docs: Array<{ fileName: string; text: string }> = [
			{ fileName: "needle.json", text: "the needle term appears exactly once here" },
		];
		for (let i = 0; i < fillerCount; i++) {
			docs.push({
				fileName: `filler${i}.json`,
				text: `filler doc ${i} about unrelated corpus material token${i % 13}`,
			});
		}
		store.upsertMany(docs);
		return store;
	};

	// Query-only heap cost: the result set is identical in both corpora (one
	// needle document), so growth beyond the query's own result size is leak.
	const measureQueryHeap = (store: Bm25Store): number => {
		if (typeof global.gc !== "function") return -1; // defensive; the suite exposes gc
		global.gc();
		global.gc();
		const baseline = process.memoryUsage().heapUsed;
		const scores = store.score("needle term");
		expect(scores.size).toBe(1);
		return process.memoryUsage().heapUsed - baseline;
	};

	// Two synthetic corpora of genuinely increasing size (10x apart), same query.
	const growthSmall = measureQueryHeap(buildCorpus("heap-small", 500));
	const growthLarge = measureQueryHeap(buildCorpus("heap-large", 5000));
	if (growthSmall < 0 || growthLarge < 0) return;

	// Bounded means: a query whose result size is fixed costs the same heap at
	// 500 docs and at 5000 docs. An O(corpus) query surface (a whole-store
	// parse into the heap) would scale the growth with the 10x corpus; a
	// bounded query surface stays within a few MB of itself.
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
it("matches the legacy JSON index on the golden-shaped corpus with lexically active queries", () => {
	// F5: the anchor is golden-eval shaped — a rounds directory of round files
	// (prompt + response + tool text) loaded through the production corpus→store
	// path — and every anchor query is lexically active: its BM25 channel
	// demonstrably ranks. A dormant lexical channel (the failure mode that let
	// a byte-identical but non-exercising eval diff pass) fails the activity
	// assertions below.
	const roundsDir = path.join(tempDir, "rounds");
	fs.mkdirSync(roundsDir, { recursive: true });
	const goldenRounds: RoundData[] = [
		{
			userPrompt: "quokka colony altitude surveys",
			responseSequence: "the quokka team logs altitude data",
			turnIndex: 0,
		},
		{ userPrompt: "basalt columns coastline", responseSequence: "basalt formations weather", turnIndex: 1 },
		{ userPrompt: "lichen growth on granite", responseSequence: "lichen slow growth", turnIndex: 2 },
		{ userPrompt: "quokka quota quarterly report", responseSequence: "quokka quota numbers", turnIndex: 3 },
		{ userPrompt: "trombone marimba rehearsal", responseSequence: "brass practice", turnIndex: 4 },
		{ userPrompt: "pelican velveteen harvest", responseSequence: "textile notes", turnIndex: 5 },
		{ userPrompt: "zucchini lantern brisket", responseSequence: "garden supper", turnIndex: 6 },
		{ userPrompt: "nebulae chess architecture", responseSequence: "hobby boards", turnIndex: 7 },
		{ userPrompt: "kitchen appliances gardening pottery fishing", responseSequence: "weekend crafts", turnIndex: 8 },
		{ userPrompt: "embeddings cached vectors semantic", responseSequence: "model cache", turnIndex: 9 },
		{
			userPrompt: "search interactions tool registry",
			responseSequence: "get round details registry",
			toolCallNames: ["search_interactions"],
			turnIndex: 10,
		},
		{ userPrompt: "mixer gain stage", responseSequence: "levels", turnIndex: 11 },
	];
	goldenRounds.forEach((round, index) => {
		fs.writeFileSync(path.join(roundsDir, `round-${index}.json`), JSON.stringify(round));
	});

	// Store side: the production corpus→store path (D-010) — rebuild from the
	// round files, exactly like the read loader and rebuild-bm25.
	const store = openBm25Store(roundsDir, { configuredHostId: "golden-host" });
	expect(rebuildBm25StoreFromRounds(store, roundsDir)).toBe(goldenRounds.length);

	// Legacy side: the frozen index over the same round files, text derived
	// exactly like the store's (roundTextForBm25) — the frozen formula's own
	// input derivation.
	const legacy = buildBm25Index(
		goldenRounds.map((round, index) => ({ fileName: `round-${index}.json`, text: roundTextForBm25(round) })),
	);

	// Lexically active anchors: [query, lexically-predicted top round].
	const anchorQueries: ReadonlyArray<[string, string]> = [
		["quokka altitude", "round-0.json"],
		["basalt coastline", "round-1.json"],
		["lichen granite", "round-2.json"],
		["quota numbers", "round-3.json"],
		["search interactions registry", "round-10.json"],
	];

	for (const [query, predictedTop] of anchorQueries) {
		const expected = scoreBm25Query(legacy, query);
		const actual = store.score(query);
		// Same rounds.
		expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
		// Same scores (frozen formula, to 1e-10).
		for (const [fileName, score] of expected) {
			expect(actual.get(fileName)).toBeCloseTo(score, 10);
		}
		// Lexical activity: the BM25 channel actually ranks — non-empty map,
		// and the lexically-predicted round is the strict top.
		expect(actual.size).toBeGreaterThan(0);
		const ranked = [...actual.entries()].sort((x, y) => y[1] - x[1]);
		expect(ranked[0][0]).toBe(predictedTop);
		if (ranked.length > 1) {
			expect(ranked[0][1]).toBeGreaterThan(ranked[1][1]);
		}
		// Same ranking as the legacy path — the scores are distinct, so the
		// score-descending order is well-defined on both sides (no tie-order
		// dependence; order preservation is not a goal, F6 accepted).
		expect(ranked.map(([name]) => name)).toEqual(
			[...expected.entries()].sort((x, y) => y[1] - x[1]).map(([name]) => name),
		);
	}

	// A query whose hits span two rounds: the hit SET is score-driven (both
	// rounds carry the term); near-tie order between them is not asserted.
	const quokkaHits = store.score("quokka");
	expect([...quokkaHits.keys()].sort()).toEqual(["round-0.json", "round-3.json"]);
	expect([...scoreBm25Query(legacy, "quokka").keys()].sort()).toEqual(["round-0.json", "round-3.json"]);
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

// claim: bm25-review-round3-SC-6/PR177:R3.F8/preserves-proto-tokens-in-both-bm25-implementations
// claim text: a document containing __proto__ tokens retains their term frequency and is returned by token queries in both BM25 implementations
// scenario: Scenario: __proto__ tokens remain retrievable in both BM25 implementations
//   Given a document containing __proto__ twice
//   When the document is indexed by the legacy BM25 implementation and the SQLite store
//   Then both implementations retain a term frequency of 2 for __proto__
//   And both implementations return the document for a __proto__ query
it("preserves __proto__ tokens in both BM25 implementations", () => {
	const text = "__proto__ __proto__ other";
	expect(tokenizeBm25(text).filter((token) => token === "__proto__")).toHaveLength(2);

	const legacy = buildBm25Index([{ fileName: "a.json", text }]);
	const store = openStore();
	store.upsert("a.json", text);

	expect(scoreBm25Query(legacy, "__proto__").get("a.json")).toBeGreaterThan(0);
	expect(store.score("__proto__").get("a.json")).toBeGreaterThan(0);
	expect(Object.getOwnPropertyDescriptor(legacy.documents["a.json"]?.termFrequencies, "__proto__")?.value).toBe(2);
	expect(Object.getOwnPropertyDescriptor(store.document("a.json")?.termFrequencies, "__proto__")?.value).toBe(2);
});

it("a reader's stale empty-store rebuild revalidates in-transaction and serves a concurrent writer's committed upsert", () => {
	// claim: bm25-review-round2-SC-4/PR177:R2.F5/empty-rebuild-recheck-preserves-concurrent-writer
	// claim text: a reader's empty-store rebuild re-checks emptiness inside its ordered write transaction, so a writer's upsert committed while the reader scanned the round files is never erased, and the reader's cached read handle serves the surviving document
	// scenario: Scenario: Concurrent writer survives a stale empty-store rebuild
	//   Given an empty BM25 SQLite artifact and a historical round file
	//   When a reader passes the empty check and scans the round files
	//   And a second-connection writer commits an upsert before the reader's rebuild transaction
	//   Then the reader's rebuild is skipped by the in-transaction recheck
	//   And the reader's handle serves the writer's committed document
	writeRound("reader.json", { userPrompt: "stalebuild scan marker", responseSequence: "round text" });
	let writerCommitted = false;
	// The writer's upsert lands exactly in the reader's check-to-rebuild
	// window: the first round-file read inside the scan commits it on a
	// second connection to the same artifact.
	const hookedReadFileSync = ((filePath: fs.PathOrFileDescriptor, options?: Parameters<typeof fs.readFileSync>[1]) => {
		if (!writerCommitted) {
			writerCommitted = true;
			openBm25Store(tempDir, { configuredHostId: "cowork" }).upsert(
				"writer.json",
				"concurrentwriter survives the rebuild window",
			);
		}
		return fs.readFileSync(filePath, options);
	}) as typeof fs.readFileSync;
	const readStore = loadOrRebuildBm25StoreForRead(tempDir, {
		configuredHostId: "cowork",
		fsImpl: { ...fs, readFileSync: hookedReadFileSync },
	});
	// The rebuild saw the writer's commit inside its transaction and skipped;
	// the interleaving observed through the reader's handle is 0→1→1, never 0→1→0.
	expect(readStore.documentCount).toBe(1);
	expect(readStore.document("writer.json")).toBeDefined();
	expect(readStore.score("concurrentwriter").get("writer.json")).toBeGreaterThan(0);
	expect(readStore.document("reader.json")).toBeUndefined();
});

it("rebuildIfEmpty performs the guarded rebuild only when the store is still empty in-transaction", () => {
	// claim: bm25-review-round2-SC-4/PR177:R2.F5/rebuild-if-empty-two-connection-guard
	// claim text: the guarded rebuild primitive re-checks emptiness inside its write transaction — a second connection's committed upsert makes it a no-op, and it only replaces when the store is still empty
	// scenario: Scenario: Guarded rebuild skips a concurrently committed document
	//   Given an empty BM25 SQLite artifact observed by connection A
	//   When a second connection commits an upsert before A's guarded rebuild
	//   Then A's guarded rebuild is a no-op and the writer's document survives
	//   And an empty store is rebuilt normally
	const guarded = openStore();
	openStore().upsert("writer.json", "concurrentwriter survives the rebuild");
	expect(guarded.rebuildIfEmpty([{ fileName: "reader.json", text: "stalebuild scan marker" }])).toBe(false);
	expect(guarded.documentCount).toBe(1);
	expect(guarded.document("writer.json")).toBeDefined();
	expect(guarded.document("reader.json")).toBeUndefined();

	const empty = openStore("otherhost"); // fresh artifact — the temp dir's default artifact already carries rows
	expect(empty.rebuildIfEmpty([{ fileName: "reader.json", text: "stalebuild scan marker" }])).toBe(true);
	expect(empty.document("reader.json")).toBeDefined();
});

// claim: bm25-review-round3-SC-3/PR177:R3.F3/rebuilds-wrong-schema-artifact-through-read-opener
// claim text: a valid SQLite artifact with an incompatible BM25 schema is discarded and rebuilt from rounds by the read opener
// scenario: Scenario: Wrong-schema artifact recovered by a reader
//   Given a valid SQLite artifact whose docs table has id and file_name but no length column
//   And a historical round file
//   When the read opener loads the store
//   Then the incompatible artifact is replaced by a rebuild from the round files
//   And search returns the historical round
it("rebuilds a wrong-schema artifact through the read opener", () => {
	writeRound("historical.json", { userPrompt: "wrongschema read marker", responseSequence: "historical response" });
	writeWrongSchemaArtifact();

	const store = loadOrRebuildBm25StoreForRead(tempDir, { configuredHostId: "cowork" });

	expect(store.document("historical.json")).toBeDefined();
	expect(store.document("stale.json")).toBeUndefined();
	expect(store.score("wrongschema").get("historical.json")).toBeGreaterThan(0);
});

// claim: bm25-review-round3-SC-3/PR177:R3.F3/rebuilds-wrong-schema-artifact-through-write-opener
// claim text: a valid SQLite artifact with an incompatible BM25 schema is discarded and rebuilt from rounds by the write opener
// scenario: Scenario: Wrong-schema artifact recovered by a writer
//   Given a valid SQLite artifact whose docs table has id and file_name but no length column
//   And a historical round file
//   When the write opener loads the store and persists a new document
//   Then the historical round is rebuilt and both historical and new documents are searchable
it("rebuilds a wrong-schema artifact through the write opener", () => {
	writeRound("historical.json", { userPrompt: "wrongschema write marker", responseSequence: "historical response" });
	writeWrongSchemaArtifact();

	const store = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
	store.upsert("fresh.json", "fresh write marker");

	expect(store.document("historical.json")).toBeDefined();
	expect(store.document("stale.json")).toBeUndefined();
	expect(store.score("wrongschema").get("historical.json")).toBeGreaterThan(0);
	expect(store.score("fresh").get("fresh.json")).toBeGreaterThan(0);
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
