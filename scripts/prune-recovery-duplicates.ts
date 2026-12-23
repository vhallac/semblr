/**
 * prune-recovery-duplicates.ts — Detect and remove duplicate rounds created by
 * the recovery/backfill hash-mismatch bug.
 *
 * Background: the backfill parse path trimmed tool-result text while the live
 * capture path did not, so rounds containing tool results with trailing
 * whitespace hashed differently on recovery and were re-recovered as duplicate
 * round files under new IDs. The capture path has been fixed; this tool cleans
 * up the resulting duplicates (recover-then-keep the live/original round).
 *
 * Detection: two rounds are duplicates when their canonical content matches —
 * userPrompt, responseSequence, and tool-call arguments/results (all compared
 * trailing-whitespace-insensitively, since that divergence was the bug).
 * Within each duplicate group the keeper is a non-recovered round (earliest
 * first, falling back to the earliest recovered round). Only recovered rounds
 * newer than the cutoff (default: 7 days) are ever pruned.
 *
 * Index cleanup (issue #149): the index is a set of per-host shards
 * (`index.<host>`). This host cleans its own shard only — a foreign shard is
 * never rewritten, and a duplicate round file a foreign shard still references
 * is kept (the other host prunes it). The tools fulltext index and the BM25
 * index stay single artifacts.
 *
 * Usage:
 *   npx tsx scripts/prune-recovery-duplicates.ts            # dry run (default)
 *   npx tsx scripts/prune-recovery-duplicates.ts --apply    # actually delete
 *   npx tsx scripts/prune-recovery-duplicates.ts --days=14  # widen the window
 *
 * Override rounds dir (default from config, ~/.pi/agent/semblr/rounds):
 *   SEMBLR_ROUNDS_DIR=/custom/path npx tsx scripts/prune-recovery-duplicates.ts
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-write.ts";
import { openBm25Store, ownBm25SqlitePath, rebuildBm25StoreFromRounds } from "../lib/bm25-store.ts";
import { describeForeignIndexArtifacts } from "../lib/foreign-backlog.ts";
// Shared duplicate key lives in lib/hash.ts so the backfill existence check
// uses the exact same canonicalization as this prune script.
import { canonicalDuplicateKey } from "../lib/hash.ts";
import { indexRoundFileFromPath } from "../lib/index-io.ts";
import { ensureOwnIndexArtifact } from "../lib/index-sqlite-adopt.ts";
import { type IndexSqliteWriteRow, readIndexSqliteRows, rewriteOwnIndexSqlite } from "../lib/index-sqlite-write.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import {
	reportForeignArtifacts,
	resolveScriptConfig,
	resolveScriptIndexContext,
	type ScriptConfigOptions,
} from "../lib/script-config.ts";
import { ownToolIndexPath, readToolIndexLines } from "../lib/search-tools.ts";

export { canonicalDuplicateKey };

interface ToolCallDetail {
	name?: string;
	arguments?: string;
	result_summary?: string;
	result_full?: string;
}

interface RoundLike {
	userPrompt?: string;
	responseSequence?: string;
	toolCalls?: ToolCallDetail[];
	recovered?: boolean;
}

export interface RoundRecord {
	filename: string;
	key: string;
	recovered: boolean;
	mtimeMs: number;
}

export interface PrunePlan {
	keeper: string;
	prunes: string[];
}

export function selectPrunes(records: RoundRecord[], cutoffMs: number): PrunePlan[] {
	const groups = new Map<string, RoundRecord[]>();
	for (const rec of records) {
		const group = groups.get(rec.key) ?? [];
		group.push(rec);
		groups.set(rec.key, group);
	}

	const plans: PrunePlan[] = [];
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		// Prefer keeping a live (non-recovered) round; earliest file wins.
		const sorted = [...group].sort((a, b) => a.mtimeMs - b.mtimeMs);
		const live = sorted.filter((r) => !r.recovered);
		const keeper = (live.length > 0 ? live : sorted)[0];
		const prunes = sorted
			.filter((r) => r.filename !== keeper.filename && r.recovered && r.mtimeMs >= cutoffMs)
			.map((r) => r.filename);
		if (prunes.length > 0) plans.push({ keeper: keeper.filename, prunes });
	}
	return plans;
}

function parseDaysArg(args: string[]): number {
	for (const arg of args) {
		const m = /^--days=(\d+)$/.exec(arg);
		if (m) return Number(m[1]);
	}
	return 7;
}

export interface PruneOptions extends ScriptConfigOptions {
	args?: string[];
	roundsDir?: string;
	cutoffMs?: number;
	/** Hostname override for tests; defaults to os.hostname(). */
	hostname?: string;
	out?: (line: string) => void;
}

export async function pruneRecoveryDuplicates(options: PruneOptions = {}): Promise<void> {
	const out = options.out ?? console.log;
	const args = options.args ?? process.argv.slice(2);
	const apply = args.includes("--apply");
	const cutoffMs = options.cutoffMs ?? Date.now() - parseDaysArg(args) * 24 * 60 * 60 * 1000;

	const config = resolveScriptConfig(options);
	const roundsDir = options.roundsDir ?? config.roundsDir;
	// Issue #152/#159: the keyword artifacts are the host's own — the BM25
	// store (`index.bm25.<hostId>.sqlite`, issue #159) and the tools fulltext
	// index (`index-tools.<hostId>.fulltext.csv`). The legacy JSON BM25
	// surface is retired (unit-005); leftover JSON files stay untouched (D-b).
	const hostId = options.hostname ?? config.hostId;
	// Issue #158 (unit-009): the index is the host's own SQLite artifact
	// (index.<hostId>.sqlite). This host cleans its own artifact only — a
	// foreign artifact is never rewritten (D-025), and a duplicate round file
	// a foreign artifact still references is kept (the other host prunes it).
	// The tools fulltext index and the BM25 index stay single artifacts.
	const index = resolveScriptIndexContext(config, roundsDir, {
		hostname: options.hostname,
	});
	// A round file a foreign artifact still references is kept: the foreign row
	// cannot be rewritten by this host, so deleting the file would leave the
	// other host's rows dangling. That host prunes it.
	const foreignReferenced = new Set(
		describeForeignIndexArtifacts(index.shardRoot, { configuredHostId: hostId }).flatMap((a) => a.roundFiles),
	);

	const records: RoundRecord[] = [];
	for (const entry of fs.readdirSync(roundsDir)) {
		if (!entry.endsWith(".json") || entry.startsWith("index")) continue;
		const filePath = path.join(roundsDir, entry);
		const stat = fs.statSync(filePath);
		let round: RoundLike;
		try {
			round = JSON.parse(fs.readFileSync(filePath, "utf-8"));
		} catch {
			out(`SKIP (unparseable): ${entry}`);
			continue;
		}
		records.push({
			filename: entry,
			key: canonicalDuplicateKey(round),
			recovered: round.recovered === true,
			mtimeMs: stat.mtimeMs,
		});
	}

	const candidatePlans = selectPrunes(records, cutoffMs);
	// A duplicate whose twin is referenced by a foreign shard is not pruned by
	// this host (its round file must stay for the other host's rows).
	const plans = candidatePlans
		.map((plan) => ({ ...plan, prunes: plan.prunes.filter((filename) => !foreignReferenced.has(filename)) }))
		.filter((plan) => plan.prunes.length > 0);
	const allPrunes = new Set(plans.flatMap((p) => p.prunes));
	const keptForForeign = candidatePlans
		.flatMap((plan) => plan.prunes)
		.filter((filename) => foreignReferenced.has(filename) && !allPrunes.has(filename));

	out(`Rounds scanned: ${records.length}`);
	out(`Duplicate groups with prunable recovered twins: ${plans.length}`);
	out(`Rounds to prune: ${allPrunes.size} (cutoff: ${new Date(cutoffMs).toISOString()})`);
	for (const filename of keptForForeign) {
		out(`  kept (referenced by a foreign artifact): ${filename}`);
	}
	out(apply ? "Mode: APPLY" : "Mode: DRY RUN (pass --apply to delete)");

	for (const plan of plans) {
		out(`\nkeeper: ${plan.keeper}`);
		for (const victim of plan.prunes) out(`  prune: ${victim}`);
	}

	if (!apply || allPrunes.size === 0) return;

	for (const filename of allPrunes) {
		fs.unlinkSync(path.join(roundsDir, filename));
	}

	// Issue #158 (unit-009): the index rows of the deleted rounds are dropped
	// from this host's own artifact only (a legacy index.csv is imported by
	// the first write, A-2); a foreign artifact is never rewritten here (D-025).
	// The wholesale rewrite carries the baseline semantics: rows appended after
	// the snapshot are preserved by the write transaction's re-read.
	ensureOwnIndexArtifact(roundsDir, { configuredHostId: hostId });
	const ownRows = readIndexSqliteRows(index.ownArtifactPath);
	const roundFileOf = (entry: IndexEntry): string => path.basename(indexRoundFileFromPath(entry.filePath));
	const keptRows = ownRows.filter((entry) => !allPrunes.has(roundFileOf(entry)));
	if (keptRows.length !== ownRows.length) {
		const toWriteRow = (entry: IndexEntry): IndexSqliteWriteRow => {
			const row: IndexSqliteWriteRow = { filePath: entry.filePath, vector: entry.vector };
			if (entry.model !== undefined) row.model = entry.model;
			if (entry.embeddingInputHash !== undefined) row.embeddingInputHash = entry.embeddingInputHash;
			return row;
		};
		rewriteOwnIndexSqlite(roundsDir, keptRows.map(toWriteRow), {
			configuredHostId: hostId,
			baselineEntries: ownRows.map(toWriteRow),
		});
		out(`Index cleaned: ${index.ownArtifactPath} (${ownRows.length - keptRows.length} rows removed)`);
	}

	// The tools fulltext index stays a single artifact (never a shard).
	const toolIndexPath = ownToolIndexPath(roundsDir, hostId);
	if (fs.existsSync(toolIndexPath)) {
		const lines = readToolIndexLines(toolIndexPath);
		const kept = lines.filter((line) => !allPrunes.has(line.slice(0, line.indexOf(","))));
		if (kept.length !== lines.length) {
			atomicWriteFileSync(toolIndexPath, kept.length > 0 ? `${kept.join("\n")}\n` : "");
			out(`Index cleaned: ${toolIndexPath} (${lines.length - kept.length} rows removed)`);
		}
	}

	// Issue #159 (unit-005): the BM25 rebuild goes through the SQLite store —
	// round files are truth (D-010); the legacy JSON artifact surface is retired.
	const bm25Store = openBm25Store(roundsDir, { configuredHostId: hostId, fsImpl: fs });
	const rebuilt = rebuildBm25StoreFromRounds(bm25Store, roundsDir, { fsImpl: fs });
	out(`BM25 index rebuilt: ${rebuilt} rounds at ${ownBm25SqlitePath(roundsDir, { configuredHostId: hostId })}`);
	out(`Pruned ${allPrunes.size} duplicate round files.`);
	reportForeignArtifacts(index.shardRoot, "prune-recovery-duplicates", path.basename(index.ownArtifactPath), hostId, {
		log: out,
	});
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
	pruneRecoveryDuplicates().catch((err) => {
		console.error(err);
		process.exitCode = 1;
	});
}
