import { countWordsInMessageContent, shouldDropEmbedding } from "./context-messages.ts";
import { filterCandidatesAsOf } from "./eval-metrics.ts";
import { indexRoundFileFromPath } from "./index-io.ts";
import type { IndexEntry } from "./index-storage.ts";
import type { RoundData, ToolCallDetail } from "./round-data.ts";
import { collectSearchRoundScores } from "./search-interactions.ts";

export type GoldenDifficulty = "miss" | "hard" | "control";

export interface WeakBaselineEntry {
	query: string;
	labels: string[];
	top5: Array<{ file: string; score: number }>;
	first_hit_rank: number | null;
	/**
	 * Retrieval mode the query was hit under in the baseline run, when the
	 * report carries it (golden runs emit `by_mode`; weak runs emit
	 * `mode: "similarity"` since fix/strata-tags Unit 1). Drives the tool
	 * stratum (fix/strata-tags Unit 1): a round is tagged `tool` only when its
	 * baseline retrieval mode was `tool`. Absent means the baseline recorded no
	 * mode — the causal tool-call fallback applies (fix/strata-tags Unit 2).
	 */
	mode?: string;
}

export type QueryStratum = "similarity" | "hybrid-lexical" | "text-match" | "tool";

/**
 * Issue #165 SC-7: deliberate stratification targets, as half-open query
 * counts [min, max). A stratum ships its actual eligible count when that is
 * below the minimum — never padded (SC-8).
 */
export const STRATUM_TARGETS: Record<QueryStratum, { min: number; max: number }> = {
	similarity: { min: 80, max: 120 },
	"hybrid-lexical": { min: 25, max: 40 },
	tool: { min: 15, max: 25 },
	// text-match has no target band in issue #165 ("plus text-match"): every
	// eligible query ships, no padding. The unbounded max is JSON-safe (a
	// literal Infinity does not serialize).
	"text-match": { min: 0, max: Number.MAX_SAFE_INTEGER },
};

/** Issue #165 SC-7: hybrid-lexical requires weak cosine — first_hit_rank null or greater than 5. */
export const HYBRID_WEAK_COSINE_MAX_STRONG_RANK = 5;

/** Corpus-wide occurrence floor for a lexical anchor token (the rare-anchor threshold). */
export const RARE_ANCHOR_MAX_DOC_FREQ = 3;

export interface GoldenQueryCandidate {
	query: string;
	prompt: string;
	difficulty: GoldenDifficulty;
	semblrActive: boolean;
	mode?: "similarity" | "tool" | "text-match" | "hybrid";
	tool_query?: string;
	firstHitRank?: number | null;
	/** Tool-call count on the source round — retained for the tool stratum; no longer forces the tag on its own (fix/strata-tags Unit 1). */
	toolCallCount?: number;
	/**
	 * The source round's tool calls — the causal-tool fallback signal for the
	 * tool stratum (fix/strata-tags Unit 2): with no recorded baseline mode, a
	 * call whose indexed text references a query term earns the tag.
	 */
	toolCalls?: ToolCallDetail[];
	/** Retrieval mode recorded for the query in the weak baseline; null when the baseline recorded none (fix/strata-tags Unit 1). */
	retrievalMode?: string | null;
	stratum?: QueryStratum;
}

export interface PoolQuery {
	query: string;
	prompt: string;
	promptEmbedding: number[];
	userTimestamp: number;
	parentId?: string | null;
	expandedRounds: string[];
	mode?: "similarity" | "tool" | "text-match" | "hybrid";
	tool_query?: string;
}

/**
 * Issue #177 F4: the lexical channel's BM25 seam — document count plus a
 * raw-score query scorer. The production builder satisfies it with the SQLite
 * store (`Bm25Store` in lib/bm25-store.ts), whose scoring is pushed down to
 * SQL so no corpus-sized BM25 structure lives in the caller's heap; fixtures
 * may satisfy it by wrapping an in-memory index.
 */
interface Bm25Scorer {
	readonly documentCount: number;
	score(query: string): Map<string, number>;
}

export interface PoolOptions {
	index: readonly IndexEntry[];
	rounds: ReadonlyMap<string, RoundData>;
	seed: number;
	/**
	 * Issue #165 SC-6: production BM25 scorer for the lexical channel. When
	 * absent, the naive token-overlap scoring is the fallback, so existing
	 * callers and fixtures keep their behavior.
	 */
	bm25?: Bm25Scorer | null;
	cosineTopN?: number;
	keywordTopN?: number;
	cap?: number;
}

function mulberry32(seed: number): () => number {
	let t = seed >>> 0;
	return () => {
		t += 0x6d2b79f5;
		let r = Math.imul(t ^ (t >>> 15), t | 1);
		r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
		return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffleSeeded<T>(values: readonly T[], seed: number): T[] {
	const rng = mulberry32(seed);
	const out = [...values];
	for (let index = out.length - 1; index > 0; index--) {
		const swapIndex = Math.floor(rng() * (index + 1));
		[out[index], out[swapIndex]] = [out[swapIndex], out[index]];
	}
	return out;
}

export function isFilePathQuery(prompt: string): boolean {
	return /(?:^|\s)(?:[./~]?[-\w]+\/[-\w./]+|[-\w]+\.[A-Za-z0-9]{1,10})(?:\s|$)/.test(prompt);
}

const QUOTED_IDENTIFIER_PATTERN = /"[A-Za-z_][\w./-]*"/;
const HOSTNAME_PATTERN = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\.[a-z]{2,}\b/i;

export type LexicalAnchorKind = "file-path" | "error-string" | "quoted-identifier" | "hostname";

/**
 * Issue #165 SC-7: the formalized query-type tag — the rare lexical anchors
 * that make a query a hybrid-lexical candidate, extending file-path
 * recognition. The anchor token is the identifier-ish portion of the match;
 * it must be rare corpus-wide (see {@link findRareLexicalAnchor}).
 */
export function findLexicalAnchors(prompt: string): Array<{ kind: LexicalAnchorKind; token: string }> {
	const anchors: Array<{ kind: LexicalAnchorKind; token: string }> = [];
	const filePathMatch = prompt.match(/(?:^|\s)([./~]?[-\w]+\/[-\w./]+|[-\w]+\.[A-Za-z0-9]{1,10})(?:\s|$)/);
	if (filePathMatch) anchors.push({ kind: "file-path", token: filePathMatch[1].replace(/^[./~]+/, "") });
	// R1.F2: the anchor carries the actual trigger word, not a synthetic 'error'
	// token — the presence check looks for the word that actually fired.
	const errorTriggerMatch = prompt.match(/\b(error|exception|traceback|failed|failure|crash|panic|timeout)\b/i);
	if (errorTriggerMatch) anchors.push({ kind: "error-string", token: errorTriggerMatch[1] });
	const quotedMatch = prompt.match(QUOTED_IDENTIFIER_PATTERN);
	if (quotedMatch) {
		anchors.push({ kind: "quoted-identifier", token: quotedMatch[0].slice(1, -1).split(/[./]/)[0] });
	}
	const hostnameMatch = prompt.match(HOSTNAME_PATTERN);
	if (hostnameMatch) anchors.push({ kind: "hostname", token: hostnameMatch[0] });
	return anchors;
}

export function classifyDifficulty(
	entry: Pick<WeakBaselineEntry, "first_hit_rank"> & { prompt?: string },
): GoldenDifficulty {
	if (entry.prompt && isFilePathQuery(entry.prompt)) return "hard";
	if (entry.first_hit_rank === 1 || entry.first_hit_rank === 2) return "control";
	if (entry.first_hit_rank === null) return "miss";
	return "hard";
}

export function selectGoldenQueries(
	candidates: readonly GoldenQueryCandidate[],
	opts: { seed: number; count: number },
): GoldenQueryCandidate[] {
	const eligible = shuffleSeeded(
		candidates.filter((candidate) => candidate.semblrActive),
		opts.seed,
	).sort((a, b) => {
		const difficultyOrder = { miss: 0, hard: 1, control: 2 } satisfies Record<GoldenDifficulty, number>;
		const diff = difficultyOrder[a.difficulty] - difficultyOrder[b.difficulty];
		return diff !== 0 ? diff : a.query.localeCompare(b.query);
	});
	const count = Math.min(opts.count, eligible.length);
	// R1.F5: stratum-directed selection — fill each stratum up to its SC-7 band
	// minimum first, then extend the bounded strata toward their maxima before
	// the unbounded text-match stratum absorbs the remainder (R2.F2), difficulty
	// mix as within-stratum tiebreak. Strata that cannot fill their minimum ship
	// smaller (never padded); capacity freed by a shortfall flows to the next
	// stratum, so a large --count still fills the bands. The chosen set is
	// capped at --count; when the bands sum above it, the largest stratum
	// (similarity) yields.
	const stratumOrder: QueryStratum[] = ["hybrid-lexical", "tool", "text-match", "similarity"];
	// Extend pass (R2.F2): bounded strata reach their band maxima before the
	// unbounded text-match stratum takes the remainder.
	const extendOrder: QueryStratum[] = ["hybrid-lexical", "tool", "similarity", "text-match"];
	const byStratum = new Map<QueryStratum, GoldenQueryCandidate[]>();
	for (const stratum of stratumOrder) byStratum.set(stratum, []);
	for (const candidate of eligible) {
		byStratum.get(candidate.stratum ?? "similarity")?.push(candidate);
	}
	const chosen: GoldenQueryCandidate[] = [];
	let remaining = count;
	for (const stratum of stratumOrder) {
		if (remaining <= 0) break;
		const pool = byStratum.get(stratum) ?? [];
		const target = STRATUM_TARGETS[stratum];
		const fill = Math.min(remaining, pool.length, target.min);
		chosen.push(...pool.slice(0, fill));
		remaining -= fill;
	}
	// Extend each stratum toward its band max with what remains (R2.F2: bounded
	// strata first, text-match last).
	for (const stratum of extendOrder) {
		if (remaining <= 0) break;
		const pool = byStratum.get(stratum) ?? [];
		const target = STRATUM_TARGETS[stratum];
		const already = chosen.filter((candidate) => (candidate.stratum ?? "similarity") === stratum).length;
		const extend = Math.min(remaining, pool.length - already, target.max - already);
		if (extend > 0) chosen.push(...pool.slice(already, already + extend));
		remaining -= extend;
	}
	// Overflow: the largest stratum yields when the bands sum above --count.
	if (remaining > 0) {
		const chosenSet = new Set(chosen);
		const overflow = eligible.filter((candidate) => !chosenSet.has(candidate));
		chosen.push(...overflow.slice(0, remaining));
	}
	return shuffleSeeded(chosen, opts.seed + 1);
}

/**
 * R1.F5: per-stratum selected counts against the SC-7 target bands — the
 * honest report of what the delivered worksheet actually composes. A stratum
 * below its band minimum is flagged (never padded).
 */
export interface StratumSelectionReport {
	stratum: QueryStratum;
	target: { min: number; max: number };
	selected: number;
	/** True when selected < target.min: the stratum ships smaller, never padded. */
	shortfall: boolean;
}

export function reportSelectedStrata(chosen: readonly GoldenQueryCandidate[]): StratumSelectionReport[] {
	return (Object.keys(STRATUM_TARGETS) as QueryStratum[]).map((stratum) => {
		const selected = chosen.filter((candidate) => (candidate.stratum ?? "similarity") === stratum).length;
		return {
			stratum,
			target: STRATUM_TARGETS[stratum],
			selected,
			shortfall: selected < STRATUM_TARGETS[stratum].min,
		};
	});
}

export function splitToken(raw: string): string[] {
	return raw
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[^a-z0-9]+/i)
		.map((token) => token.toLowerCase())
		.filter(Boolean);
}

export function tokenize(value: string): string[] {
	return splitToken(value.replace(/_/g, " "));
}

function lexicalScore(queryTerms: ReadonlySet<string>, text: string): number {
	const candidateTerms = new Set(tokenize(text));
	let score = 0;
	for (const term of queryTerms) {
		if (candidateTerms.has(term)) score++;
	}
	return score;
}

function uniqueFileNames(entries: readonly { filePath: string }[]): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const fileName = indexRoundFileFromPath(entry.filePath);
		if (seen.has(fileName)) continue;
		seen.add(fileName);
		names.push(fileName);
	}
	return names;
}

function uniqueInOrder(values: readonly string[]): string[] {
	const seen = new Set<string>();
	return values.filter((value) => {
		if (seen.has(value)) return false;
		seen.add(value);
		return true;
	});
}

function balancedCap(channels: readonly string[][], cap: number): string[] {
	const picked: string[] = [];
	const seen = new Set<string>();
	let added = true;
	for (let offset = 0; picked.length < cap && added; offset++) {
		added = false;
		for (const channel of channels) {
			const candidate = channel[offset];
			if (!candidate || seen.has(candidate)) continue;
			seen.add(candidate);
			picked.push(candidate);
			added = true;
			if (picked.length >= cap) break;
		}
	}
	return picked;
}

export function poolCandidates(query: PoolQuery, opts: PoolOptions): string[] {
	const cosineTopN = opts.cosineTopN ?? 12;
	const keywordTopN = opts.keywordTopN ?? 12;
	const cap = opts.cap ?? 20;
	const filtered = filterCandidatesAsOf(opts.index, opts.rounds, query.query, query.userTimestamp);
	const readRound = (filePath: string) => opts.rounds.get(indexRoundFileFromPath(filePath)) ?? null;
	const cosine = collectSearchRoundScores(filtered.entries, query.promptEmbedding, readRound)
		.slice(0, cosineTopN)
		.map((entry) => entry.fileName)
		.filter((file) => file !== query.query);

	const eligibleRounds = uniqueFileNames(filtered.entries).filter((file) => file !== query.query);
	const keyword =
		opts.bm25 && opts.bm25.documentCount > 0
			? // Issue #165 SC-6: the lexical channel ranks with production BM25
				// (the scorer seam — in production the SQLite store's push-down
				// score) over the same strictly-earlier candidate set —
				// term frequency, document length and inverse document frequency all
				// bear on the ranking, where naive overlap only counted term presence.
				// The query text is the query round's prompt, matching the hybrid
				// retrieval contract (eval-retrieval scores with `round.userPrompt`).
				Array.from(
					Array.from(opts.bm25.score(query.prompt).entries())
						.filter(([file]) => eligibleRounds.includes(file) && file !== query.query)
						.sort(([fileA, scoreA], [fileB, scoreB]) => scoreB - scoreA || fileA.localeCompare(fileB))
						.slice(0, keywordTopN)
						.map(([file]) => file),
				)
			: (() => {
					const queryTerms = new Set(tokenize(query.prompt));
					return eligibleRounds
						.map((file) => {
							const round = opts.rounds.get(file);
							return {
								file,
								score: round ? lexicalScore(queryTerms, `${round.userPrompt}\n${round.responseSequence}`) : 0,
							};
						})
						.filter((entry) => entry.score > 0)
						.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
						.slice(0, keywordTopN)
						.map((entry) => entry.file);
				})();

	const weak = uniqueInOrder([...(query.parentId ? [query.parentId] : []), ...query.expandedRounds]).filter(
		(file) => file !== query.query,
	);

	const capped = balancedCap([cosine, keyword, weak], cap);
	return shuffleSeeded(capped, opts.seed);
}

/**
 * Issue #165 SC-7: the rare lexical anchor check. An anchor is rare when its
 * full normalized term set occurs in at most {@link RARE_ANCHOR_MAX_DOC_FREQ}
 * indexed documents (phrase-level document frequency — decision 030 as
 * amended by PR #171 review round 2) AND at least one earlier round contains
 * it. The caller passes the strictly earlier-round texts (chronological
 * order, query round excluded) as `earlierTexts`; with no lexical artifact
 * the presence check is skipped (absence of evidence is not a veto), the
 * rarity check still applies.
 *
 * R1.F2: presence matches normalized token runs — every token of the anchor
 * must occur in the earlier text. A raw Set membership test can never match
 * anchors containing '/', '.' or '-' (tokenize splits on them), nor
 * mixed-case identifiers (camelCase-split text never yields the merged word).
 *
 * R2.F1: rarity is measured over the whole anchor phrase, not per subtoken —
 * an anchor whose subtokens are individually corpus-common is still rare when
 * its full phrase is uncommon, and a corpus-common whole phrase is rejected
 * regardless of its subtokens. `corpusDocTerms` holds one normalized term
 * set per indexed document (the same normalization tokenize applies); the
 * caller derives it from the BM25 document term frequencies.
 */
export function findRareLexicalAnchor(
	prompt: string,
	earlierTexts: ReadonlyMap<string, string>,
	corpusDocTerms: ReadonlyMap<string, ReadonlySet<string>>,
): { kind: LexicalAnchorKind; token: string; round: string } | null {
	for (const anchor of findLexicalAnchors(prompt)) {
		const anchorTerms = tokenize(anchor.token);
		if (anchorTerms.length === 0) continue;
		// R2.F1: rarity cap over the normalized anchor phrase — count the
		// documents whose term set contains every anchor term (whole-phrase
		// document frequency), not the frequency of each subtoken.
		let phraseDocFreq = 0;
		for (const terms of corpusDocTerms.values()) {
			if (anchorTerms.every((term) => terms.has(term))) phraseDocFreq++;
		}
		if (phraseDocFreq > RARE_ANCHOR_MAX_DOC_FREQ) continue;
		if (corpusDocTerms.size === 0) return { ...anchor, round: "" };
		for (const [round, text] of earlierTexts) {
			const textTerms = new Set(tokenize(text));
			if (anchorTerms.every((term) => textTerms.has(term))) return { ...anchor, round };
		}
	}
	return null;
}

/** Issue #165 SC-7: weak cosine — first_hit_rank null or greater than 5. */
export function hasWeakCosineForHybrid(firstHitRank: number | null | undefined): boolean {
	return firstHitRank === null || firstHitRank === undefined || firstHitRank > HYBRID_WEAK_COSINE_MAX_STRONG_RANK;
}

export interface QuerySessionInfo {
	expandedRounds: string[];
	semblrActive: boolean;
}

/**
 * Build the replayable golden universe from corpus rounds, session-derived
 * query info, and the weak baseline.
 *
 * A round enters the universe only when the weak baseline carries a
 * `per_query` entry for it — the baseline is the replayable-query contract:
 * every golden query round was retrieved against during the baseline run, and
 * the difficulty classification is derived from its recorded `first_hit_rank`.
 *
 * Issue #165 SC-5: query discovery works without full session transcripts — a
 * slim sampled snapshot carries only round files, and its rounds ARE the
 * semblr corpus. When a round has no session entry, it stays eligible with an
 * empty expansion set; the session-derived `semblrActive` flag still applies
 * wherever sessions are available (a round observed only in semblr-inactive
 * sessions is skipped).
 */
export function collectReplayableGoldenUniverse(
	rounds: ReadonlyMap<string, RoundData>,
	queryInfo: ReadonlyMap<string, QuerySessionInfo>,
	weakEntries: readonly WeakBaselineEntry[],
	anchorOptions?: {
		earlierTextsByQuery: ReadonlyMap<string, ReadonlyMap<string, string>>;
		corpusDocTerms: ReadonlyMap<string, ReadonlySet<string>>;
	},
): Array<GoldenQueryCandidate & PoolQuery> {
	const weakByQuery = new Map(weakEntries.map((entry) => [entry.query, entry]));
	const candidates: Array<GoldenQueryCandidate & PoolQuery> = [];
	const ranked: Array<GoldenQueryCandidate & PoolQuery> = [];
	for (const [query, round] of rounds) {
		if (shouldDropEmbedding(countWordsInMessageContent(round.userPrompt ?? ""))) continue;
		if (!round.promptEmbedding || typeof round.userTimestamp !== "number") continue;
		const info = queryInfo.get(query);
		// Sessions absent ⇒ corpus-derived eligibility; sessions present ⇒ the
		// semblr-active flag governs as before.
		if (info && !info.semblrActive) continue;
		// No weak-baseline entry ⇒ the round was never retrieved as a query in
		// the baseline run ⇒ not replayable as a golden query.
		const weak = weakByQuery.get(query);
		if (!weak) continue;
		const prompt = round.userPrompt ?? "";
		candidates.push({
			query,
			prompt,
			difficulty: classifyDifficulty({ first_hit_rank: weak.first_hit_rank ?? null, prompt }),
			semblrActive: info?.semblrActive ?? true,
			promptEmbedding: round.promptEmbedding,
			userTimestamp: round.userTimestamp,
			parentId: round.parentId,
			expandedRounds: info?.expandedRounds ?? [],
			firstHitRank: weak.first_hit_rank ?? null,
			toolCallCount: round.toolCallCount,
			toolCalls: round.toolCalls,
			retrievalMode: weak.mode ?? null,
		});
	}
	// Issue #165 SC-7: stratify deliberately — weak cosine plus a rare lexical
	// anchor in an earlier round earns hybrid-lexical; a tool retrieval earns
	// tool; BM25-anchorable queries without the hybrid conditions earn
	// text-match; plain queries earn similarity. The tag drives selection,
	// not weak cosine alone.
	// fix/strata-tags Unit 1: the tool stratum is earned by the baseline
	// retrieval mode, not by tool-call presence. Mere `toolCallCount > 0` no
	// longer forces the tag — a query retrieved via the tool index (mode
	// "tool" in the weak baseline) does, and with no recorded mode a tool call
	// causally related to the prompt still earns the tag (Unit 2 fallback).
	// fix/strata-tags Unit 2: the text-match stratum is reserved for
	// BM25-anchorable queries — an anchor-carrying prompt without the hybrid
	// conditions — and `similarity` is a real stratum again: no causal tool
	// signal and no lexical anchor at all.
	// R1.F3: the anchor search set is per query — rounds strictly earlier than
	// the candidate query only, matching the eval's filterCandidatesAsOf
	// contract. A global earlier-text map would admit anchors that sit in rounds
	// later than the query (unreachable under strict-earlier retrieval).
	const earlierTextsByQuery = anchorOptions?.earlierTextsByQuery;
	for (const candidate of candidates) {
		// fix/strata-tags Unit 2: causal-tool fallback — with no recorded
		// baseline mode, a tool call plausibly causally related to the prompt
		// still earns the tool tag. "Causally related" mirrors the replayable
		// tool contract: the tool index scores a declared tool query against
		// the round's indexed tool-call text (buildSearchableText). The check is
		// a whole-word match of the prompt's RARE lexical anchors against the
		// call text: only a call that mentions a prompt anchor is causally
		// related. Prompt content words are excluded — they are near-universal
		// in agent tool-call text (file paths, config keys) and matching on
		// them re-inflates the stratum Unit 1 deflated.
		if (candidate.retrievalMode === "tool") {
			candidate.stratum = "tool";
		} else if (candidate.retrievalMode === null && candidate.toolCalls && candidate.toolCalls.length > 0) {
			const callTexts = candidate.toolCalls.map((call) =>
				`${call.name} ${call.arguments} ${call.result_summary}`.toLowerCase(),
			);
			const anchorTerms = findLexicalAnchors(candidate.prompt)
				.map((anchor) => tokenize(anchor.token))
				.filter((terms) => terms.length > 0);
			const causallyRelated = callTexts.some((callText) => {
				for (const terms of anchorTerms) {
					if (terms.every((term) => new RegExp(`\\b${term}\\b`).test(callText))) return true;
				}
				return false;
			});
			// No causal tool signal: fall through to the lexical classification
			// below — a tool call unrelated to the prompt does not block the
			// query from earning its truthful stratum.
			if (causallyRelated) candidate.stratum = "tool";
		}
		if (candidate.stratum === undefined) {
			const earlierTexts = earlierTextsByQuery?.get(candidate.query);
			// The anchor is computed once and drives both classifications:
			// rare anchor + weak cosine ⇒ hybrid-lexical; anchor without the
			// hybrid conditions ⇒ text-match; no anchor ⇒ similarity.
			const rareAnchor =
				earlierTexts !== undefined &&
				earlierTexts.size > 0 &&
				findRareLexicalAnchor(candidate.prompt, earlierTexts, anchorOptions?.corpusDocTerms ?? new Map());
			if (
				earlierTexts !== undefined &&
				earlierTexts.size > 0 &&
				hasWeakCosineForHybrid(candidate.firstHitRank) &&
				rareAnchor
			) {
				candidate.stratum = "hybrid-lexical";
			} else {
				// fix/strata-tags Unit 2: text-match is reserved for
				// BM25-anchorable prompts — an anchor-carrying prompt without the
				// hybrid conditions (strong cosine, or no earlier-round
				// occurrence — both still replay under BM25). A prompt with no
				// lexical anchor at all is not anchorable and lands in the real
				// similarity stratum.
				const anchorable = Boolean(rareAnchor) || findLexicalAnchors(candidate.prompt).length > 0;
				candidate.stratum = anchorable ? "text-match" : "similarity";
			}
		}
		ranked.push(candidate);
	}
	return ranked;
}

/** Issue #165 SC-8: one stratum's honest report — target band, actual count, shortfall. */
export interface StratumReport {
	stratum: QueryStratum;
	target: { min: number; max: number };
	actual: number;
	/** True when actual < min: the stratum ships smaller, never padded. */
	shortfall: boolean;
}

/**
 * Issue #165 SC-8: report each stratum's target band, actual eligible count
 * and shortfall. A stratum below its minimum ships smaller with its true N
 * reported — never padded up to the target.
 */
export function reportStrata(candidates: ReadonlyArray<GoldenQueryCandidate & PoolQuery>): StratumReport[] {
	return (Object.keys(STRATUM_TARGETS) as QueryStratum[]).map((stratum) => {
		const actual = candidates.filter((candidate) => candidate.stratum === stratum).length;
		return {
			stratum,
			target: STRATUM_TARGETS[stratum],
			actual,
			shortfall: actual < STRATUM_TARGETS[stratum].min,
		};
	});
}
