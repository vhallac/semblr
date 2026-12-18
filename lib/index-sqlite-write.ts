import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { ownSqliteArtifactPath } from "./index-sqlite.ts";
import type { IndexEntry } from "./index-storage.ts";

/**
 * SQLite write path for the per-host embedding-index artifact (issue #158,
 * Story A, unit-003): appends/upserts rows into `index.<hostId>.sqlite`,
 * preserving the semantics of the CSV write path while changing the
 * mechanism (per the issue constraint — semantics of D-005/D-006 are kept,
 * the mechanism moves to SQLite).
 *
 * - D-005 (short-lock merge): the re-embed/merge work stays outside the
 *   write transaction; each append is one short ACID transaction on the
 *   artifact, serialized by SQLite itself. The CSV lockfile protocol
 *   (`appendLineWithLock`) is retired for the DB artifact — SQLite's
 *   journal replaces both the lockfile and tmp+rename.
 * - D-006 (label-guarded appends, idempotency): the unique row key
 *   `(file_path, label, model)` is the guard. A re-append of the same
 *   label/model upserts the existing row instead of creating a duplicate;
 *   concurrent appends from script + extension make the second writer a
 *   no-op-or-update, never a duplicate row (shared-state interleaving 2).
 *   The model is part of the key on purpose: rows of different models for
 *   the same label are not duplicates (same rationale as
 *   `indexRowMergeKey` in lib/index-io.ts).
 * - D-015 (atomic writes): SQLite's journal/WAL gives the interrupted-write
 *   invariant (extension 4.a / EXT-6): a transaction interrupted mid-write
 *   leaves the store equal to the last committed state, and concurrent
 *   readers never see uncommitted rows (shared-state interleaving 3).
 * - D-025 (foreign shards read-only): the write API takes the own artifact
 *   path resolved by `ownSqliteArtifactPath`; nothing here opens a foreign
 *   artifact. A two-host write leaves the foreign artifact byte-identical
 *   (SC-2).
 *
 * Schema: architect's choice per issue #158 Q1 (the row format is not a
 * contract; only this repo consumes it). Vectors are stored as JSON text
 * (same serialization as the CSV vector column); sqlite-vec is loaded at
 * open time so later units can score with `vec_distance_cosine` (A-3,
 * unit-005). The unit-003 write path needs no vec functions, but loading
 * the extension keeps one open recipe across all units (A-1: named
 * `load` export, `allowExtension: true`).
 */

/** One labeled vector-index row to append (D-006 label form). */
export interface IndexSqliteWriteRow {
	/**
	 * Labeled round-file path, exactly as the CSV path stores it:
	 * `<roundFile>.json:<label>` (e.g. `abc123.json:prompt`).
	 */
	filePath: string;
	/** Embedding vector; serialized as JSON text like the CSV vector column. */
	vector: number[];
	/** Embedding model slug; part of the unique row key (may be undefined). */
	model?: string;
	/** Embedding-input hash stamp; optional metadata column. */
	embeddingInputHash?: string;
}

/** Options of {@link appendIndexRowsToSqlite}. */
export interface AppendIndexRowsOptions {
	/** Host id for own-artifact resolution; defaults via `resolveHostId` (SEMBLR_HOST_ID, else hostname). */
	configuredHostId?: string;
	/** Hostname override for own-artifact resolution; tests use this. */
	hostname?: string;
	/** Open an existing artifact read-only — the read surface of other hosts (D-025 tests). */
	readOnly?: boolean;
}

const ARTIFACT_SCHEMA = `
CREATE TABLE IF NOT EXISTS index_rows (
	file_path TEXT NOT NULL,
	label TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL DEFAULT '',
	vector TEXT NOT NULL,
	embedding_input_hash TEXT,
	PRIMARY KEY (file_path, label, model)
);
`;

function splitLabel(filePath: string): { label: string; roundFile: string } {
	const match = /^(.*?)(?::prompt|:response|:round|:summary)$/.exec(filePath);
	if (match === null) return { label: "", roundFile: filePath };
	return { label: match[1], roundFile: path.basename(match[1]) };
}

function rowToEntry(row: Record<string, unknown>): IndexEntry {
	const entry: IndexEntry = {
		filePath: String(row["file_path"]),
		vector: JSON.parse(String(row["vector"])) as number[],
	};
	const model = row["model"];
	if (typeof model === "string" && model !== "") entry.model = model;
	const hash = row["embedding_input_hash"];
	if (typeof hash === "string" && hash !== "") entry.embeddingInputHash = hash;
	return entry;
}

/**
 * Open (creating if needed) the host's own SQLite embedding-index artifact
 * and ensure its schema. The rounds directory is created when missing.
 * `allowExtension: true` is mandatory — `load()` throws ERR_INVALID_STATE
 * without it (A-1).
 */
export function openOwnIndexSqlite(
	roundsDir: string,
	opts: AppendIndexRowsOptions = {},
): { db: DatabaseSync; ownPath: string } {
	fs.mkdirSync(roundsDir, { recursive: true });
	const ownPath = ownSqliteArtifactPath(roundsDir, opts);
	const db = new DatabaseSync(ownPath, { allowExtension: true, readOnly: opts.readOnly ?? false });
	load(db);
	db.exec(ARTIFACT_SCHEMA);
	return { db, ownPath };
}

/**
 * Append one labeled row to the host's own artifact, idempotently (D-006):
 * an existing `(file_path, label, model)` row is upserted (vector/metadata
 * replaced), a new key inserts. One short transaction (D-005); an
 * interrupted transaction leaves the previous committed state intact
 * (D-015 / EXT-6).
 */
export function appendIndexRowToSqlite(
	roundsDir: string,
	row: IndexSqliteWriteRow,
	opts: AppendIndexRowsOptions = {},
): void {
	appendIndexRowsToSqlite(roundsDir, [row], opts);
}

/**
 * Append a batch of rows to the host's own artifact as ONE transaction —
 * the DB-artifact form of the D-005 short-lock merge: the (potentially long)
 * re-embed work happens in the caller, outside this transaction; only the
 * merge phase — these upserts — runs inside it and is atomic. Returns the
 * number of rows written (inserted or updated).
 */
export function appendIndexRowsToSqlite(
	roundsDir: string,
	rows: readonly IndexSqliteWriteRow[],
	opts: AppendIndexRowsOptions = {},
): number {
	if (rows.length === 0) return 0;
	const { db } = openOwnIndexSqlite(roundsDir, opts);
	try {
		db.exec("BEGIN IMMEDIATE");
		const upsert = db.prepare(
			`INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (file_path, label, model) DO UPDATE SET
			 	vector = excluded.vector,
			 	embedding_input_hash = excluded.embedding_input_hash`,
		);
		for (const row of rows) {
			const { label } = splitLabel(row.filePath);
			upsert.run(row.filePath, label, row.model ?? "", JSON.stringify(row.vector), row.embeddingInputHash ?? null);
		}
		db.exec("COMMIT");
		return rows.length;
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* no open transaction to roll back */
		}
		throw err;
	} finally {
		db.close();
	}
}

/**
 * Read all rows of one artifact as `IndexEntry` values. Opens the artifact
 * read-only when it exists (foreign artifacts are never opened read-write,
 * D-025); an absent artifact reads as an empty list. Read rows use their
 * stored file path verbatim — labels are not re-encoded.
 */
export function readIndexSqliteRows(artifactPath: string): IndexEntry[] {
	if (!fs.existsSync(artifactPath)) return [];
	const db = new DatabaseSync(artifactPath, { allowExtension: true, readOnly: true });
	try {
		const rows = db.prepare("SELECT file_path, model, vector, embedding_input_hash FROM index_rows").all() as Record<
			string,
			unknown
		>[];
		return rows.map(rowToEntry);
	} catch (err) {
		// A corrupt artifact must not crash readers that treat it as empty;
		// the recovery path (unit-008) decides what a missing table means.
		if (/no such table/.test(err instanceof Error ? err.message : String(err))) return [];
		throw err;
	} finally {
		db.close();
	}
}

/** Count the rows of one artifact (absent artifact = 0). */
export function countIndexSqliteRows(artifactPath: string): number {
	if (!fs.existsSync(artifactPath)) return 0;
	const db = new DatabaseSync(artifactPath, { allowExtension: true, readOnly: true });
	try {
		const row = db.prepare("SELECT COUNT(*) AS n FROM index_rows").get() as { n: number };
		return Number(row.n);
	} catch (err) {
		if (/no such table/.test(err instanceof Error ? err.message : String(err))) return 0;
		throw err;
	} finally {
		db.close();
	}
}

/** Basename of the own artifact for the given host identity (test helper symmetry). */
export function ownArtifactName(opts: AppendIndexRowsOptions = {}): string {
	return path.basename(ownSqliteArtifactPath(".", opts));
}
