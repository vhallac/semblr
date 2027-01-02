import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeRoundFileName } from "../lib/claude-code.ts";
import { encodeVectorIndexLine } from "../lib/index-io.ts";
import { ownSqliteArtifactPath } from "../lib/index-sqlite.ts";
import { CONVERTED_LEGACY_NAME } from "../lib/index-sqlite-adopt.ts";
import { expandIndexSqliteArtifact } from "../lib/index-sqlite-migrate.ts";
import { appendIndexRowToSqlite, readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import { isMainModule, runImportClaudeCode } from "./import-claude-code.ts";

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-import-claude-test-"));
	dirs.push(dir);
	return dir;
}
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function logger() {
	const stdout: string[] = [];
	const stderr: string[] = [];
	return {
		stdout,
		stderr,
		out: { log: (line: string) => stdout.push(line) },
		err: { error: (line: string) => stderr.push(line) },
	};
}

function line(value: unknown): string {
	return JSON.stringify(value);
}

function writeClaudeJsonl(filePath: string, entries: Array<Record<string, any>>): void {
	fs.writeFileSync(filePath, entries.map((e) => line({ timestamp: e.timestamp ?? 1000, ...e })).join("\n"));
}

function validUserEntry(overrides: Record<string, any> = {}): Record<string, any> {
	return {
		type: "user",
		timestamp: 1000,
		cwd: "/home/user",
		sessionId: "abc",
		gitBranch: "main",
		message: { role: "user", content: [{ type: "text", text: "User prompt" }] },
		...overrides,
	};
}

function RESPONSE(mm = false): string {
	return mm
		? "This is a sufficiently long assistant response. It has enough characters."
		: "Assistant response — long enough to pass the minimum length check.";
}

function validAssistantEntry(overrides: Record<string, any> = {}): Record<string, any> {
	return {
		type: "assistant",
		timestamp: 2000,
		message: { role: "assistant", content: [{ type: "text", text: RESPONSE() }] },
		...overrides,
	};
}

function embeddingFetch(vectors: number[][], requests: unknown[] = []): typeof fetch {
	return vi.fn(async (input, init) => {
		requests.push({
			input,
			method: init?.method,
			headers: init?.headers,
			body: JSON.parse(String(init?.body)),
		});
		return new Response(JSON.stringify({ data: [{ embedding: vectors.shift() ?? [1] }] }), { status: 200 });
	}) as typeof fetch;
}

describe("import-claude-code script", () => {
	it("reports missing API key when not in dry-run mode", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		writeClaudeJsonl(path.join(projectsDir, "test.jsonl"), [validUserEntry(), validAssistantEntry()]);

		const exitCode = await runImportClaudeCode({
			projectsDir,
			roundsDir: tmpDir(),
			dryRun: false,
			apiKey: "",
			stdout: logs.out,
			stderr: logs.err,
		});

		expect(exitCode).toBe(1);
		expect(logs.stderr).toContain("❌ OPENROUTER_API_KEY required");
	});

	it("dry-run counts rounds without writing or embedding", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();
		const indexPath = path.join(roundsDir, "index.csv");

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [
			validUserEntry({ cwd: "/home/user/project", gitBranch: "feature/x" }),
			validAssistantEntry(),
			validUserEntry({
				cwd: "/home/user/project2",
				message: { role: "user", content: [{ type: "text", text: "A different user prompt" }] },
			}),
			validAssistantEntry(),
		]);

		const fetchSpy = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				dryRun: true,
				fetchImpl: fetchSpy,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		expect(fetchSpy).not.toHaveBeenCalled();
		expect(fs.existsSync(indexPath)).toBe(false);
		if (fs.existsSync(roundsDir)) {
			expect(fs.readdirSync(roundsDir).filter((f) => f.endsWith(".json"))).toHaveLength(0);
		}
		expect(logs.stdout.join("\n")).toContain("📊 Parsed rounds: 2");
		expect(logs.stdout.join("\n")).toContain("📊 New rounds to import: 2");
	});

	it("writes round files and embeds prompt/response vectors", async () => {
		const root = tmpDir();
		const projectsDir = path.join(root, "projects");
		fs.mkdirSync(projectsDir, { recursive: true });
		const roundsDir = path.join(root, "rounds");
		const logs = logger();
		const requests: unknown[] = [];

		const userPrompt = "What is TypeScript?";
		const responseSequence = "TypeScript is a typed superset of JavaScript.";

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [
			validUserEntry({
				cwd: "/home/user/work",
				gitBranch: "main",
				message: { role: "user", content: [{ type: "text", text: userPrompt }] },
			}),
			validAssistantEntry({
				message: { role: "assistant", content: [{ type: "text", text: responseSequence }] },
			}),
		]);

		const fetchImpl = embeddingFetch(
			[
				[3, 4],
				[6, 8],
			],
			requests,
		);

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl,
				concurrency: 1,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		const roundFile = claudeRoundFileName({ userPrompt, responseSequence });
		expect(fs.existsSync(path.join(roundsDir, roundFile))).toBe(true);

		const writtenRound = JSON.parse(fs.readFileSync(path.join(roundsDir, roundFile), "utf-8"));
		expect(writtenRound.source).toBe("claude-code");
		expect(writtenRound.userPrompt).toBe(userPrompt);
		expect(writtenRound.responseSequence).toBe(responseSequence);
		expect(writtenRound.cwd).toBe("/home/user/work");
		expect(writtenRound.gitBranch).toBe("main");

		expect(readIndexSqliteRows(ownSqliteArtifactPath(roundsDir))).toEqual([
			{ vector: [0.6, 0.8], filePath: `${roundFile}:prompt`, model: "openai/text-embedding-3-small" },
			{ vector: [0.6, 0.8], filePath: `${roundFile}:response`, model: "openai/text-embedding-3-small" },
		]);

		expect(requests).toEqual([
			{
				input: "https://openrouter.ai/api/v1/embeddings",
				method: "POST",
				headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
				body: { model: "openai/text-embedding-3-small", input: userPrompt },
			},
			{
				input: "https://openrouter.ai/api/v1/embeddings",
				method: "POST",
				headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
				body: { model: "openai/text-embedding-3-small", input: responseSequence },
			},
		]);

		expect(logs.stdout.join("\n")).toContain("📂 Found 1 Claude Code JSONL files");
		expect(logs.stdout.join("\n")).toContain("📊 Parsed rounds: 1");
		expect(logs.stdout.join("\n")).toContain("✅ Done");
	});

	it("first write creates the own artifact with its import marker and adopts a legacy CSV (PR-174 R2.F1)", async () => {
		const root = tmpDir();
		const projectsDir = path.join(root, "projects");
		fs.mkdirSync(projectsDir, { recursive: true });
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		const logs = logger();

		// A legacy corpus the script's first write must never strand: before the
		// fix, the first appendRow created a bare artifact (no import_marker) and
		// every later ensureOwnIndexArtifact early-returned on the healthy check.
		fs.writeFileSync(
			path.join(roundsDir, "index.csv"),
			`${encodeVectorIndexLine([0.9, 0.8], "oldround.json:prompt", "m1")}\n`,
		);

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [validUserEntry(), validAssistantEntry()]);

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl: embeddingFetch([
					[0.1, 0.2],
					[0.3, 0.4],
				]),
				concurrency: 1,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		// The artifact the script created carries the import marker — not a bare
		// artifact.
		const db = new DatabaseSync(ownSqliteArtifactPath(roundsDir), { readOnly: true });
		try {
			expect(db.prepare("SELECT 1 AS present FROM import_marker WHERE id = 1").get()).toBeDefined();
		} finally {
			db.close();
		}

		// The legacy corpus was imported (its row is visible) and renamed out of
		// the read path.
		const filePaths = readIndexSqliteRows(ownSqliteArtifactPath(roundsDir))
			.map((row) => row.filePath)
			.sort();
		expect(filePaths).toContain("oldround.json:prompt");
		expect(fs.existsSync(path.join(roundsDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(roundsDir, CONVERTED_LEGACY_NAME))).toBe(true);
	});

	it("respects limit option", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();
		const requests: unknown[] = [];

		const entries: Record<string, any>[] = [];
		for (let i = 0; i < 5; i++) {
			entries.push(
				validUserEntry({
					message: { role: "user", content: [{ type: "text", text: `Prompt ${i}` }] },
				}),
				validAssistantEntry({
					message: {
						role: "assistant",
						content: [{ type: "text", text: `Response ${i} is long enough to pass the check.` }],
					},
				}),
			);
		}

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), entries);

		const fetchImpl = embeddingFetch(
			[
				[1, 0],
				[0, 1],
				[1, 1],
				[0, 0],
			],
			requests,
		);

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				limit: 2,
				apiKey: "key",
				fetchImpl,
				concurrency: 1,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		expect(logs.stdout.join("\n")).toContain("📊 Parsed rounds: 5");
		expect(logs.stdout.join("\n")).toContain("📊 New rounds to import: 2");
		expect(readIndexSqliteRows(ownSqliteArtifactPath(roundsDir))).toHaveLength(4); // 2 prompt + 2 response
	});

	it("skips already-indexed rounds on second run", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [
			validUserEntry({
				message: { role: "user", content: [{ type: "text", text: "Prompt A" }] },
			}),
			validAssistantEntry({
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Response A is the answer to Prompt A, long enough to pass." }],
				},
			}),
		]);

		const firstFetch = embeddingFetch(
			[
				[1, 0],
				[0, 1],
			],
			[],
		);

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl: firstFetch,
				concurrency: 1,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		expect(firstFetch).toHaveBeenCalledTimes(2);

		const secondLogs = logger();
		const secondFetch = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl: secondFetch,
				stdout: secondLogs.out,
				stderr: secondLogs.err,
			}),
		).resolves.toBe(0);

		expect(secondFetch).not.toHaveBeenCalled();
		expect(secondLogs.stdout.join("\n")).toContain("📊 New rounds to import: 0 (1 already indexed");
	});

	// claim: issue-182-SC-8/4/import-metadata-skip-preserves-idempotency
	// claim text: import metadata skip probes retain already-indexed behavior without reading vectors
	// claim: issue-182-BR-3/BVR-1/import-metadata-preserves-round-identity
	// claim text: metadata skip and count probes retain round file identity and model metadata
	it("uses metadata-only skip probes when a derived payload is missing", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();
		const userPrompt = "Existing metadata probe prompt";
		const responseSequence = "Existing metadata probe response is long enough to import.";
		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [
			validUserEntry({
				message: { role: "user", content: [{ type: "text", text: userPrompt }] },
			}),
			validAssistantEntry({
				message: { role: "assistant", content: [{ type: "text", text: responseSequence }] },
			}),
		]);
		const roundFile = claudeRoundFileName({ userPrompt, responseSequence });
		const indexPath = ownSqliteArtifactPath(roundsDir);
		appendIndexRowToSqlite(roundsDir, {
			filePath: `${roundFile}:prompt`,
			vector: [1],
			model: "openai/text-embedding-3-small",
		});
		expect(expandIndexSqliteArtifact(indexPath).schemaAdded).toBe(true);
		const db = new DatabaseSync(indexPath);
		try {
			db.prepare("UPDATE index_rows SET vector_blob = NULL WHERE file_path = ?").run(`${roundFile}:prompt`);
		} finally {
			db.close();
		}
		const fetchImpl = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runImportClaudeCode({ projectsDir, roundsDir, apiKey: "key", fetchImpl, stdout: logs.out, stderr: logs.err }),
		).resolves.toBe(0);

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(logs.stdout.join("\n")).toContain("📊 New rounds to import: 0 (1 already indexed");
	});

	it("skips sidechains by default", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [
			validUserEntry({
				message: { role: "user", content: [{ type: "text", text: "Main prompt — what does this do?" }] },
			}),
			validAssistantEntry(),
			{
				type: "user",
				timestamp: 3000,
				isSidechain: true,
				message: { role: "user", content: [{ type: "text", text: "Sidechain prompt" }] },
			},
			{
				type: "assistant",
				timestamp: 4000,
				isSidechain: true,
				message: { role: "assistant", content: [{ type: "text", text: "Sidechain response" }] },
			},
		]);

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				dryRun: true,
				includeSidechains: false,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		expect(logs.stdout.join("\n")).toContain("📊 Parsed rounds: 1");
	});

	it("handles JSONL parse errors gracefully", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();

		// Good file
		fs.writeFileSync(
			path.join(projectsDir, "good.jsonl"),
			[
				line(validUserEntry({ message: { role: "user", content: [{ type: "text", text: "Good prompt" }] } })),
				line(
					validAssistantEntry({
						message: {
							role: "assistant",
							content: [
								{ type: "text", text: "Good response — this is the helpful answer the assistant gave." },
							],
						},
					}),
				),
			].join("\n"),
		);
		// Corrupt file — parseClaudeCodeJsonl throws on invalid JSON, caught at file level
		fs.writeFileSync(path.join(projectsDir, "bad.jsonl"), "not valid json {{{\n");

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				dryRun: true,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		expect(logs.stdout.join("\n")).toContain("📊 Parsed rounds: 1");
		expect(logs.stdout.join("\n")).toContain("1 parse errors");
		expect(logs.stderr.some((l) => l.includes("⚠") && l.includes("bad.jsonl"))).toBe(true);
	});

	it("handles empty projects directory", async () => {
		const logs = logger();
		const projectsDir = tmpDir();
		const roundsDir = tmpDir();

		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				dryRun: true,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		expect(logs.stdout.join("\n")).toContain("📂 Found 0 Claude Code JSONL files");
		expect(logs.stdout.join("\n")).toContain("📊 New rounds to import: 0");
	});

	it("keeps existing round file byte-identical when the atomic write fails", async () => {
		const root = tmpDir();
		const projectsDir = path.join(root, "projects");
		fs.mkdirSync(projectsDir, { recursive: true });
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		const logs = logger();

		writeClaudeJsonl(path.join(projectsDir, "session.jsonl"), [validUserEntry(), validAssistantEntry()]);

		const roundFile = claudeRoundFileName({ userPrompt: "User prompt", responseSequence: RESPONSE() });
		const target = path.join(roundsDir, roundFile);
		const sentinel = JSON.stringify({ existing: true });
		fs.writeFileSync(target, sentinel);

		// Proxy over real fs so the stub still satisfies typeof fs while
		// failing every round-file write (disk full).
		const failingFs = new Proxy(fs, {
			get(t, prop, receiver) {
				if (prop === "writeFileSync") {
					return () => {
						throw new Error("disk full");
					};
				}
				return Reflect.get(t, prop, receiver);
			},
		});

		// The write failure is thrown before the per-round try (which guards
		// embedding/indexing), so the run rejects — matching digest-session's
		// failure-injection behavior.
		await expect(
			runImportClaudeCode({
				projectsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl: embeddingFetch([[1]]),
				concurrency: 1,
				stdout: logs.out,
				stderr: logs.err,
				fsImpl: failingFs as typeof fs,
			}),
		).rejects.toThrow("disk full");

		expect(fs.readFileSync(target, "utf-8")).toBe(sentinel);
		expect(fs.readdirSync(roundsDir).filter((name) => name.includes(".tmp."))).toEqual([]);
		expect(readIndexSqliteRows(ownSqliteArtifactPath(roundsDir))).toEqual([]);
	});

	it("detects direct CLI execution", () => {
		expect(isMainModule("file:///tmp/import-claude-code.ts", "/tmp/import-claude-code.ts")).toBe(true);
		expect(isMainModule("file:///tmp/import-claude-code.ts", "/tmp/other.ts")).toBe(false);
		expect(isMainModule("file:///tmp/import-claude-code.ts", undefined)).toBe(false);
	});
});
