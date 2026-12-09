import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { RoundData } from "../lib/round-data.ts";

const EXCLUDED_ROUND_FILE = /^index|chain-read-stats\.json$/;

export interface CorpusExclusion {
	roundId: string;
	reason: "unreadable-round" | "invalid-round" | "missing-parent" | "cycle";
	detail: string;
}

export interface ChainIntegrityReport {
	exclusions: CorpusExclusion[];
}

type ParsedRound = { ok: true; round: RoundData } | { ok: false; reason: CorpusExclusion["reason"]; detail: string };

function parseRoundFile(raw: string): ParsedRound {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { ok: false, reason: "unreadable-round", detail: "round JSON could not be parsed" };
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, reason: "invalid-round", detail: "round JSON is not an object" };
	}
	const round = value as Partial<RoundData>;
	if (
		typeof round.userPrompt !== "string" ||
		typeof round.responseSequence !== "string" ||
		typeof round.turnIndex !== "number" ||
		!Number.isFinite(round.turnIndex)
	) {
		return { ok: false, reason: "invalid-round", detail: "round is missing required string or numeric fields" };
	}
	return { ok: true, round: round as RoundData };
}

function readRoundFiles(
	roundsDir: string,
	fsImpl: typeof fs,
): {
	rounds: Map<string, RoundData>;
	parents: Map<string, string | null>;
	exclusions: CorpusExclusion[];
} {
	const roundIds = fsImpl
		.readdirSync(roundsDir)
		.filter((fileName) => fileName.endsWith(".json") && !EXCLUDED_ROUND_FILE.test(fileName))
		.sort();
	const rounds = new Map<string, RoundData>();
	const parents = new Map<string, string | null>();
	const exclusions: CorpusExclusion[] = [];

	for (const fileName of roundIds) {
		const parsed = parseRoundFile(fsImpl.readFileSync(path.join(roundsDir, fileName), "utf-8"));
		if (!parsed.ok) {
			exclusions.push({ roundId: fileName, reason: parsed.reason, detail: parsed.detail });
			continue;
		}
		rounds.set(fileName, parsed.round);
		parents.set(fileName, parsed.round.parentId ?? null);
	}

	for (const [fileName, parentId] of parents) {
		if (parentId !== null && !rounds.has(parentId)) {
			exclusions.push({
				roundId: fileName,
				reason: "missing-parent",
				detail: `parentId ${parentId} does not resolve to a round file`,
			});
		}
	}

	return { rounds, parents, exclusions };
}

function detectCycle(startId: string, parents: Map<string, string | null>): string[] | null {
	const seen = new Set<string>();
	const ordered: string[] = [];
	let current: string | null = startId;
	while (current !== null) {
		if (seen.has(current)) {
			const cycleStart = ordered.indexOf(current);
			return [...ordered.slice(cycleStart), current];
		}
		seen.add(current);
		ordered.push(current);
		current = parents.get(current) ?? null;
	}
	return null;
}

export function inspectChainIntegrity(roundsDir: string, fsImpl: typeof fs = fs): ChainIntegrityReport {
	const { rounds, parents, exclusions } = readRoundFiles(roundsDir, fsImpl);
	const reported = new Set(exclusions.map((exclusion) => exclusion.roundId));
	for (const roundId of [...rounds.keys()].sort()) {
		if (reported.has(roundId)) continue;
		const cycle = detectCycle(roundId, parents);
		if (cycle) {
			exclusions.push({
				roundId,
				reason: "cycle",
				detail: `round is part of a parent cycle: ${cycle.join(" -> ")}`,
			});
			reported.add(roundId);
		}
	}
	exclusions.sort(
		(left, right) => left.roundId.localeCompare(right.roundId) || left.reason.localeCompare(right.reason),
	);
	return { exclusions };
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main(): Promise<void> {
	// Seeded selection and corpus export are added by later plan units.
	process.exitCode = 0;
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
