import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

import { parseWorksheetSelections, runIngestGoldenLabels } from "./ingest-golden-labels.ts";

describe("ingest-golden-labels script", () => {
	it("reads the .local pool and worksheet and writes local golden labels with primary", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-ingest-golden-labels-test-"));
		dirs.push(root);
		const poolFile = path.join(root, "docs", "eval", "golden-pool.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		const outFile = path.join(root, "docs", "eval", "golden-labels.local.json");
		const warnings: string[] = [];
		fs.mkdirSync(path.dirname(poolFile), { recursive: true });
		fs.writeFileSync(
			poolFile,
			JSON.stringify(
				{
					kind: "golden-pool",
					version: 1,
					corpus: "snapshot-a",
					source_pool: poolFile,
					queries: [
						{
							query: "query-a.json",
							prompt: "prompt a",
							difficulty: "hard",
							candidates: [
								{ file: "older-a.json", excerpt: "older a excerpt" },
								{ file: "older-b.json", excerpt: "older b excerpt" },
							],
						},
					],
				},
				null,
				2,
			),
		);
		fs.writeFileSync(
			worksheetFile,
			"# Golden worksheet\n\n## 1. query-a.json\n\n- [ ] older-a.json (primary)\n- [x] older-b.json\n",
		);

		const originalCwd = process.cwd();
		try {
			process.chdir(root);
			await expect(
				runIngestGoldenLabels({
					args: ["--pool", poolFile, "--worksheet", worksheetFile],
					stdout: { log: () => {}, warn: (line: string) => warnings.push(line) },
				}),
			).resolves.toBe(0);
		} finally {
			process.chdir(originalCwd);
		}
		const labels = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(labels).toEqual({
			kind: "golden-labels",
			version: 1,
			source_pool: poolFile,
			queries: [
				{
					query: "query-a.json",
					prompt: "prompt a",
					difficulty: "hard",
					primary: "older-a.json",
					labels: ["older-a.json", "older-b.json"],
				},
			],
		});
		expect(warnings).toEqual([
			"Primary label auto-selected for query-a.json: older-a.json was marked (primary) without [x]",
		]);
	});

	it("accepts uppercase checked boxes", () => {
		expect(
			parseWorksheetSelections("# Golden worksheet\n\n## 1. query-a.json\n\n- [X] older-a.json\n").get(
				"query-a.json",
			)?.labels,
		).toEqual(["older-a.json"]);
	});

	it("warns when checkbox-like candidate lines cannot be parsed", () => {
		expect(
			parseWorksheetSelections("# Golden worksheet\n\n## 1. query-a.json\n\n- [yes] older-a.json\n").get(
				"query-a.json",
			)?.warnings,
		).toEqual(["Worksheet checkbox line could not be parsed for query-a.json: - [yes] older-a.json"]);
	});

	// claim: issue164-SC-5/re-baselined-artifact-records-snapshot-hash/ingest-with-a-corpus-flag-records-a-deterministic-hash-that-changes-with-corpus-content
	it("SC-5: ingest with --corpus records a deterministic snapshot hash; without the flag the field is absent", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-ingest-snapshot-hash-test-"));
		dirs.push(root);
		const poolFile = path.join(root, "golden-pool.local.json");
		const worksheetFile = path.join(root, "golden-worksheet.local.md");
		const outFile = path.join(root, "golden-labels.local.json");
		const corpusDir = path.join(root, "snapshot");
		const roundsDir = path.join(corpusDir, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(
			poolFile,
			JSON.stringify({
				kind: "golden-pool",
				version: 1,
				corpus: "snapshot",
				source_pool: poolFile,
				queries: [
					{
						query: "query-a.json",
						prompt: "prompt a",
						difficulty: "hard",
						mode: "hybrid",
						candidates: [{ file: "older-a.json", excerpt: "older a" }],
					},
				],
			}),
		);
		fs.writeFileSync(worksheetFile, "# Golden worksheet\n\n## 1. query-a.json\n\n- [x] older-a.json (primary)\n");
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ userPrompt: "alpha round text" }));
		fs.writeFileSync(
			path.join(corpusDir, "chain-read-stats.json"),
			JSON.stringify({ version: 2, positionScores: [] }),
		);
		const runIngest = (extraArgs: string[] = []) =>
			runIngestGoldenLabels({
				args: ["--pool", poolFile, "--worksheet", worksheetFile, "--out", outFile, ...extraArgs],
				stdout: { log: () => {}, warn: () => {} },
			});

		await expect(runIngest(["--corpus", corpusDir])).resolves.toBe(0);
		const first = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(first.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
		// Determinism: identical corpus content hashes identically.
		await expect(runIngest(["--corpus", corpusDir])).resolves.toBe(0);
		expect(JSON.parse(fs.readFileSync(outFile, "utf-8")).snapshot_hash).toBe(first.snapshot_hash);

		// Corpus content changes ⇒ hash changes.
		fs.writeFileSync(path.join(roundsDir, "b.json"), JSON.stringify({ userPrompt: "second round" }));
		await expect(runIngest(["--corpus", corpusDir])).resolves.toBe(0);
		expect(JSON.parse(fs.readFileSync(outFile, "utf-8")).snapshot_hash).not.toBe(first.snapshot_hash);

		// Mode taxonomy rides along with the re-baseline.
		expect(JSON.parse(fs.readFileSync(outFile, "utf-8")).queries[0].mode).toBe("hybrid");

		// No --corpus ⇒ no snapshot_hash key (legacy behavior unchanged).
		await expect(runIngest()).resolves.toBe(0);
		expect(JSON.parse(fs.readFileSync(outFile, "utf-8"))).not.toHaveProperty("snapshot_hash");
	});

	it("R1.F4: snapshot hash excludes derived index artifacts (decision 029)", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-ingest-derived-hash-test-"));
		dirs.push(root);
		const poolFile = path.join(root, "golden-pool.local.json");
		const worksheetFile = path.join(root, "golden-worksheet.local.md");
		const outFile = path.join(root, "golden-labels.local.json");
		const corpusDir = path.join(root, "snapshot");
		const roundsDir = path.join(corpusDir, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(
			poolFile,
			JSON.stringify({
				kind: "golden-pool",
				version: 1,
				corpus: "snapshot",
				source_pool: poolFile,
				queries: [
					{
						query: "query-a.json",
						prompt: "prompt a",
						difficulty: "hard",
						candidates: [{ file: "older-a.json", excerpt: "older a" }],
					},
				],
			}),
		);
		fs.writeFileSync(worksheetFile, "# Golden worksheet\n\n## 1. query-a.json\n\n- [x] older-a.json (primary)\n");
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ userPrompt: "alpha round text" }));

		const runIngest = () =>
			runIngestGoldenLabels({
				args: ["--pool", poolFile, "--worksheet", worksheetFile, "--out", outFile, "--corpus", corpusDir],
				stdout: { log: () => {}, warn: () => {} },
			});

		await expect(runIngest()).resolves.toBe(0);
		const before = JSON.parse(fs.readFileSync(outFile, "utf-8")).snapshot_hash;
		// Derived artifacts must not change the snapshot hash.
		fs.writeFileSync(path.join(roundsDir, "index.cowork"), "vector-row-data");
		fs.writeFileSync(path.join(roundsDir, "index.bm25.cowork.json"), JSON.stringify({ documents: {} }));
		fs.writeFileSync(path.join(roundsDir, "index-tools.cowork.fulltext.csv"), "tool,row,data");
		await expect(runIngest()).resolves.toBe(0);
		expect(JSON.parse(fs.readFileSync(outFile, "utf-8")).snapshot_hash).toBe(before);
		// Round content still participates.
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ userPrompt: "alpha round text changed" }));
		await expect(runIngest()).resolves.toBe(0);
		expect(JSON.parse(fs.readFileSync(outFile, "utf-8")).snapshot_hash).not.toBe(before);
	});

	// claim: issue167-SC-1/ingest-warns-and-skips-a-tool-mode-entry-without-tool-query/the-warned-entry-is-omitted-from-the-artifact-while-the-remaining-queries-ingest-and-the-command-exits-zero
	it("SC-1: a tool-mode pool entry without tool_query is warned about, omitted from the artifact, and ingest still exits 0", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-ingest-tool-query-test-"));
		dirs.push(root);
		const poolFile = path.join(root, "golden-pool.local.json");
		const worksheetFile = path.join(root, "golden-worksheet.local.md");
		const outFile = path.join(root, "golden-labels.local.json");
		const warnings: string[] = [];
		fs.mkdirSync(path.dirname(poolFile), { recursive: true });
		fs.writeFileSync(
			poolFile,
			JSON.stringify({
				kind: "golden-pool",
				version: 1,
				corpus: "snapshot-a",
				source_pool: poolFile,
				queries: [
					{
						query: "query-a.json",
						prompt: "prompt a",
						difficulty: "hard",
						candidates: [{ file: "older-a.json", excerpt: "older a excerpt" }],
					},
					{
						query: "query-b.json",
						prompt: "prompt b",
						difficulty: "hard",
						mode: "tool",
						candidates: [{ file: "older-b.json", excerpt: "older b excerpt" }],
					},
				],
			}),
		);
		fs.writeFileSync(
			worksheetFile,
			"# Golden worksheet\n\n## 1. query-a.json\n\n- [x] older-a.json (primary)\n\n## 2. query-b.json\n\n- [x] older-b.json\n",
		);

		const originalCwd = process.cwd();
		try {
			process.chdir(root);
			await expect(
				runIngestGoldenLabels({
					args: ["--pool", poolFile, "--worksheet", worksheetFile, "--out", outFile],
					stdout: { log: () => {}, warn: (warning: string) => warnings.push(warning) },
				}),
			).resolves.toBe(0);
		} finally {
			process.chdir(originalCwd);
		}

		const labels = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(labels.queries.map((query: { query: string }) => query.query)).toEqual(["query-a.json"]);
		expect(warnings.some((warning) => warning.includes("query-b.json") && warning.includes("tool_query"))).toBe(true);
	});

	it("rejects multiple primary labels for one query", () => {
		expect(() =>
			parseWorksheetSelections(
				"# Golden worksheet\n\n## 1. query-a.json\n\n- [x] older-a.json (primary)\n- [x] older-b.json (primary)\n",
			),
		).toThrow("Worksheet has multiple primary labels for query-a.json");
	});
	// claim: golden-165-SC-10/two-tier-workflow-separates-expanded-and-frozen-artifacts/a-new-tier-recipe-run-leaves-the-frozen-anchor-files-byte-identical-while-declared-modes-and-tool-queries-survive-ingestion
	it("SC-10: expanded-tier paths are separate from the frozen defaults, and declared modes/tool queries survive ingestion", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-two-tier-test-"));
		dirs.push(root);

		// Frozen-tier artifacts at their default locations, with known bytes.
		const frozenPool = path.join(root, "docs", "eval", "golden-pool.local.json");
		const frozenWorksheet = path.join(root, "docs", "eval", "golden-worksheet.local.md");
		const frozenLabels = path.join(root, "docs", "eval", "golden-labels.local.json");
		const frozenBaseline = path.join(root, "docs", "eval", "golden-eval.local.json");
		fs.mkdirSync(path.dirname(frozenPool), { recursive: true });
		const frozenPoolContent = JSON.stringify({
			kind: "golden-pool",
			version: 1,
			corpus: "frozen-snapshot",
			source_pool: frozenPool,
			queries: [],
		});
		const frozenWorksheetContent = "# Golden worksheet\n\nSource pool: frozen\n";
		const frozenLabelsContent = JSON.stringify({
			kind: "golden-labels",
			version: 1,
			source_pool: frozenPool,
			queries: [],
		});
		fs.writeFileSync(frozenPool, frozenPoolContent);
		fs.writeFileSync(frozenWorksheet, frozenWorksheetContent);
		fs.writeFileSync(frozenLabels, frozenLabelsContent);
		fs.writeFileSync(frozenBaseline, JSON.stringify({ note: "committed-adjacent frozen report" }));
		const frozenBytes = new Map(
			[frozenPool, frozenWorksheet, frozenLabels, frozenBaseline].map((file) => [file, fs.readFileSync(file)]),
		);

		// Expanded-tier pool with declared modes + a tool query, at the separate
		// expanded paths the expanded recipes use.
		const poolFile = path.join(root, "docs", "eval", "golden-pool.expanded.local.json");
		const worksheetFile = path.join(root, "docs", "eval", "golden-worksheet.expanded.local.md");
		const outFile = path.join(root, "docs", "eval", "golden-labels.expanded.local.json");
		const corpusDir = path.join(root, "sampled-corpus");
		const roundsDir = path.join(corpusDir, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		fs.writeFileSync(
			poolFile,
			JSON.stringify({
				kind: "golden-pool",
				version: 1,
				corpus: "sampled-corpus",
				source_pool: poolFile,
				queries: [
					{
						query: "query-a.json",
						prompt: "prompt a",
						difficulty: "hard",
						mode: "hybrid",
						candidates: [{ file: "older-a.json", excerpt: "older a" }],
					},
					{
						query: "query-b.json",
						prompt: "prompt b",
						difficulty: "tool",
						mode: "tool",
						tool_query: "ssh prod-db-2",
						candidates: [{ file: "older-b.json", excerpt: "older b" }],
					},
				],
			}),
		);
		fs.writeFileSync(
			worksheetFile,
			"# Golden worksheet\n\n## 1. query-a.json\n\n- [x] older-a.json (primary)\n\n## 2. query-b.json\n\n- [x] older-b.json\n",
		);
		fs.writeFileSync(path.join(roundsDir, "a.json"), JSON.stringify({ userPrompt: "sampled round text" }));

		// The expanded recipe defaults point at expanded paths (parsed from the justfile).
		const justfile = fs.readFileSync(new URL("../justfile", import.meta.url), "utf8");
		const ingestHeader = justfile.match(/^ingest-labels-expanded ([^:\n]*):$/m)?.[1] ?? "";
		expect(ingestHeader).toContain('pool="docs/eval/golden-pool.expanded.local.json"');
		expect(ingestHeader).toContain('worksheet="docs/eval/golden-worksheet.expanded.local.md"');
		expect(ingestHeader).toContain('out="docs/eval/golden-labels.expanded.local.json"');

		const originalCwd = process.cwd();
		try {
			process.chdir(root);
			await expect(
				runIngestGoldenLabels({
					args: ["--pool", poolFile, "--worksheet", worksheetFile, "--out", outFile, "--corpus", corpusDir],
					stdout: { log: () => {}, warn: () => {} },
				}),
			).resolves.toBe(0);
		} finally {
			process.chdir(originalCwd);
		}

		// Declared modes and tool queries survive ingestion.
		const labels = JSON.parse(fs.readFileSync(outFile, "utf-8"));
		expect(labels.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(labels.queries.map((query: { query: string }) => query.query)).toEqual(["query-a.json", "query-b.json"]);
		expect(labels.queries[0].mode).toBe("hybrid");
		expect(labels.queries[1].mode).toBe("tool");
		expect(labels.queries[1].tool_query).toBe("ssh prod-db-2");

		// Falsifier: the new-tier run leaves every frozen anchor file byte-identical.
		for (const [file, bytes] of frozenBytes) {
			expect(fs.readFileSync(file), file).toEqual(bytes);
		}
	});
});
