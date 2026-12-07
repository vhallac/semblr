import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadShardVectorIndex } from "./index-io.ts";
import { ownShardPath } from "./index-shards.ts";
import { appendIndexRowToShards } from "./index-storage.ts";
import { backfillMissingRounds } from "./session-backfill.ts";
import { runStartupBackfill } from "./startup-backfill.ts";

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
	statuses: string[];
	embedTexts: string[];
	appendedLabels: string[];
}

function newProbe(): StartupProbe {
	return { ownShardReads: 0, statuses: [], embedTexts: [], appendedLabels: [] };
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
	await sessionStartHandler!(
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

	// claim: issue-136-acceptance/acceptance/test_startup_handler_run2_surfaces_stranded_rounds_with_pinned_defer_message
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
	async function runStartup(probe: StartupProbe, sessionDir: string): Promise<void> {
		await runStartupBackfill({
			reason: "startup",
			fs,
			roundsDir,
			semblrDir: path.join(agentDir, "state"),
			config: { hostId: HOST_ID, embeddingModel: "text-embedding-3-small", embeddingMaxTokens: 256 },
			embeddingResponseBytes: 64 * 1024,
			promptNoiseOptions: { fenceMaxChars: 4, jsonMaxChars: 0, repeatMaxChars: 0 },
			recoveryIndexDeps: {} as never, // unused: recoveredFiles is empty on these paths
			appendToIndex: (filePath, vector, model, embeddingInputHash) => {
				probe.appendedLabels.push(filePath);
				appendIndexRowToShards(roundsDir, filePath, vector, { hostname: HOST_ID }, model, embeddingInputHash);
			},
			loadOwnShardEntries: () => {
				probe.ownShardReads++;
				return loadShardVectorIndex(roundsDir, { shards: [ownShardPath(roundsDir, HOST_ID)] });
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
		appendIndexRowToShards(roundsDir, `${recovered}:prompt`, [1, 2], { hostname: HOST_ID }, "text-embedding-3-small");
		appendIndexRowToShards(
			roundsDir,
			`${recovered}:response`,
			[3, 4],
			{ hostname: HOST_ID },
			"text-embedding-3-small",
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

	it("one own-shard read when the inline embed pass runs", async () => {
		// A closed previous session with a stranded round (file on disk, no
		// rows, no marker): the scan counts it pending, the inline arm runs, and
		// the own shard is read exactly once — lazily, inside the pass.
		const sessionDir = path.join(agentDir, "sessions-inline");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [
			userMsg(
				"please explain the full stranded border province dispute in enough detail that this prompt clearly survives the short prompt embedding drop",
				"u1",
			),
			assistantMsg("a stranded single answer"),
		]);
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		const recovered = run1.recoveredFiles[0];
		if (!recovered) throw new Error("expected one recovered round");
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		const probe = newProbe();
		await runStartup(probe, sessionDir);
		expect(probe.ownShardReads).toBe(1);
		// R3.F1 (PR !160 review): the production wiring's observable effect —
		// the stranded round gains current-model `:prompt` and `:response` rows
		// (real appends into the host's own shard), its promptEmbedding marker
		// lands on disk, and the status reports the embedded count.
		const rows = loadShardVectorIndex(roundsDir);
		const currentLabels = new Set(
			rows.filter((entry) => entry.model === "text-embedding-3-small").map((entry) => entry.filePath),
		);
		expect(currentLabels.has(`${recovered}:prompt`)).toBe(true);
		expect(currentLabels.has(`${recovered}:response`)).toBe(true);
		const marker = JSON.parse(fs.readFileSync(path.join(roundsDir, recovered), "utf-8")).promptEmbedding;
		expect(Array.isArray(marker)).toBe(true);
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: embedded 1 recovered round(s)");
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
		const sessionDir = path.join(agentDir, "sessions-label-guard");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [
			userMsg(
				"please explain the full stranded border province dispute in enough detail that this prompt clearly survives the short prompt embedding drop",
				"u1",
			),
			assistantMsg("a stranded answer with a pre-indexed prompt label"),
		]);
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		const recovered = run1.recoveredFiles[0];
		if (!recovered) throw new Error("expected one recovered round");
		appendIndexRowToShards(roundsDir, `${recovered}:prompt`, [1, 2], { hostname: HOST_ID }, "text-embedding-3-small");
		appendIndexRowToShards(roundsDir, `${recovered}:response`, [3, 4], { hostname: HOST_ID }, "text-embedding-2");
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		const probe = newProbe();
		await runStartup(probe, sessionDir);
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
		const sessionDir = path.join(agentDir, "sessions-stale-rows");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = writeSessionFile(sessionDir, [
			userMsg(
				"please explain the full stale-model border province dispute in enough detail that this prompt clearly survives the short prompt embedding drop",
				"u1",
			),
			assistantMsg("a stranded answer with stale rows and a surviving marker"),
		]);
		const run1 = backfillMissingRounds(sessionFile, roundsDir, undefined, { liveWindowMs: 0 });
		expect(run1.recoveredFiles).toHaveLength(1);
		const recovered = run1.recoveredFiles[0];
		if (!recovered) throw new Error("expected one recovered round");
		// Stale-model rows + a surviving marker: the crash left the marker from
		// the old model's embed, the rows are old-model.
		appendIndexRowToShards(roundsDir, `${recovered}:prompt`, [1, 2], { hostname: HOST_ID }, "text-embedding-2");
		appendIndexRowToShards(roundsDir, `${recovered}:response`, [3, 4], { hostname: HOST_ID }, "text-embedding-2");
		const roundPath = path.join(roundsDir, recovered);
		const round = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
		round.promptEmbedding = [9, 9];
		fs.writeFileSync(roundPath, JSON.stringify(round, null, 2));
		const old = new Date(Date.now() - 6 * 60 * 1000);
		fs.utimesSync(sessionFile, old, old);
		const probe = newProbe();
		await runStartup(probe, sessionDir);
		// Both current-model forcing rows appended (stale labels did not
		// suppress them), the marker rewritten, and the status reports the pass.
		expect(probe.appendedLabels.sort()).toEqual([`${recovered}:prompt`, `${recovered}:response`].sort());
		expect(probe.statuses).toContainEqual("\u{1f9e0} backfill: embedded 1 recovered round(s)");
		const rows = loadShardVectorIndex(roundsDir);
		const currentLabels = new Set(
			rows.filter((entry) => entry.model === "text-embedding-3-small").map((entry) => entry.filePath),
		);
		expect(currentLabels.has(`${recovered}:prompt`)).toBe(true);
		expect(currentLabels.has(`${recovered}:response`)).toBe(true);
		const marker = JSON.parse(fs.readFileSync(roundPath, "utf-8")).promptEmbedding;
		expect(Array.isArray(marker)).toBe(true);
	});
});
