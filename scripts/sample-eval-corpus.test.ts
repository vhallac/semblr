import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openBm25Store, ownBm25SqlitePath } from "../lib/bm25-store.ts";
import { indexRoundFileFromPath } from "../lib/index-io.ts";
import { loadIndexSqliteMerged } from "../lib/index-sqlite-query.ts";
import { appendIndexRowsToSqlite } from "../lib/index-sqlite-write.ts";
import type { RoundData } from "../lib/round-data.ts";
import { loadToolIndex } from "../lib/search-tools.ts";
import {
	exportSampledSnapshot,
	inspectChainIntegrity,
	isMainModule,
	resolveCompleteChainClosure,
	selectChains,
} from "./sample-eval-corpus.ts";

const tempDirs: string[] = [];

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sample-eval-corpus-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeRound(roundsDir: string, fileName: string, round: Partial<RoundData>): void {
	fs.writeFileSync(path.join(roundsDir, fileName), JSON.stringify(round, null, 2));
}

function chainRound(roundsDir: string, fileName: string, parentId: string | null): string {
	writeRound(roundsDir, fileName, {
		userPrompt: fileName,
		responseSequence: `${fileName} response`,
		turnIndex: 0,
		parentId,
	});
	return fileName;
}

describe("sample-eval-corpus chain integrity", () => {
	// claim: golden-165-SC-3/3/realistic-defects-versus-broken-closure
	// claim text: malformed, missing-parent and cyclic round data are excluded with explicit reasons before chain selection
	// scenario: SC-3 Realistic defects versus broken closure — structurally incomplete chains report their exclusion reason
	it("reports unreadable, missing-parent and cyclic rounds with reasons", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);

		writeRound(roundsDir, "readable.json", {
			userPrompt: "readable prompt",
			responseSequence: "readable response",
			turnIndex: 0,
			parentId: null,
		});
		writeRound(roundsDir, "unreadable.json", { userPrompt: "unreadable", turnIndex: 0 });
		fs.writeFileSync(path.join(roundsDir, "unreadable.json"), "{not-json");
		chainRound(roundsDir, "missing-parent.json", "absent.json");
		chainRound(roundsDir, "cycle-a.json", "cycle-b.json");
		chainRound(roundsDir, "cycle-b.json", "cycle-a.json");

		const report = inspectChainIntegrity(roundsDir);

		expect(report.exclusions).toEqual(
			expect.arrayContaining([
				{
					roundId: "cycle-a.json",
					reason: "cycle",
					detail: "round is part of a parent cycle: cycle-a.json -> cycle-b.json -> cycle-a.json",
				},
				{
					roundId: "cycle-b.json",
					reason: "cycle",
					detail: "round is part of a parent cycle: cycle-b.json -> cycle-a.json -> cycle-b.json",
				},
				{
					roundId: "missing-parent.json",
					reason: "missing-parent",
					detail: "parentId absent.json does not resolve to a round file",
				},
				{
					roundId: "unreadable.json",
					reason: "unreadable-round",
					detail: "round JSON could not be parsed",
				},
			]),
		);
		expect(report.exclusions.some((exclusion) => exclusion.roundId === "readable.json")).toBe(false);
	});

	it("keeps module-entry detection behind the future CLI", () => {
		expect(isMainModule("file:///tmp/sample-eval-corpus.ts", "/tmp/sample-eval-corpus.ts")).toBe(true);
		expect(isMainModule("file:///tmp/sample-eval-corpus.ts", "/tmp/other.ts")).toBe(false);
		expect(isMainModule("file:///tmp/sample-eval-corpus.ts", undefined)).toBe(false);
	});
});

describe("sample-eval-corpus seeded chain selection", () => {
	// claim: golden-165-SC-2/2/five-hundred-distinct-chains-rather-than-rounds
	// claim text: seeded selection takes distinct complete chains rather than rounds and counts overlapping seeds once
	// scenario: SC-2 Five hundred distinct chains rather than rounds — two seeds in one complete chain count once
	it("counts two seeds from the same complete chain once and retains the full round closure", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);
		chainRound(roundsDir, "chain-root.json", null);
		chainRound(roundsDir, "chain-child.json", "chain-root.json");
		chainRound(roundsDir, "chain-terminal.json", "chain-child.json");

		const report = selectChains(roundsDir, { seed: 1, targetChains: 2 });

		expect(report.insufficient).toBe(true);
		expect(report.selectedChainCount).toBe(1);
		expect(report.selectedRoundCount).toBe(3);
		expect(report.selectedChains).toHaveLength(1);
		expect(report.selectedChains[0]?.chainIds).toEqual([
			"chain-root.json",
			"chain-child.json",
			"chain-terminal.json",
		]);
		expect(report.selectedChains[0]?.seedId).toBe("chain-terminal.json");
	});

	// claim: golden-165-SC-2/2/five-hundred-distinct-chains-rather-than-rounds
	// claim text: an honest selection report distinguishes 500 complete chains from their uncapped round count
	// scenario: SC-2 Five hundred distinct chains rather than rounds — 500 eligible multi-round chains produce 500 chains
	it("reports 500 distinct complete chains without capping their total round count", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);
		for (let chainIndex = 0; chainIndex < 500; chainIndex++) {
			const chainId = String(chainIndex).padStart(3, "0");
			chainRound(roundsDir, `chain-${chainId}-root.json`, null);
			chainRound(roundsDir, `chain-${chainId}-terminal.json`, `chain-${chainId}-root.json`);
		}

		const report = selectChains(roundsDir, { seed: 7, targetChains: 500 });

		expect(report.insufficient).toBe(false);
		expect(report.selectedChains).toHaveLength(500);
		expect(report.selectedRoundCount).toBe(1000);
		expect(new Set(report.selectedChains.map((chain) => chain.rootId))).toHaveLength(500);
	});

	// claim: golden-165-SC-2/2/five-hundred-distinct-chains-rather-than-rounds
	// claim text: fewer eligible chains than requested are reported as insufficient rather than padded
	// scenario: SC-2 Five hundred distinct chains rather than rounds — report an eligible-chain shortfall honestly
	it("reports an eligible-chain shortfall without pretending the target was met", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);
		chainRound(roundsDir, "only-chain-root.json", null);
		chainRound(roundsDir, "only-chain-terminal.json", "only-chain-root.json");

		const report = selectChains(roundsDir, { seed: 3, targetChains: 500 });

		expect(report.insufficient).toBe(true);
		expect(report.targetChains).toBe(500);
		expect(report.selectedChainCount).toBe(1);
		expect(report.selectedChains).toHaveLength(1);
		expect(report.selectedRoundCount).toBe(2);
	});
});

describe("sample-eval-corpus complete chain closure", () => {
	// claim: golden-165-SC-1/1/complete-deterministic-chain-closure
	// claim text: lexical minimum child choice is deterministic and includes the terminal round's complete ancestor chain
	// scenario: SC-1 Complete deterministic chain closure — choose the lexically smallest child and retain every ancestor
	it("selects the lexical child and includes the terminal round's complete ancestor closure", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);

		writeRound(roundsDir, "z-ancestor.json", {
			userPrompt: "z ancestor",
			responseSequence: "older context",
			turnIndex: 0,
			parentId: null,
		});
		chainRound(roundsDir, "a-parent.json", "z-ancestor.json");
		chainRound(roundsDir, "b-parent.json", "a-parent.json");
		chainRound(roundsDir, "terminal-child.json", "b-parent.json");

		const first = resolveCompleteChainClosure("z-ancestor.json", roundsDir);
		const second = resolveCompleteChainClosure("z-ancestor.json", roundsDir);

		expect(first).toEqual(second);
		expect(first.chainIds).toEqual(["z-ancestor.json", "a-parent.json", "b-parent.json", "terminal-child.json"]);
		expect(first.terminalId).toBe("terminal-child.json");
	});

	// claim: golden-165-SC-12/12/defect-tag-taxonomy-and-thresholds
	// claim text: readable defective rounds are tagged with the implementation taxonomy (short-prompt <=10 chars, noisy >100-char response, empty-response, interrupted) and empty-response takes precedence over interrupted
	// scenario: SC-12 defect-tag taxonomy — thresholds and precedence are pinned by this test
	it("retains readable short, noisy, empty and interrupted rounds with distinct tags", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);

		writeRound(roundsDir, "root.json", {
			userPrompt: "a reasonably sized original prompt for context",
			responseSequence: "a verbose response that contains substantially more detail than the prompt".repeat(2),
			turnIndex: 0,
			parentId: null,
		});
		writeRound(roundsDir, "short.json", {
			userPrompt: "yes",
			responseSequence: "normal readable response",
			turnIndex: 0,
			parentId: "root.json",
		});
		writeRound(roundsDir, "noisy.json", {
			userPrompt: "a reasonably sized unrelated prompt",
			responseSequence: `unrelated noise ${"content ".repeat(20)}`,
			turnIndex: 0,
			parentId: "short.json",
		});
		writeRound(roundsDir, "empty.json", {
			userPrompt: "continue",
			responseSequence: "",
			turnIndex: 0,
			parentId: "noisy.json",
		});
		writeRound(roundsDir, "interrupted.json", {
			userPrompt: "finish",
			responseSequence: "partial readable response",
			turnIndex: 0,
			parentId: "empty.json",
			needsFollowup: true,
		});

		const report = resolveCompleteChainClosure("root.json", roundsDir);

		expect(report.chainIds).toEqual(["root.json", "short.json", "noisy.json", "empty.json", "interrupted.json"]);
		expect(report.retainedRounds).toEqual([
			{ fileName: "root.json", tags: ["noisy"] },
			{ fileName: "short.json", tags: ["short-prompt"] },
			{ fileName: "noisy.json", tags: ["noisy"] },
			{ fileName: "empty.json", tags: ["short-prompt", "empty-response"] },
			{ fileName: "interrupted.json", tags: ["short-prompt", "interrupted"] },
		]);
	});

	// claim: golden-165-SC-3/3/realistic-defects-versus-broken-closure
	// claim text: structurally incomplete chains are excluded before retained readable conversational defects are selected
	// scenario: SC-3 Realistic defects versus broken closure — closure resolution refuses integrity-broken source data
	it("refuses closure resolution when any source round has an integrity failure", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir);
		chainRound(roundsDir, "valid.json", null);
		chainRound(roundsDir, "broken.json", "absent.json");

		expect(() => resolveCompleteChainClosure("valid.json", roundsDir)).toThrow(
			"cannot resolve chain closure while integrity failures exist: broken.json (missing-parent)",
		);
	});
});

describe("sample-eval-corpus slim snapshot export", () => {
	function writeSnapshotSource(root: string): { roundsDir: string; indexPath: string } {
		const roundsDir = path.join(root, "source", "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });

		// Selected chain: root -> child -> terminal, with tool calls.
		writeRound(roundsDir, "chain-root.json", {
			userPrompt: "investigate the deployment pipeline regression",
			responseSequence: "the deployment pipeline regression came from a stale runner image",
			turnIndex: 0,
			parentId: null,
			toolCalls: [
				{ index: 0, name: "bash", arguments: '{"command":"kubectl get pods"}', result_summary: "3 pods listed" },
			],
		});
		writeRound(roundsDir, "chain-child.json", {
			userPrompt: "continue the investigation",
			responseSequence: "the stale runner image predates the registry mirror change",
			turnIndex: 0,
			parentId: "chain-root.json",
		});
		writeRound(roundsDir, "chain-terminal.json", {
			userPrompt: "fix it",
			responseSequence: "bumping the runner image tag resolved the deployment pipeline regression",
			turnIndex: 0,
			parentId: "chain-child.json",
		});

		// A second, disjoint eligible chain so the selection is not trivial.
		writeRound(roundsDir, "other-root.json", {
			userPrompt: "a separate long chain about database migrations",
			responseSequence: "database migrations ran inside a single transaction",
			turnIndex: 0,
			parentId: null,
		});
		writeRound(roundsDir, "other-terminal.json", {
			userPrompt: "wrap up the migration work",
			responseSequence: "the migration transaction committed cleanly",
			turnIndex: 0,
			parentId: "other-root.json",
		});

		// Unselected rounds (one foreign-shard-indexed, one own-shard-indexed).
		// They form a third eligible chain the seeded selection simply does not
		// reach within the target; selection itself stays untouched by this unit.
		writeRound(roundsDir, "unselected-a-root.json", {
			userPrompt: "a separate orphan family root for unselected rounds",
			responseSequence: "the orphan family root has children that are not selected",
			turnIndex: 0,
			parentId: null,
		});
		writeRound(roundsDir, "unselected-a.json", {
			userPrompt: "unrelated deployment churn on the frontend",
			responseSequence: "the frontend deployment churn was cosmetic",
			turnIndex: 0,
			parentId: "unselected-a-root.json",
		});
		writeRound(roundsDir, "unselected-b-root.json", {
			userPrompt: "a second orphan family root for unselected rounds",
			responseSequence: "this family is also never selected by the seed",
			turnIndex: 0,
			parentId: null,
		});
		writeRound(roundsDir, "unselected-b.json", {
			userPrompt: "another unrelated query",
			responseSequence: "another unrelated response",
			turnIndex: 0,
			parentId: "unselected-b-root.json",
			toolCalls: [{ index: 0, name: "read", arguments: '{"path":"secrets.env"}', result_summary: "file read" }],
		});

		// Issue #158 unit-017: the source store is SQLite artifacts, not CSV shards.
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ vector: [0.1, 0.2], filePath: "chain-root.json:prompt" },
				{ vector: [0.3, 0.4], filePath: "chain-root.json:response" },
				{ vector: [0.5, 0.6], filePath: "chain-child.json:response" },
				{ vector: [0.7, 0.8], filePath: "unselected-b.json:prompt" },
				{ vector: [0.9, 0.1], filePath: "unselected-b.json:response" },
			],
			{ hostname: "snapshot-host" },
		);
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ vector: [0.1, 0.2], filePath: "chain-terminal.json:prompt" },
				{ vector: [0.2, 0.3], filePath: "unselected-a.json:prompt" },
				{ vector: [0.4, 0.5], filePath: "other-root.json:prompt" },
				{ vector: [0.6, 0.7], filePath: "unselected-a-root.json:prompt" },
				{ vector: [0.8, 0.9], filePath: "unselected-b.json:response" },
			],
			{ hostname: "foreign-host" },
		);
		fs.writeFileSync(path.join(roundsDir, "index-tools.snapshot-host.fulltext.csv"), "");
		return { roundsDir, indexPath: path.join(roundsDir, "index.snapshot-host.sqlite") };
	}

	// claim: golden-165-SC-4/4/slim-subset-artifacts
	// claim text: an exported snapshot exposes only selected rounds through every retrieval channel while source artifacts stay byte-identical
	// scenario: SC-4 Slim subset artifacts — unselected indexed rounds appear in no exported retrieval channel
	it("exports only selected rounds across all retrieval channels and leaves sources byte-identical", () => {
		const root = tmpDir();
		const { roundsDir } = writeSnapshotSource(root);
		const sourceHashes = new Map(
			fs
				.readdirSync(roundsDir)
				.filter((fileName) => fileName.startsWith("index"))
				.sort()
				.map((fileName) => [fileName, fs.readFileSync(path.join(roundsDir, fileName), "utf-8")]),
		);

		// Seed 5 walks other-terminal, unselected-b-root, unselected-a-root, …;
		// targetChains 2 selects {other-root chain (2 rounds), unselected-b-root
		// chain (2 rounds)}. The fixture deliberately keeps the chain-* family
		// and the unselected-a family unselected so the channel assertions prove
		// unselected INDEXED rounds stay out of every channel.
		const outDir = path.join(root, "snapshot-out");
		const report = exportSampledSnapshot(roundsDir, { seed: 5, targetChains: 2, outDir, hostId: "snapshot-host" });

		const snapshotRoundsDir = path.join(outDir, "rounds");
		const exportedRoundFilesList = fs
			.readdirSync(snapshotRoundsDir)
			.filter((fileName) => fileName.endsWith(".json") && !fileName.startsWith("index."))
			.sort();
		expect(exportedRoundFilesList).toEqual([
			"other-root.json",
			"other-terminal.json",
			"unselected-b-root.json",
			"unselected-b.json",
		]);
		expect(report.selectedChainCount).toBe(2);
		expect(report.selectedRoundCount).toBe(4);
		expect(report.insufficient).toBe(false);

		// Channel 1: the merged SQLite artifact set of the snapshot, read back
		// through the store's own merged-read surface.
		const exportedEntries = loadIndexSqliteMerged(snapshotRoundsDir, {
			warn: () => {},
		});
		const exportedRoundFiles = new Set(exportedEntries.map((entry) => indexRoundFileFromPath(entry.filePath)));
		// Only selected rounds may appear in the merged artifact set of the snapshot.
		// The indexed unselected-a family (foreign shard) and the unselected
		// chain-* family must be absent even though rows for them exist in the
		// source shards. unselected-b.json is selected (own-shard row) and
		// unselected-b-root.json has no rows.
		expect([...exportedRoundFiles].sort()).toEqual(["other-root.json", "unselected-b.json"]);
		expect(exportedRoundFiles.has("unselected-a.json")).toBe(false);
		expect(exportedRoundFiles.has("unselected-a-root.json")).toBe(false);
		expect(exportedRoundFiles.has("chain-terminal.json")).toBe(false);
		expect(exportedRoundFiles.has("chain-root.json")).toBe(false);

		// Channel 2: BM25 documents of the snapshot — every selected round,
		// served by the snapshot's own SQLite artifact.
		const bm25Artifact = ownBm25SqlitePath(snapshotRoundsDir, { configuredHostId: "snapshot-host" });
		expect(fs.existsSync(bm25Artifact)).toBe(true);
		expect(fs.existsSync(path.join(snapshotRoundsDir, "index.bm25.snapshot-host.json"))).toBe(false);
		const bm25 = openBm25Store(snapshotRoundsDir, { configuredHostId: "snapshot-host" });
		expect(bm25.documentCount).toBe(4);
		const selectedRoundFiles = [
			"other-root.json",
			"other-terminal.json",
			"unselected-b-root.json",
			"unselected-b.json",
		];
		expect(selectedRoundFiles.map((fileName) => bm25.document(fileName)?.fileName)).toEqual(selectedRoundFiles);
		expect([...bm25.score("migration").keys()].sort()).toEqual(["other-root.json", "other-terminal.json"]);

		// Channel 3: tool-fulltext rows of the snapshot — selected rounds only.
		// unselected-b.json is selected via its root closure and carries a tool
		// call; chain-root.json is unselected and must contribute nothing.
		const toolRows = loadToolIndex(path.join(snapshotRoundsDir, "index-tools.snapshot-host.fulltext.csv"), fs);
		expect(toolRows.map((row) => row.hash)).toEqual(["unselected-b.json"]);

		// Snapshot identity record exists and names the selection.
		const identity = JSON.parse(fs.readFileSync(path.join(outDir, "corpus-identity.json"), "utf-8")) as {
			seed: number;
			targetChains: number;
			selectedChainIds: string[];
			corpusHash: string;
			selectedRoundCount: number;
		};
		expect(identity.seed).toBe(5);
		expect(identity.targetChains).toBe(2);
		expect(identity.selectedChainIds).toEqual(["other-root.json", "unselected-b-root.json"]);
		expect(identity.selectedRoundCount).toBe(4);
		expect(identity.corpusHash).toMatch(/^[0-9a-f]{64}$/);

		// Source artifacts (live and foreign shards) stay byte-identical.
		for (const [fileName, content] of sourceHashes) {
			expect(fs.readFileSync(path.join(roundsDir, fileName), "utf-8")).toBe(content);
		}
	});

	// claim: bm25-review-round3-SC-4/PR177:R3.F4/exports-bm25-through-sqlite-without-legacy-json
	// claim text: an exported sampled snapshot contains a queryable SQLite BM25 artifact with only the selected rounds and writes no legacy per-host JSON BM25 artifact
	// scenario: Scenario: Sampled snapshot exports SQLite BM25 only
	//   Given a source corpus containing selected and unselected rounds
	//   When the slim sampled snapshot is exported
	//   Then the snapshot contains the host's SQLite BM25 artifact
	//   And no index.bm25.<hostId>.json artifact is written
	//   And the SQLite store scores only the selected rounds
	it("exports BM25 through SQLite without a legacy JSON artifact", () => {
		const root = tmpDir();
		const { roundsDir } = writeSnapshotSource(root);
		const outDir = path.join(root, "snapshot-out");
		exportSampledSnapshot(roundsDir, { seed: 5, targetChains: 2, outDir, hostId: "snapshot-host" });

		const snapshotRoundsDir = path.join(outDir, "rounds");
		const sqliteArtifact = ownBm25SqlitePath(snapshotRoundsDir, { configuredHostId: "snapshot-host" });
		expect(fs.existsSync(sqliteArtifact)).toBe(true);
		expect(fs.existsSync(path.join(snapshotRoundsDir, "index.bm25.snapshot-host.json"))).toBe(false);

		const store = openBm25Store(snapshotRoundsDir, { configuredHostId: "snapshot-host" });
		expect(store.documentCount).toBe(4);
		const selectedRoundFiles = [
			"other-root.json",
			"other-terminal.json",
			"unselected-b-root.json",
			"unselected-b.json",
		];
		expect(selectedRoundFiles.map((fileName) => store.document(fileName)?.fileName)).toEqual(selectedRoundFiles);
		expect([...store.score("migration").keys()].sort()).toEqual(["other-root.json", "other-terminal.json"]);
	});

	// R1.F8 falsifier input: a missing-parent round is recorded in
	// identity.exclusionReasons instead of throwing at selection — exclusions
	// are computed before selection so the reporting field is real.
	it("records missing-parent exclusions in identity.exclusionReasons before selection (R1.F8)", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "source", "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		chainRound(roundsDir, "root.json", null);
		chainRound(roundsDir, "child.json", "root.json");
		// A broken round whose parentId does not resolve: selection would throw
		// on it, so the exclusion must be recorded before selection runs.
		chainRound(roundsDir, "broken.json", "absent-parent.json");

		const outDir = path.join(root, "snapshot-out");
		exportSampledSnapshot(roundsDir, { seed: 1, targetChains: 5, outDir, hostId: "test-host" });

		const identity = JSON.parse(fs.readFileSync(path.join(outDir, "corpus-identity.json"), "utf-8")) as {
			exclusionReasons: Record<string, number>;
		};
		expect(identity.exclusionReasons["missing-parent"]).toBe(1);
	});

	// claim: golden-165-SC-3/3/realistic-defects-versus-broken-closure/cascade-exclusions
	// claim text: rounds dropped because their parent was excluded are recorded in
	//   identity.exclusionReasons with reason parent-excluded, to fixpoint.
	// scenario: R2.F3 — a cascade of drops (root, child, grandchild) is fully
	// accounted for in identity.exclusionReasons.
	it("records cascade drops as parent-excluded to fixpoint (R2.F3)", () => {
		const root = tmpDir();
		const roundsDir = path.join(root, "source", "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		// An intact chain that selection can use (otherwise export throws on an
		// empty corpus).
		chainRound(roundsDir, "ok-root.json", null);
		chainRound(roundsDir, "ok-child.json", "ok-root.json");
		// The cascade: a broken round whose parentId does not resolve (root),
		// its child, and its grandchild. Every round missing versus the source
		// directory must be accounted for: missing-parent for the root,
		// parent-excluded for the child and the grandchild (fixpoint).
		chainRound(roundsDir, "broken-root.json", "absent-parent.json");
		chainRound(roundsDir, "broken-child.json", "broken-root.json");
		chainRound(roundsDir, "broken-grandchild.json", "broken-child.json");

		const outDir = path.join(root, "snapshot-out");
		exportSampledSnapshot(roundsDir, { seed: 1, targetChains: 5, outDir, hostId: "test-host" });

		const identity = JSON.parse(fs.readFileSync(path.join(outDir, "corpus-identity.json"), "utf-8")) as {
			exclusionReasons: Record<string, number>;
			selectedRoundCount: number;
		};
		expect(identity.exclusionReasons["missing-parent"]).toBe(1);
		expect(identity.exclusionReasons["parent-excluded"]).toBe(2);
		// Fixpoint accounting against the source directory: 5 source rounds,
		// 2 selected (the whole ok chain — selection ships the complete chain)
		// => 3 missing rounds, accounted for EXACTLY by the exclusion reasons:
		// 1 missing-parent (broken-root) + 2 parent-excluded (broken-child,
		// broken-grandchild — the cascade, to fixpoint). Every round missing
		// versus the source directory carries a reason.
		const sourceRounds = fs.readdirSync(roundsDir).filter((file) => file.endsWith(".json"));
		const snapshotRounds = fs
			.readdirSync(path.join(outDir, "rounds"))
			.filter((file) => file.endsWith(".json") && !file.startsWith("index"));
		const missing = sourceRounds.length - snapshotRounds.length;
		const accounted = Object.values(identity.exclusionReasons).reduce((total, count) => total + count, 0);
		expect(missing).toBe(3);
		expect(accounted).toBe(3);
		expect(snapshotRounds).toContain("ok-root.json");
		expect(snapshotRounds).toContain("ok-child.json");
	});
});
