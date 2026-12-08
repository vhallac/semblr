/**
 * Tests for issue #164 — golden eval mode plumbing:
 * - SC-2: mode and tool_query survive the round-trip (pool → worksheet → ingest → eval)
 * - EXT-2: legacy artifact without mode defaults to similarity
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRoundFilePath } from "../lib/hash.ts";
import type { RoundData } from "../lib/round-data.ts";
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

function encodeEntry(vector: number[], filePath: string): string {
	return `${Buffer.from(JSON.stringify(vector)).toString("base64url")},${filePath}`;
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

		fs.writeFileSync(
			path.join(roundsDir, "index.csv"),
			`${[
				encodeEntry([1, 0], `${olderFile}:prompt`),
				encodeEntry([1, 0], `${queryFile}:prompt`),
			].join("\n")}\n`,
		);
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
});