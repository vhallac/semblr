import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { metadataFromRow, ownSqliteArtifactPath } from "./index-sqlite.ts";
import {
	discardCorruptArtifactGuarded,
	isOwnArtifactHealthy,
	type RecoveryLockAcquire,
} from "./index-sqlite-recovery.ts";
import {
	assertVectorBlobSchema,
	decodeVectorBlob,
	decodeVectorRow,
	encodeVectorBlob,
	hasVectorBlobColumn,
} from "./index-sqlite-vector.ts";
import type { IndexEntry, IndexEntryMetadata } from "./index-storage.ts";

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
	/**
	 * Recovery-lock acquisition seam for the PR-174 F7 guarded discard; defaults
	 * to the shared index-writer lockfile protocol (`<artifact>.lock`). Tests
	 * inject this to simulate contention or a concurrent rebuild.
	 */
	recoveryLockAcquire?: RecoveryLockAcquire;
	/**
	 * Busy timeout (ms) applied to every open via `PRAGMA busy_timeout`, so a
	 * write meeting a held lock serializes instead of failing immediately with
	 * SQLITE_BUSY (PR-174 R4.F4). Tests inject a short value.
	 */
	busyTimeoutMs?: number;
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

/**
 * The row's stored label: the round-kind suffix (`prompt | response | round |
 * summary`, D-033's schema comment) or `''` when the path carries none.
 */
function splitLabel(filePath: string): string {
	const match = /:(prompt|response|round|summary)$/.exec(filePath);
	return match?.[1] ?? "";
}

function rowToEntry(row: Record<string, unknown>, hasVectorBlob: boolean): IndexEntry {
	const entry: IndexEntry = {
		...metadataFromRow(row),
		vector: decodeVectorRow(row, hasVectorBlob),
	};
	const hash = row.embedding_input_hash;
	if (typeof hash === "string" && hash !== "") entry.embeddingInputHash = hash;
	return entry;
}

/**
 * Default busy timeout for write connections (PR-174 R4.F4): the import
 * connection already serializes on `PRAGMA busy_timeout`
 * (index-sqlite-adopt.ts); this extends the same mechanism to every write
 * open so a round append or maintenance write that meets a held lock — a
 * multi-second recovery import, a wholesale rewrite — waits instead of
 * failing immediately with SQLITE_BUSY. 30s mirrors the import default.
 */
const DEFAULT_WRITE_BUSY_TIMEOUT_MS = 30_000;

/**
 * Open the artifact and ensure its schema. `allowExtension: true` is
 * mandatory — `load()` throws ERR_INVALID_STATE without it (A-1).
 */
function openAndSchema(ownPath: string, opts: AppendIndexRowsOptions = {}): DatabaseSync {
	const db = new DatabaseSync(ownPath, { allowExtension: true, readOnly: opts.readOnly ?? false });
	try {
		// Serialize concurrent writers instead of failing them (PR-174 R4.F4):
		// every open through this function — append, rewrite, migrate — waits on
		// a held lock up to the busy timeout instead of raising SQLITE_BUSY.
		db.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs ?? DEFAULT_WRITE_BUSY_TIMEOUT_MS}`);
		load(db);
		db.exec(ARTIFACT_SCHEMA);
	} catch (err) {
		// PR-174 R5.F4: a failed open/schema must not leave the fresh handle's
		// file descriptor open for the life of the process — close it before
		// rethrowing. The success path is untouched.
		db.close();
		throw err;
	}
	return db;
}

/**
 * Open (creating if needed) the host's own SQLite embedding-index artifact
 * and ensure its schema. The rounds directory is created when missing.
 *
 * Corrupt-artifact tolerance (issue #158 extension 3.a / unit-008): a
 * corrupt existing artifact (unreadable file, or no `index_rows` table)
 * is discarded and the open retried once on a fresh empty store — the
 * next write starts from an empty store and the forward rebuild is
 * driven by the scan register (D-010). Read-only opens never mutate:
 * a corrupt artifact on a read-only open is rethrown (the query surface
 * owns the tolerant read path).
 */
export function openOwnIndexSqlite(
	roundsDir: string,
	opts: AppendIndexRowsOptions = {},
): { db: DatabaseSync; ownPath: string } {
	fs.mkdirSync(roundsDir, { recursive: true });
	const ownPath = ownSqliteArtifactPath(roundsDir, opts);
	try {
		return { db: openAndSchema(ownPath, opts), ownPath };
	} catch (err) {
		const readOnly = opts.readOnly ?? false;
		if (readOnly || !fs.existsSync(ownPath) || isOwnArtifactHealthy(ownPath)) throw err;
		const reason = err instanceof Error ? err.message : String(err);
		// PR-174 F7: serialize the discard under the recovery lock and re-check
		// health under it (D-033 recovery concurrency) — a lock-busy outcome
		// rethrows the original open error; an already-healthy outcome opens the
		// store a concurrent recovery just rebuilt.
		const outcome = discardCorruptArtifactGuarded(ownPath, opts.recoveryLockAcquire);
		if (outcome === "lock-busy") throw err;
		if (outcome === "discarded") {
			console.warn(
				`Discarding corrupt embedding-index artifact ${ownPath}: ${reason} — ` +
					`treating the store as empty; it will be rebuilt forward from the scan register`,
			);
		}
		return { db: openAndSchema(ownPath, opts), ownPath };
	}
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
		const columns = db.prepare("PRAGMA table_info(index_rows)").all() as Array<{ name: unknown }>;
		const hasVectorBlob = hasVectorBlobColumn(columns);
		const upsert = db.prepare(
			hasVectorBlob
				? `INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash, vector_blob)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT (file_path, label, model) DO UPDATE SET
					vector = excluded.vector,
					embedding_input_hash = excluded.embedding_input_hash,
					vector_blob = excluded.vector_blob`
				: `INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (file_path, label, model) DO UPDATE SET
					vector = excluded.vector,
					embedding_input_hash = excluded.embedding_input_hash`,
		);
		for (const row of rows) {
			const label = splitLabel(row.filePath);
			const vector = JSON.stringify(row.vector);
			const hash = row.embeddingInputHash ?? null;
			if (hasVectorBlob) {
				upsert.run(row.filePath, label, row.model ?? "", vector, hash, encodeVectorBlob(row.vector));
			} else {
				upsert.run(row.filePath, label, row.model ?? "", vector, hash);
			}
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

/** Options of {@link rewriteOwnIndexSqlite}. */
export interface RewriteOwnIndexOptions extends AppendIndexRowsOptions {
	/**
	 * Immutable pre-work snapshot of the own rows. The final rewrite re-reads
	 * under the write transaction and keeps every row that the fresh read
	 * holds but the snapshot does not — rows appended (or updated) by a
	 * concurrent writer while the caller worked. The DB-artifact form of the
	 * CSV wholesale rewrite's baseline semantics
	 * (`flushOwnShardVectorIndex`, PR #151 R1.F1).
	 */
	baselineEntries?: readonly IndexSqliteWriteRow[];
}

/**
 * Exact-row content key for the baseline multiset difference: file path,
 * model, vector, and hash stamp — the DB analogue of the CSV path's
 * exact-line comparison. The table's primary key makes rows unique, so set
 * semantics suffice (no duplicate lines to count).
 */
function rowIndexKey(row: IndexSqliteWriteRow): string {
	// Baseline snapshots and fresh rows can use different representations;
	// compare both in the canonical float32 domain used by derived vectors.
	const vector = decodeVectorBlob(encodeVectorBlob(row.vector));
	return JSON.stringify([row.filePath, row.model ?? "", vector, row.embeddingInputHash ?? null]);
}

function storedRowToWriteRow(row: Record<string, unknown>, hasVectorBlob: boolean): IndexSqliteWriteRow {
	const hash = row.embedding_input_hash;
	const writeRow: IndexSqliteWriteRow = {
		...metadataFromRow(row),
		vector: decodeVectorRow(row, hasVectorBlob),
	};
	if (typeof hash === "string" && hash !== "") writeRow.embeddingInputHash = hash;
	return writeRow;
}

/**
 * Wholesale rewrite of the host's own artifact (issue #158, unit-018): the
 * final content becomes `entries` plus — when a baseline snapshot is given —
 * the rows the fresh read holds that the baseline does not. The re-read runs
 * inside a `BEGIN IMMEDIATE` transaction, so rows a concurrent appender
 * commits after the caller's baseline snapshot are visible here and are
 * carried into the rewrite instead of being dropped; appenders landing after
 * the transaction commit block on SQLite's write lock and land after the
 * publish. The CSV path needed an external lockfile for exactly this
 * reason; SQLite's journal replaces it (D-005/D-015).
 */
export function rewriteOwnIndexSqlite(
	roundsDir: string,
	entries: readonly IndexSqliteWriteRow[],
	opts: RewriteOwnIndexOptions = {},
): string {
	const { db, ownPath } = openOwnIndexSqlite(roundsDir, opts);
	try {
		db.exec("BEGIN IMMEDIATE");
		const columns = db.prepare("PRAGMA table_info(index_rows)").all() as Array<{
			name?: unknown;
			type?: unknown;
			notnull?: unknown;
		}>;
		assertVectorBlobSchema(columns);
		const hasVectorBlob = hasVectorBlobColumn(columns);
		const vectorSelection = hasVectorBlob ? ", vector_blob" : "";
		const finalRows: IndexSqliteWriteRow[] = [...entries];
		if (opts.baselineEntries) {
			const baselineKeys = new Set(opts.baselineEntries.map(rowIndexKey));
			const freshRows = db
				.prepare(`SELECT file_path, model, vector, embedding_input_hash${vectorSelection} FROM index_rows`)
				.all() as Record<string, unknown>[];
			for (const row of freshRows) {
				const candidate = storedRowToWriteRow(row, hasVectorBlob);
				if (!baselineKeys.has(rowIndexKey(candidate))) finalRows.push(candidate);
			}
		}
		db.exec("DELETE FROM index_rows");
		const upsert = db.prepare(
			hasVectorBlob
				? `INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash, vector_blob)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT (file_path, label, model) DO UPDATE SET
					vector = excluded.vector,
					embedding_input_hash = excluded.embedding_input_hash,
					vector_blob = excluded.vector_blob`
				: `INSERT INTO index_rows (file_path, label, model, vector, embedding_input_hash)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (file_path, label, model) DO UPDATE SET
					vector = excluded.vector,
					embedding_input_hash = excluded.embedding_input_hash`,
		);
		for (const row of finalRows) {
			const label = splitLabel(row.filePath);
			const vector = JSON.stringify(row.vector);
			const hash = row.embeddingInputHash ?? null;
			if (hasVectorBlob) {
				upsert.run(row.filePath, label, row.model ?? "", vector, hash, encodeVectorBlob(row.vector));
			} else {
				upsert.run(row.filePath, label, row.model ?? "", vector, hash);
			}
		}
		db.exec("COMMIT");
		return ownPath;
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
 * Rename the own artifact's rows that reference `oldRoundFile` to
 * `newRoundFile` — the DB-artifact form of the CSV shard's stale-round-file
 * migration (`migrateIndexEntryLine` prefix rename). One atomic UPDATE under
 * `BEGIN IMMEDIATE`: a crash leaves the artifact at the last committed state
 * and a concurrent append blocks on SQLite's write lock instead of racing the
 * rewrite. A missing own artifact is a no-op (nothing to migrate).
 */
export function migrateOwnIndexRowsSqlite(
	roundsDir: string,
	oldRoundFile: string,
	newRoundFile: string,
	opts: AppendIndexRowsOptions = {},
): void {
	const ownPath = ownSqliteArtifactPath(roundsDir, opts);
	if (!fs.existsSync(ownPath)) return;
	const { db } = openOwnIndexSqlite(roundsDir, opts);
	try {
		db.exec("BEGIN IMMEDIATE");
		// Prefix rename without LIKE globbing: substr-compare the old prefix and
		// keep whatever suffix follows it (`:prompt`, `:response`, ...).
		db.prepare(`UPDATE index_rows SET file_path = ? || substr(file_path, ?) WHERE substr(file_path, 1, ?) = ?`).run(
			newRoundFile,
			oldRoundFile.length + 1,
			oldRoundFile.length,
			oldRoundFile,
		);
		db.exec("COMMIT");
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
		const columns = db.prepare("PRAGMA table_info(index_rows)").all() as Array<{
			name?: unknown;
			type?: unknown;
			notnull?: unknown;
		}>;
		assertVectorBlobSchema(columns);
		const hasVectorBlob = hasVectorBlobColumn(columns);
		const vectorSelection = hasVectorBlob ? ", vector_blob" : "";
		const rows = db
			.prepare(`SELECT file_path, model, vector, embedding_input_hash${vectorSelection} FROM index_rows`)
			.all() as Record<string, unknown>[];
		return rows.map((row) => rowToEntry(row, hasVectorBlob));
	} catch (err) {
		// A corrupt artifact must not crash readers that treat it as empty;
		// the recovery path (unit-008) decides what a missing table means.
		if (/no such table/.test(err instanceof Error ? err.message : String(err))) return [];
		throw err;
	} finally {
		db.close();
	}
}

/**
 * Read only the own-artifact metadata that the inline pending-embedding label
 * guard can consume. The file-path candidates are the exact labels embedRound
 * can check for the pending files; label and model predicates exclude legacy
 * row kinds and stale models in SQLite. No vector column is selected or parsed.
 * Model-less rows (`''`, and legacy NULL values) remain current-model rows.
 */
export function readIndexSqliteLabelMetadata(
	artifactPath: string,
	pendingFiles: readonly string[],
	embeddingModel: string,
): IndexEntryMetadata[] {
	if (pendingFiles.length === 0 || !fs.existsSync(artifactPath)) return [];
	const filePaths = pendingFiles.flatMap((fileName) => [
		`${fileName}:prompt`,
		`${fileName}:response`,
		`${fileName}:summary`,
	]);
	const placeholders = filePaths.map(() => "?").join(", ");
	const db = new DatabaseSync(artifactPath, { allowExtension: true, readOnly: true });
	try {
		const rows = db
			.prepare(
				`SELECT file_path, model FROM index_rows
				 WHERE file_path IN (${placeholders})
				   AND label IN ('prompt', 'response', 'summary')
				   AND (model = '' OR model IS NULL OR model = ?)`,
			)
			.all(...filePaths, embeddingModel) as Array<{ file_path: unknown; model: unknown }>;
		return rows.map((row) => metadataFromRow(row));
	} catch (err) {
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
