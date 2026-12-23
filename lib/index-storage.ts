import * as fs from "node:fs";
import { indexRoundFileFromPath } from "./index-io.ts";

export interface IndexEntryMetadata {
	filePath: string;
	model?: string;
}

export interface IndexEntry extends IndexEntryMetadata {
	vector: number[];
	model?: string;
	/** Optional 4th CSV column: embedding-input hash stamp (see lib/index-io.ts). */
	embeddingInputHash?: string;
}

export function countUniqueIndexedRounds(index: readonly { filePath: string }[]): number {
	return new Set(index.map((e) => indexRoundFileFromPath(e.filePath))).size;
}

/**
 * The startup status line. PR-174 F2: it takes the ROUND COUNT, not the
 * index — the caller sources the count from the aggregate query surface
 * (`countIndexedRoundsSqlite`) instead of materializing the merged index.
 */
export function buildSessionStartStatus(roundCount: number): string {
	return `🧠 semblr loaded — ${roundCount} rounds indexed`;
}

export type IndexStorageFs = Pick<
	typeof fs,
	| "appendFileSync"
	| "closeSync"
	| "existsSync"
	| "mkdirSync"
	| "openSync"
	| "readSync"
	| "renameSync"
	| "statSync"
	| "unlinkSync"
	| "writeFileSync"
>;

export interface AcquireIndexLockDeps {
	fsImpl?: IndexStorageFs;
	lockRetries?: number;
	lockBackoffMs?: number;
	now?: () => number;
	staleLockMs?: number;
	wait?: (ms: number) => void;
}

export interface IndexLockHandle {
	/** Path of the acquired lockfile (`<targetPath>.lock`). */
	lockPath: string;
	/** Close the lockfile fd and unlink the lockfile (best-effort). */
	release: () => void;
}

/**
 * Acquire `<targetPath>.lock` using the shared index-writer protocol: exclusive
 * (wx) create, retry with exponential backoff, stale-lock takeover (default 10s).
 * Writers of the shared CSV-era artifacts — the tool-call index appends and the
 * foreign backlog state file — must go through this so they serialize on the
 * same lockfile. The embedding index itself moved to SQLite artifacts
 * (issue #158), whose transactions replaced this protocol for row writes.
 *
 * Returns null when the lock cannot be acquired after all retries; the caller
 * decides the failure policy: a locked append falls back to an unsynchronized
 * single-line append.
 */
export function acquireIndexLock(targetPath: string, deps: AcquireIndexLockDeps = {}): IndexLockHandle | null {
	const fsImpl = deps.fsImpl ?? fs;
	const lockRetries = deps.lockRetries ?? 15;
	const lockBackoffMs = deps.lockBackoffMs ?? 50;
	const now = deps.now ?? Date.now;
	const staleLockMs = deps.staleLockMs ?? 10_000;
	const wait = deps.wait ?? ((ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
	const lockPath = `${targetPath}.lock`;

	const handle = (fd: number): IndexLockHandle => ({
		lockPath,
		release: () => {
			fsImpl.closeSync(fd);
			try {
				fsImpl.unlinkSync(lockPath);
			} catch {}
		},
	});

	for (let attempt = 0; attempt < lockRetries; attempt++) {
		try {
			return handle(fsImpl.openSync(lockPath, "wx"));
		} catch {
			try {
				const stat = fsImpl.statSync(lockPath);
				if (now() - stat.mtimeMs > staleLockMs) {
					fsImpl.unlinkSync(lockPath);
					return handle(fsImpl.openSync(lockPath, "wx"));
				}
			} catch {
				/* lock disappeared or unreadable — retry below */
			}

			if (attempt < lockRetries - 1) {
				wait(lockBackoffMs * 2 ** attempt);
			}
		}
	}
	return null;
}
