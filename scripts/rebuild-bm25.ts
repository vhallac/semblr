/**
 * rebuild-bm25.ts — Rebuild Semblr's BM25 keyword index from saved round files.
 *
 * Usage:
 *   npx tsx scripts/rebuild-bm25.ts
 */

import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { openBm25Store, ownBm25SqlitePath, rebuildBm25StoreFromRounds } from "../lib/bm25-store.ts";
import { resolveScriptConfig, type ScriptConfigOptions } from "../lib/script-config.ts";

export interface RebuildBm25Options extends ScriptConfigOptions {
	roundsDir?: string;
	/** Host id override for tests; defaults to the configured host id (`config.hostId`). */
	hostname?: string;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: Pick<
		typeof fs,
		"existsSync" | "mkdirSync" | "readFileSync" | "readdirSync" | "writeFileSync" | "renameSync"
	>;
}

export async function runRebuildBm25(options: RebuildBm25Options = {}): Promise<number> {
	const config = resolveScriptConfig(options);
	const roundsDir = options.roundsDir ?? config.roundsDir;
	// Issue #159 (unit-003): the rebuild targets the host's own SQLite store
	// (`index.bm25.<hostId>.sqlite`) and is driven by the round files alone
	// (D-010: the DB is a derived cache, never the source of truth). The whole
	// document set is replaced in one transaction; no legacy JSON is parsed —
	// the JSON artifact stays on disk untouched (D-b).
	const hostId = options.hostname ?? config.hostId;
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const f = options.fsImpl ?? fs;

	if (!f.existsSync(roundsDir)) {
		err.error(`Rounds directory does not exist: ${roundsDir}`);
		return 1;
	}

	const store = openBm25Store(roundsDir, { configuredHostId: hostId, fsImpl: f });
	// PR-177 F7: restore the pre-#159 standalone-rebuild behavior — every
	// unreadable round is reported on stderr in the legacy message format,
	// while the rebuild still proceeds with the remaining rounds.
	const rebuilt = rebuildBm25StoreFromRounds(store, roundsDir, {
		fsImpl: f,
		onUnreadableRound: (fileName, reason) => err.error(`Skipping unreadable round ${fileName}: ${reason}`),
	});
	out.log(`Rebuilt BM25 index: ${rebuilt} rounds at ${ownBm25SqlitePath(roundsDir, { configuredHostId: hostId })}`);
	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runRebuildBm25();
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((err) => {
		console.error("Error:", err);
		process.exit(1);
	});
}
