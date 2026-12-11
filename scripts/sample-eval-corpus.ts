import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type Bm25Index, buildBm25Index, refreshBm25Stats, roundTextForBm25 } from "../lib/bm25-index.ts";
import { indexRoundFileFromPath } from "../lib/index-io.ts";
import { discoverIndexShards } from "../lib/index-shards.ts";
import type { RoundData, ToolCallDetail } from "../lib/round-data.ts";
import { buildToolIndexRows, encodeToolIndexRow } from "../lib/search-tools.ts";

// R1.F9: grouped alternation — exclude any index* artifact (vector shards,
// BM25 sidecars, tool-fulltext rows, legacy index.csv) and the chain-read
// stats file. The ungrouped form relied on alternation precedence.
const EXCLUDED_ROUND_FILE = /^(?:index|chain-read-stats\.json$)/;

export interface CorpusExclusion {
	roundId: string;
	reason: "unreadable-round" | "invalid-round" | "missing-parent" | "cycle" | "parent-excluded";
	detail: string;
}

export interface ChainIntegrityReport {
	exclusions: CorpusExclusion[];
}

export type ReadableDefectTag = "short-prompt" | "noisy" | "empty-response" | "interrupted";

export interface RetainedRound {
	fileName: string;
	tags: ReadableDefectTag[];
}

export interface CorpusClosureReport {
	rootId: string;
	terminalId: string;
	chainIds: string[];
	retainedRounds: RetainedRound[];
}

export interface SampledChain {
	seedId: string;
	rootId: string;
	terminalId: string;
	chainIds: string[];
	retainedRounds: RetainedRound[];
}

export interface ChainSelectionReport {
	seed: number;
	targetChains: number;
	selectedChains: SampledChain[];
	selectedChainCount: number;
	selectedRoundCount: number;
	insufficient: boolean;
}

interface CorpusGraph {
	rounds: Map<string, RoundData>;
	parents: Map<string, string | null>;
	children: Map<string | null, string[]>;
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

function childrenByParent(parents: Map<string, string | null>): Map<string | null, string[]> {
	const children = new Map<string | null, string[]>();
	for (const [roundId, parentId] of parents) {
		const siblings = children.get(parentId) ?? [];
		siblings.push(roundId);
		children.set(parentId, siblings);
	}
	for (const siblings of children.values()) siblings.sort((left, right) => left.localeCompare(right));
	return children;
}

function resolveTerminalDescendant(startId: string, children: Map<string | null, string[]>): string {
	let currentId = startId;
	while (true) {
		const descendants = children.get(currentId) ?? [];
		if (descendants.length === 0) return currentId;
		currentId = descendants[0];
	}
}

function ancestorClosure(terminalId: string, parents: Map<string, string | null>): string[] {
	const closure: string[] = [];
	let currentId: string | null = terminalId;
	while (currentId !== null) {
		closure.push(currentId);
		currentId = parents.get(currentId) ?? null;
	}
	return closure.reverse();
}

function readableDefectTags(round: RoundData): ReadableDefectTag[] {
	const tags: ReadableDefectTag[] = [];
	if (round.userPrompt.trim().length <= 10) tags.push("short-prompt");
	if (round.responseSequence.trim().length === 0) tags.push("empty-response");
	else if (round.needsFollowup === true) tags.push("interrupted");
	if (tags.length === 0 && round.responseSequence.trim().length > 100) {
		tags.push("noisy");
	}
	return tags;
}

export function resolveCompleteChainClosure(
	rootId: string,
	roundsDir: string,
	fsImpl: typeof fs = fs,
): CorpusClosureReport {
	const graph = loadCorpusGraph(roundsDir, fsImpl, "cannot resolve chain closure while integrity failures exist");
	return closureReport(rootId, graph);
}

function mulberry32(seed: number): () => number {
	let value = seed >>> 0;
	return () => {
		value += 0x6d2b79f5;
		let result = Math.imul(value ^ (value >>> 15), value | 1);
		result ^= result + Math.imul(result ^ (result >>> 7), result | 61);
		return ((result ^ (result >>> 14)) >>> 0) / 4294967296;
	};
}

export function selectChains(
	roundsDir: string,
	opts: { seed: number; targetChains: number },
	fsImpl: typeof fs = fs,
): ChainSelectionReport {
	if (!Number.isInteger(opts.targetChains) || opts.targetChains < 1) {
		throw new Error("targetChains must be a positive integer");
	}

	// R1.F8: selection tolerates exclusions (skipped, recorded by the caller)
	// instead of throwing, so identity.exclusionReasons carries real reasons.
	const { graph } = loadSelectionGraph(roundsDir, fsImpl);
	const seedIds = [...graph.rounds.keys()].sort();
	const rng = mulberry32(opts.seed);
	const order: number[] = seedIds.map((_seedId, index) => index);
	for (let index = order.length - 1; index > 0; index--) {
		const swapIndex = Math.floor(rng() * (index + 1));
		[order[index], order[swapIndex]] = [order[swapIndex], order[index]];
	}

	const selected = new Map<string, SampledChain>();
	for (const seedIndex of order) {
		if (selected.size >= opts.targetChains) break;
		const seedId = seedIds[seedIndex];
		const closure = closureReport(seedId, graph, false);
		if (closure.chainIds.some((chainId) => selected.has(chainId))) continue;

		// R1.F8: the old existingChain dedupe branch was unreachable on
		// tree-shaped data — every overlap already hits the keyed-rootId check
		// above — and scanned all selected chains per seed (O(n²)). Dropped.

		selected.set(closure.rootId, {
			seedId,
			rootId: closure.rootId,
			terminalId: closure.terminalId,
			chainIds: closure.chainIds,
			retainedRounds: closure.retainedRounds,
		});
	}

	const selectedChains = [...selected.values()].sort((left, right) => left.rootId.localeCompare(right.rootId));
	return {
		seed: opts.seed,
		targetChains: opts.targetChains,
		selectedChains,
		selectedChainCount: selectedChains.length,
		selectedRoundCount: selectedChains.reduce((total, chain) => total + chain.chainIds.length, 0),
		insufficient: selectedChains.length < opts.targetChains,
	};
}

function loadCorpusGraph(roundsDir: string, fsImpl: typeof fs, integrityErrorPrefix: string): CorpusGraph {
	const { rounds, parents, exclusions } = readRoundFiles(roundsDir, fsImpl);
	if (exclusions.length > 0) {
		throw new Error(
			`${integrityErrorPrefix}: ${exclusions
				.map((exclusion) => `${exclusion.roundId} (${exclusion.reason})`)
				.join(", ")}`,
		);
	}
	return { rounds, parents, children: childrenByParent(parents) };
}

/**
 * R1.F8: the selection-side graph — excluded rounds (unreadable, invalid,
 * missing-parent) are skipped instead of throwing, so selection completes
 * and the exclusions can be recorded in the snapshot identity. Rounds whose
 * parent was excluded are dropped too (their closure would be incomplete).
 * Cycle handling stays out of scope (R1.F1 accepted).
 */
function loadSelectionGraph(
	roundsDir: string,
	fsImpl: typeof fs,
): { graph: CorpusGraph; exclusions: CorpusExclusion[] } {
	const { rounds, parents, exclusions } = readRoundFiles(roundsDir, fsImpl);
	const excluded = new Set(exclusions.map((exclusion) => exclusion.roundId));
	// R2.F3: drop rounds whose parent was excluded (closure completeness) and
	// record every cascade drop as a parent-excluded exclusion, to fixpoint —
	// a grandchild of an excluded root is dropped (and recorded) too, because
	// its parent joined the excluded set in the same pass. identity.exclusionReasons
	// then accounts for every round missing versus the source directory.
	const recorded = new Set(exclusions.map((exclusion) => exclusion.roundId));
	let changed = true;
	while (changed) {
		changed = false;
		for (const [roundId, parentId] of parents) {
			if (parentId === null || excluded.has(roundId) || !excluded.has(parentId)) continue;
			excluded.add(roundId);
			if (!recorded.has(roundId)) {
				recorded.add(roundId);
				exclusions.push({
					roundId,
					reason: "parent-excluded",
					detail: `parent round ${parentId} was excluded`,
				});
				changed = true;
			}
		}
	}
	const keptRounds = new Map<string, RoundData>();
	const keptParents = new Map<string, string | null>();
	for (const [roundId, round] of rounds) {
		if (excluded.has(roundId)) continue;
		keptRounds.set(roundId, round);
		keptParents.set(roundId, parents.get(roundId) ?? null);
	}
	exclusions.sort(
		(left, right) => left.roundId.localeCompare(right.roundId) || left.reason.localeCompare(right.reason),
	);
	return { graph: { rounds: keptRounds, parents: keptParents, children: childrenByParent(keptParents) }, exclusions };
}

function closureReport(rootId: string, graph: CorpusGraph, requireSeedInClosure = true): CorpusClosureReport {
	if (!graph.rounds.has(rootId)) throw new Error(`root round ${rootId} does not exist`);
	const terminalId = resolveTerminalDescendant(rootId, graph.children);
	const chainIds = ancestorClosure(terminalId, graph.parents);
	if (requireSeedInClosure && !chainIds.includes(rootId)) {
		throw new Error(`terminal round ${terminalId} does not include root round ${rootId}`);
	}
	return {
		rootId: chainIds[0],
		terminalId,
		chainIds,
		retainedRounds: chainIds.map((chainId) => ({
			fileName: chainId,
			tags: readableDefectTags(graph.rounds.get(chainId)!),
		})),
	};
}

// ─── Slim sampled snapshot export (issue #165 unit-002, SC-4) ────────────────
//
// The export writes a NEW snapshot directory: the selected round files are
// copied verbatim, and every retrieval artifact is rebuilt FROM the selected
// rounds only — vector rows from the merged shard set, BM25 documents, and
// tool-fulltext rows. Source artifacts are never opened for writing, so live
// and foreign shards stay byte-identical (decisions 023–025). No session
// history is copied: the snapshot is a slim retrieval corpus, not a backup.

export interface CorpusIdentity {
	seed: number;
	targetChains: number;
	selectedChainCount: number;
	selectedRoundCount: number;
	selectedChainIds: string[];
	defectComposition: Record<string, number>;
	exclusionReasons: Record<string, number>;
	corpusHash: string;
}

export interface SampledSnapshotOptions {
	seed: number;
	targetChains: number;
	outDir: string;
	/** Host id used for the snapshot's own artifact names; defaults to "snapshot". */
	hostId?: string;
	fsImpl?: typeof fs;
}

export interface SampledSnapshotReport {
	snapshotDir: string;
	selectedRoundCount: number;
	selectedChainCount: number;
	insufficient: boolean;
	vectorRowCount: number;
	bm25DocumentCount: number;
	toolRowCount: number;
	identity: CorpusIdentity;
}

function sha256Hex(value: string): string {
	return crypto.createHash("sha256").update(value).digest("hex");
}

function defectCompositionOf(chains: readonly SampledChain[]): Record<string, number> {
	const composition: Record<string, number> = {};
	for (const chain of chains) {
		for (const round of chain.retainedRounds) {
			for (const tag of round.tags) {
				composition[tag] = (composition[tag] ?? 0) + 1;
			}
		}
	}
	return composition;
}

/**
 * Export a slim sampled snapshot of `roundsDir`: only the selected rounds and
 * their required retrieval data. Source shards are read-only; the snapshot's
 * artifacts are written under the snapshot directory only.
 */
export function exportSampledSnapshot(
	roundsDir: string,
	opts: SampledSnapshotOptions,
	fsImpl: typeof fs = fs,
): SampledSnapshotReport {
	// R1.F8: exclusions are computed BEFORE selection (selection now tolerates
	// them) so identity.exclusionReasons carries the real reasons (unreadable,
	// invalid, missing-parent). Cycle detection stays out of scope (R1.F1
	// accepted; cyclic data is not supported input).
	const { exclusions } = loadSelectionGraph(roundsDir, fsImpl);
	const selection = selectChains(roundsDir, { seed: opts.seed, targetChains: opts.targetChains }, fsImpl);
	const selectedFiles = new Set(selection.selectedChains.flatMap((chain) => chain.chainIds));
	if (selectedFiles.size === 0) {
		throw new Error("cannot export an empty corpus: no eligible complete chains were selected");
	}

	// Corpus identity: recorded inside the snapshot so a report can name the
	// exact selection it was produced from (SC-4 snapshot identity).
	const identityBase = {
		seed: selection.seed,
		targetChains: selection.targetChains,
		selectedChainCount: selection.selectedChainCount,
		selectedRoundCount: selection.selectedRoundCount,
		selectedChainIds: selection.selectedChains.map((chain) => chain.rootId),
		defectComposition: defectCompositionOf(selection.selectedChains),
		exclusionReasons: exclusions.reduce<Record<string, number>>((counts, exclusion) => {
			counts[exclusion.reason] = (counts[exclusion.reason] ?? 0) + 1;
			return counts;
		}, {}),
	};
	const corpusHash = sha256Hex(JSON.stringify({ ...identityBase, selectedRoundFiles: [...selectedFiles].sort() }));
	const identity: CorpusIdentity = { ...identityBase, corpusHash };

	if (fsImpl.existsSync(opts.outDir)) {
		throw new Error(`snapshot target already exists: ${opts.outDir}`);
	}
	const snapshotRoundsDir = path.join(opts.outDir, "rounds");
	fsImpl.mkdirSync(snapshotRoundsDir, { recursive: true });

	// 1. Round files: copy only the selected rounds, verbatim.
	for (const fileName of [...selectedFiles].sort()) {
		fsImpl.copyFileSync(path.join(roundsDir, fileName), path.join(snapshotRoundsDir, fileName));
	}

	// 2. Vector rows: filter the MERGED shard set down to the selected rounds
	//    (dedupe first — decision 023; a foreign shard row of a selected round
	//    is a legal retrieval row of the snapshot, and source shards are never
	//    rewritten — decision 025).
	const shards = discoverIndexShards(roundsDir, fsImpl);
	const filteredVectorRows: string[] = [];
	for (const shardPath of shards) {
		if (!fsImpl.existsSync(shardPath)) continue;
		// Read as Buffer to avoid Node's ~512MB string limit on readFileSync
		// with encoding. Process line by line: each line is small.
		const buf = fsImpl.readFileSync(shardPath);
		let start = 0;
		const NL = "\n".charCodeAt(0);
		while (start < buf.length) {
			const end = buf.indexOf(NL, start);
			const line = (end === -1 ? buf.subarray(start) : buf.subarray(start, end)).toString("utf-8");
			if (line.trim().length > 0) {
				const firstComma = line.indexOf(",");
				if (firstComma !== -1) {
					const roundFile = path.basename(indexRoundFileFromPath(line.slice(firstComma + 1).split(",")[0] ?? ""));
					if (selectedFiles.has(roundFile)) {
						filteredVectorRows.push(line);
					}
				}
			}
			if (end === -1) break;
			start = end + 1;
		}
	}
	const vectorRowCount = filteredVectorRows.length;
	fsImpl.writeFileSync(
		path.join(snapshotRoundsDir, `index.${opts.hostId ?? "snapshot"}`),
		filteredVectorRows.length > 0 ? `${filteredVectorRows.join("\n")}\n` : "",
	);

	// 3. BM25 documents: rebuild from the selected round files only.
	const bm25Documents = [...selectedFiles].sort().map((fileName) => {
		const round = JSON.parse(fsImpl.readFileSync(path.join(roundsDir, fileName), "utf-8")) as RoundData;
		return { fileName, text: roundTextForBm25(round) };
	});
	const bm25Index: Bm25Index = buildBm25Index(bm25Documents);
	fsImpl.writeFileSync(
		path.join(snapshotRoundsDir, `index.bm25.${opts.hostId ?? "snapshot"}.json`),
		`${JSON.stringify(refreshBm25Stats(bm25Index), null, 2)}\n`,
	);

	// 4. Tool-fulltext rows: rebuild from the selected round files only.
	const toolRows = [...selectedFiles].sort().flatMap((fileName) => {
		const round = JSON.parse(fsImpl.readFileSync(path.join(roundsDir, fileName), "utf-8")) as RoundData;
		return buildToolIndexRows(fileName, round.toolCalls ?? ([] as ToolCallDetail[]));
	});
	const toolRowCount = toolRows.length;
	fsImpl.writeFileSync(
		path.join(snapshotRoundsDir, `index-tools.${opts.hostId ?? "snapshot"}.fulltext.csv`),
		toolRows.length > 0 ? `${toolRows.map(encodeToolIndexRow).join("\n")}\n` : "",
	);

	// 5. Snapshot identity record.
	fsImpl.writeFileSync(path.join(opts.outDir, "corpus-identity.json"), `${JSON.stringify(identity, null, 2)}\n`);

	return {
		snapshotDir: opts.outDir,
		selectedRoundCount: selection.selectedRoundCount,
		selectedChainCount: selection.selectedChainCount,
		insufficient: selection.insufficient,
		vectorRowCount,
		bm25DocumentCount: bm25Index.documentCount,
		toolRowCount,
		identity,
	};
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

function parseArgValue(args: readonly string[], name: string): string | null {
	const index = args.indexOf(name);
	return index >= 0 ? (args[index + 1] ?? null) : null;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const roundsDir = parseArgValue(args, "--rounds");
	const outDir = parseArgValue(args, "--out");
	const seed = Number.parseInt(parseArgValue(args, "--seed") ?? "1", 10);
	const targetChains = Number.parseInt(parseArgValue(args, "--target-chains") ?? "500", 10);
	if (!roundsDir || !outDir) {
		console.error(
			"Usage: npx tsx scripts/sample-eval-corpus.ts --rounds <dir> --out <dir> [--seed <n>] [--target-chains <n>]",
		);
		process.exit(1);
	}
	const report = exportSampledSnapshot(roundsDir, { seed, targetChains, outDir });
	console.log(
		`Sampled snapshot written to ${report.snapshotDir}: ${report.selectedChainCount} chains, ${report.selectedRoundCount} rounds` +
			`${report.insufficient ? " (insufficient eligible chains)" : ""}`,
	);
	process.exitCode = 0;
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
