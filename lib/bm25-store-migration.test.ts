import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBm25Index } from "./bm25-index.ts";
import {
	type Bm25Store,
	importLegacyBm25Json,
	loadOrRebuildBm25StoreForRead,
	openBm25Store,
	openBm25StoreWithImport,
	ownBm25SqlitePath,
} from "./bm25-store.ts";

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bm25-migration-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Open a store over the temp rounds directory with a fixed host id. */
function openStore(hostId = "cowork", busyTimeoutMs?: number): Bm25Store {
	return openBm25Store(tempDir, { configuredHostId: hostId, busyTimeoutMs });
}

/** Write a round file into the temp rounds directory. */
function writeRound(fileName: string, round: object): void {
	fs.writeFileSync(path.join(tempDir, fileName), JSON.stringify(round));
}

const LEGACY_DOCS = [
	{ fileName: "a.json", text: "legacy registry text alpha" },
	{ fileName: "b.json", text: "legacy search text beta beta" },
];

describe("one-time legacy JSON import (extension 5.a)", () => {
	// claim: bm25-sqlite-EXT-1/E5a/imports-the-legacy-json-once-on-first-write
	// claim text: a host with no BM25 SQLite artifact imports the legacy JSON index once on first write; afterwards the JSON is never read again
	// scenario: Scenario: Legacy JSON is imported once on first write
	//   Given a host with no BM25 SQLite artifact and a legacy "index.bm25.json" present
	//   When the host performs its first BM25 write
	//   Then the legacy content is imported into the SQLite store
	//   And a second BM25 write does not import again
	it("imports the legacy JSON index on the first write and never parses it again", () => {
		fs.writeFileSync(path.join(tempDir, "index.bm25.json"), JSON.stringify(buildBm25Index(LEGACY_DOCS)));

		// Production write wiring: the extension's flush opener — the lazy
		// handle src/semblr.ts's getBm25Store holds — runs the one-time import
		// as part of the first write (no direct importer call; F5).
		const first = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(first.documentCount).toBe(2);
		expect(first.document("b.json")?.termFrequencies.beta).toBe(2);
		expect(first.score("alpha").get("a.json")).toBeGreaterThan(0);

		// ...and the host's own round is upserted alongside it.
		first.upsert("c.json", "new round after import");

		// The JSON file stays on disk (D-b) but is never parsed again: mutate
		// it after the import and the next write-opener open must be a no-op.
		fs.writeFileSync(
			path.join(tempDir, "index.bm25.json"),
			JSON.stringify({ documents: { "ghost.json": { length: 5, termFrequencies: { ghost: 5 } } } }),
		);
		const second = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(second.document("ghost.json")).toBeUndefined();
		expect(second.score("ghost").size).toBe(0);
		expect(second.documentCount).toBe(3);
	});

	it("imports from the per-host JSON artifact when present (D-c)", () => {
		fs.writeFileSync(path.join(tempDir, "index.bm25.cowork.json"), JSON.stringify(buildBm25Index(LEGACY_DOCS)));
		// The pre-host-era legacy file must not shadow the per-host artifact.
		fs.writeFileSync(
			path.join(tempDir, "index.bm25.json"),
			JSON.stringify(buildBm25Index([{ fileName: "old.json", text: "stale" }])),
		);

		const store = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(store.document("a.json")).toBeDefined();
		expect(store.document("old.json")).toBeUndefined();
	});

	it("marks the import done on a no-source first write and never imports a late-appearing legacy JSON", () => {
		// claim: bm25-review-round2-SC-2/PR177:R2.F2/no-source-first-write-marks-import-done-late-source-absent
		// claim text: a first write with no legacy JSON source commits the import marker, and a legacy JSON that only appears afterwards is never imported
		// scenario: Scenario: No-source first write marks the import done
		//   Given a host with no BM25 SQLite artifact and no legacy JSON source
		//   When the host performs its first BM25 write
		//   Then the import marker is committed
		//   When a legacy JSON appears and a later write runs
		//   Then the late content is not imported
		const store = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(store.documentCount).toBe(0);
		// The empty/no-source import is marked done (PR-177 R2.F2).
		expect(store.hasMetaKey("legacyImported")).toBe(true);

		// A legacy JSON arriving after the no-source marker is not imported.
		fs.writeFileSync(
			path.join(tempDir, "index.bm25.cowork.json"),
			JSON.stringify(buildBm25Index([{ fileName: "late.json", text: "late arriving content" }])),
		);
		const again = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(again.document("late.json")).toBeUndefined();
		expect(again.score("late").size).toBe(0);
		expect(again.documentCount).toBe(0);
	});

	it("swallows a corrupt legacy JSON artifact and proceeds", () => {
		fs.writeFileSync(path.join(tempDir, "index.bm25.json"), "{ not json at all");
		const store = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(store.documentCount).toBe(0);
		// The corrupt artifact is consumed once — the empty import is marked, so
		// it is never parsed again: a later valid JSON does not reach the parser.
		fs.writeFileSync(
			path.join(tempDir, "index.bm25.json"),
			JSON.stringify(buildBm25Index([{ fileName: "late.json", text: "late arriving content" }])),
		);
		const again = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(again.document("late.json")).toBeUndefined();
		expect(again.score("late").size).toBe(0);
		expect(again.hasMetaKey("legacyImported")).toBe(true);
	});
});

describe("rebuild from round files (extension 5.a)", () => {
	it("rebuilds a corrupt store from the round files and answers keyword queries", () => {
		writeRound("r1.json", {
			userPrompt: "registry lookup failing",
			responseSequence: "check the tool registry",
			toolCallNames: ["search_interactions"],
		});
		writeRound("r2.json", {
			userPrompt: "unrelated chat",
			responseSequence: "hello there",
		});
		const store = openStore("cowork");
		store.upsert("stale.json", "stale content that must not survive a rebuild");
		// Corrupt the artifact on disk.
		fs.writeFileSync(path.join(tempDir, "index.bm25.cowork.sqlite"), "this is not a sqlite file");

		// Production read wiring (F5): the read loader discards the corrupt
		// artifact under the recovery lock and rebuilds from the round files —
		// no manual rebuild call.
		const recovered = loadOrRebuildBm25StoreForRead(tempDir, { configuredHostId: "cowork" });
		expect(recovered.documentCount).toBe(2);

		// The rebuild replaces, it does not merge.
		expect(recovered.document("stale.json")).toBeUndefined();
		// A keyword query returns the rounds the known text predicts.
		const scores = recovered.score("registry");
		expect([...scores.keys()]).toEqual(["r1.json"]);
		expect(scores.get("r1.json")).toBeGreaterThan(0);
		expect(recovered.score("hello").get("r2.json")).toBeGreaterThan(0);
	});

	it("rebuilds an absent store from the round files", () => {
		writeRound("r1.json", {
			userPrompt: "absent artifact rebuild",
			responseSequence: "fresh index from rounds",
		});
		// Production read wiring (F5): the read loader rebuilds an absent
		// store from the round files — no manual rebuild call.
		const store = loadOrRebuildBm25StoreForRead(tempDir, { configuredHostId: "cowork" });
		expect(store.documentCount).toBe(1);
		expect(store.score("absent").get("r1.json")).toBeGreaterThan(0);
	});

	it("skips unreadable round files and artifact-shaped files", () => {
		writeRound("good.json", { userPrompt: "good round", responseSequence: "readable" });
		fs.writeFileSync(path.join(tempDir, "broken.json"), "{ not json");
		fs.writeFileSync(path.join(tempDir, "index.bm25.cowork.json"), "{}"); // not a round file
		const store = loadOrRebuildBm25StoreForRead(tempDir, { configuredHostId: "cowork" });
		expect(store.documentCount).toBe(1);
		expect(store.document("good.json")).toBeDefined();
		expect(store.document("broken.json")).toBeUndefined();
	});

	it("rebuilds historical rounds through the flush consumer when the artifact is corrupt (write-opener wiring)", () => {
		// claim: bm25-review-round2-SC-1/PR177:R2.F1/corrupt-flush-rebuilds-historical-rounds
		// claim text: a write/flush opener against a corrupt BM25 SQLite artifact discards it, rebuilds the historical rounds from the round files before the incremental upsert, and the new round still lands
		// scenario: Scenario: Corrupt artifact recovers through the flush opener
		//   Given a corrupt BM25 SQLite artifact and a historical round file
		//   When the write/flush opener runs
		//   Then the historical round document is present
		//   And the stale pre-corruption document is gone
		//   And the new round's upsert scores
		writeRound("r1.json", { userPrompt: "flush recovery round", responseSequence: "text" });
		const seeded = openStore("cowork");
		seeded.upsert("x.json", "text that must not survive corruption recovery");
		fs.writeFileSync(path.join(tempDir, "index.bm25.cowork.sqlite"), "not a sqlite file");

		// The write opener's open discards the corrupt artifact (guarded, D-033),
		// detects the empty store, and rebuilds the historical rounds BEFORE the
		// incremental write (PR-177 R2.F1) — the flush no longer starts from zero.
		const store = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		expect(store.documentCount).toBe(1);
		expect(store.document("r1.json")).toBeDefined();
		expect(store.document("x.json")).toBeUndefined();
		store.upsert("fresh.json", "fresh after corruption recovery");
		expect(store.score("fresh").get("fresh.json")).toBeGreaterThan(0);
	});

	it("rebuilds an absent artifact through the write opener and the legacy import fills only absent filenames", () => {
		// claim: bm25-review-round2-SC-1/PR177:R2.F1/absent-flush-rebuild-wins-import-fills-gaps
		// claim text: on a write-path recovery with an absent artifact the round-file rebuild wins and the legacy import runs insert-if-absent, filling only filenames with no round-derived row
		// scenario: Scenario: Absent artifact rebuild wins over the legacy import
		//   Given an absent BM25 SQLite artifact, a historical round file, and a legacy JSON holding a stale row for that round plus a legacy-only row
		//   When the write/flush opener runs
		//   Then the round-derived document keeps its round text
		//   And the stale legacy text for that filename is absent
		//   And the legacy-only filename is imported
		//   And the import marker is committed
		writeRound("r1.json", { userPrompt: "absent artifact write rebuild", responseSequence: "round text wins" });
		fs.writeFileSync(
			path.join(tempDir, "index.bm25.json"),
			JSON.stringify(
				buildBm25Index([
					{ fileName: "r1.json", text: "stale legacy text that must not replace the round" },
					{ fileName: "legacy-only.json", text: "legacy only document" },
				]),
			),
		);

		const store = openBm25StoreWithImport(tempDir, { configuredHostId: "cowork" });
		// Rebuild wins: the round-derived row keeps its round text.
		expect(store.score("wins").has("r1.json")).toBe(true);
		// The stale legacy row for the same filename never replaces it.
		expect(store.score("stale").has("r1.json")).toBe(false);
		// The legacy import fills only filenames with no round-derived row.
		expect(store.document("legacy-only.json")).toBeDefined();
		expect(store.hasMetaKey("legacyImported")).toBe(true);
	});
});

describe("atomic race-safe import (F3 interleaving probes)", () => {
	// Shared state: the import marker check/commit is shared across concurrent
	// first writers. The import runs as ONE serialized transaction with the
	// marker re-checked inside it (F3, mirroring lib/index-sqlite-adopt.ts).

	function touchLegacyJson(fileName: string, docs: Array<{ fileName: string; text: string }>): void {
		fs.writeFileSync(path.join(tempDir, fileName), JSON.stringify(buildBm25Index(docs)));
	}

	function readMarkerValue(): string | undefined {
		const raw = new DatabaseSync(ownBm25SqlitePath(tempDir, { configuredHostId: "cowork" }), { readOnly: true });
		try {
			const row = raw.prepare("SELECT value FROM meta WHERE key = ?").get("legacyImported") as
				| { value: string }
				| undefined;
			return row?.value;
		} finally {
			raw.close();
		}
	}

	it("concurrent first writers import exactly once — no duplicate rows, no marker overwrite (interleaving 1)", () => {
		touchLegacyJson("index.bm25.json", LEGACY_DOCS);

		// Two first writers on the same artifact (two connections): writer B's
		// fast-path check ran before writer A committed its import.
		const writerA = openStore("cowork");
		const writerB = openStore("cowork");

		expect(importLegacyBm25Json(writerA, tempDir, { configuredHostId: "cowork" })).toBe(true);
		expect(writerA.documentCount).toBe(2);

		// Writer B now runs its import: the committed marker blocks it — B
		// performs no import, no duplicate rows appear, and the marker value
		// stays A's (B never wrote it).
		expect(importLegacyBm25Json(writerB, tempDir, { configuredHostId: "cowork" })).toBe(false);
		expect(writerB.documentCount).toBe(2);
		expect(readMarkerValue()).toBe("index.bm25.json");
	});

	it("the marker re-check inside the import transaction makes a racing second import a no-op (interleaving 1b)", () => {
		const store = openStore("cowork");
		const first = [{ fileName: "a.json", length: 3, termFrequencies: { alpha: 1, legacy: 2 } }];

		expect(store.importDocumentsWithMarker(first, "legacyImported", "index.bm25.json")).toBe(true);
		expect(store.document("a.json")?.termFrequencies).toEqual({ alpha: 1, legacy: 2 });

		// A racing writer's marker is committed: a second import — even with
		// different documents — re-checks the marker inside its own
		// transaction and skips: no rows added, no marker value change.
		const second = [{ fileName: "ghost.json", length: 1, termFrequencies: { ghost: 1 } }];
		expect(store.importDocumentsWithMarker(second, "legacyImported", "other.json")).toBe(false);
		expect(store.document("ghost.json")).toBeUndefined();
		expect(store.documentCount).toBe(1);
		expect(readMarkerValue()).toBe("index.bm25.json");
	});

	// claim: bm25-review-round4-F2/late-source-selected-transactionally
	// claim text: a legacy source that appears while the first import waits for the write lock is selected before the no-source marker can commit
	// scenario: Scenario: A legacy source appearing during lock wait is selected transactionally
	//   Given no legacy source was visible before the import waited for the write lock
	//   When a per-host legacy source appears before the import acquires the lock
	//   Then candidate selection observes that source before deciding the import is empty
	//   And its eligible documents and the marker commit together
	it("selects a per-host source that appears at the import transaction boundary", () => {
		const store = openStore("cowork");
		const importUnderMarkerOnce = store.importUnderMarkerOnce.bind(store);
		let sourceInjected = false;
		store.importUnderMarkerOnce = (markerKey, attempt) => {
			// The old importer has already filtered candidates at this point;
			// the fixed importer filters them in the callback below. Inject the
			// source at this deterministic transaction-entry seam.
			sourceInjected = true;
			touchLegacyJson("index.bm25.cowork.json", [{ fileName: "late.json", text: "late arriving content" }]);
			return importUnderMarkerOnce(markerKey, attempt);
		};

		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork" })).toBe(true);
		expect(sourceInjected).toBe(true);
		expect(store.document("late.json")).toBeDefined();
		expect(store.score("late").get("late.json")).toBeGreaterThan(0);
		expect(readMarkerValue()).toBe("index.bm25.cowork.json");
	});

	// claim: bm25-review-round4-F3/import-timeout-remains-atomic
	// claim text: when a held write lock outlasts an injectable busy bound, the legacy import reports exhaustion and commits neither rows nor marker
	// scenario: Scenario: Busy-bound exhaustion leaves the import unchanged
	//   Given a legacy JSON source and a foreign writer holding the write lock
	//   When the import waits beyond its short busy bound
	//   Then no imported rows or import marker are committed
	it("an import interrupted by write-lock contention leaves nothing committed, and the retry imports cleanly (interleaving 2)", () => {
		touchLegacyJson("index.bm25.json", LEGACY_DOCS);
		const busyTimeoutMs = 50;
		const store = openStore("cowork", busyTimeoutMs);

		// A foreign writer holds the write lock: this process's import waits
		// for the short bound to expire, then aborts with no rows or marker committed.
		const blocker = new DatabaseSync(ownBm25SqlitePath(tempDir, { configuredHostId: "cowork" }));
		blocker.exec("BEGIN IMMEDIATE");

		const started = Date.now();
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork" })).toBe(false);
		expect(Date.now() - started).toBeGreaterThanOrEqual(busyTimeoutMs - 20);
		expect(store.documentCount).toBe(0);
		expect(store.hasMetaKey("legacyImported")).toBe(false);

		blocker.exec("ROLLBACK");
		blocker.close();

		// After the interruption clears, the next first write imports fully —
		// rows and marker together, atomically.
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork" })).toBe(true);
		expect(store.documentCount).toBe(2);
		expect(store.hasMetaKey("legacyImported")).toBe(true);
		expect(readMarkerValue()).toBe("index.bm25.json");
	});

	it("aborts a vanished legacy source without a marker and retries after restore", () => {
		// claim: bm25-review-round3-SC-2/PR177:R3.F2/aborts-vanished-source-without-marker-and-retries-after-restore
		// claim text: an existing legacy source that vanishes before its read aborts without committing the import marker, and a later write imports the restored source
		// scenario: Scenario: Existing legacy source vanishes during import
		//   Given a legacy JSON source that exists when candidate selection runs
		//   When it vanishes before the source read
		//   Then the import aborts with no rows or marker committed
		//   When the source is restored and a later write runs
		//   Then the restored content is imported and the marker commits
		const legacyPath = path.join(tempDir, "index.bm25.json");
		touchLegacyJson("index.bm25.json", LEGACY_DOCS);
		const store = openStore("cowork");
		let vanishOnRead = true;
		const vanishingFs: Pick<typeof fs, "existsSync" | "readFileSync"> = {
			existsSync: fs.existsSync,
			readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
				if (args[0] === legacyPath && vanishOnRead) {
					vanishOnRead = false;
					fs.rmSync(legacyPath);
					throw Object.assign(new Error("simulated vanished legacy source"), { code: "ENOENT" });
				}
				return fs.readFileSync(...args);
			}) as typeof fs.readFileSync,
		};

		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork", fsImpl: vanishingFs })).toBe(false);
		expect(store.documentCount).toBe(0);
		expect(store.hasMetaKey("legacyImported")).toBe(false);
		expect(readMarkerValue()).toBeUndefined();

		// A later write retries the import after the source is restored.
		touchLegacyJson("index.bm25.json", LEGACY_DOCS);
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork" })).toBe(true);
		expect(store.documentCount).toBe(2);
		expect(store.hasMetaKey("legacyImported")).toBe(true);
		expect(readMarkerValue()).toBe("index.bm25.json");
	});

	// claim: bm25-review-round4-F3/import-timeout-prevents-source-parse
	// claim text: an import blocked beyond its busy bound never parses the legacy source and leaves a later retry able to import it
	// scenario: Scenario: Timeout exhaustion precedes the source parse
	//   Given a legacy JSON source and a foreign writer holding the write lock
	//   When the first import exhausts its short busy bound
	//   Then the source is not parsed and no marker commits
	//   When the lock clears and the import retries
	//   Then the source is parsed once and the import commits
	it("two concurrent first imports parse the legacy JSON at most once — the parse lives inside the critical section", () => {
		// claim: bm25-review-round2-SC-2/PR177:R2.F2/concurrent-imports-parse-at-most-once
		// claim text: two concurrent first imports parse the legacy JSON at most once because the source read/parse runs inside the migration critical section, not before it
		// scenario: Scenario: The source parse sits inside the critical section
		//   Given a legacy JSON source and a foreign writer holding the write lock
		//   When a first import attempts its critical section
		//   Then the legacy JSON is not parsed (no parse-before-transaction window)
		//   When the lock clears and the import retries
		//   Then the legacy JSON is parsed exactly once and the import commits
		let parseCount = 0;
		const countingFs: Pick<typeof fs, "existsSync" | "readFileSync"> = {
			existsSync: fs.existsSync,
			readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
				parseCount++;
				return fs.readFileSync(...args);
			}) as typeof fs.readFileSync,
		};
		touchLegacyJson("index.bm25.json", LEGACY_DOCS);
		const store = openStore("cowork", 50);

		// A foreign writer holds the write lock: the import waits for the short
		// bound to expire — and because the read/parse runs INSIDE that critical
		// section (PR-177 R2.F2), the blocked attempt parses nothing.
		const blocker = new DatabaseSync(ownBm25SqlitePath(tempDir, { configuredHostId: "cowork" }));
		blocker.exec("BEGIN IMMEDIATE");
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork", fsImpl: countingFs })).toBe(false);
		expect(parseCount).toBe(0);

		blocker.exec("ROLLBACK");
		blocker.close();

		// The retry imports fully: the source is parsed exactly once overall.
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork", fsImpl: countingFs })).toBe(true);
		expect(parseCount).toBe(1);
		expect(store.documentCount).toBe(2);
		expect(store.hasMetaKey("legacyImported")).toBe(true);

		// The racing-second-writer shape: a marker-committed import never
		// parses at all (the fast path and the in-transaction re-check agree).
		const second = openStore("cowork");
		expect(importLegacyBm25Json(second, tempDir, { configuredHostId: "cowork", fsImpl: countingFs })).toBe(false);
		expect(parseCount).toBe(1);
	});

	it("a legacy JSON arriving after the marker is committed is never imported (interleaving 3)", () => {
		// An empty import still commits the marker: empty imports are marked.
		fs.writeFileSync(path.join(tempDir, "index.bm25.json"), JSON.stringify({ documents: {} }));
		const store = openStore("cowork");
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork" })).toBe(true);
		expect(store.documentCount).toBe(0);
		expect(store.hasMetaKey("legacyImported")).toBe(true);

		// A legacy JSON with real content that arrives afterwards is not
		// imported: the committed marker blocks every later parse.
		touchLegacyJson("index.bm25.cowork.json", [{ fileName: "late.json", text: "late arriving content" }]);
		expect(importLegacyBm25Json(store, tempDir, { configuredHostId: "cowork" })).toBe(false);
		expect(store.document("late.json")).toBeUndefined();
		expect(store.score("late").size).toBe(0);
	});
});
