import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createEmbeddingModelRegistry, getApiKey } from "../lib/embedding-client.ts";
import { parseArgValue, readCorpusRounds } from "../lib/eval-corpus.ts";
import {
	type ChatCompleteDeps,
	createChatJudge,
	type GoldenJudge,
	type JudgeCandidate,
	type JudgeVerdict,
	judgeCandidateFromRound,
	judgeQueryFromRound,
} from "../lib/golden-judge.ts";
import { type GoldenPoolFile, renderWorksheet } from "./build-golden-pool.ts";

const DEFAULT_PROVIDER = "openrouter";
const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
const DEFAULT_REASONING = "high";
const DEFAULT_MAX_CANDIDATE_CHARS = 1500;
const DEFAULT_MAX_TOKENS = 16_000;
const DEFAULT_CONCURRENCY = 6;

function defaultPoolPath(): string {
	return path.resolve("docs/eval/golden-pool.local.json");
}

function defaultOutPath(): string {
	return path.resolve("docs/eval/golden-worksheet.local.md");
}

function defaultReportPath(): string {
	return path.resolve("docs/eval/golden-judge-report.local.json");
}

function expandHome(value: string, homedir: () => string): string {
	return value.replace(/^~(?=$|\/)/, homedir());
}

function parseIntArg(args: readonly string[], name: string, fallback: number): number {
	const raw = parseArgValue(args, name);
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Issue #173: run `fn` over `items` with at most `limit` calls in flight. The
 * result array preserves input order so the report and worksheet stay stable
 * regardless of which call finishes first.
 */
export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

export interface JudgeReportCandidate {
	file: string;
	relevant: boolean;
	reason: string;
}

export interface JudgeReportQuery {
	query: string;
	prompt: string;
	candidates: JudgeReportCandidate[];
}

export interface JudgeReportFile {
	kind: "golden-judge-report";
	version: 1;
	model: string;
	reasoning: string;
	source_pool: string;
	queries: JudgeReportQuery[];
}

export interface RunLabelGoldenPoolOptions {
	args?: string[];
	corpusDir?: string;
	poolFile?: string;
	/** Pre-filled worksheet output path. */
	outFile?: string;
	/** Per-candidate verdict report output path. */
	reportFile?: string;
	/** Prior report whose already-judged queries are reused instead of re-judged. */
	mergeFile?: string;
	model?: string;
	reasoning?: string;
	maxCandidateChars?: number;
	maxTokens?: number;
	concurrency?: number;
	/** Judge only the first N pool queries (0 or omitted = all). */
	limit?: number;
	/** Injected judge — bypasses the default OpenRouter client. */
	judge?: GoldenJudge;
	/** Default-client overrides, used together with `judgeDeps` for tests. */
	apiKey?: string;
	baseUrl?: string;
	judgeDeps?: ChatCompleteDeps;
	stdout?: Pick<typeof console, "log" | "warn">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: typeof fs;
	homedir?: () => string;
}

async function buildDefaultJudge(
	model: string,
	reasoning: string,
	maxCandidateChars: number,
	maxTokens: number,
	options: RunLabelGoldenPoolOptions,
): Promise<GoldenJudge> {
	let apiKey = options.apiKey;
	let baseUrl = options.baseUrl;
	if (!apiKey || !baseUrl) {
		const registry = createEmbeddingModelRegistry();
		if (!baseUrl) {
			baseUrl = registry.find(DEFAULT_PROVIDER, model)?.baseUrl ?? "https://openrouter.ai/api/v1";
		}
		if (!apiKey) apiKey = (await getApiKey({ modelRegistry: registry })) ?? undefined;
	}
	if (!apiKey) {
		throw new Error("No OpenRouter API key found (set OPENROUTER_API_KEY or store ai/openrouter in pass).");
	}
	return createChatJudge(
		{ baseUrl, model, apiKey, reasoningEffort: reasoning, maxCandidateChars, maxTokens },
		options.judgeDeps,
	);
}

export async function runLabelGoldenPool(options: RunLabelGoldenPoolOptions = {}): Promise<number> {
	const args = options.args ?? process.argv.slice(2);
	const fsImpl = options.fsImpl ?? fs;
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const homedir = options.homedir ?? os.homedir;

	const corpusDirArg = options.corpusDir ?? parseArgValue(args, "--corpus");
	if (!corpusDirArg) {
		err.error(
			"Usage: npx tsx scripts/label-golden-pool.ts --corpus <dir> [--pool <file>] [--out <worksheet>] [--report <file>] [--merge <report>] [--model <id>] [--reasoning <level>] [--concurrency <n>] [--limit <n>]",
		);
		return 1;
	}

	const poolFile = options.poolFile ?? parseArgValue(args, "--pool") ?? defaultPoolPath();
	const outFile = options.outFile ?? parseArgValue(args, "--out") ?? defaultOutPath();
	const reportFile = options.reportFile ?? parseArgValue(args, "--report") ?? defaultReportPath();
	const mergeFile = options.mergeFile ?? parseArgValue(args, "--merge");
	const model = options.model ?? parseArgValue(args, "--model") ?? DEFAULT_MODEL;
	const reasoning = options.reasoning ?? parseArgValue(args, "--reasoning") ?? DEFAULT_REASONING;
	const maxCandidateChars =
		options.maxCandidateChars ?? parseIntArg(args, "--max-candidate-chars", DEFAULT_MAX_CANDIDATE_CHARS);
	const maxTokens = options.maxTokens ?? parseIntArg(args, "--max-tokens", DEFAULT_MAX_TOKENS);
	const concurrency = options.concurrency ?? parseIntArg(args, "--concurrency", DEFAULT_CONCURRENCY);
	const limit = options.limit ?? parseIntArg(args, "--limit", 0);

	const resolvedCorpusDir = path.resolve(expandHome(corpusDirArg, homedir));
	const resolvedPoolFile = path.resolve(expandHome(poolFile, homedir));
	const resolvedOutFile = path.resolve(expandHome(outFile, homedir));
	const resolvedReportFile = path.resolve(expandHome(reportFile, homedir));
	const roundsDir = path.join(resolvedCorpusDir, "rounds");

	if (!fsImpl.existsSync(roundsDir)) {
		err.error(`Corpus rounds directory does not exist: ${roundsDir}`);
		return 1;
	}
	if (!fsImpl.existsSync(resolvedPoolFile)) {
		err.error(`Golden pool does not exist: ${resolvedPoolFile}`);
		return 1;
	}

	const pool = JSON.parse(fsImpl.readFileSync(resolvedPoolFile, "utf-8")) as GoldenPoolFile;
	const rounds = readCorpusRounds(roundsDir, fsImpl);
	const judge = options.judge ?? (await buildDefaultJudge(model, reasoning, maxCandidateChars, maxTokens, options));

	const selected = limit > 0 ? pool.queries.slice(0, limit) : pool.queries;
	const candidateCount = selected.reduce((total, query) => total + query.candidates.length, 0);

	// Resume: reuse prior verdicts only when the query's candidate set is identical,
	// so a changed pool never carries a stale label across. Failed queries are not
	// reused, which is exactly how `--merge` fills the holes a timed-out run left.
	const reusable = new Map<string, JudgeReportQuery>();
	if (mergeFile) {
		const resolvedMergeFile = path.resolve(expandHome(mergeFile, homedir));
		if (!fsImpl.existsSync(resolvedMergeFile)) {
			err.error(`Merge report does not exist; judging every query: ${resolvedMergeFile}`);
		} else {
			const prior = JSON.parse(fsImpl.readFileSync(resolvedMergeFile, "utf-8")) as JudgeReportFile;
			for (const query of selected) {
				const priorEntry = (prior.queries ?? []).find((entry) => entry.query === query.query);
				if (!priorEntry) continue;
				const failed = priorEntry.candidates.some((candidate) => candidate.reason.startsWith("judge error:"));
				const currentFiles = query.candidates.map((candidate) => candidate.file);
				const priorFiles = priorEntry.candidates.map((candidate) => candidate.file);
				const sameCandidates =
					currentFiles.length === priorFiles.length &&
					currentFiles.every((file, index) => file === priorFiles[index]);
				if (!failed && sameCandidates) reusable.set(query.query, priorEntry);
			}
			out.log(`Resuming from ${resolvedMergeFile}: reusing ${reusable.size} judged queries`);
		}
	}

	const worklist = selected.filter((query) => !reusable.has(query.query));
	const worklistCandidates = worklist.reduce((total, query) => total + query.candidates.length, 0);
	out.log(
		`Judging ${worklist.length} queries (${worklistCandidates} candidates) with ${model} (reasoning: ${reasoning}, concurrency: ${concurrency})${reusable.size > 0 ? `; ${reusable.size} reused` : ""}`,
	);

	let completed = reusable.size;
	const failures: string[] = [];
	const judged = await mapWithConcurrency(worklist, concurrency, async (query): Promise<JudgeReportQuery> => {
		const judgeQuery = judgeQueryFromRound(query.prompt, rounds.get(query.query));
		const candidates: JudgeCandidate[] = query.candidates.map((candidate) =>
			judgeCandidateFromRound(candidate.file, candidate.excerpt, rounds.get(candidate.file)),
		);
		let verdicts: JudgeVerdict[];
		try {
			verdicts = await judge(judgeQuery, candidates);
		} catch (error) {
			// A query whose judge call keeps failing is recorded as unjudged, never
			// silently all-negative: the reason carries the error and the run exits
			// non-zero after writing the artifacts so the operator can re-run.
			const message = error instanceof Error ? error.message : String(error);
			failures.push(query.query);
			err.error(`Judge failed for ${query.query}: ${message}`);
			verdicts = candidates.map((candidate) => ({
				file: candidate.file,
				relevant: false,
				reason: `judge error: ${message}`,
			}));
		}
		completed++;
		out.log(
			`Judged ${completed}/${selected.length}: ${query.query} (${verdicts.filter((verdict) => verdict.relevant).length}/${candidates.length} relevant)`,
		);
		return {
			query: query.query,
			prompt: query.prompt,
			candidates: verdicts.map((verdict) => ({
				file: verdict.file,
				relevant: verdict.relevant,
				reason: verdict.reason,
			})),
		};
	});

	const judgedByQuery = new Map(judged.map((entry) => [entry.query, entry]));
	const reportQueries = selected.map((query) => {
		const reused = reusable.get(query.query);
		if (reused) return reused;
		const fresh = judgedByQuery.get(query.query);
		if (!fresh) throw new Error(`Query was neither judged nor reused: ${query.query}`);
		return fresh;
	});

	const checked = new Set<string>();
	for (const query of reportQueries) {
		for (const candidate of query.candidates) {
			if (candidate.relevant) checked.add(`${query.query}\u0000${candidate.file}`);
		}
	}

	const worksheet = renderWorksheet(pool, pool.strata ?? [], pool.selected_strata, (query, file) =>
		checked.has(`${query}\u0000${file}`),
	);
	fsImpl.mkdirSync(path.dirname(resolvedOutFile), { recursive: true });
	fsImpl.writeFileSync(resolvedOutFile, worksheet);

	const report: JudgeReportFile = {
		kind: "golden-judge-report",
		version: 1,
		model,
		reasoning,
		source_pool: resolvedPoolFile,
		queries: reportQueries,
	};
	fsImpl.mkdirSync(path.dirname(resolvedReportFile), { recursive: true });
	fsImpl.writeFileSync(resolvedReportFile, `${JSON.stringify(report, null, 2)}\n`);

	const relevantTotal = reportQueries.reduce(
		(total, query) => total + query.candidates.filter((candidate) => candidate.relevant).length,
		0,
	);
	out.log(`Pre-filled worksheet written to ${resolvedOutFile}`);
	out.log(`Judge report written to ${resolvedReportFile} (${relevantTotal}/${candidateCount} candidates relevant)`);
	if (failures.length > 0) {
		err.error(
			`${failures.length}/${selected.length} queries failed to judge; re-run with --merge ${resolvedReportFile} to fill them: ${failures.join(", ")}`,
		);
		return 1;
	}
	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runLabelGoldenPool();
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
