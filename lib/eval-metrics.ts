import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { indexRoundFileFromPath } from "./index-io.ts";
import type { IndexEntry } from "./index-storage.ts";
import type { RoundData } from "./round-data.ts";
import type { ChainReadStatsState } from "./stats.ts";

export interface AsOfFilterResult {
	entries: IndexEntry[];
	excludedMissingTimestamp: number;
}

export function filterCandidatesAsOf(
	entries: readonly IndexEntry[],
	rounds: ReadonlyMap<string, Pick<RoundData, "userTimestamp">>,
	queryRoundFile: string,
	queryTimestamp: number,
): AsOfFilterResult {
	const eligibleRoundFiles = new Map<string, boolean>();
	let excludedMissingTimestamp = 0;

	for (const entry of entries) {
		const roundFile = indexRoundFileFromPath(entry.filePath);
		if (eligibleRoundFiles.has(roundFile)) continue;
		if (roundFile === queryRoundFile) {
			eligibleRoundFiles.set(roundFile, false);
			continue;
		}
		const userTimestamp = rounds.get(roundFile)?.userTimestamp;
		if (typeof userTimestamp !== "number") {
			excludedMissingTimestamp++;
			eligibleRoundFiles.set(roundFile, false);
			continue;
		}
		eligibleRoundFiles.set(roundFile, userTimestamp < queryTimestamp);
	}

	return {
		entries: entries.filter((entry) => eligibleRoundFiles.get(indexRoundFileFromPath(entry.filePath)) === true),
		excludedMissingTimestamp,
	};
}

export interface QueryRanking {
	labels: string[];
	ranked: string[];
}

export interface QueryMetrics {
	hitAt5: number;
	recallAt5: number;
	mrr: number;
	firstHitRank: number | null;
}

export interface AggregateMetrics {
	queryCount: number;
	emptyLabelCount: number;
	hitAt5: number;
	recallAt5: number;
	mrr: number;
}

/**
 * Issue #165 SC-9: uncertainty over the per-query outcome values (0/1 hit@5 and
 * recall@5) using the plain sample-variance estimator. The estimator assumes
 * independent queries, which this corpus deliberately does not satisfy
 * (correlated prompts and shared earlier rounds) — the intervals are
 * descriptive spread, NOT correlation-robust, and are never presented as such.
 * No finite precision is reported below SMALL_N_FLOOR queries.
 */
export const SMALL_N_FLOOR = 10;
export const UNCERTAINTY_METHOD = `per-query sample standard deviation / sqrt(N); assumes independent queries; this corpus is intentionally correlated, so intervals are descriptive spread, not correlation-robust; no finite precision reported below N=${SMALL_N_FLOOR}`;

export function evaluateQueryMetrics({ labels, ranked }: QueryRanking): QueryMetrics {
	const top5 = ranked.slice(0, 5);
	const top5Set = new Set(top5);
	const firstHitIndex = ranked.findIndex((candidate) => labels.includes(candidate));
	const hits = labels.filter((label) => top5Set.has(label)).length;

	return {
		hitAt5: hits > 0 ? 1 : 0,
		recallAt5: labels.length > 0 ? hits / labels.length : 0,
		mrr: firstHitIndex >= 0 ? 1 / (firstHitIndex + 1) : 0,
		firstHitRank: firstHitIndex >= 0 ? firstHitIndex + 1 : null,
	};
}

export function aggregateQueryMetrics(queries: readonly QueryRanking[]): AggregateMetrics {
	const withLabels = queries.filter((query) => query.labels.length > 0);
	const sums = withLabels.reduce(
		(acc, query) => {
			const metrics = evaluateQueryMetrics(query);
			acc.hitAt5 += metrics.hitAt5;
			acc.recallAt5 += metrics.recallAt5;
			acc.mrr += metrics.mrr;
			return acc;
		},
		{ hitAt5: 0, recallAt5: 0, mrr: 0 },
	);

	return {
		queryCount: withLabels.length,
		emptyLabelCount: queries.length - withLabels.length,
		hitAt5: withLabels.length > 0 ? sums.hitAt5 / withLabels.length : 0,
		recallAt5: withLabels.length > 0 ? sums.recallAt5 / withLabels.length : 0,
		mrr: withLabels.length > 0 ? sums.mrr / withLabels.length : 0,
	};
}

export interface UncertaintyBlock {
	/** The actual number of queries evaluated into this aggregate (never assumed or padded). */
	n: number;
	method: string;
	/** True when n < SMALL_N_FLOOR: noise dominates and no finite precision is claimed. */
	small_n: boolean;
	se_hit_at_5: number | null;
	se_recall_at_5: number | null;
	se_mrr: number | null;
}

export function sampleStandardDeviation(values: readonly number[]): number {
	if (values.length < 2) return 0;
	const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
	const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
	return Math.sqrt(variance);
}

export function computeUncertainty(
	queries: readonly Pick<QueryMetrics, "hitAt5" | "recallAt5" | "mrr">[],
): UncertaintyBlock {
	const n = queries.length;
	const se = (values: number[]): number | null =>
		n >= SMALL_N_FLOOR ? sampleStandardDeviation(values) / Math.sqrt(n) : null;
	return {
		n,
		method: UNCERTAINTY_METHOD,
		small_n: n < SMALL_N_FLOOR,
		se_hit_at_5: se(queries.map((query) => query.hitAt5)),
		se_recall_at_5: se(queries.map((query) => query.recallAt5)),
		se_mrr: se(queries.map((query) => query.mrr)),
	};
}

/**
 * Issue #165 SC-9: sha256 over a corpus dir's `rounds/` tree (sorted, per-file
 * relative path + file hash) plus `chain-read-stats.json` when present.
 * Same algorithm as the ingest snapshot hash, kept here so weak runs (which
 * never ingest labels) can record corpus identity too.
 *
 * R1.F4 / decision 029: derived index artifacts are excluded — the vector
 * index, BM25 sidecars and tool-fulltext rows are rebuildable state, not
 * evaluated content. Only round-file content plus chain-read-stats.json is
 * hashed, so the corpus identity is keyed on what was evaluated.
 */
export function computeCorpusHash(corpusDir: string, fsImpl: typeof fs = fs): string {
	const roundsDir = path.join(corpusDir, "rounds");
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fsImpl
			.readdirSync(dir, { withFileTypes: true })
			.sort((a, b) => a.name.localeCompare(b.name))) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && !entry.name.startsWith("index")) {
				files.push(path.relative(roundsDir, full));
			}
		}
	};
	if (fsImpl.existsSync(roundsDir)) {
		walk(roundsDir);
		files.sort((a, b) => a.localeCompare(b));
	}
	const digest = crypto.createHash("sha256");
	for (const rel of files) {
		digest.update(
			`${rel}\u0000${crypto
				.createHash("sha256")
				.update(fsImpl.readFileSync(path.join(roundsDir, rel)))
				.digest("hex")}\n`,
		);
	}
	const statsFile = path.join(corpusDir, "chain-read-stats.json");
	if (fsImpl.existsSync(statsFile)) {
		digest.update(
			`chain-read-stats.json\u0000${crypto.createHash("sha256").update(fsImpl.readFileSync(statsFile)).digest("hex")}`,
		);
	}
	return digest.digest("hex");
}

export function noiseRate(stats: ChainReadStatsState): number | null {
	const presented = stats.positionScores.reduce((sum, position) => sum + position.presentedCount, 0);
	if (presented === 0) return null;
	const read = stats.positionScores.reduce((sum, position) => sum + position.readCount, 0);
	return 1 - read / presented;
}
