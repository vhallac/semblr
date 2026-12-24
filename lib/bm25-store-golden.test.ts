import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBm25Index, roundTextForBm25, scoreBm25Query, tokenizeBm25 } from "./bm25-index.ts";
import { openBm25Store, rebuildBm25StoreFromRounds } from "./bm25-store.ts";
import type { RoundData } from "./round-data.ts";

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bm25-store-golden-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/**
 * The frozen golden-eval corpus snapshot (issue #159 acceptance corpus).
 * Overridable so another checkout can point the differential at its own copy;
 * the snapshot itself is never written to — the test copies its subset out.
 */
function frozenSnapshotDir(): string {
	return (
		process.env.SEMBLR_BM25_SNAPSHOT_DIR ??
		path.join(os.homedir(), ".pi", "agent", "semblr", "snapshots", "corpus-2026-12-11")
	);
}

/** Deterministic evenly-spread subset of the snapshot's round file names. */
function pickSubsetRoundFiles(snapshotRoundsDir: string, count: number): string[] {
	const all = fs
		.readdirSync(snapshotRoundsDir)
		.filter((f) => f.endsWith(".json"))
		.sort();
	const picked: string[] = [];
	const step = all.length / count;
	for (let i = 0; i < count; i++) picked.push(all[Math.floor(i * step)]);
	return picked;
}

describe("frozen golden-eval corpus differential (issue-159 SC-4)", () => {
	// claim: bm25-sqlite-SC-4/4/keyword-results-match-the-legacy-json-index
	// claim text: on the frozen golden-eval corpus, the SQLite store returns the same rounds with the same scores and the same ranking as the legacy JSON index for lexically active queries; a missing snapshot fails with an actionable error naming SEMBLR_BM25_SNAPSHOT_DIR and the expected path instead of passing without corpus work
	// scenario: Scenario: Frozen-corpus score/rank differential
	//   Given a deterministic subset of the frozen golden-eval corpus loaded through the production corpus→store path and the frozen legacy index over the same rounds
	//   When lexically active anchor queries (each anchored so the legacy index ranks its source round strictly first) run through both paths
	//   Then both paths return the same rounds with the same scores (frozen formula, to 1e-10)
	//   And the score-descending ranking is identical on both sides
	//   And the store's top round is the lexically predicted source round
	// Scenario: A missing frozen snapshot cannot report a passing differential
	//   Given SEMBLR_BM25_SNAPSHOT_DIR names a missing snapshot
	//   When the frozen-corpus differential test runs
	//   Then the test fails with an actionable error naming the variable and expected path
	//   And no passing claim is recorded for an unexecuted differential
	it("matches the legacy JSON index on the frozen golden-eval corpus with lexically active queries", () => {
		const snapshotDir = frozenSnapshotDir();
		expect(
			fs.existsSync(snapshotDir),
			`Missing frozen BM25 snapshot at ${snapshotDir}; set SEMBLR_BM25_SNAPSHOT_DIR to the corpus-2026-12-11 snapshot directory`,
		).toBe(true);
		const snapshotRoundsDir = path.join(snapshotDir, "rounds");
		expect(
			fs.existsSync(snapshotRoundsDir),
			`Missing frozen BM25 snapshot rounds directory at ${snapshotRoundsDir}; set SEMBLR_BM25_SNAPSHOT_DIR to the corpus-2026-12-11 snapshot directory`,
		).toBe(true);

		// Work on a copy; the snapshot itself is untouched (D-010: round files
		// are truth, the snapshot is read-only acceptance evidence).
		const subsetCount = 240;
		const pickedFiles = pickSubsetRoundFiles(snapshotRoundsDir, subsetCount);
		const roundsDir = path.join(tempDir, "rounds");
		fs.mkdirSync(roundsDir);
		for (const fileName of pickedFiles) {
			fs.copyFileSync(path.join(snapshotRoundsDir, fileName), path.join(roundsDir, fileName));
		}

		// Store side: the production corpus→store path (D-010) — rebuild from
		// the round files, exactly like the read loader and rebuild-bm25.
		const store = openBm25Store(tempDir, { configuredHostId: "golden-frozen" });
		expect(rebuildBm25StoreFromRounds(store, roundsDir)).toBe(pickedFiles.length);

		// Legacy side: the frozen index over the same round files, text derived
		// exactly like the store's (roundTextForBm25) — the frozen formula's own
		// input derivation.
		const docs = pickedFiles.map((fileName) => ({
			fileName,
			text: roundTextForBm25(JSON.parse(fs.readFileSync(path.join(roundsDir, fileName), "utf8")) as RoundData),
		}));
		const legacy = buildBm25Index(docs);
		expect(legacy.documentCount).toBe(store.documentCount);
		expect(store.averageDocumentLength).toBeCloseTo(legacy.averageDocumentLength, 6);

		// Anchor selection is deterministic and lexically self-validating: for
		// each sampled round, try its rarest-in-subset tokens (highest idf) and
		// accept the token as an anchor only when the legacy index ranks the
		// token's own source round strictly first — so every anchor below is a
		// query the lexical channel demonstrably ranks, not a dormant probe.
		const documentFrequency = new Map<string, number>();
		for (const { text } of docs) {
			for (const term of new Set(tokenizeBm25(text))) {
				documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
			}
		}
		const rankLegacy = (scores: Map<string, number>): Array<[string, number]> =>
			[...scores.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));

		const anchors: Array<[string, string]> = [];
		for (const { fileName, text } of docs) {
			if (anchors.length >= 30) break;
			const localTermFrequency = new Map<string, number>();
			for (const term of tokenizeBm25(text)) {
				if (term.length >= 5) localTermFrequency.set(term, (localTermFrequency.get(term) ?? 0) + 1);
			}
			const candidates = [...localTermFrequency.keys()]
				.sort(
					(a, b) =>
						(documentFrequency.get(a) ?? Number.MAX_SAFE_INTEGER) -
						(documentFrequency.get(b) ?? Number.MAX_SAFE_INTEGER),
				)
				.slice(0, 3);
			for (const query of candidates) {
				const expected = scoreBm25Query(legacy, query);
				if (expected.size === 0) continue;
				const ranked = rankLegacy(expected);
				if (ranked[0][0] !== fileName) continue;
				if (ranked.length > 1 && ranked[0][1] <= ranked[1][1]) continue;
				anchors.push([query, fileName]);
				break;
			}
		}
		// The frozen corpus is lexically rich enough that the sample always
		// yields a healthy anchor set; a collapse would mean the corpus or the
		// tokenizer changed and the differential is no longer meaningful.
		expect(anchors.length).toBeGreaterThanOrEqual(20);

		// Multi-term anchors: two rare tokens from the same round — the same
		// acceptance rule, exercising the multi-term score accumulation path.
		for (const { fileName, text } of docs.slice(0, 30)) {
			if (anchors.length >= 40) break;
			const localTermFrequency = new Map<string, number>();
			for (const term of tokenizeBm25(text)) {
				if (term.length >= 5) localTermFrequency.set(term, (localTermFrequency.get(term) ?? 0) + 1);
			}
			const candidates = [...localTermFrequency.keys()]
				.sort(
					(a, b) =>
						(documentFrequency.get(a) ?? Number.MAX_SAFE_INTEGER) -
						(documentFrequency.get(b) ?? Number.MAX_SAFE_INTEGER),
				)
				.slice(0, 2);
			if (candidates.length < 2) continue;
			const query = candidates.join(" ");
			const expected = scoreBm25Query(legacy, query);
			if (expected.size === 0) continue;
			const ranked = rankLegacy(expected);
			if (ranked[0][0] !== fileName) continue;
			if (ranked.length > 1 && ranked[0][1] <= ranked[1][1]) continue;
			anchors.push([query, fileName]);
		}

		for (const [query, predictedTop] of anchors) {
			const expected = scoreBm25Query(legacy, query);
			const actual = store.score(query);
			// Same rounds.
			expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
			// Same scores (frozen formula, to 1e-10).
			for (const [fileName, score] of expected) {
				expect(actual.get(fileName)).toBeCloseTo(score, 10);
			}
			// Lexical activity: the BM25 channel actually ranks — non-empty map,
			// and the lexically-predicted round is the strict top.
			expect(actual.size).toBeGreaterThan(0);
			const ranked = rankLegacy(actual);
			expect(ranked[0][0]).toBe(predictedTop);
			if (ranked.length > 1) {
				expect(ranked[0][1]).toBeGreaterThan(ranked[1][1]);
			}
			// Same ranking as the legacy path (score-descending, filename
			// tiebreak; scores are distinct at the top by anchor construction).
			expect(ranked.map(([name]) => name)).toEqual(rankLegacy(expected).map(([name]) => name));
		}
	}, 120_000);
});
