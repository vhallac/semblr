import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEGACY_BM25_FILENAME } from "../lib/bm25-index.ts";
import { openBm25Store, ownBm25SqlitePath } from "../lib/bm25-store.ts";
import { runRebuildBm25 } from "./rebuild-bm25.ts";

function tmpDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-rebuild-bm25-"));
	dirs.push(dir);
	return dir;
}
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("rebuild-bm25 script", () => {
	it("rebuilds the host's own BM25 store from existing round files without embedding", async () => {
		const roundsDir = tmpDir();
		fs.writeFileSync(
			path.join(roundsDir, "exact.json"),
			JSON.stringify({
				userPrompt: "Why does search_interactions miss get_round_details?",
				responseSequence: "The fix is a BM25 sidecar index.",
				turnIndex: 0,
			}),
		);
		fs.writeFileSync(path.join(roundsDir, "index.csv"), "vector,exact.json:prompt\n");
		const stdout: string[] = [];

		await expect(
			runRebuildBm25({
				roundsDir,
				hostname: "host-a",
				stdout: { log: (line: string) => stdout.push(line) },
			}),
		).resolves.toBe(0);

		const sqlitePath = ownBm25SqlitePath(roundsDir, { configuredHostId: "host-a" });
		const store = openBm25Store(roundsDir, { hostname: "host-a" });
		expect(stdout).toEqual([`Rebuilt BM25 index: 1 rounds at ${sqlitePath}`]);
		expect(store.score("get_round_details").get("exact.json")).toBeGreaterThan(0);
	});

	it("replaces the whole document set from round files and leaves the legacy JSON on disk (D-010, D-b)", async () => {
		const roundsDir = tmpDir();
		fs.writeFileSync(
			path.join(roundsDir, "exact.json"),
			JSON.stringify({
				userPrompt: "Why does search_interactions miss get_round_details?",
				responseSequence: "The fix is a BM25 sidecar index.",
				turnIndex: 0,
			}),
		);
		// A legacy JSON artifact holding a row whose round file is gone — the
		// rebuild is driven by the round files alone (D-010: the DB is not
		// truth), and the JSON file itself is never renamed or deleted (D-b).
		fs.writeFileSync(
			path.join(roundsDir, LEGACY_BM25_FILENAME),
			JSON.stringify({
				version: 1,
				documentCount: 1,
				averageDocumentLength: 3,
				documents: { "ghost-round.json": { length: 3, termFrequencies: { ghost: 3 } } },
			}),
		);

		await expect(runRebuildBm25({ roundsDir, hostname: "host-a" })).resolves.toBe(0);

		expect(fs.existsSync(path.join(roundsDir, LEGACY_BM25_FILENAME))).toBe(true);
		const store = openBm25Store(roundsDir, { hostname: "host-a" });
		expect(store.document("exact.json")).toBeDefined();
		expect(store.document("ghost-round.json")).toBeUndefined();
		expect(store.score("get_round_details").get("exact.json")).toBeGreaterThan(0);
	});

	it("reports a missing rounds directory", async () => {
		const roundsDir = path.join(tmpDir(), "missing");
		const stderr: string[] = [];

		await expect(runRebuildBm25({ roundsDir, stderr: { error: (line: string) => stderr.push(line) } })).resolves.toBe(
			1,
		);

		expect(stderr).toEqual([`Rounds directory does not exist: ${roundsDir}`]);
	});

	it("warns on each unreadable round and rebuilds the rest (PR-177 F7)", async () => {
		const roundsDir = tmpDir();
		fs.writeFileSync(
			path.join(roundsDir, "good-a.json"),
			JSON.stringify({
				userPrompt: "first readable round",
				responseSequence: "rebuilt from the round files",
				turnIndex: 0,
			}),
		);
		fs.writeFileSync(
			path.join(roundsDir, "good-b.json"),
			JSON.stringify({
				userPrompt: "second readable round",
				responseSequence: "also rebuilt",
				turnIndex: 1,
			}),
		);
		fs.writeFileSync(path.join(roundsDir, "broken.json"), "{ not json");
		const stderr: string[] = [];

		await expect(
			runRebuildBm25({
				roundsDir,
				hostname: "host-a",
				stderr: { error: (line: string) => stderr.push(line) },
			}),
		).resolves.toBe(0);

		// One warning naming the unreadable round, in the legacy message format.
		expect(stderr).toHaveLength(1);
		expect(stderr[0]).toMatch(/^Skipping unreadable round broken\.json: .+/);

		// The remaining rounds are still rebuilt.
		const store = openBm25Store(roundsDir, { hostname: "host-a" });
		expect(store.documentCount).toBe(2);
		expect(store.document("good-a.json")).toBeDefined();
		expect(store.document("good-b.json")).toBeDefined();
		expect(store.document("broken.json")).toBeUndefined();
	});
});
