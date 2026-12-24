/**
 * semblr — Retrieval-Augmented Context Assembly
 *
 * At agent_end: save the completed round to .pi/rounds/ and embed it.
 * At context: embed the current user prompt, query the vector index,
 *             inject the top-matching rounds as context for the LLM.
 *
 * Replaces flashback-amnesia.ts — no wiping, just smart retrieval.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { defaultAgentEndPersistFs, persistAgentEndRound, type WriteGapGate } from "../lib/agent-end-persist.ts";
import { normalizeBm25Scores, roundTextForBm25 } from "../lib/bm25-index.ts";
import { type Bm25Store, loadOrRebuildBm25StoreForRead, openBm25StoreWithImport } from "../lib/bm25-store.ts";
import {
	buildCheckpointSectionContent,
	buildContextPreamble,
	buildFinalResponseContract,
	buildFollowUpSectionContent,
	buildGroupedRecencyList,
	buildRelevanceList,
	buildSessionArchitecture,
	buildWorkingMemorySection,
	RELEVANCE_LIST_HEADER,
	splitCommandArgs,
} from "../lib/context-format.ts";
import {
	assembleContextPrefix,
	prepareContextMessages,
	shouldDropEmbedding,
	shouldDropRelevanceList,
	stripEnvPreamble,
} from "../lib/context-messages.ts";
import { embedRound } from "../lib/embed-round.ts";
import { embedText, getApiKey } from "../lib/embedding-client.ts";
import { assignToGroup, formatGroupStats } from "../lib/grouping.ts";
import { ownSqliteArtifactPath } from "../lib/index-sqlite.ts";
import { ensureOwnIndexArtifact } from "../lib/index-sqlite-adopt.ts";
import {
	countIndexedRoundsSqlite,
	distinctIndexModelsSqlite,
	indexStoreHasRowsSqlite,
	loadIndexSqliteMerged,
	queryIndexSqliteRounds,
} from "../lib/index-sqlite-query.ts";
import { appendIndexRowToSqlite, readIndexSqliteLabelMetadata } from "../lib/index-sqlite-write.ts";
import { buildSessionStartStatus, countUniqueIndexedRounds, type IndexEntry } from "../lib/index-storage.ts";
import { createRecoveryIndexDeps } from "../lib/recovery-index-deps.ts";
import {
	applyMessageEndToState,
	buildAgentEndChainEntry,
	buildPromptEmbeddingInput,
	embeddingMaxTokensToResponseBytes,
	getRelatedParentIdFromGroup,
	type MessageEndProcessingState,
} from "../lib/round-capture.ts";
import { buildCheckpointSummaryText, type RoundData } from "../lib/round-data.ts";
import { getRoundFileSize, readRoundFileFromDir as readRoundFileFromDirLib, readRoundJson } from "../lib/round-io.ts";
import {
	loadRoundDataForToolDetails,
	renderRoundDetailsToolResult,
	renderToolDetailsToolResult,
	type ToolDetailsParams,
} from "../lib/round-tool-results.ts";
import {
	collectMultiModelSearchRoundScores,
	computeContextBudget,
	computeRecencyBudget,
	getIndexEmbeddingModels,
	normalizeSearchInteractionsParams,
	prepareMultiModelQueryVectors,
	renderSearchInteractionsToolResult,
	type SearchInteractionsParams,
	type SearchRoundScore,
	selectContextRounds,
} from "../lib/search-interactions.ts";
import {
	appendToolIndexRows,
	buildToolIndexRows,
	loadToolIndex,
	ownToolIndexPath,
	searchToolIndex,
} from "../lib/search-tools.ts";
import { loadSemblrConfig, type SemblrConfig } from "../lib/semblr-config.ts";
import { runStartupBackfill } from "../lib/startup-backfill.ts";
import type { CheckpointSummary, ToolCallDetail } from "../lib/state.ts";
import { contextCacheStore, contextCacheValid, createRound, createSession } from "../lib/state.ts";
import {
	flushStatsFile,
	formatChainReadStatsReport,
	loadStatsFile,
	recordPresented,
	recordRead,
} from "../lib/stats.ts";
import { estimateMessagesTokens, estimateTokens } from "../lib/tokens.ts";
import { normalize } from "../lib/vector.ts";
import {
	addSlot,
	deleteSlot,
	formatMiniMemSlot,
	getAndDeleteSlot,
	getSlot,
	updateSlot,
} from "../lib/working-memory.ts";

export {
	assembleContextPrefix,
	countWordsInMessageContent,
	extractContextPrompt,
	prepareContextMessages,
	shouldDropEmbedding,
	shouldDropRelevanceList,
	startsWithEnvironmentPreamble,
} from "../lib/context-messages.ts";
export { embedText, getApiKey } from "../lib/embedding-client.ts";
export {
	buildSessionStartStatus,
	countUniqueIndexedRounds,
} from "../lib/index-storage.ts";
export type {
	BuildContext,
	ContextProvider,
	ProviderBudget,
	ProviderBudgetHints,
	ProviderRegistry,
	RegistrationResult,
	RegistrationStatus,
	RenderedSection,
	RenderResult,
	RenderStatus,
	SectionsView,
} from "../lib/provider-contract.ts";
export {
	API_VERSION,
	createProviderRegistry,
	isValidProviderIdentity,
	registerProvider,
	renderProviders,
	SUPPORTED_API_VERSIONS,
} from "../lib/provider-contract.ts";
export type { MessageEndProcessingState } from "../lib/round-capture.ts";
export {
	applyMessageEndToState,
	buildAgentEndChainEntry,
	buildAgentEndEmbeddingTexts,
	buildAgentEndRoundData,
	buildAgentEndToolSummary,
	buildPromptEmbeddingInput,
	extractAgentEndResponseText,
	extractAgentEndUserPrompt,
	getAgentEndParentId,
	getRelatedParentIdFromGroup,
} from "../lib/round-capture.ts";
export type { RoundData } from "../lib/round-data.ts";
export { readRoundFileFromDir } from "../lib/round-io.ts";
export {
	buildRoundAssistantOutput,
	collapseRoundDetails,
	formatRoundToolMeta,
	loadRoundDataForToolDetails,
	renderRoundDetailsToolResult,
	renderToolDetailsToolResult,
} from "../lib/round-tool-results.ts";
export {
	collectSearchRoundScores,
	computeContextBudget,
	normalizeSearchInteractionsParams,
	renderSearchInteractionsToolResult,
	selectContextRounds,
} from "../lib/search-interactions.ts";

// ─────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────

const SEMBLR_CONFIG = loadSemblrConfig();
const ROUNDS_DIR = SEMBLR_CONFIG.roundsDir;
// Issue #159 (unit-004): the BM25 read and write paths serve the host's own
// SQLite store (index.bm25.<hostId>.sqlite); the legacy JSON path constant
// is deleted with the legacy reader in unit-005.
const TOOLS_INDEX_PATH = ownToolIndexPath(ROUNDS_DIR, SEMBLR_CONFIG.hostId);
const SEMBLR_DIR = path.dirname(ROUNDS_DIR);
const STATS_PATH = path.join(SEMBLR_DIR, "chain-read-stats.json");
const EMBEDDING_RESPONSE_MAX_BYTES = embeddingMaxTokensToResponseBytes(SEMBLR_CONFIG.embeddingMaxTokens);

// ◈ Causal-chain read statistics — global, never injected into context
//   Tracks all 5 causal-chain display positions (1-5, where 1 = most recent round).
//   Flushed atomically at agent_end. NOT reset on /new.
const TRACK_POSITIONS = 5; // hard-coded per user request — re-evaluate if readRate on any position > 50%
const statsState = loadStatsFile(STATS_PATH);
// Hashes presented at each display position (1-5) in the current context.
// Set in context hook, consumed by recordRead / recordPresented.
// Index 0 = display position 1 (most recent), index 4 = display position 5 (oldest).
const statsPresentedHashes: (string | null)[] = [null, null, null, null, null];

// Collapsed-only mode. All rounds are injected via the Recency and Relevance Lists.
// Use get_round_details() to expand. The Recency List contains the in-memory causal
// chain from the current session; the Relevance List contains semantically similar
// rounds from all past sessions.

// ─────────────────────────────────────────────
// Session — state that survives between rounds within the same session.
// Reset at session_start.
// ─────────────────────────────────────────────

let session = createSession();
let round = createRound();

const SEMBLR_GROUP_THRESHOLD = SEMBLR_CONFIG.groupThreshold;

/** Injection clamp for recency/relevance list prompts (issue #106): keep head+tail, elide the middle. */
const PROMPT_TRUNCATION = {
	headChars: SEMBLR_CONFIG.contextPromptHeadChars,
	tailChars: SEMBLR_CONFIG.contextPromptTailChars,
};

/** Embedding-input noise cleanup (issue #106 Stage 1): collapse large code fences / JSON dumps / repetition runs. */
const PROMPT_NOISE_CLEANUP = {
	fenceMaxChars: SEMBLR_CONFIG.promptNoiseFenceMaxChars,
	jsonMaxChars: SEMBLR_CONFIG.promptNoiseJsonMaxChars,
	repeatMaxChars: SEMBLR_CONFIG.promptNoiseRepeatMaxChars,
};

/** Checkpoint embedding text lives in the shared core (lib/round-data.ts, F7 PR !131). */

// Context formatting helpers live in lib/context-format.ts.

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

/** Stat a round file and return its formatted size string, or null on failure. */
function getRoundSize(fileName: string): string | null {
	return getRoundFileSize(ROUNDS_DIR, fileName);
}

// formatCollapsedIndex removed — replaced by buildGroupedRecencyList / buildRelevanceList / buildContextPreamble

/**
 * Post-embedding tail: update round.json with the embedding vector,
 * run semantic grouping, and optionally backfill relatedParentId.
 * Shared by both the skip-prompt-embedding and full-embedding paths
 * in agent_end. Only the embedding vector and status message differ.
 */
function finalizeRoundEmbedding({
	roundPath,
	embeddingVec,
	needsFollowup,
}: {
	roundPath: string;
	embeddingVec: number[];
	needsFollowup: boolean;
}): number {
	// Atomic update of round.json with the embedding vector
	const existing = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
	existing.promptEmbedding = embeddingVec;
	fs.writeFileSync(roundPath + ".tmp." + process.pid, JSON.stringify(existing, null, 2));
	fs.renameSync(roundPath + ".tmp." + process.pid, roundPath);

	// Assign to a semantic group.
	// If this round is tagged needsFollowup, remember the group index so
	// the next round is auto-assigned to the same group without semantic matching.
	const roundEntry = session.causalChain[session.causalChain.length - 1];
	const groupIdx = assignToGroup(
		session.roundGroups,
		roundEntry,
		embeddingVec,
		SEMBLR_GROUP_THRESHOLD,
		needsFollowup ? session.lastFollowupGroupIdx : null,
	);
	if (needsFollowup) {
		session.lastFollowupGroupIdx = groupIdx;
	}

	// Find the most recent round in the same group *before* this round
	const group = session.roundGroups[groupIdx];
	const relatedParentId = getRelatedParentIdFromGroup(group, roundEntry);
	if (relatedParentId) {
		// Re-read, update, re-write atomically
		try {
			const updated = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
			updated.relatedParentId = relatedParentId;
			fs.writeFileSync(roundPath + ".tmp." + process.pid, JSON.stringify(updated, null, 2));
			fs.renameSync(roundPath + ".tmp." + process.pid, roundPath);
		} catch {
			/* best-effort */
		}
	}

	return groupIdx;
}

/**
 * Check if the last round has `needsFollowup: true`. If so, build a
 * follow-up section and clear the flag atomically.
 * Returns null if no follow-up is needed.
 */
function buildFollowUpContext(fileName: string): string | null {
	const round = readRoundJson(ROUNDS_DIR, fileName);
	if (!round?.needsFollowup) return null;
	return buildFollowUpSectionContent(
		fileName,
		(round.userPrompt as string) ?? "",
		(round.responseSequence as string) ?? "",
	);
}

/**
 * Issue #149 / #158 (unit-009): the extension's merged index read — startup,
 * TUI counts, and search all see rows from every host's SQLite artifact;
 * an empty artifact set yields an empty index without error. Exported as the
 * test seam for the extension's read surface (mirrors the appendIndexRowToSqlite
 * write seam).
 */
export function loadMergedIndex(roundsDir: string = ROUNDS_DIR): IndexEntry[] {
	return loadIndexSqliteMerged(roundsDir, { configuredHostId: SEMBLR_CONFIG.hostId });
}

function readRoundFile(filePath: string): RoundData | null {
	return readRoundFileFromDirLib(filePath, ROUNDS_DIR);
}

let lastRoundFileName: string | null = null; // tracks the most recent saved round (process-local)
// F1 (PR !131 round 3): gap-free write ordering — once a round write fails, no
// later round is persisted ahead of it in this process; a fresh process starts
// with a clean gate and the startup backfill recovers the blocked rounds.
const writeGapGate: WriteGapGate = { blockedBy: null };
// Used in context hook to gate follow-up injection: checks metadata + in-memory state
function needsFollowupInjection(fileName: string): boolean {
	const round = readRoundJson(ROUNDS_DIR, fileName);
	return round?.needsFollowup === true && !session.injectedFollowupRounds.has(fileName);
}

/** Check if the last round has a checkpoint summary that hasn't been injected yet. */
function needsCheckpointInjection(fileName: string): boolean {
	const round = readRoundJson(ROUNDS_DIR, fileName);
	return round?.summary != null && !session.injectedCheckpointRounds.has(fileName);
}

/** Build the checkpoint injection section for context. */
function buildCheckpointContext(fileName: string): string | null {
	const round = readRoundJson(ROUNDS_DIR, fileName);
	if (!round?.summary) return null;
	return buildCheckpointSectionContent(fileName, round.summary as CheckpointSummary);
}

// Per-agent accumulation state now lives in `round` object (createRound()).
// Reset at each agent_start.

// Thread-local pending tool call IDs — cleared per tool call, not per round
const _agentPendingToolCallIds: Map<string, ToolCallDetail> = new Map(); // toolCallId → partial detail

// Exported as a test seam: the EXT-1 ordering regression (PR-174 F1) drives
// the production append — the extension's first write must adopt, not strand.
export function appendToIndex(filePath: string, vector: number[], model?: string, embeddingInputHash?: string) {
	// Issue #158 (unit-009): live appends land in the host's own SQLite
	// artifact (`index.<hostId>.sqlite`) — D-006 upsert idempotency, D-025 (a
	// foreign artifact is never opened for write). The CSV append path is
	// retired by the unit-010 teardown.
	// PR-174 F1: route through the adopt-and-convert importer first — this
	// append can be the host's first write, and an artifact created bare here
	// (no import_marker) would strand a legacy CSV corpus forever (EXT-1:
	// extension-append-first, script-second).
	ensureOwnIndexArtifact(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId });
	appendIndexRowToSqlite(
		ROUNDS_DIR,
		{ filePath, vector, model, embeddingInputHash },
		{ configuredHostId: SEMBLR_CONFIG.hostId },
	);
}

// Issue #159 (unit-004): BM25 reads AND writes go through the host's own
// SQLite store. PR-177 F1 (opener separation): the read path and the write
// path use SEPARATE openers —
// - reads open through the read/rebuild opener: an absent, empty, or corrupt
//   store rebuilds from the round files; incomplete non-empty coverage is
//   reconciled from readable round files; the legacy JSON is never parsed on
//   the read path, and a complete healthy artifact is never rewritten here;
// - writes open through the write/import opener: the host's first write runs
//   the one-time legacy-JSON import (the import marker makes later calls a
//   no-op).
let bm25Store: Bm25Store | null = null;
let bm25ReadStore: Bm25Store | null = null;

/** The write/import opener — the host's first write runs the one-time legacy-JSON import. */
function getBm25Store(): Bm25Store {
	bm25Store ??= openBm25StoreWithImport(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId });
	return bm25Store;
}

/**
 * The read/rebuild opener — rebuilds absent/empty/corrupt stores and reconciles
 * incomplete coverage; never imports legacy JSON.
 */
function getBm25ReadStore(): Bm25Store {
	bm25ReadStore ??= loadBm25ReadStore();
	return bm25ReadStore;
}

/**
 * Exported test seam (PR-177 F1): the extension's read-path BM25 opener for
 * a rounds directory — the absent/empty/corrupt rebuild and incomplete-coverage
 * reconciliation semantics the context hook and the search tool read through,
 * and nothing else: the
 * legacy JSON is never parsed here. Mirrors `loadMergedIndex`: the rounds
 * directory and host id are parameters; the defaults are production.
 */
export function loadBm25ReadStore(roundsDir: string = ROUNDS_DIR, hostId: string = SEMBLR_CONFIG.hostId): Bm25Store {
	return loadOrRebuildBm25StoreForRead(roundsDir, { configuredHostId: hostId });
}

function upsertRoundInBm25Index(fileName: string, roundData: RoundData): void {
	getBm25Store().upsert(fileName, roundTextForBm25(roundData));
}

export function embeddingClientDeps(ctx: ExtensionContext, embeddingModel = SEMBLR_CONFIG.embeddingModel) {
	return {
		config: { ...SEMBLR_CONFIG, embeddingModel },
		modelRegistry: ctx.modelRegistry,
	};
}

// ────────────────────────────────────────────
// Injection query vectors (issue #153) — one query vector per embedding model
// present in the merged index, extracted from the context hook so the
// per-model scoring surface is testable without the pi harness. The configured
// model reuses the exact cached query vector (never re-normalized —
// re-normalizing a unit vector drifts the cached vector, assumption A-2);
// foreign models embed the same derived input through their own client deps
// and are cached per prompt next to lastContextVec. A foreign model whose
// embedding rejects is omitted from the map — the scoring pass skips its rows
// (the tool path's failedModels semantics). The configured model's embed is
// not settled: its rejection throws out of this seam, and the context hook
// degrades the injection path to recency-only.
// ────────────────────────────────────────────

/** The cache fields the injection query-vector seam reads and mutates on RoundState. */
export interface InjectionQueryCache {
	lastContextUserPrompt: string | null;
	lastContextVec: number[];
	lastContextForeignVecs: Map<string, number[]>;
	promptVec: number[] | null;
	promptVecHash: string | null;
}

export interface InjectionScoringParams {
	/** The user prompt as the hook sees it (carries the env preamble). */
	userPrompt: string;
	/** The env preamble the hook added — stripped before deriving the embedding input. */
	envPreamble: string;
	/**
	 * The merged index rows the JS scoring path scores. Optional: the SQL
	 * retrieval path never needs materialized rows — PR-174 F2 keeps the
	 * production caller off this field entirely.
	 */
	index?: readonly IndexEntry[];
	/**
	 * The embedding models present in the store (PR-174 F2: the
	 * `SELECT DISTINCT model` aggregate surface). When provided, the model
	 * set comes from here instead of being derived from materialized
	 * `index` rows.
	 */
	indexModels?: readonly string[];
	/** The model injection queries with by default. */
	configuredModel: string;
	/** Embeds the derived embedding input for one model. */
	embedQuery: (embeddingInput: string, model: string) => Promise<number[]>;
	readRound: (filePath: string) => RoundData | null;
	bm25Scores?: ReadonlyMap<string, number>;
	semanticWeight?: number;
	/**
	 * Round-level retrieval (issue #158 unit-015): when set, the injection
	 * path scores through the SQLite round-level surface — SQL groups by
	 * round file and the LIMIT counts DISTINCT ROUNDS — instead of scoring
	 * the materialized `index` in JS. The budget is in rounds, so a round
	 * carrying many rows cannot eat it. `roundsLimit` is the maximum number
	 * of retrieved rounds; `scopeRoundFiles` restricts retrieval to those
	 * round files. When absent, the JS scoring path runs (the pre-#158
	 * behavior; the #153 test seam drives it).
	 */
	retrieval?: {
		roundsLimit: number;
		scopeRoundFiles?: ReadonlySet<string>;
		/** Rounds directory the SQL retrieval reads; defaults to `ROUNDS_DIR` (tests inject a fixture dir). */
		roundsDir?: string;
	};
}

export async function scoreInjectionRounds(
	cache: InjectionQueryCache,
	params: InjectionScoringParams,
): Promise<SearchRoundScore[]> {
	const models = params.indexModels
		? [...params.indexModels]
		: getIndexEmbeddingModels(params.index ?? [], params.configuredModel);
	const promptCacheHit = params.userPrompt === cache.lastContextUserPrompt;

	// Derive the embedding input once over the SAME preprocessing domain as the
	// stored :prompt rows (issue #107 F3): buildPromptEmbeddingInput over the
	// env-preamble-stripped prompt. Lazily — only when an embedding is needed.
	let derived: { text: string; hash: string } | null = null;
	const getDerived = () => {
		if (derived === null) {
			derived = buildPromptEmbeddingInput(
				stripEnvPreamble(params.userPrompt, params.envPreamble),
				PROMPT_NOISE_CLEANUP,
				SEMBLR_CONFIG.embeddingMaxTokens,
			);
		}
		return derived;
	};

	const queryVectors = new Map<string, number[]>();

	// Configured model: reuse the exact cached query vector, or embed once per
	// user prompt. The derivation is byte-identical to agent_end's :prompt
	// embedding input, which is what makes the round.promptVec stash exactly
	// reusable (hash-gated).
	if (promptCacheHit) {
		queryVectors.set(params.configuredModel, cache.lastContextVec);
	} else {
		cache.lastContextForeignVecs = new Map();
		const { text, hash } = getDerived();
		const queryVec = normalize(await params.embedQuery(text, params.configuredModel));
		cache.lastContextUserPrompt = params.userPrompt;
		cache.lastContextVec = queryVec;
		cache.promptVecHash = hash;
		// Stash for agent_end to reuse (saves 1 embedding call per round)
		cache.promptVec = queryVec;
		queryVectors.set(params.configuredModel, queryVec);
	}

	// Foreign models: embed the same derived input per model, cached per prompt.
	// A rejection omits the model — its rows are skipped by the scoring pass.
	const foreignModels = models.filter((model) => model !== params.configuredModel);
	const missingForeign = foreignModels.filter((model) => !cache.lastContextForeignVecs.has(model));
	if (missingForeign.length > 0) {
		const { text } = getDerived();
		const results = await Promise.allSettled(
			missingForeign.map(async (model) => [model, normalize(await params.embedQuery(text, model))] as const),
		);
		for (let i = 0; i < results.length; i++) {
			const result = results[i];
			if (result.status === "fulfilled") {
				cache.lastContextForeignVecs.set(result.value[0], result.value[1]);
			}
		}
	}
	for (const model of foreignModels) {
		const vec = cache.lastContextForeignVecs.get(model);
		if (vec) queryVectors.set(model, vec);
	}

	// Round-level retrieval (issue #158 unit-015): the budget is pushed into
	// SQL — the store returns at most `retrieval.roundsLimit` DISTINCT ROUNDS
	// (best row per round), so a round with many rows cannot starve the
	// injection budget. Without `retrieval`, the JS scoring path over the
	// materialized index runs (the pre-#158 behavior).
	if (params.retrieval) {
		const semanticWeight =
			params.bm25Scores && params.bm25Scores.size > 0 ? Math.max(0, Math.min(1, params.semanticWeight ?? 0.7)) : 1;
		const scoredRounds: SearchRoundScore[] = [];
		for (const round of queryIndexSqliteRounds(params.retrieval.roundsDir ?? ROUNDS_DIR, queryVectors, {
			limit: params.retrieval.roundsLimit,
			scopeRoundFiles: params.retrieval.scopeRoundFiles,
		})) {
			// The round's content lives at the round FILE (the label-stripped
			// path), not at the labeled row path.
			const data = params.readRound(round.roundFile);
			if (!data) continue;
			const bm25Score = params.bm25Scores?.get(round.roundFile) ?? 0;
			const similarity = semanticWeight * round.similarity + (1 - semanticWeight) * bm25Score;
			scoredRounds.push({
				fileName: round.roundFile,
				data,
				bestScore: similarity,
				semanticScore: round.similarity,
				bm25Score,
			});
		}
		scoredRounds.sort((a, b) => b.bestScore - a.bestScore);
		return scoredRounds;
	}

	return collectMultiModelSearchRoundScores(
		params.index ?? [],
		queryVectors,
		params.configuredModel,
		params.readRound,
		{
			bm25Scores: params.bm25Scores,
			semanticWeight: params.semanticWeight,
		},
	);
}

function extensionRoot(): string {
	// src/semblr.ts -> project root. __dirname is available in pi's jiti runtime.
	return path.resolve(__dirname, "..");
}

export function getImportClaudeArgumentCompletions(prefix: string): Array<{ value: string; label: string }> | null {
	const options = ["--dry-run", "--include-sidechains", "--limit"];
	const matches = options.filter((opt) => opt.startsWith(prefix));
	return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

export function buildImportClaudeCommandPlan(args: string, root: string) {
	const parsedArgs = splitCommandArgs(args);
	return {
		root,
		script: path.resolve(root, "scripts", "import-claude-code.ts"),
		parsedArgs,
		statusText: `🧠 importing Claude Code history ${parsedArgs.join(" ")}`.trim(),
		startNotification: `Starting Claude Code import${parsedArgs.length ? ` (${parsedArgs.join(" ")})` : ""}...`,
	};
}

export function buildImportClaudeSpawnRequest(
	root: string,
	script: string,
	parsedArgs: readonly string[],
	apiKey: string | null,
	env: Record<string, string | undefined> = process.env,
	config: SemblrConfig = SEMBLR_CONFIG,
) {
	const childEnv: Record<string, string | undefined> = {
		...env,
		...(apiKey ? { OPENROUTER_API_KEY: apiKey } : {}),
		SEMBLR_ROUNDS_DIR: config.roundsDir,
		SEMBLR_EMBEDDING_PROVIDER: config.embeddingProvider,
		SEMBLR_EMBEDDING_MODEL: config.embeddingModel,
		SEMBLR_EMBEDDING_MAX_TOKENS: String(config.embeddingMaxTokens),
		...(config.embeddingApiUrl ? { SEMBLR_EMBEDDING_API_URL: config.embeddingApiUrl } : {}),
		SEMBLR_GROUP_THRESHOLD: String(config.groupThreshold),
		SEMBLR_MIN_SIMILARITY: String(config.minSimilarity),
		SEMBLR_EMBED_TIMEOUT: String(config.embedTimeoutMs),
		SEMBLR_EMBED_RETRIES: String(config.embedMaxRetries),
		SEMBLR_EMBED_BACKOFF: String(config.embedBackoffMs),
	};
	return {
		command: "npx",
		args: ["tsx", script, ...parsedArgs],
		options: {
			cwd: root,
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
		},
	};
}

export function appendImportClaudeOutputTail(current: string, chunk: unknown, limit = 4000): string {
	const next = current + String(chunk);
	return next.length > limit ? next.slice(-limit) : next;
}

export function extractImportClaudeStatusLine(chunk: unknown): string | null {
	const lastLine = String(chunk).trim().split("\n").filter(Boolean).pop();
	return lastLine ? lastLine.slice(0, 120) : null;
}

export function combineImportClaudeOutput(stdout: string, stderr: string): string {
	return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
}

export function buildImportClaudeCompletionReport(code: number | null, output: string) {
	const tail = output.split("\n").slice(-8).join("\n");
	if (code === 0) {
		return {
			statusText: "🧠 Claude Code import complete",
			notification: `Claude Code import complete${tail ? `:\n${tail}` : ""}`,
			level: "info" as const,
		};
	}
	return {
		statusText: `🧠 Claude Code import failed (${code})`,
		notification: `Claude Code import failed (${code})${tail ? `:\n${tail}` : ""}`,
		level: "error" as const,
	};
}

// ─────────────────────────────────────────────
// Extension
// ─────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerCommand("semblr:import-claude", {
		description:
			"Import Claude Code history into Semblr (/semblr:import-claude --dry-run, --limit N, --include-sidechains)",
		getArgumentCompletions: getImportClaudeArgumentCompletions,
		handler: async (args, ctx) => {
			const root = extensionRoot();
			const { script, parsedArgs, statusText, startNotification } = buildImportClaudeCommandPlan(args, root);
			if (!fs.existsSync(script)) {
				ctx.ui.notify(`Semblr import script not found: ${script}`, "error");
				return;
			}

			ctx.ui.setStatus("semblr", statusText);
			ctx.ui.notify(startNotification, "info");

			const apiKey = await getApiKey(ctx, { config: SEMBLR_CONFIG });
			const spawnRequest = buildImportClaudeSpawnRequest(root, script, parsedArgs, apiKey);
			const child = spawn(spawnRequest.command, spawnRequest.args, spawnRequest.options);

			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => {
				stdout = appendImportClaudeOutputTail(stdout, chunk);
			});
			child.stderr.on("data", (chunk) => {
				stderr = appendImportClaudeOutputTail(stderr, chunk);
				const lastLine = extractImportClaudeStatusLine(chunk);
				if (lastLine) ctx.ui.setStatus("semblr", `🧠 ${lastLine}`);
			});

			const code = await new Promise<number | null>((resolve) => {
				child.on("close", resolve);
			});

			const output = combineImportClaudeOutput(stdout, stderr);
			const report = buildImportClaudeCompletionReport(code, output);
			ctx.ui.setStatus("semblr", report.statusText);
			ctx.ui.notify(report.notification, report.level);
		},
	});

	// ────────────────────────────────────────────
	// 1. context — assemble context from round repository
	// ────────────────────────────────────────────

	/** Compute the context-size warning level based on non-system tokens.
	 *  Returns 0 (no warning), 1 (70% threshold), 2 (85%), or 3 (100%+).
	 *  The warning is appended after currentMessages (last thing the LLM
	 *  sees, minimal KV-cache disruption).
	 *
	 *  Cache coherence: the prefix is snapshotted WITHOUT the warning (to
	 *  keep the KV-cache hit across tool turns). On every call, the warning
	 *  is ALWAYS re-appended when level > 0 — NOT just on escalation. This
	 *  guarantees the warning never silently drops when the cache is reused.
	 *  See https://github.com/vhallac/semblr/issues/72 */
	function applyContextSizeWarning(
		prefixMessages: unknown[],
		currentMsgs: unknown[],
		systemMsg: unknown | null,
	): unknown[] {
		const threshold = SEMBLR_CONFIG.summaryThresholdExtra;
		if (threshold <= 0) return [...prefixMessages, ...currentMsgs];

		// Measure all messages including current (this is what the LLM will see)
		const allMessages = [...prefixMessages, ...currentMsgs];
		const totalTokens = estimateMessagesTokens(allMessages);

		// Subtract system message tokens — user wants to ignore system prompt
		const systemTokens = systemMsg ? estimateMessagesTokens([systemMsg]) : 0;
		const nonSystemTokens = totalTokens - systemTokens;

		// Compute warning level
		let newLevel = 0;
		if (nonSystemTokens >= threshold) {
			newLevel = 3;
		} else if (nonSystemTokens >= threshold * 0.85) {
			newLevel = 2;
		} else if (nonSystemTokens >= threshold * 0.7) {
			newLevel = 1;
		}

		// Update the tracked level (so we know we've warned at this level).
		// Even if the level hasn't escalated, we re-inject the warning below —
		// the cache snapshot lacks the warning, so dropping it would be a bug.
		round.contextWarningIssued = newLevel;

		// Always inject when level > 0 — not just on escalation.
		// Without this, the warning silently disappears on subsequent tool turns
		// because the cached prefix was snapshotted before the warning was appended.
		if (newLevel === 0) return allMessages;

		// Build the warning message
		const levelLabel = newLevel === 3 ? "3 — IMMEDIATE" : String(newLevel);
		const urgency =
			newLevel === 3
				? "You MUST stop IMMEDIATELY. Do not make any further tool calls except `semblr_checkpoint`. Call it now with your progress summary, then stop."
				: newLevel === 2
					? "You MUST wrap up your current work after this round. Before finishing, call the `semblr_checkpoint` tool with a summary of your progress. Then stop — do not start new work."
					: "You SHOULD wrap up your current work after this round. Before finishing, call the `semblr_checkpoint` tool with a summary of your progress. Then stop — do not start new work.";

		const warningText =
			`[CONTEXT SIZE WARNING — LEVEL ${levelLabel}]

` +
			`Your context has grown to ${nonSystemTokens} non-system tokens (threshold: ${threshold}). Context size ${newLevel >= 3 ? "has exceeded" : "is approaching"} the configured limit.

` +
			`${urgency}

` +
			`The semblr_checkpoint tool parameters are: currentTask (string), progressMade (string[]), currentState (string[]), nextSteps (string[]), keyFindings (string[]).`;

		// Append warning message at the end — after current messages (including tool results).
		// This positions the warning as the LAST thing the LLM sees, giving it full
		// attention and minimising KV-cache disruption (only the tail shifts).
		const warningMsg = {
			role: "user" as const,
			content: [{ type: "text" as const, text: warningText }],
		};

		return [...prefixMessages, ...currentMsgs, warningMsg];
	}
	/**
	 * Resolve checkpoint + follow-up injection for the last round.
	 * Returns {followUpMsg, checkpointMsg} for the context prefix.
	 * When a checkpoint is present, follow-up is suppressed (checkpoint
	 * already carries sufficient state for the agent to resume work).
	 *
	 * This was duplicated verbatim (~30 lines) between the short-prompt fast
	 * path and the full embedding path before the #1 refactoring.
	 */
	function resolveCompoundInjections(): {
		followUpMsg: unknown | null;
		checkpointMsg: unknown | null;
	} {
		let checkpointMsg: unknown | null = null;
		let hasCheckpoint = false;
		if (lastRoundFileName && needsCheckpointInjection(lastRoundFileName)) {
			const checkpointSection = buildCheckpointContext(lastRoundFileName);
			if (checkpointSection) {
				checkpointMsg = {
					role: "user" as const,
					content: [{ type: "text" as const, text: checkpointSection }],
				};
				session.injectedCheckpointRounds.add(lastRoundFileName);
				hasCheckpoint = true;
			}
		}

		let followUpMsg: unknown | null = null;
		if (!hasCheckpoint && lastRoundFileName && needsFollowupInjection(lastRoundFileName)) {
			const followUpSection = buildFollowUpContext(lastRoundFileName);
			if (followUpSection) {
				followUpMsg = {
					role: "user" as const,
					content: [{ type: "text" as const, text: followUpSection }],
				};
				session.injectedFollowupRounds.add(lastRoundFileName);
			}
		}

		return { followUpMsg, checkpointMsg };
	}

	pi.on("context", async (event: ContextEvent, ctx: ExtensionContext) => {
		const { messages } = event;

		// --- Prepend environment info to the current user prompt ---
		// Computed once per agent cycle (round.contextCache.envPreamble) so the timestamp is
		// stable across tool turns — avoids busting the LLM prompt cache.
		const envPreamble =
			round.contextCache.envPreamble ??
			`[ENVIRONMENT]\nHost: ${os.hostname()}\nCWD: ${process.cwd()}\nCurrent date/time: ${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")}`;
		round.contextCache.envPreamble = envPreamble; // pin early so guard below can use it

		// --- Extract system prompt + current round messages ---
		// We strip all prior rounds to prevent conversation bloat.
		// The retrieved historical context replaces the prior conversation.
		// Current round = everything from the last user message onward
		// (includes assistant responses, tool calls, tool results in-flight).
		// Also compute raw word count from the original un-augmented user prompt;
		// this is used below to skip the relevance list for very short prompts.
		const { systemMsg, augmentedMessages, currentMessages, hasUserMessage, userPrompt, rawPromptWordCount } =
			prepareContextMessages(messages, envPreamble);
		if (!hasUserMessage) return { messages } as any;
		if (userPrompt === null) return { messages: augmentedMessages } as any;

		// --- Reuse cached context blocks if this is a subsequent context call within
		//     the same agent cycle. The recency list, relevance list, and preamble
		//     are stable across tool turns; only the currentMessages section changes.
		if (contextCacheValid(round.contextCache, userPrompt)) {
			// Compose: system + preamble + recency + relevance + current turn messages
			const finalMessages = applyContextSizeWarning(round.contextCache.messages!, currentMessages, systemMsg);
			return { messages: finalMessages } as any;
		}

		// --- Recency list: built once, independent of the relevance/search outcome ───
		//     Recency is the always-on causal context (issue #107 F1): the previous
		//     round is the newest causal-chain entry and always leads the list, so
		//     relevance selection needs no last-round exception, and the no-match /
		//     unavailable-search paths below still ship recency.
		//     Selection sources the causal chain itself (issue #107 F2), so a round
		//     whose agent_end embedding failed — assigned to no topic group — still
		//     renders (as a singleton group) instead of vanishing from recency.
		const recencyList = buildGroupedRecencyList(
			session.roundGroups,
			session.causalChain,
			getRoundSize,
			PROMPT_TRUNCATION,
			{
				maxEntries: SEMBLR_CONFIG.contextRecencyMaxEntries,
				budgetTokens: computeRecencyBudget(ctx.model?.contextWindow ?? 128_000, SEMBLR_CONFIG.contextBudgetRatio),
			},
		);

		// Degraded-path assembly shared by the short-prompt, no-API-key, empty-index,
		// no-relevance, and error paths (issue #107 F1): recency still travels with
		// the prompt — only the relevance list is absent. Cached for the agent cycle
		// like the full path.
		const assembleDegradedContext = (): { messages: unknown[] } => {
			const { followUpMsg, checkpointMsg } = resolveCompoundInjections();
			const preamble = buildContextPreamble(!!recencyList, false);
			const prefixMsgs = assembleContextPrefix({
				systemMsg,
				sessionArchitecture: buildSessionArchitecture(),
				workingMemory: buildWorkingMemorySection(session.miniMemStore),
				preamble,
				recencyList,
				relevanceList: null,
				followUpMsg,
				checkpointMsg,
				contractMsg: {
					role: "user" as const,
					content: [{ type: "text" as const, text: buildFinalResponseContract() }],
				},
			});
			contextCacheStore(round.contextCache, envPreamble, [...prefixMsgs], userPrompt);
			const finalMessages: unknown[] = applyContextSizeWarning(
				round.contextCache.messages!,
				currentMessages,
				systemMsg,
			);
			return { messages: finalMessages };
		};

		// --- Short-prompt fast path: skip embedding and retrieval but keep ───
		//     recency list, follow-up injection, and preamble (all zero API cost).
		// Short prompts ("yes", "do it", "continue") produce noisy embeddings.
		if (shouldDropEmbedding(rawPromptWordCount)) {
			// Short prompt: skip prompt embedding (noisy) but still embed response (significant).
			// Per https://github.com/vhallac/semblr/issues/38#issuecomment-4629826478
			round.skipPromptEmbedding = true;
			round.promptVec = null;
			round.promptVecHash = null;

			// ══ Stats: record all 5 positions presented ══
			if (!round.presentedRecorded) {
				recordPresented(statsState, statsPresentedHashes, session.causalChain, TRACK_POSITIONS);
				round.presentedRecorded = true;
			}

			return assembleDegradedContext();
		}

		// round.promptVec (+ promptVecHash) are stashed after embedding below for
		// agent_end to reuse (issue #107 F3): the stash is computed over the exact
		// :prompt embedding input, so agent_end reuses it instead of re-embedding.

		try {
			const apiKey = await getApiKey(ctx, { config: SEMBLR_CONFIG });
			if (!apiKey) {
				// Embedding unavailable — recency still ships (issue #107 F1).
				return assembleDegradedContext();
			}

			// Query-vector construction and per-model scoring live in
			// scoreInjectionRounds (issue #153): one query vector per embedding model
			// present in the merged rows, cached per agent cycle next to
			// round.lastContextVec so repeated tool turns don't re-embed. The semantic
			// query is embedded over the SAME preprocessing domain as the stored
			// :prompt rows (issue #107 F3) inside the seam; the round.promptVec stash
			// stays hash-gated and exactly reusable.
			// PR-174 F2: the per-prompt assembly no longer materializes the
			// merged index — the model set comes from a SELECT DISTINCT model
			// aggregate and the empty-store witness from a LIMIT 1 probe; row
			// retrieval stays on queryIndexSqliteRounds inside the seam.
			const indexModels = distinctIndexModelsSqlite(ROUNDS_DIR, {
				configuredHostId: SEMBLR_CONFIG.hostId,
				fallbackModel: SEMBLR_CONFIG.embeddingModel,
			});
			const indexIsEmpty = !indexStoreHasRowsSqlite(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId });

			// BM25 deliberately scores the RAW prompt (issue #107 F3): the lexical path
			// stays on the derived prompt text, un-cleaned — only the semantic query goes
			// through buildPromptEmbeddingInput inside the seam.
			// PR-177 F1: the injection read scores through the read/rebuild
			// opener — never the write/import opener.
			const bm25Scores = normalizeBm25Scores(getBm25ReadStore().score(userPrompt));
			// Round-level retrieval (issue #158 unit-015): the injection budget is
			// enforced in SQL — the store returns at most `contextRelevanceMaxEntries`
			// DISTINCT ROUNDS, so a round carrying many rows cannot eat the budget.
			// `indexIsEmpty` (the LIMIT 1 probe above) is the empty-store witness
			// for the degraded path below.
			const scoredRounds = await scoreInjectionRounds(round, {
				userPrompt,
				envPreamble,
				indexModels,
				configuredModel: SEMBLR_CONFIG.embeddingModel,
				embedQuery: (embeddingInput, model) => embedText(embeddingInput, apiKey, embeddingClientDeps(ctx, model)),
				readRound: readRoundFile,
				bm25Scores,
				semanticWeight: SEMBLR_CONFIG.hybridSemanticWeight,
				retrieval: { roundsLimit: SEMBLR_CONFIG.contextRelevanceMaxEntries },
			});
			if (scoredRounds.length === 0 && indexIsEmpty) {
				// Empty index — recency still ships (issue #107 F1).
				return assembleDegradedContext();
			}
			const bestScore = scoredRounds.length > 0 ? scoredRounds[0].bestScore : 0;

			// --- Dynamic budget ---
			const budgetTokens = computeContextBudget(
				bestScore,
				ctx.model?.contextWindow ?? 128_000,
				SEMBLR_CONFIG.minSimilarity,
				undefined,
				SEMBLR_CONFIG.contextBudgetRatio,
			);

			// Reserve the static section overhead (relevance header + preamble) so
			// the budget bounds the full injected section, not just round entries.
			const reservedTokens =
				estimateTokens(RELEVANCE_LIST_HEADER) + estimateTokens(buildContextPreamble(true, true) ?? "");
			const selectedRounds = selectContextRounds(scoredRounds, {
				minSimilarity: SEMBLR_CONFIG.minSimilarity,
				budgetTokens,
				maxEntries: SEMBLR_CONFIG.contextRelevanceMaxEntries,
				reservedTokens,
				truncation: PROMPT_TRUNCATION,
				// Same size fn the relevance list renders with, so the charged
				// entry includes the size tag (charged == injected, #107 F4).
				getRoundSizeFn: getRoundSize,
			});

			if (selectedRounds.length === 0) {
				ctx.ui.setStatus("semblr", `🧠 no relevant context (best: ${bestScore.toFixed(3)})`);
				// No semantic matches → relevanceList is null, recency still ships
				// (issue #107 F1).
				return assembleDegradedContext();
			}

			// ── Build the three-section context block ──
			const dropRelevance = shouldDropRelevanceList(rawPromptWordCount);
			const relevanceList = dropRelevance
				? null
				: buildRelevanceList(
						selectedRounds.map((r) => ({ fileName: r.fileName, bestScore: r.bestScore, data: r.data })),
						getRoundSize,
						PROMPT_TRUNCATION,
					);
			const preamble = buildContextPreamble(!!recencyList, !!relevanceList);

			// ══ Stats: record all 5 positions presented ══
			{
				if (!round.presentedRecorded) {
					recordPresented(statsState, statsPresentedHashes, session.causalChain, TRACK_POSITIONS);
					round.presentedRecorded = true;
				}
				// PR-174 F2: the status total is a COUNT(DISTINCT round) aggregate.
				const uniqueRounds = countIndexedRoundsSqlite(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId });
				ctx.ui.setStatus(
					"semblr",
					`🧠 collapsed: ${selectedRounds.length} matched / ${uniqueRounds} total | ${formatGroupStats(session.roundGroups, SEMBLR_GROUP_THRESHOLD)}`,
				);
			}

			const { followUpMsg, checkpointMsg } = resolveCompoundInjections();

			const workingMem = buildWorkingMemorySection(session.miniMemStore);
			const sessionArchitecture = buildSessionArchitecture();

			const contractMsg = {
				role: "user" as const,
				content: [{ type: "text" as const, text: buildFinalResponseContract() }],
			};

			// Assemble context prefix via assembleContextPrefix — single call, consistent order
			const prefixMsgs = assembleContextPrefix({
				systemMsg,
				sessionArchitecture,
				workingMemory: workingMem,
				preamble,
				recencyList,
				relevanceList,
				followUpMsg,
				checkpointMsg,
				contractMsg,
			});

			// Cache the stable prefix (system + context sections + final response contract) for
			// subsequent context calls within this agent cycle. currentMessages is
			// appended fresh each time.
			contextCacheStore(round.contextCache, envPreamble, [...prefixMsgs], userPrompt);

			const resultMessages = applyContextSizeWarning(round.contextCache.messages!, currentMessages, systemMsg);

			return { messages: resultMessages } as any;
		} catch (err) {
			ctx.ui.setStatus("semblr", `🧠 error: ${(err as Error).message}`);
			try {
				// Degraded but always-on: when the embedding/search pipeline throws,
				// recency still travels with the prompt (issue #107 F1).
				return assembleDegradedContext();
			} catch {
				// Fall back to the unmodified messages rather than throw from the hook.
			}
		}
	});

	// ────────────────────────────────────────────
	// 2. agent_start + message_end + agent_end — Save round + embed it
	// ────────────────────────────────────────────
	// agent_start/agent_end fire once per user prompt (unlike turn_start/turn_end
	// which fire per inner LLM call within a tool-calling loop). By saving at
	// agent_end we capture the FULL assistant response across all tool iterations.
	pi.on("agent_start", async (_event, _ctx) => {
		// New agent cycle — fresh round state
		round = createRound();
	});

	pi.on("message_end", async (event, _ctx) => {
		const state: MessageEndProcessingState = {
			accumulatedText: round.accumulatedText,
			toolCallCount: round.toolCallCount,
			toolCallNames: round.toolCallNames,
			toolCalls: round.toolCalls,
			responseSegments: round.responseSegments,
		};
		applyMessageEndToState(event.message, state);
		round.accumulatedText = state.accumulatedText;
		round.toolCallCount = state.toolCallCount;
		round.toolCallNames = state.toolCallNames;
		round.toolCalls = state.toolCalls;
		round.responseSegments = state.responseSegments;
	});

	pi.on("agent_end", async (event, ctx) => {
		const { messages } = event;

		// Issue #130: pi's extension runner swallows handler exceptions — a throw
		// anywhere before writeFileSync loses the round silently. persistAgentEndRound
		// assembles and writes the round file FIRST; every fallible step below the
		// write (chain push, bm25, tool index, embeddings) is guarded and can only
		// cost derived data, never the round itself.
		const persist = persistAgentEndRound(
			{ fs: defaultAgentEndPersistFs, roundsDir: ROUNDS_DIR, gate: writeGapGate },
			{
				cachedUserPrompt: round.userPrompt,
				accumulatedText: round.accumulatedText,
				messages,
				turnIndex: round.turnIndex,
				toolCallCount: round.toolCallCount,
				toolCallNames: round.toolCallNames,
				toolCalls: round.toolCalls,
				responseSegments: round.responseSegments,
				parentId:
					session.causalChain.length >= 1 ? session.causalChain[session.causalChain.length - 1].fileName : null,
				...(round.lastCheckpointSummary ? { summary: round.lastCheckpointSummary } : {}),
			},
			(saved, roundData) => {
				// Push to causal chain after the write (issue #130).
				session.causalChain.push(
					buildAgentEndChainEntry(
						saved.fileName,
						saved.userPrompt,
						saved.responseText,
						round.toolCalls.length,
						round.toolCallNames,
					),
				);
				try {
					upsertRoundInBm25Index(saved.fileName, roundData as unknown as RoundData);
				} catch (err) {
					ctx.ui.setStatus("semblr", `\u{1f9e0} bm25 index error: ${(err as Error).message}`);
				}
				if (round.toolCalls.length > 0) {
					try {
						appendToolIndexRows(
							TOOLS_INDEX_PATH,
							ROUNDS_DIR,
							buildToolIndexRows(saved.fileName, round.toolCalls),
						);
					} catch (err) {
						ctx.ui.setStatus("semblr", `\u{1f9e0} tool index error: ${(err as Error).message}`);
					}
				}
			},
			(savedDedup) => {
				// F1 (PR #131): on dedup the postWrite step does not run, so the causal-chain
				// entry must be pushed here to keep the in-memory buffer tracking every round.
				session.causalChain.push(
					buildAgentEndChainEntry(
						savedDedup.fileName,
						savedDedup.userPrompt,
						savedDedup.responseText,
						round.toolCalls.length,
						round.toolCallNames,
					),
				);
			},
		);
		switch (persist.kind) {
			case "no-prompt":
				// Covers both a missing user prompt and a prompt-only round (empty
				// response, no tool calls — F1 PR !131): nothing fileable to save.
				ctx.ui.setStatus("semblr", "\u{1f9e0} agent_end: nothing to save (no prompt or prompt-only round)");
				return;
			case "failed": {
				ctx.ui.setStatus("semblr", `\u{1f9e0} round write failed: ${persist.message}`);
				round.accumulatedText = [];
				round.userPrompt = null;
				round.turnIndex = null;
				return;
			}
			case "blocked": {
				// F1: an earlier round write failed; this round is intentionally not
				// persisted so no round lands ahead of the gap. The session JSONL
				// still has it — the startup backfill recovers it on next launch.
				ctx.ui.setStatus(
					"semblr",
					`\u{1f9e0} round not persisted (write failed earlier at ${persist.blockedBy}); will be recovered at next startup`,
				);
				round.accumulatedText = [];
				round.userPrompt = null;
				round.turnIndex = null;
				return;
			}
			case "emergency": {
				ctx.ui.setStatus("semblr", `\u{1f9e0} emergency round write (${persist.fileName}): ${persist.message}`);
				round.accumulatedText = [];
				round.userPrompt = null;
				round.turnIndex = null;
				return;
			}
			case "dedup": {
				if (persist.dedupError) {
					ctx.ui.setStatus("semblr", `\u{1f9e0} dedup step error: ${persist.dedupError}`);
				}
				// Even on dedup, run grouping if the round has a combined embedding
				// (or if this is a short-prompt round with embedding skipped, use null)
				const roundFileName = persist.saved.fileName;
				const roundPath = `${ROUNDS_DIR}/${roundFileName}`;
				try {
					const existing = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
					if (existing.promptEmbedding) {
						const vec = existing.promptEmbedding || null;
						assignToGroup(
							session.roundGroups,
							session.causalChain[session.causalChain.length - 1],
							vec,
							SEMBLR_GROUP_THRESHOLD,
							persist.saved.needsFollowup ? session.lastFollowupGroupIdx : null,
						);
					}
				} catch {
					/* best-effort */
				}
				ctx.ui.setStatus("semblr", `\u{1f9e0} round already saved (${roundFileName})`);
				lastRoundFileName = roundFileName;
				round.accumulatedText = [];
				round.userPrompt = null;
				round.turnIndex = null;
				flushStatsFile(statsState, STATS_PATH, SEMBLR_DIR); // causal chain was pushed, so position scores may have changed
				return;
			}
		}
		const { saved } = persist;
		if (persist.postWriteError) {
			ctx.ui.setStatus("semblr", `\u{1f9e0} post-save error: ${persist.postWriteError}`);
		}
		const { userPrompt, responseText, needsFollowup, fileName: roundFileName } = saved;
		const roundPath = `${ROUNDS_DIR}/${roundFileName}`;

		// Three embeddings for each round:
		//   1. prompt embedding → index.csv as :prompt
		//   2. response (truncated, REDACTED dropped) embedding → index.csv as :response
		//   3. concat(prompt, truncated+dropped response) embedding → round.json (for grouping)
		// Embedding providers may truncate long inputs, so we clip the response explicitly
		// using the configured embedding max-token budget to control what gets included.
		// Embedding a single concatenated text (rather than averaging separate prompt
		// and response vectors) preserves the semantic relationship between them.
		// See https://github.com/vhallac/semblr/issues/36
		// Issue #130: getApiKey itself can throw (config/env failure) — a throw here
		// would skip the round-state reset and stats flush below. Treat like "no key".
		let apiKey: string | null = null;
		try {
			apiKey = await getApiKey(ctx, { config: SEMBLR_CONFIG });
		} catch (err) {
			ctx.ui.setStatus("semblr", `\u{1f9e0} api key error: ${(err as Error).message}`);
		}
		if (!apiKey) {
			ctx.ui.setStatus("semblr", "\u{1f9e0} saved but not embedded (no API key)");
			lastRoundFileName = roundFileName;
			round.accumulatedText = [];
			round.userPrompt = null;
			round.turnIndex = null;
			return;
		}

		// F4+F6 (PR !131): the embedding policy now lives in the shared core
		// embedRound (lib/embed-round.ts), used identically by the recovery path.
		// Live-only extras stay outside: the prompt-vec stash (hash-gated reuse
		// from the context hook) is injected as embedPrompt, and grouping and
		// follow-up handling run in finalizeRoundEmbedding afterward.
		const summaryText = round.lastCheckpointSummary ? buildCheckpointSummaryText(round.lastCheckpointSummary) : null;
		try {
			const result = await embedRound(
				{
					fileName: roundFileName,
					userPrompt,
					responseText,
					checkpointSummaryText: summaryText,
					maxResponseBytes: EMBEDDING_RESPONSE_MAX_BYTES,
					promptNoiseOptions: PROMPT_NOISE_CLEANUP,
					promptMaxTokens: SEMBLR_CONFIG.embeddingMaxTokens,
				},
				{
					embed: (text) => embedText(text, apiKey, embeddingClientDeps(ctx)),
					embedPrompt: (text, hash) =>
						round.promptVecHash === hash && round.promptVec
							? Promise.resolve(round.promptVec as number[])
							: embedText(text, apiKey, embeddingClientDeps(ctx)),
					appendIndexRow: (label, vec, hash) => appendToIndex(label, vec, SEMBLR_CONFIG.embeddingModel, hash),
					writeRoundEmbedding: (_fileName, vec) => {
						finalizeRoundEmbedding({
							roundPath,
							embeddingVec: vec,
							needsFollowup,
						});
					},
				},
			);
			if (result.promptDropped) {
				ctx.ui.setStatus("semblr", `\u{1f9e0} saved + response-embedded round (${roundFileName})`);
			} else {
				ctx.ui.setStatus("semblr", `\u{1f9e0} saved + embedded round (${roundFileName})`);
			}
		} catch (err) {
			ctx.ui.setStatus("semblr", `\u{1f9e0} embedding error: ${(err as Error).message}`);
		}

		lastRoundFileName = roundFileName;
		round.accumulatedText = [];
		round.userPrompt = null;
		round.turnIndex = null;

		// ◈ Flush stats to disk (atomically) and show in TUI
		flushStatsFile(statsState, STATS_PATH, SEMBLR_DIR);

		// Combine chain-read stats with total indexed rounds count.
		// Issue #149: no existence guard keyed on the legacy index.csv — the
		// merged shard view tolerates a missing dir / empty shard set.
		// PR-174 F2: the total comes from a COUNT(DISTINCT round) aggregate —
		// no full-index load for a status line.
		const totalRounds = countIndexedRoundsSqlite(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId });
		ctx.ui.setStatus(
			"semblr",
			`🧠 ${totalRounds} total indexed | ${formatGroupStats(session.roundGroups, SEMBLR_GROUP_THRESHOLD)}`,
		);
	});

	// ────────────────────────────────────────────
	// 4. Cancel pi's internal compaction
	// ────────────────────────────────────────────
	// We save complete rounds via agent_end and retrieve them via semantic search.
	// Letting pi compact would throw away message-level detail we need for
	// accurate retrieval and tool call metadata. Cancelling keeps the full chain.
	pi.on("session_before_compact", async (_event, _ctx) => {
		return { cancel: true };
	});

	// ─────────────────────────────────────────────
	// 5. Startup — register tool + show status
	// ─────────────────────────────────────────────
	// registerTool is called inside session_start because factory-level
	// registration doesn't reliably make tools visible to the LLM.
	pi.on("session_start", async (event, ctx) => {
		// Clear session scoped state — new session starts fresh
		session = createSession();

		// R1.F1 (PR !160 review): the startup backfill block — previous-session
		// recovery, the issue #136 pending scan on the skippedComplete/recovered
		// path, and the inline embed / defer pass — is extracted into
		// lib/startup-backfill.ts and driven here through the real deps, so the
		// session_start wiring is exercised by lib/startup-backfill.test.ts
		// (fake pi/ctx, real temp rounds dir).
		const outcome = await runStartupBackfill({
			reason: event.reason,
			fs,
			roundsDir: ROUNDS_DIR,
			semblrDir: SEMBLR_DIR,
			config: SEMBLR_CONFIG,
			embeddingResponseBytes: EMBEDDING_RESPONSE_MAX_BYTES,
			promptNoiseOptions: PROMPT_NOISE_CLEANUP,
			recoveryIndexDeps: createRecoveryIndexDeps({
				roundsDir: ROUNDS_DIR,
				toolIndexPath: TOOLS_INDEX_PATH,
				getBm25Store,
			}),
			appendToIndex,
			// R2.F2 (PR !160 review): the own artifact is read lazily — only when the
			// inline embed pass runs, never on nothing-pending or defer startups.
			loadOwnShardEntries: (pendingFiles, embeddingModel) =>
				readIndexSqliteLabelMetadata(
					ownSqliteArtifactPath(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId }),
					pendingFiles,
					embeddingModel,
				),
			ui: ctx.ui,
			getSessionFile: () => ctx.sessionManager?.getSessionFile?.(),
			getApiKey: () => getApiKey(ctx, { config: SEMBLR_CONFIG }),
			embed: (text, apiKey) => embedText(text, apiKey, embeddingClientDeps(ctx)),
			previousSessionFile: event.previousSessionFile,
		});
		// R1.F2 / PR-174 F2: reuse the pending scan's metadata-only merged load
		// when fresh; otherwise use COUNT(DISTINCT round) here (issue #149:
		// startup status counts rounds across the merged artifact view; an empty
		// artifact set reports zero without error). The scan reads no vector payloads.
		// The separate inline own-shard metadata-only label guard runs only for inline
		// pending embedding; offline full-row script consumers are unchanged.
		const totalRounds =
			outcome.indexEntries !== null
				? countUniqueIndexedRounds(outcome.indexEntries)
				: countIndexedRoundsSqlite(ROUNDS_DIR, { configuredHostId: SEMBLR_CONFIG.hostId });
		ctx.ui.setStatus("semblr", buildSessionStartStatus(totalRounds));

		// Register the search_interactions tool here, not at factory level
		pi.registerTool({
			name: "search_interactions",
			label: "Search Interactions",
			description:
				'Search all past user interactions for topics, questions, or discussions. Unlike the built-in search_memory (which searches within the current session), this searches across ALL sessions the user has ever had — every conversation round ever indexed. Use this when you need to find something from a past session, recall prior discussions, or reconnect with knowledge that was established a long time ago.\n\nYou can optionally scope the search to specific round files by passing the `rounds` parameter. This is useful when you want to drill down into a specific subset of rounds.\n\nBy default this searches by semantic similarity (mode: "similarity"). Use "text-match" for BM25 keyword search without an embedding call, "hybrid" to blend semantic and BM25 scores, or "tool" to search tool-use specifics via case-insensitive substring matching.',
			promptSnippet: "Search past interactions for relevant context",
			parameters: Type.Object({
				query: Type.String({ description: "The search query — what you want to find in past conversations" }),
				minSimilarity: Type.Optional(
					Type.Number({
						description:
							'Minimum similarity threshold (0.0 to 1.0). Default 0.25. Lower to get broader matches. Ignored in mode: "tool".',
					}),
				),
				rounds: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"Optional list of round filenames to scope the search to (e.g., ['abc.json', 'def.json']). When provided, only these round files are searched.",
					}),
				),
				mode: Type.Optional(
					Type.Union(
						[
							Type.Literal("similarity"),
							Type.Literal("text-match"),
							Type.Literal("hybrid"),
							Type.Literal("tool"),
						],
						{
							description:
								'"similarity" (default) searches semantic vectors; "text-match" searches round text with BM25; "hybrid" blends both using hybridSemanticWeight; "tool" searches tool call names and argument text.',
						},
					),
				),
				alpha: Type.Optional(
					Type.Number({
						description:
							"Blend weight for hybrid mode (0 = pure BM25, 1 = pure semantic, default 0.7). Ignored in all other modes.",
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx2) {
				const { query, threshold, scopeRounds, mode, alpha } = normalizeSearchInteractionsParams(
					params as SearchInteractionsParams,
				);
				if (!query) {
					return {
						content: [{ type: "text", text: "No query provided." }],
						details: {},
					};
				}

				if (mode === "tool") {
					const toolRows = loadToolIndex(TOOLS_INDEX_PATH);
					if (toolRows.length === 0) {
						return {
							content: [{ type: "text", text: "The tool index is empty. No tool calls have been indexed yet." }],
							details: {},
						};
					}

					const matches = searchToolIndex(toolRows, query, scopeRounds);
					const annotations = new Map<string, string>();
					const sorted: SearchRoundScore[] = [];
					for (const match of matches) {
						const data = readRoundFile(match.hash);
						if (!data) continue;
						annotations.set(
							match.hash,
							`Matched tool: ${match.matchedTools.map((t) => `${t.name}(index ${t.index})`).join(", ")}`,
						);
						sorted.push({
							fileName: match.hash,
							data,
							bestScore: match.matchedKeywordCount / match.totalKeywords,
						});
					}

					return renderSearchInteractionsToolResult(
						sorted,
						0,
						getRoundSize,
						(fileName) => annotations.get(fileName) ?? null,
					);
				}

				// PR-177 F1: the search read scores through the read/rebuild
				// opener — never the write/import opener.
				let rawBm25Scores =
					mode === "text-match" || mode === "hybrid" ? getBm25ReadStore().score(query) : new Map<string, number>();
				if (scopeRounds && scopeRounds.length > 0) {
					const scopeSet = new Set(scopeRounds);
					rawBm25Scores = new Map(
						Array.from(rawBm25Scores.entries()).filter(([fileName]) => scopeSet.has(fileName)),
					);
				}
				const bm25Scores = normalizeBm25Scores(rawBm25Scores);

				if (mode === "text-match") {
					const sorted = Array.from(bm25Scores.entries())
						.flatMap(([fileName, bm25Score]): SearchRoundScore[] => {
							const data = readRoundFile(fileName);
							return data ? [{ fileName, data, bestScore: bm25Score, bm25Score }] : [];
						})
						.sort((a, b) => b.bestScore - a.bestScore);
					return renderSearchInteractionsToolResult(sorted, threshold, getRoundSize);
				}

				const apiKey = await getApiKey(ctx2, { config: SEMBLR_CONFIG });
				if (!apiKey) {
					return {
						content: [{ type: "text", text: "No API key available for embedding. Skipping search." }],
						details: {},
					};
				}

				// PR-174 F2: emptiness, scope presence, and the model set come
				// from aggregate queries (LIMIT 1 probe, scoped probe, SELECT
				// DISTINCT model) — no full-index load; scoring stays on the
				// SQL round surface below.
				const storeOpts = {
					configuredHostId: SEMBLR_CONFIG.hostId,
					fallbackModel: SEMBLR_CONFIG.embeddingModel,
				};
				if (!indexStoreHasRowsSqlite(ROUNDS_DIR, storeOpts)) {
					return {
						content: [{ type: "text", text: "The round index is empty. No conversations have been saved yet." }],
						details: {},
					};
				}

				// If rounds[] is provided, scope the search to only those round files
				const scopeRoundFiles = scopeRounds && scopeRounds.length > 0 ? new Set(scopeRounds) : undefined;
				if (
					scopeRoundFiles &&
					scopeRounds &&
					!indexStoreHasRowsSqlite(ROUNDS_DIR, { ...storeOpts, scopeRoundFiles })
				) {
					return {
						content: [
							{
								type: "text",
								text: `No indexed vectors found for the specified rounds: ${scopeRounds.join(", ")}. They may not be embedded yet.`,
							},
						],
						details: {},
					};
				}
				const indexModels = distinctIndexModelsSqlite(
					ROUNDS_DIR,
					scopeRoundFiles ? { ...storeOpts, scopeRoundFiles } : storeOpts,
				);
				const { queryVectorsByModel, failedModels } = await prepareMultiModelQueryVectors(
					indexModels,
					query,
					(queryText, model) => embedText(queryText, apiKey, embeddingClientDeps(ctx2, model)),
				);
				// All embedding calls rejected (e.g. the embedding service is down, or the
				// only configured model is unavailable). Degrade gracefully instead of
				// letting the missing-vector case surface as a hard tool failure, and
				// surface the real rejection reasons rather than swallowing them.
				if (queryVectorsByModel.size === 0) {
					const detail =
						failedModels.length > 0
							? failedModels.map(({ model, reason }) => `${model}: ${reason}`).join("; ")
							: "no embedding models in the index";
					return {
						content: [
							{
								type: "text",
								text: `Search unavailable: every query embedding attempt failed (${detail}). Skipping search.`,
							},
						],
						details: {},
					};
				}

				// Round-level retrieval (issue #158 unit-015): similarity/hybrid
				// searches score through the SQLite round-level surface — the
				// budget counts DISTINCT ROUNDS in SQL. The render cap is 5
				// rounds, so the retrieval width only needs to cover it with
				// headroom. PR-174 F2: tool and text-match return above, so the
				// SQL surface is the only scoring path left here — no JS
				// fallback over materialized rows.
				const roundsLimit = 50;
				const semanticWeight = mode === "hybrid" ? alpha : 1;
				const sorted: SearchRoundScore[] = [];
				for (const round of queryIndexSqliteRounds(ROUNDS_DIR, queryVectorsByModel, {
					limit: roundsLimit,
					scopeRoundFiles,
				})) {
					const data = readRoundFile(round.roundFile);
					if (!data) continue;
					const bm25Score = mode === "hybrid" ? (bm25Scores.get(round.roundFile) ?? 0) : 0;
					sorted.push({
						fileName: round.roundFile,
						data,
						bestScore: semanticWeight * round.similarity + (1 - semanticWeight) * bm25Score,
						semanticScore: round.similarity,
						bm25Score,
					});
				}
				sorted.sort((a, b) => b.bestScore - a.bestScore);
				return renderSearchInteractionsToolResult(sorted, threshold, getRoundSize);
			},
		});

		// Register get_round_details — retrieve the full content of a round file
		pi.registerTool({
			name: "get_round_details",
			label: "Get Round Details",
			description:
				"Retrieve the full content of a past conversation round by its filename hash. Unlike the truncated previews injected into context (which show only the first portion of the user prompt and assistant response), this returns the complete userPrompt and responseSequence for that round, plus all tool call metadata. Use this when you need to see the full conversation from a historical round.\n\nParameters:\n- round: the round filename (e.g., 'abc123.json')\n- from_line: optional 1-based line offset into the assistant response (default: 1). When specified, the response sequence is paginated on line boundaries. Mutually exclusive with match.\n- line_count: optional max lines of assistant response to return. Default: 200 when from_line is specified, 0 when match is specified (just the matched line). Omit both for full response.\n- match: optional regexp pattern to find within the round (user prompt + assistant response). Mutually exclusive with from_line. When present, line_count specifies lines of context after each match (default: 0). Use with max_matches to control how many matches to return.\n- max_matches: max matches to return (default: 1). Has no effect without match.",
			promptSnippet: "Get full details of a past conversation round",
			parameters: Type.Object({
				round: Type.String({ description: "The round filename to look up (e.g., 'abc123def456.json')" }),
				from_line: Type.Optional(
					Type.Number({
						description:
							"1-based line offset into the assistant response. Default: 1 (start). When specified, the response is paginated on line boundaries. Mutually exclusive with match.",
					}),
				),
				line_count: Type.Optional(
					Type.Number({
						description:
							"Max lines of assistant response to return. Default: 200 when from_line is specified, 0 when match is specified. Omit both for full response.",
					}),
				),
				match: Type.Optional(
					Type.String({
						description:
							"A regexp pattern to search within the round (user prompt + assistant response). Mutually exclusive with from_line. When provided, line_count specifies lines of context after each match (default: 0). Use with max_matches to control how many matches to return.",
					}),
				),
				max_matches: Type.Optional(
					Type.Number({
						description: "Max number of matches to return (default: 1). Has no effect without match.",
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const p = params as {
					round: string;
					from_line?: number;
					line_count?: number;
					match?: string;
					max_matches?: number;
				};

				// ◈ Stats: check if this hash matches any presented position
				recordRead(statsState, statsPresentedHashes, p.round, TRACK_POSITIONS);

				const fullPath = `${ROUNDS_DIR}/${p.round}`;
				if (!fs.existsSync(fullPath)) {
					return {
						content: [{ type: "text", text: `Round file not found: ${p.round}` }],
						details: {},
					};
				}

				let roundData: Record<string, unknown>;
				try {
					roundData = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
				} catch {
					return {
						content: [{ type: "text", text: `Failed to parse round file: ${p.round}` }],
						details: {},
					};
				}

				return renderRoundDetailsToolResult(p, roundData);
			},
		});

		// Register get_tool_details — retrieve full tool call details from a round file
		pi.registerTool({
			name: "get_tool_details",
			label: "Get Tool Details",
			description:
				"Retrieve the full arguments and result of a specific tool call from a past conversation round. When you see historical rounds injected into context with TOOLS USED markers, you can call this tool to inspect what a specific tool did — its full arguments and the complete output (not just the preview stored in the round file).\n\nParameters:\n- round: the round filename (e.g., 'abc123.json')\n- index: the 0-based index of the tool call within that round's toolCalls array\n- out__from_line: optional 1-based line offset into the result (default: 1). Mutually exclusive with match.\n- out_line_count: optional max lines to return (default: all, up to 200 when pagination is active)\n- match: optional regexp pattern to find within the tool result. Mutually exclusive with out__from_line. When present, out_line_count specifies lines of context after each match (default: 0). Use with max_matches to control how many matches to return.\n- max_matches: max matches to return (default: 1). Has no effect without match.",
			promptSnippet: "Get details of a specific tool call from a past round",
			parameters: Type.Object({
				round: Type.String({ description: "The round filename to look up (e.g., 'abc123def456.json')" }),
				index: Type.Number({ description: "The 0-based index of the tool call within the round" }),
				out__from_line: Type.Optional(
					Type.Number({
						description: "1-based line offset into the result (default: 1). Mutually exclusive with match.",
					}),
				),
				out_line_count: Type.Optional(
					Type.Number({
						description:
							"Max lines to return (default: all, up to 200 when pagination is active, or 0 when match is specified)",
					}),
				),
				match: Type.Optional(
					Type.String({
						description:
							"A regexp pattern to search within the tool result text. Mutually exclusive with out__from_line. When provided, out_line_count specifies lines of context after each match (default: 0). Use with max_matches to control how many matches to return.",
					}),
				),
				max_matches: Type.Optional(
					Type.Number({
						description: "Max number of matches to return (default: 1). Has no effect without match.",
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const p = params as ToolDetailsParams;
				const loaded = loadRoundDataForToolDetails(`${ROUNDS_DIR}/${p.round}`, p.round);
				if (!loaded.ok) return loaded.result;
				return renderToolDetailsToolResult(p, loaded.roundData);
			},
		});

		// Register semblr_checkpoint — progress checkpoint for context-size warnings
		// Always registered; the agent is instructed NOT to call it unless a context-size
		// warning prompt explicitly tells it to. Dynamic registration would wreck the cache.
		pi.registerTool({
			name: "semblr_checkpoint",
			label: "Semblr Checkpoint",
			description:
				"INTERNAL: Records a progress checkpoint. DO NOT call this tool unless explicitly instructed to do so by a context size warning in the conversation. Calling this tool without being instructed is a waste of tokens.",
			promptSnippet: "Records a progress checkpoint (internal use only)",
			parameters: Type.Object({
				currentTask: Type.String({
					description: "1-2 sentence summary of the current task you were working on",
				}),
				progressMade: Type.Array(Type.String(), {
					description: "Concrete items completed so far, one per entry",
				}),
				currentState: Type.Array(Type.String(), {
					description: "Current state: files modified, decisions made, tests passing/failing, known issues",
				}),
				nextSteps: Type.Array(Type.String(), {
					description: "Concrete next actions, ordered by priority",
				}),
				keyFindings: Type.Array(Type.String(), {
					description: "Important discoveries, design decisions, rationale",
				}),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const p = params as CheckpointSummary;
				// Only store if a context-size warning was actually issued this cycle.
				// This prevents the agent from calling it unsolicited and corrupting state.
				if (round.contextWarningIssued > 0) {
					round.lastCheckpointSummary = {
						currentTask: p.currentTask,
						progressMade: p.progressMade,
						currentState: p.currentState,
						nextSteps: p.nextSteps,
						keyFindings: p.keyFindings,
					};
					return {
						content: [
							{
								type: "text",
								text: "Checkpoint recorded. Your progress summary has been saved. You may now stop — do not start new work.",
							},
						],
						details: {},
					};
				}
				return {
					content: [
						{
							type: "text",
							text: "No context size warning is active. This tool should not be called without being instructed. No checkpoint was saved.",
						},
					],
					details: {},
				};
			},
		});

		// Register mini_mem__add — add a working memory slot
		pi.registerTool({
			name: "mini_mem__add",
			label: "Add Working Memory",
			description:
				'Store a note in working memory. Use this after making a plan, after an important decision, or when the user says "remember this." Slots are limited to ~7; when full, the oldest is silently evicted. Returns the assigned id and the updated list.',
			promptSnippet: "Add a note to working memory",
			parameters: Type.Object({
				summary: Type.String({ description: "Short label for the memory slot" }),
				content: Type.String({ description: "Full note text to store" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const { summary, content } = params as { summary: string; content: string };
				const id = addSlot(session.miniMemStore, summary, content, lastRoundFileName ?? undefined);
				const lines: string[] = [`Stored as memory slot [id: ${id}]. Current slots:`];
				for (const slot of session.miniMemStore.slots) {
					lines.push(`- [id: ${slot.id}] ${slot.summary}`);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {},
				};
			},
		});

		// Register mini_mem__get — retrieve a working memory slot without consuming it
		pi.registerTool({
			name: "mini_mem__get",
			label: "Get Working Memory",
			description:
				"Retrieve a working memory slot by its id. The slot stays in memory after retrieval. Use this to review a plan, decision, or note stored earlier.",
			promptSnippet: "Retrieve a working memory slot",
			parameters: Type.Object({
				id: Type.Number({ description: "The slot id to retrieve" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const { id } = params as { id: number };
				const slot = getSlot(session.miniMemStore, id);
				if (!slot) {
					return {
						content: [{ type: "text", text: `No memory slot found with id: ${id}.` }],
						details: {},
					};
				}
				return {
					content: [{ type: "text", text: formatMiniMemSlot(slot) }],
					details: {},
				};
			},
		});

		// Register mini_mem__update — overwrite a working memory slot
		pi.registerTool({
			name: "mini_mem__update",
			label: "Update Working Memory",
			description:
				"Overwrite an existing working memory slot's summary and content. Use for evolving plans, TODO lists, or updating decisions.",
			promptSnippet: "Update a working memory slot",
			parameters: Type.Object({
				id: Type.Number({ description: "The slot id to update" }),
				summary: Type.String({ description: "New short label" }),
				content: Type.String({ description: "New full content" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const { id, summary, content } = params as { id: number; summary: string; content: string };
				const slot = updateSlot(session.miniMemStore, id, summary, content, lastRoundFileName ?? undefined);
				if (!slot) {
					return {
						content: [{ type: "text", text: `No memory slot found with id: ${id}.` }],
						details: {},
					};
				}
				return {
					content: [{ type: "text", text: formatMiniMemSlot(slot) }],
					details: {},
				};
			},
		});

		// Register mini_mem__delete — remove a working memory slot
		pi.registerTool({
			name: "mini_mem__delete",
			label: "Delete Working Memory",
			description: "Delete a working memory slot by its id.",
			promptSnippet: "Delete a working memory slot",
			parameters: Type.Object({
				id: Type.Number({ description: "The slot id to delete" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const { id } = params as { id: number };
				const found = deleteSlot(session.miniMemStore, id);
				if (!found) {
					return {
						content: [{ type: "text", text: `No memory slot found with id: ${id}.` }],
						details: {},
					};
				}
				return {
					content: [{ type: "text", text: `Memory slot [id: ${id}] deleted.` }],
					details: {},
				};
			},
		});

		// Register mini_mem__get_and_delete — one-shot get + delete
		pi.registerTool({
			name: "mini_mem__get_and_delete",
			label: "Get and Delete Working Memory",
			description:
				'One-shot retrieval: get the full content of a working memory slot, then delete it. Use for truly disposable notes (e.g., "after this task remind me to X").',
			promptSnippet: "Retrieve and delete a working memory slot",
			parameters: Type.Object({
				id: Type.Number({ description: "The slot id to retrieve and delete" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx2) {
				const { id } = params as { id: number };
				const slot = getAndDeleteSlot(session.miniMemStore, id);
				if (!slot) {
					return {
						content: [{ type: "text", text: `No memory slot found with id: ${id}.` }],
						details: {},
					};
				}
				return {
					content: [{ type: "text", text: formatMiniMemSlot(slot) }],
					details: {},
				};
			},
		});

		// Register the /semblr-recent-read-stats command
		pi.registerCommand("semblr:recent-read-stats", {
			description: "Display chain-read statistics (how often the agent read rounds from each display position)",
			handler: async (_args, commandCtx) => {
				const report = formatChainReadStatsReport(statsState, TRACK_POSITIONS);
				commandCtx.ui.notify(report, "info");
			},
		});
	});
}
