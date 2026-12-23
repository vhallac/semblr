import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_BM25_FILENAME } from "./bm25-index.ts";
import { openBm25Store, openBm25StoreWithImport } from "./bm25-store.ts";
import { createRecoveryIndexDeps } from "./recovery-index-deps.ts";
import { loadToolIndex, toolIndexPathForRoundsDir } from "./search-tools.ts";
import { indexRecoveredRounds } from "./session-backfill.ts";

function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "semblr-recovery-deps-"));
}

function writeRound(roundsDir: string, fileName: string, data: object): void {
	fs.writeFileSync(path.join(roundsDir, fileName), JSON.stringify(data));
}

describe("createRecoveryIndexDeps (issue #159 unit-003: store-backed wiring)", () => {
	it("upserts recovered rounds into the BM25 store and never writes a JSON artifact", () => {
		const roundsDir = tmpDir();
		const toolPath = toolIndexPathForRoundsDir(roundsDir);
		writeRound(roundsDir, "a.json", { userPrompt: "alpha keyword_one", responseSequence: "answer one" });
		writeRound(roundsDir, "b.json", {
			userPrompt: "beta keyword_two",
			responseSequence: "answer two",
			toolCalls: [{ name: "read", index: 0, arguments: "{}", result_summary: "file content" }],
		});

		// Production shape: the store opener is lazy and memoized (shared with
		// the live write path) — the first recovered round opens it.
		let store: ReturnType<typeof openBm25Store> | null = null;
		const getBm25Store = () => (store ??= openBm25StoreWithImport(roundsDir, { hostname: "test-host" }));

		const report = indexRecoveredRounds(
			["a.json", "b.json", "missing.json"],
			createRecoveryIndexDeps({ roundsDir, toolIndexPath: toolPath, getBm25Store }),
		);

		// Every recovered round is committed to the store (one transaction per
		// upsert, D-015) — no batched flush, no JSON sidecar.
		expect(report.bm25Indexed).toBe(2);
		expect(report.toolIndexed).toBe(1);
		expect(report.errors).toEqual(["missing.json: unreadable round file"]);
		const persisted = openBm25Store(roundsDir, { hostname: "test-host" });
		expect(persisted.document("a.json")).toBeDefined();
		expect(persisted.document("b.json")).toBeDefined();
		expect(persisted.documentCount).toBe(2);
		// The JSON writer is never called from a recovery path: no legacy or
		// own JSON artifact exists after the batch.
		expect(fs.existsSync(path.join(roundsDir, LEGACY_BM25_FILENAME))).toBe(false);
		expect(fs.existsSync(path.join(roundsDir, "index.bm25.test-host.json"))).toBe(false);
		expect(fs.readdirSync(roundsDir).filter((file) => file.endsWith(".json") && file.startsWith("index"))).toEqual(
			[],
		);
		expect(loadToolIndex(toolPath).map((row) => row.toolName)).toEqual(["read"]);
	});

	it("opens no store and writes nothing when no round was bm25-indexed", () => {
		const roundsDir = tmpDir();
		let opens = 0;
		const getBm25Store = () => {
			opens++;
			return openBm25StoreWithImport(roundsDir, { hostname: "test-host" });
		};

		const report = indexRecoveredRounds(
			["missing.json"],
			createRecoveryIndexDeps({ roundsDir, toolIndexPath: toolIndexPathForRoundsDir(roundsDir), getBm25Store }),
		);

		expect(report.bm25Indexed).toBe(0);
		expect(opens).toBe(0);
		expect(fs.existsSync(path.join(roundsDir, "index.bm25.test-host.json"))).toBe(false);
	});
});
