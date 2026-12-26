import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOrRebuildBm25Index, ownBm25IndexPath } from "./bm25-index.ts";
import { createRoundFilePath } from "./hash.ts";
import { ownSqliteArtifactPath } from "./index-sqlite.ts";
import { loadIndexSqliteMerged } from "./index-sqlite-query.ts";
import { appendIndexRowToSqlite, readIndexSqliteLabelMetadata, readIndexSqliteRows } from "./index-sqlite-write.ts";
import { countUniqueIndexedRounds, type IndexEntryMetadata } from "./index-storage.ts";
import { createRecoveryIndexDeps } from "./recovery-index-deps.ts";
import { loadScanCutoff, saveScanCutoff } from "./scan-register.ts";
import { loadToolIndex, ownToolIndexPath } from "./search-tools.ts";
import { backfillMissingRounds, type IndexRecoveredRoundsDeps } from "./session-backfill.ts";
import { runStartupBackfill, type StartupBackfillOutcome } from "./startup-backfill.ts";

// R1.F1 (PR !160 review): the session_start handler's startup backfill block
// (previous-session recovery + issue #136 pending scan + inline embed or
// defer) is extracted into lib/startup-backfill.ts. These tests drive the
// REAL handler captured from the extension factory via a fake pi/ctx against
// a real temp rounds dir, so a wiring mutation (deleting the
// runStartupBackfill call, dropping the skippedComplete scan trigger, or
// changing the pinned defer message) fails the suite.

let agentDir = "";
let roundsDir = "";
let sessionStartHandler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;

function writeSessionFile(dir: string, lines: object[]): string {
	const file = path.join(dir, "session.jsonl");
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return file;
}

function userMsg(text: string, id: string, timestamp = 1000) {
	return { type: "message", id, message: { role: "user", content: [{ type: "text", text }], timestamp } };
}

function assistantMsg(text: string) {
	return { type: "message", message: { role: "assistant", content: [{ type: "text", text }] } };
}

// R3.F1 (PR !160 review): the observable surface of a runStartup run — the
// inline embed arm's production wiring must be assertable at the call site,
// not just its own-shard read count.
const HOST_ID = "r2f2-test";

interface StartupProbe {
	ownShardReads: number;
	ownShardMetadata: IndexEntryMetadata[];
	statuses: string[];
	embedTexts: string[];
	appendedLabels: string[];
}

function newProbe(): StartupProbe {
	return {
		ownShardReads: 0,
		ownShardMetadata: [],
		statuses: [],
		embedTexts: [],
		appendedLabels: [],
	};
}

beforeAll(async () => {
	// ROUNDS_DIR is resolved from the env at module load — pin it to the temp
	// dir before importing the extension.
	agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "semblr-startup-wiring-")));
	roundsDir = path.join(agentDir, "rounds");
	fs.mkdirSync(roundsDir, { recursive: true });
	process.env.SEMBLR_ROUNDS_DIR = roundsDir;
	process.env.SEMBLR_HOST_ID = "startup-wiring-test";
	const mod = await import("../src/semblr.ts");
	const captured = new Map<string, unknown>();
	mod.default({
		on: (name: string, handler: unknown) => captured.set(name, handler),
		registerTool: () => undefined,
		registerCommand: () => undefined,
	} as never);
	sessionStartHandler = captured.get("session_start") as typeof sessionStartHandler;
});

beforeEach(() => {
	for (const entry of fs.readdirSync(roundsDir)) {
		fs.rmSync(path.join(roundsDir, entry), { recursive: true, force: true });
	}
});

// Runs the REAL session_start handler with a fake ctx: recording ui and a
// session manager pointed at the given session file.
async function runSessionStart(sessionFile: string, currentFile = sessionFile): Promise<string[]> {
	const statuses: string[] = [];
	await sessionStartHandler?.(
		{ reason: "startup" },
		{
			ui: { setStatus: (_source: string, message: string) => statuses.push(message) },
			sessionManager: { getSessionFile: () => currentFile },
			modelRegistry: undefined,
		},
	);
	return statuses;
}

describe("session_start handler wiring (R1.F1, issue #136)", () => {
	// R5.F3 (PR !160 review): this handler test is unclaimed wiring coverage —
	// it passes the only session as the current session, so the dir scan
	// excludes it and the pending scan never runs here. The EXT-3a claim block
	// lives on the runStartupBackfill nothing-pending test that does reach the
	// scan ("no own-shard read when the startup does not embed inline").
	it("startup handler scan finds nothing pending — startup is unchanged (EXT-3a)", async () => {
		const sessionDir = path.join(agentDir, "sessions-empty");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [
			userMsg("an ordinary complete exchange", "u1"),
			assistantMsg("an ordinary complete answer"),
		]);
		const statuses = await runSessionStart(sessionFile);
		expect(statuses.some((m) => m.includes("pending embedding backfill"))).toBe(false);
		expect(statuses.some((m) => m.includes("embedded") && m.includes("round"))).toBe(false);
	});

	// claim: issue-136-acceptance/acceptance/test_startup_handler_run_2_surfaces_stranded_rounds_with_the_pinned_defer_message_acceptance
	// claim text: a startup after a crash-stranding run takes the skippedComplete
	// early exit, still scans the round directory, and surfaces the stranded
	// rounds — the defer arm surfaces them with the pinned message here; the
	// inline arm embeds exactly the pending file list through the real startup
	// seam (crash-stranding-harness tests). The claim covers both branches
	// (defer: this test; inline: crash-stranding-harness.test.ts).
	it("startup handler run 2 surfaces stranded rounds with the pinned defer message (acceptance)", async () => {
		const lines: object[] = [];
		for (let i = 0; i < 11; i++) {
			lines.push(
				userMsg(`please discuss border province dispute number ${i} at length`, `u${i}`),
				assistantMsg(`answer number ${i}`),
			);
		}
		const sessionDir = path.join(agentDir, "sessions-stranded");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, lines);
		// Run 1: recover, then crash before embedding — round files on disk,
		// no rows, no markers.
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(11);
		// Age the session file beyond the live window (5 min) so the handler's
		// dir scan treats it as a closed previous session.
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		// Run 2: the real session_start handler — the dir scan finds the closed
		// session (current.jsonl is excluded), takes the skippedComplete early
		// exit, the scan runs, the burst defers with the pinned message.
		const statuses = await runSessionStart(sessionFile, path.join(sessionDir, "current.jsonl"));
		expect(statuses).toContainEqual("\u{1f9e0} 11 rounds pending embedding backfill \u2014 run just index");
	});
});

describe("runStartupBackfill own-shard read cost (R2.F2, issue #136)", () => {
	// Runs the real runStartupBackfill against the shared temp rounds dir with
	// observable seams (R3.F1): recorded statuses and embed calls, a real
	// capturing appendToIndex (rows land in the host's own shard, like the
	// handler), and a counting own-shard loader reading the real own shard —
	// the label guard's per-run snapshot sees the committed rows.
	// R5.F2: recoveryIndexDeps defaults to the empty stub (unused on the
	// nothing-pending paths the existing tests drive); the recovery test passes
	// real createRecoveryIndexDeps wiring so the bm25/tool-index effects are
	// assertable through the production deps shape.
	async function runStartup(
		probe: StartupProbe,
		sessionDir: string,
		opts: { recoveryIndexDeps?: IndexRecoveredRoundsDeps } = {},
	): Promise<StartupBackfillOutcome> {
		return runStartupBackfill({
			reason: "startup",
			fs,
			roundsDir,
			semblrDir: path.join(agentDir, "state"),
			config: { hostId: HOST_ID, embeddingModel: "text-embedding-3-small", embeddingMaxTokens: 256 },
			embeddingResponseBytes: 64 * 1024,
			promptNoiseOptions: { fenceMaxChars: 4, jsonMaxChars: 0, repeatMaxChars: 0 },
			recoveryIndexDeps: opts.recoveryIndexDeps ?? ({} as IndexRecoveredRoundsDeps), // unused: recoveredFiles is empty on these paths
			appendToIndex: (filePath, vector, model, embeddingInputHash) => {
				probe.appendedLabels.push(filePath);
				appendIndexRowToSqlite(roundsDir, { filePath, vector, model, embeddingInputHash }, { hostname: HOST_ID });
			},
			loadOwnShardEntries: (pendingFiles, embeddingModel) => {
				probe.ownShardReads++;
				const entries = readIndexSqliteLabelMetadata(
					ownSqliteArtifactPath(roundsDir, { hostname: HOST_ID }),
					pendingFiles,
					embeddingModel,
				);
				probe.ownShardMetadata = entries;
				return entries;
			},
			ui: { setStatus: (_source: string, message: string) => probe.statuses.push(message) },
			// Like the handler: the current session file need not exist on disk;
			// the dir scan finds the aged closed session in its directory.
			getSessionFile: () => path.join(sessionDir, "current.jsonl"),
			getApiKey: () => Promise.resolve("test-key"),
			embed: (text) => {
				probe.embedTexts.push(text);
				return Promise.resolve([text.length, 1]);
			},
		});
	}

	beforeEach(() => {
		fs.rmSync(path.join(agentDir, "state"), { recursive: true, force: true });
	});

	// Shared fixture builder for the stranded-round scenarios: writes a
	// one-round session, recovers its round into the shared temp rounds dir
	// (liveWindowMs 0 so it is not deferred as live), then ages the session
	// file past the live window so the handler/dir scan treats it as a closed
	// previous session. The prompt survives the short-prompt embedding drop
	// (>= RELEVANCE_LIST_MIN_WORDS words), so both forcing rows are expected.
	const LONG_PROMPT =
		"please explain the full stranded border province dispute in enough detail that this prompt clearly survives the short prompt embedding drop";

	async function seedStaleSession(
		sessionDirName: string,
		userId: string,
		answer: string,
	): Promise<{ sessionDir: string; sessionFile: string; recovered: string }> {
		const sessionDir = path.join(agentDir, sessionDirName);
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [userMsg(LONG_PROMPT, userId), assistantMsg(answer)]);
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		const recovered = run1.recoveredFiles[0];
		if (!recovered) throw new Error("expected one recovered round");
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		return { sessionDir, sessionFile, recovered };
	}

	// claim: issue-136-EXT-3a/EXT-3a/test_no_own_shard_read_when_the_startup_does_not_embed_inline_ext_3a
	// claim text: a startup whose pending scan finds nothing proceeds exactly
	// as today — no pending-embedding message, no inline embed status, and no
	// backfill failure. This is the runStartupBackfill nothing-pending test
	// that actually reaches the scan (the session_start handler wiring test
	// passes the only session as current, so the dir scan excludes it and the
	// scan never runs there).
	// A startup that does not embed inline reads no own shard — nothing-pending
	// or defer startups.
	it("no own-shard read when the startup does not embed inline (EXT-3a)", async () => {
		// A closed previous session whose last round is already on disk with
		// current-model rows → skippedComplete early exit, the scan runs, and
		// nothing is pending: the defer arm. The own shard must stay unread.
		const sessionDir = path.join(agentDir, "sessions-covered");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [
			userMsg("a fully covered exchange", "u1"),
			assistantMsg("a fully covered answer"),
		]);
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		// The recovered round has current-model rows (rows authoritative — issue
		// #140 D1), so the scan counts zero pending: nothing embeds inline.
		// Coverage needs both a current-model :prompt and :response row.
		const recovered = run1.recoveredFiles[0];
		if (!recovered) throw new Error("expected one recovered round");
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:prompt`, vector: [1, 2], model: "text-embedding-3-small" },
			{ hostname: HOST_ID },
		);
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:response`, vector: [3, 4], model: "text-embedding-3-small" },
			{ hostname: HOST_ID },
		);
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		const probe = newProbe();
		await runStartup(probe, sessionDir);
		expect(probe.ownShardReads).toBe(0);
		// R5.F3: the nothing-pending scan path emits no statuses — no
		// pending-embedding (defer) message, no inline embed status, and no
		// swallowed backfill failure.
		expect(probe.statuses.some((m) => m.includes("pending embedding backfill"))).toBe(false);
		expect(probe.statuses.some((m) => m.includes("embedded") && m.includes("round"))).toBe(false);
		expect(probe.statuses.some((m) => m.includes("backfill failed"))).toBe(false);
	});

	it("empty response: a stale response row does not force startup reembedding", async () => {
		const { sessionDir, recovered } = await seedStaleSession("sessions-empty-response", "u1", "original answer");
		const roundPath = path.join(roundsDir, recovered);
		const round = JSON.parse(fs.readFileSync(roundPath, "utf-8")) as { responseSequence: string };
		round.responseSequence = "";
		fs.writeFileSync(roundPath, JSON.stringify(round, null, 2));
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:prompt`, vector: [1, 2], model: "text-embedding-3-small" },
			{ hostname: HOST_ID },
		);
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:response`, vector: [3, 4], model: "old-model" },
			{ hostname: HOST_ID },
		);

		const probe = newProbe();
		await runStartup(probe, sessionDir);

		expect(probe.embedTexts).toEqual([]);
		expect(probe.ownShardReads).toBe(0);
		expect(probe.statuses.some((message) => message.includes("pending embedding backfill"))).toBe(false);
	});

	it("one own-shard read when the inline embed pass runs", async () => {
		// A closed previous session with a stranded round (file on disk, no
		// rows, no marker): the scan counts it pending, the inline arm runs, and
		// the own shard is read exactly once — lazily, inside the pass.
		const { recovered } = await seedStaleSession("sessions-inline", "u1", "stranded round answer");
		const probe = newProbe();
		await runStartup(probe, path.join(agentDir, "sessions-inline"));
		expect(probe.ownShardReads).toBe(1);
		// R3.F1 (PR !160 review): the production wiring's observable effect —
		// the stranded round gains current-model `:prompt` and `:response` rows
		// (real appends into the host's own artifact), its promptEmbedding marker
		// lands on disk, and the status reports the embedded count.
		const rows = loadIndexSqliteMerged(roundsDir, { configuredHostId: HOST_ID });
		const currentLabels = new Set(
			rows.filter((entry) => entry.model === "text-embedding-3-small").map((entry) => entry.filePath),
		);
		expect(currentLabels.has(`${recovered}:prompt`)).toBe(true);
		expect(currentLabels.has(`${recovered}:response`)).toBe(true);
		const marker = JSON.parse(fs.readFileSync(path.join(roundsDir, recovered), "utf-8")).promptEmbedding;
		expect(Array.isArray(marker)).toBe(true);
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: embedded 1 recovered round(s)");
	});

	// claim: pr-174-r9-inline-SC-1/PR174:R9.F2/test_inline_label_guard_skips_unrelated_rows
	// claim text: the inline own-artifact label guard fetches only metadata for pending rounds'
	//   possible labels and current/legacy models, without reading or parsing unrelated rows or vectors.
	// scenario: Scenario: Unrelated own-artifact rows and vectors are not fetched
	//   Given an own SQLite artifact contains unrelated indexed rounds with vector payloads
	//   And one round is pending for inline embedding below the defer threshold
	//   When startup checks existing labels before embedding the pending round
	//   Then only metadata for labels the pending work can emit and applicable models is fetched
	//   And no unrelated row or vector payload is read or JSON-parsed
	it("test_inline_label_guard_skips_unrelated_rows", async () => {
		const { sessionDir, recovered } = await seedStaleSession(
			"sessions-inline-label-guard",
			"u1",
			"unrelated rows answer",
		);
		for (const row of [
			{ filePath: "unrelated.json:round", model: "text-embedding-3-small" },
			{ filePath: "unrelated.json:prompt", model: "text-embedding-2" },
			{ filePath: `${recovered}:prompt`, model: "text-embedding-2" },
		]) {
			appendIndexRowToSqlite(roundsDir, { ...row, vector: [1, 2] }, { hostname: HOST_ID });
		}
		const artifact = ownSqliteArtifactPath(roundsDir, { hostname: HOST_ID });
		const db = new DatabaseSync(artifact);
		try {
			db.prepare("UPDATE index_rows SET vector = ?").run("not-json");
		} finally {
			db.close();
		}
		const parseSpy = vi.spyOn(JSON, "parse");
		const probe = newProbe();
		try {
			await runStartup(probe, sessionDir);
			expect(probe.ownShardReads).toBe(1);
			expect(probe.ownShardMetadata).toEqual([]);
			expect(probe.appendedLabels.sort()).toEqual([`${recovered}:prompt`, `${recovered}:response`].sort());
			expect(parseSpy.mock.calls.some(([value]) => value === "not-json")).toBe(false);
			expect(probe.statuses.some((message) => message.includes("backfill failed"))).toBe(false);
		} finally {
			parseSpy.mockRestore();
		}
	});

	it("label guard appends only the missing label's row (R3.F1)", async () => {
		// A stranded round whose own shard already holds a CURRENT-model row for
		// exactly one label (`:prompt`), plus a STALE-model `:response` row: the
		// stale `:response` is a forcing-row gap, so the scan counts the round
		// pending. The inline pass embeds it, but the per-run label guard
		// suppresses the already-indexed current-model label (decision 006
		// same-label idempotence) — the stale row is NOT current-model, so it does
		// not suppress. Only the missing `:response` row is appended, and the
		// embedding call count is exactly the long-prompt triple (prompt input,
		// response, combined).
		const { recovered } = await seedStaleSession("sessions-label-guard", "u1", "stranded answer");
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:prompt`, vector: [1, 2], model: "text-embedding-3-small" },
			{ hostname: HOST_ID },
		);
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:response`, vector: [3, 4], model: "text-embedding-2" },
			{ hostname: HOST_ID },
		);
		const probe = newProbe();
		await runStartup(probe, path.join(agentDir, "sessions-label-guard"));
		expect(probe.appendedLabels).toEqual([`${recovered}:response`]);
		expect(probe.embedTexts).toHaveLength(3);
	});

	it("inline pass converges a marker-present round with stale rows (R5.F1)", async () => {
		// A round stranded by a model change: its own shard holds STALE-model
		// rows and the file carries a surviving promptEmbedding marker. The
		// rows-only scan counts it pending (rows missing for the current model —
		// the marker is never read as a done-signal), and the inline pass embeds
		// it: the model-aware label guard does NOT let the stale labels suppress
		// the current-model rows, so both forcing rows land and the marker is
		// rewritten.
		const { recovered } = await seedStaleSession("sessions-stale-rows", "u1", "stale rows answer");
		// Stale-model rows + a surviving marker: the crash left the marker from
		// the old model's embed, the rows are old-model.
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:prompt`, vector: [1, 2], model: "text-embedding-2" },
			{ hostname: HOST_ID },
		);
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:response`, vector: [3, 4], model: "text-embedding-2" },
			{ hostname: HOST_ID },
		);
		const roundPath = path.join(roundsDir, recovered);
		const round = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
		round.promptEmbedding = [9, 9];
		fs.writeFileSync(roundPath, JSON.stringify(round, null, 2));
		const probe = newProbe();
		await runStartup(probe, path.join(agentDir, "sessions-stale-rows"));
		// Both current-model forcing rows appended (stale labels did not
		// suppress them), the marker rewritten, and the status reports the pass.
		expect(probe.appendedLabels.sort()).toEqual([`${recovered}:prompt`, `${recovered}:response`].sort());
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: embedded 1 recovered round(s)");
		const rows = loadIndexSqliteMerged(roundsDir, { configuredHostId: HOST_ID });
		const currentLabels = new Set(
			rows.filter((entry) => entry.model === "text-embedding-3-small").map((entry) => entry.filePath),
		);
		expect(currentLabels.has(`${recovered}:prompt`)).toBe(true);
		expect(currentLabels.has(`${recovered}:response`)).toBe(true);
		const marker = JSON.parse(fs.readFileSync(roundPath, "utf-8")).promptEmbedding;
		expect(Array.isArray(marker)).toBe(true);
	});

	it("runs recovery indexing and the pending scan after normal recovery (R5.F2)", async () => {
		// Issue #136 / R5.F2 (PR !160 review): a startup after a previous session
		// with one missing round takes the recoveredFiles>0 branch (skippedComplete
		// false) — the recovery indexing branch feeds bm25 AND the tool index, and
		// the pending scan then runs on the recoveredFiles trigger, picking up the
		// freshly recovered round AND a pre-existing stranded round (file on disk,
		// no rows, no marker) in the same inline pass.
		const sessionDir = path.join(agentDir, "sessions-after-recovery");
		fs.mkdirSync(sessionDir, { recursive: true });
		// Exactly one fileable round, carrying a tool call so the tool-index effect
		// of recovery is assertable.
		const sessionFile = writeSessionFile(sessionDir, [
			userMsg(LONG_PROMPT, "u1"),
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" }, id: "t1" }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "bash",
					toolCallId: "t1",
					content: [{ type: "text", text: "directory listing output" }],
				},
			},
			assistantMsg("recovered answer with a tool call"),
		]);
		// Pre-existing stranded round: written directly into the rounds dir with
		// no index rows and no marker (its own session file is absent — the scan
		// is directory-based, so it is pending regardless of provenance). The
		// prompt survives the short-prompt embedding drop (>= 20 words), so the
		// inline pass appends both forcing rows like the recovered round's.
		const strandedPrompt =
			"a stranded round that predates this startup entirely, with no index rows and no marker, yet it still needs both forcing rows appended";
		const strandedFile = createRoundFilePath(strandedPrompt, "stranded answer", []);
		fs.writeFileSync(
			path.join(roundsDir, strandedFile),
			JSON.stringify({ userPrompt: strandedPrompt, responseSequence: "stranded answer", turnIndex: 0 }, null, 2),
		);
		// The recovery run happens through the real handler path: the aged
		// session file is recovered on THIS startup (runStartupBackfill runs
		// recovery itself before the scan), so the status is observed here.
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		// Pre-recovery: what the recovery branch must produce.
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		expect(run1.skippedComplete).toBeUndefined();
		const recovered = run1.recoveredFiles[0];
		if (!recovered) throw new Error("expected one recovered round");
		fs.rmSync(path.join(roundsDir, recovered), { force: true });
		const probe = newProbe();
		// Real production recovery deps: bm25 upserts against a memoized loader,
		// one flush per batch, tool-index rows appended per recovered round.
		const bm25IndexPath = ownBm25IndexPath(roundsDir, HOST_ID);
		const toolIndexPath = ownToolIndexPath(roundsDir, HOST_ID);
		let cachedBm25: ReturnType<typeof loadOrRebuildBm25Index> | null = null;
		const recoveryIndexDeps = createRecoveryIndexDeps({
			roundsDir,
			bm25IndexPath,
			toolIndexPath,
			// Memoized loader (production shape, issue #137): reads the sidecar
			// when present and consistent, else rebuilds from the round files on
			// disk. The recovery branch's attribution here is the tool-index row
			// (only indexRecoveredRounds appends tool rows) plus the recovered
			// status line; the bm25 sidecar containing the recovered file is
			// asserted as the outcome the flush persists.
			loadBm25Index: () => (cachedBm25 ??= loadOrRebuildBm25Index(bm25IndexPath, roundsDir)),
		});
		await runStartup(probe, sessionDir, { recoveryIndexDeps });
		// Recovery branch: the recovered-round status fires…
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: recovered 1 round(s) from previous session");
		// …bm25 carries the recovered file…
		const bm25Sidecar = JSON.parse(fs.readFileSync(bm25IndexPath, "utf-8"));
		expect(Object.keys(bm25Sidecar.documents)).toContain(recovered);
		expect(fs.existsSync(path.join(roundsDir, recovered))).toBe(true);
		// …and the tool index carries a row for the recovered round's tool call —
		// tool rows are appended ONLY by the recovery indexing branch (and the
		// live agent_end path, which this startup does not run), so this row is
		// attributable to the branch. The stranded round contributes none.
		const toolRows = loadToolIndex(toolIndexPath);
		expect(toolRows).toHaveLength(1);
		expect(toolRows[0]?.toolName).toBe("bash");
		expect(toolRows[0]?.hash).toBe(recovered);
		// After-recovery scan trigger: the scan ran on recoveredFiles>0 (skipped
		// is false) and the inline pass embedded BOTH the recovered round AND the
		// pre-existing stranded round in one go — the final wording from unit-001.
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: embedded 2 recovered round(s)");
		// The recovered and the stranded round converge: current-model :prompt/
		// :response rows and a promptEmbedding marker on disk for every file.
		const rows = loadIndexSqliteMerged(roundsDir, { configuredHostId: HOST_ID });
		const currentLabels = new Set(
			rows.filter((entry) => entry.model === "text-embedding-3-small").map((entry) => entry.filePath),
		);
		for (const fileName of [recovered, strandedFile]) {
			expect(currentLabels.has(`${fileName}:prompt`)).toBe(true);
			expect(currentLabels.has(`${fileName}:response`)).toBe(true);
			const marker = JSON.parse(fs.readFileSync(path.join(roundsDir, fileName), "utf-8")).promptEmbedding;
			expect(Array.isArray(marker)).toBe(true);
		}
		// No backfill failure was swallowed.
		expect(probe.statuses.some((m) => m.includes("backfill failed"))).toBe(false);
	});

	// Issue #158 (unit-008 consumer wiring): the startup backfill consults the
	// recovery path before scanning. A corrupt own artifact is discarded (the
	// store is treated as empty), the scan register is cleared so the session
	// scan runs full, and the pending scan over the empty store re-embeds the
	// round files on disk — the register drives the re-embedding (D-010).
	it("discards a corrupt own artifact, clears the scan register, and rebuilds forward", async () => {
		// A closed previous session whose round is NOT yet filed. With a scan
		// cutoff beyond the session's mtime the dir scan would skip it — unless
		// recovery discarded the corrupt artifact and cleared the register.
		const sessionDir = path.join(agentDir, "sessions-recovery-wiring");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [userMsg(LONG_PROMPT, "u1"), assistantMsg("recovered answer")]);
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		const stateDir = path.join(agentDir, "state");
		// A cutoff in the future would prune the whole session dir from the scan.
		const futureCutoff = Date.now() + 60 * 60 * 1000;
		saveScanCutoff(stateDir, sessionDir, futureCutoff);
		// Corrupt own artifact: garbage bytes (unit-008's corrupt predicate).
		const ownArtifact = ownSqliteArtifactPath(roundsDir, { hostname: HOST_ID });
		fs.writeFileSync(ownArtifact, "this is not a sqlite database\u0000");
		const probe = newProbe();
		// Real recovery deps: the recoveredFiles>0 branch indexes the recovered
		// round (bm25 upsert + flush) like production.
		const bm25IndexPath = ownBm25IndexPath(roundsDir, HOST_ID);
		const toolIndexPath = ownToolIndexPath(roundsDir, HOST_ID);
		let cachedBm25: ReturnType<typeof loadOrRebuildBm25Index> | null = null;
		await runStartup(probe, sessionDir, {
			recoveryIndexDeps: createRecoveryIndexDeps({
				roundsDir,
				bm25IndexPath,
				toolIndexPath,
				loadBm25Index: () => (cachedBm25 ??= loadOrRebuildBm25Index(bm25IndexPath, roundsDir)),
			}),
		});
		// The discard was surfaced, the session scan ran full (the old session's
		// round was recovered), and the empty store made it pending inline.
		expect(probe.statuses.some((m) => m.includes("Discarding corrupt embedding-index artifact"))).toBe(true);
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: recovered 1 round(s) from previous session");
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: embedded 1 recovered round(s)");
		// The register no longer prunes the session dir: the run re-saved a
		// cutoff from the examined (old) session, not the future one.
		const cutoff = loadScanCutoff(stateDir, sessionDir);
		expect(cutoff).not.toBeNull();
		expect(cutoff as number).toBeLessThan(futureCutoff);
		// The artifact was rebuilt as a valid SQLite store carrying the rows.
		const rows = readIndexSqliteRows(ownArtifact);
		expect(rows.some((row) => row.filePath.endsWith(":prompt"))).toBe(true);
		expect(rows.some((row) => row.filePath.endsWith(":response"))).toBe(true);
	});

	// claim: pr174-r8-SC-1/issue-158-SC-1/test_startup_pending_scan_preserves_coverage_without_reading_embedding_payloads
	// claim text: startup evaluates pending rounds and reuses the fresh result for
	//   the indexed count from filePath/model metadata without reading or parsing
	//   embedding vector payloads; classification matches the full-row reference.
	// scenario: Scenario: Startup preserves coverage without reading embedding payloads
	it("test_startup_pending_scan_preserves_coverage_without_reading_embedding_payloads", async () => {
		const { sessionDir, recovered } = await seedStaleSession("sessions-metadata-scan", "u1", "metadata scan answer");
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:prompt`, vector: [1, 2], model: "text-embedding-3-small" },
			{ hostname: HOST_ID },
		);
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: `${recovered}:response`, vector: [3, 4], model: "text-embedding-3-small" },
			{ hostname: HOST_ID },
		);
		const artifact = ownSqliteArtifactPath(roundsDir, { hostname: HOST_ID });
		const db = new DatabaseSync(artifact);
		try {
			db.prepare("UPDATE index_rows SET vector = ? WHERE file_path = ?").run("not-json", `${recovered}:prompt`);
		} finally {
			db.close();
		}
		// The full-row reference cannot parse this payload; metadata classification must not need it.
		expect(() => readIndexSqliteRows(artifact)).toThrow();

		const parseSpy = vi.spyOn(JSON, "parse");
		const probe = newProbe();
		try {
			const outcome = await runStartup(probe, sessionDir);
			expect(outcome.indexEntries).toEqual(
				expect.arrayContaining([
					{ filePath: `${recovered}:prompt`, model: "text-embedding-3-small" },
					{ filePath: `${recovered}:response`, model: "text-embedding-3-small" },
				]),
			);
			expect(outcome.indexEntries?.every((entry) => !("vector" in entry))).toBe(true);
			expect(countUniqueIndexedRounds(outcome.indexEntries ?? [])).toBe(1);
			expect(parseSpy.mock.calls.some(([value]) => value === "not-json")).toBe(false);
			expect(probe.ownShardReads).toBe(0);
			expect(probe.embedTexts).toEqual([]);
			expect(probe.statuses.some((message) => message.includes("backfill failed"))).toBe(false);
			expect(probe.statuses.some((message) => message.includes("pending embedding backfill"))).toBe(false);
		} finally {
			parseSpy.mockRestore();
		}
	});
});
