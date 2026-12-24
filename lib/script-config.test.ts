import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readForeignBacklog, recordForeignBacklog } from "./foreign-backlog.ts";
import { encodeVectorIndexLine } from "./index-io.ts";
import { ensureOwnIndexArtifact } from "./index-sqlite-adopt.ts";
import { appendIndexRowsToSqlite, appendIndexRowToSqlite, readIndexSqliteRows } from "./index-sqlite-write.ts";
import { reportForeignArtifacts, resolveScriptIndexContext } from "./script-config.ts";
import { loadSemblrConfig, type SemblrConfig } from "./semblr-config.ts";

describe("resolveScriptIndexContext", () => {
	let root = "";
	let roundsDir = "";
	let config: SemblrConfig;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-script-index-"));
		roundsDir = path.join(root, "rounds");
		fs.mkdirSync(roundsDir, { recursive: true });
		config = {
			...loadSemblrConfig({ cwd: root, agentDir: path.join(root, "agent"), env: {} }),
			roundsDir,
		};
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("resolves the shard root from the rounds dir by default", () => {
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });
		expect(index.shardRoot).toBe(roundsDir);
		expect(index.ownArtifactPath).toBe(path.join(roundsDir, "index.host-a.sqlite"));
		expect(index.indexPath).toBe(path.join(roundsDir, "index.csv"));
	});

	it("names the own shard after the configured host id when no override is given", () => {
		const index = resolveScriptIndexContext({ ...config, hostId: "workstation-1" }, roundsDir);
		expect(index.ownArtifactPath).toBe(path.join(roundsDir, "index.workstation-1.sqlite"));
	});

	it("honors a custom rounds dir (issue #149 ext 4.a)", () => {
		const otherDir = path.join(root, "other-rounds");
		fs.mkdirSync(otherDir, { recursive: true });
		const index = resolveScriptIndexContext(config, otherDir, { hostname: "host-a" });
		expect(index.shardRoot).toBe(otherDir);
		expect(index.ownArtifactPath).toBe(path.join(otherDir, "index.host-a.sqlite"));
	});

	// claim: pr174-r7-R7.F2/artifact-root-derives-from-rounds-dir-only
	// claim text: script artifact roots derive from the resolved rounds dir with no script-level index-path override
	// scenario: a script resolves its embedding-index artifact context — the artifact root is the rounds dir and no override parameter exists
	it("derives the artifact root from the rounds dir without an index path override", () => {
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });
		expect(index.shardRoot).toBe(roundsDir);
		expect(index.ownArtifactPath).toBe(path.join(roundsDir, "index.host-a.sqlite"));
		expect(index.indexPath).toBe(path.join(roundsDir, "index.csv"));
	});

	it("reads the merged view across every host's SQLite artifact (issue #158 unit-018)", () => {
		appendIndexRowsToSqlite(roundsDir, [{ filePath: "a.json:prompt", vector: [1], model: "m1" }], {
			hostname: "host-a",
		});
		appendIndexRowsToSqlite(roundsDir, [{ filePath: "b.json:prompt", vector: [2], model: "m1" }], {
			hostname: "host-b",
		});
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });

		// Sorted artifact order: host-a before host-b.
		expect(index.readMergedEntries().map((entry) => entry.filePath)).toEqual(["a.json:prompt", "b.json:prompt"]);
		expect(index.ownArtifactPath).toBe(path.join(roundsDir, "index.host-a.sqlite"));
	});

	it("appends rows to the host's own SQLite artifact only (issue #158 unit-018)", () => {
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: "b.json:prompt", vector: [2], model: "m1" },
			{ hostname: "host-b" },
		);
		const foreignPath = path.join(roundsDir, "index.host-b.sqlite");
		const foreignBefore = fs.readFileSync(foreignPath);
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });

		index.appendRow("new.json:prompt", [1], "test-model");

		expect(fs.readFileSync(foreignPath)).toEqual(foreignBefore);
		expect(readIndexSqliteRows(index.ownArtifactPath)).toEqual([
			{ filePath: "new.json:prompt", vector: [1], model: "test-model" },
		]);
		// Merged view spans both artifacts, own first in sorted order.
		expect(index.readMergedEntries().map((entry) => entry.filePath)).toEqual(["new.json:prompt", "b.json:prompt"]);
	});

	it("sees converted legacy rows after adoption and appends into the own artifact (issue #158 unit-018)", () => {
		fs.writeFileSync(path.join(roundsDir, "index.csv"), `${encodeVectorIndexLine([1], "legacy.json:prompt")}\n`);
		// The first write's adoption converts the legacy CSV into the own
		// artifact (A-2); the context's merged read then sees every row.
		ensureOwnIndexArtifact(roundsDir, { hostname: "host-a" });
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });

		index.appendRow("new.json:prompt", [2], "test-model");

		expect(fs.existsSync(path.join(roundsDir, "index.csv"))).toBe(false);
		expect(
			index
				.readMergedEntries()
				.map((entry) => entry.filePath)
				.sort(),
		).toEqual(["legacy.json:prompt", "new.json:prompt"]);
	});

	it("migrates the own artifact's stale-file prefix under lock (issue #158 unit-018)", () => {
		appendIndexRowsToSqlite(
			roundsDir,
			[
				{ filePath: "stale111.json:prompt", vector: [1], model: "m1" },
				{ filePath: "other.json:prompt", vector: [2], model: "m1" },
			],
			{ hostname: "host-a" },
		);
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });

		index.migrateOwnRows("stale111.json", "fresh222.json");

		expect(
			index
				.readMergedEntries()
				.map((entry) => entry.filePath)
				.sort(),
		).toEqual(["fresh222.json:prompt", "other.json:prompt"]);
	});

	it("reports foreign SQLite artifacts that still reference a round file (issue #158 unit-018)", () => {
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: "old.json:prompt", vector: [2], model: "m1" },
			{ hostname: "host-b" },
		);
		const index = resolveScriptIndexContext(config, roundsDir, { hostname: "host-a" });

		expect(index.foreignShardsReferencing("old.json")).toEqual([path.join(roundsDir, "index.host-b.sqlite")]);
		expect(index.foreignShardsReferencing("other.json")).toHaveLength(0);
	});

	// claim: issue-181-EXT-15/E4b/transient-report-preserves-backlog
	// claim text: non-destructive foreign reporting preserves own and unrelated pending entries while refreshing foreign work
	// scenario: migration reports foreign artifacts before its live outcome is known
	it("preserves pending entries during non-destructive foreign reporting", () => {
		recordForeignBacklog(roundsDir, "migrate", [
			{ shard: "index.host-a.sqlite", rows: 1, roundFiles: [] },
			{ shard: "index.host-c.sqlite", rows: 2, roundFiles: [] },
		]);
		recordForeignBacklog(roundsDir, "other-script", [{ shard: "index.host-d.sqlite", rows: 3, roundFiles: [] }]);
		appendIndexRowToSqlite(
			roundsDir,
			{ filePath: "foreign.json:prompt", vector: [1], model: "m" },
			{ hostname: "host-b" },
		);

		reportForeignArtifacts(
			roundsDir,
			"migrate",
			"index.host-a.sqlite",
			"host-a",
			{ log: () => {} },
			{
				preserveBacklog: true,
			},
		);

		expect(readForeignBacklog(roundsDir)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ script: "migrate", shard: "index.host-a.sqlite" }),
				expect.objectContaining({ script: "migrate", shard: "index.host-c.sqlite" }),
				expect.objectContaining({ script: "other-script", shard: "index.host-d.sqlite" }),
				expect.objectContaining({ script: "migrate", shard: "index.host-b.sqlite", rows: 1 }),
			]),
		);
	});

	it("retains clear-and-replace reporting for other scripts", () => {
		recordForeignBacklog(roundsDir, "erase", [
			{ shard: "index.host-a.sqlite", rows: 1, roundFiles: [] },
			{ shard: "index.host-c.sqlite", rows: 2, roundFiles: [] },
		]);
		recordForeignBacklog(roundsDir, "other-script", [{ shard: "index.host-d.sqlite", rows: 3, roundFiles: [] }]);

		reportForeignArtifacts(roundsDir, "erase", "index.host-a.sqlite", "host-a", { log: () => {} });

		expect(readForeignBacklog(roundsDir)).toEqual([
			expect.objectContaining({ script: "other-script", shard: "index.host-d.sqlite" }),
		]);
	});
});
