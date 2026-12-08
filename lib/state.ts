import type { SemanticGroup } from "./grouping.ts";
import type { ChainEntry, CheckpointSummary, ResponseSegment, ToolCallDetail } from "./round-data.ts";
import { createMiniMemStore, type MiniMemStore } from "./working-memory.ts";

export type { ChainEntry, CheckpointSummary, ResponseSegment, ToolCallDetail } from "./round-data.ts";

export type RoundGroup = SemanticGroup<ChainEntry>;

// ─────────────────────────────────────────────
// ContextCache — triple that must stay in lockstep.
// Wrapping these in a single helper prevents the three variables drifting apart
// (partial reset, set-one-miss-two, etc.).  Use .valid(userPrompt) to check and
// .store(preamble, messages, userPrompt) to set all three at once.
// ─────────────────────────────────────────────

export interface ContextCache {
	envPreamble: string | null;
	messages: unknown[] | null;
	userPrompt: string | null;
}

export function createContextCache(): ContextCache {
	return { envPreamble: null, messages: null, userPrompt: null };
}

/** True when the cache is populated AND the current user prompt matches. */
export function contextCacheValid(cc: ContextCache, userPrompt: string): boolean {
	return !!(cc.messages && cc.envPreamble && cc.userPrompt === userPrompt);
}

/** Store all three at once — atomic assignment. */
export function contextCacheStore(
	cc: ContextCache,
	envPreamble: string,
	messages: unknown[],
	userPrompt: string,
): void {
	cc.envPreamble = envPreamble;
	cc.messages = messages;
	cc.userPrompt = userPrompt;
}

/** Snapshot messages into the cache (keeps envPreamble + userPrompt as-is). */
export function contextCacheSnapshot(cc: ContextCache, messages: unknown[]): void {
	cc.messages = messages;
}

// ─────────────────────────────────────────────
// Session — state that survives between rounds within the same session.
// Reset at session_start.
// ─────────────────────────────────────────────

export interface SessionState {
	miniMemStore: MiniMemStore;
	causalChain: ChainEntry[];
	roundGroups: RoundGroup[];
	lastFollowupGroupIdx: number | null;
	injectedFollowupRounds: Set<string>;
	injectedCheckpointRounds: Set<string>;
}

export function createSession(): SessionState {
	return {
		miniMemStore: createMiniMemStore(),
		causalChain: [],
		roundGroups: [],
		lastFollowupGroupIdx: null,
		injectedFollowupRounds: new Set(),
		injectedCheckpointRounds: new Set(),
	};
}

// ─────────────────────────────────────────────
// Round — state reset at each agent_start. Lives for one user prompt → full response.
// ─────────────────────────────────────────────

export interface RoundState {
	userPrompt: string | null;
	turnIndex: number | null;
	accumulatedText: string[];
	toolCallCount: number;
	toolCallNames: string[];
	toolCalls: ToolCallDetail[];
	responseSegments: ResponseSegment[];
	// embedding cache
	lastContextUserPrompt: string | null;
	lastContextVec: number[];
	// Per-prompt query vectors for the foreign embedding models present in the
	// merged index (issue #153), keyed by model. Valid only while
	// lastContextUserPrompt matches the current prompt; rebuilt on prompt change.
	lastContextForeignVecs: Map<string, number[]>;
	promptVec: number[] | null;
	// hash of the embedding input the promptVec was computed over (issue #107 F3):
	// agent_end reuses the stashed vector for the :prompt row only when this equals
	// the hash of its own buildPromptEmbeddingInput derivation — the gate that keeps
	// the reuse exact even if the hook saw a divergent prompt derivation.
	promptVecHash: string | null;
	skipPromptEmbedding: boolean;
	presentedRecorded: boolean;
	// full-message cache (triple wrapped in ContextCache — see helpers above)
	contextCache: ContextCache;
	// checkpoint
	lastCheckpointSummary: CheckpointSummary | null;
	contextWarningIssued: number;
}

export function createRound(): RoundState {
	return {
		userPrompt: null,
		turnIndex: null,
		accumulatedText: [],
		toolCallCount: 0,
		toolCallNames: [],
		toolCalls: [],
		responseSegments: [],
		lastContextUserPrompt: null,
		lastContextVec: [],
		lastContextForeignVecs: new Map(),
		promptVec: null,
		promptVecHash: null,
		skipPromptEmbedding: false,
		presentedRecorded: false,
		contextCache: createContextCache(),
		lastCheckpointSummary: null,
		contextWarningIssued: 0,
	};
}
