import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_RULES, auditClaimFiles, auditRepository } from "./audit-issue-181-claims.ts";

const dirs: string[] = [];
const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-181-claim-audit-test-"));
	dirs.push(dir);
	return dir;
}

function fixture(source: string): string {
	const file = path.join(tempDir(), "claims.test.ts");
	fs.writeFileSync(file, source);
	return file;
}

function ext12Rule() {
	const rule = AUDIT_RULES.find((candidate) => candidate.test === "blocks-cutover-for-any-ordered-id-difference");
	if (!rule) throw new Error("EXT-12 audit rule is missing");
	return rule;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Issue #181 claim fidelity audit", () => {
	it("accepts the committed scenario mappings and direct SC-3 evidence", () => {
		const result = auditRepository(projectRoot);

		expect(result.errors).toEqual([]);
		expect(result.full).toBe(AUDIT_RULES.length);
		expect(result.legacy).toBeGreaterThan(0);
	});

	it("accepts a full scenario with its realizing falsifier assertions", () => {
		const rule = ext12Rule();
		const file = fixture(
			[
				"  // claim: issue-181-EXT-12/E5a/blocks-cutover-for-any-ordered-id-difference",
				"  // claim text: an ordered result difference blocks cutover and is reported",
				"  // scenario: Scenario: Block the later switch for unacceptable retrieval drift",
				"  //   Given an ordered result difference outside Q4-B's accepted admission and budget boundary behavior",
				"  //   When the A/B acceptance check runs",
				"  //   Then the later format switch is blocked",
				"  //   And the report identifies the differing result",
				'  it("blocks cutover for any ordered-ID difference", () => {',
				"    const comparison = compareParity(input);",
				"    expect(comparison.accepted).toBe(false);",
				"    expect(comparison.orderedIdsMatch).toBe(false);",
				'    expect(comparison.differences[0]).toContain("ordered IDs differ");',
				"  });",
			].join("\n"),
		);

		const result = auditClaimFiles([file], [rule]);

		expect(result.errors).toEqual([]);
		expect(result.full).toBe(1);
	});

	it("rejects a legacy claim mapping even when the claim ID is present", () => {
		const rule = ext12Rule();
		const file = fixture(
			[
				"  // claim: issue-181-EXT-12/E5a/blocks-cutover-for-any-ordered-id-difference",
				"  // claim text: an ordered result difference blocks cutover and is reported",
				'  it("blocks cutover for any ordered-ID difference", () => {',
				"    expect(true).toBe(true);",
				"  });",
			].join("\n"),
		);

		const result = auditClaimFiles([file], [rule]);

		expect(result.errors.join("\n")).toContain("legacy scenario record");
	});

	it("rejects a sibling-test mapping with the expected claim ID", () => {
		const rule = ext12Rule();
		const file = fixture(
			[
				"  // claim: issue-181-EXT-12/E5a/blocks-cutover-for-any-ordered-id-difference",
				"  // claim text: an ordered result difference blocks cutover and is reported",
				"  // scenario: Scenario: Block the later switch for unacceptable retrieval drift",
				"  //   Given an ordered result difference outside Q4-B's accepted admission and budget boundary behavior",
				"  //   When the A/B acceptance check runs",
				"  //   Then the later format switch is blocked",
				"  //   And the report identifies the differing result",
				'  it("unrelated sibling test", () => {',
				"    expect(true).toBe(true);",
				"  });",
			].join("\n"),
		);

		const result = auditClaimFiles([file], [rule]);

		expect(result.errors.join("\n")).toContain("sibling test mapping");
		expect(result.errors.join("\n")).toContain("missing falsifier/assertion anchor");
	});
});
