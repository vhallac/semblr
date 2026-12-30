import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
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

const DERIVATIVE_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const PROTECTED_ARTIFACT_SUFFIXES = [...DERIVATIVE_FILE_SUFFIXES, ".lock"];

function derivativeFiles(derivativePath: string): string[] {
	return DERIVATIVE_FILE_SUFFIXES.map((suffix) => `${derivativePath}${suffix}`);
}

function isTempArtifactAlias(filePath: string, artifactPath: string): boolean {
	const resolvedFile = path.resolve(filePath);
	const tempPrefix = `${path.resolve(artifactPath)}.tmp.`;
	if (!resolvedFile.startsWith(tempPrefix)) return false;
	const remainder = resolvedFile.slice(tempPrefix.length);
	return remainder.length > 0 && !remainder.includes(path.sep);
}

/**
 * Canonicalize a path against its nearest existing ancestor so symlinked
 * parent directories compare by their real location, not lexically. Missing
 * segments are re-appended unresolved; a fully missing chain falls back to
 * the lexical resolution.
 */
function canonicalPath(filePath: string): string {
	let current = path.resolve(filePath);
	const missing: string[] = [];
	for (;;) {
		if (fs.existsSync(current)) {
			const real = fs.realpathSync(current);
			return missing.length === 0 ? real : path.join(real, ...missing);
		}
		const parent = path.dirname(current);
		if (parent === current) return path.resolve(filePath);
		missing.unshift(path.basename(current));
		current = parent;
	}
}

/** Reject derivative files that alias any protected SQLite artifact file. */
export function assertSqliteDerivativeDisjoint(derivativePath: string, artifactPaths: readonly string[]): void {
	const targets = derivativeFiles(derivativePath).map(canonicalPath);
	for (const artifactPath of artifactPaths) {
		const protectedFiles = PROTECTED_ARTIFACT_SUFFIXES.map((suffix) => canonicalPath(`${artifactPath}${suffix}`));
		// The temp-alias comparison must use the same canonical root as the
		// derivative targets, or a symlinked source path lexically diverges from
		// the real directory and the alias check silently passes.
		const canonicalArtifact = canonicalPath(artifactPath);
		for (const target of targets) {
			if (
				protectedFiles.some((protectedPath) => target === protectedPath) ||
				isTempArtifactAlias(target, canonicalArtifact)
			) {
				throw new Error(
					`SQLite derivative aliases protected artifact ${artifactPath} at ${target}; request a fresh derivative`,
				);
			}
		}
	}
}

const FINGERPRINT_CHUNK_BYTES = 8 * 1024 * 1024;

function fileDigest(filePath: string, fsImpl: typeof fs): string {
	const fd = fsImpl.openSync(filePath, "r");
	try {
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(FINGERPRINT_CHUNK_BYTES);
		for (;;) {
			const bytesRead = fsImpl.readSync(fd, chunk, 0, chunk.length, null);
			if (bytesRead <= 0) break;
			hash.update(chunk.subarray(0, bytesRead));
		}
		return hash.digest("hex");
	} finally {
		fsImpl.closeSync(fd);
	}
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
			return `${suffix}:${fileDigest(filePath, fsImpl)}`;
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
	assertSqliteDerivativeDisjoint(derivativePath, [sourcePath]);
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
