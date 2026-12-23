import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	discoverIndexArtifacts,
	isSqliteArtifactFilename,
	metadataFromRow,
	ownSqliteArtifactPath,
	resolveIndexArtifacts,
} from "./index-sqlite.ts";

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "index-sqlite-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Create a file with the given name in the rounds directory. */
function touch(filename: string, content = "x"): string {
	const filePath = path.join(tempDir, filename);
	fs.writeFileSync(filePath, content);
	return filePath;
}

describe("metadataFromRow", () => {
	it("maps legacy model-less rows consistently (PR-174 R10.F1 / issue #62)", () => {
		expect(metadataFromRow({ file_path: "empty.json:prompt", model: "" })).toEqual({
			filePath: "empty.json:prompt",
		});
		expect(metadataFromRow({ file_path: "null.json:prompt", model: null })).toEqual({
			filePath: "null.json:prompt",
		});
		expect(metadataFromRow({ file_path: "other.json:prompt", model: 42 })).toEqual({
			filePath: "other.json:prompt",
		});
		expect(metadataFromRow({ file_path: "current.json:prompt", model: "current" })).toEqual({
			filePath: "current.json:prompt",
			model: "current",
		});
	});
});

describe("isSqliteArtifactFilename", () => {
	it("accepts per-host SQLite artifact filenames", () => {
		expect(isSqliteArtifactFilename("index.cowork.sqlite")).toBe(true);
		expect(isSqliteArtifactFilename("index.my-host.name.sqlite")).toBe(true);
	});

	it("excludes SQLite sidecars, sibling artifacts, backups, locks, and temps", () => {
		expect(isSqliteArtifactFilename("index.cowork.sqlite-wal")).toBe(false);
		expect(isSqliteArtifactFilename("index.cowork.sqlite-shm")).toBe(false);
		expect(isSqliteArtifactFilename("index.cowork.sqlite-journal")).toBe(false);
		expect(isSqliteArtifactFilename("index-tools.cowork.fulltext.csv")).toBe(false);
		expect(isSqliteArtifactFilename("index.bm25.cowork.json")).toBe(false);
		// Issue #159: the BM25 keyword store's SQLite artifact is never an
		// embedding-index artifact — discovery must not treat it as a foreign
		// vector shard (it carries a different schema, not index_rows).
		expect(isSqliteArtifactFilename("index.bm25.cowork.sqlite")).toBe(false);
		expect(isSqliteArtifactFilename("index.backlog.json")).toBe(false);
		expect(isSqliteArtifactFilename("index.cowork.sqlite.bak.20260101")).toBe(false);
		expect(isSqliteArtifactFilename("index.cowork.sqlite.lock")).toBe(false);
		expect(isSqliteArtifactFilename("index.cowork.sqlite.tmp.123")).toBe(false);
	});

	it("does not treat the legacy CSV formats as SQLite artifacts", () => {
		expect(isSqliteArtifactFilename("index.csv")).toBe(false);
		expect(isSqliteArtifactFilename("index.cowork")).toBe(false);
	});
});

describe("ownSqliteArtifactPath", () => {
	it("resolves index.<hostId>.sqlite inside the rounds directory (SC-1 element)", () => {
		expect(ownSqliteArtifactPath(tempDir, { hostname: "cowork" })).toBe(path.join(tempDir, "index.cowork.sqlite"));
	});

	it("prefers the configured host id over the machine name", () => {
		expect(ownSqliteArtifactPath(tempDir, { configuredHostId: "configured-host", hostname: "cowork" })).toBe(
			path.join(tempDir, "index.configured-host.sqlite"),
		);
	});

	it("resolves whether or not the artifact exists", () => {
		const resolved = ownSqliteArtifactPath(tempDir, { hostname: "cowork" });
		expect(fs.existsSync(resolved)).toBe(false);
		expect(resolveIndexArtifacts(tempDir, { hostname: "cowork" }).ownPath).toBe(resolved);
	});
});

describe("discoverIndexArtifacts", () => {
	it("returns an empty set for a missing or empty rounds directory", () => {
		expect(discoverIndexArtifacts(path.join(tempDir, "missing"))).toEqual([]);
		expect(discoverIndexArtifacts(tempDir)).toEqual([]);
	});

	it("lists SQLite artifacts and legacy CSV shards together, sorted (migration window)", () => {
		touch("index.b.sqlite");
		touch("index.a.sqlite");
		touch("index.csv");
		touch("index.cowork");
		const names = discoverIndexArtifacts(tempDir).map((artifact) => artifact.name);
		expect(names).toEqual(["index.a.sqlite", "index.b.sqlite", "index.cowork", "index.csv"]);
	});

	it("excludes sibling artifacts, sidecars, backups, locks, and temps", () => {
		touch("index.cowork.sqlite");
		touch("index.cowork.sqlite-wal");
		touch("index.cowork.sqlite-shm");
		// Rollback-journal sidecars (issue #174 F6 + #176 cluster): the
		// extensionless `<name>-journal` name of an extensionless database
		// must also never be discovered as a legacy CSV shard.
		touch("index.cowork.sqlite-journal");
		touch("index.cowork-journal");
		touch("index-tools.cowork.fulltext.csv");
		touch("index.backlog.json");
		touch("index.cowork.sqlite.bak.20260101");
		touch("index.cowork.lock");
		touch("index.cowork.sqlite.tmp.123");
		const names = discoverIndexArtifacts(tempDir).map((artifact) => artifact.name);
		expect(names).toEqual(["index.cowork.sqlite"]);
	});

	it("excludes BM25 keyword artifacts from shard discovery (PR #177 F8, decisions 024/026)", () => {
		// The BM25 keyword-store artifacts — the retired legacy and per-host
		// JSON forms (issue #159 unit-005) and the per-host SQLite form
		// (decision 034) — are excluded from discovery by naming pattern
		// (decision 026: pattern-based, not a one-off name; decision 024:
		// never classified as legacy CSV shards, in any format). Leftover
		// JSON files stay on disk (D-034 D-b); discovery must not list them
		// as shards — the exclusion covers every host-id and format variant,
		// not just the literal legacy name.
		touch("index.cowork.sqlite");
		touch("index.other.sqlite");
		touch("index.csv");
		touch("index.bm25.json");
		touch("index.bm25.cowork.json");
		touch("index.bm25.some-other-host.json");
		touch("index.bm25.cowork.sqlite");
		const pairs = discoverIndexArtifacts(tempDir).map((artifact) => [artifact.name, artifact.ownership]);
		expect(pairs).toEqual([
			["index.cowork.sqlite", "foreign"],
			["index.csv", "legacy"],
			["index.other.sqlite", "foreign"],
		]);
	});
});

describe("resolveIndexArtifacts", () => {
	// claim: sqlite-embedding-index-SC-1/1/own-artifact-resolution
	// claim text: the host resolves its embedding-index artifact to index.<hostId>.sqlite inside the rounds directory
	// scenario: a rounds directory and a host id — resolution yields index.<hostId>.sqlite in the rounds directory
	it("resolves the own artifact to index.<hostId>.sqlite in the rounds directory", () => {
		const resolved = resolveIndexArtifacts(tempDir, { hostname: "cowork" });
		expect(resolved.ownPath).toBe(path.join(tempDir, "index.cowork.sqlite"));
	});

	// claim: sqlite-embedding-index-EXT-3/E2a/foreign-artifacts-classified-foreign-and-never-opened-read-write
	// claim text: foreign SQLite artifacts are discovered, classified foreign, and never opened read-write (read-only, D-025)
	it("classifies foreign SQLite artifacts as foreign and own artifact as own", () => {
		touch("index.cowork.sqlite", "own rows");
		touch("index.other.sqlite", "foreign rows");
		const resolved = resolveIndexArtifacts(tempDir, { hostname: "cowork" });
		const byName = new Map(resolved.artifacts.map((artifact) => [artifact.name, artifact]));
		expect(byName.get("index.cowork.sqlite")?.ownership).toBe("own");
		expect(byName.get("index.other.sqlite")?.ownership).toBe("foreign");
		// The module never opens a database: foreign artifacts are only ever
		// reported, and this module exposes no open/attach/write surface.
	});

	it("lists foreign and legacy artifacts beside the own artifact, merged-read order", () => {
		touch("index.a.sqlite");
		touch("index.cowork.sqlite", "own rows");
		touch("index.csv");
		const resolved = resolveIndexArtifacts(tempDir, { hostname: "cowork" });
		expect(resolved.artifacts.map((artifact) => artifact.name)).toEqual([
			"index.a.sqlite",
			"index.cowork.sqlite",
			"index.csv",
		]);
		expect(resolved.artifacts.map((artifact) => artifact.ownership)).toEqual(["foreign", "own", "legacy"]);
	});

	it("omits the own artifact from the discovered set when it does not exist yet", () => {
		touch("index.other.sqlite");
		const resolved = resolveIndexArtifacts(tempDir, { hostname: "cowork" });
		expect(resolved.ownPath).toBe(path.join(tempDir, "index.cowork.sqlite"));
		expect(resolved.artifacts.map((artifact) => artifact.name)).toEqual(["index.other.sqlite"]);
		expect(resolved.artifacts.every((artifact) => artifact.ownership === "foreign")).toBe(true);
	});

	it("flags every discovered SQLite artifact foreign when the own one is absent", () => {
		touch("index.other.sqlite");
		touch("index.third.sqlite");
		const resolved = resolveIndexArtifacts(tempDir, { hostname: "cowork" });
		expect(resolved.artifacts.map((artifact) => [artifact.name, artifact.ownership])).toEqual([
			["index.other.sqlite", "foreign"],
			["index.third.sqlite", "foreign"],
		]);
	});

	it("treats a missing rounds directory as an empty artifact set", () => {
		const resolved = resolveIndexArtifacts(path.join(tempDir, "missing"), { hostname: "cowork" });
		expect(resolved.ownPath).toBe(path.join(tempDir, "missing", "index.cowork.sqlite"));
		expect(resolved.artifacts).toEqual([]);
	});
});
