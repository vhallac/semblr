import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RoundData } from "../lib/round-data.ts";
import {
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
