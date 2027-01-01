/**
 * Tests for issue #164 — golden eval mode plumbing:
 * - SC-1: hybrid queries rank through the production blend (BM25 + cosine)
 * - SC-2: mode and tool_query survive the round-trip (pool → worksheet → ingest → eval)
 * - EXT-1: no BM25 index ⇒ hybrid/text-match skipped with reason, similarity still computed
 * - EXT-2: legacy artifact without mode defaults to similarity
 * - EXT-3: text-match ranks BM25 alone (tool path unchanged is protected by eval-retrieval.test.ts)
 * - SC-3: golden reports carry one by_mode entry per declared mode, counted by evaluated query rows
 * - SC-4: hybrid ranking differs from pure-cosine ranking on a lexical-only fixture
 * - SC-5: re-baselined artifact records the snapshot hash (see ingest-golden-labels.test.ts)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createRoundFilePath } from "../lib/hash.ts";
import { expandIndexSqliteArtifact } from "../lib/index-sqlite-migrate.ts";
import { encodeVectorBlob } from "../lib/index-sqlite-vector.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { RoundData } from "../lib/round-data.ts";
import { loadSemblrConfig } from "../lib/semblr-config.ts";
import { createDefaultStatsState } from "../lib/stats.ts";
import { runEvalRetrieval } from "./eval-retrieval.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-eval-hybrid-test-"));
	dirs.push(dir);
	return dir;
}

/** One vector-index row of a fixture store (issue #158 unit-016: SQLite artifacts). */
interface IndexRow {
	vector: number[];
	filePath: string;
}

function row(vector: number[], filePath: string): IndexRow {
	return { vector, filePath };
}

/** Deterministic fixture hostname for the corpus's own SQLite artifact. */
const TEST_HOST = "host-h";

function writeIndexRows(roundsDir: string, rows: readonly IndexRow[]): void {
	appendIndexRowsToSqlite(roundsDir, rows, { hostname: TEST_HOST });
}

function writeRound(roundsDir: string, round: RoundData): string {
	const roundFile = createRoundFilePath(round.userPrompt, round.responseSequence, round.toolCalls);
	fs.writeFileSync(path.join(roundsDir, roundFile), JSON.stringify(round, null, 2));
	return roundFile;
}

describe("eval-retrieval hybrid tests", () => {
	// claim: issue164-SC-2/mode-and-tool_query-survive-round-trip/ingest-preserves-mode-and-tool-query-through-pool-worksheet-and-ingest
	it("round-trip: pool with mode/tool_query survives ingest and preserves them in golden labels", async () => {
		const root = tmpDir();
		const poolFile = path.join(root, "golden-pool.json");
		const worksheetFile = path.join(root, "golden-worksheet.md");
		const outFile = path.join(root, "golden-labels.json");
		fs.mkdirSync(path.dirname(poolFile), { recursive: true });
		fs.writeFileSync(
			poolFile,
			JSON.stringify({
				kind: "golden-pool",
				version: 1,
				corpus: "test-corpus",
				source_pool: poolFile,
				queries: [
					{
						query: "query-a.json",
						prompt: "prompt with mode",
						difficulty: "hard",
						mode: "hybrid",
						tool_query: "some-tool-query",
						candidates: [
							{ file: "older-a.json", excerpt: "older a" },
							{ file: "older-b.json", excerpt: "older b" },
						],
					},
				],
			}),
		);
		fs.writeFileSync(
			worksheetFile,
			"# Golden worksheet\n\n## 1. query-a.json\n\n- [x] older-a.json (primary)\n- [x] older-b.json\n",
		);

		const { runIngestGoldenLabels } = await import("./ingest-golden-labels.ts");
		const originalCwd = process.cwd();
		try {
			process.chdir(root);
			await expect(
				runIngestGoldenLabels({
					args: ["--pool", poolFile, "--worksheet", worksheetFile, "--out", outFile],
					stdout: { log: () => {}, warn: () => {} },
				}),
			).resolves.toBe(0);
		} finally {
			process.chdir(originalCwd);
		}

		const labels = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		const query = labels.queries[0];
		expect(query.mode).toBe("hybrid");
		expect(query.tool_query).toBe("some-tool-query");
	});

	// claim: issue164-EXT-2/legacy-artifact-without-mode-defaults-to-similarity/eval-classifies-legacy-queries-as-similarity-not-an-error
	it("legacy artifact without mode field: eval classifies every query as similarity, not an error", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const olderRound = {
			userPrompt:
				"older round with enough words to pass the replay gate for this eval test today and demonstrate similarity classification",
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"query round with enough words to replay retrieval against earlier rounds in this test without being dropped as too short",
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, olderRound);
		const queryFile = writeRound(roundsDir, queryRound);

		writeIndexRows(roundsDir, [row([1, 0], `${olderFile}:prompt`), row([1, 0], `${queryFile}:prompt`)]);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		// Legacy artifact: no mode field on queries
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/pool.json",
				queries: [
					{
						query: queryFile,
						prompt: queryRound.userPrompt,
						difficulty: "hard",
						primary: olderFile,
						labels: [olderFile],
					},
				],
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-h",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		// Legacy queries without mode are classified as similarity
		expect(result.by_mode.similarity).toBeDefined();
		expect(result.by_mode.similarity.per_query).toHaveLength(1);
		expect(result.by_mode.similarity.per_query[0].query).toBe(queryFile);
	});

	/** Scaffolding shared by the unit-002 tests: corpus dir, stats file, golden-label writer. */
	function scaffold(root: string) {
		const corpusDir = path.join(root, "snapshot");
		const roundsDir = path.join(corpusDir, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		return { corpusDir, roundsDir };
	}

	function writeGoldenLabels(
		root: string,
		queries: Array<{ query: string; prompt: string; mode: string; labels: string[] }>,
	): string {
		const goldenFile = path.join(root, "golden-labels.json");
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/pool.json",
				queries: queries.map((entry) => ({ difficulty: "hard", ...entry })),
			}),
		);
		return goldenFile;
	}

	// Blend weight pinned low so the fixtures' lexical evidence decisively reorders
	// candidates (condition (1-w)·bB > w·(1-cosGap) holds for every positive BM25
	// score, since normalizeBm25Scores maps positive inputs above 0.5).
	// Fixture vocabularies are deliberately disjoint between non-matching rounds and
	// queries — the BM25 tokenizer has no stopword list, so shared plain-English words
	// would silently become lexical hits.
	const testConfig = { ...loadSemblrConfig(), hybridSemanticWeight: 0.1 };

	// claim: issue164-SC-3/per-mode-metrics-with-per-mode-n/by-mode-carries-one-entry-per-declared-mode-each-counted-by-its-evaluated-query-rows
	// claim: issue-182-SC-5/3/hybrid-eval-full-row-reads-use-derived-vectors
	// claim text: hybrid eval candidate identities and filtering use derived full rows
	// claim: issue-182-SC-8/4/hybrid-eval-derived-order-remains-deterministic
	// claim text: derived full-row values preserve hybrid eval ordering and per-mode outcomes
	// claim: issue-182-BR-8/BVR-4/hybrid-eval-numeric-outcomes-are-rounding-only
	// claim text: hybrid eval numeric outcomes retain accepted float32 rounding and round identity
	it("SC-3: golden reports carry one by_mode entry per declared mode with that mode's evaluated query count", async () => {
		const root = tmpDir();
		const { corpusDir, roundsDir } = scaffold(root);
		const outFile = path.join(root, "out", "eval.json");

		// Three query rounds replayed against themselves-as-golden: two similarity,
		// one hybrid. Only exact N per mode is pinned; metric values are incidental.
		const makeQueryRound = (seed: number, turnIndex: number) =>
			({
				userPrompt: `sc-three golden query round number ${seed} carrying deliberately plenty of plain words so it easily clears the twenty word replay gate during evaluation`,
				responseSequence: `response ${seed}`,
				turnIndex,
				userTimestamp: 10 * (turnIndex + 1),
				promptEmbedding: [1, seed / 10],
			}) satisfies RoundData;
		const roundA = makeQueryRound(1, 0);
		const roundB = makeQueryRound(2, 1);
		const roundC = makeQueryRound(3, 2);
		const fileA = writeRound(roundsDir, roundA);
		const fileB = writeRound(roundsDir, roundB);
		const fileC = writeRound(roundsDir, roundC);
		writeIndexRows(roundsDir, [
			row([1, 0.1], `${fileA}:prompt`),
			row([1, 0.2], `${fileB}:prompt`),
			row([1, 0.3], `${fileC}:prompt`),
		]);
		const artifact = path.join(roundsDir, "index.host-h.sqlite");
		expandIndexSqliteArtifact(artifact);
		const db = new DatabaseSync(artifact);
		try {
			db.prepare("UPDATE index_rows SET vector_blob = ? WHERE file_path = ?").run(
				encodeVectorBlob([0, 0.3]),
				`${fileA}:prompt`,
			);
		} finally {
			db.close();
		}
		const goldenFile = writeGoldenLabels(root, [
			{ query: fileA, prompt: roundA.userPrompt, mode: "similarity", labels: ["not-in-index.json"] },
			{ query: fileB, prompt: roundB.userPrompt, mode: "similarity", labels: ["not-in-index.json"] },
			{ query: fileC, prompt: roundC.userPrompt, mode: "hybrid", labels: ["not-in-index.json"] },
		]);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				config: testConfig,
				gitRev: "test-rev",
				hostname: "host-h",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.counts.replayed).toBe(3);
		expect(Object.keys(result.by_mode).sort()).toEqual(["hybrid", "similarity"]);
		expect(result.by_mode.similarity.per_query).toHaveLength(2);
		expect(result.by_mode.hybrid.per_query).toHaveLength(1);
		const derivedQuery = result.by_mode.similarity.per_query.find(
			(entry: { query: string }) => entry.query === fileB,
		);
		expect(derivedQuery.top5[0].file).toBe(fileA);
		expect(derivedQuery.top5[0].score).toBeCloseTo(0.2 * Math.fround(0.3), 12);
	});

	// claim: issue164-SC-1/hybrid-ranks-through-production-blend/bm25-of-the-raw-prompt-is-blended-into-collect-search-round-scores-at-the-configured-semantic-weight
	it("hybrid query ranks through the production blend: a lexically-matching round beats a perfect-cosine round", async () => {
		const root = tmpDir();
		const { corpusDir, roundsDir } = scaffold(root);
		const outFile = path.join(root, "out", "eval.json");

		// Older round: perfect cosine match ([1,0]), vocabulary disjoint from the query.
		const olderRound = {
			userPrompt:
				"kitchen appliances gardening pottery fishing chess architecture nebulae trombone marimba clockwork pelican velveteen zucchini harvest lantern brisket cobblestone marigold hickory wisteria juniper saffron basilica",
			responseSequence: "older",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		// Lexical round: weak cosine ([0.2, 0.98]) but carries the query's anchor tokens.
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
		writeIndexRows(roundsDir, [
			row([1, 0], `${olderFile}:prompt`),
			row([0.2, 0.98], `${lexicalFile}:prompt`),
			row([1, 0], `${queryFile}:prompt`),
		]);
		const goldenFile = writeGoldenLabels(root, [
			{ query: queryFile, prompt: queryRound.userPrompt, mode: "hybrid", labels: [lexicalFile] },
		]);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				config: testConfig,
				gitRev: "test-rev",
				hostname: "host-h",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		// Pure cosine would rank olderFile first (score 1 vs 0.2); the blend must
		// surface the lexically-matching round instead — proof the lexical channel ran.
		expect(result.by_mode.hybrid.hit_at_5).toBe(1);
		expect(result.by_mode.hybrid.per_query[0].top5[0].file).toBe(lexicalFile);
	});

	// claim: issue164-EXT-1/no-bm25-index-skips-affected-modes-with-reason/unavailable-lexical-index-skips-hybrid-and-text-match-while-similarity-still-computes
	it("no BM25 index: hybrid and text-match skip with a reason, similarity metrics still compute", async () => {
		const root = tmpDir();
		const { corpusDir, roundsDir } = scaffold(root);
		const outFile = path.join(root, "out", "eval.json");
		const stderrLines: string[] = [];

		const olderRound = {
			userPrompt:
				"shared older round used as the relevant label for every mode in this unavailability fixture evaluation run",
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const makeQuery = (text: string, turnIndex: number, userTimestamp: number) =>
			({
				userPrompt: `${text} padded with enough filler words to clear the twenty word replay gate for these eval fixtures`,
				responseSequence: "query response",
				turnIndex,
				userTimestamp,
				promptEmbedding: [1, 0],
			}) satisfies RoundData;
		const simRound = makeQuery("similarity probe round for the missing lexical index scenario", 1, 20);
		const hybRound = makeQuery("hybrid probe round for the missing lexical index scenario", 2, 21);
		const txtRound = makeQuery("text match probe round for the missing lexical index scenario", 3, 22);

		const olderFile = writeRound(roundsDir, olderRound);
		const simFile = writeRound(roundsDir, simRound);
		const hybFile = writeRound(roundsDir, hybRound);
		const txtFile = writeRound(roundsDir, txtRound);
		writeIndexRows(roundsDir, [
			row([1, 0], `${olderFile}:prompt`),
			row([1, 0], `${simFile}:prompt`),
			row([1, 0], `${hybFile}:prompt`),
			row([1, 0], `${txtFile}:prompt`),
		]);
		const goldenFile = writeGoldenLabels(root, [
			{ query: simFile, prompt: simRound.userPrompt, mode: "similarity", labels: [olderFile] },
			{ query: hybFile, prompt: hybRound.userPrompt, mode: "hybrid", labels: [olderFile] },
			{ query: txtFile, prompt: txtRound.userPrompt, mode: "text-match", labels: [olderFile] },
		]);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				bm25Index: null,
				stderr: { error: (message: string) => stderrLines.push(message) },
				gitRev: "test-rev",
				hostname: "host-h",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.counts.skipped_bm25_unavailable).toBe(2);
		// Skip order follows filename iteration, not timestamps — compare per query.
		expect(result.skipped_queries).toHaveLength(2);
		for (const entry of [
			{ query: hybFile, mode: "hybrid" },
			{ query: txtFile, mode: "text-match" },
		]) {
			const skip = (result.skipped_queries as Array<{ query: string; mode: string; reason: string }>).find(
				(candidate) => candidate.query === entry.query,
			);
			expect(skip?.mode).toBe(entry.mode);
			expect(skip?.reason).toContain("BM25 index unavailable");
		}
		// Similarity still runs; the affected modes report an empty per-query set.
		expect(result.by_mode.similarity.per_query).toHaveLength(1);
		expect(result.by_mode.hybrid.per_query).toHaveLength(0);
		expect(result.by_mode["text-match"].per_query).toHaveLength(0);
		// The reason is reported on stderr, not silently swallowed.
		expect(stderrLines.join("\n")).toContain(`Skipping hybrid query ${hybFile}`);
		expect(stderrLines.join("\n")).toContain(`Skipping text-match query ${txtFile}`);
	});

	// claim: issue164-EXT-3/text-match-ranks-bm25-alone/candidates-without-lexical-hits-are-excluded-even-with-perfect-cosine
	it("text-match ranks BM25 alone: a perfect-cosine round without term hits never enters the ranking", async () => {
		const root = tmpDir();
		const { corpusDir, roundsDir } = scaffold(root);
		const outFile = path.join(root, "out", "eval.json");

		// Vocabulary disjoint from the query's anchor tokens — otherwise shared plain-English
		// words would give this round genuine BM25 hits.
		const cosineOnlyRound = {
			userPrompt:
				"embankment frequency algorithm compendium limerick basalt sycamore gossamer penthouse kaleidoscope ventilate harmonica embankment frequency algorithm compendium limerick basalt sycamore gossamer penthouse kaleidoscope",
			responseSequence: "older",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const lexicalRound = {
			userPrompt:
				"wovragletar ziggurquatrain sploregast bumblefroot clatteredonium fizzledamp wugglethrall yakkitywack flongberg splendifuntious wovragletar ziggurquatrain sploregast bumblefroot clatteredonium fizzledamp wugglethrall yakkitywack flongberg splendifuntious",
			responseSequence: "older wovragletar",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.1, 0.995],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"wovragletar ziggurquatrain sploregast bumblefroot clatteredonium fizzledamp wugglethrall yakkitywack flongberg splendifuntious wovragletar ziggurquatrain sploregast bumblefroot clatteredonium fizzledamp wugglethrall yakkitywack flongberg splendifuntious ziggurquatrain",
			responseSequence: "query",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const cosineFile = writeRound(roundsDir, cosineOnlyRound);
		const lexicalFile = writeRound(roundsDir, lexicalRound);
		const queryFile = writeRound(roundsDir, queryRound);
		writeIndexRows(roundsDir, [
			row([1, 0], `${cosineFile}:prompt`),
			row([0.1, 0.995], `${lexicalFile}:prompt`),
			row([1, 0], `${queryFile}:prompt`),
		]);
		const goldenFile = writeGoldenLabels(root, [
			{ query: queryFile, prompt: queryRound.userPrompt, mode: "text-match", labels: [lexicalFile] },
		]);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-h",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		const top5 = result.by_mode["text-match"].per_query[0].top5;
		// BM25-alone: only lexically-matching rounds are ranked at all.
		expect(top5.map((entry: { file: string }) => entry.file)).toEqual([lexicalFile]);
		expect(top5[0].score).toBeGreaterThan(0);
	});

	// claim: issue164-SC-4/hybrid-ranking-differs-from-cosine/the-same-query-evaluated-as-hybrid-and-as-pure-cosine-produces-different-top5-rankings
	it("SC-4 regression: the same query ranked in hybrid mode produces a different ordering than pure cosine", async () => {
		const root = tmpDir();
		const { corpusDir, roundsDir } = scaffold(root);

		// Cosine decoy: embedding aligned with the query ([1,0]) but vocabulary disjoint
		// from the query's anchor tokens — no shared word can fake a lexical hit.
		const olderRound = {
			userPrompt:
				"marbles antiques porcelain upholstery chandelier decanter bookcase mantelpiece sideboard credenza buffet console armoire ottoman pouf chiffonier commode davenport hummock coquina bricabrac heirloom knickknack tchotchke gimcrack bibelot",
			responseSequence: "older",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		// Lexical round: carries the query's rare anchor tokens with a weak cosine.
		const lexicalRound = {
			userPrompt:
				"qzrgbrxj snicketfold plebmerp frabzink zibblemop mingwhisp drozzlekit fizzlebong thrummince wubbajup qzrgbrxj snicketfold plebmerp frabzink zibblemop mingwhisp drozzlekit fizzlebong thrummince wubbajup plebmerp frabzink zibblemop",
			responseSequence: "older qzrgbrxj",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.2, 0.98],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"qzrgbrxj snicketfold plebmerp frabzink zibblemop mingwhisp drozzlekit fizzlebong thrummince wubbajup qzrgbrxj snicketfold plebmerp frabzink zibblemop mingwhisp drozzlekit fizzlebong thrummince wubbajup snicketfold plebmerp frabzink zibblemop mingwhisp",
			responseSequence: "query",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, olderRound);
		const lexicalFile = writeRound(roundsDir, lexicalRound);
		const queryFile = writeRound(roundsDir, queryRound);
		writeIndexRows(roundsDir, [
			row([1, 0], `${olderFile}:prompt`),
			row([0.2, 0.98], `${lexicalFile}:prompt`),
			row([1, 0], `${queryFile}:prompt`),
		]);

		// goldenByQuery keys one artifact entry per query file, so the two rankings
		// come from two runs of the identical fixture — one per mode.
		const runMode = async (mode: string, outName: string) => {
			const outFile = path.join(root, "out", outName);
			const goldenFile = writeGoldenLabels(root, [
				{ query: queryFile, prompt: queryRound.userPrompt, mode, labels: [olderFile, lexicalFile] },
			]);
			await expect(
				runEvalRetrieval({
					args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
					outFile,
					config: testConfig,
					gitRev: "test-rev",
					hostname: "host-h",
				}),
			).resolves.toBe(0);
			return JSON.parse(fs.readFileSync(outFile, "utf-8"));
		};

		const cosineResult = await runMode("similarity", "cosine.json");
		const hybridResult = await runMode("hybrid", "hybrid.json");

		const cosineTop = cosineResult.by_mode.similarity.per_query[0].top5.map((entry: { file: string }) => entry.file);
		const hybridTop = hybridResult.by_mode.hybrid.per_query[0].top5.map((entry: { file: string }) => entry.file);
		// Sanity anchors: cosine puts the perfect-embedding decoy first; the blend
		// surfaces the lexically-matching round instead.
		expect(cosineTop[0]).toBe(olderFile);
		expect(hybridTop[0]).toBe(lexicalFile);
		// The regression lock: hybrid ranking must not collapse onto cosine ranking.
		expect(hybridTop).not.toEqual(cosineTop);
	});
});
