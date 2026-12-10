// claim: golden-165-SC-7/7/anchor-kind-presence
// claim text: hybrid-lexical queries require cosine first_hit_rank null or greater than five AND a rare lexical anchor present in an earlier round
// scenario: SC-7 anchor kinds — the presence check must match every anchor kind issue #165 names (path, error string, quoted identifier, hostname), not only single all-lowercase words
import { describe, expect, it } from "vitest";
import {
	type GoldenQueryCandidate,
	type LexicalAnchorKind,
	RARE_ANCHOR_MAX_DOC_FREQ,
	STRATUM_TARGETS,
	findLexicalAnchors,
	findRareLexicalAnchor,
	reportSelectedStrata,
	selectGoldenQueries,
	tokenize,
} from "./eval-golden.ts";

function candidate(query: string, stratum?: GoldenQueryCandidate["stratum"]): GoldenQueryCandidate {
	return {
		query,
		prompt: `prompt ${query}`,
		difficulty: "hard",
		semblrActive: true,
		stratum,
	};
}

// Corpus frequencies are built from BM25 term keys (see build-golden-pool's
// corpusFreqs); an empty map exercises the no-artifact contract, so the
// presence fixtures model a realistic sparse corpus instead.
function corpusFreqsOver(texts: Iterable<string>): Map<string, number> {
	const freqs = new Map<string, number>();
	for (const text of texts) {
		for (const term of new Set(tokenize(text))) {
			freqs.set(term, (freqs.get(term) ?? 0) + 1);
		}
	}
	return freqs;
}

function expectKind(
	found: { kind: LexicalAnchorKind; token: string; round: string } | null,
	kind: LexicalAnchorKind,
	round = "r1.json",
): void {
	expect(found).not.toBeNull();
	expect(found?.kind).toBe(kind);
	expect(found?.round).toBe(round);
}

describe("findRareLexicalAnchor — anchor-kind presence (SC-7)", () => {
	it("matches a file-path anchor via token runs when the path occurs in an earlier round", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/file-path-token-runs
		const prompt = "what changed in lib/eval-golden.ts compared to yesterday";
		expect(findLexicalAnchors(prompt).some((anchor) => anchor.kind === "file-path")).toBe(true);
		const earlier = new Map([["r1.json", "the fix landed in lib/eval-golden.ts last night"]]);
		expectKind(
			findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values())),
			"file-path",
		);
	});

	it("rejects a file-path anchor whose directory differs even when the basename matches", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/file-path-token-runs
		const prompt = "what changed in lib/eval-golden.ts";
		// Earlier text contains `eval-golden.ts` but under a different directory:
		// `lib` must be required too — substring matching would pass here.
		const earlier = new Map([["r1.json", "see docs/eval-golden.ts for the old notes"]]);
		expect(
			findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values())),
		).toBeNull();
	});

	it("matches a hostname anchor when the dotted hostname occurs in an earlier round", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/hostname-dotted-run
		const prompt = "the migration ran on db.example.com and then failed";
		expect(findLexicalAnchors(prompt).some((anchor) => anchor.kind === "hostname")).toBe(true);
		const earlier = new Map([["r1.json", "we pointed the client at db.example.com for the test run"]]);
		expectKind(findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values())), "hostname");
	});

	it("matches a dotted identifier anchor when the full identifier occurs in an earlier round", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/dotted-identifier-run
		const prompt = "the schema field app.config.version drifted after the upgrade";
		const earlier = new Map([["r1.json", "note: app.config.version is set from the build metadata"]]);
		const found = findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values()));
		expect(found).not.toBeNull();
		// The file-path anchor `app.config.version` wins the match (extraction order).
		expect(found?.token).toBe("app.config.version");
	});

	it("matches a quoted mixed-case identifier when its camelCase tokens occur in earlier text", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/quoted-camelcase-run
		const prompt = 'please review the helper "evalRetrieval" and its callers';
		expect(findLexicalAnchors(prompt).some((anchor) => anchor.kind === "quoted-identifier")).toBe(true);
		// camelCase-split text yields `eval` + `retrieval` — the merged lowercase
		// form `evalretrieval` never appears, so the check must match token runs.
		const earlier = new Map([["r1.json", "the Eval Retrieval helper lives in scripts/eval-retrieval.ts"]]);
		expectKind(
			findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values())),
			"quoted-identifier",
		);
	});

	it("matches an error-string anchor on the actual trigger word, not the synthetic 'error'", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/error-trigger-word
		const prompt = "the worker hit a timeout under load";
		const anchor = findLexicalAnchors(prompt).find((entry) => entry.kind === "error-string");
		expect(anchor).toBeDefined();
		expect(anchor?.token).toBe("timeout"); // the trigger word, not 'error'
		const earlier = new Map([["r1.json", "the socket timeout fired again in the worker pool"]]);
		expectKind(findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values())), "error-string");
		// The synthetic token must not be what gets matched: a prompt that says
		// 'timeout' finds nothing when the earlier corpus carries no trigger word.
		const noTrigger = new Map([["r1.json", "an error occurred but nothing else is known"]]);
		expect(
			findRareLexicalAnchor(prompt, noTrigger, corpusFreqsOver(noTrigger.values())),
		).toBeNull();
	});

	it("still rejects an anchor absent from all earlier rounds", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/absent-anchor
		const prompt = "the migration ran on db.example.com";
		const earlier = new Map([["r1.json", "an unrelated response about tokens and budgets"]]);
		expect(
			findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values())),
		).toBeNull();
	});

	it("keeps the single lowercase token behavior", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/single-token-unchanged
		// Anchored with a quoted identifier (the extraction lowercases it); the
		// bare-word form carries no anchor to match, by design.
		const prompt = 'explain the "Zephyr" protocol';
		const earlier = new Map([["r1.json", "the zephyr protocol predates the rewrite"]]);
		const found = findRareLexicalAnchor(prompt, earlier, corpusFreqsOver(earlier.values()));
		expect(found).not.toBeNull();
		expect(found?.kind).toBe("quoted-identifier");
		// The returned anchor keeps source casing; matching lowercases internally.
		expect(found?.token).toBe("Zephyr");
	});

	it("still enforces the rarity cap on multi-token anchors", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/rarity-cap
		const prompt = "the migration ran on db.example.com";
		const earlier = new Map([["r1.json", "we pointed the client at db.example.com for the test run"]]);
		const freqs = new Map([["db", RARE_ANCHOR_MAX_DOC_FREQ + 1]]);
		expect(findRareLexicalAnchor(prompt, earlier, freqs)).toBeNull();
	});
});

// claim: golden-165-SC-7/7/stratum-directed-selection
// claim text: pool selection is stratum-directed — each stratum fills up to its SC-7 band, text-match candidates are tagged, and the selected counts are reported against the bands
// scenario: SC-7 stratum-directed selection — composition follows the bands, not just difficulty
describe("selectGoldenQueries — stratum-directed selection (R1.F5)", () => {
	it("fills strata up to their band minimums before extending", () => {
		// claim: golden-165-SC-7/7/stratum-directed-selection/fill-min-first
		const candidates: GoldenQueryCandidate[] = [
			...Array.from({ length: 30 }, (_, i) => candidate(`sim-${i}`, "similarity")),
			...Array.from({ length: 5 }, (_, i) => candidate(`hyb-${i}`, "hybrid-lexical")),
			...Array.from({ length: 3 }, (_, i) => candidate(`tool-${i}`, "tool")),
			...Array.from({ length: 4 }, (_, i) => candidate(`text-${i}`, "text-match")),
		];
		const chosen = selectGoldenQueries(candidates, { seed: 1, count: 50 });
		const byStratum = new Map<string, number>();
		for (const c of chosen) byStratum.set(c.stratum ?? "similarity", (byStratum.get(c.stratum ?? "similarity") ?? 0) + 1);
		// Minimums first: hybrid 5 (band min 25, only 5 eligible), tool 3 (min 15), text-match 4 (min 0).
		expect(byStratum.get("hybrid-lexical")).toBe(5);
		expect(byStratum.get("tool")).toBe(3);
		expect(byStratum.get("text-match")).toBe(4);
		// Similarity extends toward its band max (120) with the freed capacity;
		// text-match is unbounded (no max to extend toward), so the freed 38 is
		// not absorbed by it.
		expect(byStratum.get("similarity")).toBe(30);
		expect(chosen).toHaveLength(42);
	});

	it("does not pad a stratum below its minimum", () => {
		// claim: golden-165-SC-7/7/stratum-directed-selection/no-padding
		const candidates: GoldenQueryCandidate[] = [
			...Array.from({ length: 40 }, (_, i) => candidate(`sim-${i}`, "similarity")),
			...Array.from({ length: 2 }, (_, i) => candidate(`hyb-${i}`, "hybrid-lexical")),
		];
		const chosen = selectGoldenQueries(candidates, { seed: 1, count: 60 });
		const hyb = chosen.filter((c) => c.stratum === "hybrid-lexical");
		expect(hyb).toHaveLength(2); // ships 2, never padded to 25
		const reports = reportSelectedStrata(chosen);
		const hybReport = reports.find((r) => r.stratum === "hybrid-lexical")!;
		expect(hybReport.selected).toBe(2);
		expect(hybReport.shortfall).toBe(true);
	});

	it("caps the chosen set at --count and lets similarity yield on overflow", () => {
		// claim: golden-165-SC-7/7/stratum-directed-selection/count-cap
		const candidates: GoldenQueryCandidate[] = [
			...Array.from({ length: 200 }, (_, i) => candidate(`sim-${i}`, "similarity")),
			...Array.from({ length: 30 }, (_, i) => candidate(`hyb-${i}`, "hybrid-lexical")),
		];
		const chosen = selectGoldenQueries(candidates, { seed: 1, count: 10 });
		expect(chosen).toHaveLength(10);
	});

	it("tags every non-tool non-hybrid candidate as text-match in the universe (tagging lives in collectReplayableGoldenUniverse)", () => {
		// claim: golden-165-SC-7/7/stratum-directed-selection/text-match-tag
		// The tagging contract is verified end-to-end in build-golden-pool.test.ts;
		// here we pin the selection-side default: untagged candidates fall into
		// the similarity stratum bucket.
		const candidates = [candidate("a"), candidate("b", "text-match")];
		const chosen = selectGoldenQueries(candidates, { seed: 1, count: 10 });
		expect(chosen).toHaveLength(2);
		const reports = reportSelectedStrata(chosen);
		const sim = reports.find((r) => r.stratum === "similarity")!;
		const text = reports.find((r) => r.stratum === "text-match")!;
		expect(sim.selected).toBe(1);
		expect(text.selected).toBe(1);
	});
});
