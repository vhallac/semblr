/**
 * digest-all.ts — Bulk-embed all pi session JSONL files into the semblr SQLite index.
 *
 * Iterates every session in ~/.pi/agent/sessions/, skips already-indexed rounds,
 * and embeds through the configured Semblr provider/model.
 *
 * Usage:
 *   npx tsx scripts/digest-all.ts
 *
 * Re-runnable: reads the merged SQLite artifact set and rewrites stale rows in the
 * host's own artifact when the explicit model differs from the current configured
 * embedding model.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	deleteBm25Round,
	LEGACY_BM25_FILENAME,
	loadBm25Index,
	ownBm25IndexPath,
	roundTextForBm25,
	upsertBm25Round,
	writeBm25Index,
} from "../lib/bm25-index.ts";
import { type EmbeddingModelRegistry, embedText } from "../lib/embed.ts";
import {
	classifyRoundCoverage,
	embedRound,
	FORCING_INDEX_SUFFIXES,
	forcingReproducibleSuffixes,
	ownShardHasStaleForcingRow,
} from "../lib/embed-round.ts";
import { describeForeignIndexArtifacts, recordForeignBacklog } from "../lib/foreign-backlog.ts";
import {
	buildStaleContentMatchMap,
	indexRoundFileFromPath,
	indexRowSuffix,
	type VectorIndexEntry,
} from "../lib/index-io.ts";
import { ensureOwnIndexArtifact, readOwnIndexSqlite } from "../lib/index-sqlite-adopt.ts";
import { loadForeignIndexSqlite } from "../lib/index-sqlite-query.ts";
import { rewriteOwnIndexSqlite } from "../lib/index-sqlite-write.ts";
import { type ParsedPiRound, parsePiSessionJsonl } from "../lib/pi-session.ts";
import { deriveRoundFile, embeddingMaxTokensToResponseBytes } from "../lib/round-capture.ts";
import { buildCheckpointSummaryText, type CheckpointSummary, type RoundData } from "../lib/round-data.ts";
import {
	resolveScriptApiKey,
	resolveScriptConfig,
	resolveScriptModelRegistry,
	type ScriptConfigOptions,
	scriptEmbeddingConfig,
} from "../lib/script-config.ts";
import {
	appendToolIndexRows,
	buildToolIndexRows,
	buildToolIndexRowsFromRoundsDir,
	loadToolIndexedRoundFiles,
	ownToolIndexPath,
	writeToolIndexRows,
} from "../lib/search-tools.ts";
import { extractCheckpointSummary } from "../lib/session-backfill.ts";

// ─────────────────────────────────────────────
// Config (matches digest-session.ts)
// ─────────────────────────────────────────────

function defaultSessionsDir(agentDir: string): string {
	return path.resolve(agentDir, "sessions");
}

// Keep bulk digest single-worker: stale-hash migrations rewrite the own SQLite
// artifact and delete duplicate files, so concurrent duplicate-content rounds can
// race and leave stale refs.
const CONCURRENCY = 1;

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

type Round = ParsedPiRound & {
	sessionLabel: string;
	/** Checkpoint summary carried by recovered round files; embeds as a `:summary` row (F1 parity). */
	summary?: CheckpointSummary;
	/** Stored embedding marker (F2); written through embedRound's writeRoundEmbedding dep. */
	promptEmbedding?: number[];
};

// ─────────────────────────────────────────────
// Parse a single JSONL file into rounds
// ─────────────────────────────────────────────

function parseSessionFile(filePath: string, sessionLabel: string, deps: { fsImpl?: typeof fs } = {}): Round[] {
	const f = deps.fsImpl ?? fs;
	return parsePiSessionJsonl(f.readFileSync(filePath, "utf-8"), {
		sessionLabel,
		skipShortFinalResponse: true,
	});
}

// ─────────────────────────────────────────────
// Gather session JSONL files from a directory
// ─────────────────────────────────────────────

function gatherSessionFiles(
	sessionsDir: string,
	deps: { fsImpl?: typeof fs } = {},
): Array<{ filePath: string; label: string }> {
	const f = deps.fsImpl ?? fs;
	if (!f.existsSync(sessionsDir)) return [];

	const sessionDirs = f
		.readdirSync(sessionsDir)
		.filter((d) => d.startsWith("--"))
		.map((d) => path.join(sessionsDir, d));

	const jsonlFiles: Array<{ filePath: string; label: string }> = [];
	for (const dir of sessionDirs) {
		const label = path.basename(dir);
		const files = f.readdirSync(dir).filter((fn) => fn.endsWith(".jsonl"));
		for (const fn of files) {
			jsonlFiles.push({ filePath: path.join(dir, fn), label });
		}
	}

	jsonlFiles.sort((a, b) => a.filePath.localeCompare(b.filePath));
	return jsonlFiles;
}

// ─────────────────────────────────────────────
// F2 sweep heal (PR #134 review, option b)
// ─────────────────────────────────────────────

/**
 * Outcome of trying to heal a `promptEmbedding` marker onto a round file that
 * already has current-model index rows.
 *
 * - `healed`: a marker was written from the round's `:response` row (no call).
 * - `already-marked`: the round already carries a marker — genuinely done.
 * - `unhealable`: no `:response` row to reuse (or the file is unreadable), so
 *   the marker cannot be synthesized without an API call. The sweep treats
 *   this as a retrieval gap and re-embeds the round when a source exists
 *   (F1, issue #140 decision D1/D2).
 */
type HealOutcome = "healed" | "already-marked" | "unhealable";

/**
 * Heal a marker-less round that already has current-model index rows, without
 * re-embedding. The marker value is the round's `:response` index-row vector
 * (see the call site for why the combined vector is unavailable and why
 * grouping is therefore unsupported for healed rounds).
 *
 * Atomic tmp+rename, matching the extension's round-file write
 * (src/semblr.ts writeRoundEmbedding). Round files are the durable store; a
 * truncating write here could destroy a round that has no session JSONL left
 * to recover from.
 */
function healMissingPromptEmbedding(
	fileName: string,
	roundsDir: string,
	responseVectorByRoundFile: Map<string, number[]>,
	f: typeof fs,
): HealOutcome {
	const roundPath = path.join(roundsDir, fileName);
	let round: Round;
	try {
		round = JSON.parse(f.readFileSync(roundPath, "utf-8")) as Round;
	} catch {
		return "unhealable";
	}
	if (round.promptEmbedding) return "already-marked";
	const responseVec = responseVectorByRoundFile.get(fileName);
	if (!responseVec) return "unhealable";
	round.promptEmbedding = responseVec;
	const tmpPath = `${roundPath}.tmp.${process.pid}`;
	f.writeFileSync(tmpPath, JSON.stringify(round, null, 2));
	f.renameSync(tmpPath, roundPath);
	return "healed";
}

// ─────────────────────────────────────────────
// F3 replace guard (issue #140, decision D3)
// ─────────────────────────────────────────────

/**
 * Fallback forcing-suffix set for a round whose round file is
 * missing/unreadable. `:prompt`/`:response` are the retrieval workhorses; the
 * conservative fallback keeps such a round flagged (the sweep then reports it
 * non-convergent, issue #140 D4) rather than silently converging it on a file
 * we could not inspect. For a readable round the set is derived per round by
 * `forcingReproducibleSuffixes` (lib/embed-round.ts) — `:prompt` counts only
 * when the prompt survives the short-prompt drop (F1, PR !141 review).
 * `:summary` is excluded from *forcing* a reindex: it is auxiliary and
 * content-dependent, so a stale `:summary` row whose summary can no longer be
 * derived would re-flag the round forever — the #140 D4 non-convergence. A
 * reindex triggered by a forcing row still refreshes a reproduced `:summary`
 * row (it is in the fresh `entries`). A row with any other suffix (a legacy
 * `:round` or bare row) is never rewritten by a reindex and never forces one;
 * it is preserved with its own model, because re-stamping it to the current
 * model would relabel a vector computed by another model and the read path
 * would score it against the current-model query vector — a cross-model cosine
 * (zettel 7.3 forbids it).
 */
const _REINDEXABLE_INDEX_SUFFIXES = FORCING_INDEX_SUFFIXES;

/**
 * True when an index row's filePath carries a label suffix (`:prompt`, ...).
 * Suffix-less rows (`b64,abc.json`) have no `fileName:label` key, so a model
 * reindex neither replaces nor orphans them — they stay in place, matching
 * the `!filename` survivor rule of the per-round disk replace this in-memory
 * path replaced (issue #142).
 */
function isLabeledIndexEntry(entry: VectorIndexEntry): boolean {
	return entry.filePath.includes(":");
}

/**
 * Existing index rows for `roundFile` whose suffix is not reproduced by
 * `entries` — answered from the in-memory entry list instead of re-loading
 * the index (issue #142: the per-round full index read made the model-reindex
 * path O(n²) in bytes). A model-change reindex replaces every labeled row for
 * the round, so any suffix it does not reproduce (e.g. a `:summary` row whose
 * source is gone) would be silently dropped. These are returned so the caller
 * can report and preserve them (issue #140, decision D3: reproduce it or
 * report it, never trade it away). Comparison is by suffix, so the old copies
 * of reproduced suffixes are still replaced by their fresh rows.
 */
function findOrphanIndexEntries(existingEntries: VectorIndexEntry[], entries: VectorIndexEntry[]): VectorIndexEntry[] {
	const reproduced = new Set(entries.map((entry) => indexRowSuffix(entry.filePath)));
	return existingEntries.filter(
		(entry) => isLabeledIndexEntry(entry) && !reproduced.has(indexRowSuffix(entry.filePath)),
	);
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────

export interface DigestAllOptions extends ScriptConfigOptions {
	sessionsDir?: string;
	roundsDir?: string;
	apiKey?: string;
	fetchImpl?: typeof fetch;
	modelRegistry?: EmbeddingModelRegistry;
	concurrency?: number;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: typeof fs;
	/** Stop dequeuing new rounds when aborted; in-flight rounds still settle and flush. */
	signal?: AbortSignal;
	/** Rebuild the tool-call fulltext index from existing round files only — no re-embedding. */
	toolsOnly?: boolean;
	/**
	 * Host id override for tests; defaults to the configured host id
	 * (`config.hostId` — issue #149, OI-6).
	 */
	hostname?: string;
}

export async function runDigestAll(options: DigestAllOptions = {}): Promise<number> {
	const config = resolveScriptConfig(options);
	const sessionsDir = options.sessionsDir ?? defaultSessionsDir(config.agentDir);
	const roundsDir = options.roundsDir ?? config.roundsDir;
	const shardRoot = path.resolve(roundsDir);
	// Issue #149: the vector index is a set of per-host SQLite artifacts
	// (`index.<hostId>.sqlite`). The artifact root is the resolved rounds dir. The
	// sweep reads the merged view of every artifact but writes only its own artifact.
	// Issue #149 (OI-6): the own shard is named after the resolved host id.
	const hostId = options.hostname ?? config.hostId;
	// Issue #152: the keyword artifacts are the host's own
	// (`index.bm25.<hostId>.json`, `index-tools.<hostId>.fulltext.csv`); a legacy
	// artifact is adopted by rename on the first rewrite (decision 024).
	const bm25IndexPath = ownBm25IndexPath(roundsDir, hostId);
	const bm25LegacyPath = path.join(roundsDir, LEGACY_BM25_FILENAME);
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const f = options.fsImpl ?? fs;

	if (options.toolsOnly) {
		const toolIndexPath = ownToolIndexPath(roundsDir, hostId);
		const rows = f.existsSync(roundsDir) ? buildToolIndexRowsFromRoundsDir(roundsDir, f) : [];
		f.mkdirSync(roundsDir, { recursive: true });
		writeToolIndexRows(toolIndexPath, rows, f);
		out.log(
			`✅ Rebuilt tool index: ${rows.length} rows across ${new Set(rows.map((r) => r.hash)).size} rounds at ${toolIndexPath}`,
		);
		return 0;
	}

	const modelRegistry = resolveScriptModelRegistry(config, options);
	const embeddingConfig = scriptEmbeddingConfig(config);
	const concurrency = Math.max(1, options.concurrency ?? CONCURRENCY);

	const rawApiKey = await resolveScriptApiKey(config, { ...options, modelRegistry });
	if (!rawApiKey) {
		err.error("❌ OPENROUTER_API_KEY environment variable required");
		return 1;
	}
	const apiKey: string = rawApiKey;

	// Gather all session JSONL files
	const jsonlFiles = gatherSessionFiles(sessionsDir, { fsImpl: f });

	out.log(
		`📂 Found ${jsonlFiles.length} session files across ${new Set(jsonlFiles.map((j) => j.label)).size} directories\n`,
	);

	// Ensure rounds dir
	f.mkdirSync(roundsDir, { recursive: true });
	// Issue #149/#158: ensure the index root exists (the resolved rounds dir).
	f.mkdirSync(shardRoot, { recursive: true });

	// Issue #158 (unit-018): ensure the host's own SQLite artifact before
	// loading — a legacy CSV (the legacy `index.csv` or the host's own CSV
	// shard) is converted here on this first write (A-2), so the sweep's
	// baseline never drops the legacy rows and the merged read sees them.
	// When the host already has its artifact, this is a no-op.
	const { ownPath: ownArtifact } = ensureOwnIndexArtifact(shardRoot, { configuredHostId: hostId, fsImpl: f });

	// Issue #139/#149: load the merged SQLite artifact set once per run and derive every
	// index-level structure from that single pass — the dedup set, the
	// model-mismatch set, and the F2 sweep-heal response-vector map. processRound
	// used to re-read and re-parse the index twice per round (O(n²)); the
	// in-memory sets it now consumes are seeded from this one load.
	// Legacy two-column rows have no model and are treated as current per #62.
	//
	// Issue #158 (unit-018): the load spans the SQLite artifact set — the own
	// artifact is read strictly (recovery owns a missing table), foreign
	// artifacts are read tolerantly (a corrupt foreign artifact is skipped with
	// a warning, never fatal) — but the rows are split by artifact: only the own
	// artifact is ever rewritten, and a foreign artifact is never written by
	// this host (D-005).
	const ownEntries = readOwnIndexSqlite(shardRoot, { configuredHostId: hostId, fsImpl: f });
	// Keep an immutable baseline of the own rows before the sweep's embedding
	// work. The final rewrite re-reads under its write transaction and preserves
	// rows absent from this snapshot to keep concurrent appends.
	const ownEntriesBaseline = ownEntries.map((entry) => ({ ...entry }));
	const foreignArtifacts = loadForeignIndexSqlite(shardRoot, { configuredHostId: hostId, fsImpl: f });
	const foreignEntries = foreignArtifacts.flatMap((artifact) => artifact.entries);
	const indexEntries = [...ownEntries, ...foreignEntries];
	const existingRounds = new Set<string>();
	const modelMismatchedRounds = new Set<string>();
	// F1 (PR #141 review): a round needs a reindex only when its *reproducible*
	// rows (`:prompt`/`:response`) are stale or absent; `:summary` staleness alone
	// does not force one (see REINDEXABLE_INDEX_SUFFIXES). A mismatched
	// non-reproducible row (a legacy `:round` or bare row) is never rewritten by a
	// reindex, so it must not force one — otherwise the round is re-embedded on
	// every run forever. Such a row is preserved with its own model instead of
	// being re-stamped to the current model, because re-stamping would relabel a
	// foreign-model vector and the read path would then score it against the
	// current-model query vector (a cross-model cosine; zettel 7.3 forbids it). A
	// round with no reproducible row at all (legacy `:round`-only) is still
	// queued: it has no usable current-model row yet, so one reindex adds them and
	// then converges.
	const roundsWithReproducibleRow = new Set<string>();
	const roundsWithStaleReproducibleRow = new Set<string>();
	// A per-file scan would make the sweep O(n²); the response vector is the only
	// index row a healed marker can reuse without an embedding call.
	const responseVectorByRoundFile = new Map<string, number[]>();
	// F1 (PR !141 review): which suffixes can force a reindex depends on the
	// round, not on a static set — a short prompt with a nonempty response yields
	// no `:prompt` row, so a stale `:prompt` row on such a round can never be
	// replaced and must be
	// treated as an orphan (see forcingReproducibleSuffixes). Derive the set per
	// round from its round file. A missing/unreadable file keeps the conservative
	// `:prompt`/`:response` set so the round stays flagged and the sweep can
	// report it non-convergent (issue #140 D4) instead of silently converging.
	// F2 (PR !141 review): the same derivation feeds the start-up coverage
	// predicate, so the pending count and this sweep classify a round alike.
	const reproducibleSuffixesByRoundFile = new Map<string, Set<string>>();
	const readReproducibleSuffixes = (roundFile: string): Set<string> => {
		const cached = reproducibleSuffixesByRoundFile.get(roundFile);
		if (cached) return cached;
		let suffixes: Set<string> = FORCING_INDEX_SUFFIXES as Set<string>;
		try {
			const data = JSON.parse(f.readFileSync(path.join(roundsDir, roundFile), "utf-8")) as RoundData;
			suffixes = forcingReproducibleSuffixes(
				data.userPrompt ?? "",
				Boolean(data.summary),
				data.responseSequence.length > 0,
			);
		} catch {
			// Unreadable: keep the conservative default.
		}
		reproducibleSuffixesByRoundFile.set(roundFile, suffixes);
		return suffixes;
	};
	const entriesByRoundFile = new Map<string, VectorIndexEntry[]>();
	// Issue #149: the rows of the host's own shard, keyed by round file — the
	// write side of the sweep. Orphan discovery (D-007) and the per-round
	// replace are scoped to the shard being rewritten, so a foreign shard's
	// rows are never touched.
	const ownEntriesByRoundFile = new Map<string, VectorIndexEntry[]>();
	for (const entry of indexEntries) {
		// indexRoundFileFromPath strips the :prompt/:response/:round/:summary suffix.
		const roundFile = path.basename(indexRoundFileFromPath(entry.filePath));
		existingRounds.add(roundFile);
		const list = entriesByRoundFile.get(roundFile);
		if (list) list.push(entry);
		else entriesByRoundFile.set(roundFile, [entry]);
		if (entry.filePath.endsWith(":response") && !responseVectorByRoundFile.has(roundFile)) {
			responseVectorByRoundFile.set(roundFile, entry.vector);
		}
	}
	for (const entry of ownEntries) {
		const roundFile = path.basename(indexRoundFileFromPath(entry.filePath));
		const list = ownEntriesByRoundFile.get(roundFile);
		if (list) list.push(entry);
		else ownEntriesByRoundFile.set(roundFile, [entry]);
	}
	for (const roundFile of existingRounds) {
		const { hasReproducibleRow, hasStaleReproducibleRow, covered } = classifyRoundCoverage(
			entriesByRoundFile.get(roundFile) ?? [],
			config.embeddingModel,
			readReproducibleSuffixes(roundFile),
			indexRowSuffix,
		);
		if (hasReproducibleRow) roundsWithReproducibleRow.add(roundFile);
		if (hasStaleReproducibleRow) roundsWithStaleReproducibleRow.add(roundFile);
		if (!covered) modelMismatchedRounds.add(roundFile);
		// Issue #149 (OI-5): the *write* side decides staleness per shard. A
		// stale forcing row in the host's OWN shard must be replaced even when a
		// foreign shard holds a current-model row for the same suffix — the
		// foreign shard is read-only for this host (decision 025), so nobody
		// else can replace the own shard's stale row and it would keep feeding
		// the mixed-model scoring (OI-1). The merged coverage above stays
		// cross-shard, so the startup pending predicate
		// (lib/session-backfill.ts) and this sweep still agree on which rounds
		// are covered; only the write side is per shard.
		if (
			ownShardHasStaleForcingRow(
				ownEntriesByRoundFile.get(roundFile) ?? [],
				config.embeddingModel,
				readReproducibleSuffixes(roundFile),
				indexRowSuffix,
			)
		) {
			modelMismatchedRounds.add(roundFile);
		}
	}
	out.log(`📊 Already indexed: ${existingRounds.size} rounds`);
	out.log(`📊 Model-mismatched rounds to re-index: ${modelMismatchedRounds.size}\n`);

	// Parse all sessions into a flat list of rounds (skipping already-indexed)
	const allRounds: Round[] = [];
	let skippedTotal = 0;

	for (const { filePath, label } of jsonlFiles) {
		const rounds = parseSessionFile(filePath, label, { fsImpl: f });
		const newRounds = rounds.filter((t) => {
			const key = deriveRoundFile(t.userPrompt, t.responseSequence, t.toolCalls).fileName;
			return !existingRounds.has(key) || modelMismatchedRounds.has(key);
		});
		skippedTotal += rounds.length - newRounds.length;
		allRounds.push(...newRounds);
	}

	// Rounds-dir sweep (issue #133): recovered round files written by the
	// startup backfill may have no session JSONL left to scan from — but they
	// also have no vector-index rows yet (the backfill writes the round file
	// without embedding). Sweep every round file that is not already covered
	// by the session scan and is missing index rows under the current model,
	// so `just index` backfills their embeddings too. Rounds already indexed
	// under the current model are skipped — index presence, not the
	// promptEmbedding field, is the idempotence guard. Since F2 (PR #134
	// review) processRound embeds through embedRound (lib/embed-round.ts),
	// which writes the index rows and the promptEmbedding field together —
	// but the guard stays index presence, so a round whose rows are missing
	// is swept again even if a promptEmbedding marker survived.
	const queuedFiles = new Set(
		allRounds.map((r) => deriveRoundFile(r.userPrompt, r.responseSequence, r.toolCalls).fileName),
	);
	// Issue #139: materialize stale-content matches once for the whole run.
	// processRound used to call findStaleContentMatchesInDir per round, which
	// re-scanned and JSON-parsed every round file on every iteration (O(store)
	// per round → O(n²)). The map is built from a single pass over the same
	// round-dir listing the sweep below walks; corrupt files are skipped exactly
	// as in the per-call helper, which stays for direct callers.
	const staleMatchesByTarget = buildStaleContentMatchMap(roundsDir, f);
	// Issue #140 F1: when the sweep re-embeds a marker-less round with no
	// `:response` row, a legacy file reachable only through a queued session
	// round must not also be swept under its own (stale) name — the queued
	// round's processRound migrates and deletes it, and a second enqueue would
	// unlink an already-removed file. Skip any file listed as a stale match for
	// a queued target; the target's migration is the single owner of that file.
	const staleFilesForQueued = new Set<string>();
	for (const target of queuedFiles) {
		for (const stale of staleMatchesByTarget.get(target) ?? []) staleFilesForQueued.add(stale);
	}
	// Issue #139: hoist the derived-index state the per-round path used to reload.
	// BM25 is loaded once here, upserted in memory inside processRound, and
	// flushed exactly once after the batch (mirroring indexRecoveredRounds'
	// flushBm25 seam, lib/session-backfill.ts). The tool-index and vector-index
	// sets are seeded once and updated in memory as rows are appended/replaced,
	// so processRound never re-parses the SQLite artifacts or the tool index per round.
	let bm25Index = loadBm25Index(bm25IndexPath, f);
	// Issue #152 F2: seed-from-legacy — when the host has no own BM25 artifact
	// yet but a legacy `index.bm25.json` exists, load the legacy content into
	// memory before any upserts so the flushed artifact is a superset of the
	// legacy content (the adopt-on-flush rename is then immediately followed
	// by a publishing write that keeps every legacy row, even on a no-op run).
	if (!f.existsSync(bm25IndexPath) && f.existsSync(bm25LegacyPath)) {
		bm25Index = loadBm25Index(bm25LegacyPath, f);
	}
	// A previous run may have persisted vector rows before a BM25 flush failed.
	// Recover only missing documents for rounds those rows prove were processed;
	// legacy superset entries and unreadable/non-convergent rounds stay untouched.
	const roundFileNames = f
		.readdirSync(roundsDir)
		.filter((file) => file.endsWith(".json") && !file.startsWith("index"));
	let bm25Dirty = false;
	for (const fileName of roundFileNames) {
		if (!existingRounds.has(fileName) || fileName in bm25Index.documents) continue;
		try {
			const round = JSON.parse(f.readFileSync(path.join(roundsDir, fileName), "utf-8")) as Round;
			upsertBm25Round(bm25Index, fileName, roundTextForBm25(round));
			bm25Dirty = true;
		} catch {
			// The sweep below reports unreadable rounds as non-convergent.
		}
	}
	const toolIndexPath = ownToolIndexPath(roundsDir, hostId);
	const toolIndexedRounds = loadToolIndexedRoundFiles(toolIndexPath, f);
	// Seed the in-memory indexed/mismatched sets from the one index load and
	// keep them current as rows are appended or replaced.
	const indexedRounds = new Set(existingRounds);
	// Issue #142: set when any buffered row mutation happens (append, replace, or
	// migration) — the single flush after the batch is skipped for no-op runs so
	// an all-already-indexed run leaves the index bytes untouched.
	let indexDirty = false;
	const modelMismatched = new Set(modelMismatchedRounds);
	let sweptTotal = 0;
	let healedTotal = 0;
	// Issue #140 (D4): rounds the sweep reaches but can never resolve into a
	// round (unreadable JSON, or parseable-but-invalid fields). They are named
	// here and reported as non-convergent in the run summary, so an unresolvable
	// round is visible to the operator instead of silently dropped from the
	// count — the observable proof of convergence is that a second run names
	// nothing and spends no embedding call.
	const nonConvergent: string[] = [];
	if (f.existsSync(roundsDir)) {
		for (const fileName of roundFileNames) {
			if (queuedFiles.has(fileName)) continue;
			if (staleFilesForQueued.has(fileName)) continue;
			if (existingRounds.has(fileName) && !modelMismatchedRounds.has(fileName)) {
				// F2 (PR #134 review, option b): a round that already has current-model
				// index rows may still lack the `promptEmbedding` marker (e.g. rows
				// survive while the round file was rewritten). Healing reuses the round's
				// `:response` index-row vector instead of re-embedding: the live
				// combined `concat(prompt, response)` vector is not stored in the index
				// and cannot be reconstructed without an API call. The response-side
				// vector is already the accepted degraded marker on the shared-core
				// short-prompt path (lib/embed-round.ts), and every consumer gates on
				// truthiness and uses it as a real vector. Consequence: healed rounds
				// cannot support topic grouping (src/semblr.ts keys grouping on
				// promptEmbedding), because grouping needs the combined vector. This is
				// accepted for historical rounds — a migration can restore the combined
				// vector if grouping is ever built.
				//
				// F1 (issue #140, decision D1/D2): a round with current-model rows but no
				// `:response` row cannot be healed without an API call. Because rows are
				// the retrieval truth (D1), such a round is a genuine retrieval gap and
				// the sweep re-embeds it from the round file (the source is in hand)
				// rather than leaving it silently marker-less. The round is forced into
				// the reindex path below — removed from the current-model set and added
				// to the mismatched set — so processRound performs a full row replace
				// and writes rows+marker together, restoring convergence.
				const healOutcome = healMissingPromptEmbedding(fileName, roundsDir, responseVectorByRoundFile, f);
				if (healOutcome === "healed") {
					healedTotal++;
					continue;
				}
				if (healOutcome === "already-marked") {
					// Marker present and rows current — genuinely done, no work.
					continue;
				}
				indexedRounds.delete(fileName);
				modelMismatched.add(fileName);
			}
			let round: Round;
			try {
				round = JSON.parse(f.readFileSync(path.join(roundsDir, fileName), "utf-8")) as Round;
			} catch {
				err.error(`  ⚠️  Skipping unreadable round file: ${fileName}`);
				nonConvergent.push(fileName);
				continue;
			}
			// F5 (PR #134 review): parseable-but-incomplete rounds would throw in
			// deriveRoundFile or the toolCalls length check inside processRound —
			// outside its try/catch — and kill the whole run naming no file. Validate
			// the fields the enqueue needs here; invalid files are skipped with a
			// named warning, mirroring the unreadable-file skip above.
			// F3 (PR #134 review): an array is not enough — a non-object element such
			// as `[null]` passes Array.isArray, then throws in deriveRoundFile
			// (computeContentHash) and in the tool-index row builders, outside any
			// try/catch, aborting the run naming no file. Require every element to be
			// a non-null object.
			if (
				typeof round.userPrompt !== "string" ||
				round.userPrompt.length === 0 ||
				typeof round.responseSequence !== "string" ||
				!Array.isArray(round.toolCalls) ||
				!round.toolCalls.every((tc) => tc !== null && typeof tc === "object")
			) {
				err.error(`  ⚠️  Skipping invalid round file: ${fileName}`);
				nonConvergent.push(fileName);
				continue;
			}
			if (
				forcingReproducibleSuffixes(round.userPrompt, Boolean(round.summary), round.responseSequence.length > 0)
					.size === 0
			) {
				err.error(`  ⚠️  Skipping round file with no embedding input: ${fileName}`);
				nonConvergent.push(fileName);
				continue;
			}
			allRounds.push({ ...round, sessionLabel: "<rounds-dir>" });
			sweptTotal++;
		}
	}

	const totalNew = allRounds.length;
	out.log(
		`📊 New rounds to embed: ${totalNew} (${skippedTotal} already indexed, ${sweptTotal} swept from rounds dir${healedTotal > 0 ? `, ${healedTotal} markers healed` : ""})\n`,
	);

	// Issue #140 (D4): name every round the sweep could not resolve. A round is
	// non-convergent when no run can turn it into an embedded round (unreadable
	// or invalid round file) — the operator must see it rather than infer it from
	// a count that never reaches zero. Silent when the store converges.
	if (nonConvergent.length > 0) {
		out.log(
			`⚠️  ${nonConvergent.length} non-convergent round${nonConvergent.length === 1 ? "" : "s"} — cannot be embedded:\n`,
		);
		for (const fileName of nonConvergent) out.log(`   • ${fileName}`);
		out.log("");
	}

	// One idempotent, single-flight cleanup path for normal completion, fatal
	// errors, and interruption. Each durable flush is attempted independently.
	let flushPromise: Promise<void> | undefined;
	const flushCompletedWork = (): Promise<void> => {
		flushPromise ??= (async () => {
			const flushErrors: unknown[] = [];
			if (indexDirty) {
				try {
					rewriteOwnIndexSqlite(shardRoot, ownEntries, {
						configuredHostId: hostId,
						baselineEntries: ownEntriesBaseline,
					});
				} catch (e) {
					flushErrors.push(e);
				}
			}
			if (bm25Dirty) {
				try {
					writeBm25Index(bm25IndexPath, bm25Index, f);
				} catch (e) {
					flushErrors.push(e);
				}
			}
			if (indexDirty && flushErrors.length === 0) {
				try {
					recordForeignBacklog(
						shardRoot,
						"digest-all",
						describeForeignIndexArtifacts(shardRoot, { configuredHostId: hostId, fsImpl: f }),
						f,
					);
				} catch {
					// The backlog is advisory state — a failed record must never
					// break the sweep it describes.
				}
			}
			if (flushErrors.length === 1) throw flushErrors[0];
			if (flushErrors.length > 1) throw new AggregateError(flushErrors, "Vector and BM25 flushes failed");
		})();
		return flushPromise;
	};

	if (totalNew === 0) {
		if (bm25Dirty) await flushCompletedWork();
		out.log("✨ Nothing to do — all sessions already indexed!");
		return options.signal?.aborted ? 130 : 0;
	}

	// Parallel embedding with concurrency limit
	let completed = 0;
	let errors = 0;

	async function processRound(round: Round): Promise<void> {
		const roundFile = deriveRoundFile(round.userPrompt, round.responseSequence, round.toolCalls).fileName;
		const roundId = `${round.sessionLabel}/${roundFile}`;

		// Check for stale files whose stored full hash material belongs under this
		// content-hash filename. Issue #139: the stale-match map is built once for
		// the whole run (buildStaleContentMatchMap above), so this is a map lookup
		// instead of a per-round full-store scan. If found, migrate old index
		// entries before deleting old files so the round remains retrievable even
		// if embedding is unavailable.
		const staleFiles = staleMatchesByTarget.get(roundFile) ?? [];
		for (const staleFile of staleFiles) {
			// Issue #142: migrate the stale rows in memory — the same
			// prefix-rename rule as migrateIndexEntries — instead of a full
			// on-disk read+write per migration. The map holds the same entry
			// objects as the ordered batch list below, so the rename is visible
			// to both; the rows keep their loaded positions.
			//
			// Issue #149: the rename is scoped to the host's own shard — a
			// foreign shard's rows are never rewritten by this host (D-005),
			// so a stale row living in a foreign shard keeps its old name.
			const staleRows = ownEntriesByRoundFile.get(staleFile) ?? [];
			for (const row of staleRows) {
				if (row.filePath.startsWith(staleFile)) {
					row.filePath = roundFile + row.filePath.slice(staleFile.length);
				}
			}
			ownEntriesByRoundFile.delete(staleFile);
			const targetList = ownEntriesByRoundFile.get(roundFile);
			if (targetList) targetList.push(...staleRows);
			else ownEntriesByRoundFile.set(roundFile, staleRows);
			indexDirty = true;
			// Mirror the migration in the in-memory dedup sets: the stale
			// filename's rows now belong to roundFile.
			if (indexedRounds.delete(staleFile)) indexedRounds.add(roundFile);
			if (modelMismatched.delete(staleFile)) modelMismatched.add(roundFile);
		}

		// Write round file before deleting stale copies. Atomic tmp+rename (F4, PR
		// #134 review), matching the extension's round-file write (src/semblr.ts
		// writeRoundEmbedding): round files are the durable store, so an interrupt
		// mid-write must not truncate a file that has no session JSONL left to
		// recover from.
		const roundPath = path.resolve(roundsDir, roundFile);
		const roundTmpPath = `${roundPath}.tmp.${process.pid}`;
		f.writeFileSync(roundTmpPath, JSON.stringify(round, null, 2));
		f.renameSync(roundTmpPath, roundPath);
		// Issue #139: BM25 is loaded once at run start and mutated in memory here;
		// the file is flushed exactly once after the batch (below), mirroring the
		// flushBm25 seam of indexRecoveredRounds (lib/session-backfill.ts).
		upsertBm25Round(bm25Index, roundFile, roundTextForBm25(round));
		bm25Dirty = true;
		for (const staleFile of staleFiles) {
			deleteBm25Round(bm25Index, staleFile);
		}
		for (const staleFile of staleFiles) {
			f.unlinkSync(path.join(roundsDir, staleFile));
			err.error(`  ♻️  Migrated stale: ${staleFile} → ${roundFile}`);
		}

		// Tool-call fulltext index — independent of embedding, so re-run it even if
		// this round only needs re-embedding due to a model change. Issue #139: the
		// indexed set is loaded once at run start and updated in memory here.
		if (round.toolCalls.length > 0 && !toolIndexedRounds.has(roundFile)) {
			appendToolIndexRows(toolIndexPath, roundsDir, buildToolIndexRows(roundFile, round.toolCalls), {
				fsImpl: f,
			});
			toolIndexedRounds.add(roundFile);
		}

		// Skip embedding if already indexed under the correct hash and current model.
		// Issue #139: indexedRounds/modelMismatched are kept current in memory (seeded
		// from the one index load, updated on migration above and on row writes below),
		// so this no longer re-parses the SQLite artifacts per round.
		const needsModelReindex = modelMismatched.has(roundFile);
		if (indexedRounds.has(roundFile) && !needsModelReindex) {
			completed++;
			err.error(`  ⏭  [${completed}/${totalNew}] ${roundId} (already indexed)`);
			return;
		}

		try {
			// F1+F2 (PR #134 review): redrive embedding goes through the shared policy
			// core embedRound (lib/embed-round.ts) — the same call the live agent_end
			// path and embedRecoveredRounds make. Response clip budget (24,000 bytes,
			// not 8,000 code units), checkpoint `:summary` rows, the short-prompt drop,
			// and the promptEmbedding write are parity by construction. Index rows are
			// buffered here and flushed once the embed resolves (below): full replace on
			// model re-index, append otherwise.
			//
			// F3 (issue #140, decision D3): a session-scanned round carries no `summary`
			// field (ParsedPiRound has none), so before this fix a model-change reindex
			// of a checkpointed round reproduced prompt+response but not `:summary`,
			// silently dropping a row the live/offline-embed path writes. Recover the
			// summary from the round's semblr_checkpoint tool call exactly as the
			// startup recovery path does (lib/session-backfill.ts
			// extractCheckpointSummary), so reindex reproduces the same rows.
			const summary = round.summary ?? extractCheckpointSummary(round.toolCalls) ?? undefined;
			const entries: VectorIndexEntry[] = [];
			await embedRound(
				{
					fileName: roundFile,
					userPrompt: round.userPrompt,
					responseText: round.responseSequence,
					checkpointSummaryText: summary ? buildCheckpointSummaryText(summary) : null,
					maxResponseBytes: embeddingMaxTokensToResponseBytes(config.embeddingMaxTokens),
					promptNoiseOptions: {
						fenceMaxChars: config.promptNoiseFenceMaxChars,
						jsonMaxChars: config.promptNoiseJsonMaxChars,
						repeatMaxChars: config.promptNoiseRepeatMaxChars,
					},
					promptMaxTokens: config.embeddingMaxTokens,
				},
				{
					embed: (text) =>
						embedText(text, apiKey, {
							fetchImpl: options.fetchImpl,
							config: embeddingConfig,
							modelRegistry,
						}),
					appendIndexRow: (label, vec, hash) => {
						entries.push({
							vector: vec,
							filePath: label,
							model: config.embeddingModel,
							embeddingInputHash: hash,
						});
					},
					writeRoundEmbedding: (fileName, vec) => {
						round.promptEmbedding = vec;
						// Atomic tmp+rename (F4, PR #134 review): an interrupt during the
						// marker write must not truncate the durable round file.
						const target = path.resolve(roundsDir, fileName);
						const tmp = `${target}.tmp.${process.pid}`;
						f.writeFileSync(tmp, JSON.stringify(round, null, 2));
						f.renameSync(tmp, target);
					},
				},
			);

			if (needsModelReindex) {
				// F3 (issue #140, decision D3): the full replace must never silently
				// drop a row this reindex did not reproduce. A labeled row for this
				// round whose suffix is absent from `entries` (e.g. a `:summary` row
				// whose source is gone) is reported and preserved rather than traded
				// away. Reproduced suffixes (`:prompt`/`:response`/`:summary` when
				// derived) are still replaced by their fresh rows; only orphan suffixes
				// are kept.
				//
				// F1 (PR #141 review): a preserved orphan keeps its own `model` (and
				// its `embeddingInputHash`, if any). Its vector was computed by another
				// model, so re-stamping the row to the current model would make the
				// read path score it against the current-model query vector — a
				// cross-model cosine (zettel 7.3). Convergence comes from the mismatch
				// predicate ignoring non-reproducible suffixes
				// (REINDEXABLE_INDEX_SUFFIXES), not from relabelling a foreign vector.
				//
				// Issue #142: the replace happens in memory — orphan discovery reads
				// the round's entry list from the map seeded by the single index load,
				// and the ordered batch list is rewritten with the disk-replace byte
				// layout (survivors keep load order, replacement block appended at the
				// end). One full flush of the batch list happens after the workers
				// join, so the run does exactly one full index read and one full index
				// write regardless of the mismatched-round count N.
				// Issue #149: the orphan set is scoped to the shard being
				// rewritten (the host's own shard) — a foreign shard's rows are
				// never rewritten and never dropped by this sweep (D-005, D-007).
				const existingEntries = ownEntriesByRoundFile.get(roundFile) ?? [];
				const orphanEntries = findOrphanIndexEntries(existingEntries, entries);
				for (const orphan of orphanEntries) {
					err.error(`  ⚠️  Preserving non-reproduced index row: ${orphan.filePath}`);
				}
				ownEntriesByRoundFile.set(roundFile, [...entries, ...orphanEntries]);
				indexDirty = true;
				for (let i = ownEntries.length - 1; i >= 0; i--) {
					const entry = ownEntries[i];
					if (isLabeledIndexEntry(entry) && path.basename(indexRoundFileFromPath(entry.filePath)) === roundFile) {
						ownEntries.splice(i, 1);
					}
				}
				ownEntries.push(...entries, ...orphanEntries);
				modelMismatched.delete(roundFile);
			} else {
				for (const entry of entries) {
					// Issue #142: appended rows are buffered in the ordered batch list
					// and flushed once after the batch (decision 006 idempotency is
					// enforced in memory by the indexedRounds set, which gates this
					// branch).
					//
					// Issue #149: appended rows land in the host's own shard only.
					ownEntries.push(entry);
					const list = ownEntriesByRoundFile.get(roundFile);
					if (list) list.push(entry);
					else ownEntriesByRoundFile.set(roundFile, [entry]);
					indexDirty = true;
				}
			}
			// The round now has current-model rows; keep the in-memory dedup sets
			// consistent with the on-disk write above.
			indexedRounds.add(roundFile);

			completed++;
			const pct = ((completed / totalNew) * 100).toFixed(1);
			const action = needsModelReindex ? "re-indexed" : "embedded";
			err.error(`  ✅ [${completed}/${totalNew} ${pct}%] ${roundId} (${action})`);
		} catch (e) {
			errors++;
			err.error(`  ❌ [ERROR] ${roundId}: ${(e as Error).message}`);
		}
	}

	// Run with concurrency limit. Fatal errors and abort signals stop new
	// dequeues; every worker finishes its current round before cleanup starts.
	const queue = [...allRounds];
	const workers: Promise<void>[] = [];
	let fatalError: unknown;
	let hasFatalError = false;

	for (let i = 0; i < concurrency; i++) {
		workers.push(
			(async () => {
				while (queue.length > 0 && !hasFatalError && !options.signal?.aborted) {
					// Check and shift are synchronous: a signal handled between event
					// loop turns either stops this dequeue or finds the round in flight.
					const round = queue.shift();
					if (!round) continue;
					try {
						await processRound(round);
					} catch (e) {
						if (!hasFatalError) {
							hasFatalError = true;
							fatalError = e;
						}
					}
				}
			})(),
		);
	}

	const startTime = Date.now();
	await Promise.all(workers);
	const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

	let flushError: unknown;
	let hasFlushError = false;
	try {
		await flushCompletedWork();
	} catch (e) {
		hasFlushError = true;
		flushError = e;
	}
	if (hasFatalError) {
		if (hasFlushError) err.error(`❌ Flush after fatal error: ${String(flushError)}`);
		throw fatalError;
	}
	if (options.signal?.aborted) {
		if (hasFlushError) err.error(`❌ Flush after SIGINT: ${String(flushError)}`);
		return 130;
	}
	if (hasFlushError) throw flushError;

	const finalCount = ownEntries.length + foreignEntries.length;

	out.log(`\n✅ Done in ${elapsed}s. ${completed} rounds embedded, ${errors} errors.`);
	out.log(
		`   Index: ${finalCount} vectors across ${foreignArtifacts.length + 1} artifact(s) (own artifact: ${path.basename(ownArtifact)})`,
	);
	out.log(
		`   Rounds: ${f.readdirSync(roundsDir).filter((rf) => rf.endsWith(".json") && !rf.startsWith("index")).length} files`,
	);
	return 0;
}

// ─────────────────────────────────────────────
// CLI entry point
// ─────────────────────────────────────────────

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const toolsOnly = process.argv.includes("--tools-only");
	const controller = new AbortController();
	let sigintCount = 0;
	const onSigint = () => {
		sigintCount++;
		if (sigintCount > 1) process.exit(130);
		controller.abort();
		console.error("⚠️ SIGINT received; flushing completed work after in-flight rounds settle");
	};
	process.on("SIGINT", onSigint);
	try {
		const exitCode = await runDigestAll({ toolsOnly, signal: controller.signal });
		process.exitCode = exitCode === 0 && controller.signal.aborted ? 130 : exitCode;
	} finally {
		process.removeListener("SIGINT", onSigint);
	}
}

if (isMainModule(import.meta.url)) {
	main().catch((err) => {
		console.error("❌ Fatal:", err);
		process.exitCode = 1;
	});
}
