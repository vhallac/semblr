import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { appendIndexRowsToSqlite, readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import type { SemblrConfig } from "../lib/semblr-config.ts";
import { runSnapshot } from "./snapshot.ts";

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-snapshot-test-"));
	dirs.push(dir);
	return dir;
}
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function testConfig(root: string): SemblrConfig {
	const agentDir = path.join(root, "agent");
	const roundsDir = path.join(agentDir, "semblr", "rounds");
	return {
		agentDir,
		embeddingProvider: "openrouter",
		embeddingModel: "openai/text-embedding-3-small",
		embeddingMaxTokens: 8000,
		roundsDir,
		hostId: "test-host",
		groupThreshold: 0.77,
		minSimilarity: 0.3,
		embedTimeoutMs: 15_000,
		embedMaxRetries: 3,
		embedBackoffMs: 1000,
		hybridSemanticWeight: 0.7,
		summaryThresholdExtra: 40_000,
		contextPromptHeadChars: 260,
		contextPromptTailChars: 140,
		contextBudgetRatio: 0.08,
		contextRelevanceMaxEntries: 20,
		contextRecencyMaxEntries: 20,
		promptNoiseFenceMaxChars: 600,
		promptNoiseJsonMaxChars: 600,
		promptNoiseRepeatMaxChars: 200,
	};
}

describe("snapshot script", () => {
	it("copies rounds, index, stats, and sessions into a timestamped snapshot", async () => {
		const root = tmpDir();
		const config = testConfig(root);
		const semblrDir = path.dirname(config.roundsDir);
		const sessionFile = path.join(config.agentDir, "sessions", "--session-a", "rounds.jsonl");
		fs.mkdirSync(config.roundsDir, { recursive: true });
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		fs.writeFileSync(path.join(config.roundsDir, "round-a.json"), JSON.stringify({ userPrompt: "hello" }));
		// Issue #158 unit-017: the source index is the host's SQLite artifact.
		appendIndexRowsToSqlite(config.roundsDir, [{ vector: [1, 0, 0, 0], filePath: "round-a.json:prompt" }], {
			hostname: config.hostId,
		});
		fs.writeFileSync(path.join(semblrDir, "chain-read-stats.json"), JSON.stringify({ version: 2 }));
		fs.writeFileSync(sessionFile, "{}\n");

		const stdout: string[] = [];
		await expect(
			runSnapshot({
				config,
				now: new Date("2026-06-12T06:24:11.000Z"),
				stdout: { log: (line: string) => stdout.push(line) },
			}),
		).resolves.toBe(0);

		const snapshotDir = path.join(semblrDir, "snapshots", "corpus-2026-06-12T06-24-11-000Z");
		expect(stdout).toEqual([`Snapshot written to ${snapshotDir}`]);
		expect(fs.readFileSync(path.join(snapshotDir, "rounds", "round-a.json"), "utf-8")).toContain("hello");
		expect(fs.existsSync(path.join(snapshotDir, "rounds", `index.${config.hostId}.sqlite`))).toBe(true);
		expect(readIndexSqliteRows(path.join(snapshotDir, "rounds", `index.${config.hostId}.sqlite`))).toEqual([
			{ filePath: "round-a.json:prompt", vector: [1, 0, 0, 0] },
		]);
		expect(fs.readFileSync(path.join(snapshotDir, "chain-read-stats.json"), "utf-8")).toBe(
			JSON.stringify({ version: 2 }),
		);
		expect(fs.readFileSync(path.join(snapshotDir, "sessions", "--session-a", "rounds.jsonl"), "utf-8")).toBe("{}\n");
	});

	it("requires the configured rounds directory", async () => {
		const root = tmpDir();
		const config = testConfig(root);
		const stderr: string[] = [];

		await expect(runSnapshot({ config, stderr: { error: (line: string) => stderr.push(line) } })).resolves.toBe(1);

		expect(stderr).toEqual([`Source rounds directory does not exist: ${config.roundsDir}`]);
	});

	it("requires the configured index file", async () => {
		const root = tmpDir();
		const config = testConfig(root);
		const stderr: string[] = [];
		fs.mkdirSync(config.roundsDir, { recursive: true });
		// A legacy CSV shard alone is no longer an index (issue #158 unit-017):
		// the existence check recognizes SQLite artifacts, not only legacy CSV.
		fs.writeFileSync(path.join(config.roundsDir, "index.csv"), "vector,round-a.json:prompt\n");

		await expect(runSnapshot({ config, stderr: { error: (line: string) => stderr.push(line) } })).resolves.toBe(1);

		expect(stderr).toEqual([`Source index does not exist: ${path.join(config.roundsDir, "index.csv")}`]);
	});

	it("copies the whole artifact set of a store that has no legacy index.csv", async () => {
		const root = tmpDir();
		const config = testConfig(root);
		const semblrDir = path.dirname(config.roundsDir);
		fs.mkdirSync(config.roundsDir, { recursive: true });
		fs.writeFileSync(path.join(config.roundsDir, "round-a.json"), JSON.stringify({ userPrompt: "hello" }));
		appendIndexRowsToSqlite(config.roundsDir, [{ vector: [1, 0, 0, 0], filePath: "round-a.json:prompt" }], {
			hostname: "host-a",
		});
		appendIndexRowsToSqlite(config.roundsDir, [{ vector: [0, 1, 0, 0], filePath: "round-b.json:prompt" }], {
			hostname: "host-b",
		});

		const stdout: string[] = [];
		await expect(
			runSnapshot({
				config,
				now: new Date("2026-06-12T06:24:11.000Z"),
				stdout: { log: (line: string) => stdout.push(line) },
			}),
		).resolves.toBe(0);

		const snapshotDir = path.join(semblrDir, "snapshots", "corpus-2026-06-12T06-24-11-000Z");
		expect(readIndexSqliteRows(path.join(snapshotDir, "rounds", "index.host-a.sqlite"))).toEqual([
			{ filePath: "round-a.json:prompt", vector: [1, 0, 0, 0] },
		]);
		expect(readIndexSqliteRows(path.join(snapshotDir, "rounds", "index.host-b.sqlite"))).toEqual([
			{ filePath: "round-b.json:prompt", vector: [0, 1, 0, 0] },
		]);
	});

	it("copies committed WAL rows into standalone SQLite derivatives", async () => {
		const root = tmpDir();
		const config = testConfig(root);
		const semblrDir = path.dirname(config.roundsDir);
		fs.mkdirSync(config.roundsDir, { recursive: true });
		appendIndexRowsToSqlite(config.roundsDir, [{ vector: [1, 0, 0, 0], filePath: "round-a.json:prompt" }], {
			hostname: config.hostId,
		});
		const artifact = path.join(config.roundsDir, `index.${config.hostId}.sqlite`);
		const writer = new DatabaseSync(artifact);
		writer.exec("PRAGMA journal_mode=WAL");
		writer
			.prepare("INSERT INTO index_rows(file_path, label, model, vector) VALUES (?, '', '', ?)")
			.run("round-b.json:prompt", "[0,1,0,0]");
		const sourceBefore = fs.readFileSync(artifact);
		const walBefore = fs.readFileSync(`${artifact}-wal`);

		try {
			await expect(
				runSnapshot({
					config,
					now: new Date("2026-06-12T06:24:11.000Z"),
				}),
			).resolves.toBe(0);

			const snapshotDir = path.join(semblrDir, "snapshots", "corpus-2026-06-12T06-24-11-000Z");
			const snapshotArtifact = path.join(snapshotDir, "rounds", `index.${config.hostId}.sqlite`);
			const rows = readIndexSqliteRows(snapshotArtifact);
			expect(rows).toHaveLength(2);
			expect(rows).toContainEqual({ filePath: "round-a.json:prompt", vector: [1, 0, 0, 0] });
			expect(rows).toContainEqual({ filePath: "round-b.json:prompt", vector: [0, 1, 0, 0] });
			expect(fs.existsSync(`${snapshotArtifact}-wal`)).toBe(false);
			expect(fs.existsSync(`${snapshotArtifact}-shm`)).toBe(false);
			expect(fs.readFileSync(artifact)).toEqual(sourceBefore);
			expect(fs.readFileSync(`${artifact}-wal`)).toEqual(walBefore);
		} finally {
			writer.close();
		}
	});
});
