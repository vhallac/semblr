import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forcingReproducibleSuffixes } from "./embed-round.ts";
import { ownSqliteArtifactPath } from "./index-sqlite.ts";
import { loadIndexSqliteMerged } from "./index-sqlite-query.ts";
import { appendIndexRowToSqlite, readIndexSqliteRows } from "./index-sqlite-write.ts";
import {
	backfillMissingRounds,
	buildCurrentModelRowPredicate,
	embedRecoveredRounds,
	planStartupPendingScan,
	startupEmbedStatusMessage,
} from "./session-backfill.ts";
import { runStartupInlineEmbed } from "./startup-backfill.ts";

// Issue #136 acceptance condition: the two-run crash-stranding harness.
//
// Run 1 recovers rounds from a previous session's JSONL and "crashes" after
// the round writes but before embedding completes (no vector-index rows, no
// promptEmbedding marker). Run 2 starts with that session already complete —
// the backfill early exit (`skippedComplete`) — and must still surface the
// stranded rounds: the pending scan reports them (pinned defer message when
// above the inline cap, inline pass under it) and after the pass every
// recovered round gains current-model vector-index rows.
//
// The harness drives the same lib functions the extension's session_start
// handler calls, in the same order, with the real fs — the externally
// anchored behavior is the state on disk and the message wording, not the
// extension internals.

const CURRENT_MODEL = "text-embedding-3-small";
const HOST_ID = "crash-stranding-test";

function writeSessionFile(dir: string, lines: object[], name = "session.jsonl"): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return file;
}

function userMsg(text: string, id: string, timestamp = 1000) {
	return { type: "message", id, message: { role: "user", content: [{ type: "text", text }], timestamp } };
}

function assistantMsg(text: string) {
	return { type: "message", message: { role: "assistant", content: [{ type: "text", text }] } };
}

// Mirrors the startup call site: derive the forcing suffix set per round from
// the round file (a short prompt's `:prompt` row is non-reproducible).
function forcingSuffixesFor(roundsDir: string) {
	const cache = new Map<string, ReadonlySet<string>>();
	return (fileName: string): ReadonlySet<string> => {
		const cached = cache.get(fileName);
		if (cached) return cached;
		const round = JSON.parse(fs.readFileSync(path.join(roundsDir, fileName), "utf-8")) as {
			userPrompt?: string;
			summary?: unknown;
		};
		const suffixes = forcingReproducibleSuffixes(String(round.userPrompt ?? ""), Boolean(round.summary));
		cache.set(fileName, suffixes);
		return suffixes;
	};
}

function hasCurrentModelRows(roundsDir: string, fileName: string, forcing: (f: string) => ReadonlySet<string>) {
	const predicate = buildCurrentModelRowPredicate(
		loadIndexSqliteMerged(roundsDir, { hostname: HOST_ID }),
		CURRENT_MODEL,
		forcing,
	);
	return predicate(fileName);
}

describe("two-run crash-stranding harness (issue #136 acceptance)", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-crash-stranding-"));
	});
	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("run 2 surfaces rounds stranded by a run-1 crash after round writes before embedding (inline under cap)", async () => {
		// claim: issue-136-acceptance/acceptance/test_run_2_surfaces_rounds_stranded_by_a_run_1_crash_after_round_writes_before_embedding_inline_under_cap
		// claim text: a startup after a crash-stranding run takes the skippedComplete
		// early exit, still scans the round directory, and surfaces the stranded
		// rounds — this test realizes the INLINE arm: exactly the pending file
		// list is embedded through the real extracted startup seam, every
		// recovered round gains current-model index rows and its promptEmbedding
		// marker, and the status reports the embedded count. The claim covers
		// both branches (defer: startup-backfill.test.ts handler wiring test).
		// ── Run 1: recover from the previous session, then crash ──
		const sessionFile = writeSessionFile(tmp, [
			userMsg("please explain the border provinces dispute in full", "u1"),
			assistantMsg("a long answer"),
		]);
		const roundsDir = path.join(tmp, "rounds");
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		// Round files exist on disk, but the crash cut the run before embedding:
		// no vector-index rows, no promptEmbedding marker.
		const stranded = run1.recoveredFiles[0];
		expect(fs.existsSync(path.join(roundsDir, stranded))).toBe(true);
		expect(loadIndexSqliteMerged(roundsDir, { hostname: HOST_ID })).toEqual([]);
		expect(JSON.parse(fs.readFileSync(path.join(roundsDir, stranded), "utf-8")).promptEmbedding).toBeUndefined();

		// ── Run 2: session already complete → early exit, pending scan ──
		const run2 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run2.skippedComplete).toBe(true);
		expect(run2.recoveredFiles).toEqual([]);
		// The scan (readdirSync + index diff over an empty shard set) counts the
		// stranded round pending and — under the inline cap — queues it.
		const forcing = forcingSuffixesFor(roundsDir);
		const roundFileNames = fs.readdirSync(roundsDir).filter((fn) => fn.endsWith(".json") && !fn.startsWith("index"));
		const embedPlan = planStartupPendingScan(roundFileNames, () => false);
		expect(embedPlan).toEqual({ mode: "inline", pendingCount: 1, pendingFiles: [stranded] });

		// The inline pass runs through the REAL extracted startup arm
		// (runStartupInlineEmbed — R2.F1 seam), not a re-constructed call site:
		// rows land in the host's own SQLite artifact behind the per-run label guard and
		// the marker is written tmp+rename — the live-parity write surface.
		// R2.F2: the loader is injected and lazy — count that the inline pass
		// reads the own artifact exactly once.
		let ownShardReads = 0;
		const result = await runStartupInlineEmbed({
			pendingFiles: embedPlan.pendingFiles,
			roundsDir,
			loadOwnShardEntries: () => {
				ownShardReads++;
				return readIndexSqliteRows(ownSqliteArtifactPath(roundsDir, { hostname: HOST_ID }));
			},
			fs,
			appendToIndex: (label, vec, model) =>
				appendIndexRowToSqlite(roundsDir, { filePath: label, vector: vec, model }, { hostname: HOST_ID }),
			embeddingModel: CURRENT_MODEL,
			ui: { setStatus: () => undefined },
			getApiKey: () => Promise.resolve("test-key"),
			embed: (text) => Promise.resolve([text.length, 1]),
			hasCurrentModelRows: buildCurrentModelRowPredicate(
				loadIndexSqliteMerged(roundsDir, { hostname: HOST_ID }),
				CURRENT_MODEL,
				forcing,
			),
			embeddingResponseBytes: 64 * 1024,
			promptNoiseOptions: { fenceMaxChars: 4, jsonMaxChars: 0, repeatMaxChars: 0 },
			embeddingMaxTokens: 256,
		});
		expect(result).toEqual({ embedded: [stranded], errors: [] });
		expect(ownShardReads).toBe(1);

		// After the pass every recovered round has current-model rows (rows are
		// truth — issue #140 D1), and a third run would count zero pending.
		expect(hasCurrentModelRows(roundsDir, stranded, forcing)).toBe(true);
		// R3.F1 (PR !160 review): the claim text's marker clause is asserted —
		// the pass writes the round's promptEmbedding marker to disk.
		const marker = JSON.parse(fs.readFileSync(path.join(roundsDir, stranded), "utf-8")).promptEmbedding;
		expect(Array.isArray(marker)).toBe(true);
		expect(marker).toHaveLength(2);
		const after = planStartupPendingScan(roundFileNames, (fileName) =>
			hasCurrentModelRows(roundsDir, fileName, forcing),
		);
		expect(after).toEqual({ mode: "inline", pendingCount: 0, pendingFiles: [] });
	});

	it("defers when stranded rounds exceed the inline cap, reporting the pinned message; rows gained after the sweep-style pass", async () => {
		// Run 1: 11 stranded rounds (above STARTUP_EMBED_INLINE_MAX = 10).
		const lines: object[] = [];
		for (let i = 0; i < 11; i++) {
			lines.push(
				userMsg(`please discuss border province dispute number ${i} at length`, `u${i}`),
				assistantMsg(`answer number ${i}`),
			);
		}
		const sessionFile = writeSessionFile(tmp, lines);
		const roundsDir = path.join(tmp, "rounds");
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(11);

		// Run 2: skippedComplete early exit; the scan defers the burst and the
		// pinned defer message (decision 011) reports the count.
		const run2 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run2.skippedComplete).toBe(true);
		const forcing = forcingSuffixesFor(roundsDir);
		const roundFileNames = fs.readdirSync(roundsDir).filter((fn) => fn.endsWith(".json") && !fn.startsWith("index"));
		const embedPlan = planStartupPendingScan(roundFileNames, () => false);
		expect(embedPlan.mode).toBe("defer");
		expect(embedPlan.pendingCount).toBe(11);
		expect(startupEmbedStatusMessage(embedPlan)).toBe("🧠 11 rounds pending embedding backfill — run just index");

		// The sweep (`just index`) that consumes the deferral embeds everything:
		// after it every stranded round has current-model rows.
		for (const fileName of embedPlan.pendingFiles) {
			await embedRecoveredRounds([fileName], roundsDir, {
				embed: (text) => Promise.resolve([text.length, 1]),
				appendIndexRow: (label, vec) =>
					appendIndexRowToSqlite(
						roundsDir,
						{ filePath: label, vector: vec, model: CURRENT_MODEL },
						{ hostname: HOST_ID },
					),
				writeRoundEmbedding: (name, vec) => {
					const p = path.join(roundsDir, name);
					const existing = JSON.parse(fs.readFileSync(p, "utf-8"));
					existing.promptEmbedding = vec;
					fs.writeFileSync(p, JSON.stringify(existing, null, 2));
				},
			});
		}
		for (const fileName of run1.recoveredFiles) {
			expect(hasCurrentModelRows(roundsDir, fileName, forcing)).toBe(true);
		}
	});
});
