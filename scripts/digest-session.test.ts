import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBm25Index, ownBm25IndexPath } from "../lib/bm25-index.ts";
import { computeContentHash } from "../lib/hash.ts";
import { encodeVectorIndexLine } from "../lib/index-io.ts";
import { ownSqliteArtifactPath } from "../lib/index-sqlite.ts";
import { expandIndexSqliteArtifact } from "../lib/index-sqlite-migrate.ts";
import { appendIndexRowToSqlite, countIndexSqliteRows, readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import { hashEmbeddingInput } from "../lib/round-capture.ts";
import { embed, isMainModule, normalize, runDigestSession } from "./digest-session.ts";

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-digest-session-test-"));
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

function writeSession(filePath: string, userPrompt: string, responseSequence: string): void {
	fs.writeFileSync(
		filePath,
		[
			line({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: userPrompt }] } }),
			line({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: responseSequence }] },
			}),
		].join("\n"),
	);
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

describe("digest-session script", () => {
	it("reports a missing session path without exiting the process", async () => {
		const logs = logger();

		await expect(runDigestSession({ stdout: logs.out, stderr: logs.err })).resolves.toBe(1);

		expect(logs.stderr).toEqual(["Usage: npx tsx scripts/digest-session.ts <session-file>"]);
		expect(logs.stdout).toEqual([]);

		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(runDigestSession({ stdout: logs.out })).resolves.toBe(1);
			expect(errorSpy).toHaveBeenCalledWith("Usage: npx tsx scripts/digest-session.ts <session-file>");
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("writes parsed rounds and embeds prompt/response vectors", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		const indexPath = ownSqliteArtifactPath(roundsDir);
		const userPrompt = `${"p".repeat(8100)}`;
		const responseSequence = `${"r".repeat(8100)}`;
		const requests: unknown[] = [];
		const logs = logger();
		writeSession(sessionFile, userPrompt, responseSequence);
		const fetchImpl = embeddingFetch(
			[
				[3, 4],
				[0, 0],
			],
			requests,
		);

		await expect(
			runDigestSession({ sessionFile, roundsDir, apiKey: "key", fetchImpl, stdout: logs.out, stderr: logs.err }),
		).resolves.toBe(0);

		const roundFile = `${computeContentHash(userPrompt, responseSequence, [])}.json`;
		expect(fs.existsSync(path.join(roundsDir, roundFile))).toBe(true);
		expect(readIndexSqliteRows(indexPath)).toEqual([
			{
				vector: [0.6, 0.8],
				filePath: `${roundFile}:prompt`,
				model: "openai/text-embedding-3-small",
				embeddingInputHash: hashEmbeddingInput("[REPEAT: 'p' × 8100]"),
			},
			{ vector: [0, 0], filePath: `${roundFile}:response`, model: "openai/text-embedding-3-small" },
		]);
		expect(requests).toEqual([
			{
				input: "https://openrouter.ai/api/v1/embeddings",
				method: "POST",
				headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
				body: { model: "openai/text-embedding-3-small", input: "[REPEAT: 'p' × 8100]" },
			},
			{
				input: "https://openrouter.ai/api/v1/embeddings",
				method: "POST",
				headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
				body: { model: "openai/text-embedding-3-small", input: "r".repeat(8000) },
			},
		]);
		expect(logs.stdout.join("\n")).toContain(`📂 Session: ${sessionFile}`);
		expect(logs.stdout.join("\n")).toContain("📊 Parsed 1 rounds");
		expect(logs.stdout.join("\n")).toContain("🔄 Embedding round 1/1");
		expect(logs.stdout.join("\n")).toContain("1 new rounds embedded, 0 already in index");

		const secondFetch = vi.fn(async () => new Response("should not be called")) as typeof fetch;
		await expect(
			runDigestSession({ sessionFile, roundsDir, apiKey: "key", fetchImpl: secondFetch, stdout: logs.out }),
		).resolves.toBe(0);

		expect(secondFetch).not.toHaveBeenCalled();
		expect(countIndexSqliteRows(indexPath)).toBe(2);
	});

	// claim: issue-182-SC-8/4/digest-session-metadata-skip-preserves-idempotency
	// claim text: digest-session metadata skip probes retain already-indexed behavior without reading vectors
	// claim: issue-182-BR-3/BVR-1/digest-session-metadata-preserves-round-identity
	// claim text: metadata skip and count probes retain round file identity and model metadata
	it("uses metadata-only skip and count probes when a derived payload is missing", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		writeSession(sessionFile, "metadata probe prompt", "metadata probe response");
		const roundFile = `${computeContentHash("metadata probe prompt", "metadata probe response", [])}.json`;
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
		const logs = logger();
		const fetchImpl = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runDigestSession({ sessionFile, roundsDir, apiKey: "key", fetchImpl, stdout: logs.out, stderr: logs.err }),
		).resolves.toBe(0);

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(logs.stdout.join("\n")).toContain("0 new rounds embedded, 1 already in index");
		expect(logs.stdout.join("\n")).toContain("1 vectors");
	});

	it("uses shared config for script rounds dir, embedding endpoint, model, and clipping", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const configuredRoundsDir = path.join(root, "configured-rounds");
		fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
		fs.writeFileSync(
			path.join(root, ".pi", "settings.json"),
			JSON.stringify({
				semblr: {
					roundsDir: "configured-rounds",
					embeddingModel: "configured-embedding-model",
					embeddingApiUrl: "https://embeddings.example/custom",
					embeddingMaxTokens: 4,
				},
			}),
		);
		writeSession(sessionFile, "123456", "abcdef");
		const requests: unknown[] = [];
		const fetchImpl = embeddingFetch([[1], [2]], requests);

		await expect(
			runDigestSession({
				sessionFile,
				apiKey: "key",
				fetchImpl,
				stdout: logger().out,
				configDeps: { cwd: root, agentDir: path.join(root, "agent"), env: {} },
			}),
		).resolves.toBe(0);

		const roundFile = `${computeContentHash("123456", "abcdef", [])}.json`;
		expect(fs.existsSync(path.join(configuredRoundsDir, roundFile))).toBe(true);
		// The prompt is clipped to the configured budget too (issue #107 F4): 6-char
		// prompt at embeddingMaxTokens 4 → "1234". The response clip is unchanged.
		expect(readIndexSqliteRows(ownSqliteArtifactPath(configuredRoundsDir))).toEqual([
			{
				vector: [1],
				filePath: `${roundFile}:prompt`,
				model: "configured-embedding-model",
				embeddingInputHash: hashEmbeddingInput("1234"),
			},
			{ vector: [1], filePath: `${roundFile}:response`, model: "configured-embedding-model" },
		]);
		expect(requests).toEqual([
			{
				input: "https://embeddings.example/custom",
				method: "POST",
				headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
				body: { model: "configured-embedding-model", input: "1234" },
			},
			{
				input: "https://embeddings.example/custom",
				method: "POST",
				headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
				body: { model: "configured-embedding-model", input: "abcd" },
			},
		]);
	});

	it("migrates stale round filenames before deciding a round is already indexed", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		const indexPath = path.join(roundsDir, "index.csv");
		fs.mkdirSync(roundsDir, { recursive: true });
		writeSession(sessionFile, "same prompt", "same response");
		fs.writeFileSync(
			path.join(roundsDir, "legacy.json"),
			JSON.stringify({ userPrompt: "same prompt", responseSequence: "same response", toolCalls: [] }),
		);
		// A legacy headerless index.csv: the run's first write adopts and
		// converts it (issue #158 A-2), then the migration renames its rows.
		fs.writeFileSync(indexPath, `${encodeVectorIndexLine([1], "legacy.json:prompt")}\n`);
		const logs = logger();
		const fetchImpl = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runDigestSession({
				sessionFile,
				roundsDir,
				apiKey: "key",
				fetchImpl,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		const roundFile = `${computeContentHash("same prompt", "same response", [])}.json`;
		expect(fs.existsSync(path.join(roundsDir, "legacy.json"))).toBe(false);
		expect(fs.existsSync(path.join(roundsDir, roundFile))).toBe(true);
		expect(readIndexSqliteRows(ownSqliteArtifactPath(roundsDir))).toEqual([
			{ filePath: `${roundFile}:prompt`, vector: [1] },
		]);
		expect(logs.stdout.join("\n")).toContain(`Migrated stale: legacy.json → ${roundFile}`);
		expect(logs.stdout.join("\n")).toContain("0 new rounds embedded, 1 already in index");
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("recovers from an interrupted migration transaction and keeps the committed state (D-015)", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		writeSession(sessionFile, "same prompt", "same response");
		fs.writeFileSync(
			path.join(roundsDir, "legacy.json"),
			JSON.stringify({ userPrompt: "same prompt", responseSequence: "same response", toolCalls: [] }),
		);
		const artifactPath = ownSqliteArtifactPath(roundsDir);
		appendIndexRowToSqlite(roundsDir, { filePath: "legacy.json:prompt", vector: [1] });

		// Simulate a process that died mid-migration: it began the rename
		// UPDATE, never committed, and the connection vanished. Journal replay
		// must discard the uncommitted mutation on the next open — the
		// committed state is what the run sees and migrates.
		const crashed = new DatabaseSync(artifactPath, { allowExtension: true });
		crashed.exec("BEGIN IMMEDIATE");
		crashed.exec("UPDATE index_rows SET file_path = 'ghost.json:prompt' WHERE file_path = 'legacy.json:prompt'");
		crashed.close();

		const logs = logger();
		const fetchImpl = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runDigestSession({
				sessionFile,
				roundsDir,
				apiKey: "key",
				fetchImpl,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		const roundFile = `${computeContentHash("same prompt", "same response", [])}.json`;
		const rows = readIndexSqliteRows(artifactPath);
		// The interrupted UPDATE is invisible; the migration renamed the real row.
		expect(rows).toEqual([{ filePath: `${roundFile}:prompt`, vector: [1] }]);
		expect(rows.some((row) => row.filePath.startsWith("ghost.json"))).toBe(false);
	});

	it("keeps a row another writer appended untouched by the stale-file migration (issue #158)", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		writeSession(sessionFile, "same prompt", "same response");
		fs.writeFileSync(
			path.join(roundsDir, "legacy.json"),
			JSON.stringify({ userPrompt: "same prompt", responseSequence: "same response", toolCalls: [] }),
		);
		const artifactPath = ownSqliteArtifactPath(roundsDir);
		appendIndexRowToSqlite(roundsDir, { filePath: "legacy.json:prompt", vector: [1] });
		// A live session appends its own row while the sweep is mid-flight: the
		// migration's atomic UPDATE only renames the stale prefix, so the live
		// row survives untouched (SQLite's write lock serializes the two).
		appendIndexRowToSqlite(roundsDir, { filePath: "live.json:prompt", vector: [7] });
		const logs = logger();
		const fetchImpl = vi.fn(async () => new Response("should not be called")) as typeof fetch;

		await expect(
			runDigestSession({
				sessionFile,
				roundsDir,
				apiKey: "key",
				fetchImpl,
				stdout: logs.out,
				stderr: logs.err,
			}),
		).resolves.toBe(0);

		const roundFile = `${computeContentHash("same prompt", "same response", [])}.json`;
		const rows = readIndexSqliteRows(artifactPath);
		expect(rows.map((row) => row.filePath)).toEqual([`live.json:prompt`, `${roundFile}:prompt`].sort());
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(fs.readdirSync(roundsDir).filter((f) => f.includes(".tmp.") || f.includes(".lock"))).toEqual([]);
	});

	// claim: issue-152/scripts-route-keyword-io-to-own-artifacts/routes-bm25-reads-and-writes-to-the-own-artifact-never-the-legacy-path
	// claim text: digest-session reads and writes BM25 only at the host's own artifact and never creates or writes index.bm25.json
	// scenario: digest-session ingests a session on a store without an own BM25 artifact — the legacy path is absent afterwards and the own path holds the rows
	it("routes bm25 reads and writes to the own artifact, never the legacy path", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		const userPrompt = "bm25 routing";
		const responseSequence = "bm25 response";
		writeSession(sessionFile, userPrompt, responseSequence);
		const logs = logger();
		const fetchImpl = embeddingFetch([
			[1, 0],
			[0, 1],
		]);

		await expect(
			runDigestSession({ sessionFile, roundsDir, apiKey: "key", fetchImpl, stdout: logs.out, stderr: logs.err }),
		).resolves.toBe(0);

		const legacyPath = path.join(roundsDir, "index.bm25.json");
		expect(fs.existsSync(legacyPath)).toBe(false);
		const ownPath = ownBm25IndexPath(roundsDir, os.hostname());
		expect(fs.existsSync(ownPath)).toBe(true);
		const roundFile = `${computeContentHash(userPrompt, responseSequence, [])}.json`;
		const index = loadBm25Index(ownPath);
		expect(Object.keys(index.documents)).toContain(roundFile);
	});

	// claim: issue-152/scripts-seed-bm25-from-legacy-in-digest-session/legacy-rows-outside-the-session-survive-the-adopt-on-flush
	// claim text: on a legacy-only store, digest-session's flushed own BM25 artifact is a superset of the legacy rows — rows for rounds not in the session survive
	// scenario: a legacy index.bm25.json holds a foreign round row; digest-session ingests a different session — the foreign row exists in the own artifact afterwards and the legacy path is gone
	it("seeds bm25 from the legacy artifact so foreign rows survive the flush", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		const foreignRoundFile = "foreign-round.json";
		fs.writeFileSync(
			path.join(roundsDir, "index.bm25.json"),
			JSON.stringify({
				version: 1,
				documentCount: 1,
				averageDocumentLength: 3,
				documents: {
					[foreignRoundFile]: { length: 3, termFrequencies: { foreign: 3 } },
				},
			}),
		);
		writeSession(sessionFile, "bm25 seed legacy", "bm25 seed response");
		const logs = logger();
		const fetchImpl = embeddingFetch([
			[1, 0],
			[0, 1],
		]);

		await expect(
			runDigestSession({ sessionFile, roundsDir, apiKey: "key", fetchImpl, stdout: logs.out, stderr: logs.err }),
		).resolves.toBe(0);

		expect(fs.existsSync(path.join(roundsDir, "index.bm25.json"))).toBe(false);
		const ownPath = ownBm25IndexPath(roundsDir, os.hostname());
		const index = loadBm25Index(ownPath);
		expect(Object.keys(index.documents)).toContain(foreignRoundFile);
		const roundFile = `${computeContentHash("bm25 seed legacy", "bm25 seed response", [])}.json`;
		expect(Object.keys(index.documents)).toContain(roundFile);
	});

	it("leaves round files byte-identical when the atomic write fails", async () => {
		const root = tmpDir();
		const sessionFile = path.join(root, "session.jsonl");
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		writeSession(sessionFile, "same prompt", "same response");
		const legacyPath = path.join(roundsDir, "legacy.json");
		const legacyData = { userPrompt: "same prompt", responseSequence: "same response", toolCalls: [] };
		fs.writeFileSync(legacyPath, JSON.stringify(legacyData));
		const legacyContent = fs.readFileSync(legacyPath, "utf8");
		const logs = logger();
		const fetchImpl = vi.fn(async () => new Response("should not be called")) as typeof fetch;
		const fsImpl = {
			writeFileSync: () => {
				throw new Error("disk full");
			},
			renameSync: fs.renameSync,
		};

		await expect(
			runDigestSession({ sessionFile, roundsDir, apiKey: "key", fetchImpl, stdout: logs.out, fsImpl }),
		).rejects.toThrow("disk full");

		const roundFile = `${computeContentHash("same prompt", "same response", [])}.json`;
		expect(fs.existsSync(path.join(roundsDir, roundFile))).toBe(false);
		expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyContent);
	});

	it("surfaces embedding setup and API failures", { tags: ["load"] }, async () => {
		await expect(embed("text", { apiKey: "" })).rejects.toThrow("OPENROUTER_API_KEY");

		const fetchImpl = vi.fn(async () => new Response("bad", { status: 500 })) as typeof fetch;
		await expect(embed("text", { apiKey: "key", fetchImpl })).rejects.toThrow("Embedding API error 500: bad");
	});

	it("uses environment and fetch defaults for embedding", async () => {
		const oldKey = process.env.OPENROUTER_API_KEY;
		const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [9] }] }))) as typeof fetch;
		const oldFetch = globalThis.fetch;
		process.env.OPENROUTER_API_KEY = "env-key";
		globalThis.fetch = fetchSpy;
		try {
			await expect(embed("text from env")).resolves.toEqual([9]);
		} finally {
			if (oldKey === undefined) delete process.env.OPENROUTER_API_KEY;
			else process.env.OPENROUTER_API_KEY = oldKey;
			globalThis.fetch = oldFetch;
		}
		expect(fetchSpy).toHaveBeenCalledWith(
			"https://openrouter.ai/api/v1/embeddings",
			expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer env-key" }) }),
		);
	});

	it("normalizes vectors and detects direct CLI execution", () => {
		expect(normalize([0, 0])).toEqual([0, 0]);
		expect(normalize([6, 8])).toEqual([0.6, 0.8]);
		expect(isMainModule("file:///tmp/digest-session.ts", "/tmp/digest-session.ts")).toBe(true);
		expect(isMainModule("file:///tmp/digest-session.ts", "/tmp/other.ts")).toBe(false);
		expect(isMainModule("file:///tmp/digest-session.ts", "")).toBe(false);
	});
});
