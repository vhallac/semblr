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
	documentCount: 2,
	averageDocumentLength: 7,
	documents: {
		"poison-round.json": { length: 3, termFrequencies: { poison: 3 } },
	},
});

/**
 * PR-177 R2.F4: adds a STALE legacy row for `fileName` — the SAME filename
 * as the round-derived document. If the import ever replaced a
 * round-derived row, this stale content would erase its terms.
 */
function legacyWithStaleRowFor(fileName: string): string {
	const legacy = JSON.parse(LEGACY_POISON) as {
		documents: Record<string, { length: number; termFrequencies: Record<string, number> }>;
	};
	legacy.documents[fileName] = { length: 1, termFrequencies: { stale: 9 } };
	return JSON.stringify(legacy);
}

/*
 * PR-177 round-2 F4 — the legacy import is insert-if-absent per the
 * unit-001 precedence: a stale legacy row conflicting with a fresher
 * round-rebuilt document does not replace its terms.
 *
 * claim: bm25-review-round2-SC-3/PR177:R2.F4/legacy-import-preserves-fresher-round-rows
 * claim text: after a read-path rebuild from the round files, the first
 *   write's legacy import skips every filename that already carries a
 *   round-derived row — a stale legacy row with the same filename does not
 *   replace the round-derived document's terms
 * scenario: Scenario: A stale legacy row never replaces a fresher round-derived row
 *   Given a rounds directory whose round files rebuild a document
 *   And a legacy JSON artifact with a stale row for the SAME filename
 *   When the read opener rebuilds and the first write imports the legacy JSON
 *   Then the round-derived document keeps its own terms
 *   And the stale legacy terms never appear for that document
 *   And the non-conflicting legacy rows are still imported
 */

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
		fs.writeFileSync(legacyPath, legacyWithStaleRowFor(fileName));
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
		// The rebuilt document survives the import (insert-if-absent) — and
		// its CONTENT is the round-derived content, not the stale legacy row:
		// the round's own terms still score, and the stale term does not exist
		// anywhere in the store (the conflicting legacy row was skipped, not
		// merged in).
		expect(writeStore.score("zebras").get(fileName)).toBeGreaterThan(0);
		expect(writeStore.score("stale").size).toBe(0);
		expect(writeStore.document(fileName)?.termFrequencies.stale).toBeUndefined();
		// The legacy JSON still stays on disk untouched.
		expect(fs.readFileSync(legacyPath, "utf-8")).toBe(legacyBefore);
	});
});
