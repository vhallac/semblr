import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeContentHash } from "../lib/hash.ts";
import { ownSqliteArtifactPath } from "../lib/index-sqlite.ts";
import { appendIndexRowsToSqlite, readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import { runDigestAll } from "./digest-all.ts";

// The short-prompt drop is shared-core policy (lib/embed-round.ts, covered in
// lib/embed-round.test.ts and lib/session-backfill.test.ts). The redrive tests
// below target clip, row, and marker mechanics, so keep fixture prompts
// embeddable unless a test opts into the documented default threshold.
process.env.RELEVANCE_LIST_MIN_WORDS = "1";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-digest-all-test-"));
	dirs.push(dir);
	return dir;
}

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

/**
 * Real filesystem with `writeFileSync`/`renameSync`/`readFileSync` recorded, so
 * a test can assert write ordering/atomicity and whole-store read counts while
 * every other call passes through.
 */
function spyFs(): {
	fsImpl: typeof fs;
	writes: string[];
	renames: Array<[string, string]>;
	reads: string[];
	opens: string[];
} {
	const writes: string[] = [];
	const renames: Array<[string, string]> = [];
	const reads: string[] = [];
	const opens: string[] = [];
	const fdPaths = new Map<number, string>();
	const fsImpl = {
		...fs,
		writeFileSync: ((p: fs.PathLike, data: unknown, opts?: unknown) => {
			writes.push(String(p));
			return (fs.writeFileSync as (...a: unknown[]) => void)(p, data, opts);
		}) as typeof fs.writeFileSync,
		renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
			renames.push([String(from), String(to)]);
			return fs.renameSync(from, to);
		}) as typeof fs.renameSync,
		readFileSync: ((p: fs.PathLike, opts?: unknown) => {
			reads.push(String(p));
			return (fs.readFileSync as (...a: unknown[]) => unknown)(p, opts);
		}) as typeof fs.readFileSync,
		// The importer's chunked legacy-CSV reader reads with openSync/readSync,
		// not readFileSync — map the fd back to its path so full-index reads are
		// observable through the same `reads` list.
		openSync: ((p: fs.PathLike, flags?: unknown, mode?: unknown) => {
			const fd = (fs.openSync as (...a: unknown[]) => number)(p, flags, mode);
			fdPaths.set(fd, String(p));
			opens.push(String(p));
			return fd;
		}) as typeof fs.openSync,
		readSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
			const p = fdPaths.get(fd);
			if (p !== undefined) reads.push(p);
			return fs.readSync(fd, buffer, offset, length, position);
		}) as typeof fs.readSync,
	} as typeof fs;
	return { fsImpl, writes, renames, reads, opens };
}

/**
 * Count whole-index SQL operations while `fn` runs — the SQLite form of the
 * fs-level open/rename counters these fixtures used (#139/#142): a full-row
 * SELECT is one whole-index load, a `DELETE FROM index_rows` is one
 * wholesale rewrite.
 */
async function withIndexSqlCount<T>(
	fn: () => Promise<T>,
): Promise<{ result: T; indexReads: number; indexWrites: number }> {
	const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
	const result = await fn();
	const sqls = prepare.mock.calls.map(([sql]) => String(sql));
	prepare.mockRestore();
	return {
		result,
		indexReads: sqls.filter((sql) => sql.includes("SELECT file_path, model, vector, embedding_input_hash")).length,
		// The wholesale rewrite prepares its upsert exactly once per rewrite
		// (the DELETE runs through exec, which the prepare spy cannot see).
		indexWrites: sqls.filter((sql) => sql.includes("ON CONFLICT")).length,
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

describe("digest-all load-sensitive script", () => {
	/**
	 * Issue #142 regression fixture: N round files whose index rows were written
	 * with a stale embedding model, plus one orphan row whose round file does
	 * not exist. digest-all must reindex every mismatched round with a constant
	 * number of full-index reads and full-index writes, preserve the orphan
	 * with its original model, and converge on a second run (no re-embedding,
	 * no rewrite, byte-identical index).
	 */
	async function runModelChangeFixture(roundCount: number): Promise<{
		indexPath: string;
		indexReads: number;
		indexWrites: number;
		embeddingCalls: number;
		indexBytes: string;
		secondRun: { embeddingCalls: number; indexWrites: number; indexBytes: string };
	}> {
		const root = tmpDir();
		const sessionsDir = tmpDir(); // no session files: force the rounds-dir sweep
		const roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		const indexPath = ownSqliteArtifactPath(roundsDir);

		const oldModel = "old-model";
		const seedRows: Array<{ filePath: string; vector: number[]; model: string }> = [
			// Orphan: points at a round file that never exists. Must survive the
			// reindex with its original vector AND its original model (F1 guard).
			{ filePath: "unrelated.json:prompt", vector: [7, 7], model: oldModel },
		];
		const vectors: number[][] = [];
		for (let i = 0; i < roundCount; i++) {
			const userPrompt = `Stale model round ${i} with a distinct prompt body.`;
			const responseSequence = `Stale model round ${i} with a distinct response body.`;
			const roundFile = `${computeContentHash(userPrompt, responseSequence, [])}.json`;
			fs.writeFileSync(
				path.join(roundsDir, roundFile),
				JSON.stringify({ userPrompt, responseSequence, toolCalls: [], recovered: true }),
			);
			seedRows.push(
				{ filePath: `${roundFile}:prompt`, vector: [i, 0], model: oldModel },
				{ filePath: `${roundFile}:response`, vector: [0, i], model: oldModel },
			);
			// prompt, response, combined — one embedding fetch each per round.
			vectors.push([i + 1, 0], [0, i + 1], [i + 1, i + 1]);
		}
		appendIndexRowsToSqlite(roundsDir, seedRows);

		const requests: unknown[] = [];
		const { fsImpl } = spyFs();
		const first = await withIndexSqlCount(() =>
			runDigestAll({
				sessionsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl: embeddingFetch(vectors, requests),
				fsImpl,
				stdout: logger().out,
				stderr: logger().err,
			}),
		);
		expect(first.result).toBe(0);
		const indexBytes = JSON.stringify(readIndexSqliteRows(indexPath));

		// Second run: everything is current-model, so nothing re-embeds and the
		// batch must not dirty the index — the rows stay exactly as run 1 left
		// them (the run skips the flush entirely).
		const secondRequests: unknown[] = [];
		const second = spyFs();
		const secondSql = await withIndexSqlCount(() =>
			runDigestAll({
				sessionsDir,
				roundsDir,
				apiKey: "key",
				fetchImpl: embeddingFetch([], secondRequests),
				fsImpl: second.fsImpl,
				stdout: logger().out,
				stderr: logger().err,
			}),
		);
		expect(secondSql.result).toBe(0);

		return {
			indexPath,
			// One full-index load = one full-row SELECT on the store; the flush's
			// baseline re-read is the second.
			indexReads: first.indexReads,
			indexWrites: first.indexWrites,
			embeddingCalls: requests.length,
			indexBytes,
			secondRun: {
				embeddingCalls: secondRequests.length,
				indexWrites: secondSql.indexWrites,
				indexBytes: JSON.stringify(readIndexSqliteRows(indexPath)),
			},
		};
	}

	it("model-change reindex keeps full index reads/writes flat in N, preserves orphans, and converges (#142)", async () => {
		const small = await runModelChangeFixture(2);
		const medium = await runModelChangeFixture(4);
		const large = await runModelChangeFixture(8);

		// O(1) evidence: whole-index loads stay constant in N — one for the
		// initial in-memory load (issue #139) and one for the final rewrite's
		// baseline re-read that merges rows appended during the sweep (decision
		// 005). The trailing summary count comes from the in-memory rows, so it
		// costs no extra full-index read. The two writes are the one-time legacy
		// import marker (R2.F2: a no-source first write commits the marker —
		// once per host, flat in N) plus the one wholesale rewrite.
		expect(small.indexReads).toBe(2);
		expect(medium.indexReads).toBe(2);
		expect(large.indexReads).toBe(2);
		expect(small.indexWrites).toBe(2);
		expect(medium.indexWrites).toBe(2);
		expect(large.indexWrites).toBe(2);

		// Every mismatched round is still re-embedded (3 vectors per round) — the
		// I/O got cheaper, not the work.
		expect(large.embeddingCalls).toBe(24);

		// The orphan row survives the rewrite with its original vector AND its
		// original (stale) model — a re-stamp would be a cross-model relabel (F1).
		const orphan = readIndexSqliteRows(large.indexPath).find((e) => e.filePath === "unrelated.json:prompt");
		expect(orphan).toEqual({ vector: [7, 7], filePath: "unrelated.json:prompt", model: "old-model" });

		// Second run converges: zero embedding calls, no index rewrite, and the
		// stored rows are identical to what run 1 produced.
		expect(large.secondRun.embeddingCalls).toBe(0);
		expect(large.secondRun.indexWrites).toBe(0);
		expect(large.secondRun.indexBytes).toBe(large.indexBytes);
	});
});
