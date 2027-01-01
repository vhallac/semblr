import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AcceptanceReport,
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
	it("parity emits acceptance evidence", () => {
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
		expect(markdown).toContain("cross-revision");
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
});
