import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeVectorIndexLine } from "./index-io.ts";
import { CONVERTED_LEGACY_NAME, ensureOwnIndexArtifact } from "./index-sqlite-adopt.ts";
import {
	discardArtifactFiles,
	isOwnArtifactHealthy,
	rebuildFromScanRegister,
	recoverOwnIndexSqlite,
} from "./index-sqlite-recovery.ts";
import { appendIndexRowsToSqlite, appendIndexRowToSqlite, readIndexSqliteRows } from "./index-sqlite-write.ts";
import { acquireIndexLock } from "./index-storage.ts";

let tempDir: string;

const HOST = { configuredHostId: "cowork" };
const OWN_ARTIFACT = "index.cowork.sqlite";
const OWN_PATH = (): string => path.join(tempDir, OWN_ARTIFACT);

/** Overwrite the own artifact with garbage bytes — a corrupt artifact. */
function corruptOwnArtifact(): void {
	fs.writeFileSync(OWN_PATH(), "this is not a sqlite database at all");
}

function ownRows() {
	return readIndexSqliteRows(OWN_PATH());
}

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-recovery-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("recoverOwnIndexSqlite", () => {
	it("reports an absent artifact as absent without creating anything", () => {
		const recovery = recoverOwnIndexSqlite(tempDir, HOST);
		expect(recovery).toEqual({ state: "absent", rows: 0 });
		expect(fs.existsSync(OWN_PATH())).toBe(false);
	});

	it("reports a healthy artifact with its row count", () => {
		appendIndexRowsToSqlite(
			tempDir,
			[
				{ filePath: "a1.json:prompt", vector: [1, 0, 0], model: "alpha" },
				{ filePath: "a1.json:response", vector: [0, 1, 0], model: "alpha" },
			],
			HOST,
		);
		expect(recoverOwnIndexSqlite(tempDir, HOST)).toEqual({ state: "healthy", rows: 2 });
	});

	// claim: sqlite-embedding-index-EXT-5/E3a/corrupt-artifact-rebuilt-forward-from-scan-register
	// claim text: a missing or corrupt SQLite artifact is treated as empty and rebuilt forward from the just-file scan register; orphan rows not reproducible from the register are forfeited (accepted R1.F1 exception to D-007)
	it("discards a garbage-bytes artifact, removes it, and warns", () => {
		corruptOwnArtifact();
		const warnings: string[] = [];
		const recovery = recoverOwnIndexSqlite(tempDir, HOST, (message) => warnings.push(message));

		expect(recovery).toEqual({ state: "discarded", rows: 0 });
		expect(fs.existsSync(OWN_PATH())).toBe(false);
		expect(warnings.some((message) => message.includes(OWN_ARTIFACT))).toBe(true);
	});

	it("discards the WAL, SHM, and rollback-journal sidecars beside a corrupt artifact", () => {
		corruptOwnArtifact();
		fs.writeFileSync(`${OWN_PATH()}-wal`, "stale wal bytes");
		fs.writeFileSync(`${OWN_PATH()}-shm`, "stale shm bytes");
		fs.writeFileSync(`${OWN_PATH()}-journal`, "stale journal bytes");

		const recovery = recoverOwnIndexSqlite(tempDir, HOST, () => {});

		expect(recovery.state).toBe("discarded");
		expect(fs.existsSync(OWN_PATH())).toBe(false);
		expect(fs.existsSync(`${OWN_PATH()}-wal`)).toBe(false);
		expect(fs.existsSync(`${OWN_PATH()}-shm`)).toBe(false);
		expect(fs.existsSync(`${OWN_PATH()}-journal`)).toBe(false);
	});

	it("treats a readable artifact without the index_rows table as corrupt", () => {
		// A valid SQLite file that is not an embedding-index artifact: the
		// query surface's predicate (no index_rows table) applies here too.
		const db = new DatabaseSync(OWN_PATH());
		db.exec("CREATE TABLE something_else (a TEXT)");
		db.close();

		expect(isOwnArtifactHealthy(OWN_PATH())).toBe(false);
		expect(recoverOwnIndexSqlite(tempDir, HOST, () => {}).state).toBe("discarded");
		expect(fs.existsSync(OWN_PATH())).toBe(false);
	});

	it("treats a zero-byte file (no index_rows table) as corrupt and discards it", () => {
		fs.writeFileSync(OWN_PATH(), "");
		expect(isOwnArtifactHealthy(OWN_PATH())).toBe(false);
		expect(recoverOwnIndexSqlite(tempDir, HOST, () => {}).state).toBe("discarded");
		expect(fs.existsSync(OWN_PATH())).toBe(false);
	});
});

describe("discardArtifactFiles", () => {
	it("tolerates files that are already gone", () => {
		expect(() => discardArtifactFiles(path.join(tempDir, "no-such-artifact.sqlite"))).not.toThrow();
	});

	it("removes the artifact with its WAL, SHM, and rollback-journal sidecars", () => {
		const artifactPath = path.join(tempDir, OWN_ARTIFACT);
		for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.writeFileSync(`${artifactPath}${suffix}`, "x");

		discardArtifactFiles(artifactPath);

		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			expect(fs.existsSync(`${artifactPath}${suffix}`)).toBe(false);
		}
	});
});

describe("openOwnIndexSqlite corrupt tolerance (the next write starts empty)", () => {
	it("appends into a fresh empty store over a garbage-bytes artifact", () => {
		const warnings: string[] = [];
		vi.spyOn(console, "warn").mockImplementation((message) => warnings.push(String(message)));
		// Pre-corruption rows are gone with the discarded file — but seed the
		// fixture so the discard is observable: healthy rows first, then corrupt.
		appendIndexRowToSqlite(tempDir, { filePath: "orphan.json:summary", vector: [9, 9], model: "alpha" }, HOST);
		corruptOwnArtifact();

		appendIndexRowToSqlite(tempDir, { filePath: "fresh.json:prompt", vector: [1, 0, 0], model: "alpha" }, HOST);

		// The store started empty: only the new row exists, the orphan is
		// forfeited (R1.F1), and the discard was announced.
		expect(ownRows()).toEqual([{ filePath: "fresh.json:prompt", vector: [1, 0, 0], model: "alpha" }]);
		expect(warnings.some((message) => message.includes(OWN_ARTIFACT))).toBe(true);
	});

	it("leaves a corrupt artifact untouched on a read-only open (reads never mutate)", () => {
		corruptOwnArtifact();
		expect(() =>
			appendIndexRowsToSqlite(tempDir, [{ filePath: "x.json:prompt", vector: [1] }], { ...HOST, readOnly: true }),
		).toThrow();
		expect(fs.readFileSync(OWN_PATH(), "utf-8")).toBe("this is not a sqlite database at all");
	});
});

describe("ensureOwnIndexArtifact with a corrupt artifact", () => {
	it("discards the corrupt artifact and creates a fresh empty one with its marker", () => {
		corruptOwnArtifact();
		const warnings: string[] = [];

		const result = ensureOwnIndexArtifact(tempDir, HOST, (message) => warnings.push(message));

		expect(result).toEqual({ ownPath: OWN_PATH(), importedRows: 0, imported: false });
		expect(fs.existsSync(OWN_PATH())).toBe(true);
		expect(ownRows()).toEqual([]);
		expect(warnings.some((message) => message.includes(OWN_ARTIFACT))).toBe(true);
	});

	it("still imports a legacy CSV that was never converted after discarding", () => {
		const csvLines = [
			encodeVectorIndexLine([1, 0, 0], "legacy1.json:prompt", "alpha"),
			encodeVectorIndexLine([0, 1, 0], "legacy2.json:response", "alpha"),
		];
		fs.writeFileSync(path.join(tempDir, "index.csv"), `${csvLines.join("\n")}\n`);
		corruptOwnArtifact();

		const result = ensureOwnIndexArtifact(tempDir, HOST, () => {});

		expect(result.imported).toBe(true);
		expect(result.importedRows).toBe(2);
		expect(result.renamedTo).toBe(CONVERTED_LEGACY_NAME);
		expect(
			ownRows()
				.map((row) => row.filePath)
				.sort(),
		).toEqual(["legacy1.json:prompt", "legacy2.json:response"]);
	});
});

describe("rebuildFromScanRegister", () => {
	// claim: sqlite-embedding-index-BR-3/issue-158-BR-3/scan-register-drives-reembedding-not-the-artifact
	// claim text: given rows present in the SQLite artifact and entries in the just-file scan register, the register entries drive what is re-embedded and the artifact content is not treated as truth
	it("rebuilds forward from the register over a corrupt artifact — register rows only, orphans forfeited", () => {
		// Rows "present in the artifact": a healthy store with rows for a
		// round the register does not cover (including a non-reproducible
		// :summary row — the D-007 orphan form).
		appendIndexRowsToSqlite(
			tempDir,
			[
				{ filePath: "old.json:prompt", vector: [1, 0, 0], model: "alpha" },
				{ filePath: "old.json:summary", vector: [0, 1, 0], model: "alpha" },
			],
			HOST,
		);
		// The artifact is then lost: garbage bytes. Its rows have no recovery
		// source — they are forfeited, not salvaged.
		corruptOwnArtifact();

		// The just-file scan register's entries drive the re-embedding.
		const result = rebuildFromScanRegister(
			tempDir,
			[
				{ filePath: "new1.json:prompt", vector: [0.5, 0.5, 0], model: "alpha" },
				{ filePath: "new2.json:response", vector: [0, 0.5, 0.5], model: "alpha" },
			],
			HOST,
			() => {},
		);

		expect(result).toEqual({ state: "discarded", rows: 0, writtenRows: 2 });
		// The artifact content is not truth: the store holds exactly the
		// register entries; the old rows (including the :summary orphan) are
		// gone — forfeited per R1.F1, never resurrected.
		expect(
			ownRows()
				.map((row) => row.filePath)
				.sort(),
		).toEqual(["new1.json:prompt", "new2.json:response"]);
	});

	it("creates the store from an absent artifact and writes the register rows", () => {
		const result = rebuildFromScanRegister(
			tempDir,
			[{ filePath: "scan.json:prompt", vector: [1, 0], model: "alpha" }],
			HOST,
		);

		expect(result).toEqual({ state: "absent", rows: 0, writtenRows: 1 });
		expect(ownRows()).toEqual([{ filePath: "scan.json:prompt", vector: [1, 0], model: "alpha" }]);
	});

	// PR-174 F1 (EXT-1 ordering): the register write can be the host's first
	// write after a discard — it must adopt a legacy CSV present at rebuild
	// time instead of stranding it behind a bare artifact.
	it("routes the recreated artifact through adoption — a legacy CSV at rebuild time is imported, not stranded", () => {
		fs.writeFileSync(
			path.join(tempDir, "index.csv"),
			`${encodeVectorIndexLine([0.9, 0.8], "old.json:prompt", "alpha")}\n`,
		);

		const result = rebuildFromScanRegister(
			tempDir,
			[{ filePath: "scan.json:prompt", vector: [1, 0], model: "alpha" }],
			HOST,
		);

		expect(result).toEqual({ state: "absent", rows: 0, writtenRows: 1 });
		expect(
			ownRows()
				.map((row) => row.filePath)
				.sort(),
		).toEqual(["old.json:prompt", "scan.json:prompt"]);
		expect(fs.existsSync(path.join(tempDir, "index.csv"))).toBe(false);
		expect(fs.existsSync(path.join(tempDir, CONVERTED_LEGACY_NAME))).toBe(true);
	});

	it("upserts the register rows onto a healthy artifact without discarding it", () => {
		appendIndexRowsToSqlite(tempDir, [{ filePath: "keep.json:prompt", vector: [1, 0, 0], model: "alpha" }], HOST);
		appendIndexRowsToSqlite(tempDir, [{ filePath: "dup.json:prompt", vector: [0, 1, 0], model: "alpha" }], HOST);

		const result = rebuildFromScanRegister(
			tempDir,
			// Re-embedding the same label with a fresh vector (the D-006
			// upsert) plus a new row.
			[
				{ filePath: "dup.json:prompt", vector: [0, 2, 0], model: "alpha" },
				{ filePath: "extra.json:prompt", vector: [2, 0, 0], model: "alpha" },
			],
			HOST,
		);

		expect(result).toEqual({ state: "healthy", rows: 2, writtenRows: 2 });
		const rows = ownRows();
		expect(rows).toContainEqual({ filePath: "keep.json:prompt", vector: [1, 0, 0], model: "alpha" });
		expect(rows).toContainEqual({ filePath: "dup.json:prompt", vector: [0, 2, 0], model: "alpha" });
		expect(rows).toContainEqual({ filePath: "extra.json:prompt", vector: [2, 0, 0], model: "alpha" });
		expect(rows).toHaveLength(3);
	});

	it("writes nothing when the register holds no rows", () => {
		const result = rebuildFromScanRegister(tempDir, [], HOST);
		expect(result).toEqual({ state: "absent", rows: 0, writtenRows: 0 });
		expect(fs.existsSync(OWN_PATH())).toBe(false);
	});
});

describe("guarded discard under the recovery lock (PR-174 F7, D-033)", () => {
	// claim: the discard-and-recreate is serialized on <artifact>.lock with a
	// health re-check under the lock: a late recovery never discards a store a
	// concurrent process has already rebuilt, and a held lock defers the
	// discard instead of racing it.

	/** A lock-acquisition stub that rebuilds the artifact when acquired — process A's discard+rebuild, landing inside B's check-then-act window. */
	function lockThatSimulatesConcurrentRebuild(): (p: string) => { release: () => void } {
		return (p) => {
			discardArtifactFiles(p);
			appendIndexRowsToSqlite(
				tempDir,
				[{ filePath: "rebuilt.json:prompt", vector: [1, 0, 0], model: "alpha" }],
				HOST,
			);
			return { release: () => {} };
		};
	}

	it("discards a corrupt artifact under the recovery lock and releases the lock", () => {
		const acquired: string[] = [];
		let releases = 0;
		corruptOwnArtifact();

		const recovery = recoverOwnIndexSqlite(
			tempDir,
			{
				...HOST,
				recoveryLockAcquire: (p) => {
					acquired.push(p);
					return { release: () => releases++ };
				},
			},
			() => {},
		);

		expect(recovery).toEqual({ state: "discarded", rows: 0 });
		expect(acquired).toEqual([OWN_PATH()]);
		expect(releases).toBe(1);
	});

	it("does not discard a corrupt artifact while another process holds the recovery lock", () => {
		corruptOwnArtifact();

		expect(() => recoverOwnIndexSqlite(tempDir, { ...HOST, recoveryLockAcquire: () => null })).toThrow(
			/recovery lock/,
		);
		// The discard was deferred — the artifact is untouched, not deleted.
		expect(fs.existsSync(OWN_PATH())).toBe(true);
	});

	it("does not discard the artifact a concurrent process rebuilt (recovery surface)", () => {
		// The F7 interleaving: B's health check saw the corrupt artifact, but by
		// the time B takes the lock, A has discarded and rebuilt it. The
		// re-check under the lock must find A's fresh store and spare it.
		corruptOwnArtifact();

		const recovery = recoverOwnIndexSqlite(
			tempDir,
			{ ...HOST, recoveryLockAcquire: lockThatSimulatesConcurrentRebuild() },
			() => {},
		);

		expect(recovery).toEqual({ state: "healthy", rows: 1 });
		expect(ownRows()).toContainEqual({ filePath: "rebuilt.json:prompt", vector: [1, 0, 0], model: "alpha" });
	});

	it("blocks on the real lockfile while held, and discards once it is released", () => {
		// The real shared index-writer protocol: <artifact>.lock via wx create.
		corruptOwnArtifact();
		const lockPath = `${OWN_PATH()}.lock`;
		const fd = fs.openSync(lockPath, "wx");
		const realLock = (p: string) => acquireIndexLock(p, { lockRetries: 2, lockBackoffMs: 1, staleLockMs: 60_000 });

		expect(() => recoverOwnIndexSqlite(tempDir, { ...HOST, recoveryLockAcquire: realLock })).toThrow(/recovery lock/);
		expect(fs.existsSync(OWN_PATH())).toBe(true);

		fs.closeSync(fd);
		fs.unlinkSync(lockPath);

		expect(recoverOwnIndexSqlite(tempDir, { ...HOST, recoveryLockAcquire: realLock }, () => {})).toEqual({
			state: "discarded",
			rows: 0,
		});
		// The guarded discard released its own lockfile.
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it("write surface: appends into the store a concurrent recovery rebuilt instead of discarding it", () => {
		corruptOwnArtifact();

		appendIndexRowsToSqlite(tempDir, [{ filePath: "fresh.json:prompt", vector: [0, 1, 0], model: "alpha" }], {
			...HOST,
			recoveryLockAcquire: lockThatSimulatesConcurrentRebuild(),
		});

		const rows = ownRows();
		expect(rows).toContainEqual({ filePath: "rebuilt.json:prompt", vector: [1, 0, 0], model: "alpha" });
		expect(rows).toContainEqual({ filePath: "fresh.json:prompt", vector: [0, 1, 0], model: "alpha" });
		expect(rows).toHaveLength(2);
	});

	it("write surface: fails the open while the recovery lock is held, without discarding", () => {
		corruptOwnArtifact();

		expect(() =>
			appendIndexRowsToSqlite(tempDir, [{ filePath: "x.json:prompt", vector: [1, 0, 0], model: "alpha" }], {
				...HOST,
				recoveryLockAcquire: () => null,
			}),
		).toThrow();
		expect(fs.existsSync(OWN_PATH())).toBe(true);
	});

	it("adopt surface: does not discard a corrupt artifact while the recovery lock is held", () => {
		corruptOwnArtifact();

		expect(() => ensureOwnIndexArtifact(tempDir, { ...HOST, recoveryLockAcquire: () => null })).toThrow(
			/recovery lock/,
		);
		expect(fs.existsSync(OWN_PATH())).toBe(true);
	});

	it("adopt surface: falls through to the create path when a concurrent recovery rebuilt the store", () => {
		corruptOwnArtifact();

		const result = ensureOwnIndexArtifact(tempDir, {
			...HOST,
			recoveryLockAcquire: lockThatSimulatesConcurrentRebuild(),
		});

		expect(result.ownPath).toBe(OWN_PATH());
		// A's rebuilt row survives the adopt; nothing was discarded.
		expect(ownRows()).toContainEqual({ filePath: "rebuilt.json:prompt", vector: [1, 0, 0], model: "alpha" });
	});
});
