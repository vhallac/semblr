import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ownSqliteArtifactPath } from "./index-sqlite.ts";
import { ensureOwnIndexArtifact } from "./index-sqlite-adopt.ts";
import type { AppendIndexRowsOptions, IndexSqliteWriteRow } from "./index-sqlite-write.ts";
import { appendIndexRowsToSqlite } from "./index-sqlite-write.ts";

/**
 * Absent/corrupt own-artifact recovery (issue #158, Story A, unit-008,
 * extension 3.a / R1.F1).
 *
 * The embedding index is NOT derivable from rounds (zettel 1.7.2.3), so a
 * discarded artifact cannot be reconstructed from its contents. Instead:
 *
 * - An ABSENT artifact is already empty by definition — the first write
 *   creates it (unit-003).
 * - A CORRUPT artifact (unreadable file, or a readable file without the
 *   `index_rows` table — the same predicate the query surface skips on) is
 *   DISCARDED: the file and its WAL/SHM sidecars are removed and the store
 *   is treated as empty. Orphan rows that are not reproducible from the
 *   scan register are forfeited — there is no recovery source for them
 *   once the artifact is discarded. This is the explicitly accepted R1.F1
 *   exception to D-007 (the decision-record amendment lands in unit-012):
 *   D-007's re-append mechanism operates on rows in an existing index and
 *   cannot apply to a discarded artifact.
 * - The rebuild is FORWARD from the just-file scan register (D-010): the
 *   register entries drive what is re-embedded and written, and the
 *   artifact content is never treated as truth. No salvage is attempted —
 *   even a partially readable corrupt file is discarded whole.
 */

/** What recovery found for the host's own artifact. */
export type OwnArtifactState =
	/** The artifact exists and is a readable store with `index_rows`. */
	| "healthy"
	/** No artifact file exists — the store is empty by definition. */
	| "absent"
	/** The artifact was corrupt; it was discarded and the store is empty. */
	| "discarded";

/** Outcome of {@link recoverOwnIndexSqlite}. */
export interface OwnArtifactRecovery {
	state: OwnArtifactState;
	/**
	 * Rows held by a healthy artifact. 0 for absent and discarded artifacts
	 * (a discarded artifact's rows are forfeited and never counted).
	 */
	rows: number;
}

/** Outcome of {@link rebuildFromScanRegister}. */
export interface ScanRegisterRebuildResult extends OwnArtifactRecovery {
	/** Rows written from the scan register (the append's written-row count). */
	writtenRows: number;
}

/** Options of the recovery surfaces; identical to the write path's. */
export type OwnArtifactRecoveryOptions = AppendIndexRowsOptions;

/**
 * True when `artifactPath` is a readable SQLite file carrying the
 * `index_rows` table — the query surface's corrupt-artifact predicate
 * inverted. A missing or unreadable file, or a file without `index_rows`
 * (including a zero-byte file, which has no tables at all), is not healthy.
 */
export function isOwnArtifactHealthy(artifactPath: string): boolean {
	try {
		const db = new DatabaseSync(artifactPath, { allowExtension: true, readOnly: true });
		try {
			db.prepare("SELECT COUNT(*) AS n FROM index_rows").get();
			return true;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/**
 * Remove a corrupt artifact and its WAL/SHM/rollback-journal sidecars. The
 * journal is suffix-based (`<name>-journal`) so it covers extensionless
 * databases as well. Best-effort per file: a sidecar that is already gone is
 * not an error.
 */
export function discardArtifactFiles(artifactPath: string, fsImpl: Pick<typeof fs, "unlinkSync"> = fs): void {
	for (const candidate of [artifactPath, `${artifactPath}-wal`, `${artifactPath}-shm`, `${artifactPath}-journal`]) {
		try {
			fsImpl.unlinkSync(candidate);
		} catch {
			/* already gone (or unreadable): the discard proceeds */
		}
	}
}

/**
 * Recover the host's own artifact: report it healthy, report it absent,
 * or discard a corrupt one (extension 3.a). A discarded artifact leaves
 * the store empty — the caller's next write starts from scratch and the
 * forward rebuild is driven by the scan register (D-010), never by the
 * artifact's content.
 */
export function recoverOwnIndexSqlite(
	roundsDir: string,
	opts: OwnArtifactRecoveryOptions = {},
	warn: (message: string) => void = console.warn,
): OwnArtifactRecovery {
	const ownPath = ownSqliteArtifactPath(roundsDir, opts);
	if (!fs.existsSync(ownPath)) return { state: "absent", rows: 0 };
	try {
		const db = new DatabaseSync(ownPath, { allowExtension: true, readOnly: true });
		try {
			const row = db.prepare("SELECT COUNT(*) AS n FROM index_rows").get() as { n: number } | undefined;
			return { state: "healthy", rows: Number(row?.n ?? 0) };
		} finally {
			db.close();
		}
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		warn(
			`Discarding corrupt embedding-index artifact ${ownPath}: ${reason} — ` +
				`treating the store as empty; it will be rebuilt forward from the scan register`,
		);
		discardArtifactFiles(ownPath);
		return { state: "discarded", rows: 0 };
	}
}

/**
 * Forward rebuild of the own artifact from the just-file scan register
 * (extension 3.a / D-010): recover the artifact (discard if corrupt),
 * then write the register's rows into the store as one batch. The register
 * entries drive what is re-embedded; the artifact content is never treated
 * as truth — a discarded artifact's rows are forfeited (R1.F1), and a
 * healthy artifact merely receives the register's upserts on top (the
 * re-embed merge of D-005/D-006).
 *
 * The register write is routed through {@link ensureOwnIndexArtifact}
 * (PR-174 F1): a rebuild that recreates the artifact adopts a legacy CSV
 * present at rebuild time instead of stranding it behind a bare artifact
 * without import_marker.
 *
 * `registerRows` are the rows the just-file scan produced (labeled
 * `IndexSqliteWriteRow` values, vectors already embedded by the caller).
 */
export function rebuildFromScanRegister(
	roundsDir: string,
	registerRows: readonly IndexSqliteWriteRow[],
	opts: OwnArtifactRecoveryOptions = {},
	warn: (message: string) => void = console.warn,
): ScanRegisterRebuildResult {
	const recovery = recoverOwnIndexSqlite(roundsDir, opts, warn);
	let writtenRows = 0;
	if (registerRows.length > 0) {
		// PR-174 F1: this rebuild can recreate the artifact — route the
		// recreation through the adopt-and-convert importer so a legacy CSV
		// present at rebuild time is imported instead of stranded (EXT-1:
		// the first write adopts).
		ensureOwnIndexArtifact(roundsDir, opts, warn);
		writtenRows = appendIndexRowsToSqlite(roundsDir, [...registerRows], opts);
	}
	return { ...recovery, writtenRows };
}
