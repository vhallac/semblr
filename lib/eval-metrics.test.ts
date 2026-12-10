import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	aggregateQueryMetrics,
	computeCorpusHash,
	computeUncertainty,
	evaluateQueryMetrics,
	filterCandidatesAsOf,
	noiseRate,
	SMALL_N_FLOOR,
	sampleStandardDeviation,
} from "./eval-metrics.ts";
import type { IndexEntry } from "./index-storage.ts";
import { createDefaultStatsState } from "./stats.ts";

function entry(filePath: string): IndexEntry {
	return { filePath, vector: [1, 0] };
}

describe("eval metrics", () => {
	it("filters candidates strictly earlier than the query and excludes the query round itself", () => {
		const entries = [
			entry("older.json:prompt"),
			entry("older.json:response"),
			entry("same-time.json:prompt"),
			entry("query.json:prompt"),
			entry("missing.json:response"),
		];
		const rounds = new Map([
			["older.json", { userTimestamp: 10 }],
			["same-time.json", { userTimestamp: 20 }],
			["query.json", { userTimestamp: 20 }],
		]);

		expect(filterCandidatesAsOf(entries, rounds, "query.json", 20)).toEqual({
			entries: [entry("older.json:prompt"), entry("older.json:response")],
			excludedMissingTimestamp: 1,
		});
	});

	it("computes per-query hit@5, recall@5, and mrr across boundary ranks", () => {
		expect(
			evaluateQueryMetrics({
				labels: ["target-a", "target-b"],
				ranked: ["x", "target-a", "y", "z", "target-b", "late"],
			}),
		).toEqual({ hitAt5: 1, recallAt5: 1, mrr: 0.5, firstHitRank: 2 });

		expect(evaluateQueryMetrics({ labels: ["target"], ranked: ["a", "b", "c", "d", "e", "target"] })).toEqual({
			hitAt5: 0,
			recallAt5: 0,
			mrr: 1 / 6,
			firstHitRank: 6,
		});
	});

	it("aggregates means across non-empty-label queries and counts empty-label queries separately", () => {
		expect(
			aggregateQueryMetrics([
				{ labels: ["a"], ranked: ["a"] },
				{ labels: ["b", "c"], ranked: ["x", "b", "y", "z", "c"] },
				{ labels: [], ranked: ["ignored"] },
			]),
		).toEqual({
			queryCount: 2,
			emptyLabelCount: 1,
			hitAt5: 1,
			recallAt5: 1,
			mrr: 0.75,
		});
	});

	it("computes noise rate from chain-read stats and returns null when nothing was presented", () => {
		const stats = createDefaultStatsState("now", 3);
		stats.positionScores[0].presentedCount = 4;
		stats.positionScores[0].readCount = 1;
		stats.positionScores[1].presentedCount = 2;
		stats.positionScores[1].readCount = 1;
		stats.positionScores[2].presentedCount = 0;
		stats.positionScores[2].readCount = 0;

		expect(noiseRate(stats)).toBe(1 - 2 / 6);
		expect(noiseRate(createDefaultStatsState("now", 2))).toBeNull();
	});

	it("reports sample SE only at or above the small-N floor, with the correlation caveat in the method", () => {
		// Below the floor: true N, no finite precision, explicit small-N flag.
		const small = computeUncertainty([{ hitAt5: 1, recallAt5: 1, mrr: 1 }]);
		expect(small.n).toBe(1);
		expect(small.small_n).toBe(true);
		expect(small.se_hit_at_5).toBeNull();
		expect(small.se_recall_at_5).toBeNull();
		expect(small.se_mrr).toBeNull();

		// At the floor: SE = sd/sqrt(N) with sample (n-1) variance. Eight 1s and two
		// 0s have mean 0.8, sample variance 8/9·2/10 = 8/45, so
		// SE = sqrt(8/45)/sqrt(10) = sqrt(4/225) = 2/15.
		const atFloor = computeUncertainty([
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 1, recallAt5: 1, mrr: 1 },
			{ hitAt5: 0, recallAt5: 0, mrr: 0 },
			{ hitAt5: 0, recallAt5: 0, mrr: 0 },
		]);
		expect(SMALL_N_FLOOR).toBe(10);
		expect(atFloor.n).toBe(10);
		expect(atFloor.small_n).toBe(false);
		expect(atFloor.se_hit_at_5).toBeCloseTo(2 / 15, 10);
		expect(atFloor.se_mrr).toBeCloseTo(2 / 15, 10);

		// The method text must state the correlation assumption, not imply independence.
		expect(atFloor.method).toMatch(/assumes independent queries/);
		expect(atFloor.method).toMatch(/not correlation-robust/);
		expect(small.method).toBe(atFloor.method);

		expect(sampleStandardDeviation([])).toBe(0);
		expect(sampleStandardDeviation([0.5])).toBe(0);
	});

	it("hashes the corpus rounds tree plus chain-read stats and changes when a round changes", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-corpus-hash-test-"));
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(path.join(roundsDir, "b.json"), JSON.stringify({ turnIndex: 1 }));
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ turnIndex: 0 }));
		fs.writeFileSync(path.join(root, "chain-read-stats.json"), JSON.stringify({ state: 1 }));

		const first = computeCorpusHash(root);
		expect(first).toMatch(/^[0-9a-f]{64}$/);
		// Deterministic: same bytes ⇒ same hash.
		expect(computeCorpusHash(root)).toBe(first);
		// Content change ⇒ different hash.
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ turnIndex: 0, changed: true }));
		const second = computeCorpusHash(root);
		expect(second).not.toBe(first);
		// Stats change also participates.
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ turnIndex: 0 }));
		fs.writeFileSync(path.join(root, "chain-read-stats.json"), JSON.stringify({ state: 2 }));
		expect(computeCorpusHash(root)).not.toBe(second);
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("R1.F4: excludes derived index artifacts from the corpus hash (decision 029)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-corpus-hash-derived-test-"));
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ turnIndex: 0 }));

		const before = computeCorpusHash(root);
		// Derived artifacts: vector shard, BM25 sidecar, tool-fulltext rows, and
		// the legacy index.csv — all index* files. Adding or rewriting them must
		// not change the corpus identity hash.
		fs.writeFileSync(path.join(roundsDir, "index.cowork"), "vector-row-data");
		fs.writeFileSync(path.join(roundsDir, "index.bm25.cowork.json"), JSON.stringify({ documents: {} }));
		fs.writeFileSync(path.join(roundsDir, "index-tools.cowork.fulltext.csv"), "tool,row,data");
		fs.writeFileSync(path.join(roundsDir, "index.csv"), "legacy,index,data");
		expect(computeCorpusHash(root)).toBe(before);
		// Rewriting derived artifacts also leaves the hash unchanged.
		fs.writeFileSync(path.join(roundsDir, "index.cowork"), "different-vector-row-data");
		expect(computeCorpusHash(root)).toBe(before);
		// Round content still participates (sensitivity anchor).
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ turnIndex: 0, changed: true }));
		expect(computeCorpusHash(root)).not.toBe(before);
		fs.rmSync(root, { recursive: true, force: true });
	});
});
