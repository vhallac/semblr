import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBuildGoldenPool } from "../scripts/build-golden-pool.ts";
import { createRoundFilePath } from "./hash.ts";
import type { RoundData } from "./round-data.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "golden-pool-degraded-test-"));
	dirs.push(dir);
	return dir;
}

function line(value: unknown): string {
	return JSON.stringify(value);
}

const TEST_EMBEDDING_MODEL = "test-model";
const TEST_HOST = "test-host";

// claim: bm25-review-round2-SC-6/PR177:R2.F6/store-build-failure-degrades-visibly
// claim text: an injected BM25 store-build failure produces a stderr warning and an
// explicit degraded status (`bm25_status: "degraded-naive-overlap"`) in the written
// pool file and a DEGRADED status line in the rendered worksheet, while the build
// still succeeds via the intended scoped naive token-overlap fallback.
describe("golden-pool degraded mode (issue #177 R2.F6)", () => {
	it("emits a warning and an explicit degraded status on injected store-build failure", async () => {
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
			responseSequence: "older response contains extra context for the candidate pool",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const olderFile = createRoundFilePath(older.userPrompt, older.responseSequence);

		const query = {
			userPrompt:
				"degraded golden query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this regression case",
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

		for (const [file, round] of [
			[olderFile, older],
			[queryFile, query],
		] as const) {
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}

		// The corpus artifact rows (issue #158: build-golden-pool reads
		// loadIndexSqliteMerged); these are written with the real fs before the
		// failing fsImpl is injected for the run itself.
		const { appendIndexRowsToSqlite } = await import("./index-sqlite-write.ts");
		appendIndexRowsToSqlite(
			roundsDir,
			[olderFile, queryFile].map((file) => ({
				vector: [1, 0, 0, 0],
				filePath: `${file}:prompt`,
				model: TEST_EMBEDDING_MODEL,
			})),
			{ hostname: TEST_HOST },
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

		// Injected failure: the temp store directory cannot be created, so the
		// store build throws and the builder must degrade visibly.
		const fsImpl = new Proxy(fs, {
			get(target, prop, receiver) {
				if (prop === "mkdtempSync") {
					return () => {
						throw new Error("injected store-build failure");
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		}) as typeof fs;

		const errors: string[] = [];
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
				stdout: { log: () => {} },
				stderr: { error: (message: string) => errors.push(message) },
				fsImpl,
			}),
		).resolves.toBe(0);

		// The warning is emitted (the unchanged silent catch would leave this empty).
		expect(errors.some((message) => message.includes("Warning: BM25 store build failed"))).toBe(true);
		expect(errors.some((message) => message.includes("degrade to naive token-overlap"))).toBe(true);

		// The pool file carries the explicit degraded status.
		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as {
			bm25_status?: string;
			queries: Array<{ candidates: Array<{ file: string }> }>;
		};
		expect(pool.bm25_status).toBe("degraded-naive-overlap");
		// The degraded build still produced candidates via the naive fallback.
		expect(pool.queries[0]?.candidates.length ?? 0).toBeGreaterThan(0);

		// The worksheet states the degraded channel explicitly.
		const worksheet = fs.readFileSync(worksheetFile, "utf-8");
		expect(worksheet).toContain("BM25 lexical channel: DEGRADED");
		expect(worksheet).toContain("naive token-overlap fallback");
	});

	it("records the active status when the store builds normally", async () => {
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
			responseSequence: "older response contains extra context for the candidate pool",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0, 0, 0],
		} satisfies RoundData;
		const olderFile = createRoundFilePath(older.userPrompt, older.responseSequence);

		const query = {
			userPrompt:
				"active golden query prompt has enough words to replay retrieval against earlier rounds and produce a stable deterministic pool build for this regression case",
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

		for (const [file, round] of [
			[olderFile, older],
			[queryFile, query],
		] as const) {
			fs.writeFileSync(path.join(roundsDir, file), JSON.stringify(round, null, 2));
		}
		const { appendIndexRowsToSqlite } = await import("./index-sqlite-write.ts");
		appendIndexRowsToSqlite(
			roundsDir,
			[olderFile, queryFile].map((file) => ({
				vector: [1, 0, 0, 0],
				filePath: `${file}:prompt`,
				model: TEST_EMBEDDING_MODEL,
			})),
			{ hostname: TEST_HOST },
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

		const errors: string[] = [];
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
				stdout: { log: () => {} },
				stderr: { error: (message: string) => errors.push(message) },
			}),
		).resolves.toBe(0);

		const pool = JSON.parse(fs.readFileSync(outFile, "utf-8")) as { bm25_status?: string };
		expect(pool.bm25_status).toBe("active");
		expect(errors.some((message) => message.includes("Warning: BM25 store build failed"))).toBe(false);
		const worksheet = fs.readFileSync(worksheetFile, "utf-8");
		expect(worksheet).toContain("BM25 lexical channel: bm25");
		expect(worksheet).not.toContain("DEGRADED");
	});
});
