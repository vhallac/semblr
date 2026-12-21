import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openBm25Store, ownBm25SqlitePath, rebuildBm25StoreFromRounds } from "../lib/bm25-store.ts";
import { computeCorpusHash } from "../lib/eval-metrics.ts";
import { createRoundFilePath } from "../lib/hash.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { RoundData } from "../lib/round-data.ts";
import { buildToolIndexRows, encodeToolIndexRow, ownToolIndexPath } from "../lib/search-tools.ts";
import { createDefaultStatsState } from "../lib/stats.ts";
import { runEvalRetrieval } from "./eval-retrieval.ts";

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-eval-retrieval-test-"));
	dirs.push(dir);
	return dir;
}
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function line(value: unknown): string {
	return JSON.stringify(value);
}

function prompt(words: string): string {
	return words;
}

function writeRound(roundsDir: string, round: RoundData): string {
	const roundFile = createRoundFilePath(round.userPrompt, round.responseSequence, round.toolCalls);
	fs.writeFileSync(path.join(roundsDir, roundFile), JSON.stringify(round, null, 2));
	return roundFile;
}

/** One vector-index row of a fixture store (issue #158 unit-016: SQLite artifacts). */
interface IndexRow {
	vector: number[];
	filePath: string;
	model?: string;
}

function row(vector: number[], filePath: string, model?: string): IndexRow {
	return model === undefined ? { vector, filePath } : { vector, filePath, model };
}

/** Deterministic fixture hostname for the corpus's own SQLite artifact. */
const TEST_HOST = "host-e";

/** Write the fixture's vector rows into the host's own SQLite artifact. */
function writeIndexRows(roundsDir: string, rows: readonly IndexRow[], hostname: string = TEST_HOST): void {
	appendIndexRowsToSqlite(roundsDir, rows, { hostname });
}

function writeSessionWithExpansion(
	sessionFile: string,
	queryPrompt: string,
	queryResponse: string,
	expandedRound: string,
): void {
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	fs.writeFileSync(
		sessionFile,
		[
			line({
				type: "message",
				id: "u1",
				message: { role: "user", timestamp: 40, content: [{ type: "text", text: queryPrompt }] },
			}),
			line({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", name: "get_round_details", arguments: { round: expandedRound } },
						{ type: "text", text: queryResponse },
					],
				},
			}),
		].join("\n"),
	);
}

describe("eval-retrieval script", () => {
	it("replays retrieval over a synthetic corpus and produces deterministic weak-label metrics", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(root, "sessions");
		const outFile = path.join(root, "out", "eval.json");
		const secondOutFile = path.join(root, "out", "eval-second.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const olderA = {
			userPrompt: prompt(
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			),
			responseSequence: "older A response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [0.99, 0.1, 0, 0],
		} satisfies RoundData;
		const olderB = {
			userPrompt: prompt(
				"one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty",
			),
			responseSequence: "older B response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.8, 0.2, 0, 0],
		} satisfies RoundData;
		const noLabels = {
			userPrompt: prompt(
				"red orange yellow green blue indigo violet black white gray silver gold bronze cyan magenta teal navy maroon olive lime",
			),
			responseSequence: "no labels response",
			turnIndex: 2,
			userTimestamp: 25,
			promptEmbedding: [0.2, 0.98, 0, 0],
		} satisfies RoundData;
		const shortRound = {
			userPrompt: "too short",
			responseSequence: "short response",
			turnIndex: 3,
			userTimestamp: 30,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const noEmbedding = {
			userPrompt: prompt(
				"this prompt has enough words to pass the replay gate and still lacks any stored embedding for deterministic evaluation coverage today",
			),
			responseSequence: "missing embedding response",
			turnIndex: 4,
		} satisfies RoundData;
		const query = {
			userPrompt: prompt(
				"query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for this script test case",
			),
			responseSequence: "query response",
			turnIndex: 5,
			userTimestamp: 40,
			promptEmbedding: [1, 0, 0, 0],
			parentId: "",
		} satisfies RoundData;
		const missingTimestamp = {
			userPrompt: prompt(
				"timestamp missing prompt still has enough words to pass the gate while verifying the skipped no timestamp path works correctly now",
			),
			responseSequence: "missing timestamp response",
			turnIndex: 6,
			promptEmbedding: [0, 0, 1, 0],
		} satisfies RoundData;
		const future = {
			userPrompt: prompt(
				"future round text has enough words to qualify and must still be excluded by the strict as of timestamp filter here",
			),
			responseSequence: "future response",
			turnIndex: 7,
			userTimestamp: 50,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;

		const olderAFile = writeRound(roundsDir, olderA);
		const olderBFile = writeRound(roundsDir, olderB);
		writeRound(roundsDir, noLabels);
		writeRound(roundsDir, shortRound);
		writeRound(roundsDir, noEmbedding);
		const queryFile = writeRound(roundsDir, {
			...query,
			parentId: olderAFile,
			toolCallCount: 1,
			toolCallNames: ["get_round_details"],
			toolCalls: [
				{
					index: 0,
					name: "get_round_details",
					arguments: JSON.stringify({ round: olderBFile }),
					result_summary: "",
				},
			],
		});
		writeRound(roundsDir, missingTimestamp);
		const futureFile = writeRound(roundsDir, future);

		writeIndexRows(roundsDir, [
			row([0.99, 0.1, 0, 0], `${olderAFile}:prompt`),
			row([0.8, 0.2, 0, 0], `${olderBFile}:prompt`),
			row([0.2, 0.98, 0, 0], `${createRoundFilePath(noLabels.userPrompt, noLabels.responseSequence)}:prompt`),
			row([1, 0, 0, 0], `${queryFile}:prompt`),
			row(
				[0, 0, 1, 0],
				`${createRoundFilePath(missingTimestamp.userPrompt, missingTimestamp.responseSequence)}:prompt`,
			),
			row([1, 0, 0, 0], `${futureFile}:prompt`),
		]);

		const stats = createDefaultStatsState("2026-06-12T03:01:09.000Z", 3);
		stats.positionScores[0].presentedCount = 4;
		stats.positionScores[0].readCount = 1;
		stats.positionScores[1].presentedCount = 2;
		stats.positionScores[1].readCount = 1;
		fs.writeFileSync(path.join(corpusDir, "chain-read-stats.json"), JSON.stringify(stats, null, 2));

		writeSessionWithExpansion(
			path.join(sessionsDir, "--session-a", "rounds.jsonl"),
			query.userPrompt,
			query.responseSequence,
			olderBFile,
		);

		await expect(
			runEvalRetrieval({
				corpusDir,
				sessionsDir,
				outFile,
				args: ["--corpus", corpusDir, "--sessions", sessionsDir, "--out", outFile],
				gitRev: "test-rev",
				hostname: TEST_HOST,
			}),
		).resolves.toBe(0);

		const first = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(first).toEqual({
			kind: "weak",
			config_hash: expect.any(String),
			corpus: "snapshot-a",
			corpus_hash: expect.any(String),
			shards: ["index.host-e.sqlite"],
			counts: {
				total_rounds: 8,
				replayed: 5,
				skipped_short: 1,
				skipped_no_embedding: 1,
				skipped_no_timestamp: 1,
				skipped_no_labels: 4,
				// Issue #164 EXT-1 counter — zero for weak eval, which has no lexical modes.
				skipped_bm25_unavailable: 0,
				// Issue #167 counter — zero for weak eval, which has no tool-mode entries.
				skipped_missing_tool_query: 0,
			},
			hit_at_5: 1,
			recall_at_5: 1,
			mrr: 1,
			noise_rate: 1 - 2 / 6,
			per_query: [
				{
					query: queryFile,
					labels: [olderAFile, olderBFile],
					top5: [
						{ file: olderAFile, score: 0.99 },
						{ file: olderBFile, score: 0.8 },
						{ file: createRoundFilePath(noLabels.userPrompt, noLabels.responseSequence), score: 0.2 },
					],
					first_hit_rank: 1,
					mode: "similarity",
				},
			],
		});

		await expect(
			runEvalRetrieval({
				corpusDir,
				sessionsDir,
				outFile,
				args: ["--corpus", corpusDir, "--sessions", sessionsDir, "--out", outFile],
				gitRev: "test-rev",
				hostname: TEST_HOST,
			}),
		).resolves.toBe(0);
		const second = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(second).toEqual(first);

		await expect(
			runEvalRetrieval({
				corpusDir,
				sessionsDir,
				outFile: secondOutFile,
				args: ["--corpus", corpusDir, "--sessions", sessionsDir, "--out", secondOutFile],
				gitRev: "test-rev",
				hostname: TEST_HOST,
			}),
		).resolves.toBe(0);
		const third = JSON.parse(fs.readFileSync(secondOutFile, "utf-8"));
		expect(third).toEqual(first);
	});

	it("uses primary for MRR and labels for Recall@5 when --golden is provided", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(corpusDir, "sessions");
		const outFile = path.join(root, "out", "eval-golden.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });

		const primaryRound = {
			userPrompt: prompt(
				"primary candidate prompt has enough words to stay in the corpus and act as the golden primary result for this test",
			),
			responseSequence: "primary response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [0.6, 0.8, 0, 0],
		} satisfies RoundData;
		const relevantRound = {
			userPrompt: prompt(
				"relevant candidate prompt has enough words to stay in the corpus and rank ahead of the primary in this test",
			),
			responseSequence: "relevant response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.9, 0.9, 0, 0],
		} satisfies RoundData;
		const queryRound = {
			userPrompt: prompt(
				"golden query prompt has enough words to produce deterministic retrieval ordering for the primary and supporting labels in this evaluation",
			),
			responseSequence: "golden query response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [1, 1, 0, 0],
		} satisfies RoundData;

		const primaryFile = writeRound(roundsDir, primaryRound);
		const relevantFile = writeRound(roundsDir, relevantRound);
		const queryFile = writeRound(roundsDir, queryRound);
		writeIndexRows(roundsDir, [
			row([0.6, 0.8, 0, 0], `${primaryFile}:prompt`),
			row([0.9, 0.9, 0, 0], `${relevantFile}:prompt`),
			row([1, 1, 0, 0], `${queryFile}:prompt`),
		]);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify(
				{
					kind: "golden-labels",
					version: 1,
					source_pool: "/tmp/golden-pool.local.json",
					queries: [
						{
							query: queryFile,
							prompt: queryRound.userPrompt,
							difficulty: "hard",
							primary: primaryFile,
							labels: [primaryFile, relevantFile],
						},
					],
				},
				null,
				2,
			),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-e",
			}),
		).resolves.toBe(0);
		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.kind).toBe("golden");
		expect(result.recall_at_5).toBe(1);
		expect(result.mrr).toBe(0.5);
		expect(result.per_query).toEqual([
			{
				query: queryFile,
				labels: [primaryFile, relevantFile],
				top5: [
					{ file: relevantFile, score: 1.8 },
					{ file: primaryFile, score: 1.4 },
				],
				first_hit_rank: 2,
				mode: "similarity",
			},
		]);
	});

	it("routes golden queries by mode and keeps top-level metrics similarity-only", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(corpusDir, "sessions");
		const outFile = path.join(root, "out", "eval-golden.json");
		const toolOnlyOutFile = path.join(root, "out", "eval-tool.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });

		const similarityTarget = {
			userPrompt: prompt(
				"similarity target has enough words to qualify as an earlier candidate in this golden retrieval evaluation test with stable deterministic ranking today",
			),
			responseSequence: "similarity target response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const toolTarget = {
			userPrompt: prompt(
				"tool target has enough words to qualify as an earlier candidate in this golden retrieval evaluation test with stable deterministic ranking today",
			),
			responseSequence: "tool target response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1],
		} satisfies RoundData;
		const similarityQuery = {
			userPrompt: prompt(
				"similarity query has enough words to replay the existing semantic retrieval behavior without a mode field and preserve the historical baseline output today",
			),
			responseSequence: "similarity query response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const toolQuery = {
			userPrompt: prompt(
				"tool query has enough words but deliberately uses an unrelated embedding because explicit tool query text drives retrieval in this golden evaluation case",
			),
			responseSequence: "tool query response",
			turnIndex: 3,
			userTimestamp: 40,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const futureToolTarget = {
			userPrompt: prompt(
				"future tool target has enough words and must be excluded by strict timestamp filtering in tool mode during this deterministic golden evaluation case",
			),
			responseSequence: "future tool target response",
			turnIndex: 4,
			userTimestamp: 50,
			promptEmbedding: [0, 1],
		} satisfies RoundData;

		const similarityTargetFile = writeRound(roundsDir, similarityTarget);
		const toolTargetFile = writeRound(roundsDir, toolTarget);
		const similarityQueryFile = writeRound(roundsDir, similarityQuery);
		const toolQueryFile = writeRound(roundsDir, toolQuery);
		const futureToolTargetFile = writeRound(roundsDir, futureToolTarget);
		writeIndexRows(roundsDir, [
			row([1, 0], `${similarityTargetFile}:prompt`),
			row([0, 1], `${toolTargetFile}:prompt`),
			row([1, 0], `${similarityQueryFile}:prompt`),
			row([1, 0], `${toolQueryFile}:prompt`),
			row([0, 1], `${futureToolTargetFile}:prompt`),
		]);
		fs.writeFileSync(
			ownToolIndexPath(roundsDir, "host-e"),
			[`${toolTargetFile},0,bash,bash ssh prod-db-2`, `${futureToolTargetFile},0,bash,bash ssh prod-db-2`].join(
				"\n",
			),
		);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/golden-pool.local.json",
				queries: [
					{
						query: similarityQueryFile,
						prompt: similarityQuery.userPrompt,
						difficulty: "control",
						primary: similarityTargetFile,
						labels: [similarityTargetFile],
					},
					{
						query: toolQueryFile,
						prompt: toolQuery.userPrompt,
						mode: "tool",
						tool_query: "ssh prod-db-2",
						difficulty: "tool",
						primary: toolTargetFile,
						labels: [toolTargetFile],
					},
				],
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-e",
			}),
		).resolves.toBe(0);
		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.per_query).toHaveLength(1);
		expect(result.per_query[0].query).toBe(similarityQueryFile);
		expect(result.hit_at_5).toBe(1);
		expect(result.by_mode.similarity.per_query).toEqual(result.per_query);
		expect(result.by_mode.tool).toMatchObject({ hit_at_5: 1, recall_at_5: 1, mrr: 1 });
		// Issue #165 SC-9: each mode reports its true evaluated N and small-N noise state.
		expect(result.by_mode.similarity.uncertainty).toMatchObject({ n: 1, small_n: true });
		expect(result.by_mode.similarity.uncertainty.se_hit_at_5).toBeNull();
		expect(result.by_mode.tool.uncertainty.n).toBe(1);
		expect(result.by_mode.tool.uncertainty.small_n).toBe(true);
		expect(result.by_mode.tool.per_query[0]).toEqual({
			query: toolQueryFile,
			labels: [toolTargetFile],
			top5: [{ file: toolTargetFile, score: 1 }],
			first_hit_rank: 1,
			mode: "tool",
		});

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", toolOnlyOutFile, "--golden", goldenFile, "--mode", "tool"],
				outFile: toolOnlyOutFile,
				gitRev: "test-rev",
				hostname: "host-e",
			}),
		).resolves.toBe(0);
		const toolOnly = JSON.parse(fs.readFileSync(toolOnlyOutFile, "utf-8"));
		expect(Object.keys(toolOnly.by_mode)).toEqual(["tool"]);
		expect(toolOnly.per_query).toEqual([]);
		expect(toolOnly.hit_at_5).toBe(0);
	});

	// claim: golden-165-SC-9/9/interpretable-uncertainty
	// claim text: each mode shows actual evaluated N with documented SE or CI, small modes carry an explicit noise warning, interval assumptions never imply query independence is established, and the corpus hash is recorded with cross-hash headline comparison flagged invalid
	// scenario: SC-9 Interpretable uncertainty — a two-mode golden run against a labeled corpus, plus a labels/corpus hash mismatch
	it("reports per-mode N, documented SE with the correlation caveat, small-N warnings and corpus identity (SC-9)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-uncertainty");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval-golden.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const makeRound = (words: string, turnIndex: number, userTimestamp: number, embedding: number[]): RoundData =>
			({
				userPrompt: words,
				responseSequence: `response ${turnIndex}`,
				turnIndex,
				userTimestamp,
				promptEmbedding: embedding,
			}) satisfies RoundData;

		// Twelve similarity queries above the small-N floor. The corpus holds one
		// shared earlier candidate plus 12 query-own rows; each query's strictly-earlier
		// candidate set is exactly {shared} (timestamp 10 < every query timestamp ≥20),
		// so every query is labeled with `shared` and hits it at rank 1. All per-query
		// values are 1 ⇒ SE exactly 0 (deterministic fixture, no randomness).
		const shared = makeRound(
			"shared earlier candidate words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			0,
			10,
			[1, 0],
		);
		const queryRounds = Array.from({ length: 12 }, (_, index) =>
			makeRound(
				`similarity query ${index} words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau`,
				index + 1,
				20 + index * 10,
				[1, 0],
			),
		);

		const sharedFile = writeRound(roundsDir, shared);
		const queryFiles = queryRounds.map((round) => writeRound(roundsDir, round));
		writeIndexRows(roundsDir, [
			row([1, 0], sharedFile, "test-model"),
			...queryFiles.map((file) => row([1, 0], file, "test-model")),
		]);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);

		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/golden-pool.local.json",
				queries: queryFiles.map((queryFile, index) => ({
					query: queryFile,
					prompt: queryRounds[index].userPrompt,
					difficulty: "hard",
					primary: sharedFile,
					labels: [sharedFile],
				})),
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-e",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		// Corpus identity is recorded and equals the deterministic rounds+stats hash.
		expect(result.corpus_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(result.corpus_hash).toBe(computeCorpusHash(corpusDir));
		// Per-mode uncertainty: actual evaluated N (12 queries, not the 16 rounds),
		// SE present (exactly 0 on this deterministic fixture), small-N false, and
		// the method text states the correlation assumption instead of implying
		// independence.
		const similarity = result.by_mode.similarity;
		expect(similarity.uncertainty.n).toBe(12);
		expect(similarity.uncertainty.small_n).toBe(false);
		expect(similarity.uncertainty.se_hit_at_5).toBe(0);
		expect(similarity.uncertainty.se_recall_at_5).toBe(0);
		expect(similarity.uncertainty.se_mrr).toBe(0);
		expect(similarity.uncertainty.method).toMatch(/correlated/);
		expect(similarity.uncertainty.method).toMatch(/not correlation-robust/);
		expect(result).not.toHaveProperty("labels_snapshot_hash");
	});

	// claim: golden-165-SC-9/9/interpretable-uncertainty
	// claim text: small modes carry an explicit noise warning with no finite precision, and a labels snapshot_hash mismatch flags headline comparison invalid
	// scenario: SC-9 falsifier — a 1-query mode (below the small-N floor) reports null SE, and mismatched corpus/labels hashes are flagged
	it("reports null SE below the small-N floor and flags a mismatched labels snapshot hash (SC-9 falsifier)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-mismatch");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval-golden.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const older = {
			userPrompt: prompt(
				"older corpus round words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau",
			),
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const onlyQuery = {
			userPrompt: prompt(
				"the only golden query words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau",
			),
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, older);
		const queryFile = writeRound(roundsDir, onlyQuery);
		writeIndexRows(roundsDir, [row([1, 0], `${olderFile}:prompt`), row([1, 0], `${queryFile}:prompt`)]);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);

		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				snapshot_hash: "f".repeat(64),
				source_pool: "/tmp/golden-pool.local.json",
				queries: [
					{
						query: queryFile,
						prompt: onlyQuery.userPrompt,
						difficulty: "hard",
						primary: olderFile,
						labels: [olderFile],
					},
				],
			}),
		);

		const stderrLines: string[] = [];
		const stderrImpl = {
			error: (message?: unknown, ...rest: unknown[]) => {
				stderrLines.push(String(message));
				for (const extra of rest) stderrLines.push(String(extra));
			},
		};

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: TEST_HOST,
				stderr: stderrImpl,
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		// Small-N floor: one evaluated query ⇒ small_n true and NO finite precision
		// (every SE field null, not a misleading zero).
		expect(result.by_mode.similarity.uncertainty.n).toBe(1);
		expect(result.by_mode.similarity.uncertainty.small_n).toBe(true);
		expect(result.by_mode.similarity.uncertainty.se_hit_at_5).toBeNull();
		expect(result.by_mode.similarity.uncertainty.se_recall_at_5).toBeNull();
		expect(result.by_mode.similarity.uncertainty.se_mrr).toBeNull();
		expect(stderrLines.join("\n")).toMatch(/small-N noise warning/);
		// Cross-hash invalidity: the labels were ingested against a different corpus,
		// so the run flags headline comparison invalid.
		expect(result.labels_snapshot_hash).toBe("f".repeat(64));
		expect(result.corpus_hash).not.toBe("f".repeat(64));
		expect(stderrLines.join("\n")).toMatch(/headline comparisons across this mismatch are invalid/);
	});

	// claim: golden-165-SC-11/11/regression-anchor-usable
	// claim text: the frozen-tier report shape stays runnable and unchanged, and an expanded-tier labels artifact (ingested from the expanded worksheet, queries carry no mode) still evaluates under the same report shape, with the sampled corpus identified by corpus_hash and the actual evaluated per-mode count reported
	// scenario: SC-11 Existing regression anchor remains usable — an expanded-tier labels file (no per-query mode, matching what ingest-golden-labels writes for worksheet-only labels) is evaluated; the report carries the same top-level keys as the frozen tier, only a similarity by_mode entry, and honest per-mode N
	it("evaluates expanded-tier labels without modes under the unchanged report shape, identifying corpus and per-mode N (SC-11)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-anchor");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval-golden.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const shared = {
			userPrompt: prompt(
				"shared earlier candidate words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			),
			responseSequence: "shared response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const queryRounds = [20, 30, 40].map(
			(userTimestamp, index) =>
				({
					userPrompt: prompt(
						`anchor query ${index} words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon`,
					),
					responseSequence: `query response ${index}`,
					turnIndex: index + 1,
					userTimestamp,
					promptEmbedding: [1, 0],
				}) satisfies RoundData,
		);

		const sharedFile = writeRound(roundsDir, shared);
		const queryFiles = queryRounds.map((round) => writeRound(roundsDir, round));
		writeIndexRows(roundsDir, [
			row([1, 0], `${sharedFile}:prompt`),
			...queryFiles.map((file) => row([1, 0], `${file}:prompt`)),
		]);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);

		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		// Expanded-tier shape: queries carry no mode field (worksheet-only labels).
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				snapshot_hash: computeCorpusHash(corpusDir),
				source_pool: "/tmp/golden-pool.expanded.local.json",
				queries: queryFiles.map((queryFile, index) => ({
					query: queryFile,
					prompt: queryRounds[index].userPrompt,
					difficulty: "hard",
					primary: sharedFile,
					labels: [sharedFile],
				})),
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: TEST_HOST,
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		// The frozen-tier report shape is unchanged: the top-level keys the
		// regression anchor has always written are all present, with similarity
		// top-level metrics (the pre-#165 anchor keys).
		for (const key of ["kind", "corpus_hash", "by_mode", "hit_at_5", "recall_at_5", "mrr", "per_query", "counts"]) {
			expect(result, `missing frozen-anchor key ${key}`).toHaveProperty(key);
		}
		// Mode-less expanded labels evaluate as similarity (the documented default)
		// and no other mode is invented.
		expect(Object.keys(result.by_mode)).toStrictEqual(["similarity"]);
		// The sampled corpus is identified and the actual evaluated per-mode N is
		// the three labeled queries — not the four corpus rounds.
		expect(result.corpus_hash).toBe(computeCorpusHash(corpusDir));
		expect(result.labels_snapshot_hash).toBe(computeCorpusHash(corpusDir));
		expect(result.by_mode.similarity.uncertainty.n).toBe(3);
		expect(result.per_query).toHaveLength(3);
		expect(result.counts.replayed).toBe(3);
	});

	it("rejects an invalid --mode value", async () => {
		const stderr: string[] = [];

		await expect(
			runEvalRetrieval({
				args: ["--corpus", "/tmp/unused", "--mode", "bogus"],
				stderr: { error: (message: string) => stderr.push(message) },
			}),
		).resolves.toBe(1);
		expect(stderr[0]).toContain("Invalid --mode: bogus");
	});

	it("rejects tool-mode golden labels when the tool index is missing", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const goldenFile = path.join(root, "golden.json");
		const stderr: string[] = [];
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "test",
				queries: [
					{
						query: "query.json",
						prompt: "tool query",
						mode: "tool",
						tool_query: "ssh prod-db-2",
						difficulty: "tool",
						primary: "target.json",
						labels: ["target.json"],
					},
				],
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--golden", goldenFile],
				gitRev: "test-rev",
				hostname: "host-e",
				stderr: { error: (message: string) => stderr.push(message) },
			}),
		).resolves.toBe(1);
		expect(stderr[0]).toBe(`Corpus tool index does not exist: ${ownToolIndexPath(roundsDir, "host-e")}`);
	});

	// claim: issue-152/scripts-route-keyword-io-to-own-artifacts/tool-mode-eval-reads-a-legacy-single-host-corpus
	// claim text: tool-mode eval falls back to the legacy tool index when the own artifact is missing, so a pre-152 single-host corpus evaluates without migration
	// scenario: a corpus with only index-tools.fulltext.csv — tool-mode eval completes using the legacy artifact
	it("evaluates tool mode on a legacy-only single-host corpus via the fallback read", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const goldenFile = path.join(root, "golden.json");
		const outFile = path.join(root, "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		const toolTarget = {
			userPrompt: prompt(
				"tool target has enough words to qualify as an earlier candidate in this golden retrieval evaluation test with stable deterministic ranking today",
			),
			responseSequence: "tool target response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [0, 1],
		} satisfies RoundData;
		const toolQuery = {
			userPrompt: prompt(
				"tool query has enough words but deliberately uses an unrelated embedding because explicit tool query text drives retrieval in this golden evaluation case",
			),
			responseSequence: "tool query response",
			turnIndex: 1,
			userTimestamp: 40,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const toolTargetFile = writeRound(roundsDir, toolTarget);
		const toolQueryFile = writeRound(roundsDir, toolQuery);
		writeIndexRows(roundsDir, [row([0, 1], `${toolTargetFile}:prompt`), row([1, 0], `${toolQueryFile}:prompt`)]);
		// Legacy artifact only — no index-tools.<hostId>.fulltext.csv anywhere.
		fs.writeFileSync(
			path.join(roundsDir, "index-tools.fulltext.csv"),
			`${toolTargetFile},0,bash,bash ssh prod-db-2\n`,
		);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "test",
				queries: [
					{
						query: toolQueryFile,
						prompt: toolQuery.userPrompt,
						mode: "tool",
						tool_query: "ssh prod-db-2",
						difficulty: "tool",
						primary: toolTargetFile,
						labels: [toolTargetFile],
					},
				],
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile, "--mode", "tool"],
				outFile,
				gitRev: "test-rev",
				hostname: "host-e",
			}),
		).resolves.toBe(0);
		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.by_mode.tool.hit_at_5).toBe(1);
	});

	// claim: issue167-SC-2/eval-skips-a-tool-mode-labels-entry-without-tool-query/the-skipped-entry-is-recorded-with-a-reason-metrics-still-compute-for-the-remaining-queries-and-the-run-completes
	it("tool-mode entry without tool_query: skipped with a reason, run completes, remaining queries still evaluated", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const goldenFile = path.join(root, "golden.json");
		const outFile = path.join(root, "out", "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		const stderrLines: string[] = [];

		const olderRound = {
			userPrompt: prompt(
				"older round serving as the similarity label target in this malformed tool entry evaluation fixture with stable deterministic ranking",
			),
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [0, 1],
		} satisfies RoundData;
		const similarityQuery = {
			userPrompt: prompt(
				"similarity query with enough words to keep evaluating while the malformed tool entry is skipped with a recorded reason in this fixture today",
			),
			responseSequence: "similarity query response",
			turnIndex: 1,
			userTimestamp: 30,
			promptEmbedding: [0, 1],
		} satisfies RoundData;
		const malformedToolQuery = {
			userPrompt: prompt(
				"tool query with enough words but no declared tool query text so this golden entry must be skipped with a reason instead of aborting",
			),
			responseSequence: "tool query response",
			turnIndex: 2,
			userTimestamp: 40,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, olderRound);
		const similarityFile = writeRound(roundsDir, similarityQuery);
		const malformedFile = writeRound(roundsDir, malformedToolQuery);
		writeIndexRows(roundsDir, [
			row([0, 1], `${olderFile}:prompt`),
			row([0, 1], `${similarityFile}:prompt`),
			row([1, 0], `${malformedFile}:prompt`),
		]);
		// The CLI tool-index gate needs the artifact to exist; its content is never read
		// because the malformed entry is skipped before ranking.
		fs.writeFileSync(ownToolIndexPath(roundsDir, "host-e"), "");
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "test",
				queries: [
					{
						query: similarityFile,
						prompt: similarityQuery.userPrompt,
						mode: "similarity",
						difficulty: "medium",
						primary: olderFile,
						labels: [olderFile],
					},
					{
						query: malformedFile,
						prompt: malformedToolQuery.userPrompt,
						mode: "tool",
						difficulty: "tool",
						primary: "target",
						labels: ["target"],
					},
				],
			}),
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-e",
				stderr: { error: (message: string) => stderrLines.push(message) },
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.counts.skipped_missing_tool_query).toBe(1);
		expect(result.skipped_queries).toHaveLength(1);
		expect(result.skipped_queries[0].query).toBe(malformedFile);
		expect(result.skipped_queries[0].mode).toBe("tool");
		expect(result.skipped_queries[0].reason).toContain("tool_query");
		// The remaining query is still evaluated; the tool mode reports no per-query rows.
		expect(result.by_mode.similarity.per_query).toHaveLength(1);
		expect(result.by_mode.similarity.hit_at_5).toBe(1);
		expect(result.by_mode.tool.per_query).toHaveLength(0);
		// The skip reason is reported on stderr, not silently swallowed.
		expect(stderrLines.join("\n")).toContain(`Skipping tool query ${malformedFile}`);
	});

	it("defaults --sessions to <corpus>/sessions when omitted", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(corpusDir, "sessions");
		const outFile = path.join(root, "out", "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.mkdirSync(path.join(sessionsDir, "--session-a"), { recursive: true });

		const older = {
			userPrompt: prompt(
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			),
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const query = {
			userPrompt: prompt(
				"query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for this script test case",
			),
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [1, 0, 0, 0],
			parentId: "",
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, older);
		const queryFile = writeRound(roundsDir, {
			...query,
			parentId: olderFile,
			toolCallCount: 1,
			toolCallNames: ["get_round_details"],
			toolCalls: [
				{
					index: 0,
					name: "get_round_details",
					arguments: JSON.stringify({ round: olderFile }),
					result_summary: "",
				},
			],
		});

		writeIndexRows(roundsDir, [row([1, 0, 0, 0], `${olderFile}:prompt`), row([1, 0, 0, 0], `${queryFile}:prompt`)]);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		writeSessionWithExpansion(
			path.join(sessionsDir, "--session-a", "rounds.jsonl"),
			query.userPrompt,
			query.responseSequence,
			olderFile,
		);

		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile],
				outFile,
				gitRev: "test-rev",
				hostname: TEST_HOST,
			}),
		).resolves.toBe(0);
		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.per_query).toEqual([
			{
				query: queryFile,
				labels: [olderFile],
				top5: [{ file: olderFile, score: 1 }],
				first_hit_rank: 1,
				mode: "similarity",
			},
		]);
	});

	it("requires --corpus", async () => {
		const stderr: string[] = [];
		await expect(
			runEvalRetrieval({ args: [], stderr: { error: (line: string) => stderr.push(line) } }),
		).resolves.toBe(1);
		expect(stderr).toEqual([
			// Issue #164: mode vocabulary widened to include hybrid and text-match.
			"Usage: npx tsx scripts/eval-retrieval.ts --corpus <dir> [--sessions <dir>] [--out <file>] [--golden <file>] [--mode <similarity|tool|text-match|hybrid>]",
		]);
	});

	it("replays retrieval over the merged shard set (issue #149)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(root, "sessions");
		const outFile = path.join(root, "out", "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const older = {
			userPrompt: prompt(
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			),
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const olderFile = writeRound(roundsDir, older);
		const query = {
			userPrompt: prompt(
				"query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for this script test case",
			),
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 40,
			promptEmbedding: [1, 0, 0, 0],
			parentId: olderFile,
			toolCallCount: 1,
			toolCallNames: ["get_round_details"],
			toolCalls: [
				{
					index: 0,
					name: "get_round_details",
					arguments: JSON.stringify({ round: olderFile }),
					result_summary: "",
				},
			],
		} satisfies RoundData;
		const queryFile = writeRound(roundsDir, query);

		// The query's row lives in one artifact, the target round's row in another:
		// the target is retrievable only through the merged artifact view.
		writeIndexRows(roundsDir, [row([1, 0, 0, 0], `${queryFile}:prompt`)], "host-a");
		writeIndexRows(roundsDir, [row([1, 0, 0, 0], `${olderFile}:prompt`)], "host-b");
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
		writeSessionWithExpansion(
			path.join(sessionsDir, "--session-a", "rounds.jsonl"),
			query.userPrompt,
			query.responseSequence,
			olderFile,
		);

		await expect(
			runEvalRetrieval({
				corpusDir,
				sessionsDir,
				outFile,
				args: ["--corpus", corpusDir, "--sessions", sessionsDir, "--out", outFile],
				gitRev: "test-rev",
				hostname: TEST_HOST,
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.shards).toEqual(["index.host-a.sqlite", "index.host-b.sqlite"]);
		expect(result.hit_at_5).toBe(1);
		expect(result.per_query).toEqual([
			{
				query: queryFile,
				labels: [olderFile],
				top5: [{ file: olderFile, score: 1 }],
				first_hit_rank: 1,
				mode: "similarity",
			},
		]);
	});

	it("treats a corpus without any index shard as an empty corpus, not an error (issue #149)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(root, "sessions");
		const outFile = path.join(root, "out", "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		await expect(
			runEvalRetrieval({
				corpusDir,
				sessionsDir,
				outFile,
				args: ["--corpus", corpusDir, "--sessions", sessionsDir, "--out", outFile],
				gitRev: "test-rev",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.shards).toEqual([]);
		expect(result.counts.total_rounds).toBe(0);
	});

	// claim: golden-165-SC-5/5/slim-replay-with-intentional-correlation
	// claim text: eligible related prompts are not removed for independence and strict-earlier timestamp plus mode/tool_query validation remain enforced on a slim snapshot
	// scenario: SC-5 Slim replay with intentional correlation — all four declared modes replay against a sessions-less slim snapshot
	it("replays all four declared modes against a slim snapshot without sessions (SC-5)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-slim");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval-golden.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		// No sessions directory: a slim sampled snapshot carries only selected
		// round files. The snapshot artifact is named `index.snapshot.sqlite`
		// like the unit-002 export.

		const makeRound = (words: string, turnIndex: number, userTimestamp: number, embedding: number[]): RoundData =>
			({
				userPrompt: words,
				responseSequence: `response ${turnIndex}`,
				turnIndex,
				userTimestamp,
				promptEmbedding: embedding,
			}) satisfies RoundData;

		// Earlier rounds: each query's only strictly-earlier candidate, so every
		// declared mode's ranking is fully determined.
		const olderRound = makeRound(
			"older round words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			0,
			10,
			[1, 0],
		);
		const toolTargetRound = makeRound(
			"tool target round words charlie delta foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra",
			1,
			15,
			[0, 1],
		);
		// Later round: strict-earlier filtering must exclude it from every query.
		const futureRound = makeRound(
			"future round words tango victor whiskey xray yankee zulu one two three four five six seven eight nine ten eleven twelve thirteen",
			2,
			90,
			[1, 0],
		);

		const toolQueryRound = {
			...makeRound(
				"tool query round words bravo alpha charlie delta foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo",
				3,
				40,
				[0, 1],
			),
			toolCallCount: 1,
			toolCallNames: ["bash"],
			toolCalls: [
				{
					index: 0,
					name: "bash",
					arguments: JSON.stringify({ command: "ssh prod-db-2" }),
					result_summary: "",
				},
			],
		} satisfies RoundData;
		const simQueryRound = makeRound(
			"similarity query round words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau",
			4,
			50,
			[1, 0],
		);
		const textQueryRound = makeRound(
			"text query round words charlie delta foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra",
			5,
			60,
			[0.5, 0.5],
		);
		const hybridQueryRound = makeRound(
			"hybrid query round words alpha gamma epsilon zeta theta iota kappa mu nu xi omicron pi rho sigma tau upsilon",
			6,
			70,
			[1, 0],
		);

		const olderFile = writeRound(roundsDir, olderRound);
		const toolTargetFile = writeRound(roundsDir, toolTargetRound);
		const futureFile = writeRound(roundsDir, futureRound);
		const toolQueryFile = writeRound(roundsDir, toolQueryRound);
		const simQueryFile = writeRound(roundsDir, simQueryRound);
		const textQueryFile = writeRound(roundsDir, textQueryRound);
		const hybridQueryFile = writeRound(roundsDir, hybridQueryRound);

		writeIndexRows(roundsDir, [
			row([1, 0], olderFile, "test-model"),
			row([0, 1], toolTargetFile, "test-model"),
			row([1, 0], futureFile, "test-model"),
			row([0, 1], toolQueryFile, "test-model"),
			row([1, 0], simQueryFile, "test-model"),
			row([0.5, 0.5], textQueryFile, "test-model"),
			row([1, 0], hybridQueryFile, "test-model"),
		]);
		// Tool-fulltext artifact: tool mode needs a declared tool_query AND a row
		// whose searchable text contains its keywords (host-e own-artifact routing).
		fs.writeFileSync(
			ownToolIndexPath(roundsDir, "host-e"),
			`${buildToolIndexRows(toolTargetFile, toolQueryRound.toolCalls ?? [])
				.map(encodeToolIndexRow)
				.join("\n")}\n`,
		);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);

		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/golden-pool.local.json",
				queries: [
					{
						query: simQueryFile,
						prompt: simQueryRound.userPrompt,
						difficulty: "hard",
						primary: olderFile,
						labels: [olderFile],
					},
					{
						query: toolQueryFile,
						prompt: toolQueryRound.userPrompt,
						difficulty: "hard",
						mode: "tool",
						tool_query: "prod-db-2",
						primary: toolTargetFile,
						labels: [toolTargetFile],
					},
					{
						query: textQueryFile,
						prompt: textQueryRound.userPrompt,
						difficulty: "hard",
						mode: "text-match",
						primary: toolTargetFile,
						labels: [toolTargetFile],
					},
					{
						query: hybridQueryFile,
						prompt: hybridQueryRound.userPrompt,
						difficulty: "hard",
						mode: "hybrid",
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
				hostname: "host-e",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(Object.keys(result.by_mode).sort()).toEqual(["hybrid", "similarity", "text-match", "tool"]);
		expect(result.counts.replayed).toBe(4);

		// Strict-earlier timestamp filtering stays enforced: every mode ranks
		// only the earlier round(s); the later round appears in no top5.
		for (const mode of ["similarity", "tool", "text-match", "hybrid"]) {
			const rows = result.by_mode[mode].per_query;
			expect(rows).toHaveLength(1);
			for (const row of rows) {
				expect(row.top5.map((entry: { file: string }) => entry.file)).not.toContain(futureFile);
			}
		}
		expect(result.by_mode.similarity.per_query[0].top5[0].file).toBe(olderFile);
		expect(result.by_mode.tool.per_query[0].top5[0].file).toBe(toolTargetFile);
		// Text-match and hybrid rank through the corpus BM25 index (rebuilt in
		// memory from the snapshot round files — no BM25 artifact is required).
		expect(result.by_mode["text-match"].per_query[0].top5[0].file).toBe(toolTargetFile);
		expect(result.by_mode.hybrid.per_query[0].top5[0].file).toBe(olderFile);
	});

	// claim: golden-165-SC-5/5/slim-replay-with-intentional-correlation
	// claim text: a tool-mode entry missing its declared tool_query is skipped with a reason while the remaining queries still replay
	// scenario: SC-5 falsifier — missing tool_query is still rejected according to the existing #167 contract
	it("skips a tool-mode query without tool_query on a slim snapshot with a recorded reason (SC-5 falsifier)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-slim");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval-golden.json");
		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const olderRound = {
			userPrompt:
				"older round words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"tool query round words bravo alpha charlie delta foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango",
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1],
		} satisfies RoundData;
		const olderFile = writeRound(roundsDir, olderRound);
		const queryFile = writeRound(roundsDir, queryRound);

		writeIndexRows(roundsDir, [row([1, 0], olderFile, "test-model"), row([0, 1], queryFile, "test-model")]);
		// The corpus carries a tool index artifact: the #167 skip of a missing
		// tool_query must not be confused with the tool-artifact existence gate.
		fs.writeFileSync(
			ownToolIndexPath(roundsDir, "host-e"),
			`${[`${olderFile},0,bash,bash ssh prod-db-2`].join("\n")}\n`,
		);
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);

		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/golden-pool.local.json",
				queries: [
					{
						query: queryFile,
						prompt: queryRound.userPrompt,
						difficulty: "hard",
						mode: "tool",
						// Deliberately missing tool_query: the #167 contract skips it.
						primary: olderFile,
						labels: [olderFile],
					},
				],
			}),
		);

		const stderr: string[] = [];
		await expect(
			runEvalRetrieval({
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				outFile,
				gitRev: "test-rev",
				hostname: "host-e",
				stderr: { error: (value: string) => stderr.push(value) },
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.counts.skipped_missing_tool_query).toBe(1);
		expect(result.counts.replayed).toBe(0);
		expect(result.skipped_queries).toEqual([
			{
				query: queryFile,
				mode: "tool",
				reason: "Missing tool_query — tool ranking impossible without a declared tool query",
			},
		]);
		expect(stderr.join("\n")).toContain("Missing tool_query");
	});

	// claim: sqlite-embedding-index-SC-4/4/golden-eval-equivalence-with-the-csv-index
	// claim text: golden retrieval eval over the SQLite store selects the same rounds per label as the recorded CSV-era baseline run for the identical fixture corpus
	// scenario: a multi-artifact SQLite store (own-era + foreign rows, one duplicated row across artifacts), golden labels over two queries; the per-query selected round lists must equal the CSV-era reference recorded from the same fixture
	it("selects the same rounds per label as the CSV-era baseline over the SQLite store (SC-4)", async () => {
		// Recorded CSV-era reference: produced by the pre-migration eval
		// (branch commit 19afb0c, scripts/eval-retrieval.ts reading the CSV shard
		// set) over the identical fixture corpus — same round files, stats, and
		// golden labels, with the vector rows in two legacy CSV shards
		// (`index.host-a`, `index.host-b`). The fixture's round file names are
		// content hashes; the guard below fails loudly if the fixture ever drifts
		// away from the recorded reference.
		const REFERENCE = {
			files: {
				olderA: "085cca749d2e72a608daeaf7b0ce044f.json",
				olderB: "df06ec6388989d4b3ac6694b1ce6bd90.json",
				olderC: "3f4afb257d00d4702f409c538e0871d4.json",
				future: "a108bb1467e8434c75d8059c19d67c13.json",
				query1: "40ae677af2d460798c8486bb07fdf1b6.json",
				query2: "e7cfba00812d7bfafe1fc7e8d57c3616.json",
			},
			corpus_hash: "c7dc9518c02b13bdb515516387f7aeb82907240b2ff4c4d52a8bd23d33378250",
			metrics: { hit_at_5: 1, recall_at_5: 1, mrr: 2 / 3 },
			per_query: [
				{
					query: "40ae677af2d460798c8486bb07fdf1b6.json",
					top5: [
						{ file: "085cca749d2e72a608daeaf7b0ce044f.json", score: 1 },
						{ file: "df06ec6388989d4b3ac6694b1ce6bd90.json", score: 0.8 },
						{ file: "3f4afb257d00d4702f409c538e0871d4.json", score: 0.6 },
					],
					first_hit_rank: 1,
				},
				{
					query: "e7cfba00812d7bfafe1fc7e8d57c3616.json",
					top5: [
						{ file: "085cca749d2e72a608daeaf7b0ce044f.json", score: 0.8 },
						{ file: "40ae677af2d460798c8486bb07fdf1b6.json", score: 0.8 },
						{ file: "df06ec6388989d4b3ac6694b1ce6bd90.json", score: 0.6800000000000002 },
						{ file: "3f4afb257d00d4702f409c538e0871d4.json", score: 0.64 },
					],
					first_hit_rank: 3,
				},
			],
		} as const;

		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-sc4");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });

		const prompts = {
			olderA:
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
			olderB:
				"one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty",
			olderC:
				"red orange yellow green blue indigo violet black white gray silver gold bronze cyan magenta teal navy maroon olive lime",
			future:
				"future round text has enough words to qualify and must still be excluded by the strict as of timestamp filter here",
			query1:
				"first query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for the equivalence fixture",
			query2:
				"second query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for the equivalence fixture",
		} as const;

		const rounds: Array<{ key: string; data: RoundData }> = [
			{
				key: "olderA",
				data: {
					userPrompt: prompts.olderA,
					responseSequence: "older A response",
					turnIndex: 0,
					userTimestamp: 10,
					promptEmbedding: [1, 0, 0, 0],
				},
			},
			{
				key: "olderB",
				data: {
					userPrompt: prompts.olderB,
					responseSequence: "older B response",
					turnIndex: 1,
					userTimestamp: 20,
					promptEmbedding: [0.8, 0.2, 0, 0],
				},
			},
			{
				key: "olderC",
				data: {
					userPrompt: prompts.olderC,
					responseSequence: "older C response",
					turnIndex: 2,
					userTimestamp: 15,
					promptEmbedding: [0.6, 0.8, 0, 0],
				},
			},
			{
				key: "future",
				data: {
					userPrompt: prompts.future,
					responseSequence: "future response",
					turnIndex: 3,
					userTimestamp: 90,
					promptEmbedding: [1, 0, 0, 0],
				},
			},
			{
				key: "query1",
				data: {
					userPrompt: prompts.query1,
					responseSequence: "query one response",
					turnIndex: 4,
					userTimestamp: 40,
					promptEmbedding: [1, 0, 0, 0],
				},
			},
			{
				key: "query2",
				data: {
					userPrompt: prompts.query2,
					responseSequence: "query two response",
					turnIndex: 5,
					userTimestamp: 50,
					promptEmbedding: [0.8, 0.2, 0, 0],
				},
			},
		];

		const files: Record<string, string> = {};
		for (const { key, data } of rounds) {
			files[key] = writeRound(roundsDir, data);
		}
		// Fixture-identity guard: the computed round files must be the recorded ones.
		expect(files).toEqual(REFERENCE.files);

		// The same rows the CSV-era twin carried, now in two SQLite artifacts:
		// host-a holds the base rows, host-b the foreign-only round plus a
		// duplicated host-a row (the read-time dedupe collapses it).
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ vector: [1, 0, 0, 0], filePath: `${files.olderA}:prompt` },
				{ vector: [0.8, 0.2, 0, 0], filePath: `${files.olderB}:prompt` },
				{ vector: [0.8, 0.2, 0, 0], filePath: `${files.olderB}:response` },
				{ vector: [1, 0, 0, 0], filePath: `${files.query1}:prompt` },
				{ vector: [0.8, 0.2, 0, 0], filePath: `${files.query2}:prompt` },
			],
			{ hostname: "host-a" },
		);
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ vector: [1, 0, 0, 0], filePath: `${files.olderA}:prompt` }, // duplicate of the host-a row (OI-4)
				{ vector: [0.6, 0.8, 0, 0], filePath: `${files.olderC}:prompt` }, // foreign-only row
				{ vector: [1, 0, 0, 0], filePath: `${files.future}:prompt` },
			],
			{ hostname: "host-b" },
		);

		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);

		const goldenFile = path.join(root, "docs", "eval", "golden-labels.json");
		fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
		fs.writeFileSync(
			goldenFile,
			JSON.stringify({
				kind: "golden-labels",
				version: 1,
				source_pool: "/tmp/golden-pool.local.json",
				queries: [
					{
						query: files.query1,
						prompt: prompts.query1,
						difficulty: "hard",
						primary: files.olderA,
						labels: [files.olderA, files.olderC],
					},
					{
						query: files.query2,
						prompt: prompts.query2,
						difficulty: "hard",
						primary: files.olderB,
						labels: [files.olderB],
					},
				],
			}),
		);

		await expect(
			runEvalRetrieval({
				corpusDir,
				outFile,
				args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
				gitRev: "sc4-equivalence",
				hostname: "host-e",
			}),
		).resolves.toBe(0);

		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		// Corpus identity is unchanged by the storage migration.
		expect(result.corpus_hash).toBe(REFERENCE.corpus_hash);
		expect(result.shards).toEqual(["index.host-a.sqlite", "index.host-b.sqlite"]);
		expect(result.hit_at_5).toBe(REFERENCE.metrics.hit_at_5);
		expect(result.recall_at_5).toBe(REFERENCE.metrics.recall_at_5);
		expect(result.mrr).toBe(REFERENCE.metrics.mrr);
		// The selected rounds per label: identical to the CSV-era baseline run
		// (labels and mode are fixture-derived; the selected lists are the claim).
		expect(
			result.by_mode.similarity.per_query.map(
				({
					query,
					top5,
					first_hit_rank,
				}: {
					query: string;
					top5: Array<{ file: string; score: number }>;
					first_hit_rank: number;
				}) => ({
					query,
					top5,
					first_hit_rank,
				}),
			),
		).toEqual(REFERENCE.per_query);
	});
});

/**
 * F2 probes (PR #177 round-1 finding F2): the eval run validates the corpus
 * before any store activity, and the eval BM25 store never writes the live
 * corpus. These probes fail against the pre-fix ordering (store load before
 * validation) and the pre-fix store path (artifact written into the corpus).
 */
describe("eval-retrieval non-writing store probes (F2)", () => {
	/** Deterministic file-tree snapshot: sorted relative paths -> file contents. */
	function snapshotTree(dir: string): Array<[string, string]> {
		const entries: Array<[string, string]> = [];
		const walk = (current: string): void => {
			for (const entry of fs
				.readdirSync(current, { withFileTypes: true })
				.sort((a, b) => a.name.localeCompare(b.name))) {
				const fullPath = path.join(current, entry.name);
				if (entry.isDirectory()) walk(fullPath);
				else entries.push([path.relative(dir, fullPath), fs.readFileSync(fullPath, "utf-8")]);
			}
		};
		walk(dir);
		return entries;
	}

	function statsFile(corpusDir: string): void {
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify(createDefaultStatsState("2026-06-12T03:01:09.000Z"), null, 2),
		);
	}

	it("missing corpus exits non-zero and creates nothing", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "missing-corpus");
		const outFile = path.join(root, "out", "eval.json");
		const stderrLines: string[] = [];

		const exitCode = await runEvalRetrieval({
			args: ["--corpus", corpusDir, "--out", outFile],
			stderr: { error: (message: string) => stderrLines.push(message) },
			gitRev: "test-rev",
			hostname: TEST_HOST,
		});

		expect(exitCode).toBe(1);
		expect(stderrLines.join("\n")).toContain("Corpus rounds directory does not exist");
		// Validation precedes any store activity: the corpus tree must not exist
		// after the failed run (the pre-fix path created <corpus>/rounds plus the
		// BM25 artifact inside it before validating).
		expect(fs.existsSync(corpusDir)).toBe(false);
		expect(fs.existsSync(outFile)).toBe(false);
	});

	it("frozen corpus is untouched after a golden hybrid run", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-frozen");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval.json");
		const goldenFile = path.join(root, "golden-labels.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		statsFile(corpusDir);

		const olderRound = {
			userPrompt:
				"older round carrying the query's lexical anchors so the hybrid channel has something to rank in this frozen-corpus probe",
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"query round carrying the same lexical anchors plus enough plain words to clear the replay gate during this probe run",
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.2, 0.98],
		} satisfies RoundData;
		const olderFile = writeRound(roundsDir, olderRound);
		const queryFile = writeRound(roundsDir, queryRound);
		writeIndexRows(roundsDir, [row([1, 0], `${olderFile}:prompt`), row([0.2, 0.98], `${queryFile}:prompt`)]);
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
						mode: "hybrid",
						labels: [olderFile],
					},
				],
			}),
		);

		const before = snapshotTree(corpusDir);
		const exitCode = await runEvalRetrieval({
			args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
			outFile,
			gitRev: "test-rev",
			hostname: TEST_HOST,
		});

		expect(exitCode).toBe(0);
		// Sanity: the lexical channel ran (the store was built and scored with).
		const result = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(result.by_mode.hybrid.per_query).toHaveLength(1);
		// The corpus file tree is byte-identical after the run.
		expect(snapshotTree(corpusDir)).toEqual(before);
		// No BM25 artifact of any host name may appear inside the corpus.
		expect(fs.readdirSync(roundsDir).filter((file) => file.startsWith("index.bm25."))).toEqual([]);
	});

	it("an existing corpus BM25 artifact stays byte-identical across a run", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-artifact");
		const roundsDir = path.join(corpusDir, "rounds");
		const outFile = path.join(root, "out", "eval.json");
		fs.mkdirSync(roundsDir, { recursive: true });
		statsFile(corpusDir);

		const round = {
			userPrompt:
				"round stored in the corpus before the run so the eval path has an existing artifact to leave untouched and unadopted",
			responseSequence: "response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		writeRound(roundsDir, round);

		// Create the corpus's own BM25 artifact, as a production host would have.
		const store = openBm25Store(roundsDir, { configuredHostId: TEST_HOST });
		rebuildBm25StoreFromRounds(store, roundsDir);
		const artifactPath = ownBm25SqlitePath(roundsDir, { configuredHostId: TEST_HOST });
		const artifactBefore = fs.readFileSync(artifactPath);

		const exitCode = await runEvalRetrieval({
			args: ["--corpus", corpusDir, "--out", outFile],
			outFile,
			gitRev: "test-rev",
			hostname: TEST_HOST,
		});

		expect(exitCode).toBe(0);
		// The artifact is neither rewritten nor adopted: byte-identical, and no
		// second BM25 artifact appears in the corpus.
		expect(fs.readFileSync(artifactPath)).toEqual(artifactBefore);
		expect(fs.readdirSync(roundsDir).filter((file) => file.startsWith("index.bm25."))).toEqual([
			`index.bm25.${TEST_HOST}.sqlite`,
		]);
	});
});
