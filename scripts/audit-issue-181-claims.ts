import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface AuditRule {
	key: string;
	test: string;
	scenario: string;
	/** Required falsifier/assertion anchors anywhere in the realizing test body. */
	assertions: readonly string[];
	/**
	 * One entry per Then/And step of the recorded full-form scenario, in order;
	 * every anchor of a step must occur in the realizing test body. The audit
	 * errors when the step count or any anchor does not match, so a scenario
	 * step cannot be recorded without a mapped behavioral anchor.
	 */
	stepAnchors: readonly (readonly string[])[];
}

interface TestBlock {
	title: string;
	slug: string;
	body: string;
	line: number;
}

export interface ClaimBlock {
	claim: string;
	key: string;
	testSlug: string;
	file: string;
	line: number;
	scenario: string[];
	full: boolean;
	immediate: boolean;
	test?: TestBlock;
}

export interface AuditResult {
	errors: string[];
	full: number;
	legacy: number;
}

/**
 * These are mechanical anchors, not a semantic proof that Gherkin and code agree.
 * Each rule pins the claim key, realizing test title, scenario name, and observable
 * assertion/falsifier text that must occur in that test body.
 */
export const AUDIT_RULES: readonly AuditRule[] = [
	{
		key: "issue-181-EXT-1/E1a",
		test: "includes-committed-wal-rows-and-leaves-the-source-bytes-unchanged",
		scenario: "Copy a consistent derivative with committed WAL rows",
		assertions: ["readDocuments(derivative)", "walBefore", "sourceBefore"],
		stepAnchors: [["readDocuments(derivative)"], ["sourceBefore"]],
	},
	{
		key: "issue-181-EXT-1/E1a",
		test: "aborts-and-removes-the-derivative-when-the-source-changes-during-copying",
		scenario: "Abort when derivative copying is unsafe",
		assertions: ["source changed", "existsSync(derivative)", "expectedSource"],
		stepAnchors: [["existsSync(derivative)"], ["expectedSource"]],
	},
	{
		key: "issue-181-EXT-1/E1a",
		test: "aborts-a-busy-source-without-leaving-a-derivative",
		scenario: "Abort when derivative copying is unsafe",
		assertions: ["fresh derivative", "existsSync(derivative)", "sourceBefore"],
		stepAnchors: [["existsSync(derivative)"], ["sourceBefore"]],
	},
	{
		key: "issue-181-EXT-1/E1a",
		test: "aborts-a-copy-failure-and-requests-a-fresh-derivative",
		scenario: "Abort when derivative copying is unsafe",
		assertions: ["fresh derivative", "beforeCopy"],
		stepAnchors: [["beforeCopy"], ["beforeCopy"]],
	},
	{
		key: "issue-181-BR-1/BVR-1",
		test: "adds-nullable-blob-storage-and-backfills-without-changing-originals-or-markers",
		scenario: "Expand a derivative without losing source data",
		assertions: ["originalRows(filePath)).toEqual(beforeRows)", "importMarker(filePath)).toEqual(beforeMarker)"],
		stepAnchors: [["originalRows(filePath)).toEqual(beforeRows)"], ["importMarker(filePath)).toEqual(beforeMarker)"]],
	},
	{
		key: "issue-181-BR-1/BVR-1",
		test: "leaves-a-current-expanded-artifact-byte-identical-on-a-second-run",
		scenario: "No-op when an expansion is already current",
		assertions: ["expanded: false", "fs.readFileSync(filePath)).toEqual(before)"],
		stepAnchors: [["expanded: false"], ["fs.readFileSync(filePath)).toEqual(before)"]],
	},
	{
		key: "issue-181-BR-1/BVR-1",
		test: "rebuilds-missing-and-stale-derived-values-while-retaining-current-rows",
		scenario: "Resynchronize missing or stale derived values",
		assertions: [
			'blobHex(filePath, "a")',
			'blobHex(filePath, "b")',
			"originalRows(filePath)).toEqual(beforeRows)",
			"verifyMigration(",
			"verification.passed).toBe(true)",
		],
		stepAnchors: [['blobHex(filePath, "a")'], ["verifyMigration(", "verification.passed).toBe(true)"]],
	},
	{
		key: "issue-181-SC-4/4",
		test: "writes-original-and-derived-values-for-expanded-appends-and-upserts",
		scenario: "Append or upsert through an expanded own artifact",
		assertions: [
			"appended.vector_blob",
			"updated.vector",
			"countIndexSqliteRows(artifact())",
			"queryIndexSqlite(",
			"verifyMigration(",
		],
		stepAnchors: [["queryIndexSqlite(", "verifyMigration("]],
	},
	{
		key: "issue-181-SC-5/4",
		test: "dual-writes-rewrite-adoption-and-recovery-through-an-expanded-own-artifact",
		scenario: "Rewrite, adopt, or recover through an expanded own artifact",
		assertions: [
			"rewriteOwnIndexSqlite(",
			"ensureOwnIndexArtifact(",
			"rebuildFromScanRegister(",
			"importMarker(rewriteRoot)",
			"vector_blob",
		],
		stepAnchors: [["vector_blob"], ["importMarker(rewriteRoot)"]],
	},
	{
		key: "issue-181-EXT-9/E4a",
		test: "keeps-an-old-schema-own-artifact-json-only-without-implicit-alter",
		scenario: "Continue using an unexpanded own artifact after deployment",
		assertions: ["blobColumn()).toBeUndefined()", "readIndexSqliteRows(artifact())"],
		stepAnchors: [["blobColumn()).toBeUndefined()"], ["readIndexSqliteRows(artifact())"]],
	},
	{
		key: "issue-181-EXT-9/E4a",
		test: "rolls-back-the-original-payload-when-the-derived-write-fails",
		scenario: "Append or upsert through an expanded own artifact",
		assertions: ["derived write failed", "storedRow()).toEqual(before)"],
		stepAnchors: [["storedRow()).toEqual(before)"]],
	},
	{
		key: "issue-181-EXT-9/E4a",
		test: "keeps-an-unexpanded-own-artifact-json-only-without-implicit-alter",
		scenario: "Continue using an unexpanded own artifact after deployment",
		assertions: ["hasBlobColumn(HOST)).toBe(false)", "queryIndexSqlite", "loadIndexSqliteMerged"],
		stepAnchors: [["hasBlobColumn(HOST)).toBe(false)"], ["queryIndexSqlite"]],
	},
	{
		key: "issue-181-EXT-7/E2e",
		test: "reports-foreign-ownership-and-rows-without-modifying-the-foreign-artifact",
		scenario: "Leave a foreign artifact unchanged during migration",
		assertions: ["fs.readFileSync(foreign)).toEqual(before)", "Foreign shards left untouched", "backlog.entries"],
		stepAnchors: [
			["fs.readFileSync(foreign)).toEqual(before)"],
			["Foreign shards left untouched"],
			["backlog.entries"],
		],
	},
	{
		key: "issue-181-EXT-7/E2e",
		test: "keeps-backlog-failures-advisory",
		scenario: "Leave a foreign artifact unchanged during migration",
		assertions: ["index.backlog.json", "applied.code", "toBe(0)"],
		stepAnchors: [["applied.code"], ["index.backlog.json"]],
	},
	{
		key: "issue-181-SC-3/3",
		test: "runs-the-named-fixture-a-b-atomicity-q4-b-and-frozen-golden-acceptance-probes",
		scenario: "Verify an expanded derivative against named anchors",
		assertions: [
			"report.verification.passed",
			"report.verification.retention",
			"report.verification.dimensions",
			"report.verification.metadata",
			"report.verification.emptyAndMalformed",
			"report.verification.retrieval",
			"corruptDerivedBlob: true",
			"verification.passed).toBe(false)",
			'cutover).toBe("blocked")',
		],
		stepAnchors: [
			["report.verification.retrieval"],
			["verification.passed).toBe(false)", 'cutover).toBe("blocked")'],
		],
	},
	{
		key: "issue-181-SC-7/5",
		test: "refuses-live-apply-without-separate-explicit-approval",
		scenario: "Apply a separately approved expansion - unapproved attempt",
		assertions: [
			"applyAllowed).toBe(false)",
			"formatSwitchBlocked).toBe(true)",
			"fs.readFileSync(source)).toEqual(before)",
		],
		stepAnchors: [["formatSwitchBlocked).toBe(true)", "fs.readFileSync(source)).toEqual(before)"]],
	},
	{
		key: "issue-181-SC-7/5",
		test: "clears-only-the-completed-own-backlog-entry-after-successful-approved-apply",
		scenario: "Apply a separately approved expansion - approved artifact",
		assertions: ["code).toBe(0)", "readForeignBacklog(config.roundsDir)", "entries", "foreignBefore"],
		stepAnchors: [["foreignBefore"], ['shard: "index.host-c.sqlite"']],
	},
	{
		key: "issue-181-EXT-12/E5a",
		test: "blocks-cutover-for-any-ordered-id-difference",
		scenario: "Block the later switch for unacceptable retrieval drift",
		assertions: ["compareParity", "accepted).toBe(false)", "orderedIdsMatch).toBe(false)", "differences[0]"],
		stepAnchors: [["accepted).toBe(false)"], ["differences[0]"]],
	},
];

const SOURCE_REQUIREMENTS = [
	{ file: "scripts/issue-181-acceptance.ts", tokens: ["verifyMigration(", "verification,"] },
] as const;

export function slugify(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

function lineOffsets(lines: readonly string[]): number[] {
	const offsets = [0];
	for (const line of lines) offsets.push((offsets.at(-1) ?? 0) + line.length + 1);
	return offsets;
}

function extractTestBody(source: string, offset: number): string {
	const open = source.indexOf("{", offset);
	if (open < 0) return "";
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;
	let lineComment = false;
	let blockComment = false;
	for (let index = open; index < source.length; index++) {
		const character = source[index];
		const next = source[index + 1];
		if (lineComment) {
			if (character === "\n") lineComment = false;
			continue;
		}
		if (blockComment) {
			if (character === "*" && next === "/") {
				blockComment = false;
				index++;
			}
			continue;
		}
		if (quote) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (character === "\\") {
				escaped = true;
				continue;
			}
			if (character === quote) quote = null;
			continue;
		}
		if (character === "/" && next === "/") {
			lineComment = true;
			index++;
			continue;
		}
		if (character === "/" && next === "*") {
			blockComment = true;
			index++;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			quote = character;
			continue;
		}
		if (character === "{") depth++;
		if (character === "}") {
			depth--;
			if (depth === 0) return source.slice(open, index + 1);
		}
	}
	return source.slice(open);
}

function titleFromDeclaration(declaration: string): string | null {
	const beforeArrow = declaration.split("=>")[0] ?? declaration;
	const strings = [...beforeArrow.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)];
	const raw = strings.at(-1)?.[0];
	return raw ? raw.slice(1, -1).replace(/\\(["'\\])/g, "$1") : null;
}

function parseTests(source: string): TestBlock[] {
	const lines = source.split("\n");
	const offsets = lineOffsets(lines);
	const tests: TestBlock[] = [];
	for (let index = 0; index < lines.length; index++) {
		if (!/^\s*it(?:\.each)?\s*\(/.test(lines[index] ?? "")) continue;
		const title = titleFromDeclaration(lines.slice(index, index + 5).join("\n"));
		if (!title) continue;
		tests.push({
			title,
			slug: slugify(title),
			body: extractTestBody(source, offsets[index] ?? 0),
			line: index + 1,
		});
	}
	return tests;
}

function fullScenario(scenario: readonly string[]): boolean {
	return (
		scenario.some((line) => /^Scenario(?: Outline)?:/.test(line)) &&
		scenario.some((line) => /^Given\b/.test(line)) &&
		scenario.some((line) => /^When\b/.test(line)) &&
		scenario.some((line) => /^Then\b/.test(line))
	);
}

function scenarioName(scenario: readonly string[]): string {
	const first = scenario.find((line) => line.length > 0) ?? "";
	return first.replace(/^Scenario(?: Outline)?:\s*/, "");
}

function parseClaimBlocks(file: string, source: string, tests: readonly TestBlock[]): ClaimBlock[] {
	const lines = source.split("\n");
	const blocks: ClaimBlock[] = [];
	let current: {
		claim: string;
		key: string;
		testSlug: string;
		file: string;
		line: number;
		scenario: string[];
		lastComment: number;
	} | null = null;
	const finish = (): void => {
		if (!current) return;
		const active = current;
		const test = tests.find((candidate) => candidate.line > active.lastComment + 1);
		const between = lines.slice(active.lastComment + 1, test ? test.line - 1 : lines.length);
		blocks.push({
			claim: active.claim,
			key: active.key,
			testSlug: active.testSlug,
			file: active.file,
			line: active.line,
			scenario: active.scenario,
			full: fullScenario(active.scenario),
			immediate: between.every((line) => line.trim().length === 0),
			test,
		});
		current = null;
	};
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const claim = line.match(/^\s*\/\/\s*claim:\s*(\S+)/);
		if (claim) {
			finish();
			const parts = (claim[1] ?? "").split("/");
			current = {
				claim: claim[1] ?? "",
				key: parts.slice(0, 2).join("/"),
				testSlug: parts[2] ?? "",
				file,
				line: index + 1,
				scenario: [],
				lastComment: index,
			};
			continue;
		}
		if (!current) continue;
		const claimText = line.match(/^\s*\/\/\s*claim text:\s*(.*)$/);
		if (claimText) {
			current.lastComment = index;
			continue;
		}
		const scenario = line.match(/^\s*\/\/\s*scenario:\s*(.*)$/);
		if (scenario) {
			current.scenario = [scenario[1] ?? ""];
			current.lastComment = index;
			continue;
		}
		if (/^\s*\/\//.test(line) && current.scenario.length > 0) {
			const content = line.replace(/^\s*\/\/\s?/, "").trim();
			if (content) current.scenario.push(content);
			current.lastComment = index;
			continue;
		}
		if (line.trim().length === 0) continue;
		finish();
	}
	finish();
	return blocks;
}

export function collectTestFiles(root: string): string[] {
	const files: string[] = [];
	const walk = (directory: string): void => {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			const entryPath = path.join(directory, entry.name);
			if (entry.isDirectory()) walk(entryPath);
			else if (entry.isFile() && entry.name.endsWith(".test.ts")) files.push(entryPath);
		}
	};
	for (const directory of ["lib", "scripts"]) {
		const rootDirectory = path.join(root, directory);
		if (fs.existsSync(rootDirectory)) walk(rootDirectory);
	}
	return files.sort();
}

export function auditClaimFiles(files: readonly string[], rules: readonly AuditRule[] = AUDIT_RULES): AuditResult {
	const blocks = files
		.flatMap((file) => {
			const source = fs.readFileSync(file, "utf8");
			return parseClaimBlocks(file, source, parseTests(source));
		})
		.filter((block) => block.claim.startsWith("issue-181-"));
	const errors: string[] = [];
	const ruleKeys = new Set(rules.map((rule) => `${rule.key}/${rule.test}`));
	for (const rule of rules) {
		const label = `${rule.key}/${rule.test}`;
		const candidates = blocks.filter((block) => block.key === rule.key && block.testSlug === rule.test);
		if (candidates.length !== 1) {
			errors.push(`${label}: expected one claim block, found ${candidates.length}`);
			continue;
		}
		const block = candidates[0];
		if (!block) continue;
		if (!block.full) {
			errors.push(`${label}: legacy scenario record; full Given/When/Then steps are required`);
			continue;
		}
		if (!block.immediate) errors.push(`${label}: claim block is not immediately above its realizing test`);
		if (block.test?.slug !== rule.test) {
			errors.push(`${label}: sibling test mapping (${block.test?.title ?? "missing test"})`);
		}
		if (scenarioName(block.scenario) !== rule.scenario) {
			errors.push(`${label}: scenario name does not match the staged scenario`);
		}
		for (const assertion of rule.assertions) {
			if (!block.test?.body.includes(assertion))
				errors.push(`${label}: missing falsifier/assertion anchor ${assertion}`);
		}
		const thenAndSteps = block.scenario.filter((line) => /^(Then|And)\b/.test(line)).length;
		if (rule.stepAnchors.length !== thenAndSteps) {
			errors.push(
				`${label}: step walk mismatch (${thenAndSteps} Then/And steps, ${rule.stepAnchors.length} mapped)`,
			);
		} else {
			for (const [stepIndex, anchors] of rule.stepAnchors.entries()) {
				for (const anchor of anchors) {
					if (!block.test?.body.includes(anchor))
						errors.push(`${label}: Then/And step ${stepIndex + 1} anchor missing: ${anchor}`);
				}
			}
		}
	}
	for (const block of blocks) {
		if (block.full && !ruleKeys.has(`${block.key}/${block.testSlug}`)) {
			errors.push(`${block.claim}: full scenario has no declared audit rule`);
		}
	}
	const full = blocks.filter((block) => block.full).length;
	return { errors, full, legacy: blocks.length - full };
}

export function auditRepository(root: string): AuditResult {
	const result = auditClaimFiles(collectTestFiles(root));
	for (const requirement of SOURCE_REQUIREMENTS) {
		const source = fs.readFileSync(path.join(root, requirement.file), "utf8");
		for (const token of requirement.tokens) {
			if (!source.includes(token))
				result.errors.push(`${requirement.file}: missing direct SC-3 evidence token ${token}`);
		}
	}
	return result;
}

function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

function main(): void {
	const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
	const result = auditRepository(root);
	console.log(`FULL_SCENARIO_BLOCKS=${result.full}`);
	console.log(`INSPECTION_ONLY_LEGACY_BLOCKS=${result.legacy}`);
	console.log(`SCENARIO_RULES=${AUDIT_RULES.length}`);
	console.log("SEMANTIC_GIVEN_WHEN_THEN_WALKS=inspection-evidence-not-automated-proof");
	if (result.errors.length > 0) {
		for (const error of result.errors) console.error(`ERROR: ${error}`);
		process.exitCode = 1;
		return;
	}
	console.log("CLAIM_FIDELITY_AUDIT=PASS");
}

if (isMainModule(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	}
}
