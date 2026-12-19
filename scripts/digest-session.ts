/**
 * digest-session.ts — Parse a pi session JSONL into rounds, embed them through
 * the configured Semblr provider/model, and build a vector index for semblr.
 *
 * Usage:
 *   npx tsx scripts/digest-session.ts <session-file>
 *
 * Output (default, override with Semblr settings or SEMBLR_ROUNDS_DIR):
 *   ~/.pi/agent/semblr/rounds/<id>.json  — each round as a file
 *   ~/.pi/agent/semblr/rounds/index.<hostId>.sqlite — this host's vector index
 *     artifact (issue #158); reads span every host's SQLite artifact
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type AtomicWriteFs, atomicWriteFileSync } from "../lib/atomic-write.ts";
import {
	deleteBm25Round,
	LEGACY_BM25_FILENAME,
	loadBm25Index,
	ownBm25IndexPath,
	roundTextForBm25,
	upsertBm25Round,
	writeBm25Index,
} from "../lib/bm25-index.ts";
import { type EmbeddingModelRegistry, embedText, normalize } from "../lib/embed.ts";
import { findStaleContentMatches as findStaleContentMatchesInDir, indexRoundFileFromPath } from "../lib/index-io.ts";
import { ensureOwnIndexArtifact } from "../lib/index-sqlite-adopt.ts";
import { parsePiSessionJsonl, reconstructPiSessionRounds } from "../lib/pi-session.ts";
import { buildPromptEmbeddingInput } from "../lib/round-capture.ts";
import {
	resolveScriptApiKey,
	resolveScriptConfig,
	resolveScriptIndexContext,
	resolveScriptModelRegistry,
	type ScriptConfigOptions,
	type ScriptIndexFs,
	scriptEmbeddingConfig,
} from "../lib/script-config.ts";

// ─────────────────────────────────────────────
// Parse session into rounds
// ─────────────────────────────────────────────

export function parseSession(filePath: string) {
	return reconstructPiSessionRounds(parsePiSessionJsonl(fs.readFileSync(filePath, "utf-8")));
}

// ─────────────────────────────────────────────
// Embedding via configured provider/model (wraps lib/embed for backward compat)
// ─────────────────────────────────────────────

export { normalize };

export interface EmbedOptions extends ScriptConfigOptions {
	apiKey?: string;
	fetchImpl?: typeof fetch;
	modelRegistry?: EmbeddingModelRegistry;
}

export async function embed(text: string, options: EmbedOptions = {}): Promise<number[]> {
	const config = resolveScriptConfig(options);
	const apiKey = await resolveScriptApiKey(config, options);
	if (!apiKey) {
		throw new Error("OPENROUTER_API_KEY environment variable required");
	}
	const modelRegistry = resolveScriptModelRegistry(config, options);
	const { embedText } = await import("../lib/embed.ts");
	return embedText(text, apiKey, {
		fetchImpl: options.fetchImpl,
		config: scriptEmbeddingConfig(config),
		modelRegistry,
	});
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────

export interface DigestSessionOptions extends ScriptConfigOptions {
	sessionFile?: string;
	roundsDir?: string;
	indexPath?: string;
	apiKey?: string;
	fetchImpl?: typeof fetch;
	modelRegistry?: EmbeddingModelRegistry;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: AtomicWriteFs;
	/** fs seam for the shard reads/writes and the shard lock (tests). */
	indexFsImpl?: ScriptIndexFs;
}

export async function runDigestSession(options: DigestSessionOptions = {}): Promise<number> {
	const sessionFile = options.sessionFile;
	const config = resolveScriptConfig(options);
	const roundsDir = options.roundsDir ?? config.roundsDir;
	// Issue #149: the index is a set of per-host shards — reads see every
	// shard, writes land in the host's own shard (`index.<hostname>`).
	const index = resolveScriptIndexContext(config, roundsDir, options.indexPath, {
		fsImpl: options.indexFsImpl,
		script: "digest-session",
	});
	// Issue #158 (unit-018): the vector index is the host's own SQLite artifact
	// (`index.<hostId>.sqlite`); a legacy CSV (the legacy `index.csv` or the
	// host's own CSV shard) is converted by this first write (A-2), so the
	// merged read below sees every historical row before the skip check runs.
	ensureOwnIndexArtifact(index.shardRoot, { configuredHostId: config.hostId, fsImpl: options.indexFsImpl });
	const bm25IndexPath = ownBm25IndexPath(roundsDir, config.hostId);
	const bm25LegacyPath = path.join(roundsDir, LEGACY_BM25_FILENAME);
	const modelRegistry = resolveScriptModelRegistry(config, options);
	const embeddingConfig = scriptEmbeddingConfig(config);
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;

	if (!sessionFile) {
		err.error("Usage: npx tsx scripts/digest-session.ts <session-file>");
		return 1;
	}

	// Issue #152 F1: hoist the BM25 load above the round loop and seed-from-legacy
	// when the host has no own BM25 artifact yet but a legacy `index.bm25.json`
	// exists — the flushed artifact is then a superset of the legacy content, so
	// the adopt-on-flush rename keeps every legacy row even when this session
	// does not contain them.
	let bm25Index = loadBm25Index(bm25IndexPath);
	if (!fs.existsSync(bm25IndexPath) && fs.existsSync(bm25LegacyPath)) {
		bm25Index = loadBm25Index(bm25LegacyPath);
	}

	out.log(`📂 Session: ${sessionFile}`);
	const rounds = parseSession(sessionFile);
	out.log(`📊 Parsed ${rounds.length} rounds`);

	// Ensure rounds directory
	fs.mkdirSync(roundsDir, { recursive: true });

	let embedded = 0;
	let skipped = 0;

	for (const { round, roundFile } of rounds) {
		// Check for stale files whose stored full hash material belongs under this
		// content-hash filename. If found, migrate old index entries before deleting
		// old files so the round remains retrievable even if embedding is unavailable.
		const staleFiles = findStaleContentMatchesInDir(roundsDir, roundFile);
		const removableStaleFiles: string[] = [];
		for (const staleFile of staleFiles) {
			// The migration rewrites the host's own SQLite artifact with one atomic
			// UPDATE (a crash leaves it at the last committed state; a concurrent
			// append blocks on SQLite's write lock).
			index.migrateOwnRows(staleFile, roundFile);
			// A foreign shard may still hold rows for the stale file: this host
			// rewrites only its own shard, so deleting the file would leave
			// those rows dangling. Keep the file and report it instead.
			if (index.foreignShardsReferencing(staleFile).length > 0) {
				out.log(`  ⚠️  Stale file kept (referenced by another host's shard): ${staleFile}`);
				continue;
			}
			removableStaleFiles.push(staleFile);
		}

		// Always write the round file (idempotent) before deleting stale copies.
		// Atomic (decision-015): tmp write + rename, so a failure leaves the
		// existing round file byte-identical.
		atomicWriteFileSync(path.resolve(roundsDir, roundFile), JSON.stringify(round, null, 2), options.fsImpl);
		upsertBm25Round(bm25Index, roundFile, roundTextForBm25(round));
		for (const staleFile of removableStaleFiles) {
			deleteBm25Round(bm25Index, staleFile);
		}
		writeBm25Index(bm25IndexPath, bm25Index);
		for (const staleFile of removableStaleFiles) {
			fs.unlinkSync(path.join(roundsDir, staleFile));
			out.log(`  ♻️  Migrated stale: ${staleFile} → ${roundFile}`);
		}

		// Refresh existing set after potential deletions — the merged shard
		// view, so a round another host embedded is not embedded twice.
		const freshExisting = new Set(
			index.readMergedEntries().map((e) => path.basename(indexRoundFileFromPath(e.filePath))),
		);
		if (freshExisting.has(roundFile)) {
			skipped++;
			continue;
		}

		// Embed prompt — noise-cleaned under the current #106 cleanup heuristics, clipped to
		// the configured embeddingMaxTokens (issue #107 F4), and stamped with the embedding-input
		// hash so `just migrate` can detect later convention changes. Matches the extension capture path.
		out.log(`  🔄 Embedding round ${round.turnIndex + 1}/${rounds.length}...`);
		const apiKey = await resolveScriptApiKey(config, options);
		if (!apiKey) {
			throw new Error("OPENROUTER_API_KEY environment variable required");
		}
		const { text: promptInput, hash: promptInputHash } = buildPromptEmbeddingInput(
			round.userPrompt,
			{
				fenceMaxChars: config.promptNoiseFenceMaxChars,
				jsonMaxChars: config.promptNoiseJsonMaxChars,
				repeatMaxChars: config.promptNoiseRepeatMaxChars,
			},
			config.embeddingMaxTokens,
		);
		const promptVector = await embedText(promptInput, apiKey, {
			fetchImpl: options.fetchImpl,
			config: embeddingConfig,
			modelRegistry,
		});
		index.appendRow(`${roundFile}:prompt`, normalize(promptVector), config.embeddingModel, promptInputHash);

		// Embed response
		const respVector = await embedText(round.responseSequence.slice(0, config.embeddingMaxTokens), apiKey, {
			fetchImpl: options.fetchImpl,
			config: embeddingConfig,
			modelRegistry,
		});
		index.appendRow(`${roundFile}:response`, normalize(respVector), config.embeddingModel);

		embedded++;
	}

	out.log(`\n✅ Done. ${embedded} new rounds embedded, ${skipped} already in index.`);
	out.log(`   Index: ${index.ownArtifactPath} (${index.readMergedEntries().length} vectors)`);
	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runDigestSession({ sessionFile: process.argv[2] });
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((err) => {
		console.error("❌ Error:", err);
		process.exit(1);
	});
}
