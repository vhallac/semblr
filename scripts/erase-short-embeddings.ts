/**
 * erase-short-embeddings.ts — Remove embeddings for short-prompt rounds from the own SQLite index
 *
 * Short prompts (< RELEVANCE_LIST_MIN_WORDS words, default 20) produce noisy embeddings
 * that waste API credits, pollute the vector index, and cause false-positive search matches.
 *
 * This script:
 *   1. Ensures the own `index.<hostId>.sqlite` artifact, adopting a legacy CSV on first write
 *   2. Reads all :prompt rows from that artifact
 *   3. For each, loads the round JSON and checks userPrompt word count
 *   4. If word count < 20, deletes BOTH :prompt and :response rows from the own SQLite artifact
 *   5. Deletes promptEmbedding from round JSON files not referenced by a foreign artifact
 *
 * Usage:
 *   npx tsx scripts/erase-short-embeddings.ts          # perform removal
 *   npx tsx scripts/erase-short-embeddings.ts --dry-run # preview only
 *   npx tsx scripts/erase-short-embeddings.ts --backup  # create backup before modifying
 *
 * Override rounds dir (default ~/.pi/agent/semblr/rounds):
 *   SEMBLR_ROUNDS_DIR=/custom/path npx tsx scripts/erase-short-embeddings.ts
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describeForeignIndexArtifacts } from "../lib/foreign-backlog.ts";
import { ensureOwnIndexArtifact } from "../lib/index-sqlite-adopt.ts";
import { type IndexSqliteWriteRow, readIndexSqliteRows, rewriteOwnIndexSqlite } from "../lib/index-sqlite-write.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import {
	reportForeignArtifacts,
	resolveScriptConfig,
	resolveScriptIndexContext,
	type ScriptConfigOptions,
} from "../lib/script-config.ts";

// ─────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────

const MIN_WORDS = Number.parseInt(process.env.RELEVANCE_LIST_MIN_WORDS ?? "20", 10);

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function countWords(text: string): number {
	return text.split(/\s+/).filter((w) => w.length > 0).length;
}

interface RowLabel {
	suffix: string; // :prompt, :response, :round, or :summary
	roundFile: string; // e.g. "abc123.json"
}

// Issue #158 (unit-009): rows are structured — the stored file path carries
// the label (`<round>.json:<suffix>`); there is no line codec anymore.
function rowLabel(filePath: string): RowLabel | null {
	const colonIdx = filePath.lastIndexOf(":");
	if (colonIdx === -1) return null;
	return { suffix: filePath.slice(colonIdx), roundFile: path.basename(filePath.slice(0, colonIdx)) };
}

function toWriteRow(entry: IndexEntry): IndexSqliteWriteRow {
	const row: IndexSqliteWriteRow = { filePath: entry.filePath, vector: entry.vector };
	if (entry.model !== undefined) row.model = entry.model;
	if (entry.embeddingInputHash !== undefined) row.embeddingInputHash = entry.embeddingInputHash;
	return row;
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────

export interface EraseShortEmbeddingsOptions extends ScriptConfigOptions {
	args?: string[];
	roundsDir?: string;
	minWords?: number;
	now?: () => number;
	/** Hostname override for tests; defaults to os.hostname(). */
	hostname?: string;
	stdout?: Pick<typeof console, "log" | "error">;
}

export function runEraseShortEmbeddings(options: EraseShortEmbeddingsOptions = {}): number {
	const args = options.args ?? [];
	const dryRun = args.includes("--dry-run");
	const doBackup = args.includes("--backup");
	const verbose = args.includes("--verbose");
	const config = resolveScriptConfig(options);
	const roundsDir = options.roundsDir ?? config.roundsDir;
	// Issue #158 (unit-009): the index is the host's own SQLite artifact
	// (index.<hostId>.sqlite). The rewrite touches the own artifact only —
	// a foreign artifact is never rewritten (D-025) and stays byte-identical.
	const index = resolveScriptIndexContext(config, roundsDir, {
		hostname: options.hostname,
	});
	const hostId = options.hostname ?? config.hostId;
	const minWords = options.minWords ?? MIN_WORDS;
	const out = options.stdout ?? console;

	if (!fs.existsSync(roundsDir)) {
		out.error(`✗ Rounds directory does not exist: ${roundsDir}`);
		return 1;
	}

	// Issue #158 (unit-009): the detection read is the own SQLite artifact.
	// Import-on-first-write (A-2): a legacy index.csv is converted into the
	// artifact here, so the read sees every row; the artifact is created even
	// on a no-op run (the digest-all convention).
	ensureOwnIndexArtifact(roundsDir, { configuredHostId: hostId });
	const indexLines = readIndexSqliteRows(index.ownArtifactPath);
	if (indexLines.length === 0) {
		console.log("No index entries found. Nothing to do.");
		reportForeignArtifacts(
			index.shardRoot,
			"erase-short-embeddings",
			path.basename(index.ownArtifactPath),
			hostId,
			out,
		);
		return 0;
	}

	out.log(`Found ${indexLines.length} index entries (${index.ownArtifactPath})`);

	// Backup
	if (doBackup && !dryRun) {
		if (fs.existsSync(index.ownArtifactPath)) {
			const backupPath = `${index.ownArtifactPath}.bak-${options.now?.() ?? Date.now()}`;
			fs.copyFileSync(index.ownArtifactPath, backupPath);
			out.log(`Backup created: ${backupPath}`);
		}
	}

	// Parse all entries
	const entries = indexLines.map((entry) => rowLabel(entry.filePath)).filter((e): e is RowLabel => e !== null);
	out.log(`Parsed ${entries.length} valid index entries`);

	// Find which round files have short prompts
	const shortRoundFiles = new Set<string>();
	const shortRoundPaths = new Set<string>();

	for (const entry of entries) {
		if (entry.suffix !== ":prompt") continue;
		if (shortRoundFiles.has(entry.roundFile)) continue; // already checked

		const roundPath = `${roundsDir}/${entry.roundFile}`;
		if (!fs.existsSync(roundPath)) {
			if (verbose) console.log(`  ✗ Round file missing: ${entry.roundFile}`);
			continue;
		}

		try {
			const data = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
			const promptText = data.userPrompt ?? "";
			const wordCount = countWords(promptText);

			if (wordCount < minWords) {
				shortRoundFiles.add(entry.roundFile);
				shortRoundPaths.add(roundPath);
				if (verbose) {
					out.log(`  ✓ Short prompt (${wordCount} words): ${entry.roundFile} — "${promptText.slice(0, 80)}..."`);
				}
			}
		} catch {
			out.error(`  ✗ Failed to parse round file: ${entry.roundFile}`);
		}
	}

	if (shortRoundFiles.size === 0) {
		console.log("No short-prompt rounds found. Nothing to do.");
		return 0;
	}

	out.log(`\nFound ${shortRoundFiles.size} short-prompt round files to clean`);

	// Filter out rows for short-prompt rounds (both :prompt and :response)
	const retained = indexLines.filter((entry) => {
		const label = rowLabel(entry.filePath);
		if (!label) return true; // keep unlabeled rows
		return !shortRoundFiles.has(label.roundFile);
	});

	const removed = indexLines.length - retained.length;
	out.log(`Would remove ${removed} index entries (${retained.length} retained)`);

	if (!dryRun) {
		// Wholesale rewrite with the baseline semantics (unit-018): rows
		// appended after the detection snapshot are re-read under the write
		// transaction and kept; a foreign artifact is never rewritten (D-025).
		rewriteOwnIndexSqlite(roundsDir, retained.map(toWriteRow), {
			configuredHostId: hostId,
			baselineEntries: indexLines.map(toWriteRow),
		});
		out.log(`✓ Updated ${path.basename(index.ownArtifactPath)} (${removed} entries removed)`);

		// Delete promptEmbedding field from round JSON files
		let cleanedFiles = 0;
		// Round files a foreign artifact still references — the round file is
		// shared, so this host leaves those untouched (issue #158, D-025).
		const foreignReferenced = new Set(
			describeForeignIndexArtifacts(index.shardRoot, { configuredHostId: hostId }).flatMap((a) => a.roundFiles),
		);
		for (const roundPath of shortRoundPaths) {
			// A foreign shard may still hold rows for this round: the round file
			// is shared, so this host leaves it untouched and reports it instead.
			const roundFile = path.basename(roundPath);
			if (foreignReferenced.has(roundFile)) {
				out.log(`  ⚠️  Round file kept (referenced by another host's artifact): ${roundFile}`);
				continue;
			}
			try {
				const data = JSON.parse(fs.readFileSync(roundPath, "utf-8"));
				if (data.promptEmbedding) {
					delete data.promptEmbedding;
					fs.writeFileSync(`${roundPath}.tmp.${process.pid}`, JSON.stringify(data, null, 2));
					fs.renameSync(`${roundPath}.tmp.${process.pid}`, roundPath);
					cleanedFiles++;
				}
			} catch {
				out.error(`  ✗ Failed to clean round file: ${roundPath}`);
			}
		}
		out.log(`✓ Cleaned promptEmbedding from ${cleanedFiles} round files`);
	} else {
		out.log(`~ Dry run: would remove ${removed} index entries`);
		out.log(`~ Dry run: would clean promptEmbedding from ${shortRoundPaths.size} round files`);
	}

	reportForeignArtifacts(index.shardRoot, "erase-short-embeddings", path.basename(index.ownArtifactPath), hostId, out);

	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

if (isMainModule(import.meta.url)) {
	const exitCode = runEraseShortEmbeddings({ args: process.argv.slice(2) });
	if (exitCode !== 0) process.exit(exitCode);
}
