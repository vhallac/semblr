import { describe, expect, it } from "vitest";
import { buildRelevanceEntry, DEFAULT_PROMPT_TRUNCATION } from "./context-format.ts";
import { indexRoundFileFromPath } from "./index-io.ts";
import type { IndexEntry } from "./index-storage.ts";
import type { RoundData } from "./round-data.ts";
import {
	collectMultiModelSearchRoundScores,
	collectSearchRoundScores,
	computeContextBudget,
	computeRecencyBudget,
	filterSearchIndexByRounds,
	getIndexEmbeddingModels,
	hybridBudgetScalar,
	lexicalConfidence,
	normalizeSearchInteractionsParams,
	prepareMultiModelQueryVectors,
	RRF_K,
	renderSearchInteractionsToolResult,
	type SearchRoundScore,
	selectContextRounds,
} from "./search-interactions.ts";

describe("multi-model query preparation", () => {
	const index: IndexEntry[] = [
		{ filePath: "rounds/abc.json:prompt", vector: [1, 0], model: "model-a" },
		{ filePath: "rounds/abc.json:response", vector: [0, 1], model: "model-a" },
		{ filePath: "rounds/def.json:prompt", vector: [1, 0], model: "model-b" },
		{ filePath: "rounds/legacy.json:prompt", vector: [1, 0] },
	];

	it("deduplicates explicit models and maps missing metadata to the configured model", () => {
		expect(getIndexEmbeddingModels(index, "current-model")).toEqual(["model-a", "model-b", "current-model"]);
	});

	it("scopes before embedding and normalizes one query vector per effective model", async () => {
		const calls: Array<{ query: string; model: string }> = [];
		const result = await prepareMultiModelQueryVectors(
			index,
			["rounds/abc.json", "rounds/legacy.json"],
			"find this",
			"current-model",
			async (query, model) => {
				calls.push({ query, model });
				return model === "model-a" ? [3, 4] : [0, 2];
			},
		);

		expect(result.scopedIndex.map((entry) => entry.filePath)).toEqual([
			"rounds/abc.json:prompt",
			"rounds/abc.json:response",
			"rounds/legacy.json:prompt",
		]);
		expect(calls).toEqual([
			{ query: "find this", model: "model-a" },
			{ query: "find this", model: "current-model" },
		]);
		expect(result.queryVectorsByModel).toEqual(
			new Map([
				["model-a", [0.6, 0.8]],
				["current-model", [0, 1]],
			]),
		);
	});

	it("surfaces every rejection reason when all model embeddings fail", async () => {
		const result = await prepareMultiModelQueryVectors(
			index,
			null,
			"find this",
			"current-model",
			async (_query, model) => {
				throw new Error(`embedding service down for ${model}`);
			},
		);

		expect(result.queryVectorsByModel.size).toBe(0);
		expect(result.failedModels.map(({ model }) => model).sort()).toEqual(["current-model", "model-a", "model-b"]);
		expect(result.failedModels.every(({ reason }) => reason.startsWith("embedding service down for"))).toBe(true);
	});

	it("keeps successful query vectors when an individual model embedding fails", async () => {
		const result = await prepareMultiModelQueryVectors(
			index,
			null,
			"find this",
			"current-model",
			async (_query, model) => {
				if (model === "model-b") throw new Error("model unavailable");
				return [1, 0];
			},
		);

		expect(result.scopedIndex).toEqual(index);
		expect(result.queryVectorsByModel).toEqual(
			new Map([
				["model-a", [1, 0]],
				["current-model", [1, 0]],
			]),
		);
	});
});

describe("normalizeSearchInteractionsParams", () => {
	it("uses defaults for missing optional params", () => {
		const result = normalizeSearchInteractionsParams({ query: "test" });
		expect(result.query).toBe("test");
		expect(result.threshold).toBe(0.25);
		expect(result.scopeRounds).toBeNull();
		expect(result.mode).toBe("similarity");
	});

	it("preserves all provided params", () => {
		const result = normalizeSearchInteractionsParams({
			query: "something",
			minSimilarity: 0.5,
			rounds: ["abc.json", "def.json"],
			mode: "tool",
		});
		expect(result.query).toBe("something");
		expect(result.threshold).toBe(0.5);
		expect(result.scopeRounds).toEqual(["abc.json", "def.json"]);
		expect(result.mode).toBe("tool");
	});

	it("handles empty query", () => {
		const result = normalizeSearchInteractionsParams({ query: "" });
		expect(result.query).toBeNull();
	});

	it("handles missing query", () => {
		const result = normalizeSearchInteractionsParams({});
		expect(result.query).toBeNull();
	});

	it("handles empty rounds array", () => {
		const result = normalizeSearchInteractionsParams({ rounds: [] });
		expect(result.scopeRounds).toEqual([]);
	});

	it("falls back to similarity for an invalid runtime mode", () => {
		const result = normalizeSearchInteractionsParams({ query: "test", mode: "invalid" as never });
		expect(result.mode).toBe("similarity");
	});

	it.each(["text-match", "hybrid"] as const)("preserves the %s mode", (mode) => {
		const result = normalizeSearchInteractionsParams({ query: "test", mode });
		expect(result.mode).toBe(mode);
	});
});

describe("filterSearchIndexByRounds", () => {
	const index: IndexEntry[] = [
		{ filePath: "rounds/abc.json:prompt", vector: [0.1] },
		{ filePath: "rounds/abc.json:response", vector: [0.2] },
		{ filePath: "rounds/def.json:round", vector: [0.3] },
		{ filePath: "rounds/ghi.json:prompt", vector: [0.4] },
	];

	it("returns full index when scopeRounds is null", () => {
		expect(filterSearchIndexByRounds(index, null)).toEqual(index);
	});

	it("returns full index when scopeRounds is empty", () => {
		expect(filterSearchIndexByRounds(index, [])).toEqual(index);
	});

	it("filters to only matching rounds", () => {
		const result = filterSearchIndexByRounds(index, ["rounds/abc.json"]);
		expect(result).toHaveLength(2);
		expect(result.every((e) => e.filePath.startsWith("rounds/abc.json"))).toBe(true);
	});

	it("handles multiple scope rounds", () => {
		const result = filterSearchIndexByRounds(index, ["rounds/abc.json", "rounds/def.json"]);
		expect(result).toHaveLength(3);
	});

	it("returns empty when scope rounds don't match", () => {
		const result = filterSearchIndexByRounds(index, ["rounds/zzz.json"]);
		expect(result).toHaveLength(0);
	});
});

describe("collectSearchRoundScores", () => {
	const index: IndexEntry[] = [
		{ filePath: "rounds/abc.json:prompt", vector: [1, 0, 0] },
		{ filePath: "rounds/abc.json:response", vector: [0.9, 0.1, 0] },
		{ filePath: "rounds/def.json:round", vector: [0, 1, 0] },
		{ filePath: "rounds/ghi.json:summary", vector: [0, 0, 1] },
	];

	const roundDataMap: Record<string, RoundData> = {
		"rounds/abc.json": {
			userPrompt: "test prompt",
			responseSequence: "test response",
			turnIndex: 0,
		},
		"rounds/def.json": {
			userPrompt: "another prompt",
			responseSequence: "another response",
			turnIndex: 0,
		},
		"rounds/ghi.json": {
			userPrompt: "checkpoint summary input",
			responseSequence: "checkpoint summary output",
			turnIndex: 1,
		},
	};

	function readRound(filePath: string): RoundData | null {
		const roundFile = indexRoundFileFromPath(filePath);
		return roundDataMap[roundFile] ?? null;
	}

	it("scores and returns rounds sorted by similarity", () => {
		const queryVec = [1, 0, 0]; // close to abc
		const results = collectSearchRoundScores(index, queryVec, readRound);
		expect(results).toHaveLength(3);
		// abc should have higher score than def
		expect(results[0].fileName).toBe("rounds/abc.json");
		expect(results[0].bestScore).toBeGreaterThan(results[1].bestScore);
	});

	it("returns empty for empty index", () => {
		const results = collectSearchRoundScores([], [1, 0, 0], readRound);
		expect(results).toHaveLength(0);
	});

	it("skips entries where readRound returns null", () => {
		const emptyRead = () => null as unknown as RoundData;
		const results = collectSearchRoundScores(index, [1, 0, 0], emptyRead);
		expect(results).toHaveLength(0);
	});

	// claim: issue-153-BR-3/BR-3/skips_rows_whose_vector_dimension_differs_from_the_query_vector
	// claim text: a row whose vector dimension does not match its query vector's dimension is skipped: never scored, never producing NaN.
	// scenario: Scenario: Dimension-mismatched rows are skipped — Given an index row whose vector dimension differs from its query vector's dimension, When the scoring pass runs, Then the row is skipped and no score is produced for it
	it("skips rows whose vector dimension differs from the query vector", () => {
		const mixedIndex: IndexEntry[] = [
			{ filePath: "rounds/abc.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/def.json:round", vector: [0, 1] }, // 2-dim row against a 3-dim query vector
			{ filePath: "rounds/ghi.json:summary", vector: [0, 0, 1] },
		];
		const results = collectSearchRoundScores(mixedIndex, [1, 0, 0], readRound);
		expect(results.map((result) => result.fileName)).toEqual(["rounds/abc.json", "rounds/ghi.json"]);
		expect(
			results.every((result) => Number.isFinite(result.bestScore) && Number.isFinite(result.semanticScore)),
		).toBe(true);
	});

	it("takes the best score per round file", () => {
		// abc.json has two entries; prompt vector [1,0,0] matches query better than response [0.9,0.1,0]
		const queryVec = [1, 0, 0];
		const results = collectSearchRoundScores(index, queryVec, readRound);
		const abcEntry = results.find((r) => r.fileName === "rounds/abc.json");
		expect(abcEntry).toBeDefined();
		// Should be 1.0 (exact match with prompt vector)
		expect(abcEntry?.bestScore).toBeCloseTo(1.0, 5);
	});

	it("matches :summary entries", () => {
		// ghi.json:summary vector [0,0,1] should match query [0,0,1] exactly
		const queryVec = [0, 0, 1];
		const results = collectSearchRoundScores(index, queryVec, readRound);
		expect(results).toHaveLength(3);
		const ghiEntry = results.find((r) => r.fileName === "rounds/ghi.json");
		expect(ghiEntry).toBeDefined();
		expect(ghiEntry?.bestScore).toBeCloseTo(1.0, 5);
	});

	it("fuses semantic and lexical evidence via reciprocal-rank fusion so exact keyword matches can outrank vector-only matches", () => {
		// claim: issue-162-SC-3/rrf-formula-fuses-two-ranked-lists/fused-score-is-the-sum-of-inverse-k-plus-rank-over-per-channel-deduped-lists
		// claim: issue-162-BR-4/k-pinned-at-60-module-constant/no-env-knob-for-the-rrf-constant
		const queryVec = [1, 0, 0];
		const localIndex: IndexEntry[] = [
			{ filePath: "rounds/semantic.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/exact.json:prompt", vector: [0.2, 0.8, 0] },
		];
		const localRounds: Record<string, RoundData> = {
			"rounds/semantic.json": {
				userPrompt: "conceptual memory",
				responseSequence: "architecture notes",
				turnIndex: 0,
			},
			"rounds/exact.json": {
				userPrompt: "search_interactions cannot find get_round_details",
				responseSequence: "Investigate native tool names.",
				turnIndex: 0,
			},
		};
		const results = collectSearchRoundScores(
			localIndex,
			queryVec,
			(filePath) => localRounds[indexRoundFileFromPath(filePath)] ?? null,
			{
				bm25Scores: new Map([
					["rounds/semantic.json", 0],
					["rounds/exact.json", 1],
				]),
				fuse: true,
			},
		);

		// Semantic ranks on cosine alone; BM25 has no score for semantic.json.
		const rrfA = 1 / (RRF_K + 1); // semantic rank 1 only
		const rrfB = 1 / (RRF_K + 2) + 1 / (RRF_K + 1); // semantic rank 2, lexical rank 1
		expect(results.map((result) => result.fileName)).toEqual(["rounds/exact.json", "rounds/semantic.json"]);
		expect(results[0].fusedScore).toBeCloseTo(rrfB);
		expect(results[1].fusedScore).toBeCloseTo(rrfA);
		expect(results[0].bestScore).toBe(results[0].fusedScore);
		expect(results[0].semanticScore).toBeLessThan(results[1].semanticScore ?? 0);
		expect(results[0].bm25Score).toBe(1);
		expect(RRF_K).toBe(60);
	});

	// claim: issue-162-SC-6/both-channels-outranks-one-channel/rank-1-in-both-channels-precedes-rank-1-in-a-single-channel
	it("orders a round ranked first in both channels above a round ranked first in one channel only", () => {
		const queryVec = [1, 0, 0];
		const localIndex: IndexEntry[] = [
			{ filePath: "rounds/both.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/lexonly.json:prompt", vector: [0, 1, 0] },
			{ filePath: "rounds/semrank2.json:prompt", vector: [0.9, 0.1, 0] },
		];
		const localRounds: Record<string, RoundData> = {
			"rounds/both.json": { userPrompt: "both", responseSequence: "r", turnIndex: 0 },
			"rounds/lexonly.json": { userPrompt: "lexical", responseSequence: "r", turnIndex: 0 },
			"rounds/semrank2.json": { userPrompt: "second semantic", responseSequence: "r", turnIndex: 0 },
		};
		const results = collectSearchRoundScores(
			localIndex,
			queryVec,
			(filePath) => localRounds[indexRoundFileFromPath(filePath)] ?? null,
			{
				// both.json tops both channels; lexonly.json is lexical rank 1 with no
				// semantic evidence at all (cosine 0 against the query vector).
				bm25Scores: new Map([
					["rounds/both.json", 5],
					["rounds/lexonly.json", 3],
				]),
				fuse: true,
			},
		);

		expect(results.map((result) => result.fileName)).toEqual([
			"rounds/both.json",
			"rounds/lexonly.json",
			"rounds/semrank2.json",
		]);
	});

	// claim: issue-162-EXT-2a/empty-lexical-list/fusion-degenerates-to-semantic-order
	it("degenerates to semantic order when no round has a positive BM25 score", () => {
		// claim: issue-162-EXT-3a/foreign-shard-only-round/enters-the-semantic-list-not-the-lexical-list
		const queryVec = [1, 0, 0];
		const localIndex: IndexEntry[] = [
			{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0] },
			{ filePath: "rounds/b.json:prompt", vector: [0.8, 0.2, 0] },
			{ filePath: "rounds/c.json:prompt", vector: [0.6, 0.4, 0] },
		];
		const localRounds: Record<string, RoundData> = {
			"rounds/a.json": { userPrompt: "a", responseSequence: "ra", turnIndex: 0 },
			"rounds/b.json": { userPrompt: "b", responseSequence: "rb", turnIndex: 0 },
			"rounds/c.json": { userPrompt: "c", responseSequence: "rc", turnIndex: 0 },
		};
		const readRoundFn = (filePath: string): RoundData | null => localRounds[indexRoundFileFromPath(filePath)] ?? null;

		// No BM25 rows at all → single list, fused order equals semantic order.
		const noLexical = collectSearchRoundScores(localIndex, queryVec, readRoundFn, {
			bm25Scores: new Map(),
			fuse: true,
		});
		expect(noLexical.map((result) => result.fileName)).toEqual(["rounds/a.json", "rounds/b.json", "rounds/c.json"]);
		expect(noLexical.every((result) => result.lexicalTopRank !== true)).toBe(true);

		// A foreign-shard-only round (no lexical row anywhere) keeps its semantic
		// rank while a locally-BM25-ranked round enters the lexical list and jumps
		// ahead of purely-semantic rounds despite its weak cosine.
		const mixed = collectSearchRoundScores(localIndex, queryVec, readRoundFn, {
			bm25Scores: new Map([["rounds/c.json", 2]]),
			fuse: true,
		});
		expect(mixed.map((result) => result.fileName)).toEqual(["rounds/c.json", "rounds/a.json", "rounds/b.json"]);
		expect(mixed[0].bm25Score).toBe(2);
	});

	it("uses semantic scores unchanged when BM25 has no matches", () => {
		const results = collectSearchRoundScores(index, [1, 0, 0], readRound);

		expect(results[0].bestScore).toBeCloseTo(1);
		expect(results[0].fileName).toBe("rounds/abc.json");
	});
});

describe("collectMultiModelSearchRoundScores", () => {
	const rounds: Record<string, RoundData> = {
		"rounds/a.json": { userPrompt: "a", responseSequence: "a response", turnIndex: 0 },
		"rounds/b.json": { userPrompt: "b", responseSequence: "b response", turnIndex: 0 },
		"rounds/legacy.json": { userPrompt: "legacy", responseSequence: "legacy response", turnIndex: 0 },
	};
	const readRound = (filePath: string) => rounds[indexRoundFileFromPath(filePath)] ?? null;

	it("scores every entry with the query vector for its effective model", () => {
		const index: IndexEntry[] = [
			{ filePath: "rounds/a.json:prompt", vector: [1, 0], model: "model-a" },
			{ filePath: "rounds/b.json:prompt", vector: [0, 1], model: "model-b" },
			{ filePath: "rounds/legacy.json:prompt", vector: [0, 1] },
		];
		const results = collectMultiModelSearchRoundScores(
			index,
			new Map([
				["model-a", [1, 0]],
				["model-b", [0, 1]],
				["current-model", [0, 1]],
			]),
			"current-model",
			readRound,
		);

		expect(results).toHaveLength(3);
		expect(results.every((result) => result.bestScore === 1)).toBe(true);
	});

	it("preserves the best entry per round across models under fusion", () => {
		const index: IndexEntry[] = [
			{ filePath: "rounds/a.json:prompt", vector: [1, 0], model: "model-a" },
			{ filePath: "rounds/a.json:response", vector: [0, 1], model: "model-b" },
			{ filePath: "rounds/b.json:prompt", vector: [1, 0], model: "model-b" },
		];
		const results = collectMultiModelSearchRoundScores(
			index,
			new Map([
				["model-a", [0, 1]],
				["model-b", [0, 1]],
			]),
			"current-model",
			readRound,
			{
				bm25Scores: new Map([["rounds/a.json", 1]]),
				fuse: true,
			},
		);

		expect(results.map((result) => result.fileName)).toEqual(["rounds/a.json", "rounds/b.json"]);
		// One deduped entry per round: a's best semantic is max over its rows
		// (response row matches the prepared vectors exactly), b scores on the
		// prompt row alone. RRF ranks are computed per channel after that dedup.
		expect(results[0].semanticScore).toBe(1);
		expect(results[0].fusedScore).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 1));
		expect(results[1].semanticScore).toBe(0);
		expect(results[1].fusedScore).toBeCloseTo(1 / (RRF_K + 2));
		expect(results[1].bm25Score).toBeUndefined();
	});

	it("scores with surviving models and skips entries of failed models end to end", async () => {
		const localIndex: IndexEntry[] = [
			{ filePath: "rounds/a.json:prompt", vector: [1, 0], model: "model-a" },
			{ filePath: "rounds/b.json:prompt", vector: [0, 1], model: "model-b" },
			{ filePath: "rounds/legacy.json:prompt", vector: [0, 1] },
		];
		const prepared = await prepareMultiModelQueryVectors(
			localIndex,
			null,
			"find this",
			"current-model",
			async (_query, model) => {
				if (model === "model-b") throw new Error("model unavailable");
				return [1, 0];
			},
		);

		const results = collectMultiModelSearchRoundScores(
			prepared.scopedIndex,
			prepared.queryVectorsByModel,
			"current-model",
			readRound,
		);

		expect(results.map((result) => result.fileName).sort()).toEqual(["rounds/a.json", "rounds/legacy.json"]);
	});

	it("skips entries whose model has no prepared query vector", () => {
		const index: IndexEntry[] = [
			{ filePath: "rounds/a.json:prompt", vector: [1, 0], model: "model-a" },
			{ filePath: "rounds/b.json:prompt", vector: [0, 1], model: "model-b" },
		];

		const results = collectMultiModelSearchRoundScores(
			index,
			new Map([["model-a", [1, 0]]]),
			"current-model",
			readRound,
		);

		expect(results.map((result) => result.fileName)).toEqual(["rounds/a.json"]);
	});
});

describe("computeContextBudget", () => {
	it("returns minimum budget for low similarity", () => {
		const budget = computeContextBudget(0.3, 128000, 0.3, 2000);
		expect(budget).toBe(2000);
	});

	it("returns minimum budget for similarity below minSimilarity", () => {
		const budget = computeContextBudget(0.1, 128000, 0.3, 2000);
		expect(budget).toBe(2000);
	});

	it("caps the budget at the tightened ratio of the context window", () => {
		// Issue #106: 50% of the window was effectively unbounded; now 8%.
		const budget = computeContextBudget(1.0, 128000, 0.3, 2000);
		expect(budget).toBe(10240);
	});

	it("scales budget between min and max proportionally", () => {
		const budget = computeContextBudget(0.65, 128000, 0.3, 2000);
		// t = (0.65 - 0.3) / (1 - 0.3) = 0.5
		// budget = 2000 + 0.5 * (10240 - 2000) = 2000 + 4120 = 6120
		expect(budget).toBe(6120);
	});

	it("never shrinks the budget below minBudget on small context windows", () => {
		// 0.08 * 16000 = 1280 < minBudget — the score→budget curve must not invert.
		const budget = computeContextBudget(1.0, 16000, 0.3, 2000);
		expect(budget).toBe(2000);
	});

	it("honors a custom budget ratio", () => {
		const budget = computeContextBudget(1.0, 128000, 0.3, 2000, 0.25);
		expect(budget).toBe(32000);
	});

	it("uses default parameters when not specified", () => {
		const budget = computeContextBudget(0.9);
		expect(budget).toBeGreaterThan(0);
	});
});

describe("computeRecencyBudget", () => {
	it("returns a flat ratio × window budget", () => {
		// No score scaling: the recency list is always injected at full width.
		expect(computeRecencyBudget(128_000, 0.08)).toBe(10_240);
		expect(computeRecencyBudget()).toBe(10_240);
	});

	it("floors small windows at the minimum budget", () => {
		expect(computeRecencyBudget(16_000, 0.08)).toBe(2000);
	});

	it("keeps the minimum budget at ratio zero", () => {
		expect(computeRecencyBudget(128_000, 0)).toBe(2000);
	});

	it("honors a custom budget ratio", () => {
		expect(computeRecencyBudget(128_000, 0.25)).toBe(32_000);
	});
});

describe("selectContextRounds", () => {
	// Entry cost is the rendered injection (entry header + truncated prompt),
	// not the round's full on-disk content (issue #106).
	const makeRound = (name: string, prompt: string, score = 0.9): SearchRoundScore => ({
		fileName: name,
		data: {
			userPrompt: prompt,
			responseSequence: "response content no longer counts toward the budget",
			turnIndex: 0,
		},
		bestScore: score,
	});
	const lenCost = (text: string) => text.length;

	it("selects rounds within budget", () => {
		const rounds = [makeRound("a.json", "hi"), makeRound("b.json", "yo")];
		const result = selectContextRounds(rounds, {
			budgetTokens: 10000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
		});
		expect(result).toHaveLength(2);
	});

	it("charges the truncated entry size, not the full round content", () => {
		// A 20K-char prompt renders as a ~470-char entry after the unit-001 clamp.
		const rounds = [makeRound("a.json", "x".repeat(20_000)), makeRound("b.json", "y".repeat(20_000))];
		const result = selectContextRounds(rounds, {
			budgetTokens: 1000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
		});
		expect(result).toHaveLength(2);
	});

	it("selects nothing for oversized prompts when truncation is disabled", () => {
		const rounds = [makeRound("a.json", "x".repeat(20_000))];
		const result = selectContextRounds(rounds, {
			budgetTokens: 1000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
			truncation: { headChars: 0, tailChars: 0 },
		});
		expect(result).toHaveLength(0);
	});

	it("stops when budget is exhausted", () => {
		const rounds = [makeRound("a.json", "x".repeat(2000)), makeRound("b.json", "y".repeat(2000))];
		// Each truncated entry costs ~470 chars; a 700-char budget admits one.
		const result = selectContextRounds(rounds, {
			budgetTokens: 700,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
		});
		expect(result).toHaveLength(1);
		expect(result[0].fileName).toBe("a.json");
	});

	it("hard-caps entries regardless of budget", () => {
		const rounds = Array.from({ length: 25 }, (_, i) => makeRound(`${i}.json`, "hi"));
		const result = selectContextRounds(rounds, {
			budgetTokens: 1_000_000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
		});
		expect(result).toHaveLength(20);
	});

	it("honors a smaller maxEntries override", () => {
		const rounds = Array.from({ length: 25 }, (_, i) => makeRound(`${i}.json`, "hi"));
		const result = selectContextRounds(rounds, {
			budgetTokens: 1_000_000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
			maxEntries: 5,
		});
		expect(result).toHaveLength(5);
	});

	// issue #107 F1: the lastRoundFileName append was removed — selection contains
	// only scored rounds and never exceeds the cap/budget. The previous round is
	// carried by the recency list, which is built independently of this selection.

	it("charges reserved header/boilerplate tokens against the budget", () => {
		const rounds = [makeRound("a.json", "h".repeat(300)), makeRound("b.json", "h".repeat(300))];
		const select = (reservedTokens: number) =>
			selectContextRounds(rounds, {
				budgetTokens: 700,
				estimateTokensFn: lenCost,
				minSimilarity: 0.3,
				reservedTokens,
			});
		// Each entry costs ~341 chars; the reserve must shrink the selection.
		expect(select(0)).toHaveLength(2);
		expect(select(100)).toHaveLength(1);
		expect(select(400)).toHaveLength(0);
	});

	// issue #107 F4: the relevance list renders ` | 12.34KB` size tags that
	// selection previously never charged — the charged==injected invariant
	// (issue #106) drifted by ~3 tokens/entry.

	it("charges the size tag — drift vs the rendered list", () => {
		const rounds = [makeRound("a.json", "x".repeat(300)), makeRound("b.json", "y".repeat(300))];
		const getRoundSizeFn = () => "12.34KB";
		// ~341/entry untagged (682 ≤ 700 both fit) vs ~351 tagged (702 > 700).
		const opts = {
			budgetTokens: 700,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
			getRoundSizeFn,
		};
		expect(selectContextRounds(rounds, opts)).toHaveLength(1);
		// Without the tag source, selection is unchanged (no tag → no drift).
		expect(selectContextRounds(rounds, { ...opts, getRoundSizeFn: undefined })).toHaveLength(2);
	});

	it("charged cost equals the rendered entry byte-for-byte (drift == 0)", () => {
		const round = makeRound("a.json", "x".repeat(300));
		const rendered = buildRelevanceEntry(
			1,
			{ fileName: round.fileName, bestScore: round.bestScore, data: round.data },
			DEFAULT_PROMPT_TRUNCATION,
			"12.34KB",
		).join("\n");
		const cost = rendered.length;
		// The budget threshold sits exactly at the rendered-with-tag cost:
		// admitted at cost, rejected one char earlier.
		const select = (budgetTokens: number) =>
			selectContextRounds([round], {
				budgetTokens,
				estimateTokensFn: lenCost,
				minSimilarity: 0.3,
				getRoundSizeFn: () => "12.34KB",
			});
		expect(select(cost)).toHaveLength(1);
		expect(select(cost - 1)).toHaveLength(0);
	});

	it("skips rounds below minSimilarity", () => {
		const rounds = [makeRound("a.json", "hi", 0.5), makeRound("b.json", "yo", 0.2)];
		const result = selectContextRounds(rounds, {
			budgetTokens: 10000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
		});
		expect(result).toHaveLength(1);
	});

	it("handles empty scored rounds", () => {
		const result = selectContextRounds([], {
			budgetTokens: 10000,
			estimateTokensFn: lenCost,
			minSimilarity: 0.3,
		});
		expect(result).toHaveLength(0);
	});
});

describe("issue #162 gate and budget on relevanceScore", () => {
	const makeFusedRound = (overrides: Partial<SearchRoundScore>): SearchRoundScore => ({
		fileName: "rounds/test.json",
		data: { userPrompt: "q", responseSequence: "a", turnIndex: 0 },
		bestScore: 0.016, // RRF-scale bestScore — must never gate or budget
		fusedScore: 0.016,
		relevanceScore: 0.9,
		semanticScore: 0.9,
		...overrides,
	});
	const lenCost = (text: string) => text.length;

	// claim: issue-162-SC-4/ordering-by-fusedScore-admission-by-gate/results-order-by-fusedscore-and-only-admitted-rounds-appear
	it("orders by fusedScore and admits only rounds past the gate or in the lexical top 5", () => {
		const results = [
			makeFusedRound({ fileName: "rounds/a.json", fusedScore: 0.032, relevanceScore: 0.9, semanticScore: 0.9 }),
			makeFusedRound({
				fileName: "rounds/b.json",
				fusedScore: 0.025,
				relevanceScore: 0.1,
				semanticScore: 0.1,
				lexicalTopRank: true,
			}),
			makeFusedRound({ fileName: "rounds/c.json", fusedScore: 0.02, relevanceScore: 0.2, semanticScore: 0.2 }),
		];
		const selected = selectContextRounds(results, {
			minSimilarity: 0.3,
			budgetTokens: 10_000,
			estimateTokensFn: lenCost,
		});
		expect(selected.map((round) => round.fileName)).toEqual(["rounds/a.json", "rounds/b.json"]);
	});

	// claim: issue-162-SC-5/nothing-clears-the-gate/hook-ships-recency-alone-and-tool-reports-no-relevant-rounds
	it("renders nothing when every round is below the gate", () => {
		const results = [makeFusedRound({ fileName: "rounds/x.json", relevanceScore: 0.1, semanticScore: 0.1 })];
		const selected = selectContextRounds(results, {
			minSimilarity: 0.3,
			budgetTokens: 10_000,
			estimateTokensFn: lenCost,
		});
		expect(selected).toHaveLength(0);
		const rendered = renderSearchInteractionsToolResult(results, 0.3, () => null);
		expect(rendered.content[0].text).toContain("No relevant rounds found");
	});

	// claim: issue-162-EXT-5a/skipped-below-gate-rounds-do-not-fatal-the-scan/later-admitted-rounds-still-render
	it("skips below-gate rounds without fatalling the scan", () => {
		const results = [
			makeFusedRound({ fileName: "rounds/low.json", fusedScore: 0.03, relevanceScore: 0.1, semanticScore: 0.1 }),
			makeFusedRound({ fileName: "rounds/high.json", fusedScore: 0.02, relevanceScore: 0.9, semanticScore: 0.9 }),
		];
		const selected = selectContextRounds(results, {
			minSimilarity: 0.3,
			budgetTokens: 10_000,
			estimateTokensFn: lenCost,
		});
		expect(selected.map((round) => round.fileName)).toEqual(["rounds/high.json"]);
		const rendered = renderSearchInteractionsToolResult(results, 0.3, () => null);
		expect(rendered.content[0].text).toContain("Found 1 relevant rounds");
		expect(rendered.content[0].text).toContain("rounds/high.json");
	});

	// claim: issue-162-BR-2/gate-and-budget-read-relevanceScore-never-fusedScore/the-budget-does-not-collapse-for-high-fusedscore-results
	it("budget interpolates on relevanceScore, not fusedScore", () => {
		// Higher relevanceScore → strictly larger budget (the earlier version compared
		// two identical calls — a tautology, issue #170 R1.F4).
		const high = computeContextBudget(0.8, 128_000, 0.3);
		const low = computeContextBudget(0.3, 128_000, 0.3);
		expect(high).toBeGreaterThan(low);
		// The RRF-scale value (~0.016) would sit at the budget floor if it were
		// fed to computeContextBudget; the hook feeds relevanceScore instead.
		const rrfScale = computeContextBudget(0.016, 128_000, 0.3);
		const minBudget = computeContextBudget(0.3, 128_000, 0.3);
		expect(rrfScale).toBe(minBudget);
	});

	// claim: issue-170-R1F1/relevance-score-is-plain-cosine/below-gate-round-with-high-lexical-confidence-not-admitted
	it("does not admit a below-gate round with no BM25 row even when lexical confidence is high", () => {
		const queryVec = [1, 0, 0];
		const localIndex: IndexEntry[] = [{ filePath: "rounds/weak.json:prompt", vector: [0.1, 0, 0] }];
		const localRounds: Record<string, RoundData> = {
			"rounds/weak.json": { userPrompt: "weak", responseSequence: "r", turnIndex: 0 },
			// Other rounds carry strong BM25 so lexicalConfidence is high, but weak.json
			// itself has no lexical row.
		};
		const highLexicalBm25 = new Map<string, number>([
			["rounds/a.json", 50],
			["rounds/b.json", 10],
		]);
		const results = collectSearchRoundScores(
			localIndex,
			queryVec,
			(filePath) => localRounds[indexRoundFileFromPath(filePath)] ?? null,
			{
				bm25Scores: highLexicalBm25,
				fuse: true,
				minSimilarity: 0.3,
			},
		);
		expect(lexicalConfidence(highLexicalBm25)).toBeGreaterThan(0.5);
		expect(results[0].relevanceScore).toBe(results[0].semanticScore);
		expect(results[0].relevanceScore!).toBeLessThan(0.3);
		const selected = selectContextRounds(results, {
			minSimilarity: 0.3,
			budgetTokens: 10_000,
			estimateTokensFn: (t) => t.length,
		});
		expect(selected).toHaveLength(0);
	});

	// claim: issue-170-R1F1/relevance-score-is-plain-cosine/lexical-rank-beyond-top-5-not-admitted
	it("does not admit a lexical rank-6 round whose cosine is below the gate", () => {
		const queryVec = [1, 0, 0];
		const localIndex: IndexEntry[] = [
			{ filePath: "rounds/sixth.json:prompt", vector: [0.1, 0, 0] },
			...Array.from({ length: 5 }, (_, i) => ({ filePath: `rounds/l${i + 1}.json:prompt`, vector: [0.2, 0, 0] })),
		];
		const localRounds: Record<string, RoundData> = {
			"rounds/sixth.json": { userPrompt: "sixth", responseSequence: "r", turnIndex: 0 },
			...Object.fromEntries(
				Array.from({ length: 5 }, (_, i) => [
					`rounds/l${i + 1}.json`,
					{ userPrompt: `l${i + 1}`, responseSequence: "r", turnIndex: 0 },
				]),
			),
		};
		// Five rounds rank above sixth.json lexically; sixth.json is lexical rank 6 —
		// outside LEXICAL_TOP_N_ADMISSION — and its cosine is below the gate.
		const bm25Scores = new Map<string, number>([
			["rounds/l1.json", 60],
			["rounds/l2.json", 50],
			["rounds/l3.json", 40],
			["rounds/l4.json", 30],
			["rounds/l5.json", 20],
			["rounds/sixth.json", 10],
		]);
		const results = collectSearchRoundScores(
			localIndex,
			queryVec,
			(filePath) => localRounds[indexRoundFileFromPath(filePath)] ?? null,
			{
				bm25Scores,
				fuse: true,
				minSimilarity: 0.3,
			},
		);
		const sixth = results.find((result) => result.fileName === "rounds/sixth.json");
		expect(sixth?.lexicalTopRank).toBe(false);
		expect(sixth?.relevanceScore).toBeLessThan(0.3);
		const selected = selectContextRounds(results, {
			minSimilarity: 0.3,
			budgetTokens: 10_000,
			estimateTokensFn: (t) => t.length,
		});
		// The lexical top-5 rounds may still be admitted; sixth.json (rank 6) is not.
		expect(selected.some((round) => round.fileName === "rounds/sixth.json")).toBe(false);
	});

	// claim: issue-170-R1F2/budget-scalar-folds-lexical-confidence-and-admissible-relevance/lexically-weak-top-round-does-not-collapse-the-budget
	it("budget scalar interpolates on a later admissible round's cosine when the top-fused round is lexically weak", () => {
		const rounds = [
			makeFusedRound({ fileName: "rounds/top.json", fusedScore: 0.03, relevanceScore: 0.1, semanticScore: 0.1 }),
			makeFusedRound({ fileName: "rounds/late.json", fusedScore: 0.02, relevanceScore: 0.9, semanticScore: 0.9 }),
		];
		// Lexical confidence 0 (no strong BM25) — the scalar must come from the
		// later round's 0.9 cosine, not the lexically weak top-fused round.
		expect(hybridBudgetScalar(rounds, 0, 0.3)).toBe(0.9);
		// An admissible round with a strong cosine anchors the scalar at 0.7.
		const strong = [makeFusedRound({ fileName: "rounds/x.json", relevanceScore: 0.7, semanticScore: 0.7 })];
		expect(hybridBudgetScalar(strong, 0.3, 0.3)).toBe(0.7);
	});

	// claim: issue-170-R2F3/empty-searched-list-collapses-the-budget/no-admissible-rounds-inject-nothing
	it("collapses the budget scalar to 0 when no round is admissible", () => {
		// Empty list: nothing was retrieved, so nothing is injected — high lexical
		// confidence alone must not manufacture a budget (issue #170 R2.F3).
		expect(hybridBudgetScalar([], 0.9, 0.3)).toBe(0);
		// Below-gate rounds without the lexical admission flag also collapse to 0.
		const belowGate = [makeFusedRound({ fileName: "rounds/x.json", relevanceScore: 0.1, semanticScore: 0.1 })];
		expect(hybridBudgetScalar(belowGate, 0.9, 0.3)).toBe(0);
	});

	// claim: issue-162-GUAR-1/below-gate-round-never-injected-whatever-its-fusedScore/even-the-top-fusedscore-is-refused-below-gate
	it("refuses a below-gate round even at the highest fusedScore", () => {
		const results = [
			makeFusedRound({ fileName: "rounds/top.json", fusedScore: 0.033, relevanceScore: 0.2, semanticScore: 0.2 }),
			makeFusedRound({ fileName: "rounds/rest.json", fusedScore: 0.001, relevanceScore: 0.9, semanticScore: 0.9 }),
		];
		const selected = selectContextRounds(results, {
			minSimilarity: 0.3,
			budgetTokens: 10_000,
			estimateTokensFn: lenCost,
		});
		expect(selected.map((round) => round.fileName)).toEqual(["rounds/rest.json"]);
		expect(selected.some((round) => round.relevanceScore! < 0.3)).toBe(false);
	});
});

describe("renderSearchInteractionsToolResult", () => {
	const makeRoundScore = (overrides: Partial<SearchRoundScore> = {}): SearchRoundScore => ({
		fileName: "rounds/test.json",
		data: {
			userPrompt: "What is the answer?",
			responseSequence: "The answer is 42.",
			turnIndex: 0,
		},
		bestScore: 0.85,
		...overrides,
	});

	it("returns no results message for empty array", () => {
		const result = renderSearchInteractionsToolResult([], 0.3, () => null);
		expect(result.content[0].text).toContain("No matching turns found");
	});

	it("renders round with no tool calls", () => {
		const round = makeRoundScore({
			data: {
				userPrompt: "Hello?",
				responseSequence: "Hi!",
				turnIndex: 0,
				toolCallCount: 0,
			},
		});
		const result = renderSearchInteractionsToolResult([round], 0.3, () => null);
		expect(result.content[0].text).toContain("Found 1 relevant rounds");
		expect(result.content[0].text).toContain("0 tools (discussion only)");
		expect(result.details).toEqual({ matched: 1, topScore: 0.85 });
	});

	// claim: issue-170-R2F1/text-match-normalizes-bm25-before-thresholding/normalized-scores-filter-and-render
	it("filters text-match rounds on normalized [0,1] BM25 scores", () => {
		// Mirrors the normalized scores the text-match path builds from raw BM25: the
		// threshold filters on the [0,1] value, so a weak match drops out.
		const rounds = [
			makeRoundScore({ fileName: "rounds/strong.json", bestScore: 0.44, bm25Score: 0.44 }),
			makeRoundScore({ fileName: "rounds/weak.json", bestScore: 0.02, bm25Score: 0.02 }),
		];
		const result = renderSearchInteractionsToolResult(rounds, 0.3, () => null);
		expect(result.details.matched).toBe(1);
		expect(result.content[0].text).toContain("Found 1 relevant rounds");
	});

	it("renders round with tool calls", () => {
		const round = makeRoundScore({
			data: {
				userPrompt: "Run tests",
				responseSequence: "Done",
				turnIndex: 0,
				toolCallCount: 2,
				toolCallNames: ["bash", "edit"],
				toolCalls: [
					{ index: 0, name: "bash", arguments: "{}", result_summary: "ok" },
					{ index: 1, name: "edit", arguments: "{}", result_summary: "ok" },
				],
			},
		});
		const result = renderSearchInteractionsToolResult([round], 0.3, () => "1.2KB");
		expect(result.content[0].text).toContain("2 tools (bash, edit)");
		expect(result.content[0].text).toContain("get_tool_details");
		expect(result.content[0].text).toContain("1.2KB");
	});

	it("renders round with tool calls but no toolCallNames", () => {
		const round = makeRoundScore({
			data: {
				userPrompt: "Run tests",
				responseSequence: "Done",
				turnIndex: 0,
				toolCallCount: 1,
				toolCalls: [{ index: 0, name: "bash", arguments: "{}", result_summary: "ok" }],
			},
		});
		const result = renderSearchInteractionsToolResult([round], 0.3, () => null);
		// When toolCallNames is undefined, (undefined ?? []).join(", ") = ""
		expect(result.content[0].text).toContain("1 tools ()");
	});

	it("limits to 5 rounds", () => {
		const rounds = Array.from({ length: 7 }, (_, i) =>
			makeRoundScore({
				fileName: `rounds/r${i}.json`,
				data: { userPrompt: `Q${i}`, responseSequence: `A${i}`, turnIndex: 0 },
				bestScore: 0.9 - i * 0.05,
			}),
		);
		const result = renderSearchInteractionsToolResult(rounds, 0.3, () => null);
		expect(result.details.matched).toBe(5);
	});

	it("skips rounds below threshold", () => {
		const round = makeRoundScore({ bestScore: 0.2 });
		const result = renderSearchInteractionsToolResult([round], 0.3, () => null);
		// Since the round is below threshold, count should be 0
		expect(result.content[0].text).toContain("No relevant rounds found");
	});

	it("shows no result message when all rounds below threshold", () => {
		const rounds = [makeRoundScore({ bestScore: 0.2 })];
		const result = renderSearchInteractionsToolResult(rounds, 0.3, () => null);
		expect(result.content[0].text).toContain("No relevant rounds found");
	});

	it("handles round with null toolCallCount", () => {
		const round = makeRoundScore({
			data: {
				userPrompt: "Hello?",
				responseSequence: "Hi!",
				turnIndex: 0,
				toolCallCount: undefined,
			},
		});
		const result = renderSearchInteractionsToolResult([round], 0.3, () => null);
		expect(result.content[0].text).not.toContain("tools");
	});

	it("inserts the annotation line when getAnnotationFn returns text", () => {
		const round = makeRoundScore();
		const result = renderSearchInteractionsToolResult(
			[round],
			0.3,
			() => null,
			() => "Matched tool: bash(index 0)",
		);
		expect(result.content[0].text).toContain("Matched tool: bash(index 0)");
	});

	it("omits the annotation line when getAnnotationFn returns null", () => {
		const round = makeRoundScore();
		const result = renderSearchInteractionsToolResult(
			[round],
			0.3,
			() => null,
			() => null,
		);
		expect(result.content[0].text).not.toContain("Matched tool:");
	});

	it("works without a getAnnotationFn (backward compatible)", () => {
		const round = makeRoundScore();
		const result = renderSearchInteractionsToolResult([round], 0.3, () => null);
		expect(result.content[0].text).not.toContain("Matched tool:");
	});
});
