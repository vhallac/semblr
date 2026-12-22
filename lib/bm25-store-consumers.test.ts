/**
 * Issue #159 unit-004 — read-side routing: hybrid search through the store.
 *
 * claim: bm25-sqlite-SC-3/3 — the extension BM25 flush, just rebuild-bm25,
 *   and the hybrid-search read path all serve from the SQLite store
 * claim: bm25-sqlite-BR-1/BVR-1 — per-model query behavior on the hybrid
 *   query surface is preserved when BM25 scores come from the SQLite store
 *   (Story A extension 2.b semantics, decision 032)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEGACY_BM25_FILENAME } from "../lib/bm25-index.ts";
import { openBm25Store, openBm25StoreWithImport, ownBm25SqliteFilename, ownBm25SqlitePath } from "../lib/bm25-store.ts";
import { createRoundFilePath } from "../lib/hash.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { RoundData } from "../lib/round-data.ts";
import { loadSemblrConfig } from "../lib/semblr-config.ts";
import { runEvalRetrieval } from "../scripts/eval-retrieval.ts";
import { runRebuildBm25 } from "../scripts/rebuild-bm25.ts";
import { type InjectionQueryCache, loadBm25ReadStore, scoreInjectionRounds } from "../src/semblr.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm25-store-consumers-"));
	dirs.push(dir);
	return dir;
}

/** Write a round file and return its deterministic round-file name. */
function writeRound(roundsDir: string, round: RoundData): string {
	const fileName = createRoundFilePath(round.userPrompt, round.responseSequence, round.toolCalls);
	fs.writeFileSync(path.join(roundsDir, fileName), JSON.stringify(round, null, 2));
	return fileName;
}

// ────────────────────────────────────────────────────────────────────────
// claim: bm25-sqlite-SC-3/3/all-named-consumers-serve-from-the-sqlite-store
// claim text: the extension BM25 flush, just rebuild-bm25, and the hybrid-search
//   read path all serve from the SQLite store
// scenario: Scenario: All named consumers serve from the SQLite store
//   Given a rounds directory whose only BM25 artifact is the SQLite store
//   When the extension BM25 flush runs
//   And just rebuild-bm25 runs
//   And a hybrid-search keyword query runs
//   Then each consumer reads or writes the SQLite store
//   And no consumer reads a JSON index artifact
// ────────────────────────────────────────────────────────────────────────
describe("unit-004: the named BM25 consumers all serve the SQLite store", () => {
	it("flush writes, rebuild-bm25 rebuilds, and the hybrid read path scores — with a JSON artifact present and never consulted", async () => {
		const roundsDir = tmpDir();
		const hostId = "host-a";

		// (1) The extension-flush seam: the write opener the extension's lazy
		// handle holds (openBm25StoreWithImport — src/semblr.ts getBm25Store).
		// No legacy JSON exists yet: a fresh host's first write opens clean.
		const flushed = openBm25StoreWithImport(roundsDir, { configuredHostId: hostId });
		flushed.upsert("flushed.json", "the extension flush persists rounds into the sqlite store");
		expect(flushed.score("sqlite").get("flushed.json")).toBeGreaterThan(0);

		// A legacy JSON artifact exists and holds DIFFERENT content than the
		// rounds. If the rebuild or the read path consulted it, the assertions
		// below would surface that content. (The write opener ran before this
		// file appeared — a fresh host's flush has nothing to import.)
		const legacyPath = path.join(roundsDir, `index.bm25.${hostId}.json`);
		fs.writeFileSync(
			legacyPath,
			JSON.stringify({
				version: 1,
				documentCount: 1,
				averageDocumentLength: 3,
				documents: { "poison-round.json": { length: 3, termFrequencies: { poison: 3 } } },
			}),
		);

		// (2) just rebuild-bm25: driven by the round files alone (D-010) — the
		// flushed doc's round file is absent, so the rebuild drops it.
		fs.writeFileSync(
			path.join(roundsDir, "rebuilt.json"),
			JSON.stringify({
				userPrompt: "Why does search_interactions miss get_round_details?",
				responseSequence: "The fix is a BM25 sidecar index.",
				turnIndex: 0,
			}),
		);
		await expect(runRebuildBm25({ roundsDir, hostname: hostId })).resolves.toBe(0);
		const afterRebuild = openBm25Store(roundsDir, { configuredHostId: hostId });
		expect(afterRebuild.document("flushed.json")).toBeUndefined();
		expect(afterRebuild.document("poison-round.json")).toBeUndefined();

		// (3) The hybrid-read seam: the extension's read opener (loadBm25ReadStore
		// — the seam the context hook and the search tool call) scores from the
		// SQLite store — not the JSON.
		const readStore = loadBm25ReadStore(roundsDir, hostId);
		expect(readStore.score("get_round_details").get("rebuilt.json")).toBeGreaterThan(0);
		expect(readStore.score("poison").size).toBe(0);

		// The JSON artifact stays on disk (D-b) but is never rewritten or read:
		// its content is byte-identical to what we wrote above.
		const jsonAfter = JSON.parse(fs.readFileSync(legacyPath, "utf-8"));
		expect(Object.keys(jsonAfter.documents)).toEqual(["poison-round.json"]);
		// No other JSON BM25 artifact exists anywhere in the rounds directory.
		const jsonArtifacts = fs
			.readdirSync(roundsDir)
			.filter((file) => /^index(\..*)?\.bm25.*\.json$/.test(file) || file === LEGACY_BM25_FILENAME);
		expect(jsonArtifacts).toEqual([`index.bm25.${hostId}.json`]);
	});

	it("an absent store artifact is rebuilt from the rounds for reading; a corrupt one discards, rebuilds, and scores", async () => {
		const roundsDir = tmpDir();
		const hostId = "host-a";
		fs.writeFileSync(
			path.join(roundsDir, "absent.json"),
			JSON.stringify({
				userPrompt: "a round whose text must appear after the absent-artifact rebuild",
				responseSequence: "response about rebuilds",
				turnIndex: 0,
			}),
		);

		// Absent artifact: the extension's read seam rebuilds from rounds. The
		// artifact itself is created by the open; the content comes from the
		// round file.
		const rebuilt = loadBm25ReadStore(roundsDir, hostId);
		expect(rebuilt.score("rebuild").get("absent.json")).toBeGreaterThan(0);
		expect(rebuilt.document("absent.json")).toBeDefined();
		expect(fs.existsSync(ownBm25SqlitePath(roundsDir, { configuredHostId: hostId }))).toBe(true);

		// Corrupt artifact: discarded under the recovery lock, rebuilt, queries
		// work — through the same production read seam.
		const corruptDir = tmpDir();
		fs.writeFileSync(
			path.join(corruptDir, "corrupt.json"),
			JSON.stringify({ userPrompt: "corrupt artifact probe round text", responseSequence: "r", turnIndex: 0 }),
		);
		fs.writeFileSync(path.join(corruptDir, ownBm25SqliteFilename(hostId)), "not a sqlite database");
		const recovered = loadBm25ReadStore(corruptDir, hostId);
		expect(recovered.score("probe").get("corrupt.json")).toBeGreaterThan(0);
	});
});

// ────────────────────────────────────────────────────────────────────────
// claim: bm25-sqlite-BR-1/BVR-1/per-model-query-behavior-is-preserved-when-bm25-scores-come-from-the-sqlite-store
// claim text: per-model query behavior on the hybrid query surface is preserved
//   when BM25 scores come from the SQLite store (Story A extension 2.b semantics)
// scenario: Scenario Outline: Mixed-model corpora keep per-model query behavior
//   Given a corpus whose index rows span <models> embedding models
//   When a hybrid query runs through the SQLite-backed store
//   Then the per-model query behavior is identical to the pre-change behavior
//     Examples: one model | two mixed models
// ────────────────────────────────────────────────────────────────────────
describe("unit-004: per-model query behavior is preserved on store-served BM25 scores", () => {
	// Both fixtures drive through scoreInjectionRounds — the injection seam that
	// carries the per-model query behavior (decision 032 / Story A extension 2.b)
	// — so the store-served BM25 scores are exercised exactly as production
	// serves them, and a collapse of the per-model query vectors to one vector
	// cross-scores the rows and fails these tests.
	const createCache = (): InjectionQueryCache => ({
		lastContextUserPrompt: null,
		lastContextVec: [],
		lastContextForeignVecs: new Map(),
		promptVec: null,
		promptVecHash: null,
	});

	it("one model: store BM25 scores blend identically into the single-vector hybrid surface", async () => {
		const roundsDir = tmpDir();
		const store = openBm25Store(roundsDir, { configuredHostId: "single-host" });
		store.upsert("alpha.json", "alpha round talks about lichen");
		store.upsert("beta.json", "beta round is about basalt columns");

		const bm25Scores = store.score("lichen");
		// The collector keys the lexical channel on the stored round path
		// (`rounds/alpha.json`) — the store keys bare file names; the rekey
		// mirrors production's read surface exactly.
		const keyed = new Map([...bm25Scores].map(([file, score]) => [`rounds/${file}`, score]));
		const index = [
			{ filePath: "rounds/alpha.json:prompt", model: "model-a", vector: [0, 1], embeddingInputHash: "h1" },
			{ filePath: "rounds/beta.json:prompt", model: "model-a", vector: [1, 0], embeddingInputHash: "h2" },
		] satisfies import("../lib/index-storage.ts").IndexEntry[];

		const params = {
			userPrompt: "which round carries the lexical hit",
			envPreamble: "",
			index,
			configuredModel: "model-a",
			embedQuery: async () => [1, 0],
			readRound: (): RoundData | null => ({
				userPrompt: "placeholder",
				responseSequence: "placeholder",
				turnIndex: 0,
			}),
			bm25Scores: keyed,
			semanticWeight: 0.1,
		};
		const withBm25 = await scoreInjectionRounds(createCache(), params);
		const withoutBm25 = await scoreInjectionRounds(createCache(), { ...params, bm25Scores: undefined });

		// The lexical hit (alpha, not the perfect-cosine beta) surfaces with the
		// store-served scores (blend weight pinned low so the lexical evidence
		// decisively reorders — the #164 hybrid fixture anchor); the no-BM25
		// baseline ranks beta first.
		expect(withBm25[0].fileName).toBe("rounds/alpha.json");
		expect(withoutBm25[0].fileName).toBe("rounds/beta.json");
		expect(withBm25[0].bm25Score).toBe(bm25Scores.get("alpha.json") ?? undefined);
	});

	it("two mixed models: each model's rows score against its own vector; store BM25 scores ride every row", async () => {
		const roundsDir = tmpDir();
		const store = openBm25Store(roundsDir, { configuredHostId: "mixed-host" });
		store.upsert("own.json", "own round about lichen");
		store.upsert("foreign.json", "foreign round about lichen too");

		const bm25Scores = store.score("lichen");
		const keyed = new Map([...bm25Scores].map(([file, score]) => [`rounds/${file}`, score]));
		const index = [
			{ filePath: "rounds/own.json:prompt", model: "m", vector: [1, 0, 0], embeddingInputHash: "h1" },
			{ filePath: "rounds/foreign.json:prompt", model: "model-b", vector: [0, 1, 0], embeddingInputHash: "h2" },
		] satisfies import("../lib/index-storage.ts").IndexEntry[];

		const scored = await scoreInjectionRounds(createCache(), {
			userPrompt: "which model's space scores which round",
			envPreamble: "",
			index,
			configuredModel: "m",
			embedQuery: async (_input, model) => (model === "model-b" ? [0, 1, 0] : [1, 0, 0]),
			readRound: (): RoundData | null => ({
				userPrompt: "placeholder",
				responseSequence: "placeholder",
				turnIndex: 0,
			}),
			bm25Scores: keyed,
			semanticWeight: 0.7,
		});
		const byFile = new Map(scored.map((entry) => [entry.fileName, entry]));

		// Cross-space scoring never happens: each row scores 1.0 against its own
		// model's query vector (a single collapsed vector would cross-score one
		// of them).
		expect(byFile.get("rounds/own.json")?.semanticScore).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/foreign.json")?.semanticScore).toBeCloseTo(1.0, 5);
		// The store-served BM25 score rides every row (lexical channel preserved).
		expect(byFile.get("rounds/own.json")?.bm25Score).toBe(bm25Scores.get("own.json"));
		expect(byFile.get("rounds/foreign.json")?.bm25Score).toBe(bm25Scores.get("foreign.json"));
	});

	it("the injection seam keeps one query vector per model with store BM25 scores passed through", async () => {
		const roundsDir = tmpDir();
		fs.mkdirSync(path.join(roundsDir, "rounds"), { recursive: true });
		const store = openBm25Store(roundsDir, { configuredHostId: "inject-host" });
		// Store keys are the round-file names; production rows carry the
		// `rounds/`-prefixed path, so the read surface keys on `rounds/x.json`.
		store.upsert("own.json", "own round about lichen");
		store.upsert("foreign.json", "foreign round about lichen too");
		const rawScores = store.score("lichen");
		const keyedScores = new Map([...rawScores].map(([file, score]) => [`rounds/${file}`, score]));

		fs.writeFileSync(
			path.join(roundsDir, "rounds", "own.json"),
			JSON.stringify({ userPrompt: "own round about lichen", responseSequence: "r", turnIndex: 0 }),
		);
		fs.writeFileSync(
			path.join(roundsDir, "rounds", "foreign.json"),
			JSON.stringify({ userPrompt: "foreign round about lichen too", responseSequence: "r", turnIndex: 1 }),
		);
		appendIndexRowsToSqlite(roundsDir, [{ filePath: "rounds/own.json:prompt", vector: [1, 0, 0], model: "m" }], {
			configuredHostId: "inject-host",
		});
		appendIndexRowsToSqlite(
			roundsDir,
			[{ filePath: "rounds/foreign.json:prompt", vector: [0, 1, 0], model: "model-b" }],
			{ configuredHostId: "inject-host" },
		);

		const cache: InjectionQueryCache = {
			lastContextUserPrompt: null,
			lastContextVec: [],
			lastContextForeignVecs: new Map(),
			promptVec: null,
			promptVecHash: null,
		};
		const embedCalls: string[] = [];
		const scored = await scoreInjectionRounds(cache, {
			userPrompt: "which rounds does the injection retrieve",
			envPreamble: "",
			indexModels: ["m", "model-b"],
			configuredModel: "m",
			embedQuery: async (_input, model) => {
				embedCalls.push(model);
				return model === "model-b" ? [0, 1, 0] : [1, 0, 0];
			},
			readRound: (filePath) => {
				try {
					return JSON.parse(fs.readFileSync(path.join(roundsDir, filePath), "utf-8"));
				} catch {
					return null;
				}
			},
			bm25Scores: keyedScores,
			semanticWeight: 0.7,
			retrieval: { roundsLimit: 3, roundsDir },
		});

		expect([...embedCalls].sort()).toEqual(["m", "model-b"]);
		const byFile = new Map(scored.map((entry) => [entry.fileName, entry]));
		expect(byFile.get("rounds/own.json")?.semanticScore).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/foreign.json")?.semanticScore).toBeCloseTo(1.0, 5);
		// Store-served BM25 scores ride the injected rows.
		expect(byFile.get("rounds/own.json")?.bm25Score).toBe(rawScores.get("own.json"));
	});
});

// ────────────────────────────────────────────────────────────────────────
// claim: bm25-sqlite-BR-1/BVR-1/the-eval-hybrid-surface-scores-per-model-through-the-store
// claim text: per-model query behavior on the hybrid query surface is preserved
//   when BM25 scores come from the SQLite store — the golden-eval hybrid and
//   text-match modes rank through store scores, never the legacy JSON
// ────────────────────────────────────────────────────────────────────────
describe("unit-004: eval hybrid/text-match modes rank through store scores", () => {
	it("hybrid and text-match run on a store-only corpus with a poisoned legacy JSON left unread", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot");
		const roundsDir = path.join(corpusDir, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(path.join(corpusDir, "chain-read-stats.json"), JSON.stringify({ version: 1 }));

		const olderRound = {
			userPrompt:
				"older round with perfectly aligned embedding vocabulary but disjoint lexical content kitchen appliances gardening pottery fishing chess architecture nebulae trombone marimba clockwork pelican velveteen zucchini harvest lantern brisket",
			responseSequence: "older",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const lexicalRound = {
			userPrompt:
				"qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock wubbajab plympton qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock wubbajab plympton",
			responseSequence: "older qzrkblzpq",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.2, 0.98],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock wubbajab plympton qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock",
			responseSequence: "query",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, olderRound);
		const lexicalFile = writeRound(roundsDir, lexicalRound);
		const queryFile = writeRound(roundsDir, queryRound);
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ filePath: `${olderFile}:prompt`, vector: [1, 0] },
				{ filePath: `${lexicalFile}:prompt`, vector: [0.2, 0.98] },
				{ filePath: `${queryFile}:prompt`, vector: [1, 0] },
			],
			{ hostname: "host-eval" },
		);

		// SC-3 store-only corpus: no bm25Store seam injection — the eval's default
		// read path must load/rebuild the SQLite store itself and never read a
		// JSON artifact (the poisoned legacy JSON below stays unread).
		const poisonJson = path.join(roundsDir, LEGACY_BM25_FILENAME);
		fs.writeFileSync(
			poisonJson,
			JSON.stringify({
				version: 1,
				documentCount: 1,
				averageDocumentLength: 3,
				documents: { "poison-round.json": { length: 3, termFrequencies: { poison: 3 } } },
			}),
		);
		const store = openBm25Store(roundsDir, { configuredHostId: "host-eval" });
		for (const [fileName, round] of [
			[olderFile, olderRound],
			[lexicalFile, lexicalRound],
			[queryFile, queryRound],
		] as const) {
			store.upsert(fileName, `${round.userPrompt} ${round.responseSequence}`);
		}

		const goldenFile = path.join(root, "golden.json");
		// Blend weight pinned low so the fixture's lexical evidence decisively
		// reorders candidates (same anchor as the #164 hybrid fixture).
		const evalConfig = { ...loadSemblrConfig(), hybridSemanticWeight: 0.1 };
		const runMode = async (mode: string, outName: string) => {
			fs.writeFileSync(
				goldenFile,
				JSON.stringify({
					kind: "golden-labels",
					version: 1,
					source_pool: "/tmp/pool.json",
					queries: [
						{ query: queryFile, prompt: queryRound.userPrompt, difficulty: "hard", mode, labels: [lexicalFile] },
					],
				}),
			);
			const outFile = path.join(root, "out", outName);
			await expect(
				runEvalRetrieval({
					args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
					outFile,
					config: evalConfig,
					gitRev: "test-rev",
					hostname: "host-eval",
				}),
			).resolves.toBe(0);
			return JSON.parse(fs.readFileSync(outFile, "utf-8"));
		};

		const hybrid = await runMode("hybrid", "hybrid.json");
		expect(hybrid.by_mode.hybrid.hit_at_5).toBe(1);
		expect(hybrid.by_mode.hybrid.per_query[0].top5[0].file).toBe(lexicalFile);

		const textMatch = await runMode("text-match", "text.json");
		const top5 = textMatch.by_mode["text-match"].per_query[0].top5;
		expect(top5.map((entry: { file: string }) => entry.file)).toEqual([lexicalFile]);
		expect(top5[0].score).toBeGreaterThan(0);
	});
});
