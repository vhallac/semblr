/**
 * PR-177 round-1 F1 — opener separation: the extension's read-path BM25
 * opener and its write/import opener are separate. Reads rebuild from the
 * round files when the store is absent, empty, or corrupt and NEVER parse
 * the legacy JSON; the one-time legacy JSON import is deferred to the
 * host's first write.
 *
 * claim: pr177-r1-F1-read-opener-rebuilds-and-never-imports
 * claim text: the read-path opener rebuilds from the round files when the
 *   store is absent or corrupt, and a read with legacy JSON present does
 *   not parse the JSON — the import runs on the first write only
 * scenario: Scenario: The read opener rebuilds and never imports
 *   Given a rounds directory with round files and a legacy JSON artifact
 *   When the read-path opener runs before any write
 *   Then the rounds are served from a rebuild of the round files
 *   And the legacy JSON content never enters the store (not parsed)
 *   And the first write opener runs the one-time legacy import
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openBm25StoreWithImport, ownBm25SqliteFilename } from "../lib/bm25-store.ts";
import { createRoundFilePath } from "../lib/hash.ts";
import type { RoundData } from "../lib/round-data.ts";
import { loadBm25ReadStore } from "../src/semblr.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm25-openers-"));
	dirs.push(dir);
	return dir;
}

/** Write a round file and return its deterministic round-file name. */
function writeRound(roundsDir: string, round: RoundData): string {
	const fileName = createRoundFilePath(round.userPrompt, round.responseSequence, round.toolCalls);
	fs.writeFileSync(path.join(roundsDir, fileName), JSON.stringify(round, null, 2));
	return fileName;
}

const LEGACY_POISON = JSON.stringify({
	version: 1,
	documentCount: 1,
	averageDocumentLength: 3,
	documents: { "poison-round.json": { length: 3, termFrequencies: { poison: 3 } } },
});

describe("PR-177 F1: the read opener rebuilds from rounds and never imports legacy JSON", () => {
	it("an absent store rebuilds from the round files through the read opener", () => {
		const roundsDir = tmpDir();
		const hostId = "host-a";
		const fileName = writeRound(roundsDir, {
			userPrompt: "why did the quokka cross the quokka sandbox",
			responseSequence: "the quokka answer about rebuilds",
			turnIndex: 0,
		} as RoundData);

		const store = loadBm25ReadStore(roundsDir, hostId);
		expect(store.document(fileName)).toBeDefined();
		expect(store.score("quokka").get(fileName)).toBeGreaterThan(0);
		// The read load materializes the artifact for later writes.
		expect(fs.existsSync(path.join(roundsDir, ownBm25SqliteFilename(hostId)))).toBe(true);
	});

	it("a corrupt store discards, rebuilds from the round files, and scores", () => {
		const roundsDir = tmpDir();
		const hostId = "host-a";
		const fileName = writeRound(roundsDir, {
			userPrompt: "corrupt artifact probe quokka text",
			responseSequence: "response about recovery",
			turnIndex: 0,
		} as RoundData);
		fs.writeFileSync(path.join(roundsDir, ownBm25SqliteFilename(hostId)), "not a sqlite database");

		const store = loadBm25ReadStore(roundsDir, hostId);
		expect(store.document(fileName)).toBeDefined();
		expect(store.score("quokka").get(fileName)).toBeGreaterThan(0);
	});

	it("read-before-write with legacy JSON present: the read does not parse the JSON; the first write imports it", () => {
		const roundsDir = tmpDir();
		const hostId = "host-a";
		const fileName = writeRound(roundsDir, {
			userPrompt: "a round whose text must appear after the rebuild",
			responseSequence: "response about zebras",
			turnIndex: 0,
		} as RoundData);
		const legacyPath = path.join(roundsDir, `index.bm25.${hostId}.json`);
		fs.writeFileSync(legacyPath, LEGACY_POISON);
		const legacyBefore = fs.readFileSync(legacyPath, "utf-8");

		// (1) READ first — the read/rebuild opener. The poison content is
		// observable proof the legacy JSON was parsed: it must be absent.
		const readStore = loadBm25ReadStore(roundsDir, hostId);
		expect(readStore.document("poison-round.json")).toBeUndefined();
		expect(readStore.score("poison").size).toBe(0);
		expect(readStore.document(fileName)).toBeDefined();
		expect(readStore.score("zebras").get(fileName)).toBeGreaterThan(0);
		// The legacy JSON is untouched by the read (D-b: on-disk data files
		// are an operator action).
		expect(fs.readFileSync(legacyPath, "utf-8")).toBe(legacyBefore);

		// (2) FIRST WRITE — the write/import opener runs the one-time import
		// the read deliberately skipped.
		const writeStore = openBm25StoreWithImport(roundsDir, { configuredHostId: hostId });
		expect(writeStore.document("poison-round.json")).toBeDefined();
		// The rebuilt document survives the import (insert-on-conflict only).
		expect(writeStore.document(fileName)).toBeDefined();
		// The legacy JSON still stays on disk untouched.
		expect(fs.readFileSync(legacyPath, "utf-8")).toBe(legacyBefore);
	});
});
