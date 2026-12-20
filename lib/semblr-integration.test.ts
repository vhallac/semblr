import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { embeddingClientDeps, loadMergedIndex, scoreInjectionRounds } from "../src/semblr.ts";
import { readOwnIndexSqlite } from "./index-sqlite-adopt.ts";
import { loadIndexSqliteMerged } from "./index-sqlite-query.ts";
import { appendIndexRowToSqlite } from "./index-sqlite-write.ts";
import type { IndexEntry } from "./index-storage.ts";
import { collectSearchRoundScores } from "./search-interactions.ts";
import { buildCurrentModelRowPredicate } from "./session-backfill.ts";
import { createRound } from "./state.ts";

// The cache-hit branch of scoreInjectionRounds reuses the cached query vector
// by reference — never re-normalized (issue #153 BR-2, assumption A-2). The
// assembled per-model vector map is only observable through its scoring
// consumer, so capture it here; the wrapper delegates to the real
// implementation, leaving every other export untouched.
const capturedQueryVectors = vi.hoisted(() => ({ current: null as ReadonlyMap<string, number[]> | null }));

vi.mock("./search-interactions.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./search-interactions.ts")>();
	const original = actual.collectMultiModelSearchRoundScores;
	return {
		...actual,
		collectMultiModelSearchRoundScores: (...args: Parameters<typeof original>) => {
			capturedQueryVectors.current = new Map(args[1].entries());
			return original(...args);
		},
	};
});

describe("embeddingClientDeps", () => {
	it("overrides only the embedding model for a model-specific query", () => {
		const modelRegistry = { marker: "registry" };
		const deps = embeddingClientDeps({ modelRegistry } as never, "historical-model");

		expect(deps.modelRegistry).toBe(modelRegistry);
		expect(deps.config.embeddingModel).toBe("historical-model");
		expect(deps.config.embeddingProvider).toBeTruthy();
		expect(deps.config.embedMaxRetries).toBeGreaterThan(0);
	});
});

describe("live append write surface (#149)", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-live-append-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// The extension's appendToIndex routes through this seam (issue #158
	// unit-009): a live embed of a round must land as a row in the host's own
	// SQLite artifact (index.<hostname>.sqlite) and nowhere else. The append is
	// one upsert transaction (D-006); a foreign artifact is never opened for
	// write (D-025).
	it("lands a live row in the host's own artifact only (real fs)", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "rounds/abc.json:prompt", vector: [0.1, 0.2, 0.3], model: "test-model" },
			{ hostname: os.hostname() },
		);
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "rounds/abc.json:response", vector: [0.4, 0.5, 0.6], model: "test-model" },
			{ hostname: os.hostname() },
		);

		const files = fs.readdirSync(tempDir).filter((name) => !name.endsWith("-wal") && !name.endsWith("-shm"));
		expect(files).toEqual([`index.${os.hostname()}.sqlite`]);
		const rows = readOwnIndexSqlite(tempDir, { hostname: os.hostname() });
		expect(rows.map((row) => row.filePath).sort()).toEqual(["rounds/abc.json:prompt", "rounds/abc.json:response"]);
	});
});

describe("merged index read surface (#149)", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-merged-read-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// The extension's loadIndex routes through this seam (issue #158 unit-009:
	// the SQLite artifact store): startup status, TUI counts, and search must
	// see rows from every host's artifact (merged view), and a missing rounds
	// dir / empty artifact set yields an empty index without error
	// (issue #149 extension 1.b).
	it("returns rows from all artifacts over the merged view", () => {
		appendIndexRowToSqlite(tempDir, { filePath: "rounds/a.json:prompt", vector: [0.1], model: "test-model" }, {});
		// Simulate a foreign host's artifact written outside this host's appends.
		appendIndexRowToSqlite(tempDir, { filePath: "rounds/b.json:prompt", vector: [0.2] }, { hostname: "host-b" });

		const index = loadMergedIndex(tempDir);
		expect(index.map((entry) => entry.filePath).sort()).toEqual(["rounds/a.json:prompt", "rounds/b.json:prompt"]);
	});

	it("returns an empty index without error for a missing rounds dir", () => {
		expect(loadMergedIndex(path.join(tempDir, "missing"))).toEqual([]);
	});

	it("returns an empty index without error for an empty artifact set", () => {
		expect(loadMergedIndex(tempDir)).toEqual([]);
	});
});

describe("startup pending predicate spans shards (D-010, #149)", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-pending-shards-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// The startup embedding predicate is built over the merged artifact view
	// (the same composition semblr.ts wires: loadIndexSqliteMerged →
	// buildCurrentModelRowPredicate). A round a foreign host already embedded
	// with the current model — its rows live only in the foreign artifact —
	// must count as covered, so it is not re-embedded locally on every startup.
	it("counts a foreign-artifact row as covered by the current-model predicate", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "rounds/foreign.json:prompt", vector: [0.2], model: "test-model" },
			{ hostname: "host-b" },
		);

		const indexEntries = loadIndexSqliteMerged(tempDir, { hostname: os.hostname() });
		const hasCurrentModelRows = buildCurrentModelRowPredicate(indexEntries, "test-model");
		expect(hasCurrentModelRows("foreign.json")).toBe(true);
	});
});

describe("injection per-model query vectors (#153)", () => {
	// The injection path must score every merged shard row in its own embedding
	// model's vector space (issue #153): the configured model reuses the cached
	// query vector, foreign models get one of their own, and no row is ever
	// cross-scored against another model's query vector. Two orthogonal 3-dim
	// spaces with a fake embedder make own-space scores exact and cross-space
	// scores different numbers.
	const embedQuery = async (_input: string, model: string) => (model === "model-b" ? [0, 1, 0] : [1, 0, 0]);
	const readRound = () => ({ userPrompt: "u", responseSequence: "r", turnIndex: 1 });
	const twoModelIndex = (): IndexEntry[] => [
		{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0], model: "model-a" },
		{ filePath: "rounds/d.json:prompt", vector: [0.8, 0.6, 0], model: "model-a" },
		{ filePath: "rounds/b.json:prompt", vector: [0, 1, 0], model: "model-b" },
		{ filePath: "rounds/c.json:prompt", vector: [0.6, 0.8, 0], model: "model-b" },
	];

	// claim: issue-153-BR-1/BR-1/two_model_merged_shard_set_yields_no_nan_scores
	// claim text: A merged shard set containing rows of two models produces no NaN score in the injection path.
	// scenario: Scenario: Two-model merged shard set yields no NaN scores — Given a merged index with rows written by two different embedding models, When the context-injection path scores the index, Then no produced score is NaN
	it("scores a two-model merged shard set with no NaN", async () => {
		const scored = await scoreInjectionRounds(createRound(), {
			userPrompt: "how should the injection path score mixed-model rows",
			envPreamble: "",
			index: twoModelIndex(),
			configuredModel: "model-a",
			embedQuery,
			readRound,
		});
		expect(scored.map((result) => result.fileName).sort()).toEqual([
			"rounds/a.json",
			"rounds/b.json",
			"rounds/c.json",
			"rounds/d.json",
		]);
		expect(scored.every((result) => Number.isFinite(result.bestScore) && Number.isFinite(result.semanticScore))).toBe(
			true,
		);
	});

	// claim: issue-153-BR-2/BR-2/every_row_is_scored_in_its_own_model_s_vector_space
	// claim text: Every injected round is scored in its own model's vector space.
	// scenario: Scenario: Each row is scored in its own model's vector space — Given a merged index with rows written by two different embedding models, When the context-injection path scores the index, Then every row is scored against the query vector built for its own model
	it("scores every row against its own model's query vector", async () => {
		const scored = await scoreInjectionRounds(createRound(), {
			userPrompt: "which query vector scores which model's rows",
			envPreamble: "",
			index: twoModelIndex(),
			configuredModel: "model-a",
			embedQuery,
			readRound,
		});
		const byFile = new Map(scored.map((result) => [result.fileName, result.bestScore]));
		// model-a rows against model-a's query [1,0,0]; model-b rows against [0,1,0].
		expect(byFile.get("rounds/a.json")).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/d.json")).toBeCloseTo(0.8, 5); // 0.6 if cross-scored against model-b's query
		expect(byFile.get("rounds/b.json")).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/c.json")).toBeCloseTo(0.8, 5); // 0.6 if cross-scored against model-a's query
	});

	// claim: issue-153-BR-2/BR-2/test_caches_query_vectors_per_prompt_and_reuses_them_across_tool_turns
	// claim text: Each foreign model is embedded at most once across two passes with an unchanged user prompt, and its rows are scored in both passes.
	// scenario: Scenario: BR-2 caching cost — foreign model embedded at most once per prompt — Given a prompt scored twice with an unchanged user prompt, When foreign-model rows are present in both passes, Then each foreign model is embedded at most once across the two passes and its rows are scored in both
	it("caches query vectors per prompt and reuses them across tool turns", async () => {
		const cache = createRound();
		const calls: string[] = [];
		const countingEmbed = async (input: string, model: string) => {
			calls.push(model);
			return embedQuery(input, model);
		};
		const params = {
			userPrompt: "the same prompt across tool turns",
			envPreamble: "",
			index: twoModelIndex(),
			configuredModel: "model-a",
			embedQuery: countingEmbed,
			readRound,
		};
		const first = await scoreInjectionRounds(cache, params);
		expect([...calls].sort()).toEqual(["model-a", "model-b"]);
		// Second turn with the same prompt: no re-embedding at all.
		const second = await scoreInjectionRounds(cache, params);
		expect(calls).toHaveLength(2);
		// The foreign model's rows are scored in both passes — the cache saves the
		// embedding call, never the scoring.
		expect(first.map((result) => result.fileName)).toEqual(
			expect.arrayContaining(["rounds/b.json", "rounds/c.json"]),
		);
		expect(second.map((result) => result.fileName)).toEqual(
			expect.arrayContaining(["rounds/b.json", "rounds/c.json"]),
		);
		// A new prompt re-embeds the configured and the foreign model once each.
		await scoreInjectionRounds(cache, { ...params, userPrompt: "a different prompt" });
		expect([...calls].sort()).toEqual(["model-a", "model-a", "model-b", "model-b"]);
	});

	// claim: issue-153-BR-2/BR-2/test_embeds_a_mid_cycle_foreign_model_once_on_the_cache_hit_path_and_scores_its_rows
	// claim text: A foreign model whose rows first appear mid-cycle is embedded exactly once on the cache-hit path, and its rows are scored in their own model's vector space.
	// scenario: Scenario: BR-2 caching completeness — mid-cycle model on a cache hit — Given a cached prompt whose second pass sees rows of a model absent from the first, When the second pass runs on the cache-hit path, Then the new model is embedded once and its rows are scored
	it("embeds a mid-cycle foreign model once on the cache-hit path and scores its rows", async () => {
		const calls: string[] = [];
		const countingEmbed = async (input: string, model: string) => {
			calls.push(model);
			return embedQuery(input, model);
		};
		const cache = createRound();
		const params = {
			userPrompt: "a prompt whose index grows mid-cycle",
			envPreamble: "",
			configuredModel: "model-a",
			embedQuery: countingEmbed,
			readRound,
		};
		const modelAOnly: IndexEntry[] = [{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0], model: "model-a" }];
		// First pass: only the configured model's rows — no foreign embedding.
		const first = await scoreInjectionRounds(cache, { ...params, index: modelAOnly });
		expect(calls).toEqual(["model-a"]);
		expect(first.map((result) => result.fileName)).toEqual(["rounds/a.json"]);

		// Mid-cycle: the same prompt now sees model-b rows. The cache-hit path
		// embeds the new foreign model exactly once and scores its rows in its
		// own space ([0,1,0]: b.json 1.0, c.json 0.8 — not model-a's [1,0,0]).
		const grownIndex: IndexEntry[] = [
			...modelAOnly,
			{ filePath: "rounds/b.json:prompt", vector: [0, 1, 0], model: "model-b" },
			{ filePath: "rounds/c.json:prompt", vector: [0.6, 0.8, 0], model: "model-b" },
		];
		const second = await scoreInjectionRounds(cache, { ...params, index: grownIndex });
		expect(calls).toEqual(["model-a", "model-b"]);
		const byFile = new Map(second.map((result) => [result.fileName, result.bestScore]));
		expect(byFile.get("rounds/a.json")).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/b.json")).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/c.json")).toBeCloseTo(0.8, 5);

		// A third pass keeps the mid-cycle model cached — no new embeddings.
		await scoreInjectionRounds(cache, { ...params, index: grownIndex });
		expect(calls).toEqual(["model-a", "model-b"]);
	});

	// claim: issue-153-BR-2/BR-2/test_reuses_the_cached_query_vector_by_reference_on_the_cache_hit_path
	// claim text: On a cache hit, the configured model's query vector is the cached array by reference — never a re-normalized copy.
	// scenario: Scenario: BR-2 vector identity — configured model reuses the exact cached vector — Given a cache hit for the configured model, When query vectors are assembled, Then the configured model's entry is the same array object as the cached query vector (no re-normalization)
	it("reuses the cached query vector by reference on the cache-hit path", async () => {
		const cache = createRound();
		const params = {
			userPrompt: "the identity prompt",
			envPreamble: "",
			index: twoModelIndex(),
			configuredModel: "model-a",
			embedQuery,
			readRound,
		};
		await scoreInjectionRounds(cache, params);
		const cachedVec = cache.lastContextVec;
		expect(cachedVec).toEqual([1, 0, 0]);
		// Cache hit: the assembled map must carry the cached array itself — a
		// re-normalized copy would be value-identical under cosine scoring and
		// only this reference check can catch it (falsifier: renormalize).
		capturedQueryVectors.current = null;
		const scored = await scoreInjectionRounds(cache, params);
		expect(scored).toHaveLength(4);
		expect((capturedQueryVectors.current as ReadonlyMap<string, number[]> | null)?.get("model-a")).toBe(cachedVec);
	});

	// claim: issue-153-BR-2/BR-2/test_retries_a_rejected_foreign_embedding_on_the_next_pass_and_scores_its_rows_once_cached
	// claim text: A foreign model whose query embedding rejects on one pass is retried on the next pass for the same prompt; once embedded it is cached like any other foreign model.
	// scenario: Scenario: BR-2 failure path — rejected foreign embedding is retried — Given a foreign model whose query embedding rejects on the first pass, When a later pass for the same prompt embeds it successfully, Then the first pass skips its rows, the second pass scores them in its own space, and the vector is cached from then on
	it("retries a rejected foreign embedding on the next pass and scores its rows once cached", async () => {
		let foreignEmbedsFailing = true;
		const flakyEmbed = async (input: string, model: string) => {
			if (model === "model-b" && foreignEmbedsFailing) {
				throw new Error("simulated provider failure");
			}
			return embedQuery(input, model);
		};
		const cache = createRound();
		const params = {
			userPrompt: "the retry prompt across two passes",
			envPreamble: "",
			index: twoModelIndex(),
			configuredModel: "model-a",
			embedQuery: flakyEmbed,
			readRound,
		};
		// First pass: the foreign embed rejects. Its rows are skipped; the
		// configured model's rows are still scored; nothing crashes.
		const first = await scoreInjectionRounds(cache, params);
		expect(first.map((result) => result.fileName)).not.toContain("rounds/b.json");
		expect(first.map((result) => result.fileName)).toContain("rounds/a.json");

		// Same prompt, second pass: the rejected embed is retried and succeeds.
		foreignEmbedsFailing = false;
		const second = await scoreInjectionRounds(cache, params);
		const byFile = new Map(second.map((result) => [result.fileName, result.bestScore]));
		expect(byFile.get("rounds/b.json")).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/c.json")).toBeCloseTo(0.8, 5);

		// Once embedded, the rejected-then-succeeded model is cached like any
		// other: a third pass scores it without re-embedding.
		const third = await scoreInjectionRounds(cache, params);
		expect(third.map((result) => result.fileName)).toContain("rounds/b.json");
		expect(cache.lastContextForeignVecs.get("model-b")).toEqual([0, 1, 0]);
	});

	// claim: issue-153-BR-4/BR-4/test_matches_collect_search_round_scores_per_round_on_a_single_model_fixture_with_a_dimension_mismatched_row
	// claim text: The injection seam and the shared scoring helper produce identical per-round scores (values and order) on the same single-model rows, with a dimension-mismatched row skipped by both.
	// scenario: Scenario: BR-4 single-model parity through the injection seam — Given a single-model single-host index with one well-formed row and one dimension-mismatched row, When the injection seam and the shared scoring helper score the same rows with the same query vector, Then per-round scores (values and order) are equal on both paths, and the mismatched row is skipped by both
	it("matches collectSearchRoundScores per-round on a single-model fixture with a dimension-mismatched row", async () => {
		const fixture: IndexEntry[] = [
			{ filePath: "rounds/a.json:prompt", vector: [0.8, 0.6, 0], model: "model-a" },
			// Dimension-mismatched row: the BR-3 guard must skip it on both scoring paths.
			{ filePath: "rounds/m.json:prompt", vector: [0.5, 0.5, 0.5, 0.5], model: "model-a" },
		];
		// Unit query vector: normalize is the identity on it, so the seam's cached
		// vector is bit-identical to the vector handed to the helper.
		const queryVec = [1, 0, 0];
		const scored = await scoreInjectionRounds(createRound(), {
			userPrompt: "parity prompt through both scoring paths",
			envPreamble: "",
			index: fixture,
			configuredModel: "model-a",
			embedQuery: async () => queryVec,
			readRound,
		});
		const viaHelper = collectSearchRoundScores(fixture, queryVec, readRound);
		expect(scored).toEqual(viaHelper);
		// Discriminating: the well-formed row scores 0.8 against [1,0,0], and the
		// mismatched row is skipped — a missing guard would surface a NaN row here.
		expect(scored.map((result) => result.fileName)).toEqual(["rounds/a.json"]);
		expect(viaHelper.map((result) => result.fileName)).toEqual(["rounds/a.json"]);
		expect(scored[0]?.bestScore).toBeCloseTo(0.8, 10);
	});
});

describe("orphan-row preservation over the SQL store (#158 unit-015, D-007)", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-orphan-sql-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// claim: sqlite-embedding-index-BR-1/issue-158-BR-1/orphan-rows-survive-host-local-compaction
	// claim text: Orphan rows — index rows whose round files are missing (not yet synced) — are preserved in the index when host-local compaction runs; the SQL store never prunes them.
	// scenario: Scenario: Orphan rows survive host-local compaction — Given rows whose round files are missing (not yet synced), When host-local compaction runs, Then the orphan rows are preserved in the index
	it("preserves rows whose round files are missing across a compaction-shaped re-append", () => {
		// The store holds rows for a synced round (whose files exist) and an
		// orphan round (whose files are missing — not yet synced). Host-local
		// compaction re-appends the synced round's rows and deletes its round
		// file; the orphan rows must survive: the SQL store's writes are
		// upserts keyed on (file_path, label, model) — nothing deletes rows
		// whose round file is absent (D-007; the accepted forfeit path is the
		// discarded-artifact case, unit-008's R1.F1, not this one).
		const orphanPath = "rounds/orphan.json:prompt";
		const syncedPath = "rounds/synced.json:prompt";
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: orphanPath, vector: [0.1, 0.2, 0.3], model: "m" },
			{ hostname: "test-host" },
		);
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: syncedPath, vector: [0.4, 0.5, 0.6], model: "m" },
			{ hostname: "test-host" },
		);

		// Host-local compaction: the synced round's files are deleted, its row
		// is re-appended with a fresh vector; nothing touches the orphan row.
		fs.rmSync(path.join(tempDir, "rounds"), { recursive: true, force: true });
		fs.mkdirSync(path.join(tempDir, "rounds"), { recursive: true });
		fs.writeFileSync(path.join(tempDir, "rounds", "synced.json"), '{"userPrompt":"s"}');
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: syncedPath, vector: [0.9, 0.9, 0.9], model: "m" },
			{ hostname: "test-host" },
		);

		const rows = readOwnIndexSqlite(tempDir, { hostname: "test-host" });
		const byPath = new Map(rows.map((row) => [row.filePath, row.vector]));
		// The orphan row survives the compaction with its original vector.
		expect(byPath.get(orphanPath)).toEqual([0.1, 0.2, 0.3]);
		// The re-appended row replaced its predecessor (D-006 idempotency).
		expect(byPath.get(syncedPath)).toEqual([0.9, 0.9, 0.9]);
		expect(rows).toHaveLength(2);
	});
});

describe("round-level injection retrieval (#158 unit-015)", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-injection-retrieval-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	// The injection path retrieves through the SQLite round-level surface:
	// the store returns at most `roundsLimit` DISTINCT ROUNDS (best row per
	// round), and a round carrying many rows cannot eat the budget — the
	// multi-row round is retrieved as ONE entry, not several.
	it("retrieves a round-budget of distinct rounds through the SQL surface", async () => {
		fs.mkdirSync(path.join(tempDir, "rounds"), { recursive: true });
		fs.writeFileSync(
			path.join(tempDir, "rounds", "a.json"),
			JSON.stringify({ userPrompt: "a", responseSequence: "r" }),
		);
		for (let i = 0; i < 6; i++) {
			fs.writeFileSync(
				path.join(tempDir, "rounds", `b${i}.json`),
				JSON.stringify({ userPrompt: `b${i}`, responseSequence: "r" }),
			);
		}
		const hostname = os.hostname();
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "rounds/a.json:prompt", vector: [1, 0, 0], model: "m" },
			{ hostname },
		);
		for (let i = 0; i < 6; i++) {
			appendIndexRowToSqlite(
				tempDir,
				{ filePath: `rounds/b${i}.json:prompt`, vector: [0, 1, i * 0.01], model: "m" },
				{ hostname },
			);
		}

		const scored = await scoreInjectionRounds(createRound(), {
			userPrompt: "which rounds does the injection retrieve",
			envPreamble: "",
			index: [],
			configuredModel: "m",
			embedQuery: async () => [1, 0, 0],
			readRound: (filePath) => {
				try {
					return JSON.parse(fs.readFileSync(path.join(tempDir, filePath), "utf-8"));
				} catch {
					return null;
				}
			},
			retrieval: { roundsLimit: 3, roundsDir: tempDir },
		});

		// The budget is 3 DISTINCT ROUNDS — never more, however many rows the
		// store holds; the top-scoring round (a.json) is among them.
		expect(scored.length).toBeLessThanOrEqual(3);
		expect(scored.map((r) => r.fileName)).toContain("rounds/a.json");
		expect(new Set(scored.map((r) => r.fileName)).size).toBe(scored.length);
	});

	// PR-174 F2: the production injection caller passes no materialized index
	// at all — the model set arrives from the store's SELECT DISTINCT model
	// aggregate (indexModels), and retrieval stays on the SQL surface. A
	// foreign model present only in the store is embedded and scored in its
	// own vector space from the aggregate-discovered model set.
	it("scores a foreign model's rows from the indexModels aggregate alone (PR-174 F2)", async () => {
		fs.mkdirSync(path.join(tempDir, "rounds"), { recursive: true });
		for (const name of ["own.json", "foreign.json"]) {
			fs.writeFileSync(
				path.join(tempDir, "rounds", name),
				JSON.stringify({ userPrompt: name, responseSequence: "r" }),
			);
		}
		const hostname = os.hostname();
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "rounds/own.json:prompt", vector: [1, 0, 0], model: "m" },
			{ hostname },
		);
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "rounds/foreign.json:prompt", vector: [0, 1, 0], model: "model-b" },
			{ hostname },
		);

		const embedCalls: string[] = [];
		const scored = await scoreInjectionRounds(createRound(), {
			userPrompt: "which model's space scores which round",
			envPreamble: "",
			indexModels: ["m", "model-b"],
			configuredModel: "m",
			embedQuery: async (_input, model) => {
				embedCalls.push(model);
				return model === "model-b" ? [0, 1, 0] : [1, 0, 0];
			},
			readRound: (filePath) => {
				try {
					return JSON.parse(fs.readFileSync(path.join(tempDir, filePath), "utf-8"));
				} catch {
					return null;
				}
			},
			retrieval: { roundsLimit: 3, roundsDir: tempDir },
		});

		expect([...embedCalls].sort()).toEqual(["m", "model-b"]);
		const byFile = new Map(scored.map((r) => [r.fileName, r.semanticScore]));
		// own.json scores 1.0 in model m's space; foreign.json scores 1.0 in
		// model-b's space — each row scored against its own model's query vector.
		expect(byFile.get("rounds/own.json")).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/foreign.json")).toBeCloseTo(1.0, 5);
	});
});
