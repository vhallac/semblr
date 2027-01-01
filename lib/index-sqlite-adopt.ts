import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { splitVectorIndexMetadata } from "./index-io.ts";
import { LEGACY_INDEX_FILENAME } from "./index-shards.ts";
import { metadataFromRow, ownSqliteArtifactPath } from "./index-sqlite.ts";
import type { RecoveryLockAcquire } from "./index-sqlite-recovery.ts";
import { discardCorruptArtifactGuarded, isOwnArtifactHealthy } from "./index-sqlite-recovery.ts";
import {
	assertVectorBlobSchema,
	decodeVectorRow,
	encodeVectorBlob,
	hasVectorBlobColumn,
} from "./index-sqlite-vector.ts";
import type { IndexEntry } from "./index-storage.ts";

/**
 * Legacy CSV adopt-and-convert on first write (issue #158, Story A, unit-004,
 * decision 024 as amended by the plan): on the first write of a host that has
 * no SQLite artifact of its own, the legacy CSV (`index.csv` or the
 * CSV-format `index.<hostId>` shard) is imported into the new
 * `index.<hostId>.sqlite` artifact — exactly once, race-safe — and the new
 * row is appended in the same operation.
 *
 * Ownership rules (SQLite-wins, D-024 amended — the record amendment itself
 * lands in unit-012):
 *
 * - While a host has NO SQLite artifact, its own CSV shard (`index.<hostId>`)
 *   is importable; `index.csv` is importable by any host without an own shard
 *   or own CSV shard (the D-024 guard against clobbering a host's own shard
 *   carries over: an own CSV shard is never imported by another host).
 * - Once the host's SQLite artifact exists AND carries the `import_marker`
 *   row, it wins: the write path never looks at any CSV file again for that
 *   host, and the CSV is renamed out of the read path (`index.csv` ->
 *   `index.csv.converted`) so no reader can pick it up either. A healthy but
 *   unmarked (bare) artifact does NOT win — it falls through to the import
 *   path so a stranded legacy CSV is recovered (PR-174 R2.F1). Both renames
 *   tolerate loss (another writer claimed the file first) and are
 *   non-fatal — a stale CSV read during the migration window is tolerable,
 *   a clobbered shard is not.
 * - The importer is the sole retained CSV-format parser (assumption A-2);
 *   the general CSV reader/writer is retired in unit-010.
 *
 * Import semantics (EXT-1 / flow unit-004):
 *
 * - Import is EXACTLY ONCE: an `import_marker` row inside the own artifact
 *   records completion. The marker is written in the SAME transaction as the
 *   imported rows, so a crash mid-import rolls back both — the import is
 *   retried, never half-applied nor skipped forever.
 * - Race-safe (shared-state interleaving 1): two processes that both see no
 *   artifact serialize on `BEGIN IMMEDIATE`; the loser re-checks the marker
 *   inside the write transaction, sees the committed import, and skips it.
 *   The skip is bounded by the loser's busy timeout (30 s by default): if
 *   the winner's import commits within it the loser skips and proceeds;
 *   beyond it the loser's wait expires and its write fails with SQLITE_BUSY
 *   after stalling — still exactly once (the timed-out loser never imported),
 *   and the operation can be rerun: a later adoption call imports when the
 *   winner has not committed, or skips when it has (PR-174 R4.F5).
 * - Equivalence: imported rows equal the CSV reader's parse output for the
 *   same file — same chunked line iteration, same base64url/JSON metadata
 *   decoding, same corrupt-line skipping. The importer does NOT dedupe:
 *   the merged read's read-time dedupe (OI-4) is preserved across the
 *   conversion; collapsing rows at import would change semantics.
 * - The CSV stays byte-identical until conversion succeeds; after a
 *   successful conversion it is renamed, never rewritten in place.
 */

/** One parsed legacy CSV row (label form, exactly as the CSV reader stores it). */
interface LegacyCsvRow {
	filePath: string;
	vector: number[];
	model?: string;
	embeddingInputHash?: string;
}

/** fs surface for legacy adoption: reads plus existence/rename/unlink. */
export interface AdoptIndexFs {
	existsSync(filePath: string): boolean;
	readdirSync(filePath: string): string[];
	openSync(filePath: string, flags: string): number;
	readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number;
	closeSync(fd: number): void;
	renameSync(oldPath: string, newPath: string): void;
	unlinkSync(filePath: string): void;
	mkdirSync(filePath: string, options?: { recursive?: boolean }): string | undefined;
}

/** Options of the adoption path. */
export interface AdoptAndConvertOptions {
	/** Host id for own-artifact resolution (SEMBLR_HOST_ID, else hostname). */
	configuredHostId?: string;
	/** Hostname override for own-artifact resolution; tests use this. */
	hostname?: string;
	/** Chunked read surface for the legacy CSV; defaults to the real fs. */
	fsImpl?: AdoptIndexFs;
	/**
	 * Recovery-lock acquisition seam for the PR-174 F7 guarded discard; defaults
	 * to the shared index-writer lockfile protocol (`<artifact>.lock`). Tests
	 * inject this to simulate contention or a concurrent rebuild.
	 */
	recoveryLockAcquire?: RecoveryLockAcquire;
	/**
	 * Busy timeout (ms) applied to the import connection via `PRAGMA
	 * busy_timeout`, so a concurrent writer blocks on `BEGIN IMMEDIATE` and
	 * reaches the in-transaction marker re-check instead of failing with
	 * SQLITE_BUSY before it can (PR-174 R3.F2). Tests inject a short value.
	 */
	importBusyTimeoutMs?: number;
}

/** Outcome of {@link ensureOwnIndexArtifact}: what happened on this call. */
export interface AdoptAndConvertResult {
	/** The host's own artifact path — `index.<hostId>.sqlite`, created here. */
	ownPath: string;
	/** Number of rows imported from the legacy CSV (0 when no import ran). */
	importedRows: number;
	/** True when this call performed the import (exactly-once guarantee). */
	imported: boolean;
	/** Name the legacy CSV was renamed to after conversion, if any. */
	renamedTo?: string;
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
CREATE TABLE IF NOT EXISTS import_marker (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	imported_at TEXT NOT NULL,
	legacy_name TEXT
);
`;

/** Post-conversion marker of a legacy CSV: `index.csv.converted`. */
export const CONVERTED_LEGACY_NAME = `${LEGACY_INDEX_FILENAME}.converted`;

/**
 * Default busy timeout for the import connection: `node:sqlite` installs no
 * busy handler, so without it a losing `BEGIN IMMEDIATE` raises SQLITE_BUSY
 * before the in-transaction marker re-check can run (PR-174 R3.F2). 30s
 * covers a large-CSV recovery import.
 *
 * The bound delimits the loser-skips claim (PR-174 R4.F5): the loser skips
 * only when the winner's import commits within this window. If the winner
 * outlasts it, the loser's wait expires and its `BEGIN IMMEDIATE` raises
 * SQLITE_BUSY — after stalling up to this long — instead of reaching the
 * re-check. Exactly-once holds either way (the timed-out loser never
 * imported); the loser's write fails, and the operation can be rerun: a
 * later adoption call imports when the winner has not committed, or skips
 * when it has.
 */
const DEFAULT_IMPORT_BUSY_TIMEOUT_MS = 30_000;

/** Parse one legacy CSV vector line: base64url vector, then right-to-left
 * metadata columns. Throws on corrupt lines — the caller skips them with a
 * warning (the general CSV reader this mirrored was removed in the unit-010
 * teardown; the importer is the sole surviving CSV-format parser, A-2). */
function parseLegacyIndexLine(line: string): LegacyCsvRow {
	const trimmed = line.trim();
	const firstComma = trimmed.indexOf(",");
	const b64 = trimmed.slice(0, firstComma);
	const decoded = JSON.parse(Buffer.from(b64, "base64url").toString("utf-8"));
	const { filePath, model, embeddingInputHash } = splitVectorIndexMetadata(trimmed.slice(firstComma + 1));
	const row: LegacyCsvRow = { filePath, vector: Array.isArray(decoded) ? decoded : [] };
	if (model !== undefined) row.model = model;
	if (embeddingInputHash !== undefined) row.embeddingInputHash = embeddingInputHash;
	return row;
}

/**
 * The row's stored label: the round-kind suffix (`prompt | response | round |
 * summary`, D-033's schema comment) or `''` when the path carries none.
 */
function splitLabel(filePath: string): string {
	const match = /:(prompt|response|round|summary)$/.exec(filePath);
	return match?.[1] ?? "";
}

/**
 * The legacy CSV files importable by this host, in preference order: its own
 * CSV-format shard (`index.<hostId>`) first, then the shared `index.csv`.
 * `index.csv` is importable when the host has no own CSV shard and no
 * healthy AND marked own SQLite artifact (D-024 guard: an own CSV shard is
 * never claimed by another host). A bare (healthy but unmarked) own artifact
 * falls through to this call (PR-174 R2.F1), so the artifact may already
 * exist when this runs — the in-transaction marker re-check keeps the
 * import exactly once. Non-existent candidates are skipped.
 */
function importableLegacyFiles(roundsDir: string, ownShardName: string, fsImpl: AdoptIndexFs): string[] {
	const ownCsvPath = path.join(roundsDir, ownShardName);
	const candidates: string[] = [];
	if (fsImpl.existsSync(ownCsvPath)) candidates.push(ownCsvPath);
	const legacyCsvPath = path.join(roundsDir, LEGACY_INDEX_FILENAME);
	const hasOwnShard = fsImpl.existsSync(ownCsvPath);
	// The own artifact MAY exist here: a healthy but unmarked (bare) artifact
	// falls through to the import path (PR-174 R2.F1) with its stranded legacy
	// CSV still present, while the marked case returns early above. The
	// in-transaction marker re-check keeps the import exactly once.
	if (!hasOwnShard && fsImpl.existsSync(legacyCsvPath)) candidates.push(legacyCsvPath);
	return candidates;
}

// CSV-format chunked-read vocabulary (moved from lib/index-io.ts in the
// unit-010 CSV teardown): the A-2 importer is the sole surviving user of the
// legacy line format — no other code reads or writes CSV shards anymore.

/** fs surface needed for chunked reading of the vector index. */
export interface IndexReadFs {
	existsSync(filePath: string): boolean;
	openSync(filePath: string, flags: string): number;
	readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number;
	closeSync(fd: number): void;
}

/** Default chunk size for index reads: large enough to be fast, well under the string-length limit. */
export const INDEX_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Invoke `onLine` for every non-blank line of the vector index using
 * fixed-size chunked reads instead of a single readFileSync: the file can
 * exceed Node's ~512MB max string length, which made wholesale loading fail
 * with ERR_STRING_TOO_LONG.
 */
export function forEachIndexLine(
	indexPath: string,
	fsImpl: IndexReadFs,
	onLine: (line: string) => void,
	chunkSize: number = INDEX_CHUNK_BYTES,
): void {
	if (!fsImpl.existsSync(indexPath)) return;
	const chunk = Buffer.allocUnsafe(chunkSize);
	let carry: Buffer = Buffer.alloc(0);
	const fd = fsImpl.openSync(indexPath, "r");
	try {
		for (;;) {
			const bytesRead = fsImpl.readSync(fd, chunk, 0, chunk.length, null);
			if (bytesRead <= 0) break;
			const data = bytesRead === chunk.length ? Buffer.from(chunk) : Buffer.from(chunk.subarray(0, bytesRead));
			const buf = carry.length > 0 ? Buffer.concat([carry, data]) : data;
			const lastNewline = buf.lastIndexOf(0x0a);
			if (lastNewline === -1) {
				carry = buf;
				continue;
			}
			carry = buf.subarray(lastNewline + 1);
			for (const line of buf.subarray(0, lastNewline).toString("utf-8").split("\n")) {
				const trimmed = line.trim();
				if (trimmed) onLine(trimmed);
			}
		}
		if (carry.length > 0) {
			const trimmed = carry.toString("utf-8").trim();
			if (trimmed) onLine(trimmed);
		}
	} finally {
		fsImpl.closeSync(fd);
	}
}

/**
 * True when the artifact carries the `import_marker` row — the marker-based
 * fast path of {@link ensureOwnIndexArtifact} (PR-174 R2.F1). An artifact
 * without the `import_marker` table (created by the write path, which only
 * ensures `index_rows`) is unmarked by definition.
 */
function ownArtifactHasImportMarker(ownPath: string): boolean {
	try {
		const db = new DatabaseSync(ownPath, { allowExtension: true, readOnly: true });
		try {
			return db.prepare("SELECT 1 AS present FROM import_marker WHERE id = 1").get() !== undefined;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

function readLegacyCsvRows(csvPath: string, fsImpl: AdoptIndexFs, warn: (message: string) => void): LegacyCsvRow[] {
	const rows: LegacyCsvRow[] = [];
	forEachIndexLine(
		csvPath,
		fsImpl,
		(line) => {
			try {
				rows.push(parseLegacyIndexLine(line));
			} catch (reason) {
				warn(
					`Skipping corrupt index row in ${csvPath}: ${reason instanceof Error ? reason.message : String(reason)}`,
				);
			}
		},
		INDEX_CHUNK_BYTES,
	);
	return rows;
}

/**
 * Ensure the host's own SQLite embedding-index artifact exists and is
 * current, converting a legacy CSV on the first write (EXT-1 / E1a):
 *
 * 1. Artifact exists, healthy, AND carries its `import_marker` row →
 *    SQLite-wins: return without touching any CSV. A healthy but unmarked
 *    artifact (bare — written by a path that skipped this call, PR-174 R2.F1)
 *    falls through to the import path so a stranded legacy CSV is recovered.
 * 2. Artifact absent, legacy CSV present → open the artifact (A-1 recipe),
 *    BEGIN IMMEDIATE, re-check the import marker inside the write
 *    transaction (race-safe per shared-state interleaving 1), import every
 *    parsed CSV row (equivalent to the CSV reader's output; corrupt lines
 *    skipped with a warning), write the marker — one transaction.
 * 3. After the transaction commits, the legacy CSV is renamed out of the
 *    read path (`index.csv` → `index.csv.converted`; own CSV shard →
 *    `index.<hostId>.csv.converted`); the target is removed first so the
 *    rename never clobbers. The rename failure is non-fatal.
 * 4. Artifact absent, no legacy CSV → create the empty artifact with its
 *    marker; nothing to import.
 *
 * The new row's append is the caller's job and lands right after this call —
 * the artifact (and its marker) exists by then, so no second import can run.
 */
export function ensureOwnIndexArtifact(
	roundsDir: string,
	opts: AdoptAndConvertOptions = {},
	warn: (message: string) => void = console.warn,
): AdoptAndConvertResult {
	const fsImpl = opts.fsImpl ?? fs;
	fsImpl.mkdirSync(roundsDir, { recursive: true });
	// ownSqliteArtifactPath resolves the full artifact path (index.<hostId>.sqlite).
	const ownPath = ownSqliteArtifactPath(roundsDir, opts);
	// The host's legacy CSV shard carries the same host identity: index.<hostId>.
	const ownShardName = path.basename(ownPath).replace(/\.sqlite$/, "");

	if (fsImpl.existsSync(ownPath)) {
		if (isOwnArtifactHealthy(ownPath)) {
			if (ownArtifactHasImportMarker(ownPath)) {
				// Healthy AND marked: the SQLite-wins fast path (PR-174 R2.F1).
				return { ownPath, importedRows: 0, imported: false };
			}
			// Healthy but unmarked: a bare artifact — written by a path that
			// skipped this call (the pre-fix import-claude-code left exactly
			// this state, PR-174 R2.F1). Fall through to the import path below
			// so a stranded legacy CSV is recovered; the marker check inside
			// that path keeps the import exactly once.
		} else {
			// Corrupt artifact (extension 3.a / unit-008): discard it and fall
			// through to the absent path — the store is treated as empty and the
			// first-write adoption can still import a legacy CSV that was never
			// converted. Orphan rows in the discarded artifact are forfeited
			// (R1.F1); the forward rebuild is driven by the scan register (D-010).
			// PR-174 F7: the discard is serialized under the recovery lock with a
			// health re-check under it (D-033 recovery concurrency) — a
			// lock-busy outcome throws (no discard), an already-healthy outcome
			// means a concurrent recovery rebuilt the store and the create path
			// below is idempotent (schema exec + marker re-check, BEGIN IMMEDIATE).
			const outcome = discardCorruptArtifactGuarded(ownPath, opts.recoveryLockAcquire);
			if (outcome === "lock-busy") {
				throw new Error(
					`Own embedding-index artifact ${ownPath} is corrupt but another process holds its recovery lock; ` +
						`the discard was deferred — retry the write`,
				);
			}
			if (outcome === "discarded") {
				warn(
					`Discarding corrupt embedding-index artifact ${ownPath} — ` +
						`treating the store as empty; it will be rebuilt forward from the scan register`,
				);
			}
		}
	}

	const db = new DatabaseSync(ownPath, { allowExtension: true });
	// Serialize concurrent writers instead of failing them: with no busy handler
	// a losing `BEGIN IMMEDIATE` raises SQLITE_BUSY before the marker re-check
	// inside the write transaction can run (PR-174 R3.F2).
	db.exec(`PRAGMA busy_timeout = ${opts.importBusyTimeoutMs ?? DEFAULT_IMPORT_BUSY_TIMEOUT_MS}`);
	load(db);
	try {
		db.exec(ARTIFACT_SCHEMA);
		const marker = db.prepare("SELECT 1 AS present FROM import_marker WHERE id = 1").get();
		if (marker !== undefined) {
			// Pre-existing artifact (created outside this call) with a marker —
			// SQLite-wins: never import, never read a CSV again.
			return { ownPath, importedRows: 0, imported: false };
		}

		const csvCandidates = importableLegacyFiles(roundsDir, ownShardName, fsImpl);
		db.exec("BEGIN IMMEDIATE");
		let importedRows = 0;
		let imported = false;
		let convertedName: string | undefined;
		try {
			// Re-check INSIDE the write transaction: a concurrent writer that
			// committed its import while this process was blocked on the lock
			// is now visible, and this process skips the import (exactly once).
			const raceMarker = db.prepare("SELECT 1 AS present FROM import_marker WHERE id = 1").get();
			if (raceMarker === undefined) {
				const columns = db.prepare("PRAGMA table_info(index_rows)").all() as Array<{ name: unknown }>;
				const hasVectorBlob = hasVectorBlobColumn(columns);
				for (const csvPath of csvCandidates) {
					for (const row of readLegacyCsvRows(csvPath, fsImpl, warn)) {
						const label = splitLabel(row.filePath);
						const vector = JSON.stringify(row.vector);
						const hash = row.embeddingInputHash ?? null;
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
						if (hasVectorBlob) {
							upsert.run(row.filePath, label, row.model ?? "", vector, hash, encodeVectorBlob(row.vector));
						} else {
							upsert.run(row.filePath, label, row.model ?? "", vector, hash);
						}
						importedRows++;
					}
					convertedName =
						path.basename(csvPath) === LEGACY_INDEX_FILENAME
							? CONVERTED_LEGACY_NAME
							: `${path.basename(csvPath)}.converted`;
				}
				db.prepare("INSERT INTO import_marker (id, imported_at, legacy_name) VALUES (1, ?, ?)").run(
					new Date().toISOString(),
					convertedName ?? null,
				);
				imported = csvCandidates.length > 0;
			}
			db.exec("COMMIT");
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* no open transaction to roll back */
			}
			throw err;
		}

		// Conversion renames happen after commit: the CSV stays byte-identical
		// until the import is durable, and a failed rename only leaves a stale
		// (unimportable — the marker now blocks re-import) CSV behind.
		if (imported) {
			for (const csvPath of csvCandidates) {
				const targetName =
					path.basename(csvPath) === LEGACY_INDEX_FILENAME
						? CONVERTED_LEGACY_NAME
						: `${path.basename(csvPath)}.converted`;
				const targetPath = path.join(roundsDir, targetName);
				try {
					if (fsImpl.existsSync(targetPath)) fsImpl.unlinkSync(targetPath);
					fsImpl.renameSync(csvPath, targetPath);
				} catch {
					// Loss is tolerable: the artifact wins and the marker blocks
					// any future import of the stale CSV.
				}
			}
		}
		return { ownPath, importedRows, imported, renamedTo: imported ? convertedName : undefined };
	} finally {
		db.close();
	}
}

/**
 * Rows of the host's own artifact as `IndexEntry` values — the read surface
 * of the SQLite-wins rule. Absent artifact = empty list; the legacy CSV is
 * never consulted here (the caller's artifact resolution owns that decision,
 * and conversion renames the CSV away once).
 */
export function readOwnIndexSqlite(roundsDir: string, opts: AdoptAndConvertOptions = {}): IndexEntry[] {
	const fsImpl = opts.fsImpl ?? fs;
	const ownPath = ownSqliteArtifactPath(roundsDir, opts);
	if (!fsImpl.existsSync(ownPath)) return [];
	const db = new DatabaseSync(ownPath, { allowExtension: true, readOnly: true });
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
		return rows.map((row) => {
			const entry: IndexEntry = {
				...metadataFromRow(row),
				vector: decodeVectorRow(row, hasVectorBlob),
			};
			const hash = row.embedding_input_hash;
			if (typeof hash === "string" && hash !== "") entry.embeddingInputHash = hash;
			return entry;
		});
	} finally {
		db.close();
	}
}
