import crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeBm25Scores } from "../lib/bm25-index.ts";
import { type Bm25Store, openBm25Store, rebuildBm25StoreFromRounds } from "../lib/bm25-store.ts";
import { countWordsInMessageContent, shouldDropEmbedding } from "../lib/context-messages.ts";
import { collectQueryWeakExpansions, readCorpusRounds } from "../lib/eval-corpus.ts";
import {
	aggregateQueryMetrics,
	computeCorpusHash,
	computeUncertainty,
	evaluateQueryMetrics,
	filterCandidatesAsOf,
	noiseRate,
	SMALL_N_FLOOR,
	type UncertaintyBlock,
} from "../lib/eval-metrics.ts";
import { indexRoundFileFromPath } from "../lib/index-io.ts";
import { shardNames } from "../lib/index-shards.ts";
import { discoverIndexArtifacts } from "../lib/index-sqlite.ts";
import { loadIndexSqliteMerged } from "../lib/index-sqlite-query.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import type { RoundData } from "../lib/round-data.ts";
import { resolveScriptConfig, type ScriptConfigOptions } from "../lib/script-config.ts";
import { collectSearchRoundScores } from "../lib/search-interactions.ts";
import {
	loadToolIndex,
	ownToolIndexPath,
	searchToolIndex,
	type ToolIndexRow,
	toolIndexPathForRoundsDir,
} from "../lib/search-tools.ts";
import { loadStatsFile } from "../lib/stats.ts";
import type { GoldenLabelsFile } from "./ingest-golden-labels.ts";

function defaultSessionsDir(corpusDir: string): string {
	return path.resolve(corpusDir, "sessions");
}

function parseArgValue(args: readonly string[], name: string): string | null {
	const index = args.indexOf(name);
	return index >= 0 ? (args[index + 1] ?? null) : null;
}

function sha256Json(value: unknown): string {
	return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function dedupe(values: readonly string[]): string[] {
	return [...new Set(values)];
}

export interface EvalRetrievalCounts {
	total_rounds: number;
	replayed: number;
	skipped_short: number;
	skipped_no_embedding: number;
	skipped_no_timestamp: number;
	skipped_no_labels: number;
	/** Hybrid/text-match queries skipped because no usable BM25 index exists (issue #164 EXT-1). */
	skipped_bm25_unavailable: number;
	/** Tool-mode queries skipped because they declare no tool_query (issue #167). */
	skipped_missing_tool_query: number;
}

export interface EvalRetrievalPerQuery {
	query: string;
	labels: string[];
	top5: Array<{ file: string; score: number }>;
	first_hit_rank: number | null;
	/**
	 * Retrieval mode this query was evaluated under (fix/strata-tags Unit 1).
	 * Consumers (build-golden-pool) read it to tag the golden tool stratum.
	 */
	mode: GoldenRetrievalMode;
}

export interface EvalRetrievalModeResult {
	hit_at_5: number;
	recall_at_5: number;
	mrr: number;
	per_query: EvalRetrievalPerQuery[];
	/** Issue #165 SC-9: actual evaluated N + sample-SE spread with the correlation caveat and small-N flag. */
	uncertainty: UncertaintyBlock;
}

export interface EvalRetrievalResult {
	kind: "weak" | "golden";
	config_hash: string;
	corpus: string;
	/**
	 * Issue #165 SC-9: corpus identity this run was computed against (sha256 over
	 * the corpus `rounds/` tree + chain-read-stats.json). Headline comparisons
	 * across different corpus_hash values are invalid — different corpora.
	 */
	corpus_hash: string;
	/** The labels artifact's recorded snapshot_hash when supplied by --golden; absent otherwise. */
	labels_snapshot_hash?: string;
	/** The embedding-index artifacts the corpus index was read from (issue #158 unit-016; issue #149's shard list, SQLite form). */
	shards: string[];
	counts: EvalRetrievalCounts;
	hit_at_5: number;
	recall_at_5: number;
	mrr: number;
	noise_rate: number | null;
	per_query: EvalRetrievalPerQuery[];
	by_mode?: Partial<Record<GoldenRetrievalMode, EvalRetrievalModeResult>>;
	/** Queries excluded from metrics with an explicit reason (issue #164 EXT-1); absent when empty. */
	skipped_queries?: Array<{ query: string; mode: GoldenRetrievalMode; reason: string }>;
}

export type GoldenRetrievalMode = "similarity" | "tool" | "text-match" | "hybrid";

export interface RunEvalRetrievalOptions extends ScriptConfigOptions {
	args?: string[];
	corpusDir?: string;
	sessionsDir?: string;
	outFile?: string | null;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: typeof fs;
	homedir?: () => string;
	gitRev?: string;
	/** Host id override for tests; defaults to the configured host id (`config.hostId`). */
	hostname?: string;
	/**
	 * BM25 store seam (issue #164, re-routed on the SQLite store in issue #159
	 * unit-004): `undefined` builds a non-writing store from the corpus rounds
	 * in an isolated temp directory (issue #177 F2 — the live corpus is never
	 * written); `null` forces the unavailable path so hybrid/text-match skip.
	 */
	bm25Store?: Bm25Store | null;
}

function loadGoldenLabels(filePath: string, fsImpl: typeof fs = fs): GoldenLabelsFile {
	return JSON.parse(fsImpl.readFileSync(filePath, "utf-8")) as GoldenLabelsFile;
}

export function evaluateRetrieval(options: {
	corpusDir: string;
	sessionsDir: string;
	index: readonly IndexEntry[];
	/** The shard files the index was read from (issue #149). */
	shards?: readonly string[];
	rounds: ReadonlyMap<string, RoundData>;
	statsPath: string;
	configHash: string;
	goldenLabels?: GoldenLabelsFile | null;
	toolIndex?: readonly ToolIndexRow[];
	modeFilter?: GoldenRetrievalMode | null;
	/** Corpus BM25 store for hybrid/text-match ranking (issue #164, #159 unit-004); null/empty ⇒ those modes skip. */
	bm25Store?: Bm25Store | null;
	/** Production blend weight (`SEMBLR_CONFIG.hybridSemanticWeight`), used by the hybrid branch. */
	hybridSemanticWeight?: number;
	fsImpl?: typeof fs;
}): EvalRetrievalResult {
	const fsImpl = options.fsImpl ?? fs;
	// Issue #165 SC-5: weak labels come from session transcripts; a slim sampled
	// snapshot has none, so the corpus-derived parentId labels carry the eval.
	const weakExpansions = options.goldenLabels ? null : collectQueryWeakExpansions(options.sessionsDir, fsImpl);
	const counts: EvalRetrievalCounts = {
		total_rounds: options.rounds.size,
		replayed: 0,
		skipped_short: 0,
		skipped_no_embedding: 0,
		skipped_no_timestamp: 0,
		skipped_no_labels: 0,
		skipped_bm25_unavailable: 0,
		skipped_missing_tool_query: 0,
	};
	const metricQueriesByMode = new Map<GoldenRetrievalMode, Array<{ labels: string[]; ranked: string[] }>>();
	const perQueryByMode = new Map<GoldenRetrievalMode, EvalRetrievalPerQuery[]>();
	const roundEntries = [...options.rounds.entries()].sort(([a], [b]) => a.localeCompare(b));
	const goldenByQuery = new Map((options.goldenLabels?.queries ?? []).map((entry) => [entry.query, entry]));
	const skippedQueries: Array<{ query: string; mode: GoldenRetrievalMode; reason: string }> = [];
	// A BM25 store is available only when it was provided and actually covers documents;
	// an empty document set scores nothing, which would masquerade as "no lexical hits".
	const lexicalAvailable = Boolean(options.bm25Store && options.bm25Store.documentCount > 0);
	const activeRoundEntries = options.goldenLabels
		? roundEntries.filter(([roundFile]) => {
				const entry = goldenByQuery.get(roundFile);
				const mode = entry?.mode ?? "similarity";
				return entry && (!options.modeFilter || mode === options.modeFilter);
			})
		: roundEntries;

	const readRound = (filePath: string): RoundData | null => {
		const roundFile = path.basename(indexRoundFileFromPath(filePath));
		return options.rounds.get(roundFile) ?? null;
	};

	for (const [roundFile, round] of activeRoundEntries) {
		const goldenEntry = goldenByQuery.get(roundFile);
		const mode: GoldenRetrievalMode = goldenEntry?.mode ?? "similarity";
		if (shouldDropEmbedding(countWordsInMessageContent(round.userPrompt ?? ""))) {
			counts.skipped_short++;
			continue;
		}
		// Issue #167: a tool-mode entry without tool_query cannot be ranked; record the
		// skip with a reason (issue164-EXT-1 mechanism) instead of aborting the whole run.
		const toolQuery = goldenEntry?.tool_query;
		if (mode === "tool" && !toolQuery) {
			counts.skipped_missing_tool_query++;
			skippedQueries.push({
				query: roundFile,
				mode,
				reason: "Missing tool_query — tool ranking impossible without a declared tool query",
			});
			continue;
		}
		// The hybrid channel needs the query embedding like similarity does (issue #164);
		// text-match is lexical-only and never requires an embedding.
		if ((mode === "similarity" || mode === "hybrid") && !round.promptEmbedding) {
			counts.skipped_no_embedding++;
			continue;
		}
		if (typeof round.userTimestamp !== "number") {
			counts.skipped_no_timestamp++;
			continue;
		}
		if ((mode === "hybrid" || mode === "text-match") && !lexicalAvailable) {
			counts.skipped_bm25_unavailable++;
			skippedQueries.push({
				query: roundFile,
				mode,
				reason: "BM25 index unavailable — lexical ranking impossible without a corpus index",
			});
			continue;
		}
		const queryTimestamp = round.userTimestamp;

		counts.replayed++;
		const rankedScores =
			mode === "tool"
				? (() => {
						const eligibleRoundFiles = [...options.rounds.entries()]
							.filter(
								([candidateFile, candidate]) =>
									candidateFile !== roundFile &&
									typeof candidate.userTimestamp === "number" &&
									candidate.userTimestamp < queryTimestamp,
							)
							.map(([candidateFile]) => candidateFile);
						// The loop guard above skips tool-mode entries without tool_query (issue #167),
						// so toolQuery is defined here; TS cannot carry that narrowing into the closure.
						return searchToolIndex(options.toolIndex ?? [], toolQuery as string, eligibleRoundFiles)
							.slice(0, 5)
							.map((entry) => ({
								fileName: entry.hash,
								bestScore: entry.matchedKeywordCount / entry.totalKeywords,
							}));
					})()
				: mode === "hybrid" || mode === "text-match"
					? (() => {
							// Issue #164 C2: hybrid goes through the production ordering —
							// normalizeBm25Scores over the store's frozen Okapi scores,
							// blended into collectSearchRoundScores, exactly as src/semblr.ts
							// searches. Issue #159 unit-004: the scores come from the SQLite
							// store instead of the legacy JSON index — identical formula and
							// normalization, new backing store.
							// BM25 deliberately scores the RAW prompt (production F3).
							const bm25Scores = normalizeBm25Scores(
								(options.bm25Store as Bm25Store).score(round.userPrompt ?? ""),
							);
							if (mode === "text-match") {
								// Text-match ranks BM25 alone over the strictly-earlier
								// candidates (C3). It cannot route through the collector:
								// an empty bm25Scores map forces semanticWeight=1 there,
								// which would silently evaluate non-matching queries as cosine.
								const eligibleFiles = new Set(
									filterCandidatesAsOf(options.index, options.rounds, roundFile, queryTimestamp).entries.map(
										(entry) => indexRoundFileFromPath(entry.filePath),
									),
								);
								return [...eligibleFiles]
									.filter((fileName) => bm25Scores.has(fileName))
									.sort((a, b) => (bm25Scores.get(b) ?? 0) - (bm25Scores.get(a) ?? 0))
									.slice(0, 5)
									.map((fileName) => ({ fileName, bestScore: bm25Scores.get(fileName) ?? 0 }));
							}
							return collectSearchRoundScores(
								filterCandidatesAsOf(options.index, options.rounds, roundFile, queryTimestamp).entries,
								round.promptEmbedding ?? [],
								readRound,
								{ bm25Scores, semanticWeight: options.hybridSemanticWeight ?? 0.7 },
							).slice(0, 5);
						})()
					: collectSearchRoundScores(
							filterCandidatesAsOf(options.index, options.rounds, roundFile, queryTimestamp).entries,
							round.promptEmbedding ?? [],
							readRound,
						).slice(0, 5);
		const ranked = rankedScores.map((entry) => entry.fileName);
		const labels = dedupe(
			goldenEntry
				? goldenEntry.labels
				: [
						...(typeof round.parentId === "string" && round.parentId ? [round.parentId] : []),
						...((weakExpansions?.get(roundFile) ?? []) as string[]),
					],
		).filter((label) => label !== roundFile);
		if (labels.length === 0) {
			counts.skipped_no_labels++;
			continue;
		}

		const metrics = evaluateQueryMetrics({
			labels: goldenEntry?.primary ? [goldenEntry.primary] : labels,
			ranked,
		});
		const metricQueries = metricQueriesByMode.get(mode) ?? [];
		metricQueries.push({ labels, ranked });
		metricQueriesByMode.set(mode, metricQueries);
		const perQuery = perQueryByMode.get(mode) ?? [];
		perQuery.push({
			query: roundFile,
			labels,
			top5: rankedScores.map((entry) => ({ file: entry.fileName, score: entry.bestScore })),
			first_hit_rank: metrics.firstHitRank,
			mode,
		});
		perQueryByMode.set(mode, perQuery);
	}

	const aggregateMode = (mode: GoldenRetrievalMode): EvalRetrievalModeResult => {
		const perQuery = perQueryByMode.get(mode) ?? [];
		const uncertainty = computeUncertainty([
			...perQuery
				.map((query) => ({ labels: query.labels, ranked: query.top5.map((entry) => entry.file) }))
				.map((query) => evaluateQueryMetrics(query)),
		]);
		const aggregates = options.goldenLabels
			? (() => {
					const queryCount = perQuery.length;
					if (queryCount === 0) return { hitAt5: 0, recallAt5: 0, mrr: 0 };
					const totals = perQuery.reduce(
						(acc, query) => {
							const goldenEntry = goldenByQuery.get(query.query);
							const ranked = query.top5.map((entry) => entry.file);
							const recallMetrics = evaluateQueryMetrics({ labels: query.labels, ranked });
							const mrrMetrics = evaluateQueryMetrics({
								labels: goldenEntry?.primary ? [goldenEntry.primary] : query.labels.slice(0, 1),
								ranked,
							});
							acc.hitAt5 += recallMetrics.hitAt5;
							acc.recallAt5 += recallMetrics.recallAt5;
							acc.mrr += mrrMetrics.mrr;
							return acc;
						},
						{ hitAt5: 0, recallAt5: 0, mrr: 0 },
					);
					return {
						hitAt5: totals.hitAt5 / queryCount,
						recallAt5: totals.recallAt5 / queryCount,
						mrr: totals.mrr / queryCount,
					};
				})()
			: aggregateQueryMetrics(metricQueriesByMode.get(mode) ?? []);
		return {
			hit_at_5: aggregates.hitAt5,
			recall_at_5: aggregates.recallAt5,
			mrr: aggregates.mrr,
			per_query: perQuery,
			uncertainty,
		};
	};
	const similarity = aggregateMode("similarity");
	// fix/strata-tags Unit 1: emit the retrieval mode on every weak-baseline
	// per_query entry too, so build-golden-pool can tag the golden tool stratum
	// from the mode the query was hit under. Weak runs replay similarity only,
	// so every entry carries "similarity".
	const weakPerQuery: EvalRetrievalPerQuery[] = similarity.per_query.map((entry) => ({
		...entry,
		mode: "similarity",
	}));
	const modes = options.goldenLabels
		? ([
				...new Set(activeRoundEntries.map(([roundFile]) => goldenByQuery.get(roundFile)?.mode ?? "similarity")),
			] as GoldenRetrievalMode[])
		: [];
	return {
		kind: options.goldenLabels ? "golden" : "weak",
		config_hash: options.configHash,
		corpus: path.basename(options.corpusDir),
		corpus_hash: computeCorpusHash(options.corpusDir, fsImpl),
		...(options.goldenLabels?.snapshot_hash ? { labels_snapshot_hash: options.goldenLabels.snapshot_hash } : {}),
		shards: shardNames(options.shards ?? []),
		counts,
		hit_at_5: similarity.hit_at_5,
		recall_at_5: similarity.recall_at_5,
		mrr: similarity.mrr,
		noise_rate: noiseRate(loadStatsFile(options.statsPath)),
		per_query: weakPerQuery,
		...(options.goldenLabels
			? { by_mode: Object.fromEntries(modes.map((mode) => [mode, aggregateMode(mode)])) }
			: {}),
		...(skippedQueries.length > 0 ? { skipped_queries: skippedQueries } : {}),
	};
}

export async function runEvalRetrieval(options: RunEvalRetrievalOptions = {}): Promise<number> {
	const args = options.args ?? process.argv.slice(2);
	const fsImpl = options.fsImpl ?? fs;
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const homedir = options.homedir ?? os.homedir;
	const corpusDir = options.corpusDir ?? parseArgValue(args, "--corpus");
	const outFile = options.outFile ?? parseArgValue(args, "--out");
	const goldenFile = parseArgValue(args, "--golden");
	const modeArg = parseArgValue(args, "--mode");
	const VALID_MODES: readonly GoldenRetrievalMode[] = ["similarity", "tool", "text-match", "hybrid"];
	if (modeArg && !VALID_MODES.includes(modeArg as GoldenRetrievalMode)) {
		err.error(`Invalid --mode: ${modeArg}. Expected similarity, tool, text-match, or hybrid.`);
		return 1;
	}
	const modeFilter = (modeArg as GoldenRetrievalMode | null) ?? null;

	if (!corpusDir) {
		err.error(
			"Usage: npx tsx scripts/eval-retrieval.ts --corpus <dir> [--sessions <dir>] [--out <file>] [--golden <file>] [--mode <similarity|tool|text-match|hybrid>]",
		);
		return 1;
	}

	const resolvedCorpusDir = path.resolve(corpusDir.replace(/^~(?=$|\/)/, homedir()));
	const sessionsDir =
		options.sessionsDir ?? parseArgValue(args, "--sessions") ?? defaultSessionsDir(resolvedCorpusDir);
	const resolvedSessionsDir = path.resolve(sessionsDir.replace(/^~(?=$|\/)/, homedir()));
	const roundsDir = path.join(resolvedCorpusDir, "rounds");
	// Issue #152: the corpus tool index is read from the host's own artifact
	// (`index-tools.<hostId>.fulltext.csv`). Issue #152 F6: on a pre-152
	// single-host corpus the own artifact does not exist yet — fall back to the
	// legacy `index-tools.fulltext.csv` so tool-mode eval works without a
	// migration (single-host behavior is unchanged).
	const scriptConfig = resolveScriptConfig(options);
	const hostId = options.hostname ?? scriptConfig.hostId;
	let toolIndexPath = ownToolIndexPath(roundsDir, hostId);
	if (!fsImpl.existsSync(toolIndexPath)) {
		const legacyToolPath = toolIndexPathForRoundsDir(roundsDir);
		if (fsImpl.existsSync(legacyToolPath)) toolIndexPath = legacyToolPath;
	}
	const statsPath = path.join(resolvedCorpusDir, "chain-read-stats.json");
	const resolvedGoldenFile = goldenFile ? path.resolve(goldenFile.replace(/^~(?=$|\/)/, homedir())) : null;

	if (!fsImpl.existsSync(roundsDir)) {
		err.error(`Corpus rounds directory does not exist: ${roundsDir}`);
		return 1;
	}
	// Issue #158 unit-016: the corpus index is the SQLite store — the merged
	// read spans every host's SQLite artifact (`index.<hostId>.sqlite`); legacy
	// CSV shards are not read (A-2: the first write adopts and converts them).
	// An empty artifact set is an empty corpus, not an error.
	const shards = discoverIndexArtifacts(roundsDir, fsImpl)
		.filter((artifact) => artifact.ownership !== "legacy")
		.map((artifact) => artifact.path);
	if (resolvedGoldenFile && !fsImpl.existsSync(resolvedGoldenFile)) {
		err.error(`Golden labels file does not exist: ${resolvedGoldenFile}`);
		return 1;
	}
	const goldenLabels = resolvedGoldenFile ? loadGoldenLabels(resolvedGoldenFile, fsImpl) : null;
	if (goldenLabels?.queries.some((query) => query.mode === "tool") && !fsImpl.existsSync(toolIndexPath)) {
		err.error(`Corpus tool index does not exist: ${toolIndexPath}`);
		return 1;
	}

	// Issue #177 F2: the eval BM25 store is built AFTER corpus validation and
	// NEVER writes the live corpus — the store lives in an isolated temp
	// directory and is rebuilt from the corpus round files (read-only). The
	// rounds are the source of truth (D-010), so rebuilding them is equivalent
	// to serving the corpus artifact when the two agree, and strictly more
	// correct when the artifact is stale. The temp directory is removed after
	// the run; a build failure degrades to lexical-unavailable (the
	// hybrid/text-match skip path), never to a crash.
	let bm25Store: Bm25Store | null = options.bm25Store ?? null;
	if (options.bm25Store === undefined) {
		let evalStoreDir: string | null = null;
		try {
			evalStoreDir = fsImpl.mkdtempSync(path.join(os.tmpdir(), "semblr-eval-bm25-"));
			const store = openBm25Store(evalStoreDir, { configuredHostId: hostId, fsImpl });
			rebuildBm25StoreFromRounds(store, roundsDir, { fsImpl });
			bm25Store = store.documentCount > 0 ? store : null;
		} catch {
			bm25Store = null;
		} finally {
			if (evalStoreDir !== null) {
				try {
					fsImpl.rmSync(evalStoreDir, { recursive: true, force: true });
				} catch {
					// Best-effort cleanup: the temp directory is disposable.
				}
			}
		}
	}

	const result = evaluateRetrieval({
		corpusDir: resolvedCorpusDir,
		sessionsDir: resolvedSessionsDir,
		index: loadIndexSqliteMerged(roundsDir, { hostname: hostId, warn: (message) => err.error(message) }),
		shards,
		rounds: readCorpusRounds(roundsDir, fsImpl),
		statsPath,
		configHash: sha256Json({
			git_rev: options.gitRev ?? "not_available_without_git",
			cli_args: {
				corpus: resolvedCorpusDir,
				sessions: resolvedSessionsDir,
				golden: resolvedGoldenFile,
				mode: modeFilter,
			},
			metric_params: {
				top_k: 5,
				min_words: 20,
				labels: resolvedGoldenFile ? "golden" : "parentId+get_round_details",
				mrr_target: resolvedGoldenFile ? "primary_else_first_label" : "first_relevant",
				as_of: "strictly earlier",
			},
		}),
		goldenLabels,
		toolIndex: loadToolIndex(toolIndexPath, fsImpl),
		modeFilter,
		bm25Store,
		hybridSemanticWeight: scriptConfig.hybridSemanticWeight,
		fsImpl,
	});

	for (const skipped of result.skipped_queries ?? []) {
		err.error(`Skipping ${skipped.mode} query ${skipped.query}: ${skipped.reason}`);
	}

	// Issue #165 SC-9: surface uncertainty and identity on stderr so the report is
	// interpretable without re-reading the JSON.
	for (const [mode, modeResult] of Object.entries(result.by_mode ?? {})) {
		const { uncertainty } = modeResult;
		if (uncertainty.n === 0) {
			err.error(`Mode ${mode}: N=0 — no queries evaluated; no metrics or uncertainty for this mode.`);
			continue;
		}
		if (uncertainty.small_n) {
			err.error(
				`Mode ${mode}: N=${uncertainty.n} < ${SMALL_N_FLOOR} — small-N noise warning: no finite precision is reported (se fields are null); treat the point estimates as indicative only.`,
			);
			continue;
		}
		err.error(
			`Mode ${mode}: N=${uncertainty.n}, se(hit@5)=${uncertainty.se_hit_at_5}, se(recall@5)=${uncertainty.se_recall_at_5}, se(mrr)=${uncertainty.se_mrr} — ${uncertainty.method}`,
		);
	}
	if (result.labels_snapshot_hash && result.labels_snapshot_hash !== result.corpus_hash) {
		err.error(
			`WARNING: labels snapshot_hash ${result.labels_snapshot_hash} does not match the evaluated corpus_hash ${result.corpus_hash} — headline comparisons across this mismatch are invalid (the labels were ingested against a different corpus).`,
		);
	}

	const rendered = `${JSON.stringify(result, null, 2)}\n`;
	if (outFile) {
		fsImpl.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
		fsImpl.writeFileSync(path.resolve(outFile), rendered);
	} else {
		out.log(rendered.trimEnd());
	}
	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runEvalRetrieval();
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
