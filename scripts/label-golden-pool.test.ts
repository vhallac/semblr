import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatResponseLike, GoldenJudge } from "../lib/golden-judge.ts";
import type { RoundData } from "../lib/round-data.ts";
import type { GoldenPoolFile } from "./build-golden-pool.ts";
import { mapWithConcurrency, runLabelGoldenPool } from "./label-golden-pool.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-label-golden-pool-test-"));
	dirs.push(dir);
	return dir;
}

function round(userPrompt: string, responseSequence: string): RoundData {
	return { userPrompt, responseSequence, turnIndex: 0 };
}

interface Fixture {
	corpusDir: string;
	poolFile: string;
	outFile: string;
	reportFile: string;
}

function setupFixture(root: string): Fixture {
	const corpusDir = path.join(root, "snapshot");
	const roundsDir = path.join(corpusDir, "rounds");
	fs.mkdirSync(roundsDir, { recursive: true });
	fs.writeFileSync(path.join(roundsDir, "q1.json"), JSON.stringify(round("query one", "query response")));
	fs.writeFileSync(path.join(roundsDir, "c1.json"), JSON.stringify(round("candidate one", "candidate response")));
	fs.writeFileSync(path.join(roundsDir, "c2.json"), JSON.stringify(round("candidate two", "candidate response")));

	const pool: GoldenPoolFile = {
		kind: "golden-pool",
		version: 1,
		corpus: "snapshot",
		source_pool: "pool.json",
		queries: [
			{
				query: "q1.json",
				prompt: "query one",
				difficulty: "hard",
				candidates: [
					{ file: "c1.json", excerpt: "one" },
					{ file: "c2.json", excerpt: "two" },
				],
			},
		],
	};
	const poolFile = path.join(root, "pool.json");
	fs.writeFileSync(poolFile, JSON.stringify(pool));
	return {
		corpusDir,
		poolFile,
		outFile: path.join(root, "worksheet.md"),
		reportFile: path.join(root, "report.json"),
	};
}

const fakeJudge: GoldenJudge = async (_query, candidates) =>
	candidates.map((candidate) => ({
		file: candidate.file,
		relevant: candidate.file === "c1.json",
		reason: candidate.file === "c1.json" ? "same thread" : "unrelated",
	}));

describe("mapWithConcurrency", () => {
	it("preserves input order and limits in-flight calls", async () => {
		let inFlight = 0;
		let peak = 0;
		const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 1));
			inFlight--;
			return item * 10;
		});
		expect(results).toEqual([10, 20, 30, 40, 50]);
		expect(peak).toBeLessThanOrEqual(2);
	});
});

describe("runLabelGoldenPool", () => {
	it("pre-fills the worksheet and writes the verdict report", async () => {
		const fixture = setupFixture(tmpDir());
		const code = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			judge: fakeJudge,
			stdout: { log: () => {}, warn: () => {} },
		});
		expect(code).toBe(0);

		const worksheet = fs.readFileSync(fixture.outFile, "utf-8");
		expect(worksheet).toContain("- [x] c1.json");
		expect(worksheet).toContain("- [ ] c2.json");

		const report = JSON.parse(fs.readFileSync(fixture.reportFile, "utf-8"));
		expect(report.kind).toBe("golden-judge-report");
		expect(report.queries[0].candidates).toEqual([
			{ file: "c1.json", relevant: true, reason: "same thread" },
			{ file: "c2.json", relevant: false, reason: "unrelated" },
		]);
	});

	it("judges only the first N queries when limited", async () => {
		const fixture = setupFixture(tmpDir());
		const pool = JSON.parse(fs.readFileSync(fixture.poolFile, "utf-8")) as GoldenPoolFile;
		pool.queries.push({
			query: "q1.json",
			prompt: "query two",
			difficulty: "hard",
			candidates: [{ file: "c2.json", excerpt: "two" }],
		});
		fs.writeFileSync(fixture.poolFile, JSON.stringify(pool));

		const judge = vi.fn(fakeJudge);
		await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			limit: 1,
			judge,
			stdout: { log: () => {}, warn: () => {} },
		});
		expect(judge).toHaveBeenCalledTimes(1);
	});

	it("returns 1 when the corpus rounds directory is missing", async () => {
		const root = tmpDir();
		const code = await runLabelGoldenPool({
			corpusDir: path.join(root, "nope"),
			poolFile: path.join(root, "pool.json"),
			outFile: path.join(root, "worksheet.md"),
			reportFile: path.join(root, "report.json"),
			judge: fakeJudge,
			stderr: { error: () => {} },
		});
		expect(code).toBe(1);
	});

	it("returns 1 when the pool is missing", async () => {
		const fixture = setupFixture(tmpDir());
		const code = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: path.join(path.dirname(fixture.poolFile), "missing.json"),
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			judge: fakeJudge,
			stderr: { error: () => {} },
		});
		expect(code).toBe(1);
	});

	it("returns 1 with usage when no corpus is supplied", async () => {
		const code = await runLabelGoldenPool({
			args: [],
			judge: fakeJudge,
			stderr: { error: () => {} },
		});
		expect(code).toBe(1);
	});

	it("records a judge failure as unjudged instead of manufacturing labels", async () => {
		const fixture = setupFixture(tmpDir());
		const code = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			judge: async () => {
				throw new Error("model down");
			},
			stdout: { log: () => {}, warn: () => {} },
			stderr: { error: () => {} },
		});
		expect(code).toBe(1);
		const worksheet = fs.readFileSync(fixture.outFile, "utf-8");
		expect(worksheet).toContain("- [ ] c1.json");
		expect(worksheet).toContain("- [ ] c2.json");
		const report = JSON.parse(fs.readFileSync(fixture.reportFile, "utf-8"));
		expect(report.queries[0].candidates).toEqual([
			{ file: "c1.json", relevant: false, reason: "judge error: model down" },
			{ file: "c2.json", relevant: false, reason: "judge error: model down" },
		]);
	});

	it("reuses judged queries from a merge report without re-calling the judge", async () => {
		const fixture = setupFixture(tmpDir());
		await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			judge: fakeJudge,
			stdout: { log: () => {}, warn: () => {} },
		});

		const judge = vi.fn(fakeJudge);
		const code = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			mergeFile: fixture.reportFile,
			judge,
			stdout: { log: () => {}, warn: () => {} },
		});
		expect(code).toBe(0);
		expect(judge).not.toHaveBeenCalled();
	});

	it("re-judges a query whose merge report entry carries a judge error", async () => {
		const fixture = setupFixture(tmpDir());
		const first = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			judge: async () => {
				throw new Error("down");
			},
			stdout: { log: () => {}, warn: () => {} },
			stderr: { error: () => {} },
		});
		expect(first).toBe(1);

		const judge = vi.fn(fakeJudge);
		const code = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			mergeFile: fixture.reportFile,
			judge,
			stdout: { log: () => {}, warn: () => {} },
		});
		expect(code).toBe(0);
		expect(judge).toHaveBeenCalledTimes(1);
	});

	it("uses the default OpenRouter client when a judge is not injected", async () => {
		const fixture = setupFixture(tmpDir());
		const completion = (content: string): ChatResponseLike => ({
			ok: true,
			status: 200,
			text: async () => "",
			json: async () => ({ choices: [{ message: { content } }] }),
		});
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) =>
			completion(JSON.stringify({ verdicts: [{ id: 1, relevant: true, reason: "ok" }] })),
		);
		const code = await runLabelGoldenPool({
			corpusDir: fixture.corpusDir,
			poolFile: fixture.poolFile,
			outFile: fixture.outFile,
			reportFile: fixture.reportFile,
			apiKey: "test-key",
			baseUrl: "https://openrouter.ai/api/v1",
			model: "deepseek/deepseek-v4.1-flash",
			judgeDeps: { fetchImpl, sleep: async () => {} },
			stdout: { log: () => {}, warn: () => {} },
		});
		expect(code).toBe(0);
		const init = fetchImpl.mock.calls[0][1] as RequestInit;
		expect(JSON.parse(init.body as string).model).toBe("deepseek/deepseek-v4.1-flash");
	});
});
