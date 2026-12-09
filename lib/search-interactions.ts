import { normalizeBm25Scores } from "./bm25-index.ts";
import {
	buildRelevanceEntry,
	DEFAULT_PROMPT_TRUNCATION,
	formatFileSize,
	type PromptTruncationOptions,
} from "./context-format.ts";
import { indexRoundFileFromPath } from "./index-io.ts";
import type { IndexEntry } from "./index-storage.ts";
import type { RoundData, ToolCallDetail, ToolResult } from "./round-data.ts";
import { estimateTokens } from "./tokens.ts";
import { cosineSimilarity, normalize } from "./vector.ts";

/** Fraction of the context window the relevance-list injection may occupy at bestScore → 1.0 (issue #106: 0.5 → 0.08). */
export const DEFAULT_CONTEXT_BUDGET_RATIO = 0.08;

/** Hard cap on relevance-list entries regardless of budget (issue #106). */
export const DEFAULT_MAX_RELEVANCE_ENTRIES = 20;

/** RRF smoothing constant — pinned at k=60 by issue #162 C3; not an env knob. */
export const RRF_K = 60;

/** Lexical admission window: top-N rounds of the BM25 list clear the gate (Q2, N=5). */
export const LEXICAL_TOP_N_ADMISSION = 5;

/** Window of positive BM25 scores over which lexical-confidence scale is centered (Q2: "median of the top 10"). */
const LEXICAL_CONFIDENCE_WINDOW = 10;

export type SearchInteractionsMode = "similarity" | "text-match" | "hybrid" | "tool";

export interface SearchInteractionsParams {
	query?: string;
	minSimilarity?: number;
	rounds?: string[];
	mode?: SearchInteractionsMode;
}

export interface NormalizedSearchInteractionsParams {
	query: string | null;
	threshold: number;
	scopeRounds: string[] | null;
	mode: SearchInteractionsMode;
}

export interface SearchRoundScore {
	fileName: string;
	data: RoundData;
	bestScore: number;
	semanticScore?: number;
	bm25Score?: number;
	/** Reciprocal-rank fusion ordering key (issue #162); absent outside hybrid mode. */
	fusedScore?: number;
	/** [0,1] gate quantity: the round's cosine similarity (lexical admission is carried by
	 * `lexicalTopRank`, not folded into this value). */
	relevanceScore?: number;
	/** True when the round sits in the lexical top-5 admission window (hybrid only). */
	lexicalTopRank?: boolean;
}

export type SearchInteractionsToolResult = ToolResult;

export function normalizeSearchInteractionsParams(
	params: SearchInteractionsParams,
): NormalizedSearchInteractionsParams {
	const validModes: readonly SearchInteractionsMode[] = ["similarity", "text-match", "hybrid", "tool"];
	return {
		query: params.query || null,
		threshold: params.minSimilarity ?? 0.25,
		scopeRounds: params.rounds ?? null,
		mode: validModes.includes(params.mode as SearchInteractionsMode)
			? (params.mode as SearchInteractionsMode)
			: "similarity",
	};
}

export function filterSearchIndexByRounds(
	index: readonly IndexEntry[],
	scopeRounds: readonly string[] | null,
): IndexEntry[] {
	if (!scopeRounds || scopeRounds.length === 0) return [...index];
	const scopeSet = new Set(scopeRounds);
	return index.filter((entry) => {
		const roundFile = indexRoundFileFromPath(entry.filePath);
		return scopeSet.has(roundFile);
	});
}

export function getIndexEmbeddingModels(index: readonly IndexEntry[], fallbackModel: string): string[] {
	return [...new Set(index.map((entry) => entry.model ?? fallbackModel))];
}

export interface PreparedMultiModelQueryVectors {
	scopedIndex: IndexEntry[];
	queryVectorsByModel: Map<string, number[]>;
	/** Models whose query embedding call rejected, with the reason — never swallowed. */
	failedModels: Array<{ model: string; reason: string }>;
}

export async function prepareMultiModelQueryVectors(
	index: readonly IndexEntry[],
	scopeRounds: readonly string[] | null,
	query: string,
	fallbackModel: string,
	embedQuery: (query: string, model: string) => Promise<number[]>,
): Promise<PreparedMultiModelQueryVectors> {
	const scopedIndex = filterSearchIndexByRounds(index, scopeRounds);
	const models = getIndexEmbeddingModels(scopedIndex, fallbackModel);
	const embeddingResults = await Promise.allSettled(
		models.map(async (model) => [model, normalize(await embedQuery(query, model))] as const),
	);
	const queryVectorsByModel = new Map<string, number[]>();
	const failedModels: Array<{ model: string; reason: string }> = [];
	for (let i = 0; i < models.length; i++) {
		const result = embeddingResults[i];
		if (result.status === "fulfilled") {
			queryVectorsByModel.set(result.value[0], result.value[1]);
		} else {
			failedModels.push({ model: models[i], reason: embeddingFailureReason(result.reason) });
		}
	}
	return { scopedIndex, queryVectorsByModel, failedModels };
}

function embeddingFailureReason(reason: unknown): string {
	return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Stable order for one ranked channel's deduped rank list (assumption A-1):
 * descending score, ties broken deterministically by fileName so the fused
 * output is reproducible.
 */
function stableChannelOrder([fileNameA, scoreA]: [string, number], [fileNameB, scoreB]: [string, number]): number {
	return scoreB - scoreA || fileNameA.localeCompare(fileNameB);
}

/** Sigmoid normalization of how far the top BM25 score stands above the median of the top 10 (Q2).
 * Must be computed on RAW BM25 scores (scoreBm25Query output) — normalizing first collapses the
 * top-vs-median contrast it measures (issue #170 R1.F1). */
export function lexicalConfidence(scores: ReadonlyMap<string, number>): number {
	const positiveScores = Array.from(scores.values())
		.filter((score) => score > 0)
		.sort((a, b) => b - a)
		.slice(0, LEXICAL_CONFIDENCE_WINDOW);
	if (positiveScores.length === 0) return 0;
	const middle = Math.floor(positiveScores.length / 2);
	const medianScale =
		positiveScores.length % 2 === 0
			? (positiveScores[middle - 1] + positiveScores[middle]) / 2
			: positiveScores[middle];
	const topScore = positiveScores[0];
	if (!(topScore > medianScale)) return 0;
	return 1 / (1 + Math.exp(-(topScore - medianScale) / (medianScale || 1)));
}

function collectSearchRoundScoresWithVector(
	index: readonly IndexEntry[],
	queryVectorForEntry: (entry: IndexEntry) => number[] | null,
	readRound: (filePath: string) => RoundData | null,
	options: {
		bm25Scores?: ReadonlyMap<string, number>;
		/** Hybrid mode ranks via reciprocal-rank fusion (issue #162) instead of a blend. */
		fuse?: boolean;
		minSimilarity?: number;
	} = {},
): SearchRoundScore[] {
	const scored = index
		.map((entry) => {
			const queryVector = queryVectorForEntry(entry);
			if (!queryVector) return null;
			// A row written in another embedding model's space has a different
			// vector dimension; scoring it against this query vector would read
			// undefined lanes and produce NaN. Skip the row instead of scoring it.
			if (queryVector.length !== entry.vector.length) return null;
			const semanticScore = cosineSimilarity(queryVector, entry.vector);
			const bm25Score = options.bm25Scores?.get(indexRoundFileFromPath(entry.filePath)) ?? 0;
			return { ...entry, similarity: semanticScore, semanticScore, bm25Score };
		})
		.filter((scoredEntry): scoredEntry is NonNullable<typeof scoredEntry> => scoredEntry !== null);

	// Dedup each channel to one entry per round, keeping the round's best entry
	// (C4): the semantic channel ranks on its own cosines, the lexical channel on
	// BM25 alone and holds only positive-BM25 rounds.
	const semanticByRound = new Map<string, number>();
	const lexicalByRound = new Map<string, number>();
	const firstEntryPathByRound = new Map<string, string>();
	for (const entry of scored) {
		const roundFile = indexRoundFileFromPath(entry.filePath);
		if (!firstEntryPathByRound.has(roundFile)) firstEntryPathByRound.set(roundFile, entry.filePath);
		const existingSemantic = semanticByRound.get(roundFile);
		if (existingSemantic === undefined || entry.semanticScore > existingSemantic) {
			semanticByRound.set(roundFile, entry.semanticScore);
		}
		const bm25 = entry.bm25Score;
		if (bm25 > 0) {
			const existingLexical = lexicalByRound.get(roundFile);
			if (existingLexical === undefined || bm25 > existingLexical) lexicalByRound.set(roundFile, bm25);
		}
	}

	if (options.fuse) {
		// Linear fusion (C7): build a round-to-rank map from each channel's sorted
		// deduped list; no per-candidate scan. Each channel contributes 1/(k+rank).
		const rankMapOf = (entries: Array<[string, number]>): Map<string, number> => {
			const rank = new Map<string, number>();
			for (let i = 0; i < entries.length; i++) rank.set(entries[i][0], i + 1);
			return rank;
		};
		const semanticRanks = rankMapOf([...semanticByRound.entries()].sort(stableChannelOrder));
		// The lexical rank channel normalizes internally (issue #170 R1.F1): callers now pass raw
		// scoreBm25Query output. The sigmoid is monotonic, so ranks are identical to raw ordering.
		const rawBm25 = options.bm25Scores ?? new Map<string, number>();
		const normalizedBm25 = normalizeBm25Scores(rawBm25);
		const lexicalList = [...lexicalByRound.entries()].map(
			([fileName, score]) => [fileName, normalizedBm25.get(fileName) ?? score] as [string, number],
		);
		const lexicalRanks = rankMapOf(lexicalList.sort(stableChannelOrder));

		const roundScores = new Map<string, SearchRoundScore>();
		for (const [roundFile, cosine] of semanticByRound.entries()) {
			if (!roundFile.endsWith(".json")) continue;
			const roundData = readRound(firstEntryPathByRound.get(roundFile) ?? `${roundFile}:prompt`);
			if (!roundData) continue;
			const lexicalRank = lexicalRanks.get(roundFile);
			const rrfScore =
				1 / (RRF_K + (semanticRanks.get(roundFile) ?? Infinity)) +
				(lexicalRank !== undefined ? 1 / (RRF_K + lexicalRank) : 0);
			roundScores.set(roundFile, {
				fileName: roundFile,
				data: roundData,
				bestScore: rrfScore,
				semanticScore: cosine,
				bm25Score: lexicalByRound.get(roundFile),
				fusedScore: rrfScore,
				// relevanceScore is the plain cosine (issue #170 R1.F1): the lexical-confidence
				// fold let below-gate rounds sneak past the admission gate.
				relevanceScore: cosine,
				lexicalTopRank: lexicalRank !== undefined && lexicalRank <= LEXICAL_TOP_N_ADMISSION,
			});
		}

		return Array.from(roundScores.values()).sort((a, b) => (b.fusedScore ?? 0) - (a.fusedScore ?? 0));
	}

	const roundScores = new Map<string, SearchRoundScore>();
	for (const entry of scored.sort((a, b) => b.similarity - a.similarity)) {
		const roundFile = indexRoundFileFromPath(entry.filePath);
		if (!roundFile.endsWith(".json")) continue;
		if (roundScores.has(roundFile)) continue;
		const roundData = readRound(entry.filePath);
		if (!roundData) continue;
		roundScores.set(roundFile, {
			fileName: roundFile,
			data: roundData,
			bestScore: entry.similarity,
			semanticScore: entry.semanticScore,
			bm25Score: entry.bm25Score,
		});
	}

	return Array.from(roundScores.values()).sort((a, b) => b.bestScore - a.bestScore);
}

export function collectSearchRoundScores(
	index: readonly IndexEntry[],
	queryVec: number[],
	readRound: (filePath: string) => RoundData | null,
	options: {
		bm25Scores?: ReadonlyMap<string, number>;
		fuse?: boolean;
		minSimilarity?: number;
	} = {},
): SearchRoundScore[] {
	return collectSearchRoundScoresWithVector(index, () => queryVec, readRound, options);
}

export function collectMultiModelSearchRoundScores(
	index: readonly IndexEntry[],
	queryVectorsByModel: ReadonlyMap<string, number[]>,
	fallbackModel: string,
	readRound: (filePath: string) => RoundData | null,
	options: {
		bm25Scores?: ReadonlyMap<string, number>;
		fuse?: boolean;
		minSimilarity?: number;
	} = {},
): SearchRoundScore[] {
	return collectSearchRoundScoresWithVector(
		index,
		(entry) => {
			const model = entry.model ?? fallbackModel;
			return queryVectorsByModel.get(model) ?? null;
		},
		readRound,
		options,
	);
}

/** Budget scalar for the hybrid hook (issue #170 R1.F2): the lexical confidence of the raw
 * BM25 scores folded with the best relevanceScore among gate-admissible rounds, so a lexically
 * weak top-fused round cannot collapse the budget when a later round has strong cosine. */
export function hybridBudgetScalar(
	scoredRounds: readonly SearchRoundScore[],
	lexicalConf: number,
	minSimilarity = 0.3,
): number {
	// Issue #170 R2.F3: with no admissible rounds the budget collapses to 0 — a search that
	// retrieved nothing injects nothing, even when lexical confidence alone is high.
	let best = 0;
	for (const round of scoredRounds) {
		const relevance = round.relevanceScore ?? round.bestScore;
		if (relevance >= minSimilarity || round.lexicalTopRank === true) best = Math.max(best, relevance);
	}
	return best;
}

export function computeContextBudget(
	bestScore: number,
	contextWindow = 128_000,
	minSimilarity = 0.3,
	minBudget = 2000,
	budgetRatio = DEFAULT_CONTEXT_BUDGET_RATIO,
): number {
	// Guard small windows: ratio × window can fall below minBudget, which would
	// invert the curve (higher relevance → smaller budget). Keep it monotonic.
	const maxBudget = Math.max(minBudget, Math.floor(budgetRatio * contextWindow));
	const t = Math.max(0, Math.min(1, (bestScore - minSimilarity) / (1 - minSimilarity)));
	return Math.floor(minBudget + t * (maxBudget - minBudget));
}

/**
 * Recency list budget: flat ratio × window (no score scaling — the list is
 * always injected, unlike the score-scaled relevance budget). Same small-window
 * floor as the relevance min budget (issue #106).
 */
export function computeRecencyBudget(
	contextWindow = 128_000,
	budgetRatio = DEFAULT_CONTEXT_BUDGET_RATIO,
	minBudget = 2000,
): number {
	return Math.max(minBudget, Math.floor(budgetRatio * contextWindow));
}

/**
 * Select relevance rounds under a hard entry cap and token budget (issue #107 F1).
 * The previous round is deliberately NOT special-cased here — it belongs to the
 * recency list, which is built independently of the search outcome; appending it
 * here used to let the list exceed `maxEntries` and dodge `budgetTokens`.
 *
 * Gate semantics (issue #162): admission reads _relevanceScore_ (cosine ≥
 * minSimilarity with lexical top-5 admission folded in at fusion), never the
 * RRF _fusedScore_ (C2). A below-gate round is skipped without breaking the
 * scan, so later admitted rounds still appear. Iteration order is the input
 * list's own order (fusedScore order for hybrid results).
 */
export function selectContextRounds(
	scoredRounds: readonly SearchRoundScore[],
	options: {
		minSimilarity?: number;
		budgetTokens: number;
		estimateTokensFn?: (text: string) => number;
		/** Hard cap on selected entries (default 20, issue #106). */
		maxEntries?: number;
		/** Fixed overhead (section header, preamble) charged up-front. */
		reservedTokens?: number;
		/** Truncation applied to entry prompts — cost must match rendered entries. */
		truncation?: PromptTruncationOptions;
		/** Size-tag source — must be the same fn the renderer passes to
		 * buildRelevanceList, so the rendered ` | 12.34KB` suffix is charged to
		 * the budget, not just injected (issue #107 F4). Defaults to no tag. */
		getRoundSizeFn?: (fileName: string) => string | null;
	} = { budgetTokens: 2000 },
): SearchRoundScore[] {
	const minSimilarity = options.minSimilarity ?? 0.3;
	const estimateTokensFn = options.estimateTokensFn ?? estimateTokens;
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_RELEVANCE_ENTRIES;
	const truncation = options.truncation ?? DEFAULT_PROMPT_TRUNCATION;
	const selectedRounds: SearchRoundScore[] = [];
	// Budget accounting covers what is actually injected: each round is charged
	// the rendered entry (truncated prompt + entry header + tool summary + size
	// tag), not its full on-disk content (issue #106; size-tag charging: #107 F4).
	let usedTokens = options.reservedTokens ?? 0;

	for (const round of scoredRounds) {
		if (selectedRounds.length >= maxEntries) break;
		// Hybrid results carry fusedScore/relevanceScore; non-hybrid callers keep
		// the cosine-scaled bestScore gate (C6 — unchanged paths).
		const relevance = round.relevanceScore ?? round.bestScore;
		if (relevance < minSimilarity && round.lexicalTopRank !== true) continue;
		const sizeStr = options.getRoundSizeFn?.(round.fileName) ?? undefined;
		const renderedEntry = buildRelevanceEntry(
			selectedRounds.length + 1,
			{ fileName: round.fileName, bestScore: round.bestScore, data: round.data },
			truncation,
			sizeStr,
		).join("\n");
		const roundTokens = estimateTokensFn(renderedEntry);
		if (usedTokens + roundTokens > options.budgetTokens) break;
		selectedRounds.push(round);
		usedTokens += roundTokens;
	}

	return selectedRounds;
}

export function renderSearchInteractionsToolResult(
	sorted: readonly SearchRoundScore[],
	threshold: number,
	getRoundSizeFn: (fileName: string) => string | null,
	getAnnotationFn?: (fileName: string) => string | null,
): SearchInteractionsToolResult {
	if (sorted.length === 0) {
		return {
			content: [{ type: "text", text: "No matching turns found in the index." }],
			details: {},
		};
	}

	const lines: string[] = [];
	let count = 0;
	for (const round of sorted) {
		if (count >= 5) break;
		// Gate on relevanceScore (hybrid) / bestScore (non-hybrid); never on the
		// RRF fusedScore (C2). Below-gate rounds are skipped, not fatal (EXT-5a):
		// later admitted rounds still render until the top-5 cap or list end.
		const relevance = round.relevanceScore ?? round.bestScore;
		if (relevance < threshold && round.lexicalTopRank !== true) continue;
		count++;
		const toolStr =
			round.data.toolCallCount != null && round.data.toolCallCount > 0
				? ` | ${round.data.toolCallCount} tools (${(round.data.toolCallNames ?? []).join(", ")})`
				: round.data.toolCallCount === 0
					? " | 0 tools (discussion only)"
					: "";

		const roundSizeStr = getRoundSizeFn(round.fileName);
		const sizeTag = roundSizeStr ? ` | ${roundSizeStr}` : "";
		lines.push(`--- Round ${round.fileName} (score: ${round.bestScore.toFixed(3)}${toolStr}${sizeTag}) ---`);

		const annotation = getAnnotationFn?.(round.fileName);
		if (annotation) lines.push(annotation);

		lines.push(`User: ${round.data.userPrompt}`);

		if (
			round.data.toolCallCount != null &&
			round.data.toolCallCount > 0 &&
			round.data.toolCalls &&
			round.data.toolCalls.length > 0
		) {
			const turnLines = round.data.toolCalls.map((tc: ToolCallDetail) => {
				const sourceText = tc.result_full ?? tc.result_summary ?? "";
				const sizeLabel = sourceText.length > 0 ? formatFileSize(Buffer.byteLength(sourceText, "utf-8")) : null;
				const sizeTag = sizeLabel ? ` (${sizeLabel})` : "";
				return `  Turn ${tc.index}: ${tc.name}${sizeTag} — [REDACTED: use get_tool_details("${round.fileName}", ${tc.index}) to expand.]`;
			});
			lines.push("--- Agent turns (all tool calls redacted — use get_tool_details to expand) ---");
			lines.push(...turnLines);
		} else if (round.data.toolCallCount === 0) {
			lines.push("--- Agent turns ---");
			lines.push("  (no tool calls — discussion only)");
		}

		lines.push(`Assistant: ${round.data.responseSequence}`);
		lines.push("");
	}

	if (count === 0) {
		return {
			content: [
				{
					type: "text",
					text: `No relevant rounds found (best score: ${sorted[0].bestScore.toFixed(3)}).`,
				},
			],
			details: {},
		};
	}

	return {
		content: [{ type: "text", text: `Found ${count} relevant rounds:\n\n${lines.join("\n")}` }],
		details: { matched: count, topScore: sorted[0].bestScore },
	};
}
