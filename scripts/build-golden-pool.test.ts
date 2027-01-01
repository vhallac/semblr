import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { buildBm25Index, roundTextForBm25 } from "../lib/bm25-index.ts";
import {
	findRareLexicalAnchor,
	type GoldenQueryCandidate,
	hasWeakCosineForHybrid,
	type PoolQuery,
	poolCandidates,
	selectGoldenQueries,
	tokenize,
} from "../lib/eval-golden.ts";
import { createRoundFilePath } from "../lib/hash.ts";
import { expandIndexSqliteArtifact } from "../lib/index-sqlite-migrate.ts";
import { loadIndexSqliteMerged } from "../lib/index-sqlite-query.ts";
import { encodeVectorBlob } from "../lib/index-sqlite-vector.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import type { RoundData } from "../lib/round-data.ts";
import { collectQueryInfo, runBuildGoldenPool } from "./build-golden-pool.ts";

function candidate(query: string, stratum?: GoldenQueryCandidate["stratum"]): GoldenQueryCandidate {
	return {
		query,
		prompt: `prompt ${query}`,
		difficulty: "hard",
		semblrActive: true,
		stratum,
	};
}

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-build-golden-pool-test-"));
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

// The embedding model column is part of the merged-read dedup key: identical
// rows under two model names survive dedup as distinct entries (issue #149
// OI-4, lib/index-io.ts indexRowMergeKey). Fixtures that must guarantee one
// scored entry per round encode their rows with a model column.
const TEST_EMBEDDING_MODEL = "test-model";

/** Deterministic fixture hostname for the corpus's own SQLite artifact. */
const TEST_HOST = "test-host";

/**
 * Write fixture vector rows into the corpus's SQLite artifacts (issue #158
 * unit-017: build-golden-pool reads `loadIndexSqliteMerged`; legacy CSV
 * shards are not read).
 */
function writeIndexRows(
	roundsDir: string,
	rows: readonly { vector: number[]; filePath: string; model?: string }[],
	hostname: string = TEST_HOST,
): void {
	appendIndexRowsToSqlite(
		roundsDir,
		rows.map((row) => ({ vector: row.vector, filePath: row.filePath, model: row.model ?? TEST_EMBEDDING_MODEL })),
		{ hostname },
	);
}

interface TwoQueryCorpus {
	corpusDir: string;
	baselineFile: string;
	outFile: string;
	worksheetFile: string;
	queryAFile: string;
	queryBFile: string;
}

/**
 * Corpus with two replayable queries (A and B) sharing one older candidate
 * round. Both queries carry a get_round_details expansion so they land in the
 * replayable universe; the R1.F1 regression tests declare mode/tool_query on
 * query A only, leaving query B undeclared.
 */
function setupTwoQueryCorpus(root: string): TwoQueryCorpus {
	const corpusDir = path.join(root, "snapshot-a");
	const roundsDir = path.join(corpusDir, "rounds");
	const sessionsDir = path.join(corpusDir, "sessions", "--session-a");
	const baselineFile = path.join(root, "baseline-weak.json");
	const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
	const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
	fs.mkdirSync(roundsDir, { recursive: true });
	fs.mkdirSync(sessionsDir, { recursive: true });

	const older = {
		userPrompt:
			"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon with enough extra words to make the excerpt test meaningful here today",
		responseSequence: "older response contains extra context for the candidate pool",
		turnIndex: 0,
		userTimestamp: 10,
		promptEmbedding: [1, 0, 0, 0],
	} satisfies RoundData;
	const olderFile = createRoundFilePath(older.userPrompt, older.responseSequence);

	const queryA = {
		userPrompt:
			"first golden query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this regression case",
		responseSequence: "query a response",
		turnIndex: 1,
		userTimestamp: 20,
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
	const queryAFile = createRoundFilePath(queryA.userPrompt, queryA.responseSequence, queryA.toolCalls);

	const queryB = {
		userPrompt:
			"second golden query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this regression case",
		responseSequence: "query b response",
		turnIndex: 2,
		userTimestamp: 30,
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
	const queryBFile = createRoundFilePath(queryB.userPrompt, queryB.responseSequence, queryB.toolCalls);

	for (const [file, round] of [
		[olderFile, older],
		[queryAFile, queryA],
		[queryBFile, queryB],
	] as const) {
		fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
	}
	writeIndexRows(
		roundsDir,
		[olderFile, queryAFile, queryBFile].map((file) => ({ vector: [1, 0, 0, 0], filePath: `${file}:prompt` })),
	);

	fs.writeFileSync(
		path.join(sessionsDir, "rounds.jsonl"),
		[
			line({
				type: "message",
				id: "u1",
				message: { role: "user", timestamp: 20, content: [{ type: "text", text: queryA.userPrompt }] },
			}),
			line({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", name: "get_round_details", arguments: { round: olderFile } },
						{ type: "text", text: queryA.responseSequence },
					],
				},
			}),
			line({
				type: "message",
				id: "u2",
				message: { role: "user", timestamp: 30, content: [{ type: "text", text: queryB.userPrompt }] },
			}),
			line({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", name: "get_round_details", arguments: { round: olderFile } },
						{ type: "text", text: queryB.responseSequence },
					],
				},
			}),
		].join("\n"),
	);
	fs.writeFileSync(
		baselineFile,
		JSON.stringify(
			{
				per_query: [
					{ query: queryAFile, labels: [olderFile], top5: [{ file: olderFile, score: 1 }], first_hit_rank: 1 },
					{ query: queryBFile, labels: [olderFile], top5: [{ file: olderFile, score: 1 }], first_hit_rank: 1 },
				],
			},
			null,
			2,
		),
	);

	return { corpusDir, baselineFile, outFile, worksheetFile, queryAFile, queryBFile };
}

const TOOL_QUERY_A = "search_interactions: golden rebuild regression";

/**
 * Builds the pool once, hand-declares mode/tool_query on query A (the operator
 * edit R1.F1 was about), then rebuilds over the annotated pool file.
 */
async function rebuildOverDeclaredPool(corpus: TwoQueryCorpus): Promise<void> {
	const args = [
		"--corpus",
		corpus.corpusDir,
		"--baseline",
		corpus.baselineFile,
		"--out",
		corpus.outFile,
		"--worksheet",
		corpus.worksheetFile,
		"--count",
		"2",
	];
	const stdout = { log: () => {} };
	await expect(runBuildGoldenPool({ args, stdout })).resolves.toBe(0);

	const pool = JSON.parse(fs.readFileSync(corpus.outFile, "utf-8")) as {
		queries: Array<{ query: string }>;
	};
	expect(pool.queries.map((entry) => entry.query).sort()).toEqual([corpus.queryAFile, corpus.queryBFile].sort());

	const entryA = pool.queries.find((entry) => entry.query === corpus.queryAFile);
	expect(entryA).toBeDefined();
	(entryA as { mode?: string }).mode = "tool";
	(entryA as { tool_query?: string }).tool_query = TOOL_QUERY_A;
	fs.writeFileSync(corpus.outFile, `${JSON.stringify(pool, null, 2)}\n`);

	await expect(runBuildGoldenPool({ args, stdout })).resolves.toBe(0);
}

describe("build-golden-pool script", () => {
	// claim: issue-182-SC-5/3/pool-full-row-reads-use-derived-vectors
	// claim text: candidate pooling uses derived full rows without changing round identities
	// claim: issue-182-SC-8/4/pool-derived-order-and-dedupe-remain-unchanged
	// claim text: derived full-row values preserve candidate ordering and merged dedupe rules
	// claim: issue-182-BR-8/BVR-4/pool-candidate-parity-is-rounding-only
	// claim text: candidate identities and numeric outcomes retain accepted float32 rounding
	it("uses derived full rows for candidate pooling while preserving identities and rounding", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		writeIndexRows(roundsDir, [
			{ vector: [1, 0], filePath: "b.json:prompt" },
			{ vector: [1, 0], filePath: "a.json:prompt" },
		]);
		const artifact = path.join(roundsDir, `index.${TEST_HOST}.sqlite`);
		expandIndexSqliteArtifact(artifact);
		const db = new DatabaseSync(artifact);
		try {
			db.prepare("UPDATE index_rows SET vector_blob = ? WHERE file_path = ?").run(
				encodeVectorBlob([0.1, 0.9]),
				"b.json:prompt",
			);
		} finally {
			db.close();
		}
		const rounds = new Map<string, RoundData>([
			["b.json", { userPrompt: "beta", responseSequence: "b", turnIndex: 0, userTimestamp: 11 }],
			["a.json", { userPrompt: "alpha", responseSequence: "a", turnIndex: 1, userTimestamp: 12 }],
			[
				"query.json",
				{
					userPrompt: "alpha",
					responseSequence: "query",
					turnIndex: 2,
					userTimestamp: 20,
					promptEmbedding: [1, 0],
				},
			],
		]);
		const index = loadIndexSqliteMerged(roundsDir, { hostname: TEST_HOST });
		expect(index.find((entry) => entry.filePath === "b.json:prompt")?.vector).toEqual([
			Math.fround(0.1),
			Math.fround(0.9),
		]);
		const candidates = poolCandidates(
			{
				query: "query.json",
				prompt: "alpha",
				promptEmbedding: [1, 0],
				userTimestamp: 20,
				expandedRounds: [],
			},
			{ index, rounds, seed: 1, cosineTopN: 2, keywordTopN: 0, cap: 1 },
		);
		expect(candidates).toEqual(["a.json"]);
	});

	it("defaults sessions to <corpus>/sessions and writes .local pool plus worksheet with excerpts", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(corpusDir, "sessions", "--session-a");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });

		const older = {
			userPrompt:
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon with enough extra words to make the excerpt test meaningful here today",
			responseSequence: "older response contains extra context for the excerpt rendering path",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const olderFile = createRoundFilePath(older.userPrompt, older.responseSequence);
		const query = {
			userPrompt:
				"query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for this script test case",
			responseSequence: "query response",
			turnIndex: 1,
			userTimestamp: 20,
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

		const queryFile = createRoundFilePath(query.userPrompt, query.responseSequence, query.toolCalls);
		fs.writeFileSync(path.join(roundsDir, olderFile), JSON.stringify(older, null, 2));
		fs.writeFileSync(path.join(roundsDir, queryFile), JSON.stringify(query, null, 2));
		writeIndexRows(roundsDir, [
			{ vector: [1, 0, 0, 0], filePath: `${olderFile}:prompt` },
			{ vector: [1, 0, 0, 0], filePath: `${queryFile}:prompt` },
		]);
		fs.writeFileSync(
			path.join(sessionsDir, "rounds.jsonl"),
			[
				line({
					type: "message",
					id: "u1",
					message: { role: "user", timestamp: 20, content: [{ type: "text", text: query.userPrompt }] },
				}),
				line({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", name: "get_round_details", arguments: { round: olderFile } },
							{ type: "text", text: query.responseSequence },
						],
					},
				}),
			].join("\n"),
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify(
				{
					per_query: [
						{ query: queryFile, labels: [olderFile], top5: [{ file: olderFile, score: 1 }], first_hit_rank: 1 },
					],
				},
				null,
				2,
			),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"1",
				],
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(pool.kind).toBe("golden-pool");
		expect(pool.queries).toHaveLength(1);
		expect(pool.queries[0].query).toBe(queryFile);
		expect(pool.queries[0].candidates).toEqual([
			{
				file: olderFile,
				excerpt: expect.stringContaining("alpha beta gamma delta epsilon"),
			},
		]);
		const worksheet = fs.readFileSync(worksheetFile, "utf-8");
		expect(worksheet).toContain("# Golden worksheet");
		expect(worksheet).toContain(queryFile);
		expect(worksheet).toContain(`- [ ] ${olderFile}`);
		expect(worksheet).toContain("excerpt:");
		expect(worksheet).toContain("(primary)");
	});

	it("only collects query info from sessions that show semblr activity", () => {
		const root = tmpDir();
		const sessionsDir = path.join(root, "sessions");
		fs.mkdirSync(path.join(sessionsDir, "--session-active"), { recursive: true });
		fs.mkdirSync(path.join(sessionsDir, "--session-inactive"), { recursive: true });
		fs.writeFileSync(
			path.join(sessionsDir, "--session-active", "rounds.jsonl"),
			[
				line({
					type: "message",
					id: "u1",
					message: {
						role: "user",
						content: [
							{
								type: "text",
								text: "active prompt words words words words words words words words words words",
							},
						],
					},
				}),
				line({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", name: "get_round_details", arguments: { round: "older.json" } },
							{ type: "text", text: "assistant text" },
						],
					},
				}),
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(sessionsDir, "--session-inactive", "rounds.jsonl"),
			[
				line({
					type: "message",
					id: "u1",
					message: {
						role: "user",
						content: [
							{
								type: "text",
								text: "inactive prompt words words words words words words words words words words",
							},
						],
					},
				}),
				line({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "plain assistant text without semblr markers" }],
					},
				}),
			].join("\n"),
		);

		const info = collectQueryInfo(sessionsDir);
		expect([...info.values()]).toHaveLength(2);
		expect([...info.values()].map((entry) => entry.semblrActive)).toEqual(expect.arrayContaining([true, false]));
	});

	it("reads the merged shard set and reports the shards it read (issue #149)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const sessionsDir = path.join(corpusDir, "sessions", "--session-a");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });

		const older = {
			userPrompt:
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon with enough extra words to make the excerpt test meaningful here today",
			responseSequence: "older response contains extra context for the excerpt rendering path",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const olderFile = createRoundFilePath(older.userPrompt, older.responseSequence);

		// A round that shares no words with the query prompt: it can only
		// become a candidate through its index row, which lives in the foreign
		// shard — so it proves the merged shard view was read.
		const neighbor = {
			userPrompt: "zulu yankee xray whiskey victor tango sierra romeo quebec papa oscar november mike lima",
			responseSequence: "neighbour response",
			turnIndex: 1,
			userTimestamp: 15,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const neighborFile = createRoundFilePath(neighbor.userPrompt, neighbor.responseSequence);

		const query = {
			userPrompt:
				"query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking for this script test case",
			responseSequence: "query response",
			turnIndex: 2,
			userTimestamp: 20,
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
		const queryFile = createRoundFilePath(query.userPrompt, query.responseSequence, query.toolCalls);

		fs.writeFileSync(path.join(roundsDir, olderFile), JSON.stringify(older, null, 2));
		fs.writeFileSync(path.join(roundsDir, neighborFile), JSON.stringify(neighbor, null, 2));
		fs.writeFileSync(path.join(roundsDir, queryFile), JSON.stringify(query, null, 2));

		// The query's row lives in one artifact, the other rounds' rows in another.
		writeIndexRows(roundsDir, [{ vector: [1, 0, 0, 0], filePath: `${queryFile}:prompt` }], "host-a");
		writeIndexRows(
			roundsDir,
			[
				{ vector: [1, 0, 0, 0], filePath: `${olderFile}:prompt` },
				{ vector: [1, 0, 0, 0], filePath: `${neighborFile}:prompt` },
			],
			"host-b",
		);

		fs.writeFileSync(
			path.join(sessionsDir, "rounds.jsonl"),
			[
				line({
					type: "message",
					id: "u1",
					message: { role: "user", timestamp: 20, content: [{ type: "text", text: query.userPrompt }] },
				}),
				line({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", name: "get_round_details", arguments: { round: olderFile } },
							{ type: "text", text: query.responseSequence },
						],
					},
				}),
			].join("\n"),
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify(
				{
					per_query: [
						{ query: queryFile, labels: [olderFile], top5: [{ file: olderFile, score: 1 }], first_hit_rank: 1 },
					],
				},
				null,
				2,
			),
		);

		const stdout: string[] = [];
		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"1",
				],
				stdout: { log: (line: string) => stdout.push(line) },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(pool.queries).toHaveLength(1);
		expect(pool.queries[0].query).toBe(queryFile);
		expect(pool.queries[0].candidates.map((candidate: { file: string }) => candidate.file)).toContain(neighborFile);
		expect(stdout.join("\n")).toContain("Corpus shards read: index.host-a.sqlite, index.host-b.sqlite");
	});

	it("treats a corpus without any index shard as an empty corpus, not an error (issue #149)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-a");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(baselineFile, JSON.stringify({ per_query: [] }));

		const stdout: string[] = [];
		const stderr: string[] = [];
		await expect(
			runBuildGoldenPool({
				args: ["--corpus", corpusDir, "--baseline", baselineFile, "--out", outFile, "--worksheet", worksheetFile],
				stdout: { log: (line: string) => stdout.push(line) },
				stderr: { error: (line: string) => stderr.push(line) },
			}),
		).resolves.toBe(0);

		expect(stderr).toEqual([]);
		expect(stdout.join("\n")).toContain("Corpus shards read: none (empty shard set)");
		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(pool.queries).toEqual([]);
	});

	// claim: issue164-SC-2/mode-and-tool_query-survive-the-pool-rebuild/rebuilding-over-an-annotated-pool-keeps-declared-mode-and-tool_query-for-surviving-queries-and-undeclared-queries-stay-undeclared
	it("rebuild over an annotated pool keeps declared mode/tool_query and leaves undeclared queries undeclared (R1.F1)", async () => {
		const root = tmpDir();
		const corpus = setupTwoQueryCorpus(root);
		await rebuildOverDeclaredPool(corpus);

		const pool = JSON.parse(fs.readFileSync(corpus.outFile, "utf-8")) as {
			queries: Array<{ query: string; mode?: string; tool_query?: string }>;
		};
		const entryA = pool.queries.find((entry) => entry.query === corpus.queryAFile);
		const entryB = pool.queries.find((entry) => entry.query === corpus.queryBFile);
		expect(entryA?.mode).toBe("tool");
		expect(entryA?.tool_query).toBe(TOOL_QUERY_A);
		expect(entryB).toBeDefined();
		expect(entryB).not.toHaveProperty("mode");
		expect(entryB).not.toHaveProperty("tool_query");
	});

	// claim: issue164-SC-2/the-worksheet-shows-the-mode-line-for-annotated-queries/the-rendered-worksheet-shows-a-mode-tool_query-line-for-annotated-queries-and-no-mode-line-for-unannotated-ones
	it("rendered worksheet shows the Mode line for annotated queries only (R1.F1)", async () => {
		const root = tmpDir();
		const corpus = setupTwoQueryCorpus(root);
		await rebuildOverDeclaredPool(corpus);

		const worksheet = fs.readFileSync(corpus.worksheetFile, "utf-8");
		expect(worksheet).toContain(`Mode: tool (tool_query: ${TOOL_QUERY_A})`);
		expect(worksheet.match(/Mode:/g) ?? []).toHaveLength(1);
	});

	// claim: golden-165-SC-5/5/slim-replay-with-intentional-correlation
	// claim text: slim-corpus query discovery and replay never require full sessions; strict-earlier timestamp and mode/tool_query validation remain enforced
	// scenario: SC-5 Slim replay with intentional correlation — pool builds against a slim snapshot without a sessions directory
	it("builds the pool against a slim snapshot without any sessions directory (SC-5)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-slim");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });
		// No sessions directory at all: a slim sampled snapshot carries only the
		// selected round files, never full session transcripts.

		const older = {
			userPrompt:
				"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon with enough extra words to make the excerpt test meaningful here today",
			responseSequence: "older response contains extra context for the candidate pool",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const olderFile = createRoundFilePath(older.userPrompt, older.responseSequence);

		// Two correlated queries from the same conversation turn lineage, both
		// parented to the older round. Corpus inclusion is not query eligibility:
		// both stay eligible and are replayed against the shared earlier round.
		const correlated = [
			{
				userPrompt:
					"first correlated golden prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this slim-corpus regression case",
				responseSequence: "correlated response one",
				turnIndex: 1,
				userTimestamp: 20,
				promptEmbedding: [1, 0, 0, 0],
				parentId: olderFile,
			},
			{
				userPrompt:
					"second correlated golden prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this slim-corpus regression case",
				responseSequence: "correlated response two",
				turnIndex: 2,
				userTimestamp: 30,
				promptEmbedding: [0, 1, 0, 0],
				parentId: olderFile,
			},
		] satisfies RoundData[];
		const correlatedFiles = correlated.map((round) => {
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
			return file;
		});
		fs.writeFileSync(path.join(roundsDir, olderFile), JSON.stringify(older, null, 2));

		writeIndexRows(
			roundsDir,
			[olderFile, ...correlatedFiles].map((file) => ({ vector: [1, 0, 0, 0], filePath: `${file}:prompt` })),
			"snapshot",
		);

		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{
						query: correlatedFiles[0],
						labels: [olderFile],
						top5: [{ file: olderFile, score: 1 }],
						first_hit_rank: 1,
					},
					{
						query: correlatedFiles[1],
						labels: [olderFile],
						top5: [{ file: olderFile, score: 1 }],
						first_hit_rank: 1,
					},
				],
			}),
		);

		const stdout: string[] = [];
		const stderr: string[] = [];
		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"2",
				],
				stdout: { log: (value: string) => stdout.push(value) },
				stderr: { error: (value: string) => stderr.push(value) },
			}),
		).resolves.toBe(0);
		expect(stderr).toEqual([]);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; candidates: Array<{ file: string }> }>;
		};
		// Correlated queries are retained — never thinned for independence.
		expect(pool.queries.map((entry) => entry.query).sort()).toEqual([...correlatedFiles].sort());
		for (const entry of pool.queries) {
			// Corpus inclusion is not query eligibility: each query replays against
			// its strictly-earlier parent, and both get the parent as a candidate.
			expect(entry.candidates.map((candidate) => candidate.file)).toContain(olderFile);
		}
	});

	// claim: golden-165-SC-6/6/bm25-lexical-pooling-without-judging-provenance
	// claim text: lexical candidate ranking follows production BM25 (term frequency, document length and inverse document frequency all bear on the ranking), candidate balancing stays intact, and the worksheet reveals no pooling channel provenance
	// scenario: SC-6 BM25 lexical pooling without judging provenance — a frequency/length-sensitive fixture distinguishes BM25 from naive overlap
	it("ranks lexical candidates with production BM25, not naive overlap, and keeps the worksheet provenance-free (SC-6)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-bm25");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		// The prompt must clear the replayable universe's 20-word floor
		// (shouldDropEmbedding), so the discriminating `alpha` token is embedded
		// in a longer replayable prompt.
		const query = {
			userPrompt:
				"golden alpha retrieval query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic ranking",
			responseSequence: "query response",
			turnIndex: 0,
			userTimestamp: 100,
			promptEmbedding: [0, 0, 0, 0, 1, 0, 0, 0],
		} satisfies RoundData;

		// Candidate A: `alpha` repeated 8 times across a long filler — naive
		// overlap counts it once (term present), while BM25 rewards the repeat and
		// the length penalty still leaves A clearly ahead of B. The repeats are
		// space-separated: concatenated, they would form a single token.
		const filler = " fillword".repeat(30);
		const candidateA = {
			userPrompt: `alpha alpha alpha alpha alpha alpha alpha alpha${filler}`,
			responseSequence: "",
			turnIndex: 1,
			userTimestamp: 10,
			promptEmbedding: [0, 0, 1, 0, 0, 0, 0, 0],
		} satisfies RoundData;
		// Candidate B: `alpha` exactly once inside a short round — naive overlap
		// scores both candidates identically (one shared term each).
		const candidateB = {
			userPrompt: "alpha",
			responseSequence: "",
			turnIndex: 2,
			userTimestamp: 20,
			promptEmbedding: [0, 0, 0, 1, 0, 0, 0, 0],
		} satisfies RoundData;
		// Candidate C: shares no term with the query at all.
		const candidateC = {
			userPrompt: "zulu yankee xray whiskey victor tango sierra romeo quebec papa oscar",
			responseSequence: "",
			turnIndex: 3,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 0, 0, 0, 1, 0, 0],
		} satisfies RoundData;

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["query", query],
			["candidateA", candidateA],
			["candidateB", candidateB],
			["candidateC", candidateC],
		] as const) {
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		// One vector row per round, each candidate carrying its OWN embedding:
		// distinct cosines (no ties) keep the cosine channel from deciding the
		// pool order on its own, so the discriminating assertion below tests the
		// lexical channel only. The balanced cap (20) cannot mask the ranking.
		writeIndexRows(
			roundsDir,
			["query", "candidateA", "candidateB", "candidateC"].map((name) => {
				const round =
					name === "query"
						? query
						: name === "candidateA"
							? candidateA
							: name === "candidateB"
								? candidateB
								: candidateC;
				return { vector: round.promptEmbedding, filePath: `${files[name]}:prompt` };
			}),
			"snapshot",
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{
						query: files.query,
						labels: [files.candidateA],
						top5: [{ file: files.candidateA, score: 1 }],
						first_hit_rank: 1,
					},
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"1",
				],
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; candidates: Array<{ file: string }> }>;
		};
		expect(pool.queries).toHaveLength(1);
		const candidateFiles = pool.queries[0].candidates.map((candidate) => candidate.file);
		// Candidate balancing stays intact: every strictly-earlier lexical match
		// survives into the pool (the balanced cap cannot mask the channels).
		expect(candidateFiles).toContain(files.candidateA);
		expect(candidateFiles).toContain(files.candidateB);

		// The discriminating assertion, on the lexical channel itself: with
		// production BM25 the repeated `alpha` in the long round outranks the
		// single `alpha` in the short round; naive overlap scores both identically
		// (one shared term each) and cannot distinguish them. Pool order alone
		// cannot carry this claim — the balanced cap interleaves the cosine
		// channel first — so the channel is exercised directly.
		const poolQuery: PoolQuery = {
			query: files.query,
			prompt: query.userPrompt,
			promptEmbedding: query.promptEmbedding,
			userTimestamp: query.userTimestamp,
			expandedRounds: [],
		};
		const indexEntries: IndexEntry[] = ["query", "candidateA", "candidateB", "candidateC"].map((name) => ({
			filePath: `${files[name]}:prompt`,
			vector:
				name === "query"
					? query.promptEmbedding
					: name === "candidateA"
						? candidateA.promptEmbedding
						: name === "candidateB"
							? candidateB.promptEmbedding
							: candidateC.promptEmbedding,
		}));
		const bm25Index = buildBm25Index(
			["candidateA", "candidateB", "candidateC"].map((name) => {
				const round = name === "candidateA" ? candidateA : name === "candidateB" ? candidateB : candidateC;
				return { fileName: files[name], text: roundTextForBm25(round) };
			}),
		);
		const lexicalWithBm25 = poolCandidates(poolQuery, { index: indexEntries, rounds, bm25: bm25Index, seed: 1 });
		const lexicalNaive = poolCandidates(poolQuery, { index: indexEntries, rounds, seed: 1 });
		// BM25 ranking: the repeated-`alpha` candidate outranks the single-`alpha`
		// candidate. Under naive overlap both score 1 (one shared term each), so
		// the lexical order is decided only by the file-name tie-break — and the
		// two rankings must differ: identical orders would prove the fixture does
		// not discriminate at all, and an overlap regression that reproduces the
		// BM25 order by luck would still be caught by the inequality below.
		expect(lexicalWithBm25.indexOf(files.candidateA)).toBeLessThan(lexicalWithBm25.indexOf(files.candidateB));
		expect(lexicalNaive.indexOf(files.candidateA)).not.toBe(lexicalWithBm25.indexOf(files.candidateA));

		// Provenance stays out of the human worksheet's query sections: no channel
		// or ranking metadata, only the checkbox list with excerpts. The stratum
		// summary is the SC-7/SC-8 report surface — it names strata (whose own
		// vocabulary contains "lexical") and reports counts, not pooling channels.
		const worksheet = fs.readFileSync(worksheetFile, "utf-8");
		const querySections = worksheet.slice(worksheet.indexOf("## 1."));
		for (const provenance of ["channel", "cosine", "lexical", "score", "pooling", "ranked", "sorted"]) {
			expect(querySections.toLowerCase()).not.toContain(provenance);
		}
	});

	// claim: fix-strata-tags/7/tool-stratum-earned-by-retrieval-mode
	// claim text: a round is tagged tool only when the baseline retrieval mode was tool; tool-call presence alone never forces the tag
	// scenario: fix/strata-tags Unit 1 — tool-call rounds retrieved under similarity mode must NOT be tagged tool, and a tool-mode baseline hit must be
	it("tags tool only for a tool-mode baseline hit, never for mere tool-call presence (fix/strata-tags Unit 1)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-tool-stratum");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		const filler =
			" with enough words to stay replayable through the corpus word floor and produce a stable pool build";
		// Older corpus round both queries replay against.
		const older = {
			userPrompt: `the older context round carries the retrieval target${filler}`,
			responseSequence: "older response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		// Tool-call round retrieved under similarity mode in the baseline: mere
		// tool-call presence must NOT earn the tool stratum.
		const toolCallQuery = {
			userPrompt: `a query that made tool calls but was retrieved under similarity mode${filler}`,
			responseSequence: "tool call query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1, 0, 0],
			toolCallCount: 1,
			toolCallNames: ["get_round_details"],
			toolCalls: [
				{
					index: 0,
					name: "get_round_details",
					arguments: JSON.stringify({ round: "older.json" }),
					result_summary: "",
				},
			],
		} satisfies RoundData;
		// Plain query the baseline hit under tool mode: this one earns the tag.
		const toolModeQuery = {
			userPrompt: `a plain query the baseline hit under tool retrieval mode${filler}`,
			responseSequence: "tool mode query response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 1, 0],
		} satisfies RoundData;

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["older", older],
			["toolCallQuery", toolCallQuery],
			["toolModeQuery", toolModeQuery],
		] as const) {
			const file = createRoundFilePath(
				round.userPrompt,
				round.responseSequence,
				"toolCalls" in round ? round.toolCalls : undefined,
			);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		writeIndexRows(
			roundsDir,
			[...rounds.entries()].map(([file, round]) => ({ vector: round.promptEmbedding!, filePath: `${file}:prompt` })),
			"snapshot",
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{
						query: files.toolCallQuery,
						labels: [files.older],
						top5: [{ file: files.older, score: 1 }],
						first_hit_rank: 1,
						mode: "similarity",
					},
					{
						query: files.toolModeQuery,
						labels: [files.older],
						top5: [{ file: files.older, score: 1 }],
						first_hit_rank: 1,
						mode: "tool",
					},
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"10",
				],
				stdout: { log: () => {} },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; stratum?: string }>;
			strata: Array<{ stratum: string; actual: number }>;
		};
		const stratumByQuery = new Map(pool.queries.map((entry) => [entry.query, entry.stratum]));
		// Tool-call presence alone never forces the tag: similarity-mode retrieval
		// leaves the round non-tool (Unit 2 owns where it lands).
		expect(stratumByQuery.get(files.toolCallQuery)).not.toBe("tool");
		// A tool-mode baseline hit earns the tool stratum.
		expect(stratumByQuery.get(files.toolModeQuery)).toBe("tool");
		// The honest stratum report reflects the tool-mode hit only.
		const toolStratum = pool.strata.find((entry) => entry.stratum === "tool")!;
		expect(toolStratum.actual).toBe(1);
	});

	// claim: golden-165-SC-7/7/deliberate-hybrid-eligibility
	// claim text: hybrid-lexical queries require cosine first_hit_rank null or greater than five AND a rare lexical anchor present in an earlier round; the query-type tags drive selection, not weak cosine alone
	// scenario: SC-7 Deliberate hybrid eligibility — the anchor must occur in an earlier round, and weak cosine alone never earns the stratum
	it("stratifies deliberately: weak cosine without a rare earlier anchor cannot enter hybrid-lexical (SC-7)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-strata");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		// Anchor round: carries the quoted identifier, and is EARLIER than the
		// hybrid candidate — the anchor occurrence must live in an earlier round.
		const anchor = {
			userPrompt:
				"the deployment script references zephyr identifier with enough filler words to stay replayable through the corpus word floor and nothing more",
			responseSequence: "anchor round response text",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		// Hybrid query: weak cosine (first_hit_rank null) plus the rare anchor
		// token quoted in the prompt.
		const hybridQuery = {
			userPrompt:
				'please check why "zephyr" failed during the deploy with enough words to replay retrieval against earlier rounds and produce a stable pool build',
			responseSequence: "hybrid query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1, 0, 0],
		} satisfies RoundData;
		// Weak-cosine-only query: rank null but NO rare anchor anywhere.
		const weakCosineOnly = {
			userPrompt:
				"where is the release pipeline config stored with enough words to replay retrieval against earlier rounds and produce a stable pool build",
			responseSequence: "weak cosine only response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 1, 0],
		} satisfies RoundData;
		// Control query: first_hit_rank 1 (strong cosine) plus the anchor — the
		// stratum still requires the weak-cosine gate.
		const controlWithAnchor = {
			userPrompt:
				'what does the "zephyr" script do with enough words to replay retrieval against earlier rounds and produce a stable pool build today',
			responseSequence: "control with anchor response",
			turnIndex: 3,
			userTimestamp: 40,
			promptEmbedding: [0, 0, 0, 1],
		} satisfies RoundData;

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["anchor", anchor],
			["hybridQuery", hybridQuery],
			["weakCosineOnly", weakCosineOnly],
			["controlWithAnchor", controlWithAnchor],
		] as const) {
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		writeIndexRows(
			roundsDir,
			["anchor", "hybridQuery", "weakCosineOnly", "controlWithAnchor"].map((name) => ({
				vector: rounds.get(files[name])!.promptEmbedding!,
				filePath: `${files[name]}:prompt`,
			})),
			"snapshot",
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{
						query: files.hybridQuery,
						labels: [files.anchor],
						top5: [],
						first_hit_rank: null,
					},
					{
						query: files.weakCosineOnly,
						labels: [],
						top5: [],
						first_hit_rank: null,
					},
					{
						query: files.controlWithAnchor,
						labels: [files.anchor],
						top5: [{ file: files.anchor, score: 1 }],
						first_hit_rank: 1,
					},
				],
			}),
		);

		const stdout: string[] = [];
		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"3",
				],
				stdout: { log: (value: string) => stdout.push(value) },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; stratum?: string }>;
		};
		const stratumByQuery = new Map(pool.queries.map((entry) => [entry.query, entry.stratum]));
		// The hybrid-eligible query earns the deliberate stratum: weak cosine
		// (null rank) plus a rare anchor present in an earlier round.
		expect(stratumByQuery.get(files.hybridQuery)).toBe("hybrid-lexical");
		// Weak cosine ALONE cannot earn the stratum: no rare anchor anywhere.
		expect(stratumByQuery.get(files.weakCosineOnly)).not.toBe("hybrid-lexical");
		// The weak-cosine gate: strong cosine (rank 1) with the anchor stays out.
		expect(stratumByQuery.get(files.controlWithAnchor)).not.toBe("hybrid-lexical");

		// The falsifier input directly: a weak-cosine query whose rare anchor has
		// NO earlier-round occurrence cannot enter the stratum.
		const earlierTexts = new Map<string, string>();
		for (const [name, round] of [
			["anchor", anchor],
			["weakCosineOnly", weakCosineOnly],
			["controlWithAnchor", controlWithAnchor],
		] as const) {
			earlierTexts.set(files[name], roundTextForBm25(round));
		}
		// R2.F1: per-doc term sets over the same earlier texts (the query round
		// is not part of the earlier-round corpus); the anchor phrase occurs in
		// one document — at or below the rarity cap.
		const docTerms = new Map<string, ReadonlySet<string>>();
		for (const [file, text] of earlierTexts) {
			docTerms.set(file, new Set(tokenize(text)));
		}
		// Weak cosine gate itself (SC-7): rank null or > 5.
		expect(hasWeakCosineForHybrid(null)).toBe(true);
		expect(hasWeakCosineForHybrid(1)).toBe(false);
		expect(hasWeakCosineForHybrid(7)).toBe(true);
		// The rare anchor must occur in an EARLIER round: with an earlier-round
		// corpus that carries no occurrence of the token, the stratum is refused.
		const anchorlessTexts = new Map<string, string>();
		const anchorlessDocTerms = new Map<string, ReadonlySet<string>>();
		for (const [file, text] of earlierTexts) {
			if (!new Set(tokenize(text)).has("zephyr")) {
				anchorlessTexts.set(file, text);
				anchorlessDocTerms.set(file, new Set(tokenize(text)));
			}
		}
		expect(anchorlessTexts.size).toBeGreaterThan(0);
		expect(findRareLexicalAnchor(hybridQuery.userPrompt, anchorlessTexts, anchorlessDocTerms)).toBeNull();
		// With the earlier occurrence present, the anchor is found.
		expect(findRareLexicalAnchor(hybridQuery.userPrompt, earlierTexts, docTerms)).not.toBeNull();
	});

	// claim: fix-strata-tags/7/three-way-stratum-classification-end-to-end
	// claim text: similarity = no causal tool signal AND no rare lexical anchor; text-match is reserved for BM25-anchorable queries (anchor without the hybrid conditions); the classification survives the real builder pipeline
	// scenario: fix/strata-tags Unit 2 — the three-way classification through the real builder (BM25 rebuild → per-query earlier texts → stratify)
	it("classifies similarity vs text-match vs hybrid end-to-end through the builder (fix/strata-tags Unit 2)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-unit2");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		const filler =
			" with enough words to stay replayable through the corpus word floor and produce a stable pool build";
		// Anchor round: carries the rare quoted identifier, earlier than the
		// anchor query.
		const anchorRound = {
			userPrompt: `the "Zephyr" protocol was discussed here earlier${filler}`,
			responseSequence: "anchor round response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		// Anchor query: carries the anchor but strong cosine (first_hit_rank 1) —
		// the hybrid weak-cosine gate refuses, the anchor keeps it anchorable.
		const anchorQuery = {
			userPrompt: `what does the "Zephyr" protocol do today${filler}`,
			responseSequence: "anchor query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1, 0, 0],
		} satisfies RoundData;
		// Plain query: no anchor, no tool calls — the real similarity stratum.
		const plainQuery = {
			userPrompt: `what is the release pipeline status today${filler}`,
			responseSequence: "plain query response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 1, 0],
		} satisfies RoundData;
		// Causal-tool query: no recorded baseline mode and a tool call whose
		// indexed text references the prompt's anchor.
		const causalQuery = {
			userPrompt: `what happened to the "Yarrow" directive during the deploy${filler}`,
			responseSequence: "causal tool query response",
			turnIndex: 3,
			userTimestamp: 40,
			promptEmbedding: [0, 0, 0, 1],
			toolCallCount: 1,
			toolCalls: [
				{
					index: 0,
					name: "read",
					arguments: JSON.stringify({ path: "notes/yarrow-directive.md" }),
					result_summary: "",
				},
			],
		} satisfies RoundData;
		// Unrelated-tool query: no recorded mode, tool calls referencing no
		// query anchor — not tool; the prompt carries no anchor either, so it
		// lands in the similarity stratum.
		const unrelatedQuery = {
			userPrompt: `what is the release pipeline status after the upgrade${filler}`,
			responseSequence: "unrelated tool query response",
			turnIndex: 4,
			userTimestamp: 50,
			promptEmbedding: [1, 1, 0, 0],
			toolCallCount: 1,
			toolCalls: [
				{
					index: 0,
					name: "read",
					arguments: JSON.stringify({ path: "lib/eval-golden.ts" }),
					result_summary: "",
				},
			],
		} satisfies RoundData;

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["anchorRound", anchorRound],
			["anchorQuery", anchorQuery],
			["plainQuery", plainQuery],
			["causalQuery", causalQuery],
			["unrelatedQuery", unrelatedQuery],
		] as const) {
			const file = createRoundFilePath(
				round.userPrompt,
				round.responseSequence,
				"toolCalls" in round ? round.toolCalls : undefined,
			);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		writeIndexRows(
			roundsDir,
			[...rounds.entries()].map(([file, round]) => ({ vector: round.promptEmbedding!, filePath: `${file}:prompt` })),
			"snapshot",
		);
		// No entry carries a recorded mode: the causal-tool fallback and the
		// lexical classification both key on the absent-mode contract.
		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{ query: files.anchorQuery, labels: [files.anchorRound], top5: [], first_hit_rank: 1 },
					{ query: files.plainQuery, labels: [], top5: [], first_hit_rank: null },
					{ query: files.causalQuery, labels: [], top5: [], first_hit_rank: null },
					{ query: files.unrelatedQuery, labels: [], top5: [], first_hit_rank: null },
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"10",
				],
				stdout: { log: () => {} },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; stratum?: string }>;
			strata: Array<{ stratum: string; actual: number }>;
		};
		const stratumByQuery = new Map(pool.queries.map((entry) => [entry.query, entry.stratum]));
		// Anchor without the hybrid conditions ⇒ text-match (BM25-anchorable).
		expect(stratumByQuery.get(files.anchorQuery)).toBe("text-match");
		// No anchor, no tool signal ⇒ the real similarity stratum.
		expect(stratumByQuery.get(files.plainQuery)).toBe("similarity");
		// Causal-tool fallback with no recorded mode: the tool call references
		// the prompt's anchor (whole-word match on the anchor token) ⇒ tool.
		expect(stratumByQuery.get(files.causalQuery)).toBe("tool");
		// Tool calls unrelated to the prompt ⇒ not tool; no anchor ⇒ similarity.
		expect(stratumByQuery.get(files.unrelatedQuery)).toBe("similarity");
		// The honest stratum report reflects the one causal tool hit only.
		const toolStratum = pool.strata.find((entry) => entry.stratum === "tool")!;
		expect(toolStratum.actual).toBe(1);
		// The similarity band now fills with plain queries — the stratum is no
		// longer a reporting default that nothing can reach.
		const similarityStratum = pool.strata.find((entry) => entry.stratum === "similarity")!;
		expect(similarityStratum.actual).toBe(2);
	});

	// claim: golden-165-SC-7/7/anchor-kind-presence/rarity-cap
	// claim text: an anchor whose full normalized term set occurs verbatim in a
	//   round strictly earlier than the query is matched even when its
	//   individual subtokens are corpus-common; an anchor whose whole phrase
	//   occurs in more than RARE_ANCHOR_MAX_DOC_FREQ documents is rejected.
	// scenario: R2.F1 end-to-end — a path anchor with corpus-common subtokens
	//   fills the hybrid-lexical stratum through the real builder pipeline
	it("fills hybrid-lexical end-to-end for a path anchor with a corpus-common subtoken (R2.F1)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-r2f1");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		// Realistic frequencies (R2.F1): the anchor is the multi-token path
		// `lib/eval-golden.ts` (terms lib, eval, golden, ts), which occurs
		// verbatim in the anchor round (earlier than the query) and nowhere
		// else — phrase df 1 ≤ cap. The filler rounds below make the subtoken
		// `lib` corpus-common (7 documents, over the cap of 3) WITHOUT ever
		// assembling the anchor phrase, so the anchor survives the rarity cap at
		// realistic frequencies. Under the former per-term cap the query's `lib`
		// (df > 3) re-rejected the anchor and this query stayed text-match. (A
		// multi-token anchor with one corpus-common subtoken is the discriminating
		// shape: phrase-df ≤ min subtoken-df, so only one subtoken can exceed
		// the cap while the phrase stays rare.) The unit fixture pins the same
		// policy in isolation; this fixture pins it through the real builder
		// pipeline (BM25 rebuild → per-doc term sets → stratify).
		const filler =
			" with enough words to stay replayable through the corpus word floor and produce a stable pool build and more filler text to be safe";
		const anchor = {
			userPrompt: `the fix landed in lib/eval-golden.ts last night${filler}`,
			responseSequence: "anchor round response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const hybridQuery = {
			userPrompt: `what changed in lib/eval-golden.ts compared to yesterday${filler}`,
			responseSequence: "hybrid query response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1, 0, 0],
		} satisfies RoundData;
		const weakCosineOnly = {
			userPrompt: `where is the release pipeline config stored${filler}`,
			responseSequence: "weak cosine only response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 1, 0],
		} satisfies RoundData;
		const controlWithAnchor = {
			userPrompt: `what does the script in lib/eval-golden.ts do${filler}`,
			responseSequence: "control with anchor response",
			turnIndex: 3,
			userTimestamp: 40,
			promptEmbedding: [0, 0, 0, 1],
		} satisfies RoundData;
		// Seven filler rounds carry the subtoken `lib` (corpus-common: df 8 > cap
		// of 3) without carrying the anchor phrase `lib/eval-golden.ts`.
		const fillerRounds = [0, 1, 2, 3, 4, 5, 6].map((roundIndex) => ({
			userPrompt: `aaa filler round ${roundIndex} the lib config stays stable${filler}`,
			responseSequence: "filler round response",
			turnIndex: 100 + roundIndex,
			userTimestamp: 1000 + roundIndex * 10,
			promptEmbedding: [0, 0, 0, 1],
		}));

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["anchor", anchor],
			["hybridQuery", hybridQuery],
			["weakCosineOnly", weakCosineOnly],
			["controlWithAnchor", controlWithAnchor],
			...fillerRounds.map((round, index) => [`filler${index}`, round] as const),
		] as const) {
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		writeIndexRows(
			roundsDir,
			[...rounds.entries()].map(([file, round]) => ({ vector: round.promptEmbedding!, filePath: `${file}:prompt` })),
			"snapshot",
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{ query: files.hybridQuery, labels: [], top5: [], first_hit_rank: null },
					{ query: files.weakCosineOnly, labels: [], top5: [], first_hit_rank: null },
					{
						query: files.controlWithAnchor,
						labels: [files.anchor],
						top5: [{ file: files.anchor, score: 1 }],
						first_hit_rank: 1,
					},
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"3",
				],
				stdout: { log: () => {} },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; stratum?: string }>;
		};
		const stratumByQuery = new Map(pool.queries.map((entry) => [entry.query, entry.stratum]));
		// The discriminating assertion: the path anchor with a corpus-common
		// subtoken fills hybrid-lexical end-to-end. Under the former per-term
		// cap the subtoken `lib` (corpus-common, df > 3) re-rejected the anchor
		// and this query would have stayed text-match.
		expect(stratumByQuery.get(files.hybridQuery)).toBe("hybrid-lexical");
		// Weak cosine alone still cannot earn the stratum: no rare anchor.
		expect(stratumByQuery.get(files.weakCosineOnly)).not.toBe("hybrid-lexical");
		// The weak-cosine gate still holds: strong cosine (rank 1) with the
		// anchor stays out.
		expect(stratumByQuery.get(files.controlWithAnchor)).not.toBe("hybrid-lexical");
	});

	// claim: golden-165-SC-7/7/stratum-directed-selection
	// claim text: pool selection is stratum-directed — each stratum fills up to its SC-7 band, text-match candidates are tagged, and the selected counts are reported against the bands
	// scenario: SC-7 stratum-directed selection end-to-end — the default build composes the worksheet per stratum and reports selected vs target
	it("composes the worksheet per stratum and reports selected vs target (R1.F5)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-f5");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		const filler =
			" with enough words to stay replayable through the corpus word floor and produce a stable pool build";
		// Three plain similarity queries (no anchors, no tool calls) — the
		// text-match remainder.
		const similarityPrompts = [
			`aaa plain similarity query one about retrieval behaviour${filler}`,
			`bbb plain similarity query two about retrieval behaviour${filler}`,
			`ccc plain similarity query three about retrieval behaviour${filler}`,
		];
		// One hybrid-lexical query: weak cosine + rare anchor in an earlier round.
		const hybridQuery = {
			userPrompt: `ddd please investigate the "Quux" component after the deploy${filler}`,
			responseSequence: "hybrid query response",
			turnIndex: 3,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 0, 1],
		} satisfies RoundData;
		// Earlier anchor carrier for the hybrid query.
		const anchorCarrier = {
			userPrompt: `the "Quux" configuration was discussed here earlier${filler}`,
			responseSequence: "anchor carrier response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["anchorCarrier", anchorCarrier],
			["hybridQuery", hybridQuery],
		] as const) {
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		// The three similarity queries as plain rounds (no anchors).
		const similarityFiles = similarityPrompts.map((prompt, index) => {
			const round = {
				userPrompt: prompt,
				responseSequence: `similarity response ${index}`,
				turnIndex: 10 + index,
				userTimestamp: 40 + index,
				promptEmbedding: [1, 1, 0, 0],
			} satisfies RoundData;
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			files[`similarity${index}`] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
			return file;
		});
		writeIndexRows(
			roundsDir,
			[...rounds.entries()].map(([file, round]) => ({ vector: round.promptEmbedding!, filePath: `${file}:prompt` })),
			"snapshot",
		);

		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					...similarityFiles.map((file) => ({ query: file, labels: [], top5: [], first_hit_rank: null })),
					{ query: files.hybridQuery, labels: [files.anchorCarrier], top5: [], first_hit_rank: null },
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"10",
				],
				stdout: { log: () => {} },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; stratum?: string }>;
			selected_strata?: Array<{ stratum: string; selected: number; shortfall: boolean }>;
		};
		// fix/strata-tags Unit 2: the three plain queries carry no lexical
		// anchor at all — they are not BM25-anchorable and land in the real
		// similarity stratum, not the text-match remainder.
		const similarityQueries = pool.queries.filter((entry) => entry.stratum === "similarity");
		expect(similarityQueries).toHaveLength(3);
		// The hybrid query earns hybrid-lexical.
		expect(pool.queries.filter((entry) => entry.stratum === "hybrid-lexical")).toHaveLength(1);
		// selected_strata reports selected vs target with honest shortfall flags.
		expect(pool.selected_strata).toBeDefined();
		const byStratum = new Map(pool.selected_strata!.map((entry) => [entry.stratum, entry]));
		expect(byStratum.get("similarity")!.selected).toBe(3);
		expect(byStratum.get("hybrid-lexical")!.selected).toBe(1);
		expect(byStratum.get("hybrid-lexical")!.shortfall).toBe(true); // 1 < band min 25
		expect(byStratum.get("tool")!.selected).toBe(0);
		// The worksheet carries the selected-strata summary.
		const worksheet = fs.readFileSync(worksheetFile, "utf-8");
		expect(worksheet).toContain("Selected strata summary:");
		expect(worksheet).toMatch(/hybrid-lexical: 25–40 target, 1 selected \(shortfall — not padded\)/);
	});

	// R1.F3: the anchor presence check is per query — rounds strictly earlier
	// than the candidate only. A global search set would admit anchors sitting
	// in later rounds (unreachable under strict-earlier retrieval) or reject
	// anchors in earlier baseline-query rounds (A-1: timestamp-only policy).
	it("filters anchor presence per query: later-round anchors are rejected, earlier baseline-query anchors are admitted (R1.F3)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-f3");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		// Disjoint round vocabularies keep the BM25-derived corpus rare at the
		// phrase level (R2.F1): the anchor phrase "Ztar" occurs in exactly 2
		// documents (the baseline query round and the control query), at or
		// below the rarity cap (RARE_ANCHOR_MAX_DOC_FREQ = 3). The later carrier
		// and the later-anchor-only candidate use distinct tokens so they do
		// not push "ztar" over the cap.
		const filler =
			" with enough words to stay replayable through the corpus word floor and produce a stable pool build";
		// Candidate query (t=20): the anchor token "Bravo" exists ONLY in a round
		// at t=30 — later than the candidate. Under strict-earlier filtering the
		// anchor is unreachable, so the query must NOT enter the hybrid-lexical
		// stratum. The 'aaa' prefix keeps its content-hash file name
		// lexicographically first so the count-2 selection includes it.
		const laterAnchorOnly = {
			userPrompt: `aaa please investigate the "Bravo" component after the deploy${filler}`,
			responseSequence: "later anchor only response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		// Baseline-query round at t=10 carrying the anchor token "Ztar". A-1:
		// query rounds may carry the anchor when they are earlier than the
		// candidate — the filter keys on timestamp order only.
		const earlierBaselineQuery = {
			userPrompt: `the "Ztar" configuration was discussed here earlier${filler}`,
			responseSequence: "earlier baseline query response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [0, 1, 0, 0],
		} satisfies RoundData;
		// Anchor carrier at t=30 — strictly later than both queries; this is the
		// only place "Bravo" appears, and it is later than laterAnchorOnly.
		const laterCarrier = {
			userPrompt: `the "Bravo" token appears in this later round${filler}`,
			responseSequence: "later carrier response",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [0, 0, 1, 0],
		} satisfies RoundData;
		// Control at t=40: weak cosine (null rank) plus the anchor in an EARLIER
		// baseline-query round — the A-1 admission case.
		const controlQuery = {
			userPrompt: `what does the "Ztar" component handle${filler}`,
			responseSequence: "control query response",
			turnIndex: 3,
			userTimestamp: 40,
			promptEmbedding: [0, 0, 0, 1],
		} satisfies RoundData;

		const files: Record<string, string> = {};
		const rounds = new Map<string, RoundData>();
		for (const [name, round] of [
			["earlierBaselineQuery", earlierBaselineQuery],
			["laterAnchorOnly", laterAnchorOnly],
			["laterCarrier", laterCarrier],
			["controlQuery", controlQuery],
		] as const) {
			const file = createRoundFilePath(round.userPrompt, round.responseSequence);
			files[name] = file;
			rounds.set(file, round);
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		writeIndexRows(
			roundsDir,
			[...rounds.entries()].map(([file, round]) => ({ vector: round.promptEmbedding!, filePath: `${file}:prompt` })),
			"snapshot",
		);

		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{
						query: files.laterAnchorOnly,
						labels: [],
						top5: [],
						first_hit_rank: null,
					},
					{
						query: files.controlQuery,
						labels: [files.earlierBaselineQuery],
						top5: [],
						first_hit_rank: null,
					},
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"3",
				],
				stdout: { log: () => {} },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: Array<{ query: string; stratum?: string }>;
		};
		const stratumByQuery = new Map(pool.queries.map((entry) => [entry.query, entry.stratum]));
		// Both baseline queries are selected (count=3 covers the 2-query
		// universe — only baseline queries are replayable golden queries).
		expect(pool.queries.map((entry) => entry.query).sort()).toEqual(
			[files.laterAnchorOnly, files.controlQuery].sort(),
		);
		// Counter-case: the anchor exists only in a round LATER than the
		// candidate — unreachable under strict-earlier filtering. The query
		// must not enter hybrid-lexical (a global search set would admit it).
		expect(stratumByQuery.get(files.laterAnchorOnly)).not.toBe("hybrid-lexical");
		// A-1: the anchor lives in an EARLIER baseline-query round (t=10 < t=20).
		// Timestamp-only policy: query rounds may carry the anchor — and it is
		// the ONLY hybrid-lexical member, so the per-query filter kept the
		// later-anchor counter-case out.
		expect(pool.queries.filter((entry) => entry.stratum === "hybrid-lexical").map((entry) => entry.query)).toEqual([
			files.controlQuery,
		]);
	});

	// claim: golden-165-SC-7/7/stratum-directed-selection/extend-bounded-first
	// claim text: freed selection capacity extends bounded strata toward their
	//   band maxima before the unbounded text-match stratum absorbs the remainder.
	// scenario: R2.F2 — freed selection capacity extends the bounded strata
	// (hybrid-lexical, tool, similarity) toward their band maxima before the
	// unbounded text-match stratum takes the remainder.
	describe("selectGoldenQueries extend order (R2.F2)", () => {
		it("extends bounded strata before the text-match remainder", () => {
			// Review probe fixture (R2.F2): pools similarity=500, hybrid-lexical=30,
			// tool=20, text-match=400 with count=300. Min-fill sums 120 (hybrid 25,
			// tool 15, text-match 0, similarity 80); similarity extends +40 to its
			// band max (120); text-match takes the remaining 130.
			const candidates: GoldenQueryCandidate[] = [
				...Array.from({ length: 500 }, (_, i) => candidate(`sim-${i}`, "similarity")),
				...Array.from({ length: 30 }, (_, i) => candidate(`hyb-${i}`, "hybrid-lexical")),
				...Array.from({ length: 20 }, (_, i) => candidate(`tool-${i}`, "tool")),
				...Array.from({ length: 400 }, (_, i) => candidate(`text-${i}`, "text-match")),
			];
			const chosen = selectGoldenQueries(candidates, { seed: 1, count: 300 });
			const byStratum = new Map<string, number>();
			for (const c of chosen)
				byStratum.set(c.stratum ?? "similarity", (byStratum.get(c.stratum ?? "similarity") ?? 0) + 1);
			expect(byStratum.get("hybrid-lexical")).toBe(30);
			expect(byStratum.get("tool")).toBe(20);
			expect(byStratum.get("similarity")).toBe(120);
			expect(byStratum.get("text-match")).toBe(130);
			expect(chosen).toHaveLength(300);
		});
	});

	// claim: golden-165-SC-8/8/honest-stratum-shortfall
	// claim text: when fewer eligible queries exist than a stratum target, the stratum is not padded and its actual count and shortfall are reported
	// scenario: SC-8 Honest stratum shortfall — the corpus cannot fill the stratum targets, so the report shows true N and shortfalls
	it("reports honest stratum shortfalls instead of padding (SC-8)", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot-shortfall");
		const roundsDir = path.join(corpusDir, "rounds");
		const baselineFile = path.join(root, "baseline-weak.json");
		const outFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		fs.mkdirSync(roundsDir, { recursive: true });

		// One replayable control query only: every stratum is below its target.
		const query = {
			userPrompt:
				"first shortfall golden query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this regression case",
			responseSequence: "shortfall query response",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const earlier = {
			userPrompt:
				"earlier shortfall corpus round has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this regression case",
			responseSequence: "earlier shortfall response",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0, 1, 0, 0],
		} satisfies RoundData;

		const queryFile = createRoundFilePath(query.userPrompt, query.responseSequence);
		const earlierFile = createRoundFilePath(earlier.userPrompt, earlier.responseSequence);
		fs.writeFileSync(path.join(roundsDir, queryFile), JSON.stringify(query, null, 2));
		fs.writeFileSync(path.join(roundsDir, earlierFile), JSON.stringify(earlier, null, 2));
		writeIndexRows(
			roundsDir,
			[queryFile, earlierFile].map((file) => ({ vector: [1, 0, 0, 0], filePath: `${file}:prompt` })),
			"snapshot",
		);
		fs.writeFileSync(
			baselineFile,
			JSON.stringify({
				per_query: [
					{ query: queryFile, labels: [earlierFile], top5: [{ file: earlierFile, score: 1 }], first_hit_rank: 1 },
				],
			}),
		);

		await expect(
			runBuildGoldenPool({
				args: [
					"--corpus",
					corpusDir,
					"--baseline",
					baselineFile,
					"--out",
					outFile,
					"--worksheet",
					worksheetFile,
					"--count",
					"1",
				],
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			queries: unknown[];
			strata: Array<{ stratum: string; target: { min: number; max: number }; actual: number; shortfall: boolean }>;
		};
		const byStratum = new Map(pool.strata.map((entry) => [entry.stratum, entry]));
		expect(pool.queries).toHaveLength(1);
		// Never padded: every stratum reports its true count against its target
		// band and flags the shortfall when actual < min.
		expect(byStratum.get("hybrid-lexical")?.actual).toBe(0);
		expect(byStratum.get("tool")?.actual).toBe(0);
		expect(byStratum.get("hybrid-lexical")?.shortfall).toBe(true);
		expect(byStratum.get("tool")?.shortfall).toBe(true);
		for (const entry of pool.strata) {
			expect(entry.actual).toBeLessThanOrEqual(entry.target.max);
			if (entry.actual < entry.target.min) expect(entry.shortfall).toBe(true);
		}
		expect(byStratum.get("similarity")?.target).toEqual({ min: 80, max: 120 });

		const worksheet = fs.readFileSync(worksheetFile, "utf-8");
		expect(worksheet).toContain("Stratum summary:");
		expect(worksheet).toContain("shortfall — not padded");
	});
});
