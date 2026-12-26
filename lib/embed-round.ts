import { countWordsInMessageContent, shouldDropEmbedding } from "./context-messages.ts";
import {
	buildAgentEndEmbeddingTexts,
	buildPromptEmbeddingInput,
	DEFAULT_PROMPT_NOISE_CLEANUP,
	type PromptNoiseOptions,
} from "./round-capture.ts";
import { normalize } from "./vector.ts";

/**
 * Shared embedding-policy core for both round-embedding call sites (F4/F6,
 * PR !131): the live agent_end path and the recovery path
 * (`embedRecoveredRounds`). Owning the policy here — short-prompt drop,
 * prompt cleanup and hash stamping, response clipping, index row labels, the
 * promptEmbedding scale convention, and the optional checkpoint `:summary`
 * row — makes live and recovered embeddings parity by construction rather
 * than by mirroring.
 *
 * Call-site extras stay outside this core: the live prompt-vec stash (passed
 * in as `embedPrompt`), live grouping and follow-up handling, and the
 * recovery-only `hasIndexRow` idempotence guard.
 */
export interface EmbedRoundDeps {
	/** Embed arbitrary text. Used for response, combined, and summary inputs. */
	embed: (text: string) => Promise<number[]>;
	/**
	 * Embed the prompt input. Defaults to `embed`. The live call site uses
	 * this hook to reuse its hash-gated stashed prompt vector instead of
	 * paying for a second embedding of the same input.
	 */
	embedPrompt?: (text: string, hash: string) => Promise<number[]>;
	/** Append one labeled row to the vector index; `hash` stamps :prompt rows. */
	appendIndexRow: (label: string, vec: number[], hash?: string) => void;
	/** Optional label guard (recovery): skip appends for rows already present. */
	hasIndexRow?: (label: string) => boolean;
	/** Store the round's promptEmbedding vector on the round file. */
	writeRoundEmbedding: (fileName: string, vec: number[]) => void;
}

export interface EmbedRoundRequest {
	fileName: string;
	userPrompt: string;
	responseText: string;
	/** Optional pre-rendered checkpoint summary text; embeds as a `:summary` row. */
	checkpointSummaryText?: string | null;
	maxResponseBytes?: number;
	promptNoiseOptions?: PromptNoiseOptions;
	promptMaxTokens?: number;
}

export interface EmbedRoundResult {
	/** True when the short-prompt policy dropped the prompt embedding. */
	promptDropped: boolean;
	/** The vector stored as the round's promptEmbedding, in the live convention. */
	promptEmbedding: number[];
}

/**
 * The index-row suffixes `embedRound` reproduces for a round with this prompt
 * and summary. A reindex replaces exactly these rows; any other suffix on disk
 * (a legacy `:round`/bare row, or a `:summary` whose source is gone) is an
 * orphan that must be preserved, not traded away.
 *
 * `:prompt` is reproduced only when the prompt survives the short-prompt drop
 * (F1, PR !141 review): a short prompt yields a `:response` row and no
 * `:prompt` row, so a stale `:prompt` row on such a round is an orphan —
 * treating it as reproducible would re-flag the round on every run forever,
 * because no reindex can ever replace it. `:response` is reproduced only for
 * nonempty response text. A short prompt with an empty response has no
 * policy-compliant vector input and remains explicitly non-convergent.
 * `:summary` is reproduced only when a summary text is present.
 */
export function reproducedIndexSuffixes(userPrompt: string, hasSummary: boolean, hasResponse = true): Set<string> {
	const suffixes = new Set<string>();
	if (hasResponse) suffixes.add(":response");
	if (!shouldDropEmbedding(countWordsInMessageContent(userPrompt))) suffixes.add(":prompt");
	if (hasSummary) suffixes.add(":summary");
	return suffixes;
}

/**
 * Suffixes whose staleness can force a model-change reindex. `:summary` is
 * excluded even though a reindex reproduces it: it is auxiliary and
 * content-dependent, so a `:summary` row whose source is gone would re-flag
 * the round forever (the #140 D4 non-convergence). A reindex triggered by a
 * forcing row still refreshes a reproduced `:summary` row; it just never
 * triggers one. `:round`/bare rows are never rewritten by a reindex, so they
 * never force one either.
 */
export const FORCING_INDEX_SUFFIXES: ReadonlySet<string> = new Set([":prompt", ":response"]);

/**
 * The suffixes whose staleness *may* force a reindex for a round with this
 * prompt and summary: `reproducedIndexSuffixes` restricted to
 * `FORCING_INDEX_SUFFIXES`. A short prompt's `:prompt` row is non-reproducible
 * (F1), so a stale one is an orphan rather than a reindex trigger.
 */
export function forcingReproducibleSuffixes(userPrompt: string, hasSummary: boolean, hasResponse = true): Set<string> {
	return new Set(
		[...reproducedIndexSuffixes(userPrompt, hasSummary, hasResponse)].filter((s) => FORCING_INDEX_SUFFIXES.has(s)),
	);
}

/** How a round's index rows classify under one model. `covered` is the shared
 * "this round is indexed" answer: it has at least one current-model forcing row
 * and no stale forcing row. It is the exact negation of the `just index` sweep's
 * enqueue condition, so the startup pending count and the sweep agree by
 * construction (issue #140 D1 / F2, PR !141 review). */
export interface RoundCoverage {
	hasReproducibleRow: boolean;
	hasStaleReproducibleRow: boolean;
	covered: boolean;
}

/**
 * Classify `entries` (all index rows for one round) against `currentModel`,
 * considering only `forcingSuffixes`. Legacy rows without a model are current
 * (issue #62), matching every other index reader.
 */
export function classifyRoundCoverage(
	entries: readonly { filePath: string; model?: string }[],
	currentModel: string,
	forcingSuffixes: ReadonlySet<string>,
	rowSuffix: (filePath: string) => string,
): RoundCoverage {
	let hasReproducibleRow = false;
	let hasStaleReproducibleRow = false;
	// Issue #149 (D-005/D-006): a stale row only forces a re-embed when the
	// same label suffix has no current-model row. Under the per-host shard
	// model a foreign shard's stale row cannot be rewritten by this host, so
	// treating it as a re-embed trigger would re-embed the round on every
	// sweep and never converge. A legacy row without a model column counts as
	// current (issue #62).
	const currentSuffixes = new Set<string>();
	const staleSuffixes = new Set<string>();
	for (const entry of entries) {
		const suffix = rowSuffix(entry.filePath);
		if (!forcingSuffixes.has(suffix)) continue;
		hasReproducibleRow = true;
		if (entry.model === undefined || entry.model === currentModel) currentSuffixes.add(suffix);
		else {
			hasStaleReproducibleRow = true;
			staleSuffixes.add(suffix);
		}
	}
	const staleOnly = [...staleSuffixes].some((suffix) => !currentSuffixes.has(suffix));
	return {
		hasReproducibleRow,
		hasStaleReproducibleRow,
		covered: hasReproducibleRow && !staleOnly,
	};
}

/**
 * Issue #149 (OI-5): does the host's OWN shard hold a stale forcing row that
 * only the own shard can replace?
 *
 * The merged coverage (`classifyRoundCoverage` over every shard) treats a
 * stale row as covered as soon as *another* shard holds a current-model row
 * for the same suffix. That is right for a read (the round is retrievable)
 * but wrong for a write: a foreign shard is read-only for this host
 * (decision 025), so nobody would ever replace the own shard's stale row and
 * it would keep feeding the mixed-model scoring (OI-1).
 *
 * The rule is deliberately narrow: true only when the own shard holds a
 * forcing row for a suffix that has no current-model row *in the own shard*.
 * A round the own shard does not hold at all is not stale — there is nothing
 * to replace — so a foreign-only round is never re-embedded, and the startup
 * pending predicate keeps its cross-shard meaning.
 */
export function ownShardHasStaleForcingRow(
	ownEntries: readonly { filePath: string; model?: string }[],
	currentModel: string,
	forcingSuffixes: ReadonlySet<string>,
	rowSuffix: (filePath: string) => string,
): boolean {
	const { hasReproducibleRow, covered } = classifyRoundCoverage(ownEntries, currentModel, forcingSuffixes, rowSuffix);
	return hasReproducibleRow && !covered;
}

/**
 * Embed one round under the single shared policy.
 *
 * Short-prompt drop (shouldDropEmbedding over the raw prompt's word count):
 * no :prompt row, no prompt embedding; the response is embedded alone and
 * its normalized vector becomes the round's promptEmbedding. Otherwise the
 * prompt goes through buildPromptEmbeddingInput (cleanup + clip + hash
 * stamp), the response is clipped to the configured budget, and the raw
 * combined vector becomes the round's promptEmbedding — exactly the live
 * agent_end convention.
 */
export async function embedRound(request: EmbedRoundRequest, deps: EmbedRoundDeps): Promise<EmbedRoundResult> {
	const {
		fileName,
		userPrompt,
		responseText,
		checkpointSummaryText,
		maxResponseBytes,
		promptNoiseOptions = DEFAULT_PROMPT_NOISE_CLEANUP,
		promptMaxTokens,
	} = request;
	const skipPrompt = shouldDropEmbedding(countWordsInMessageContent(userPrompt));

	if (skipPrompt) {
		const { clippedResponse } = buildAgentEndEmbeddingTexts("", responseText, maxResponseBytes);
		if (clippedResponse.length === 0) throw new Error("Short prompt with empty response has no embedding input");
		const responseVec = normalize(await deps.embed(clippedResponse));
		const responseLabel = `${fileName}:response`;
		if (!deps.hasIndexRow?.(responseLabel)) {
			deps.appendIndexRow(responseLabel, responseVec);
		}
		if (checkpointSummaryText) {
			const summaryVec = normalize(await deps.embed(checkpointSummaryText));
			const summaryLabel = `${fileName}:summary`;
			if (!deps.hasIndexRow?.(summaryLabel)) {
				deps.appendIndexRow(summaryLabel, summaryVec);
			}
		}
		deps.writeRoundEmbedding(fileName, responseVec);
		return { promptDropped: true, promptEmbedding: responseVec };
	}

	const { text: promptInput, hash: promptInputHash } = buildPromptEmbeddingInput(
		userPrompt,
		promptNoiseOptions,
		promptMaxTokens,
	);
	const { clippedResponse, combinedText } = buildAgentEndEmbeddingTexts(promptInput, responseText, maxResponseBytes);

	const promptVec = normalize(
		await (deps.embedPrompt ? deps.embedPrompt(promptInput, promptInputHash) : deps.embed(promptInput)),
	);
	const [responseVec, combinedVec] = await Promise.all([
		clippedResponse.length > 0 ? deps.embed(clippedResponse) : Promise.resolve(null),
		deps.embed(combinedText),
	]);

	const promptLabel = `${fileName}:prompt`;
	if (!deps.hasIndexRow?.(promptLabel)) {
		deps.appendIndexRow(promptLabel, promptVec, promptInputHash);
	}
	const responseLabel = `${fileName}:response`;
	if (responseVec !== null && !deps.hasIndexRow?.(responseLabel)) {
		// Normalized like the other appended rows: the label guard snapshot and
		// the pending-scan predicate read rows as stored, and a mixed-scale
		// duplicate on a re-run over the same shard is the F5 hazard.
		deps.appendIndexRow(responseLabel, normalize(responseVec));
	}
	if (checkpointSummaryText) {
		const summaryVec = normalize(await deps.embed(checkpointSummaryText));
		const summaryLabel = `${fileName}:summary`;
		if (!deps.hasIndexRow?.(summaryLabel)) {
			deps.appendIndexRow(summaryLabel, summaryVec);
		}
	}
	// Live convention: the round's promptEmbedding is the raw combined vector,
	// not the normalized index rows.
	deps.writeRoundEmbedding(fileName, combinedVec);
	return { promptDropped: false, promptEmbedding: combinedVec };
}
