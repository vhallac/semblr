import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RoundData } from "../lib/round-data.ts";
import { inspectChainIntegrity, isMainModule } from "./sample-eval-corpus.ts";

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
