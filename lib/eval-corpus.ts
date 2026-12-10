import * as fs from "node:fs";
import * as path from "node:path";
import { collectWeakLabelExpansionsFromSessionJsonl } from "./eval-labels.ts";
import type { RoundData } from "./round-data.ts";

export function parseArgValue(args: readonly string[], name: string): string | null {
	const index = args.indexOf(name);
	return index >= 0 ? (args[index + 1] ?? null) : null;
}

export function gatherSessionFiles(sessionsDir: string, fsImpl: typeof fs = fs): string[] {
	if (!fsImpl.existsSync(sessionsDir)) return [];
	const sessionDirs = fsImpl
		.readdirSync(sessionsDir)
		.filter((entry) => entry.startsWith("--"))
		.map((entry) => path.join(sessionsDir, entry));

	return sessionDirs
		.flatMap((dir) =>
			fsImpl
				.readdirSync(dir)
				.filter((entry) => entry.endsWith(".jsonl"))
				.map((entry) => path.join(dir, entry)),
		)
		.sort();
}

export function readCorpusRounds(roundsDir: string, fsImpl: typeof fs = fs): Map<string, RoundData> {
	const roundFiles = fsImpl
		.readdirSync(roundsDir)
		.filter((entry) => entry.endsWith(".json") && entry !== "chain-read-stats.json")
		.sort();

	return new Map(
		roundFiles.map((roundFile) => [
			roundFile,
			JSON.parse(fsImpl.readFileSync(path.join(roundsDir, roundFile), "utf-8")) as RoundData,
		]),
	);
}

/**
 * Weak-label expansions per query, derived from pi session JSONL files.
 *
 * Sessions are full transcripts; a slim sampled snapshot carries only its
 * selected round files, so consumers (pool build, weak eval) must tolerate a
 * missing or empty sessions directory and derive labels from the corpus alone
 * (issue #165 SC-5). A corpus that does ship sessions still gets expansions
 * from them.
 */
export function collectQueryWeakExpansions(sessionsDir: string, fsImpl: typeof fs = fs): Map<string, string[]> {
	const combined = new Map<string, string[]>();
	for (const sessionFile of gatherSessionFiles(sessionsDir, fsImpl)) {
		const labels = collectWeakLabelExpansionsFromSessionJsonl(fsImpl.readFileSync(sessionFile, "utf-8"));
		for (const [query, expansions] of labels) {
			combined.set(query, [...(combined.get(query) ?? []), ...expansions]);
		}
	}
	return combined;
}
