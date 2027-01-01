import { createHash, type Hash } from "node:crypto";
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
	assertVectorBlobSchema,
	decodeVectorBlob,
	encodeVectorBlob,
	findVectorBlobColumn,
	parseVectorJson,
	vectorBlobFromValue,
} from "./index-sqlite-vector.ts";

/** Options for an explicitly requested artifact expansion. */
export interface ExpandIndexSqliteOptions {
	/** SQLite busy timeout in milliseconds. */
	busyTimeoutMs?: number;
	/** Deterministic interleaving seam for concurrency contract tests. */
	beforeWrite?: () => void;
}

/** Outcome of one expansion attempt. */
export interface ExpandIndexSqliteResult {
	artifactPath: string;
	/** Whether this call added storage or changed any derived value. */
	expanded: boolean;
	schemaAdded: boolean;
	updatedRows: number;
	/** Number of snapshot/contention retries before the returned outcome. */
	retries: number;
}

/** Options for an explicitly requested derivative rollback. */
export interface RollbackIndexSqliteOptions {
	/** SQLite busy timeout in milliseconds. */
	busyTimeoutMs?: number;
}

/** Outcome of one derivative-only rollback attempt. */
export interface RollbackIndexSqliteResult {
	artifactPath: string;
	/** Whether the derived column was removed from this derivative. */
	rolledBack: boolean;
	/** Number of snapshot/contention retries before the returned outcome. */
	retries: number;
}

/** Read-only verification of every derived value in one SQLite artifact. */
export interface IndexSqliteBackfillVerification {
	artifactPath: string;
	rows: number;
	/** Every row has a non-NULL, correctly sized derived value. */
	complete: boolean;
	/** Every derived value equals the current original vector's float32 encoding. */
	current: boolean;
	/** Both completeness and currency checks passed. */
	verified: boolean;
	errors: string[];
}

interface SnapshotRow {
	[key: string]: unknown;
}

interface ArtifactSnapshot {
	fingerprint: string;
	rows: SnapshotRow[];
	hasVectorBlob: boolean;
}

interface ExpansionPlan {
	schemaAdded: boolean;
	updates: Array<{ key: [string, string, string | null]; blob: Uint8Array }>;
}

const DEFAULT_BUSY_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function closeQuietly(db: DatabaseSync): void {
	try {
		db.close();
	} catch {
		// Preserve the expansion error if closing also fails.
	}
}

function rollbackQuietly(db: DatabaseSync): void {
	try {
		db.exec("ROLLBACK");
	} catch {
		// There may be no open transaction after a begin/commit failure.
	}
}

function isBusyError(error: unknown): boolean {
	const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
	return (
		code === "SQLITE_BUSY" ||
		code === "SQLITE_LOCKED" ||
		/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(errorMessage(error))
	);
}

export { decodeVectorBlob, encodeVectorBlob } from "./index-sqlite-vector.ts";

function normalizedValue(value: unknown): unknown {
	if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString("hex") };
	if (value instanceof ArrayBuffer) return { $blob: Buffer.from(value).toString("hex") };
	if (typeof value === "bigint") return { $bigint: value.toString() };
	return value;
}

function normalizedObject(value: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, normalizedValue(value[key])]),
	);
}

const SNAPSHOT_FINGERPRINT_SEED = "semblr:index-sqlite-migrate:snapshot:v1";

function hashFramedSection(hash: Hash, section: number, index: number, payload: string): void {
	const bytes = Buffer.from(payload, "utf8");
	const frame = Buffer.alloc(12);
	frame.writeUInt32BE(section, 0);
	frame.writeUInt32BE(index, 4);
	frame.writeUInt32BE(bytes.byteLength, 8);
	hash.update(frame);
	hash.update(bytes);
}

/**
 * Fixed-length length-framed SHA-256 over normalized snapshot sections. Each
 * element is hashed incrementally as [section index, element index, payload
 * byte length, canonical payload], so no aggregate artifact-sized string is
 * ever constructed while section/row boundaries and canonical ordering remain
 * collision-free.
 */
export function framedFingerprint(sections: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>): string {
	const hash = createHash("sha256");
	hash.update(SNAPSHOT_FINGERPRINT_SEED);
	sections.forEach((section, sectionIndex) => {
		section.forEach((element, elementIndex) => {
			hashFramedSection(hash, sectionIndex, elementIndex, JSON.stringify(normalizedObject(element)));
		});
	});
	return `sha256:${hash.digest("hex")}`;
}

/** Snapshot fingerprint over schema columns and ordered rows. */
export function snapshotFingerprint(
	columns: ReadonlyArray<Record<string, unknown>>,
	rows: ReadonlyArray<Record<string, unknown>>,
): string {
	return framedFingerprint([columns, rows]);
}

/**
 * Read the complete schema and every row, including the rowid used by retrieval
 * as a deterministic tie-break, so revalidation covers all retrieval inputs.
 */
function readSnapshot(db: DatabaseSync): ArtifactSnapshot {
	const columns = db.prepare("PRAGMA table_info(index_rows)").all() as SnapshotRow[];
	if (columns.length === 0) throw new Error("SQLite index_rows table is missing");
	assertVectorBlobSchema(columns);
	const blobColumn = findVectorBlobColumn(columns);
	const rows = db
		.prepare("SELECT rowid, * FROM index_rows ORDER BY file_path, label, model, rowid")
		.all() as SnapshotRow[];
	return {
		fingerprint: snapshotFingerprint(columns, rows),
		rows,
		hasVectorBlob: blobColumn !== undefined,
	};
}

function readSnapshotTransaction(db: DatabaseSync): ArtifactSnapshot {
	db.exec("BEGIN");
	try {
		const snapshot = readSnapshot(db);
		db.exec("COMMIT");
		return snapshot;
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
}

function readSnapshotFromPath(artifactPath: string, busyTimeoutMs: number): ArtifactSnapshot {
	const db = new DatabaseSync(artifactPath, { readOnly: true });
	try {
		db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
		return readSnapshotTransaction(db);
	} finally {
		closeQuietly(db);
	}
}

function rowKey(row: SnapshotRow): [string, string, string | null] {
	const filePath = row.file_path;
	const label = row.label;
	const model = row.model;
	if (typeof filePath !== "string" || typeof label !== "string" || (model !== null && typeof model !== "string")) {
		throw new Error("cannot expand an index row with an invalid primary key");
	}
	return [filePath, label, model];
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false;
	return true;
}

/**
 * Verify an artifact without opening it read-write or changing any representation.
 * A missing column/value, invalid dimension, malformed lane, or stale lane is an
 * error; callers must not treat a JSON fallback as verification.
 */
export function verifyIndexSqliteBackfill(artifactPath: string): IndexSqliteBackfillVerification {
	const errors: string[] = [];
	let rows: SnapshotRow[] = [];
	let complete = true;
	let current = true;
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(artifactPath, { readOnly: true });
		const columns = db.prepare("PRAGMA table_info(index_rows)").all() as SnapshotRow[];
		if (columns.length === 0) throw new Error("SQLite index_rows table is missing");
		assertVectorBlobSchema(columns);
		rows = db
			.prepare("SELECT rowid, * FROM index_rows ORDER BY file_path, label, model, rowid")
			.all() as SnapshotRow[];
		if (!findVectorBlobColumn(columns)) {
			complete = false;
			current = false;
			errors.push("vector_blob column is missing");
		} else {
			for (const row of rows) {
				const key = JSON.stringify([row.file_path, row.label, row.model]);
				let expected: Uint8Array;
				try {
					expected = encodeVectorBlob(parseVectorJson(row.vector));
				} catch (error) {
					complete = false;
					current = false;
					errors.push(`${key}: ${errorMessage(error)}`);
					continue;
				}

				let actual: Uint8Array | null;
				try {
					actual = vectorBlobFromValue(row.vector_blob);
				} catch (error) {
					complete = false;
					current = false;
					errors.push(`${key}: ${errorMessage(error)}`);
					continue;
				}
				if (actual === null) {
					complete = false;
					current = false;
					errors.push(`${key}: missing vector_blob`);
					continue;
				}
				if (actual.byteLength !== expected.byteLength || actual.byteLength % 4 !== 0) {
					complete = false;
					current = false;
					errors.push(
						`${key}: dimension mismatch (expected ${expected.byteLength} bytes, received ${actual.byteLength})`,
					);
					continue;
				}

				const lanes = decodeVectorBlob(actual);
				if (lanes.some((lane) => !Number.isFinite(lane))) {
					complete = false;
					current = false;
					errors.push(`${key}: malformed vector_blob lane`);
					continue;
				}
				if (!bytesEqual(actual, expected)) {
					current = false;
					errors.push(`${key}: stale derived vector`);
				}
			}
		}
	} catch (error) {
		complete = false;
		current = false;
		errors.push(errorMessage(error));
	} finally {
		if (db) closeQuietly(db);
	}
	return {
		artifactPath,
		rows: rows.length,
		complete,
		current,
		verified: complete && current && errors.length === 0,
		errors,
	};
}

function planExpansion(snapshot: ArtifactSnapshot): ExpansionPlan {
	const updates: ExpansionPlan["updates"] = [];
	for (const row of snapshot.rows) {
		const expected = encodeVectorBlob(parseVectorJson(row.vector));
		const current = snapshot.hasVectorBlob ? vectorBlobFromValue(row.vector_blob) : null;
		if (current !== null && bytesEqual(current, expected)) continue;
		updates.push({ key: rowKey(row), blob: expected });
	}
	return { schemaAdded: !snapshot.hasVectorBlob, updates };
}

function applyExpansion(db: DatabaseSync, plan: ExpansionPlan): void {
	if (plan.schemaAdded) db.exec("ALTER TABLE index_rows ADD COLUMN vector_blob BLOB");
	const update = db.prepare(
		`UPDATE index_rows SET vector_blob = ?
		 WHERE file_path = ? AND label = ? AND model IS ?`,
	);
	for (const { key, blob } of plan.updates) update.run(blob, ...key);
}

/**
 * Expand one explicitly selected derivative or approved own artifact.
 *
 * The original JSON, metadata, and import markers are never updated. A
 * read-only snapshot is computed before the write lock; the final
 * BEGIN IMMEDIATE transaction re-reads the complete schema and rows and
 * retries if anything changed. An empty plan still takes the write lock and
 * revalidates the fingerprint before reporting a no-op, so a writer that
 * committed during planning is retried rather than silently accepted.
 * Thus ALTER TABLE and all vector_blob updates commit together, while a
 * pre-write concurrent commit is not overwritten.
 * The caller remains responsible for derivative/approval and ownership gates.
 */
export function expandIndexSqliteArtifact(
	artifactPath: string,
	options: ExpandIndexSqliteOptions = {},
): ExpandIndexSqliteResult {
	if (!fs.existsSync(artifactPath)) throw new Error(`SQLite artifact does not exist: ${artifactPath}`);
	const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
	let retries = 0;
	let beforeWriteCalled = false;

	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const snapshot = readSnapshotFromPath(artifactPath, busyTimeoutMs);
		const plan = planExpansion(snapshot);
		if (!beforeWriteCalled) {
			beforeWriteCalled = true;
			options.beforeWrite?.();
		}

		const db = new DatabaseSync(artifactPath);
		let transaction = false;
		try {
			db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			db.exec("BEGIN IMMEDIATE");
			transaction = true;
			const fresh = readSnapshot(db);
			if (fresh.fingerprint !== snapshot.fingerprint) {
				db.exec("ROLLBACK");
				transaction = false;
				retries++;
				continue;
			}
			if (!plan.schemaAdded && plan.updates.length === 0) {
				// A no-op is only valid under the write lock after the fingerprint
				// re-check: a concurrent JSON-only commit must force a retry
				// instead of returning an already-current verdict.
				db.exec("ROLLBACK");
				transaction = false;
				return { artifactPath, expanded: false, schemaAdded: false, updatedRows: 0, retries };
			}
			applyExpansion(db, plan);
			db.exec("COMMIT");
			transaction = false;
			return {
				artifactPath,
				expanded: true,
				schemaAdded: plan.schemaAdded,
				updatedRows: plan.updates.length,
				retries,
			};
		} catch (error) {
			if (transaction) rollbackQuietly(db);
			if (isBusyError(error) && attempt + 1 < MAX_ATTEMPTS) {
				retries++;
				continue;
			}
			throw error;
		} finally {
			closeQuietly(db);
		}
	}
	throw new Error(`SQLite expansion did not stabilize after ${MAX_ATTEMPTS} attempts`);
}

/**
 * Restore the JSON-only #181 schema on an explicitly selected derivative.
 * Original JSON values, metadata, markers, and rowids are retained; the live
 * source is never opened by this operation unless the caller explicitly passes
 * it, so migration callers must continue to enforce derivative disjointness.
 */
export function rollbackIndexSqliteArtifact(
	artifactPath: string,
	options: RollbackIndexSqliteOptions = {},
): RollbackIndexSqliteResult {
	if (!fs.existsSync(artifactPath)) throw new Error(`SQLite artifact does not exist: ${artifactPath}`);
	const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
	let retries = 0;

	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const snapshot = readSnapshotFromPath(artifactPath, busyTimeoutMs);
		const db = new DatabaseSync(artifactPath);
		let transaction = false;
		try {
			db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			db.exec("BEGIN IMMEDIATE");
			transaction = true;
			const fresh = readSnapshot(db);
			if (fresh.fingerprint !== snapshot.fingerprint) {
				db.exec("ROLLBACK");
				transaction = false;
				retries++;
				continue;
			}
			if (!fresh.hasVectorBlob) {
				db.exec("ROLLBACK");
				transaction = false;
				return { artifactPath, rolledBack: false, retries };
			}
			db.exec("ALTER TABLE index_rows DROP COLUMN vector_blob");
			db.exec("COMMIT");
			transaction = false;
			return { artifactPath, rolledBack: true, retries };
		} catch (error) {
			if (transaction) rollbackQuietly(db);
			if (isBusyError(error) && attempt + 1 < MAX_ATTEMPTS) {
				retries++;
				continue;
			}
			throw error;
		} finally {
			closeQuietly(db);
		}
	}
	throw new Error(`SQLite rollback did not stabilize after ${MAX_ATTEMPTS} attempts`);
}
