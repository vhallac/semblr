import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	compareFrozenSnapshot,
	compareParity,
	renderAcceptanceReport,
	runIssue181Acceptance,
	writeAcceptanceReports,
} from "./issue-181-acceptance.ts";

const dirs: string[] = [];
// These offline probes archive a base revision and run SQLite fixtures; they are
// intentionally opt-in because they are CPU/I/O intensive under parallel verification.
const loadOptions = { tags: ["load"], timeout: 30_000 };

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-181-acceptance-test-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Issue #181 offline acceptance", () => {
	// claim: issue-181-BR-2/BVR-2/exact-ids-and-bounded-cosine
	// claim text: ordered IDs match exactly and paired nonempty cosine drift is at most 0.00001
	// claim: issue-181-BR-3/BVR-3/concurrency-failure-and-rollback
	// claim text: concurrency, failure, and rollback probes preserve committed state
	// claim: issue-181-BR-4/BVR-4/q4b-and-frozen-eval
	// claim text: boundary drift is explicit and frozen golden selection and budget diffs are zero
	// claim: issue-181-SC-3/3/runs-the-named-fixture-a-b-atomicity-q4-b-and-frozen-golden-acceptance-probes
	// claim text: the acceptance driver directly verifies retention, dimensions, metadata, empty and malformed handling, and retrieval parity
	// scenario: Scenario: Verify an expanded derivative against named anchors
	//   Given an expanded derivative and its source comparison fixture
	//   When verification runs
	//   Then retention, dimensions, metadata, empty and malformed handling, and retrieval parity are reported
	//   And any failed check prevents live apply
	it("runs the named fixture A/B, atomicity, Q4-B, and frozen golden acceptance probes", loadOptions, async () => {
		const report = await runIssue181Acceptance({ workRoot: tempDir() });

		expect(report.fixture).toBe("issue-181-parity-v1");
		expect(report.cutover).toBe("accepted");
		expect(report.verification.passed).toBe(true);
		expect(report.verification.retention).toBe(true);
		expect(report.verification.dimensions).toBe(true);
		expect(report.verification.metadata).toBe(true);
		expect(report.verification.emptyAndMalformed).toBe(true);
		expect(report.verification.retrieval.checked).toBe(true);
		expect(report.verification.retrieval.orderedIdsEqual).toBe(true);
		expect(report.verification.errors).toEqual([]);
		for (const comparison of [
			report.parity.full,
			report.parity.limited,
			report.parity.reverseFull,
			report.parity.reverseLimited,
			report.parity.blobCosine,
		]) {
			expect(comparison.differences).toEqual([]);
			expect(comparison.accepted).toBe(true);
		}
		expect(report.parity.blobCosine.maxCosineDrift).toBeLessThanOrEqual(0.00001);
		expect(report.parity.rowCount).toBeGreaterThan(0);
		expect(report.parity.roundCount).toBeGreaterThan(0);
		expect(report.q4b.admission.difference).toBe("admission changed");
		expect(report.q4b.budget.difference).toBe("budget changed");
		expect(report.q4b.accepted).toBe(true);
		expect(report.failureAtomicity.concurrentWriter).toContain("concurrent commit preserved");
		expect(report.frozenGoldenEval.accepted).toBe(true);
		expect(report.frozenGoldenEval.differences).toEqual([]);
		expect(report.frozenGoldenEval.baseline).toHaveLength(1);
		expect(report.frozenGoldenEval.baseline[0]?.selection).toEqual(["a.json", "b.json"]);
		expect(report.frozenGoldenEval.derived).toEqual(report.frozenGoldenEval.baseline);

		// Falsifier for "And any failed check prevents live apply": a corrupted
		// derived BLOB must fail verification and block the cutover.
		const failing = await runIssue181Acceptance({ workRoot: tempDir(), corruptDerivedBlob: true });
		expect(failing.verification.passed).toBe(false);
		expect(failing.cutover).toBe("blocked");
	});

	it("accepts the exact cosine boundary and rejects paired drift 0.000011", () => {
		const atBoundary = compareParity({
			baseIds: ["a"],
			derivedIds: ["a"],
			pairs: [{ id: "a", baseScore: 0, derivedScore: 0.00001 }],
		});
		expect(atBoundary.accepted).toBe(true);

		const aboveBoundary = compareParity({
			baseIds: ["a"],
			derivedIds: ["a"],
			pairs: [{ id: "a", baseScore: 0, derivedScore: 0.000011 }],
		});
		expect(aboveBoundary.accepted).toBe(false);
		expect(aboveBoundary.differences).toContain("cosine drift 0.000011 exceeds 0.00001 for a");
	});

	// claim: issue-181-EXT-12/E5a/blocks-cutover-for-any-ordered-id-difference
	// claim text: an ordered result difference blocks cutover and is reported
	// scenario: Scenario: Block the later switch for unacceptable retrieval drift
	//   Given an ordered result difference outside Q4-B's accepted admission and budget boundary behavior
	//   When the A/B acceptance check runs
	//   Then the later format switch is blocked
	//   And the report identifies the differing result
	it("blocks cutover for any ordered-ID difference", () => {
		const comparison = compareParity({
			baseIds: ["a", "b"],
			derivedIds: ["a", "c"],
			pairs: [],
		});
		expect(comparison.accepted).toBe(false);
		expect(comparison.orderedIdsMatch).toBe(false);
		expect(comparison.differences[0]).toContain("ordered IDs differ");
	});

	it("blocks frozen selection or budget differences", () => {
		const baseline = [{ query: "q", selection: ["a", "b"], budget: 100 }];
		const selectionDifference = compareFrozenSnapshot(baseline, [{ query: "q", selection: ["b", "a"], budget: 100 }]);
		expect(selectionDifference.accepted).toBe(false);
		expect(selectionDifference.differences).toContain('selection differs for q: ["a","b"] != ["b","a"]');

		const budgetDifference = compareFrozenSnapshot(baseline, [{ query: "q", selection: ["a", "b"], budget: 101 }]);
		expect(budgetDifference.accepted).toBe(false);
		expect(budgetDifference.differences).toContain("budget differs for q: 100 != 101");
	});

	// claim: issue-181-EXT-17/E5b/atomic-report-snapshots
	// claim text: JSON and Markdown acceptance reports are published with tmp+rename, preserve the prior complete target on a failed write, and replace same-target reports with the latest complete snapshot
	// scenario: an acceptance report write fails with an existing report, then a later report is written to the same paths
	it("writes acceptance reports atomically without tearing prior snapshots", loadOptions, async () => {
		const report = await runIssue181Acceptance({ workRoot: tempDir() });
		const outputDir = tempDir();
		const outFile = path.join(outputDir, "acceptance.json");
		const markdownFile = path.join(outputDir, "acceptance.md");
		const priorReport = `${JSON.stringify({ previous: true }, null, 2)}\n`;
		const priorMarkdown = "prior complete markdown\n";
		fs.writeFileSync(outFile, priorReport);
		fs.writeFileSync(markdownFile, priorMarkdown);
		const reportTmpPath = `${outFile}.tmp.${process.pid}`;
		const failingFs = new Proxy(fs, {
			get(target, property, receiver) {
				if (property === "writeFileSync") {
					return (...args: unknown[]) => {
						if (args[0] === reportTmpPath) {
							fs.writeFileSync(reportTmpPath, "partial");
							throw new Error("injected acceptance report failure");
						}
						return Reflect.apply(Reflect.get(target, property, receiver), target, args);
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
			},
		}) as typeof fs;

		expect(() => writeAcceptanceReports(report, outFile, markdownFile, failingFs)).toThrow(
			"injected acceptance report failure",
		);
		expect(fs.readFileSync(outFile, "utf8")).toBe(priorReport);
		expect(fs.readFileSync(markdownFile, "utf8")).toBe(priorMarkdown);
		expect(fs.readdirSync(outputDir).filter((file) => file.includes(".tmp."))).toEqual([]);

		writeAcceptanceReports(report, outFile, markdownFile);
		expect(fs.readFileSync(outFile, "utf8")).toBe(`${JSON.stringify(report, null, 2)}\n`);
		expect(fs.readFileSync(markdownFile, "utf8")).toBe(renderAcceptanceReport(report));
		expect(fs.readdirSync(outputDir).filter((file) => file.includes(".tmp."))).toEqual([]);
	});
});
