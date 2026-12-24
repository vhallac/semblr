import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface CopySqliteArtifactOptions {
	/** Filesystem seam used by snapshot callers and tests. */
	fsImpl?: typeof fs;
	/** Deterministic interleaving seam for the source-change regression test. */
	beforeCopy?: () => void;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sqlString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function derivativeFiles(derivativePath: string): string[] {
	return ["", "-wal", "-shm", "-journal"].map((suffix) => `${derivativePath}${suffix}`);
}

/**
 * Hash the source data files, not the shared-memory file: opening a WAL
 * database read-only may update SHM without changing any committed row.
 */
function sourceFingerprint(sourcePath: string, fsImpl: typeof fs): string {
	return ["", "-wal", "-journal"]
		.map((suffix) => {
			const filePath = `${sourcePath}${suffix}`;
			if (!fsImpl.existsSync(filePath)) return `${suffix}:missing`;
			const digest = createHash("sha256").update(fsImpl.readFileSync(filePath)).digest("hex");
			return `${suffix}:${digest}`;
		})
		.join("|");
}

function closeQuietly(db: DatabaseSync | undefined): void {
	if (!db) return;
	try {
		db.close();
	} catch {
		// Preserve the original copy error if closing also fails.
	}
}

function removeDerivativeFiles(derivativePath: string, fsImpl: typeof fs): string[] {
	const errors: string[] = [];
	for (const filePath of derivativeFiles(derivativePath)) {
		try {
			fsImpl.rmSync(filePath, { force: true });
		} catch (error) {
			errors.push(`${filePath}: ${errorMessage(error)}`);
		}
	}
	return errors;
}

/**
 * Create a consistent, standalone derivative of a SQLite artifact.
 *
 * SQLite's `VACUUM INTO` reads a transactionally consistent snapshot, including
 * committed WAL content, and writes only the derivative. The source is opened
 * read-only with no busy wait. Main/WAL/journal fingerprints are revalidated
 * after the copy so a concurrent commit aborts the attempt instead of returning
 * a derivative from an ambiguous source state. Any partial derivative and its
 * sidecars are removed on failure; the source is never opened read-write.
 */
export function copySqliteArtifact(
	sourcePath: string,
	derivativePath: string,
	options: CopySqliteArtifactOptions = {},
): void {
	const fsImpl = options.fsImpl ?? fs;
	if (derivativeFiles(derivativePath).some((filePath) => fsImpl.existsSync(filePath))) {
		throw new Error(`SQLite derivative target already exists: ${derivativePath}; request a fresh derivative`);
	}

	let db: DatabaseSync | undefined;
	let copyStarted = false;
	try {
		if (!fsImpl.existsSync(sourcePath)) throw new Error(`SQLite source does not exist: ${sourcePath}`);
		const before = sourceFingerprint(sourcePath, fsImpl);
		db = new DatabaseSync(sourcePath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 0");
		options.beforeCopy?.();
		copyStarted = true;
		db.exec(`VACUUM INTO ${sqlString(derivativePath)}`);
		db.close();
		db = undefined;
		if (before !== sourceFingerprint(sourcePath, fsImpl)) throw new Error("source changed during copy");
	} catch (error) {
		closeQuietly(db);
		const cleanupErrors = copyStarted ? removeDerivativeFiles(derivativePath, fsImpl) : [];
		const cleanup = cleanupErrors.length > 0 ? `; derivative cleanup failed: ${cleanupErrors.join("; ")}` : "";
		throw new Error(
			`SQLite derivative copy aborted for ${sourcePath}; request a fresh derivative: ${errorMessage(error)}${cleanup}`,
			{ cause: error },
		);
	}
}
