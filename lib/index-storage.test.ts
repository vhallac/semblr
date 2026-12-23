import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	acquireIndexLock,
	buildSessionStartStatus,
	countUniqueIndexedRounds,
	type IndexEntry,
} from "./index-storage.ts";

describe("countUniqueIndexedRounds", () => {
	it("counts unique round file paths by stripping suffixes", () => {
		const entries: IndexEntry[] = [
			{ filePath: "rounds/abc.json:prompt", vector: [0.1] },
			{ filePath: "rounds/abc.json:response", vector: [0.2] },
			{ filePath: "rounds/def.json:round", vector: [0.3] },
		];
		expect(countUniqueIndexedRounds(entries)).toBe(2);
	});

	it("returns 0 for empty index", () => {
		expect(countUniqueIndexedRounds([])).toBe(0);
	});

	it("counts entries without suffix correctly", () => {
		const entries: IndexEntry[] = [
			{ filePath: "rounds/abc.json", vector: [0.1] },
			{ filePath: "rounds/def.json", vector: [0.2] },
		];
		expect(countUniqueIndexedRounds(entries)).toBe(2);
	});
});

describe("buildSessionStartStatus", () => {
	// PR-174 F2: the status takes the ROUND COUNT from the aggregate query
	// surface — the startup path no longer materializes the index to count.
	it("builds status message from the round count", () => {
		const status = buildSessionStartStatus(
			countUniqueIndexedRounds([{ filePath: "rounds/abc.json:prompt" }, { filePath: "rounds/abc.json:response" }]),
		);
		expect(status).toBe("🧠 semblr loaded — 1 rounds indexed");
	});
});

describe("acquireIndexLock", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-acquire-index-lock-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("creates the lockfile on acquire and removes it on release", () => {
		const target = path.join(tempDir, "index.csv");
		const lock = acquireIndexLock(target);

		expect(lock).not.toBeNull();
		expect(lock?.lockPath).toBe(`${target}.lock`);
		expect(fs.existsSync(`${target}.lock`)).toBe(true);

		lock?.release();
		expect(fs.existsSync(`${target}.lock`)).toBe(false);
	});

	it("returns null on exhaustion without touching the holder's lockfile", () => {
		const target = path.join(tempDir, "index.csv");
		fs.writeFileSync(`${target}.lock`, "held");

		const lock = acquireIndexLock(target, { lockRetries: 2, lockBackoffMs: 1, wait: () => {} });

		expect(lock).toBeNull();
		// The existing holder's lock must survive our failed acquisition.
		expect(fs.existsSync(`${target}.lock`)).toBe(true);
	});

	it("takes over a stale lockfile", () => {
		const target = path.join(tempDir, "index.csv");
		const staleTime = Date.now() - 20_000;
		fs.writeFileSync(`${target}.lock`, "stale");
		fs.utimesSync(`${target}.lock`, staleTime / 1000, staleTime / 1000);

		const lock = acquireIndexLock(target, { lockRetries: 2, lockBackoffMs: 1, wait: () => {} });

		expect(lock).not.toBeNull();
		expect(fs.existsSync(`${target}.lock`)).toBe(true); // re-created by us
		lock?.release();
		expect(fs.existsSync(`${target}.lock`)).toBe(false);
	});
});
