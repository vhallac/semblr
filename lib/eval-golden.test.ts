// claim: golden-165-SC-7/7/anchor-kind-presence
// claim text: hybrid-lexical queries require cosine first_hit_rank null or greater than five AND a rare lexical anchor present in an earlier round
// scenario: SC-7 anchor kinds — the presence check must match every anchor kind issue #165 names (path, error string, quoted identifier, hostname), not only single all-lowercase words
import { describe, expect, it } from "vitest";
import {
	collectReplayableGoldenUniverse,
	findLexicalAnchors,
	findRareLexicalAnchor,
	type GoldenQueryCandidate,
	type LexicalAnchorKind,
	RARE_ANCHOR_MAX_DOC_FREQ,
	reportSelectedStrata,
	STRATUM_TARGETS,
	selectGoldenQueries,
	tokenize,
	type WeakBaselineEntry,
} from "./eval-golden.ts";
import type { RoundData } from "./round-data.ts";

function candidate(query: string, stratum?: GoldenQueryCandidate["stratum"]): GoldenQueryCandidate {
	return {
		query,
		prompt: `prompt ${query}`,
		difficulty: "hard",
		semblrActive: true,
		stratum,
	};
}

// R2.F1: the rarity cap counts whole-phrase document frequency over per-doc
// normalized term sets (build-golden-pool collects them from the BM25
// documents). The presence fixtures model the earlier texts as the corpus
// itself (one document each) — the corpus then carries every anchor phrase
// once, at or below the rarity cap, so the presence checks under test are
// exercised. An empty map exercises the no-artifact contract.
function corpusDocTermsOver(texts: Iterable<string>): Map<string, ReadonlySet<string>> {
	const docTerms = new Map<string, ReadonlySet<string>>();
	let docIndex = 0;
	for (const text of texts) {
		docTerms.set(`doc-${docIndex++}`, new Set(tokenize(text)));
	}
	return docTerms;
}

// Realistic-frequency corpus for the phrase-level rarity fixtures: `common`
// is carried by `count` documents (corpus-common, over the cap) without the
// full anchor phrase; the `rare` subtokens appear nowhere, so the anchor
// phrase stays rare while one of its subtokens is common.
function realisticCorpusDocs(common: string, count: number): Map<string, ReadonlySet<string>> {
	const docs = new Map<string, ReadonlySet<string>>();
	for (let docIndex = 0; docIndex < count; docIndex++) {
		docs.set(`doc-${docIndex}`, new Set(tokenize(`${common} filler context round ${docIndex}`)));
	}
	return docs;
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

describe("collectReplayableGoldenUniverse — tool stratum earns its tag from the retrieval mode (fix/strata-tags Unit 1)", () => {
	const filler = " with enough words to stay replayable through the corpus word floor and produce a stable pool build";

	function corpusRound(prompt: string, timestamp: number, embedding: number[]): RoundData {
		return {
			userPrompt: `${prompt}${filler}`,
			responseSequence: "round response",
			turnIndex: 0,
			userTimestamp: timestamp,
			promptEmbedding: embedding,
		} satisfies RoundData;
	}

	function weakEntry(query: string, mode: string | undefined): WeakBaselineEntry {
		return {
			query,
			labels: [],
			top5: [],
			first_hit_rank: 1,
			...(mode === undefined ? {} : { mode }),
		};
	}

	it("a tool-call round retrieved under similarity mode is NOT tagged tool", () => {
		// Anchor: mere toolCallCount > 0 must never force the tool tag; the tag
		// comes from the baseline retrieval mode.
		const queryFile = "q-toolcall.json";
		const rounds = new Map<string, RoundData>([
			[
				queryFile,
				{
					...corpusRound("a query with tool calls retrieved under similarity mode", 20, [0, 1, 0, 0]),
					toolCallCount: 1,
					toolCallNames: ["get_round_details"],
					toolCalls: [
						{
							index: 0,
							name: "get_round_details",
							arguments: JSON.stringify({ round: "r1.json" }),
							result_summary: "",
						},
					],
				} satisfies RoundData,
			],
		]);
		const candidates = collectReplayableGoldenUniverse(rounds, new Map(), [weakEntry(queryFile, "similarity")]);
		const tagged = candidates.find((candidate) => candidate.query === queryFile);
		expect(tagged).toBeDefined();
		expect(tagged?.stratum).not.toBe("tool");
		// A recorded non-tool mode settles the question: the causal-tool
		// fallback applies only when the baseline recorded no mode at all.
		expect(tagged?.stratum).toBe("similarity");
		// The tool signal is still carried on the candidate for downstream use.
		expect(tagged?.toolCallCount).toBe(1);
	});

	it("a tool-mode baseline hit IS tagged tool", () => {
		const queryFile = "q-toolmode.json";
		const rounds = new Map<string, RoundData>([
			[queryFile, corpusRound("a plain query the baseline hit under tool mode", 20, [0, 0, 1, 0])],
		]);
		const candidates = collectReplayableGoldenUniverse(rounds, new Map(), [weakEntry(queryFile, "tool")]);
		const tagged = candidates.find((candidate) => candidate.query === queryFile);
		expect(tagged?.stratum).toBe("tool");
	});

	it("absent baseline mode never earns the tool tag", () => {
		// Committed weak baselines predate the mode field: absent mode means the
		// baseline recorded no mode, not that the query was a tool hit — and a
		// bare tool-call count with no tool-call detail carries no causal signal
		// either, so the tag must not be earned.
		const queryFile = "q-nomode.json";
		const rounds = new Map<string, RoundData>([
			[
				queryFile,
				{
					...corpusRound("a query with tool calls and no recorded baseline mode", 20, [0, 1, 0, 0]),
					toolCallCount: 1,
				} satisfies RoundData,
			],
		]);
		const candidates = collectReplayableGoldenUniverse(rounds, new Map(), [weakEntry(queryFile, undefined)]);
		const tagged = candidates.find((candidate) => candidate.query === queryFile);
		expect(tagged?.stratum).not.toBe("tool");
		expect(tagged?.stratum).toBe("similarity");
	});
});

// claim: fix-strata-tags/7/three-way-stratum-classification
// claim text: similarity = no causal tool signal AND no rare lexical anchor; text-match is reserved for BM25-anchorable queries (anchor without the hybrid conditions); hybrid-lexical keeps weak cosine plus a rare earlier anchor
// scenario: fix/strata-tags Unit 2 — the three-way classification table, one fixture per rule

describe("collectReplayableGoldenUniverse — three-way stratum classification (fix/strata-tags Unit 2)", () => {
	const filler = " with enough words to stay replayable through the corpus word floor and produce a stable pool build";

	function corpusRound(prompt: string, timestamp: number, embedding: number[]): RoundData {
		return {
			userPrompt: `${prompt}${filler}`,
			responseSequence: "round response",
			turnIndex: 0,
			userTimestamp: timestamp,
			promptEmbedding: embedding,
		} satisfies RoundData;
	}

	function weakEntry(query: string, mode: string | undefined, firstHitRank: number | null): WeakBaselineEntry {
		return {
			query,
			labels: [],
			top5: [],
			first_hit_rank: firstHitRank,
			...(mode === undefined ? {} : { mode }),
		};
	}

	// Anchor round: carries the rare quoted identifier earlier than every
	// candidate query.
	const anchorFile = "q-anchor.json";
	const anchorRound: RoundData = corpusRound('the "Zephyr" protocol was discussed here', 10, [1, 0, 0, 0]);

	function run(
		queryFile: string,
		prompt: string,
		firstHitRank: number | null,
		mode: string | undefined,
		toolCalls?: RoundData["toolCalls"],
	): string | undefined {
		const rounds = new Map<string, RoundData>([
			[anchorFile, anchorRound],
			[
				queryFile,
				{
					...corpusRound(prompt, 20, [0, 1, 0, 0]),
					...(toolCalls ? { toolCallCount: toolCalls.length, toolCalls } : {}),
				} satisfies RoundData,
			],
		]);
		const earlier = new Map([[anchorFile, `${anchorRound.userPrompt}\n${anchorRound.responseSequence}`]]);
		const candidates = collectReplayableGoldenUniverse(
			rounds,
			new Map(),
			[weakEntry(queryFile, mode, firstHitRank)],
			{
				earlierTextsByQuery: new Map([[queryFile, earlier]]),
				corpusDocTerms: corpusDocTermsOver([`${anchorRound.userPrompt}\n${anchorRound.responseSequence}`]),
			},
		);
		return candidates.find((candidate) => candidate.query === queryFile)?.stratum;
	}

	it("similarity: no tool signal and no lexical anchor at all", () => {
		// claim: fix-strata-tags/7/three-way-stratum-classification/similarity
		expect(run("q-plain.json", "what is the release pipeline status", null, "similarity")).toBe("similarity");
		// No recorded mode and no tool calls: nothing earns any other stratum.
		expect(run("q-plain2.json", "what is the release pipeline status", null, undefined)).toBe("similarity");
	});

	it("text-match: a rare anchor without the hybrid conditions", () => {
		// claim: fix-strata-tags/7/three-way-stratum-classification/text-match
		// Rare anchor present but strong cosine (first_hit_rank 1) — the
		// hybrid weak-cosine gate refuses the stratum, the anchor still makes
		// the query BM25-anchorable.
		expect(run("q-strong.json", 'what does the "Zephyr" protocol do', 1, "similarity")).toBe("text-match");
		// Anchor-carrying prompt whose anchor has no earlier occurrence — still
		// BM25-anchorable (the lexical channel scores the prompt's tokens over
		// the corpus, earlier-round occurrence is not required).
		expect(run("q-unseen.json", 'what does the "Yarrow" directive control', null, "similarity")).toBe("text-match");
		// An ordinary word is not a lexical anchor — no anchor, similarity.
		expect(run("q-plainword.json", "what happened to the deployment", null, "similarity")).toBe("similarity");
	});

	it("hybrid-lexical: weak cosine plus a rare earlier anchor", () => {
		// claim: fix-strata-tags/7/three-way-stratum-classification/hybrid-lexical
		expect(run("q-hybrid.json", 'please check the "Zephyr" failure', null, "similarity")).toBe("hybrid-lexical");
	});

	it("tool: the causal-tool fallback fires only with no recorded mode", () => {
		// claim: fix-strata-tags/7/three-way-stratum-classification/tool-fallback
		// The causal check matches the prompt's RARE lexical anchors against the
		// tool-call text — prompt content words never earn the tag on their own
		// (they are near-universal in agent tool-call text).
		const related: RoundData["toolCalls"] = [
			{
				index: 0,
				name: "read",
				arguments: JSON.stringify({ path: "lib/eval-golden.ts" }),
				result_summary: "",
			},
		];
		// No recorded baseline mode + a tool call referencing the prompt's
		// anchor ⇒ tool.
		expect(run("q-causal.json", "what changed in lib/eval-golden.ts", null, undefined, related)).toBe("tool");
		// A call mentioning only prompt content words (no anchor) ⇒ not tool.
		const contentOnly: RoundData["toolCalls"] = [
			{
				index: 0,
				name: "search_interactions",
				arguments: JSON.stringify({ query: "release pipeline" }),
				result_summary: "",
			},
		];
		expect(run("q-content.json", "what is the release pipeline status", null, undefined, contentOnly)).toBe(
			"similarity",
		);
		// The anchor-carrying call under a recorded non-tool mode: the recorded
		// mode governs — the causal fallback applies only with no recorded mode.
		// The prompt is anchorable (its anchor has no earlier occurrence), so
		// the lexical classification lands text-match.
		expect(run("q-causal-mode.json", "what changed in lib/eval-golden.ts", null, "similarity", related)).toBe(
			"text-match",
		);
		// No recorded mode + tool calls referencing no query anchor ⇒ not tool;
		// the query falls through to the lexical classification (its anchor is
		// absent from the earlier corpus, so it stays anchorable but not
		// hybrid-eligible).
		const unrelated: RoundData["toolCalls"] = [
			{
				index: 0,
				name: "read",
				arguments: JSON.stringify({ path: "lib/round-data.ts" }),
				result_summary: "",
			},
		];
		expect(run("q-unrelated.json", "what changed in lib/eval-golden.ts", null, undefined, unrelated)).toBe(
			"text-match",
		);
	});
});

describe("findRareLexicalAnchor — anchor-kind presence (SC-7)", () => {
	it("matches a file-path anchor via token runs when the path occurs in an earlier round", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/file-path-token-runs
		const prompt = "what changed in lib/eval-golden.ts compared to yesterday";
		expect(findLexicalAnchors(prompt).some((anchor) => anchor.kind === "file-path")).toBe(true);
		const earlier = new Map([["r1.json", "the fix landed in lib/eval-golden.ts last night"]]);
		expectKind(findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values())), "file-path");
	});

	it("rejects a file-path anchor whose directory differs even when the basename matches", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/file-path-token-runs
		const prompt = "what changed in lib/eval-golden.ts";
		// Earlier text contains `eval-golden.ts` but under a different directory:
		// `lib` must be required too — substring matching would pass here.
		const earlier = new Map([["r1.json", "see docs/eval-golden.ts for the old notes"]]);
		expect(findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values()))).toBeNull();
	});

	it("matches a hostname anchor when the dotted hostname occurs in an earlier round", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/hostname-dotted-run
		const prompt = "the migration ran on db.example.com and then failed";
		expect(findLexicalAnchors(prompt).some((anchor) => anchor.kind === "hostname")).toBe(true);
		const earlier = new Map([["r1.json", "we pointed the client at db.example.com for the test run"]]);
		expectKind(findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values())), "hostname");
	});

	it("matches a dotted identifier anchor when the full identifier occurs in an earlier round", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/dotted-identifier-run
		const prompt = "the schema field app.config.version drifted after the upgrade";
		const earlier = new Map([["r1.json", "note: app.config.version is set from the build metadata"]]);
		const found = findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values()));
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
		expectKind(findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values())), "quoted-identifier");
	});

	it("matches an error-string anchor on the actual trigger word, not the synthetic 'error'", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/error-trigger-word
		const prompt = "the worker hit a timeout under load";
		const anchor = findLexicalAnchors(prompt).find((entry) => entry.kind === "error-string");
		expect(anchor).toBeDefined();
		expect(anchor?.token).toBe("timeout"); // the trigger word, not 'error'
		const earlier = new Map([["r1.json", "the socket timeout fired again in the worker pool"]]);
		expectKind(findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values())), "error-string");
		// The synthetic token must not be what gets matched: a prompt that says
		// 'timeout' finds nothing when the earlier corpus carries no trigger word.
		const noTrigger = new Map([["r1.json", "an error occurred but nothing else is known"]]);
		expect(findRareLexicalAnchor(prompt, noTrigger, corpusDocTermsOver(noTrigger.values()))).toBeNull();
	});

	it("still rejects an anchor absent from all earlier rounds", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/absent-anchor
		const prompt = "the migration ran on db.example.com";
		const earlier = new Map([["r1.json", "an unrelated response about tokens and budgets"]]);
		expect(findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values()))).toBeNull();
	});

	it("keeps the single lowercase token behavior", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/single-token-unchanged
		// Anchored with a quoted identifier (the extraction lowercases it); the
		// bare-word form carries no anchor to match, by design.
		const prompt = 'explain the "Zephyr" protocol';
		const earlier = new Map([["r1.json", "the zephyr protocol predates the rewrite"]]);
		const found = findRareLexicalAnchor(prompt, earlier, corpusDocTermsOver(earlier.values()));
		expect(found).not.toBeNull();
		expect(found?.kind).toBe("quoted-identifier");
		// The returned anchor keeps source casing; matching lowercases internally.
		expect(found?.token).toBe("Zephyr");
	});

	it("matches a verbatim path anchor whose subtokens are individually corpus-common", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/rarity-cap
		// claim text: an anchor whose full normalized term set occurs verbatim in
		//   a round strictly earlier than the query is matched even when its
		//   individual subtokens are corpus-common; an anchor whose whole phrase
		//   occurs in more than RARE_ANCHOR_MAX_DOC_FREQ documents is rejected.
		// Realistic frequencies (R2.F1): the anchor is the multi-token path
		// `lib/eval-golden.ts` (terms lib, eval, golden, ts). The subtoken
		// `lib` occurs in 5 corpus documents — over the cap of 3 — while the
		// full path phrase occurs verbatim in the earlier round and nowhere
		// else (phrase df 1 ≤ cap). Under the former per-term cap this anchor
		// was re-rejected on `lib`; the phrase-level cap must match it. (The
		// discriminating shape requires a multi-token anchor with exactly one
		// corpus-common subtoken: for a phrase of k tokens, phrase-df ≤ the
		// minimum subtoken-df, so only one subtoken can exceed the cap while
		// the phrase stays rare.)
		const prompt = "what changed in lib/eval-golden.ts compared to yesterday";
		const earlier = new Map([["r1.json", "the fix landed in lib/eval-golden.ts last night"]]);
		const docs = realisticCorpusDocs("lib", 5);
		// Sanity: the subtoken `lib` is over the cap per-term in the docs map,
		// and the whole phrase is rare (df 1 — the docs never carry it).
		const phrase = tokenize("lib/eval-golden.ts");
		expect(phrase).toEqual(["lib", "eval", "golden", "ts"]);
		let libDocs = 0;
		for (const terms of docs.values()) if (terms.has("lib")) libDocs++;
		expect(libDocs).toBeGreaterThan(RARE_ANCHOR_MAX_DOC_FREQ);
		let phraseDocs = 0;
		for (const terms of docs.values()) if (phrase.every((term) => terms.has(term))) phraseDocs++;
		expect(phraseDocs).toBeLessThanOrEqual(RARE_ANCHOR_MAX_DOC_FREQ);
		expectKind(findRareLexicalAnchor(prompt, earlier, docs), "file-path");
	});

	it("rejects an anchor whose whole phrase is corpus-common even when its subtokens are rare", () => {
		// claim: golden-165-SC-7/7/anchor-kind-presence/rarity-cap
		// The mirror case: each subtoken occurs in only one document (individually
		// rare), but the whole phrase occurs in more than the cap of documents —
		// a per-term policy would accept this anchor, the phrase-level cap must
		// not.
		const prompt = "the migration ran on db.example.com";
		const earlier = new Map([["r1.json", "we pointed the client at db.example.com for the test run"]]);
		const docs = new Map<string, ReadonlySet<string>>([
			["doc-a", new Set(tokenize("migration client pointed at db.example.com"))],
			["doc-b", new Set(tokenize("migration client pointed at db.example.com"))],
			["doc-c", new Set(tokenize("migration client pointed at db.example.com"))],
			["doc-d", new Set(tokenize("migration client pointed at db.example.com"))],
			["earlier", new Set(tokenize("we pointed the client at db.example.com for the test run"))],
		]);
		// 4 documents carry every anchor term (> RARE_ANCHOR_MAX_DOC_FREQ = 3).
		expect(findRareLexicalAnchor(prompt, earlier, docs)).toBeNull();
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
		for (const c of chosen)
			byStratum.set(c.stratum ?? "similarity", (byStratum.get(c.stratum ?? "similarity") ?? 0) + 1);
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
