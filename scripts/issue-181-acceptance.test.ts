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

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-181-acceptance-test-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Issue #181 offline acceptance", () => {
	// claim: issue-181-SC-3/3/named-verification-and-retrieval-parity
	// claim text: retention, dimensions, metadata, empty/malformed handling, and retrieval parity are verified
	// claim: issue-181-SC-7/5/separate-approval-preserves-parity-and-q4b
	// claim text: separately approved expansion preserves the named parity and Q4-B acceptance checks
	// claim: issue-181-EXT-12/E5a/ordered-difference-blocks-cutover
	// claim text: an ordered result difference outside Q4-B blocks the later format switch
	// claim: issue-181-BR-2/BVR-2/exact-ids-and-bounded-cosine
	// claim text: ordered IDs match exactly and paired nonempty cosine drift is at most 0.00001
	// claim: issue-181-BR-3/BVR-3/concurrency-failure-and-rollback
	// claim text: concurrency, failure, and rollback probes preserve committed state
	// claim: issue-181-BR-4/BVR-4/q4b-and-frozen-eval
	// claim text: boundary drift is explicit and frozen golden selection and budget diffs are zero
	it("runs the named fixture A/B, atomicity, Q4-B, and frozen golden acceptance probes", async () => {
		const report = await runIssue181Acceptance({ workRoot: tempDir() });

		expect(report.fixture).toBe("issue-181-parity-v1");
		expect(report.cutover).toBe("accepted");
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
	it("writes acceptance reports atomically without tearing prior snapshots", async () => {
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
