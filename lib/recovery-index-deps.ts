import type * as fs from "node:fs";
import { roundTextForBm25 } from "./bm25-index.ts";
import type { Bm25Store } from "./bm25-store.ts";
import type { RoundData } from "./round-data.ts";
import { readRoundJson } from "./round-io.ts";
import { appendToolIndexRows, buildToolIndexRows } from "./search-tools.ts";
import type { IndexRecoveredRoundsDeps } from "./session-backfill.ts";

export interface RecoveryIndexDepsOptions {
	/** Rounds directory the recovered files live in (also the tool-index base). */
	roundsDir: string;
	/** Path of the tool-call fulltext index. */
	toolIndexPath: string;
	/**
	 * Lazily-opened BM25 store shared with the live write path (issue #159
	 * unit-003): upserts land in the host's own SQLite artifact — one short
	 * transaction per upsert (D-015), so there is no batched in-memory index
	 * and no JSON flush. The thunk defers the open (and the one-time legacy
	 * import) until the first recovered round.
	 */
	getBm25Store: () => Bm25Store;
	/** Storage seam for tests (defaults to node:fs). */
	fsImpl?: Pick<
		typeof fs,
		"existsSync" | "mkdirSync" | "readFileSync" | "readdirSync" | "writeFileSync" | "renameSync"
	>;
}

/**
 * Production wiring for `indexRecoveredRounds` (issue #137, PR !138 F3):
 * bm25 upserts go straight into the host's BM25 store (issue #159 unit-003 —
 * the JSON writer is never called from a recovery path), and tool-index rows
 * are appended per round. Extracted so the deps object contract is testable.
 */
export function createRecoveryIndexDeps(options: RecoveryIndexDepsOptions): IndexRecoveredRoundsDeps {
	return {
		readRoundData: (fileName) => readRoundJson(options.roundsDir, fileName),
		upsertBm25: (fileName, roundData) => {
			options.getBm25Store().upsert(fileName, roundTextForBm25(roundData as unknown as RoundData));
		},
		flushBm25: () => {
			// No-op: the store commits every upsert as its own short
			// transaction (D-015) — there is no batched state to flush. The
			// seam stays so `indexRecoveredRounds` keeps its batch contract.
		},
		appendToolRows: (fileName, toolCalls) =>
			appendToolIndexRows(options.toolIndexPath, options.roundsDir, buildToolIndexRows(fileName, toolCalls)),
	};
}
