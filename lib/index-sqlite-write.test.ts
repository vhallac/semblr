import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	appendIndexRowsToSqlite,
	appendIndexRowToSqlite,
	countIndexSqliteRows,
	migrateOwnIndexRowsSqlite,
	openOwnIndexSqlite,
	readIndexSqliteRows,
	rewriteOwnIndexSqlite,
} from "./index-sqlite-write.ts";

let tempDir: string;

function touch(name: string, content: string): string {
	const filePath = path.join(tempDir, name);
	fs.writeFileSync(filePath, content);
	return filePath;
}

function readBytes(filePath: string): Buffer {
	return fs.readFileSync(filePath);
}

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-sqlite-write-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("appendIndexRowToSqlite", () => {
	// claim: sqlite-embedding-index-SC-2/2/writes-target-only-the-own-artifact
	// claim text: when one host appends rows, only its own artifact changes; the other host's artifact is byte-identical and is never loaded as the host's index
	it("leaves a foreign artifact byte-identical when the own host appends", () => {
		const foreignPath = touch("index.other.sqlite", "foreign artifact bytes");
		const foreignBefore = readBytes(foreignPath);

		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "abc123.json:prompt", vector: [0.1, 0.2], model: "m1" },
			{ configuredHostId: "cowork" },
		);

		expect(readBytes(foreignPath)).toEqual(foreignBefore);
		expect(fs.existsSync(path.join(tempDir, "index.cowork.sqlite"))).toBe(true);
		// The foreign artifact was never opened by the write path: no WAL/SHM
		// sidecar and no mtime change — it stays read-only by construction (D-025).
		expect(fs.existsSync(`${foreignPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${foreignPath}-shm`)).toBe(false);
	});

	it("writes only into the own artifact resolved for the host id", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "abc123.json:prompt", vector: [0.5, 0.5], model: "m1" },
			{ configuredHostId: "cowork" },
		);
		const ownRows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(ownRows).toEqual([{ filePath: "abc123.json:prompt", vector: [0.5, 0.5], model: "m1" }]);
	});

	it("stores the optional embedding-input hash and round-trips it", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "abc123.json:prompt", vector: [1, 2], model: "m1", embeddingInputHash: "assumed-deadbeef" },
			{ configuredHostId: "cowork" },
		);
		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows[0]?.embeddingInputHash).toBe("assumed-deadbeef");
	});

	it("creates the rounds directory and the artifact on the first write", () => {
		const freshDir = path.join(tempDir, "rounds", "nested");
		appendIndexRowToSqlite(
			freshDir,
			{ filePath: "abc123.json:prompt", vector: [0.1], model: "m1" },
			{ configuredHostId: "cowork" },
		);
		expect(fs.existsSync(path.join(freshDir, "index.cowork.sqlite"))).toBe(true);
	});
});

describe("label-guarded idempotency (D-006)", () => {
	// claim: sqlite-embedding-index-BR-2/issue-158-BR-2/label-guarded-reappend-is-idempotent
	// claim text: when the same label's row is appended again, no duplicate row is created and the stored row is the expected one
	it("re-appending the same label does not create a duplicate row", () => {
		const opts = { configuredHostId: "cowork" };
		const row = { filePath: "abc123.json:prompt", vector: [0.1, 0.2], model: "m1" };
		appendIndexRowToSqlite(tempDir, row, opts);
		appendIndexRowToSqlite(tempDir, row, opts);

		const artifact = path.join(tempDir, "index.cowork.sqlite");
		expect(countIndexSqliteRows(artifact)).toBe(1);
		expect(readIndexSqliteRows(artifact)).toEqual([
			{ filePath: "abc123.json:prompt", vector: [0.1, 0.2], model: "m1" },
		]);
	});

	it("re-append updates the stored row instead of duplicating it", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.9], model: "m1" }, opts);

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.vector).toEqual([0.9]);
	});

	it("keeps distinct labels of one round file as distinct rows", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:response", vector: [0.2], model: "m1" }, opts);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(2);
	});

	it("keeps rows of different models for the same label (model is part of the row key)", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.2], model: "m2" }, opts);

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.model).sort()).toEqual(["m1", "m2"]);
	});

	it("treats an absent model as its own key space (no collision with '' vs undefined)", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1] }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1] }, opts);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(1);
		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows[0]).toEqual({ filePath: "abc123.json:prompt", vector: [0.1] });
	});
});

describe("stored label is the round-kind suffix (PR-174 F3, D-033)", () => {
	// anchor: design/decisions/033 — index_rows.label holds
	// `prompt | response | round | summary | ''`, never the round-file name.
	it("stores the kind suffix as the label column for every row kind", () => {
		const opts = { configuredHostId: "cowork" };
		for (const filePath of [
			"abc123.json:prompt",
			"abc123.json:response",
			"abc123.json:round",
			"abc123.json:summary",
			"abc123.json",
		]) {
			appendIndexRowToSqlite(tempDir, { filePath, vector: [0.1], model: "m1" }, opts);
		}

		const db = new DatabaseSync(path.join(tempDir, "index.cowork.sqlite"), { allowExtension: true, readOnly: true });
		try {
			const rows = db.prepare("SELECT file_path, label FROM index_rows ORDER BY file_path").all() as {
				file_path: string;
				label: string;
			}[];
			expect(rows.map((row) => [row.file_path, row.label])).toEqual([
				["abc123.json", ""],
				["abc123.json:prompt", "prompt"],
				["abc123.json:response", "response"],
				["abc123.json:round", "round"],
				["abc123.json:summary", "summary"],
			]);
		} finally {
			db.close();
		}
	});
});

describe("interrupted-write integrity (D-015 / EXT-6)", () => {
	// claim: sqlite-embedding-index-EXT-6/E4a/interrupted-write-leaves-the-artifact-intact
	// claim text: a write interrupted mid-transaction leaves the store equal to the previous committed state; the partial write is invisible
	it("a transaction interrupted mid-append leaves the previous committed state", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "committed1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const artifact = path.join(tempDir, "index.cowork.sqlite");
		const committedState = readIndexSqliteRows(artifact);

		// Simulate an interrupted write: begin a transaction, mutate, then
		// abandon the connection without commit or rollback — exactly what a
		// process crash mid-append does. Recovery (journal replay on the next
		// open) must discard the uncommitted row.
		const interrupted = new DatabaseSync(artifact, { allowExtension: true });
		interrupted.exec("BEGIN IMMEDIATE");
		interrupted
			.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			)
			.run("interrupted.json", ":prompt", "m1", "[0.9]", null);
		interrupted.close(); // no COMMIT — the process died here

		expect(readIndexSqliteRows(artifact)).toEqual(committedState);
		expect(countIndexSqliteRows(artifact)).toBe(1);
		expect(readIndexSqliteRows(artifact).some((row) => row.filePath === "interrupted.json")).toBe(false);
	});

	it("a multi-row transaction is atomic: failure partway leaves zero partial rows", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "committed1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const artifact = path.join(tempDir, "index.cowork.sqlite");

		// A batch where the second row violates the schema (NULL file_path):
		// the whole transaction must roll back — the first row must not land.
		const { db } = openOwnIndexSqlite(tempDir, opts);
		expect(() => {
			db.exec("BEGIN IMMEDIATE");
			db.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			).run("partial1.json", ":prompt", "m1", "[0.2]", null);
			db.prepare(
				"INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash) VALUES (?, ?, ?, ?, ?)",
			).run(null as unknown as string, ":prompt", "m1", "[0.3]", null);
			db.exec("COMMIT");
		}).toThrow();
		db.close();

		const rows = readIndexSqliteRows(artifact);
		expect(rows.map((row) => row.filePath)).toEqual(["committed1.json:prompt"]);
	});

	it("the store still accepts writes after an interrupted transaction", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "committed1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const artifact = path.join(tempDir, "index.cowork.sqlite");

		const interrupted = new DatabaseSync(artifact, { allowExtension: true });
		interrupted.exec("BEGIN IMMEDIATE");
		interrupted.exec("DELETE FROM index_rows WHERE file_path = 'committed1.json:prompt'");
		interrupted.close(); // crash before COMMIT

		appendIndexRowToSqlite(tempDir, { filePath: "after.json:prompt", vector: [0.2], model: "m1" }, opts);
		const rows = readIndexSqliteRows(artifact);
		// The crashed DELETE is invisible; both rows survive.
		expect(rows.map((row) => row.filePath).sort()).toEqual(["after.json:prompt", "committed1.json:prompt"]);
	});
});

describe("batch append (D-005 merge phase)", () => {
	it("appends a batch as one transaction and reports the written count", () => {
		const opts = { configuredHostId: "cowork" };
		const written = appendIndexRowsToSqlite(
			tempDir,
			[
				{ filePath: "a1.json:prompt", vector: [0.1], model: "m1" },
				{ filePath: "a2.json:response", vector: [0.2], model: "m1" },
			],
			opts,
		);
		expect(written).toBe(2);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(2);
	});

	it("an empty batch is a no-op", () => {
		const opts = { configuredHostId: "cowork" };
		expect(appendIndexRowsToSqlite(tempDir, [], opts)).toBe(0);
	});

	it("re-running the same batch is idempotent (re-embed merge reruns)", () => {
		const opts = { configuredHostId: "cowork" };
		const batch = [
			{ filePath: "a1.json:prompt", vector: [0.1], model: "m1" },
			{ filePath: "a2.json:response", vector: [0.2], model: "m1" },
		];
		appendIndexRowsToSqlite(tempDir, batch, opts);
		appendIndexRowsToSqlite(tempDir, batch, opts);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(2);
	});
});

describe("read surface", () => {
	it("reads an absent artifact as an empty list and zero rows", () => {
		expect(readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toEqual([]);
		expect(countIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toBe(0);
	});

	it("reads a foreign artifact read-only without changing its bytes", () => {
		// The foreign artifact is another host's committed store.
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "f1.json:prompt", vector: [0.1], model: "m1" },
			{ configuredHostId: "other" },
		);
		const foreignPath = path.join(tempDir, "index.other.sqlite");

		const before = readBytes(foreignPath);
		const rows = readIndexSqliteRows(foreignPath);
		expect(rows).toEqual([{ filePath: "f1.json:prompt", vector: [0.1], model: "m1" }]);
		expect(readBytes(foreignPath)).toEqual(before);
	});
});

describe("wholesale rewrite (issue #158 unit-018)", () => {
	// claim: sqlite-embedding-index-BR-4/issue-158-BR-4/wholesale-rewrite-preserves-concurrent-appends
	// claim text: when a row is appended while the rewriter works, the final artifact holds the rewritten rows AND the appended row
	it("replaces the artifact content with the given entries", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "old1.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "old2.json:response", vector: [0.2], model: "m1" }, opts);

		const ownPath = rewriteOwnIndexSqlite(
			tempDir,
			[{ filePath: "new1.json:prompt", vector: [0.9], model: "m2", embeddingInputHash: "h1" }],
			opts,
		);

		expect(ownPath).toBe(path.join(tempDir, "index.cowork.sqlite"));
		expect(readIndexSqliteRows(ownPath)).toEqual([
			{ filePath: "new1.json:prompt", vector: [0.9], model: "m2", embeddingInputHash: "h1" },
		]);
	});

	it("preserves a row appended after the baseline snapshot", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "base1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const baseline = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite")).map((entry) => ({
			filePath: entry.filePath,
			vector: entry.vector,
			model: entry.model,
		}));

		// The rewriter's long work happens; meanwhile a live append lands.
		appendIndexRowToSqlite(tempDir, { filePath: "live.json:prompt", vector: [9], model: "m1" }, opts);

		rewriteOwnIndexSqlite(tempDir, [{ filePath: "rewritten.json:prompt", vector: [0.5], model: "m1" }], {
			...opts,
			baselineEntries: baseline,
		});

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows.map((row) => row.filePath).sort()).toEqual(["live.json:prompt", "rewritten.json:prompt"]);
		// The baseline row the rewrite did not reproduce is gone (the rewrite
		// replaces; only *concurrent* rows are preserved).
		expect(rows.some((row) => row.filePath === "base1.json:prompt")).toBe(false);
	});

	it("preserves a concurrent update of a baseline row (content differs from the snapshot)", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "r1.json:prompt", vector: [0.1], model: "m1" }, opts);
		const baseline = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite")).map((entry) => ({
			filePath: entry.filePath,
			vector: entry.vector,
			model: entry.model,
		}));

		// A concurrent writer re-embeds the same label: the row key stays, the
		// vector changes — content differs from the snapshot, so it is preserved.
		appendIndexRowToSqlite(tempDir, { filePath: "r1.json:prompt", vector: [0.7], model: "m1" }, opts);

		rewriteOwnIndexSqlite(tempDir, [], { ...opts, baselineEntries: baseline });

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows).toEqual([{ filePath: "r1.json:prompt", vector: [0.7], model: "m1" }]);
	});

	it("without a baseline, the rewrite is a plain replacement", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "old.json:prompt", vector: [0.1], model: "m1" }, opts);

		rewriteOwnIndexSqlite(tempDir, [{ filePath: "new.json:prompt", vector: [0.2], model: "m1" }], opts);

		expect(readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toEqual([
			{ filePath: "new.json:prompt", vector: [0.2], model: "m1" },
		]);
	});

	it("never touches a foreign artifact (D-025)", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "f1.json:prompt", vector: [0.1], model: "m1" },
			{ configuredHostId: "other" },
		);
		const foreignPath = path.join(tempDir, "index.other.sqlite");
		const before = readBytes(foreignPath);

		appendIndexRowToSqlite(tempDir, { filePath: "o1.json:prompt", vector: [0.2], model: "m1" }, opts);
		rewriteOwnIndexSqlite(tempDir, [{ filePath: "o2.json:prompt", vector: [0.3], model: "m1" }], opts);

		expect(readBytes(foreignPath)).toEqual(before);
	});
});

describe("own-row migration (issue #158 unit-018)", () => {
	it("renames the stale-file prefix of every own row, keeping the label suffix", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "stale111.json:prompt", vector: [0.1], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "stale111.json:response", vector: [0.2], model: "m1" }, opts);
		appendIndexRowToSqlite(tempDir, { filePath: "other.json:prompt", vector: [0.3], model: "m1" }, opts);

		migrateOwnIndexRowsSqlite(tempDir, "stale111.json", "fresh222.json", opts);

		const rows = readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"));
		expect(rows.map((row) => row.filePath).sort()).toEqual([
			"fresh222.json:prompt",
			"fresh222.json:response",
			"other.json:prompt",
		]);
	});

	it("is a no-op when the own artifact is absent", () => {
		expect(() =>
			migrateOwnIndexRowsSqlite(tempDir, "a.json", "b.json", { configuredHostId: "cowork" }),
		).not.toThrow();
		expect(fs.existsSync(path.join(tempDir, "index.cowork.sqlite"))).toBe(false);
	});

	it("never touches a foreign artifact", () => {
		appendIndexRowToSqlite(
			tempDir,
			{ filePath: "stale111.json:prompt", vector: [0.1], model: "m1" },
			{ configuredHostId: "other" },
		);
		const foreignPath = path.join(tempDir, "index.other.sqlite");
		const before = readBytes(foreignPath);

		migrateOwnIndexRowsSqlite(tempDir, "stale111.json", "fresh222.json", { configuredHostId: "cowork" });

		expect(readBytes(foreignPath)).toEqual(before);
		expect(readIndexSqliteRows(foreignPath)).toEqual([
			{ filePath: "stale111.json:prompt", vector: [0.1], model: "m1" },
		]);
	});
});

describe("handle hygiene on error paths (PR-174 F4)", () => {
	// A DatabaseSync handle keeps its file descriptor until closed; an error
	// path that skips close leaks the fd for the life of the process. Count
	// process fds (Linux procfs) around forced failures: stable means closed.
	function openHandleCount(): number {
		return fs.readdirSync("/proc/self/fd").length;
	}

	it("closes the artifact handle when the rewrite fails mid-transaction", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		const before = openHandleCount();
		// A BigInt in the vector makes JSON.stringify throw inside the upsert
		// loop — after BEGIN IMMEDIATE, on the error path the handle must close.
		const poisoned = { filePath: "poison.json:prompt", vector: [1n as unknown as number], model: "m1" };
		expect(() => rewriteOwnIndexSqlite(tempDir, [poisoned], opts)).toThrow(/BigInt/);
		expect(openHandleCount()).toBe(before);
		// The rolled-back transaction left the prior committed state intact.
		expect(readIndexSqliteRows(path.join(tempDir, "index.cowork.sqlite"))).toEqual([
			{ filePath: "abc123.json:prompt", vector: [0.1], model: "m1" },
		]);
	});

	it("closes the artifact handle when the migration's write lock is held", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		const baseline = openHandleCount();
		// A second connection holding a write transaction makes the migration's
		// BEGIN IMMEDIATE fail with SQLITE_BUSY — a realistic contention error
		// path on which the handle must still close.
		const blocker = new DatabaseSync(path.join(tempDir, "index.cowork.sqlite"));
		blocker.exec("BEGIN IMMEDIATE");
		expect(() => migrateOwnIndexRowsSqlite(tempDir, "abc123.json", "def456.json", opts)).toThrow(
			/database is locked/,
		);
		blocker.exec("ROLLBACK");
		blocker.close();
		expect(openHandleCount()).toBe(baseline);
	});
});

describe("legacy-label backfill (unit-002, decision B)", () => {
	// claim: sqlite-embedding-index-BR-2/issue-158-BR-2/legacy-label-backfill-normalizes-and-is-idempotent
	// claim text: opening the own artifact normalizes every label column to the suffix derived from file_path (the read path's labelSuffixSql derivation); rows already in suffix form are untouched and a second open is a no-op
	const ownPath = () => path.join(tempDir, "index.cowork.sqlite");

	function seedLegacyStore(): void {
		const db = new DatabaseSync(ownPath());
		db.exec(`CREATE TABLE IF NOT EXISTS index_rows (
			file_path TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			vector TEXT NOT NULL,
			embedding_input_hash TEXT,
			PRIMARY KEY (file_path, label, model)
		)`);
		const insert = db.prepare("INSERT INTO index_rows (file_path, label, model, vector) VALUES (?, ?, ?, ?)");
		// Legacy rows (pre-c72be01): label column carries the full-name format
		// `<roundFile>:<label>` instead of the round-kind suffix.
		insert.run("abc123.json:prompt", "abc123.json:prompt", "m1", "[0.1]");
		insert.run("abc123.json:response", "abc123.json:response", "m1", "[0.2]");
		insert.run("def456.json", "def456.json", "m1", "[0.3]");
		db.close();
	}

	function storedLabels(): Array<{ filePath: string; label: string }> {
		const db = new DatabaseSync(ownPath(), { readOnly: true });
		const rows = db.prepare("SELECT file_path, label FROM index_rows ORDER BY file_path").all() as Array<{
			file_path: string;
			label: string;
		}>;
		db.close();
		return rows.map((r) => ({ filePath: r.file_path, label: r.label }));
	}

	it("normalizes legacy full-name labels to the file_path-derived suffix on open", () => {
		seedLegacyStore();
		openOwnIndexSqlite(tempDir, { configuredHostId: "cowork" }).db.close();
		expect(storedLabels()).toEqual([
			{ filePath: "abc123.json:prompt", label: "prompt" },
			{ filePath: "abc123.json:response", label: "response" },
			{ filePath: "def456.json", label: "" },
		]);
	});

	it("is idempotent: a second open changes nothing", () => {
		seedLegacyStore();
		openOwnIndexSqlite(tempDir, { configuredHostId: "cowork" }).db.close();
		const afterFirst = storedLabels();
		openOwnIndexSqlite(tempDir, { configuredHostId: "cowork" }).db.close();
		expect(storedLabels()).toEqual(afterFirst);
	});

	it("leaves rows already in suffix form untouched and does not duplicate them", () => {
		const opts = { configuredHostId: "cowork" };
		appendIndexRowToSqlite(tempDir, { filePath: "abc123.json:prompt", vector: [0.1], model: "m1" }, opts);
		const before = storedLabels();
		openOwnIndexSqlite(tempDir, opts).db.close();
		expect(storedLabels()).toEqual(before);
		expect(countIndexSqliteRows(ownPath())).toBe(1);
	});

	it("skips the backfill on read-only opens", () => {
		seedLegacyStore();
		const artifact = ownPath();
		const before = fs.readFileSync(artifact);
		openOwnIndexSqlite(tempDir, { configuredHostId: "cowork", readOnly: true }).db.close();
		expect(storedLabels()[0]?.label).toBe("abc123.json:prompt");
		expect(fs.readFileSync(artifact)).toEqual(before);
	});
});
