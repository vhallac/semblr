import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AcceptanceReport,
	compareFrozenSnapshot,
	ISSUE_182_BASE_REVISION,
	ISSUE_182_COSINE_LIMIT,
	ISSUE_182_PARITY_FIXTURE,
	type MatrixComparison,
	renderAcceptanceReport,
	runIssue182Acceptance,
	writeAcceptanceReports,
} from "./issue-182-acceptance.ts";

const dirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-182-acceptance-test-"));
	dirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

let report!: AcceptanceReport;

beforeAll(async () => {
	report = await runIssue182Acceptance({ workRoot: tempDir() });
});

function expectAcceptedMatrix(matrix: MatrixComparison): void {
	expect(matrix.accepted).toBe(true);
	expect(matrix.differences).toEqual([]);
	for (const variant of Object.values(matrix.variants)) {
		expect(variant.accepted).toBe(true);
		expect(variant.row.accepted).toBe(true);
		expect(variant.round.accepted).toBe(true);
		expect(variant.roundWinners.accepted).toBe(true);
	}
	expect(matrix.fullRow.accepted).toBe(true);
	expect(matrix.fullRowRaw.accepted).toBe(true);
	expect(matrix.cosine.accepted).toBe(true);
	expect(Object.values(matrix.checks).every(Boolean)).toBe(true);
}

describe("Issue #182 offline acceptance", () => {
	// claim: issue-182-SC-3/3/parity-row-reads
	// claim text: Row-ranked consumers use required derived vectors without row-result drift or silent fallback
	// scenario: Scenario: Row-ranked parity stays within accepted bounds
	//   Given identical copies of the named parity fixture
	//   When #181 and #182 serve row-ranked reads
	//   Then ordered row IDs match
	//   And every admitted nonempty query-row cosine pair differs by at most 0.00001
	// claim: issue-182-SC-9/4/parity-row-reads
	// claim text: Named parity fixtures retain ordered row and round IDs
	// scenario: Scenario: Named parity fixtures retain ordered IDs
	//   Given identical named parity fixtures
	//   When row-ranked and round-ranked reads run
	//   Then ordered row and round IDs match outside Q4-B
	// claim: issue-182-BR-6/BVR-3/parity-row-reads
	// claim text: Every admitted nonempty cosine pair differs by at most 0.00001, including beyond top-k
	// scenario: Scenario: All admitted cosine pairs remain bounded
	//   Given the named parity fixture and identical query vectors
	//   When every admitted nonempty query-row pair is compared
	//   Then each pair differs by at most 0.00001, including beyond top-k
	// claim: issue-182-BR-7/BVR-3/parity-row-reads
	// claim text: Empty vectors stay skipped during ranked reads
	// scenario: Scenario: Empty vectors remain skipped
	//   Given a row has an empty original vector and a zero-length derived value
	//   When row-ranked and round-ranked queries run
	//   Then that row contributes no result
	it("parity row reads", () => {
		expect(report.fixture).toBe(ISSUE_182_PARITY_FIXTURE);
		expect(report.baseRevision).toBe(ISSUE_182_BASE_REVISION);
		expect(report.cutover).toBe("accepted");
		for (const matrix of Object.values(report.matrices)) {
			expect(matrix.variants.full.row.accepted).toBe(true);
			expect(matrix.variants.full.row.orderedIdsMatch).toBe(true);
			expect(matrix.variants.full.round.orderedIdsMatch).toBe(true);
			expect(matrix.cosine.accepted).toBe(true);
			expect(matrix.cosine.maxCosineDrift).toBeLessThanOrEqual(ISSUE_182_COSINE_LIMIT);
			expect(matrix.cosine.pairCount).toBeGreaterThan(matrix.variants.limited.rowCount);
			expect(matrix.checks.emptySkipped).toBe(true);
			expect(matrix.checks.beyondTopK).toBe(true);
		}
		expect(report.matrices["cross-revision"]?.variants.full.row.orderedIdsMatch).toBe(true);
	});

	// claim: issue-182-SC-4/3/parity-round-and-full-row-reads
	// claim text: Round-ranked consumers use required derived vectors without round-result drift or silent fallback
	// scenario: Scenario: Round-ranked parity stays within accepted bounds
	//   Given identical copies of the named parity fixture
	//   When #181 and #182 serve round-ranked reads
	//   Then ordered round IDs and winning-row identities match
	//   And every admitted nonempty query-row cosine pair differs by at most 0.00001
	// claim: issue-182-SC-5/3/parity-round-and-full-row-reads
	// claim text: Full-row consumers use required derived vectors without identity, metadata, or accepted numeric drift
	// scenario: Scenario: Full-row parity stays within accepted bounds
	//   Given identical copies of the named parity fixture
	//   When #181 and #182 serve full-row reads
	//   Then full-row identities and metadata match
	//   And corresponding vectors differ only by accepted numeric rounding
	// claim: issue-182-BR-8/BVR-4/parity-round-and-full-row-reads
	// claim text: Full-row identities and metadata match; vectors differ only by accepted rounding
	// scenario: Scenario: Full-row identity and rounding are preserved
	//   Given deduplicated and raw full-row reads of the named fixture
	//   When the revisions are compared
	//   Then identities and metadata match exactly
	//   And vector lanes are unchanged or exactly float32-rounded
	it("parity round and full-row reads", () => {
		for (const matrix of Object.values(report.matrices)) {
			expect(matrix.variants.full.round.accepted).toBe(true);
			expect(matrix.variants.full.roundWinners.accepted).toBe(true);
			expect(matrix.fullRow.accepted).toBe(true);
			expect(matrix.fullRow.orderedIdsMatch).toBe(true);
			expect(matrix.fullRow.metadata.accepted).toBe(true);
			expect(matrix.fullRow.vectors.accepted).toBe(true);
			expect(matrix.fullRow.vectors.maxDrift).toBeLessThanOrEqual(ISSUE_182_COSINE_LIMIT);
			expect(matrix.fullRowRaw.accepted).toBe(true);
			expect(matrix.checks.grouping).toBe(true);
			expect(matrix.checks.dedupe).toBe(true);
			expect(matrix.checks.tieBreak).toBe(true);
		}
	});

	// claim: issue-182-SC-8/4/mixed-deployment-preserves-named-read-rules
	// claim text: Filters, dedupe, grouping, limits, and tie-breaks remain unchanged in mixed deployments
	// scenario: Scenario: Mixed deployments preserve named read rules
	//   Given identical named fixtures with JSON-only and expanded artifacts
	//   And identical query vectors, model filters, scopes, dedupe, grouping, limits, and tie-breaks
	//   When #181 and #182 serve mixed-deployment reads
	//   Then ordered outcomes and every named read rule remain unchanged
	it("mixed deployment preserves named read rules", () => {
		for (const name of ["mixed-own", "mixed-foreign"]) {
			const matrix = report.matrices[name];
			expect(matrix).toBeDefined();
			expectAcceptedMatrix(matrix as MatrixComparison);
			expect(matrix?.checks.rowLimit).toBe(true);
			expect(matrix?.checks.roundLimit).toBe(true);
			expect(matrix?.checks.scope).toBe(true);
			expect(matrix?.checks.modelFilter).toBe(true);
		}
		expectAcceptedMatrix(report.matrices["cross-revision"] as MatrixComparison);
	});

	// claim: issue-182-SC-10/4/q4-b-admission-and-budget-boundaries
	// claim text: Q4-B fixtures verify admission and budget behavior against named expectations
	// scenario: Scenario: Q4-B admission and budget boundaries match fixtures
	//   Given boundary-rich admission and score-scaled budget fixtures
	//   When #181, #182, and mixed deployments process them
	//   Then admission and budget outcomes match the named Q4-B expectations
	//   And any numeric drift remains within 0.00001
	it("Q4-B admission and budget boundaries", () => {
		expect(report.q4b.accepted).toBe(true);
		for (const result of [report.q4b, ...Object.values(report.q4b.matrices)]) {
			expect(result.admission.baseOutcome).toBe("rejected");
			expect(result.admission.derivedOutcome).toBe("selected");
			expect(result.admission.expectationMatch).toBe(true);
			expect(result.admission.errors).toEqual([]);
			expect(result.admission.cosineDrift).toBeLessThanOrEqual(ISSUE_182_COSINE_LIMIT);
			expect(result.budget.baseOutcome).toBe(199);
			expect(result.budget.derivedOutcome).toBe(200);
			expect(result.budget.expectationMatch).toBe(true);
			expect(result.budget.errors).toEqual([]);
			expect(result.budget.cosineDrift).toBeLessThanOrEqual(ISSUE_182_COSINE_LIMIT);
		}
		expect(report.q4b.admission.difference).toBe("admission changed");
		expect(report.q4b.budget.difference).toBe("budget changed");
	});

	// claim: issue-182-SC-11/5/parity-emits-acceptance-evidence
	// claim text: The operator receives required parity evidence and any failing evidence blocks acceptance
	// scenario: Scenario: Operator verifies named parity evidence
	//   Given the named #181, #182, and mixed parity fixtures have run
	//   When the operator requests acceptance evidence
	//   Then machine-readable and Markdown reports are emitted
	//   And any disallowed difference blocks acceptance
	it("failure-safe parity emits acceptance evidence", () => {
		const outputDir = tempDir();
		const outFile = path.join(outputDir, "acceptance.json");
		const markdownFile = path.join(outputDir, "acceptance.md");
		writeAcceptanceReports(report, outFile, markdownFile);
		expect(JSON.parse(fs.readFileSync(outFile, "utf8"))).toEqual(report);
		const markdown = fs.readFileSync(markdownFile, "utf8");
		expect(markdown).toBe(renderAcceptanceReport(report));
		expect(markdown).toContain(report.fixture);
		expect(markdown).toContain("## Named matrices");
		expect(markdown).toContain("## Q4-B");
		expect(markdown).toContain("## Failure atomicity");
		expect(markdown).toContain("## Rollback media");
		expect(markdown).toContain("## Frozen golden eval");
		expect(markdown).toContain("cross-revision");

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

	// claim: issue-182-EXT-11/E4a/parity-blocks-ordered-id-mismatch
	// claim text: An ordered ID difference outside Q4-B stops rollout and returns to #181
	// scenario: Scenario: Unexpected ordered ID differences stop rollout
	//   Given an ordered row ID differs outside the accepted Q4-B boundaries
	//   When offline parity verification compares the revisions
	//   Then rollout stops and the acceptance report is blocked
	//   And no live apply is attempted
	it("parity blocks ordered ID mismatch", async () => {
		const failing = await runIssue182Acceptance({ workRoot: tempDir(), orderedIdMismatch: true });
		expect(failing.cutover).toBe("blocked");
		const blocked = Object.values(failing.matrices).filter((matrix) => !matrix.accepted);
		expect(blocked.length).toBeGreaterThan(0);
		expect(
			blocked.some((matrix) => matrix.differences.some((difference) => difference.includes("ordered IDs differ"))),
		).toBe(true);
		expect(failing.differences.some((difference) => difference.includes("ordered IDs differ"))).toBe(true);
		const outputDir = tempDir();
		const outFile = path.join(outputDir, "blocked.json");
		const markdownFile = path.join(outputDir, "blocked.md");
		writeAcceptanceReports(failing, outFile, markdownFile);
		expect(JSON.parse(fs.readFileSync(outFile, "utf8"))).toMatchObject({ cutover: "blocked" });
		expect(fs.readFileSync(markdownFile, "utf8")).toContain("Blocking differences");
	});

	// claim: issue-182-EXT-8/E3a/malformed-derived-values-abort-atomically
	// claim text: Malformed required derived values fail without changing committed state or falling back
	// claim: issue-182-BR-11/BVR-5/malformed-nonempty-vectors-abort-atomically
	// claim text: Malformed nonempty derived vectors abort atomically
	// claim: issue-182-EXT-6/E3a/missing-derived-value-blocks-without-fallback
	// claim text: Missing required derived values block the read without partial conversion or fallback
	// claim: issue-182-EXT-4/E2a/unsafe-copy-aborts-without-live-changes
	// claim text: Backup copy failure aborts without changing live state
	// claim: issue-182-EXT-9/E3b/concurrent-dual-written-rows-survive
	// claim text: Concurrent committed rows and both representations survive verification
	it("failure atomicity blocks malformed and missing derived values", () => {
		expect(report.failureAtomicity.malformedRollback).toContain("byte-identically");
		expect(report.failureAtomicity.missingDerivedBlocked).toContain("missing derived value");
		expect(report.failureAtomicity.malformedDerivedBlocked).toContain("malformed derived value");
		expect(report.failureAtomicity.forcedFailureRollback).toContain("no schema or row changes");
		expect(report.failureAtomicity.concurrentWriter).toContain("concurrent commit preserved");
		expect(report.failureAtomicity.unsafeCopyBlocked).toContain("without live changes");
		expect(report.liveApplyApproved).toBe(false);
		expect(report.liveApplyAttempted).toBe(false);
	});

	// claim: issue-182-SC-12/5/retains-verified-rollback-media
	// claim text: Fully verified cutover preserves service and rollback media
	// claim: issue-182-EXT-5/E2b/failed-rollback-verification-discards-derivative
	// claim text: Failed rollback verification discards the derivative and blocks deployment
	// claim: issue-182-EXT-12/E5a/failed-post-deployment-verification-restores-current-original-values
	// claim text: Failed post-deployment verification restores current original values before service resumes
	// claim: issue-182-EXT-13/E5b/damage-restores-consistent-backup-with-writers-stopped
	// claim text: Damage stops writers and restores a consistent backup before verification passes
	// claim: issue-182-GUAR-1/GUAR/derived-authoritative-with-original-value-rollback
	// claim text: Authoritative derived vectors retain original-value rollback without losing accepted parity
	it("rollback restores verified media and discards failed derivatives", () => {
		expect(report.rollback.accepted).toBe(true);
		expect(report.rollback.differences).toEqual([]);
		expect(report.rollback.rollbackMediaRestored).toContain("JSON-only");
		expect(report.rollback.failedVerificationDiscardsDerivative).toContain("discarded");
		expect(report.rollback.damagedBackupRestored).toContain("consistent backup");
		expect(report.rollback.currentOriginalValuesRestored).toContain("current dual-written");
		expect(report.rollback.liveApplyApproved).toBe(false);
	});

	// claim: issue-182-BR-9/BVR-4/frozen-eval-reuses-workload-labels-and-corpus-hash
	// claim text: Frozen eval reuses the #181 workload and labels, records the decision-029 corpus hash, and has zero selection or budget diffs
	it("frozen golden eval records corpus identity and zero diffs", () => {
		expect(report.frozenGoldenEval.accepted).toBe(true);
		expect(report.frozenGoldenEval.corpus_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(report.frozenGoldenEval.labels_snapshot_hash).toBe(report.frozenGoldenEval.corpus_hash);
		expect(report.frozenGoldenEval.differences).toEqual([]);
		expect(report.frozenGoldenEval.baseline).toHaveLength(1);
		expect(report.frozenGoldenEval.baseline[0]?.selection).toEqual(["a.json", "b.json"]);
		expect(report.frozenGoldenEval.derived).toEqual(report.frozenGoldenEval.baseline);
	});

	it("frozen selection and budget differences block acceptance", async () => {
		const baseline = [{ query: "q", selection: ["a", "b"], budget: 100 }];
		const selectionDifference = compareFrozenSnapshot(baseline, [{ query: "q", selection: ["b", "a"], budget: 100 }]);
		expect(selectionDifference.accepted).toBe(false);
		expect(selectionDifference.differences).toContain('selection differs for q: ["a","b"] != ["b","a"]');
		const budgetDifference = compareFrozenSnapshot(baseline, [{ query: "q", selection: ["a", "b"], budget: 101 }]);
		expect(budgetDifference.accepted).toBe(false);
		expect(budgetDifference.differences).toContain("budget differs for q: 100 != 101");

		const failing = await runIssue182Acceptance({
			workRoot: tempDir(),
			frozenSelectionMismatch: true,
			frozenBudgetMismatch: true,
		});
		expect(failing.cutover).toBe("blocked");
		expect(failing.frozenGoldenEval.differences.some((difference) => difference.includes("selection differs"))).toBe(
			true,
		);
		expect(failing.frozenGoldenEval.differences.some((difference) => difference.includes("budget differs"))).toBe(
			true,
		);
		expect(failing.differences.some((difference) => difference.includes("frozen eval: selection differs"))).toBe(
			true,
		);
		expect(failing.liveApplyApproved).toBe(false);
		expect(failing.liveApplyAttempted).toBe(false);
	});
});
