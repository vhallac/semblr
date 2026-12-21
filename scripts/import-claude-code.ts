/**
 * import-claude-code.ts — Import Claude Code JSONL history into Semblr.
 *
 * Reads JSONL files under ~/.claude/projects, converts each real user turn into the
 * Semblr round format, and embeds prompt + response into the shared index.
 *
 * Usage:
 *   npx tsx scripts/import-claude-code.ts
 *
 * Options:
 *   --dry-run              Parse/count only; do not write or embed
 *   --include-sidechains   Include Claude Code subagent/sidechain transcripts
 *   --limit N             Import at most N new rounds (useful for testing)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-write.ts";
import { type ClaudeRound, claudeRoundFileName, parseClaudeCodeJsonl } from "../lib/claude-code.ts";
import { type EmbeddingModelRegistry, embedText, normalize } from "../lib/embed.ts";
import { indexRoundFileFromPath } from "../lib/index-io.ts";
import { ensureOwnIndexArtifact } from "../lib/index-sqlite-adopt.ts";
import { loadIndexSqliteMerged } from "../lib/index-sqlite-query.ts";
import {
	resolveScriptApiKey,
	resolveScriptConfig,
	resolveScriptIndexContext,
	resolveScriptModelRegistry,
	type ScriptConfigOptions,
	type ScriptIndexFs,
	scriptEmbeddingConfig,
} from "../lib/script-config.ts";

const CLAUDE_PROJECTS_DIR = process.env.CLAUDE_PROJECTS_DIR || path.resolve(os.homedir(), ".claude", "projects");
const CONCURRENCY = Number(process.env.SEMBLR_IMPORT_CONCURRENCY || "5");

type Round = ClaudeRound;

function argValue(name: string): string | null {
	const idx = process.argv.indexOf(name);
	return idx >= 0 ? (process.argv[idx + 1] ?? null) : null;
}

// ─────────────────────────────────────────────
// Walk JSONL files
// ─────────────────────────────────────────────

export function walkJsonlFiles(dir: string, deps: { fsImpl?: typeof fs } = {}): string[] {
	const f = deps.fsImpl ?? fs;
	if (!f.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of f.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkJsonlFiles(full, deps));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
	}
	return out.sort();
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────

export interface ImportClaudeCodeOptions extends ScriptConfigOptions {
	projectsDir?: string;
	roundsDir?: string;
	indexPath?: string;
	dryRun?: boolean;
	includeSidechains?: boolean;
	limit?: number | null;
	apiKey?: string;
	fetchImpl?: typeof fetch;
	modelRegistry?: EmbeddingModelRegistry;
	concurrency?: number;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: typeof fs;
	/** fs seam for the shard reads/writes and the shard lock (tests). */
	indexFsImpl?: ScriptIndexFs;
}

export async function runImportClaudeCode(options: ImportClaudeCodeOptions = {}): Promise<number> {
	const config = resolveScriptConfig(options);
	const projectsDir = options.projectsDir ?? CLAUDE_PROJECTS_DIR;
	const roundsDir = options.roundsDir ?? config.roundsDir;
	// Issue #149: the index is a set of per-host shards — the merged view
	// decides what is already indexed, writes land in the host's own shard.
	const index = resolveScriptIndexContext(config, roundsDir, options.indexPath);
	const modelRegistry = resolveScriptModelRegistry(config, options);
	const embeddingConfig = scriptEmbeddingConfig(config);
	const dryRun = options.dryRun ?? false;
	const includeSidechains = options.includeSidechains ?? false;
	const limit = options.limit ?? null;
	const concurrency = Math.max(1, options.concurrency ?? CONCURRENCY);
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const f = options.fsImpl ?? fs;

	const apiKey = dryRun ? null : await resolveScriptApiKey(config, { ...options, modelRegistry });
	if (!dryRun && !apiKey) {
		err.error("❌ OPENROUTER_API_KEY required");
		return 1;
	}

	const files = walkJsonlFiles(projectsDir, { fsImpl: f });
	out.log(`📂 Found ${files.length} Claude Code JSONL files in ${projectsDir}`);
	out.log(`   sidechains: ${includeSidechains ? "included" : "skipped (use --include-sidechains to include)"}`);

	const allRounds: Round[] = [];
	let parseErrors = 0;
	for (const file of files) {
		try {
			allRounds.push(
				...parseClaudeCodeJsonl(f.readFileSync(file, "utf-8"), {
					filePath: file,
					projectsDir,
					includeSidechains,
				}),
			);
		} catch (e) {
			parseErrors++;
			err.error(`⚠ ${(e as Error).message}`);
		}
	}

	// Issue #158 (unit-018): the skip guard reads the SQLite merged view — the
	// script's own appends (now SQLite rows via the appendRow seam) must be
	// visible to it, or a re-import re-embeds everything.
	const indexed = new Set(
		loadIndexSqliteMerged(index.shardRoot, { configuredHostId: config.hostId }).map((entry) =>
			path.basename(indexRoundFileFromPath(entry.filePath)),
		),
	);
	const seen = new Set<string>();
	let duplicates = 0;
	let alreadyIndexed = 0;
	let newRounds = allRounds.filter((round) => {
		const file = claudeRoundFileName(round);
		if (seen.has(file)) {
			duplicates++;
			return false;
		}
		seen.add(file);
		if (indexed.has(file)) {
			alreadyIndexed++;
			return false;
		}
		return true;
	});
	if (limit != null && Number.isFinite(limit)) newRounds = newRounds.slice(0, limit);

	out.log(`📊 Parsed rounds: ${allRounds.length}`);
	out.log(
		`📊 New rounds to import: ${newRounds.length} (${alreadyIndexed} already indexed, ${duplicates} duplicate in source, ${parseErrors} parse errors)`,
	);

	if (dryRun || newRounds.length === 0) return 0;

	// PR-174 R2.F1: the script's first write must not create a bare artifact.
	// Mirrors scripts/digest-session.ts — ensureOwnIndexArtifact runs before the
	// first appendRow, so the own artifact carries its import_marker (and any
	// legacy CSV is adopted). Without it, every later ensureOwnIndexArtifact
	// call hits the healthy-artifact early return and the legacy corpus is
	// stranded forever.
	ensureOwnIndexArtifact(index.shardRoot, { configuredHostId: config.hostId, fsImpl: options.indexFsImpl });

	f.mkdirSync(roundsDir, { recursive: true });
	let completed = 0;
	let errors = 0;

	async function processRound(round: Round) {
		const file = claudeRoundFileName(round);
		// Atomic (decision-015): tmp write + rename, so a failure leaves the
		// existing round file byte-identical.
		atomicWriteFileSync(path.resolve(roundsDir, file), JSON.stringify(round, null, 2), f);
		try {
			const promptVec = await embedText(round.userPrompt.slice(0, config.embeddingMaxTokens), apiKey!, {
				fetchImpl: options.fetchImpl,
				config: embeddingConfig,
				modelRegistry,
			});
			index.appendRow(`${file}:prompt`, normalize(promptVec), config.embeddingModel);
			const respText = round.responseSequence.slice(0, config.embeddingMaxTokens);
			if (respText) {
				const respVec = await embedText(respText, apiKey!, {
					fetchImpl: options.fetchImpl,
					config: embeddingConfig,
					modelRegistry,
				});
				index.appendRow(`${file}:response`, normalize(respVec), config.embeddingModel);
			}
			completed++;
			err.error(`  ✅ [${completed}/${newRounds.length}] ${file} ${round.cwd ?? ""}`);
		} catch (e) {
			errors++;
			err.error(`  ❌ [ERROR] ${file}: ${(e as Error).message}`);
		}
	}

	const queue = [...newRounds];
	const workers = Array.from({ length: concurrency }, async () => {
		while (queue.length > 0) await processRound(queue.shift()!);
	});

	const started = Date.now();
	await Promise.all(workers);
	const elapsed = ((Date.now() - started) / 1000).toFixed(1);
	const vectors = index.readMergedEntries().length;
	const roundFiles = f.existsSync(roundsDir)
		? f.readdirSync(roundsDir).filter((rf) => rf.endsWith(".json")).length
		: 0;

	out.log(`\n✅ Done in ${elapsed}s. ${completed} Claude Code rounds imported, ${errors} errors.`);
	out.log(`   Index: ${vectors} vectors at ${index.ownArtifactPath}`);
	out.log(`   Rounds: ${roundFiles} files at ${roundsDir}`);
	return 0;
}

// ─────────────────────────────────────────────
// CLI entry point
// ─────────────────────────────────────────────

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runImportClaudeCode({
		dryRun: process.argv.includes("--dry-run"),
		includeSidechains: process.argv.includes("--include-sidechains"),
		limit: argValue("--limit") !== null ? Number(argValue("--limit")) : null,
	});
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((e) => {
		console.error("❌ Fatal:", e);
		process.exit(1);
	});
}
