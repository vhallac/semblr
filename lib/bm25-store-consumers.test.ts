/**
 * Issue #159 unit-004 — read-side routing: hybrid search through the store.
 *
 * claim: bm25-sqlite-SC-3/3 — the extension BM25 flush, just rebuild-bm25,
 *   and the hybrid-search read path all serve from the SQLite store
 * claim: bm25-sqlite-BR-1/BVR-1 — per-model query behavior on the hybrid
 *   query surface is preserved when BM25 scores come from the SQLite store
 *   (Story A extension 2.b semantics, decision 032)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEGACY_BM25_FILENAME } from "../lib/bm25-index.ts";
import { openBm25Store, ownBm25SqliteFilename, ownBm25SqlitePath } from "../lib/bm25-store.ts";
import { createRoundFilePath } from "../lib/hash.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { RoundData } from "../lib/round-data.ts";
import { loadSemblrConfig } from "../lib/semblr-config.ts";
import { runEvalRetrieval } from "../scripts/eval-retrieval.ts";
import { runRebuildBm25 } from "../scripts/rebuild-bm25.ts";
import { type InjectionQueryCache, loadBm25ReadStore, scoreInjectionRounds } from "../src/semblr.ts";

// R2.F3 / A-2: the embedding boundary is the ONLY mock in the real-consumer
// tests below — embedText/getApiKey are the OpenRouter surface; the pi
// handlers, the round files, and the SQLite artifacts are all real.
vi.mock("../lib/embedding-client.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/embedding-client.ts")>();
	return {
		...actual,
		embedText: async () => [1, 0],
		getApiKey: async () => "test-api-key",
	};
});

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	// The extension pins ROUNDS_DIR/hostId at module load — the env pins must
	// not leak into another test's fresh module instance (or another file).
	delete process.env.SEMBLR_ROUNDS_DIR;
	delete process.env.SEMBLR_HOST_ID;
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm25-store-consumers-"));
	dirs.push(dir);
	return dir;
}

/** Write a round file and return its deterministic round-file name. */
function writeRound(roundsDir: string, round: RoundData): string {
	const fileName = createRoundFilePath(round.userPrompt, round.responseSequence, round.toolCalls);
	fs.writeFileSync(path.join(roundsDir, fileName), JSON.stringify(round, null, 2));
	return fileName;
}

// ────────────────────────────────────────────────────────────────────────
// Real-consumer harness (R2.F3a / A-2): boot the REAL extension factory
// against a temp rounds dir (env pinned before the module load — the config
// is captured at import time), capture the registered handlers and tools via
// a fake pi, and drive them the way pi does. Only the embedding boundary is
// mocked (see the vi.mock above); everything else is production wiring.
// ────────────────────────────────────────────────────────────────────────
const CLAIM_HOST_ID = "host-claim";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

interface ExtensionHarness {
	handlers: Map<string, Handler>;
	tools: Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
	ctx: Record<string, unknown>;
}

async function bootExtension(roundsDir: string): Promise<ExtensionHarness> {
	process.env.SEMBLR_ROUNDS_DIR = roundsDir;
	process.env.SEMBLR_HOST_ID = CLAIM_HOST_ID;
	vi.resetModules();
	const mod = (await import("../src/semblr.ts")) as { default: (pi: unknown) => void };
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>();
	mod.default({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) =>
			tools.set(tool.name, tool),
		registerCommand: () => undefined,
	});
	const ctx: Record<string, unknown> = {
		ui: { setStatus: () => undefined, notify: () => undefined },
		modelRegistry: undefined,
		model: { contextWindow: 128_000 },
	};
	// session_start registers the tools and runs the startup backfill — with an
	// empty rounds dir nothing is pending, so the tests below can write their
	// fixtures afterwards knowing the flush/read openers are the only consumers.
	await handlers.get("session_start")?.({ reason: "startup" }, ctx);
	return { handlers, tools, ctx };
}

/** Drive one full agent cycle through the REAL handlers, the way pi does. */
async function driveAgentRound(ext: ExtensionHarness, userPrompt: string, responseText: string): Promise<void> {
	await ext.handlers.get("agent_start")?.({}, ext.ctx);
	await ext.handlers.get("message_end")?.(
		{ message: { role: "user", content: [{ type: "text", text: userPrompt }] } },
		ext.ctx,
	);
	await ext.handlers.get("message_end")?.(
		{ message: { role: "assistant", content: [{ type: "text", text: responseText }] } },
		ext.ctx,
	);
	await ext.handlers.get("agent_end")?.(
		{
			messages: [
				{ role: "user", content: [{ type: "text", text: userPrompt }] },
				{ role: "assistant", content: [{ type: "text", text: responseText }] },
			],
		},
		ext.ctx,
	);
}

function searchToolResult(result: unknown): { content: Array<{ type: string; text: string }> } {
	return result as { content: Array<{ type: string; text: string }> };
}

// ────────────────────────────────────────────────────────────────────────
// claim: bm25-sqlite-SC-3/3/all-named-consumers-serve-from-the-sqlite-store
// claim text: the extension BM25 flush, just rebuild-bm25, and the hybrid-search
//   read path all serve from the SQLite store
// claim: bm25-review-round2-SC-5/issue-159-SC-3/real-consumers-serve-the-sqlite-store
// claim text: the claim tests drive the REAL consumers — the extension's
//   agent_end flush handler chain, just rebuild-bm25, and the search tool's
//   BM25 read — not the store openers directly; only the embedding boundary is
//   mocked (A-2), so a consumer-wiring regression (skipped upsert, wrong
//   opener) fails this suite instead of staying green
// scenario: Scenario: All named consumers serve from the SQLite store
//   Given a rounds directory whose only BM25 artifact is the SQLite store
//   When the extension BM25 flush runs (the real agent_end handler chain)
//   And just rebuild-bm25 runs
//   And a search-tool text-match query runs
//   Then each consumer reads or writes the SQLite store
//   And no consumer reads a JSON index artifact
// ────────────────────────────────────────────────────────────────────────
describe("unit-004: the named BM25 consumers all serve the SQLite store", () => {
	it("the real agent_end flush persists, rebuild-bm25 rebuilds, and the search tool scores — with a poisoned JSON artifact present and never consulted", async () => {
		const roundsDir = tmpDir();
		const ext = await bootExtension(roundsDir);
		const hostId = CLAIM_HOST_ID;

		// (1) The REAL flush consumer: the extension's agent_end handler chain
		// (persistAgentEndRound → upsertRoundInBm25Index → getBm25Store, the
		// write/import opener). No direct store-opener call — a skipped upsert
		// or a wrong opener fails the assertions below (R2.F3).
		await driveAgentRound(
			ext,
			"Why does search_interactions miss get_round_details?",
			"The fix is a BM25 sidecar index.",
		);
		const flushedName = fs.readdirSync(roundsDir).find((file) => file.endsWith(".json"));
		expect(flushedName).toBeDefined();
		const flushed = openBm25Store(roundsDir, { configuredHostId: hostId });
		expect(flushed.score("sidecar").get(flushedName ?? "")).toBeGreaterThan(0);

		// A legacy JSON artifact exists and holds DIFFERENT content than the
		// rounds. If the rebuild or the read path consulted it, the assertions
		// below would surface that content. (The write opener ran before this
		// file appeared — a fresh host's flush has nothing to import.)
		const legacyPath = path.join(roundsDir, `index.bm25.${hostId}.json`);
		fs.writeFileSync(
			legacyPath,
			JSON.stringify({
				version: 1,
				documentCount: 1,
				averageDocumentLength: 3,
				documents: { "poison-round.json": { length: 3, termFrequencies: { poison: 3 } } },
			}),
		);

		// (2) just rebuild-bm25: driven by the round files alone (D-010) — the
		// flushed round's file EXISTS now (agent_end wrote it), so its doc
		// survives the rebuild; the poison row never enters.
		fs.writeFileSync(
			path.join(roundsDir, "rebuilt.json"),
			JSON.stringify({
				userPrompt: "Why does search_interactions miss get_round_details?",
				responseSequence: "The fix is a BM25 sidecar index.",
				turnIndex: 0,
			}),
		);
		await expect(runRebuildBm25({ roundsDir, hostname: hostId })).resolves.toBe(0);
		const afterRebuild = openBm25Store(roundsDir, { configuredHostId: hostId });
		expect(afterRebuild.document(flushedName ?? "")).toBeDefined();
		expect(afterRebuild.document("rebuilt.json")).toBeDefined();
		expect(afterRebuild.document("poison-round.json")).toBeUndefined();

		// (3) The REAL search consumer: the search_interactions tool's text-match
		// path — BM25 scores come from getBm25ReadStore (the read/rebuild opener
		// the context hook and the search tool call), never the JSON.
		const search = ext.tools.get("search_interactions");
		expect(search).toBeDefined();
		const result = searchToolResult(
			await search?.execute("id", { query: "sidecar", mode: "text-match" }, undefined, undefined, ext.ctx),
		);
		expect(result.content[0].text).toContain(flushedName ?? "");
		expect(result.content[0].text).toContain("rebuilt.json");
		expect(result.content[0].text).not.toContain("poison-round.json");

		// The JSON artifact stays on disk (D-b) but is never rewritten or read:
		// its content is byte-identical to what we wrote above.
		const jsonAfter = JSON.parse(fs.readFileSync(legacyPath, "utf-8"));
		expect(Object.keys(jsonAfter.documents)).toEqual(["poison-round.json"]);
		// No other JSON BM25 artifact exists anywhere in the rounds directory.
		const jsonArtifacts = fs
			.readdirSync(roundsDir)
			.filter((file) => /^index(\..*)?\.bm25.*\.json$/.test(file) || file === LEGACY_BM25_FILENAME);
		expect(jsonArtifacts).toEqual([`index.bm25.${hostId}.json`]);
	});

	it("an absent store artifact is rebuilt from the rounds for reading; a corrupt one discards, rebuilds, and scores", async () => {
		const roundsDir = tmpDir();
		const hostId = "host-a";
		fs.writeFileSync(
			path.join(roundsDir, "absent.json"),
			JSON.stringify({
				userPrompt: "a round whose text must appear after the absent-artifact rebuild",
				responseSequence: "response about rebuilds",
				turnIndex: 0,
			}),
		);

		// Absent artifact: the extension's read seam rebuilds from rounds. The
		// artifact itself is created by the open; the content comes from the
		// round file.
		const rebuilt = loadBm25ReadStore(roundsDir, hostId);
		expect(rebuilt.score("rebuild").get("absent.json")).toBeGreaterThan(0);
		expect(rebuilt.document("absent.json")).toBeDefined();
		expect(fs.existsSync(ownBm25SqlitePath(roundsDir, { configuredHostId: hostId }))).toBe(true);

		// Corrupt artifact: discarded under the recovery lock, rebuilt, queries
		// work — through the same production read seam.
		const corruptDir = tmpDir();
		fs.writeFileSync(
			path.join(corruptDir, "corrupt.json"),
			JSON.stringify({ userPrompt: "corrupt artifact probe round text", responseSequence: "r", turnIndex: 0 }),
		);
		fs.writeFileSync(path.join(corruptDir, ownBm25SqliteFilename(hostId)), "not a sqlite database");
		const recovered = loadBm25ReadStore(corruptDir, hostId);
		expect(recovered.score("probe").get("corrupt.json")).toBeGreaterThan(0);
	});
});

describe("unit-005 (R2.F3a): the claim tests drive the real consumers", () => {
	// claim: bm25-review-round2-SC-5/issue-159-SC-3/hybrid-context-hook-injects-the-flushed-round
	// claim text: the hybrid-search injection entry point — the REAL context hook —
	//   retrieves a round the real agent_end flush stored, through the read store
	//   and the per-model hybrid scoring seam
	// scenario: Scenario: The hybrid context hook injects the flushed round
	//   Given a round the real agent_end handler persisted and embedded
	//   When the real context hook runs for a lexically and semantically matching prompt
	//   Then the injected relevance section contains the stored round's filename
	it("the hybrid context hook injects a round the real agent_end flush stored", async () => {
		const roundsDir = tmpDir();
		const ext = await bootExtension(roundsDir);
		const flushedPrompt =
			"how should the zephyrquartz reconciliation ledger handle midnight rollovers, timezone drift, and clock skew across distributed replicas and offline branches";
		await driveAgentRound(ext, flushedPrompt, "the zephyrquartz ledger answer ships in the next release");
		const flushedName = fs.readdirSync(roundsDir).find((file) => file.endsWith(".json"));
		if (!flushedName) throw new Error("the real flush did not persist a round file");

		// The REAL hybrid injection entry point: the context hook. The prompt is
		// long enough to clear the short-prompt/relevance drops and lexically
		// matches the stored round; the mocked embedding keeps the semantic
		// channel aligned, so only a broken consumer wiring loses the round.
		const out = (await ext.handlers.get("context")?.(
			{
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "another long question about the zephyrquartz reconciliation ledger, its midnight rollover behavior, and the timezone drift problems we keep seeing in production deployments",
							},
						],
					},
				],
			},
			ext.ctx,
		)) as { messages: unknown[] } | undefined;
		expect(out?.messages).toBeDefined();
		const relevanceMessage = out?.messages.find((message) =>
			JSON.stringify(message).includes("--- RELEVANCE LIST (all sessions, by hybrid relevance) ---"),
		);
		expect(relevanceMessage).toBeDefined();
		expect(JSON.stringify(relevanceMessage)).toContain(flushedName);
	});

	// claim: bm25-review-round2-SC-5/issue-159-EXT-1/corrupt-flush-rebuilds-historical-rounds-through-the-real-agent-end
	// claim text: a write/flush through the REAL agent_end handler against a corrupt
	//   BM25 SQLite artifact recovers the historical round documents from the round
	//   files before the incremental upsert — the new round still lands
	// scenario: Scenario: Corrupt artifact is rebuilt through the real flush
	//   Given a host whose BM25 SQLite artifact is corrupt and a historical round file
	//   When the extension flush runs (the real agent_end handler chain)
	//   Then the index is rebuilt from the round files
	//   And the historical round document is present
	//   And the new round's upsert scores
	it("a corrupt artifact plus a historical round: the real agent_end flush rebuilds the historical documents before the upsert", async () => {
		const roundsDir = tmpDir();
		const ext = await bootExtension(roundsDir);
		const hostId = CLAIM_HOST_ID;

		// Fixtures land AFTER session_start (which saw an empty dir), so the
		// flush opener — not the startup backfill — is the BM25 writer here.
		fs.writeFileSync(
			path.join(roundsDir, "hist.json"),
			JSON.stringify({
				userPrompt: "historical registry lookup failing round",
				responseSequence: "check the tool registry",
				turnIndex: 0,
			}),
		);
		fs.writeFileSync(path.join(roundsDir, ownBm25SqliteFilename(hostId)), "not a sqlite database");

		await driveAgentRound(ext, "the new round about zephyrquartz ledgers", "a fresh response body");

		const store = openBm25Store(roundsDir, { configuredHostId: hostId });
		const newName = fs.readdirSync(roundsDir).find((file) => file.endsWith(".json") && file !== "hist.json");
		expect(newName).toBeDefined();
		expect(store.document("hist.json")).toBeDefined();
		expect(store.document(newName ?? "")).toBeDefined();
		expect(store.score("registry").get("hist.json")).toBeGreaterThan(0);
	});

	// claim: bm25-sqlite-EXT-1/E5a/rebuilds-the-store-from-the-round-files
	// claim text: an absent or corrupt BM25 artifact is rebuilt from rounds through the REAL search consumer and produces a working keyword index
	// scenario: Scenario: Absent or corrupt artifact is rebuilt through real search
	//   Given round files whose text is known and no valid BM25 SQLite artifact
	//   When a search-tool text-match query runs through the real extension consumer
	//   Then the index is rebuilt from the round files
	//   And the query returns the rounds the known text predicts
	//   And the same recovery succeeds when the artifact is corrupt
	it("absent and corrupt artifacts are rebuilt from rounds through the real search tool", async () => {
		const absentDir = tmpDir();
		const absentExt = await bootExtension(absentDir);
		fs.writeFileSync(
			path.join(absentDir, "absent.json"),
			JSON.stringify({
				userPrompt: "the absent artifact probe round text for rebuild",
				responseSequence: "response about rebuilds",
				turnIndex: 0,
			}),
		);
		const absentResult = searchToolResult(
			await absentExt.tools
				.get("search_interactions")
				?.execute(
					"id",
					{ query: "absent artifact probe", mode: "text-match" },
					undefined,
					undefined,
					absentExt.ctx,
				),
		);
		expect(absentResult.content[0].text).toContain("absent.json");

		const corruptDir = tmpDir();
		const corruptExt = await bootExtension(corruptDir);
		fs.writeFileSync(
			path.join(corruptDir, "corrupt.json"),
			JSON.stringify({
				userPrompt: "corrupt artifact probe round text",
				responseSequence: "r",
				turnIndex: 0,
			}),
		);
		fs.writeFileSync(path.join(corruptDir, ownBm25SqliteFilename(CLAIM_HOST_ID)), "not a sqlite database");
		const corruptResult = searchToolResult(
			await corruptExt.tools
				.get("search_interactions")
				?.execute(
					"id",
					{ query: "corrupt artifact probe", mode: "text-match" },
					undefined,
					undefined,
					corruptExt.ctx,
				),
		);
		expect(corruptResult.content[0].text).toContain("corrupt.json");
	});
});

// ────────────────────────────────────────────────────────────────────────
// claim: bm25-sqlite-BR-1/BVR-1/per-model-query-behavior-is-preserved-when-bm25-scores-come-from-the-sqlite-store
// claim text: per-model query behavior on the hybrid query surface is preserved
//   when BM25 scores come from the SQLite store (Story A extension 2.b semantics)
// scenario: Scenario Outline: Mixed-model corpora keep per-model query behavior
//   Given a corpus whose index rows span <models> embedding models
//   When a hybrid query runs through the SQLite-backed store
//   Then the per-model query behavior is identical to the pre-change behavior
//     Examples: one model | two mixed models
// ────────────────────────────────────────────────────────────────────────
describe("unit-004: per-model query behavior is preserved on store-served BM25 scores", () => {
	// Both fixtures drive through scoreInjectionRounds — the injection seam that
	// carries the per-model query behavior (decision 032 / Story A extension 2.b)
	// — so the store-served BM25 scores are exercised exactly as production
	// serves them, and a collapse of the per-model query vectors to one vector
	// cross-scores the rows and fails these tests.
	const createCache = (): InjectionQueryCache => ({
		lastContextUserPrompt: null,
		lastContextVec: [],
		lastContextForeignVecs: new Map(),
		promptVec: null,
		promptVecHash: null,
	});

	it("one model: store BM25 scores blend identically into the single-vector hybrid surface", async () => {
		const roundsDir = tmpDir();
		const store = openBm25Store(roundsDir, { configuredHostId: "single-host" });
		store.upsert("alpha.json", "alpha round talks about lichen");
		store.upsert("beta.json", "beta round is about basalt columns");

		const bm25Scores = store.score("lichen");
		// The collector keys the lexical channel on the stored round path
		// (`rounds/alpha.json`) — the store keys bare file names; the rekey
		// mirrors production's read surface exactly.
		const keyed = new Map([...bm25Scores].map(([file, score]) => [`rounds/${file}`, score]));
		const index = [
			{ filePath: "rounds/alpha.json:prompt", model: "model-a", vector: [0, 1], embeddingInputHash: "h1" },
			{ filePath: "rounds/beta.json:prompt", model: "model-a", vector: [1, 0], embeddingInputHash: "h2" },
		] satisfies import("../lib/index-storage.ts").IndexEntry[];

		const params = {
			userPrompt: "which round carries the lexical hit",
			envPreamble: "",
			index,
			configuredModel: "model-a",
			embedQuery: async () => [1, 0],
			readRound: (): RoundData | null => ({
				userPrompt: "placeholder",
				responseSequence: "placeholder",
				turnIndex: 0,
			}),
			bm25Scores: keyed,
			semanticWeight: 0.1,
		};
		const withBm25 = await scoreInjectionRounds(createCache(), params);
		const withoutBm25 = await scoreInjectionRounds(createCache(), { ...params, bm25Scores: undefined });

		// The lexical hit (alpha, not the perfect-cosine beta) surfaces with the
		// store-served scores (blend weight pinned low so the lexical evidence
		// decisively reorders — the #164 hybrid fixture anchor); the no-BM25
		// baseline ranks beta first.
		expect(withBm25[0].fileName).toBe("rounds/alpha.json");
		expect(withoutBm25[0].fileName).toBe("rounds/beta.json");
		expect(withBm25[0].bm25Score).toBe(bm25Scores.get("alpha.json") ?? undefined);
	});

	it("two mixed models: each model's rows score against its own vector; store BM25 scores ride every row", async () => {
		const roundsDir = tmpDir();
		const store = openBm25Store(roundsDir, { configuredHostId: "mixed-host" });
		store.upsert("own.json", "own round about lichen");
		store.upsert("foreign.json", "foreign round about lichen too");

		const bm25Scores = store.score("lichen");
		const keyed = new Map([...bm25Scores].map(([file, score]) => [`rounds/${file}`, score]));
		const index = [
			{ filePath: "rounds/own.json:prompt", model: "m", vector: [1, 0, 0], embeddingInputHash: "h1" },
			{ filePath: "rounds/foreign.json:prompt", model: "model-b", vector: [0, 1, 0], embeddingInputHash: "h2" },
		] satisfies import("../lib/index-storage.ts").IndexEntry[];

		const scored = await scoreInjectionRounds(createCache(), {
			userPrompt: "which model's space scores which round",
			envPreamble: "",
			index,
			configuredModel: "m",
			embedQuery: async (_input, model) => (model === "model-b" ? [0, 1, 0] : [1, 0, 0]),
			readRound: (): RoundData | null => ({
				userPrompt: "placeholder",
				responseSequence: "placeholder",
				turnIndex: 0,
			}),
			bm25Scores: keyed,
			semanticWeight: 0.7,
		});
		const byFile = new Map(scored.map((entry) => [entry.fileName, entry]));

		// Cross-space scoring never happens: each row scores 1.0 against its own
		// model's query vector (a single collapsed vector would cross-score one
		// of them).
		expect(byFile.get("rounds/own.json")?.semanticScore).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/foreign.json")?.semanticScore).toBeCloseTo(1.0, 5);
		// The store-served BM25 score rides every row (lexical channel preserved).
		expect(byFile.get("rounds/own.json")?.bm25Score).toBe(bm25Scores.get("own.json"));
		expect(byFile.get("rounds/foreign.json")?.bm25Score).toBe(bm25Scores.get("foreign.json"));
	});

	it("the injection seam keeps one query vector per model with store BM25 scores passed through", async () => {
		const roundsDir = tmpDir();
		fs.mkdirSync(path.join(roundsDir, "rounds"), { recursive: true });
		const store = openBm25Store(roundsDir, { configuredHostId: "inject-host" });
		// Store keys are the round-file names; production rows carry the
		// `rounds/`-prefixed path, so the read surface keys on `rounds/x.json`.
		store.upsert("own.json", "own round about lichen");
		store.upsert("foreign.json", "foreign round about lichen too");
		const rawScores = store.score("lichen");
		const keyedScores = new Map([...rawScores].map(([file, score]) => [`rounds/${file}`, score]));

		fs.writeFileSync(
			path.join(roundsDir, "rounds", "own.json"),
			JSON.stringify({ userPrompt: "own round about lichen", responseSequence: "r", turnIndex: 0 }),
		);
		fs.writeFileSync(
			path.join(roundsDir, "rounds", "foreign.json"),
			JSON.stringify({ userPrompt: "foreign round about lichen too", responseSequence: "r", turnIndex: 1 }),
		);
		appendIndexRowsToSqlite(roundsDir, [{ filePath: "rounds/own.json:prompt", vector: [1, 0, 0], model: "m" }], {
			configuredHostId: "inject-host",
		});
		appendIndexRowsToSqlite(
			roundsDir,
			[{ filePath: "rounds/foreign.json:prompt", vector: [0, 1, 0], model: "model-b" }],
			{ configuredHostId: "inject-host" },
		);

		const cache: InjectionQueryCache = {
			lastContextUserPrompt: null,
			lastContextVec: [],
			lastContextForeignVecs: new Map(),
			promptVec: null,
			promptVecHash: null,
		};
		const embedCalls: string[] = [];
		const scored = await scoreInjectionRounds(cache, {
			userPrompt: "which rounds does the injection retrieve",
			envPreamble: "",
			indexModels: ["m", "model-b"],
			configuredModel: "m",
			embedQuery: async (_input, model) => {
				embedCalls.push(model);
				return model === "model-b" ? [0, 1, 0] : [1, 0, 0];
			},
			readRound: (filePath) => {
				try {
					return JSON.parse(fs.readFileSync(path.join(roundsDir, filePath), "utf-8"));
				} catch {
					return null;
				}
			},
			bm25Scores: keyedScores,
			semanticWeight: 0.7,
			retrieval: { roundsLimit: 3, roundsDir },
		});

		expect([...embedCalls].sort()).toEqual(["m", "model-b"]);
		const byFile = new Map(scored.map((entry) => [entry.fileName, entry]));
		expect(byFile.get("rounds/own.json")?.semanticScore).toBeCloseTo(1.0, 5);
		expect(byFile.get("rounds/foreign.json")?.semanticScore).toBeCloseTo(1.0, 5);
		// Store-served BM25 scores ride the injected rows.
		expect(byFile.get("rounds/own.json")?.bm25Score).toBe(rawScores.get("own.json"));
	});
});

// ────────────────────────────────────────────────────────────────────────
// claim: bm25-sqlite-BR-1/BVR-1/the-eval-hybrid-surface-scores-per-model-through-the-store
// claim text: per-model query behavior on the hybrid query surface is preserved
//   when BM25 scores come from the SQLite store — the golden-eval hybrid and
//   text-match modes rank through store scores, never the legacy JSON
// ────────────────────────────────────────────────────────────────────────
describe("unit-004: eval hybrid/text-match modes rank through store scores", () => {
	it("hybrid and text-match run on a store-only corpus with a poisoned legacy JSON left unread", async () => {
		const root = tmpDir();
		const corpusDir = path.join(root, "snapshot");
		const roundsDir = path.join(corpusDir, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(path.join(corpusDir, "chain-read-stats.json"), JSON.stringify({ version: 1 }));

		const olderRound = {
			userPrompt:
				"older round with perfectly aligned embedding vocabulary but disjoint lexical content kitchen appliances gardening pottery fishing chess architecture nebulae trombone marimba clockwork pelican velveteen zucchini harvest lantern brisket",
			responseSequence: "older",
			turnIndex: 0,
			userTimestamp: 10,
			promptEmbedding: [1, 0],
		} satisfies RoundData;
		const lexicalRound = {
			userPrompt:
				"qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock wubbajab plympton qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock wubbajab plympton",
			responseSequence: "older qzrkblzpq",
			turnIndex: 1,
			userTimestamp: 20,
			promptEmbedding: [0.2, 0.98],
		} satisfies RoundData;
		const queryRound = {
			userPrompt:
				"qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock wubbajab plympton qzrkblzpq snicketwarp plebbling frabjoost zibblezoo mingwhop drozzlewick fizzlebang thrummock",
			responseSequence: "query",
			turnIndex: 2,
			userTimestamp: 30,
			promptEmbedding: [1, 0],
		} satisfies RoundData;

		const olderFile = writeRound(roundsDir, olderRound);
		const lexicalFile = writeRound(roundsDir, lexicalRound);
		const queryFile = writeRound(roundsDir, queryRound);
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ filePath: `${olderFile}:prompt`, vector: [1, 0] },
				{ filePath: `${lexicalFile}:prompt`, vector: [0.2, 0.98] },
				{ filePath: `${queryFile}:prompt`, vector: [1, 0] },
			],
			{ hostname: "host-eval" },
		);

		// SC-3 store-only corpus: no bm25Store seam injection — the eval's default
		// read path must load/rebuild the SQLite store itself and never read a
		// JSON artifact (the poisoned legacy JSON below stays unread).
		const poisonJson = path.join(roundsDir, LEGACY_BM25_FILENAME);
		fs.writeFileSync(
			poisonJson,
			JSON.stringify({
				version: 1,
				documentCount: 1,
				averageDocumentLength: 3,
				documents: { "poison-round.json": { length: 3, termFrequencies: { poison: 3 } } },
			}),
		);
		const store = openBm25Store(roundsDir, { configuredHostId: "host-eval" });
		for (const [fileName, round] of [
			[olderFile, olderRound],
			[lexicalFile, lexicalRound],
			[queryFile, queryRound],
		] as const) {
			store.upsert(fileName, `${round.userPrompt} ${round.responseSequence}`);
		}

		const goldenFile = path.join(root, "golden.json");
		// Blend weight pinned low so the fixture's lexical evidence decisively
		// reorders candidates (same anchor as the #164 hybrid fixture).
		const evalConfig = { ...loadSemblrConfig(), hybridSemanticWeight: 0.1 };
		const runMode = async (mode: string, outName: string) => {
			fs.writeFileSync(
				goldenFile,
				JSON.stringify({
					kind: "golden-labels",
					version: 1,
					source_pool: "/tmp/pool.json",
					queries: [
						{ query: queryFile, prompt: queryRound.userPrompt, difficulty: "hard", mode, labels: [lexicalFile] },
					],
				}),
			);
			const outFile = path.join(root, "out", outName);
			await expect(
				runEvalRetrieval({
					args: ["--corpus", corpusDir, "--out", outFile, "--golden", goldenFile],
					outFile,
					config: evalConfig,
					gitRev: "test-rev",
					hostname: "host-eval",
				}),
			).resolves.toBe(0);
			return JSON.parse(fs.readFileSync(outFile, "utf-8"));
		};

		const hybrid = await runMode("hybrid", "hybrid.json");
		expect(hybrid.by_mode.hybrid.hit_at_5).toBe(1);
		expect(hybrid.by_mode.hybrid.per_query[0].top5[0].file).toBe(lexicalFile);

		const textMatch = await runMode("text-match", "text.json");
		const top5 = textMatch.by_mode["text-match"].per_query[0].top5;
		expect(top5.map((entry: { file: string }) => entry.file)).toEqual([lexicalFile]);
		expect(top5[0].score).toBeGreaterThan(0);
	});
});
