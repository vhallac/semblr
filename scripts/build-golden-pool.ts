import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { roundTextForBm25, tokenizeBm25 } from "../lib/bm25-index.ts";
import { type Bm25Store, openBm25Store, rebuildBm25StoreFromRounds } from "../lib/bm25-store.ts";
import { gatherSessionFiles, parseArgValue, readCorpusRounds } from "../lib/eval-corpus.ts";
import {
	collectReplayableGoldenUniverse,
	type GoldenQueryCandidate,
	poolCandidates,
	type QueryStratum,
	reportSelectedStrata,
	reportStrata,
	type StratumReport,
	type StratumSelectionReport,
	selectGoldenQueries,
	type WeakBaselineEntry,
} from "../lib/eval-golden.ts";
import { collectWeakLabelExpansionsFromSessionJsonl } from "../lib/eval-labels.ts";
import { resolveHostId } from "../lib/host-id.ts";
import { describeShardSet, shardNames } from "../lib/index-shards.ts";
import { discoverIndexArtifacts } from "../lib/index-sqlite.ts";
import { loadIndexSqliteMerged } from "../lib/index-sqlite-query.ts";
import type { RoundData } from "../lib/round-data.ts";

const SEMBLR_ACTIVITY_SIGNALS = [
	"search_interactions",
	"get_round_details",
	"get_tool_details",
	"RECENCY LIST",
	"RELEVANCE LIST",
	"CONTEXT BUILDING REFERENCES",
] as const;

function expandHome(value: string, homedir: () => string): string {
	return value.replace(/^~(?=$|\/)/, homedir());
}

function defaultSessionsDir(corpusDir: string): string {
	return path.resolve(corpusDir, "sessions");
}

function defaultBaselinePath(): string {
	return path.resolve("docs/eval/baseline-weak.json");
}

function defaultPoolPath(): string {
	return path.resolve("docs/eval/golden-pool.local.json");
}

function defaultWorksheetPath(): string {
	return path.resolve("docs/eval/golden-worksheet.local.md");
}

function parseIntArg(args: readonly string[], name: string, fallback: number): number {
	const raw = parseArgValue(args, name);
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function readWeakEntries(filePath: string, fsImpl: typeof fs = fs): WeakBaselineEntry[] {
	const parsed = JSON.parse(fsImpl.readFileSync(filePath, "utf-8")) as { per_query?: WeakBaselineEntry[] };
	return Array.isArray(parsed.per_query) ? parsed.per_query : [];
}

function isSemblrActiveSession(rawSession: string): boolean {
	return SEMBLR_ACTIVITY_SIGNALS.some((signal) => rawSession.includes(signal));
}

function compactExcerpt(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function buildCandidateExcerpt(
	round: Partial<Pick<RoundData, "userPrompt" | "responseSequence">>,
	maxLength = 250,
): string {
	const prompt = compactExcerpt(round.userPrompt ?? "");
	const response = compactExcerpt(round.responseSequence ?? "");
	const combined = response ? `${prompt} ${response}`.trim() : prompt;
	if (combined.length <= maxLength) return combined;
	if (maxLength <= 1) return combined.slice(0, maxLength);
	return `${combined.slice(0, maxLength - 1).trimEnd()}…`;
}

export function collectQueryInfo(
	sessionsDir: string,
	fsImpl: typeof fs = fs,
): Map<string, { expandedRounds: string[]; semblrActive: boolean }> {
	const info = new Map<string, { expandedRounds: string[]; semblrActive: boolean }>();
	for (const sessionFile of gatherSessionFiles(sessionsDir, fsImpl)) {
		const rawSession = fsImpl.readFileSync(sessionFile, "utf-8");
		const labels = collectWeakLabelExpansionsFromSessionJsonl(rawSession);
		const semblrActive = isSemblrActiveSession(rawSession);
		for (const [query, expandedRounds] of labels) {
			info.set(query, { expandedRounds, semblrActive });
		}
	}
	return info;
}

function formatRange(range: { min: number; max: number }): string {
	return Number.isFinite(range.max) ? `${range.min}–${range.max}` : `${range.min}+`;
}

/** Issue #165 SC-8: render the stratum summary — target bands, actual counts, shortfalls. */
export function renderStratumSummary(strata: readonly StratumReport[]): string {
	const rows = strata.map((entry) => {
		const band = `${formatRange(entry.target)} target, ${entry.actual} actual`;
		return entry.shortfall ? `${entry.stratum}: ${band} (shortfall — not padded)` : `${entry.stratum}: ${band}`;
	});
	return rows.join("\n");
}

/**
 * R1.F5: render the selected-strata summary — target bands against the counts
 * the delivered worksheet actually composes, with honest shortfall flags.
 */
export function renderSelectedStratumSummary(reports: readonly StratumSelectionReport[]): string {
	const rows = reports.map((entry) => {
		const band = `${formatRange(entry.target)} target, ${entry.selected} selected`;
		return entry.shortfall ? `${entry.stratum}: ${band} (shortfall — not padded)` : `${entry.stratum}: ${band}`;
	});
	return rows.join("\n");
}

export function renderWorksheet(
	pool: GoldenPoolFile,
	strata: readonly StratumReport[],
	selectedStrata?: readonly StratumSelectionReport[],
	isChecked?: (query: string, file: string) => boolean,
): string {
	const sections = pool.queries.map((query, index) => {
		const candidates = query.candidates
			.map((candidate) => {
				const mark = isChecked?.(query.query, candidate.file) ? "x" : " ";
				return `- [${mark}] ${candidate.file}\n      excerpt: ${candidate.excerpt}`;
			})
			.join("\n");
		const modeInfo = query.mode
			? `Mode: ${query.mode}${query.tool_query ? ` (tool_query: ${query.tool_query})` : ""}\n\n`
			: "";
		return `## ${index + 1}. ${query.query}\n\nPrompt:\n\n> ${query.prompt.replace(/\n/g, "\n> ")}\n\nDifficulty: ${query.difficulty}\n\nStratum: ${query.stratum ?? "similarity"}\n\n${modeInfo}Mark all true labels from the pool below by changing [ ] to [x]. Mark one selected round as (primary) on its checkbox line, for example: - [x] candidate.json (primary)\n\n${candidates}`;
	});

	const selectedSection = selectedStrata
		? `\n\nSelected strata summary:\n\n${renderSelectedStratumSummary(selectedStrata)}`
		: "";
	// R2.F6: the lexical channel's status is stated explicitly so a degraded
	// (naive-overlap) build is visible to the worksheet reader.
	const bm25StatusLine =
		pool.bm25_status === "degraded-naive-overlap"
			? "BM25 lexical channel: DEGRADED — store build failed; candidates ranked with naive token-overlap fallback (intended degraded behavior, issue #177 R2.F6)\n\n"
			: "BM25 lexical channel: bm25\n\n";
	return `# Golden worksheet\n\nSource pool: ${pool.source_pool}\nCorpus: ${pool.corpus}\n${bm25StatusLine}\nStratum summary:\n\n${renderStratumSummary(strata)}${selectedSection}\n\n${sections.join("\n\n")}${sections.length ? "\n" : ""}`;
}

export interface GoldenPoolCandidate {
	file: string;
	excerpt: string;
}

export interface GoldenPoolQuery {
	query: string;
	prompt: string;
	difficulty: "miss" | "hard" | "control";
	mode?: "similarity" | "tool" | "text-match" | "hybrid";
	tool_query?: string;
	/** Issue #165 SC-7: the deliberate stratum tag that drove selection. */
	stratum?: QueryStratum;
	candidates: GoldenPoolCandidate[];
}

export interface GoldenPoolFile {
	kind: "golden-pool";
	version: 1;
	corpus: string;
	source_pool: string;
	/** Issue #165 SC-8: per-stratum target bands, actual counts and shortfalls. */
	strata?: StratumReport[];
	/** R1.F5: per-stratum target bands against the selected (delivered) counts. */
	selected_strata?: StratumSelectionReport[];
	/** R2.F6: lexical-channel status — "degraded-naive-overlap" when the BM25 store build failed. */
	bm25_status?: "active" | "degraded-naive-overlap";
	queries: GoldenPoolQuery[];
}

export interface RunBuildGoldenPoolOptions {
	args?: string[];
	corpusDir?: string;
	sessionsDir?: string;
	baselineFile?: string;
	outFile?: string;
	worksheetFile?: string;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: typeof fs;
	homedir?: () => string;
}

export async function runBuildGoldenPool(options: RunBuildGoldenPoolOptions = {}): Promise<number> {
	const args = options.args ?? process.argv.slice(2);
	const fsImpl = options.fsImpl ?? fs;
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const homedir = options.homedir ?? os.homedir;
	const corpusDir = options.corpusDir ?? parseArgValue(args, "--corpus");
	const outFile = options.outFile ?? parseArgValue(args, "--out") ?? defaultPoolPath();
	const worksheetFile = options.worksheetFile ?? parseArgValue(args, "--worksheet") ?? defaultWorksheetPath();
	const baselineFile = options.baselineFile ?? parseArgValue(args, "--baseline") ?? defaultBaselinePath();
	const seed = parseIntArg(args, "--seed", 1);
	const count = parseIntArg(args, "--count", 30);

	if (!corpusDir) {
		err.error(
			"Usage: npx tsx scripts/build-golden-pool.ts --corpus <dir> [--sessions <dir>] [--baseline <file>] [--out <file>] [--worksheet <file>] [--seed <n>] [--count <n>]",
		);
		return 1;
	}

	const resolvedCorpusDir = path.resolve(expandHome(corpusDir, homedir));
	const sessionsDir =
		options.sessionsDir ?? parseArgValue(args, "--sessions") ?? defaultSessionsDir(resolvedCorpusDir);
	const resolvedSessionsDir = path.resolve(expandHome(sessionsDir, homedir));
	const resolvedBaselineFile = path.resolve(expandHome(baselineFile, homedir));
	const resolvedOutFile = path.resolve(expandHome(outFile, homedir));
	const resolvedWorksheetFile = path.resolve(expandHome(worksheetFile, homedir));
	const roundsDir = path.join(resolvedCorpusDir, "rounds");

	if (!fsImpl.existsSync(roundsDir)) {
		err.error(`Corpus rounds directory does not exist: ${roundsDir}`);
		return 1;
	}
	// Issue #158 unit-017: the corpus index is the SQLite store — the merged
	// read spans every host's SQLite artifact (`index.<hostId>.sqlite`); legacy
	// CSV shards are not read (A-2: the first write adopts and converts them).
	// An empty artifact set is an empty corpus, not an error.
	const shards = discoverIndexArtifacts(roundsDir, fsImpl)
		.filter((artifact) => artifact.ownership !== "legacy")
		.map((artifact) => artifact.path);
	if (!fsImpl.existsSync(resolvedBaselineFile)) {
		err.error(`Weak baseline does not exist: ${resolvedBaselineFile}`);
		return 1;
	}

	const rounds = readCorpusRounds(roundsDir, fsImpl);
	const hostId = resolveHostId({ warn: (message) => err.error(message) }).hostId;
	const index = loadIndexSqliteMerged(roundsDir, { hostname: hostId, warn: (message) => err.error(message) });
	out.log(`Corpus shards read: ${describeShardSet(shardNames(shards))}`);
	// Issue #165 SC-6: the lexical candidate channel ranks with production BM25.
	// Issue #177 F4: the channel routes through the SQLite store — an isolated
	// temp store rebuilt from the round files (round files are truth, D-010),
	// never the corpus artifact and never an in-memory index build; scoring is
	// pushed down to SQL, so the builder holds no corpus-sized BM25 structure.
	// Nothing is ever written to the corpus. A build failure degrades to
	// lexical-unavailable (poolCandidates' naive-overlap fallback), never to a
	// crash. That scoped naive fallback is the intended degraded behavior, not
	// an anomaly: it is announced (a warning on stderr) and recorded as an
	// explicit degraded status (`bm25_status: "degraded-naive-overlap"`) in the
	// pool file and the rendered worksheet (issue #177 R2.F6), so a silently
	// degraded pool is never mistaken for a fully-scored one. The temp
	// directory is disposable once the store is built (the open handle keeps
	// serving the unlinked file, as in eval-retrieval).
	let bm25Status: "active" | "degraded-naive-overlap" = "active";
	let bm25Store: Bm25Store | null = null;
	let poolStoreDir: string | null = null;
	try {
		poolStoreDir = fsImpl.mkdtempSync(path.join(os.tmpdir(), "semblr-golden-pool-bm25-"));
		const store = openBm25Store(poolStoreDir, { configuredHostId: hostId, fsImpl });
		rebuildBm25StoreFromRounds(store, roundsDir, { fsImpl });
		bm25Store = store.documentCount > 0 ? store : null;
	} catch (error) {
		bm25Store = null;
		bm25Status = "degraded-naive-overlap";
		err.error(
			`Warning: BM25 store build failed (${error instanceof Error ? error.message : String(error)}); ` +
				"lexical candidates degrade to naive token-overlap scoring " +
				"(intended degraded behavior, issue #177 R2.F6).",
		);
	} finally {
		if (poolStoreDir !== null) {
			try {
				fsImpl.rmSync(poolStoreDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup: the temp directory is disposable.
			}
		}
	}
	const weakEntries = readWeakEntries(resolvedBaselineFile, fsImpl);
	// Issue #165 SC-7: rare-anchor detection needs the strictly earlier-round
	// texts and the corpus term frequencies — both derivable from the round
	// files (the term sets from the frozen BM25 tokenizer, below).
	// R1.F3: the anchor search set is per candidate query — rounds with
	// userTimestamp strictly earlier than the candidate only (matching the
	// eval's filterCandidatesAsOf contract). A-1 baseline-query policy
	// (findings.md): weak-baseline query rounds MAY carry the anchor when
	// they are earlier than the candidate — the filter keys on timestamp
	// order only, not on query membership. Source ordering is by timestamp
	// ascending so the per-query maps preserve chronological order.
	const anchorSourceTexts = new Map<string, string>();
	for (const [file, round] of [...rounds].sort((a, b) => (a[1].userTimestamp ?? 0) - (b[1].userTimestamp ?? 0))) {
		anchorSourceTexts.set(
			file,
			roundTextForBm25({ userPrompt: round.userPrompt, responseSequence: round.responseSequence }),
		);
	}
	const earlierTextsByQuery = new Map<string, Map<string, string>>();
	for (const [file, round] of rounds) {
		if (typeof round.userTimestamp !== "number") continue;
		const earlier = new Map<string, string>();
		for (const [otherFile, text] of anchorSourceTexts) {
			if (otherFile === file) continue;
			const otherTimestamp = rounds.get(otherFile)?.userTimestamp;
			if (typeof otherTimestamp !== "number" || otherTimestamp >= round.userTimestamp) continue;
			earlier.set(otherFile, text);
		}
		earlierTextsByQuery.set(file, earlier);
	}
	// R2.F1: the rarity cap is measured at phrase level — collect the per-doc
	// normalized term sets (one set per indexed document) the anchor check counts
	// whole-phrase document frequency over, not a per-term frequency map.
	// Issue #177 F4: derived from the round files with the frozen BM25
	// tokenizer — the same term sets the store holds, without materialising the
	// index itself. Gated on the store build exactly like the pre-F4 index gate.
	const corpusDocTerms = new Map<string, ReadonlySet<string>>();
	if (bm25Store) {
		for (const [fileName, round] of rounds) {
			if (fileName.startsWith("index")) continue;
			corpusDocTerms.set(fileName, new Set(tokenizeBm25(roundTextForBm25(round))));
		}
	}
	const queryInfo = collectQueryInfo(resolvedSessionsDir, fsImpl);
	const universe = collectReplayableGoldenUniverse(rounds, queryInfo, weakEntries, {
		earlierTextsByQuery,
		corpusDocTerms,
	});
	const universeByQuery = new Map(universe.map((query) => [query.query, query]));
	const chosen = selectGoldenQueries(universe, { seed, count });
	// R1.F1 (issue #164): the replayable universe carries no mode/tool_query —
	// declared taxonomy lives only in an existing pool file, hand-declared by the
	// operator. Carry it over, keyed by query, so a rebuild never strips it.
	const declaredTaxonomy = new Map<string, Pick<GoldenPoolQuery, "mode" | "tool_query" | "stratum">>();
	if (fsImpl.existsSync(resolvedOutFile)) {
		try {
			const existing = JSON.parse(fsImpl.readFileSync(resolvedOutFile, "utf-8")) as GoldenPoolFile;
			for (const query of existing.queries ?? []) {
				declaredTaxonomy.set(query.query, {
					mode: query.mode,
					tool_query: query.tool_query,
					stratum: query.stratum,
				});
			}
		} catch (error) {
			err.error(
				`Existing pool file is not readable as a golden pool; rebuilding without declared mode/tool_query: ${resolvedOutFile} (${String(error)})`,
			);
		}
	}
	// Issue #165 SC-8: report every stratum's target band, actual eligible count
	// and shortfall over the whole replayable universe — honest strata ship
	// smaller than their target rather than padded.
	const strata = reportStrata(universe);
	// R1.F5: the honest report of what the delivered worksheet composes —
	// selected counts per stratum against the SC-7 target bands.
	const selectedStrata = reportSelectedStrata(chosen);
	const pool: GoldenPoolFile = {
		kind: "golden-pool",
		version: 1,
		corpus: path.basename(resolvedCorpusDir),
		source_pool: resolvedOutFile,
		/** R2.F6: explicit lexical-channel status — degraded when the store build failed. */
		bm25_status: bm25Status,
		strata,
		selected_strata: selectedStrata,
		queries: chosen.map((candidate, indexOffset) => {
			const query = universeByQuery.get(candidate.query);
			if (!query) throw new Error(`Selected golden query missing from replayable universe: ${candidate.query}`);
			return {
				query: query.query,
				prompt: query.prompt,
				difficulty: query.difficulty,
				mode: declaredTaxonomy.get(query.query)?.mode ?? query.mode,
				tool_query: declaredTaxonomy.get(query.query)?.tool_query ?? query.tool_query,
				stratum: declaredTaxonomy.get(query.query)?.stratum ?? (query as GoldenQueryCandidate).stratum,
				candidates: poolCandidates(query, { index, rounds, bm25: bm25Store, seed: seed + indexOffset }).map(
					(file) => ({
						file,
						excerpt: buildCandidateExcerpt(rounds.get(file) ?? {}),
					}),
				),
			};
		}),
	};

	fsImpl.mkdirSync(path.dirname(resolvedOutFile), { recursive: true });
	fsImpl.writeFileSync(resolvedOutFile, `${JSON.stringify(pool, null, 2)}\n`);
	fsImpl.mkdirSync(path.dirname(resolvedWorksheetFile), { recursive: true });
	fsImpl.writeFileSync(resolvedWorksheetFile, renderWorksheet(pool, strata, selectedStrata));
	for (const entry of strata) {
		const band = `${entry.target.min}–${entry.target.max}`;
		out.log(
			`Stratum ${entry.stratum}: target ${band}, actual ${entry.actual}${entry.shortfall ? " (shortfall — not padded)" : ""}`,
		);
	}
	for (const entry of selectedStrata) {
		const band = `${entry.target.min}–${entry.target.max}`;
		out.log(
			`Selected ${entry.stratum}: target ${band}, selected ${entry.selected}${entry.shortfall ? " (shortfall — not padded)" : ""}`,
		);
	}
	out.log(`Golden pool written to ${resolvedOutFile}`);
	out.log(`Golden worksheet written to ${resolvedWorksheetFile}`);
	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runBuildGoldenPool();
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
