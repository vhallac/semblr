import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDigestAll } from "../scripts/digest-all.ts";
import { computeContentHash } from "./hash.ts";
import { ownSqliteArtifactPath } from "./index-sqlite.ts";
import { loadIndexSqliteMerged } from "./index-sqlite-query.ts";
import { appendIndexRowsToSqlite, readIndexSqliteRows } from "./index-sqlite-write.ts";
import { loadSemblrConfig } from "./semblr-config.ts";
import { buildCurrentModelRowPredicate } from "./session-backfill.ts";

/**
 * Two-host integration simulation (issue #149, issue #158): one temp rounds
 * directory shared by two hosts, each with its own SQLite embedding-index
 * artifact. The surviving anchors are the SQLite-era acceptance criteria:
 *
 * - a compaction (the `just index` sweep) on host A rewrites only host A's
 *   artifact; host B's artifact stays byte-identical (D-005/D-025);
 * - a round embedded by host B is not re-embedded by host A (D-010).
 *
 * The CSV-era anchors (legacy rename adoption, merged shard reads, per-shard
 * append isolation) were retired with the unit-010 CSV teardown; their
 * SQLite equivalents are anchored by the index-sqlite suites.
 */

const HOST_A = "host-a";
const HOST_B = "host-b";
const MODEL = "test-model";
const OLD_MODEL = "old-model";

/** A prompt above the 20-word threshold, so the sweep derives a `:prompt` row. */
const LONG_PROMPT =
	"Explain how the per-host index shard model keeps a synced multi-host rounds store free of write conflicts between two machines";
const LONG_RESPONSE =
	"The index is split into one file per host, each host appends only to its own shard, and every read merges the whole shard set.";

let tempDir = "";
let roundsDir = "";

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-two-host-"));
	roundsDir = path.join(tempDir, "rounds");
	fs.mkdirSync(roundsDir, { recursive: true });
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/** The host's own SQLite embedding-index artifact (issue #158). */
function artifactPath(hostname: string): string {
	return ownSqliteArtifactPath(roundsDir, { hostname });
}

function artifactBytes(hostname: string): Buffer {
	return fs.readFileSync(artifactPath(hostname));
}

/** Seed a host's SQLite artifact with rows (issue #158). */
function writeArtifact(hostname: string, rows: Array<{ filePath: string; vector: number[]; model?: string }>): void {
	appendIndexRowsToSqlite(
		roundsDir,
		rows.map((row) => ({ ...row })),
		{ hostname },
	);
}

function writeRoundFile(fileName: string, userPrompt: string, responseSequence: string): void {
	fs.writeFileSync(
		path.join(roundsDir, fileName),
		JSON.stringify({ userPrompt, responseSequence, toolCalls: [], turnIndex: 0 }, null, 2),
	);
}

/** Fake embedding endpoint: records every request, answers with queued vectors. */
function embeddingFetch(vectors: number[][], requests: unknown[] = []): typeof fetch {
	return vi.fn(async (input, init) => {
		requests.push({ input, body: JSON.parse(String(init?.body)) });
		return new Response(JSON.stringify({ data: [{ embedding: vectors.shift() ?? [0.5, 0.5] }] }), { status: 200 });
	}) as typeof fetch;
}

function sweepOptions(hostname: string, fetchImpl: typeof fetch) {
	return {
		config: loadSemblrConfig({
			agentDir: path.join(tempDir, "agent"),
			cwd: tempDir,
			env: {
				SEMBLR_ROUNDS_DIR: roundsDir,
				SEMBLR_EMBEDDING_MODEL: MODEL,
				// An explicit API URL bypasses the model-registry lookup, so the
				// test never depends on pi's installed model list.
				SEMBLR_EMBEDDING_API_URL: "https://embedding.test/v1/embeddings",
			},
		}),
		sessionsDir: path.join(tempDir, "sessions"),
		roundsDir,
		apiKey: "test-key",
		fetchImpl,
		hostname,
		stdout: { log: () => {} },
		stderr: { error: () => {} },
	};
}

describe("two-host index shards (issue #149)", () => {
	it("rewrites only host A's artifact on a sweep and leaves host B's artifact byte-identical", async () => {
		const roundFile = `${computeContentHash(LONG_PROMPT, LONG_RESPONSE)}.json`;
		writeRoundFile(roundFile, LONG_PROMPT, LONG_RESPONSE);
		// Host A's own artifact holds stale rows for the round; the `:summary` row
		// is not reproduced by the reindex, so it is an orphan (D-007).
		writeArtifact(HOST_A, [
			{ filePath: `${roundFile}:prompt`, vector: [0.1, 0.2], model: OLD_MODEL },
			{ filePath: `${roundFile}:summary`, vector: [0.2, 0.3], model: OLD_MODEL },
		]);
		// Host B's artifact holds a stale row for the same round: it is a foreign
		// artifact and must survive host A's rewrite untouched (D-005).
		writeArtifact(HOST_B, [{ filePath: `${roundFile}:prompt`, vector: [0.3, 0.4], model: OLD_MODEL }]);
		const hostBBefore = artifactBytes(HOST_B);
		const requests: unknown[] = [];
		const fetchImpl = embeddingFetch(
			[
				[0.9, 0.1],
				[0.8, 0.2],
				[0.7, 0.3],
			],
			requests,
		);

		await runDigestAll(sweepOptions(HOST_A, fetchImpl));

		expect(requests.length).toBeGreaterThan(0);
		expect(artifactBytes(HOST_B).equals(hostBBefore)).toBe(true);
		const hostARows = readIndexSqliteRows(artifactPath(HOST_A));
		const freshPromptRow = hostARows.find((row) => row.filePath === `${roundFile}:prompt`);
		expect(freshPromptRow?.model).toBe(MODEL);
		const orphanRow = hostARows.find((row) => row.filePath === `${roundFile}:summary`);
		expect(orphanRow?.model).toBe(OLD_MODEL);
	});

	it("does not re-embed a round host B already embedded (D-010)", async () => {
		const roundFile = `${computeContentHash(LONG_PROMPT, LONG_RESPONSE)}.json`;
		writeRoundFile(roundFile, LONG_PROMPT, LONG_RESPONSE);
		writeArtifact(HOST_B, [
			{ filePath: `${roundFile}:prompt`, vector: [0.9, 0.1], model: MODEL },
			{ filePath: `${roundFile}:response`, vector: [0.8, 0.2], model: MODEL },
		]);
		const hostBBefore = artifactBytes(HOST_B);
		const requests: unknown[] = [];
		const fetchImpl = embeddingFetch([], requests);

		await runDigestAll(sweepOptions(HOST_A, fetchImpl));

		expect(requests).toHaveLength(0);
		expect(artifactBytes(HOST_B).equals(hostBBefore)).toBe(true);
		// The own artifact exists (the run's adopt step creates it) but stays empty.
		expect(readIndexSqliteRows(artifactPath(HOST_A))).toEqual([]);
		const hasCurrentModelRows = buildCurrentModelRowPredicate(
			loadIndexSqliteMerged(roundsDir, { hostname: HOST_A }),
			MODEL,
		);
		expect(hasCurrentModelRows(roundFile)).toBe(true);
	});
});
