import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { LEGACY_INDEX_FILENAME } from "../lib/index-shards.ts";
import { discoverIndexArtifacts, isSqliteArtifactFilename } from "../lib/index-sqlite.ts";
import { copySqliteArtifact } from "../lib/index-sqlite-copy.ts";
import { resolveScriptConfig, type ScriptConfigOptions } from "../lib/script-config.ts";
import { createDefaultStatsState } from "../lib/stats.ts";

function parseArgValue(args: readonly string[], name: string): string | null {
	const index = args.indexOf(name);
	return index >= 0 ? (args[index + 1] ?? null) : null;
}

function expandHome(value: string, homedir: () => string): string {
	return value.replace(/^~(?=$|\/)/, homedir());
}

function timestampForPath(now: Date): string {
	return now.toISOString().replace(/[:.]/g, "-");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isSqliteArtifactOrSidecar(filename: string): boolean {
	return (
		isSqliteArtifactFilename(filename) ||
		/^index\..+\.sqlite(?:-(?:wal|shm|journal)|\.lock|\.tmp\..+)$/.test(filename)
	);
}

export interface RunSnapshotOptions extends ScriptConfigOptions {
	args?: string[];
	outDir?: string;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
	fsImpl?: typeof fs;
	homedir?: () => string;
	now?: Date;
}

export async function runSnapshot(options: RunSnapshotOptions = {}): Promise<number> {
	const args = options.args ?? process.argv.slice(2);
	const config = resolveScriptConfig(options);
	const fsImpl = options.fsImpl ?? fs;
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const homedir = options.homedir ?? os.homedir;
	const now = options.now ?? new Date();

	const roundsDir = config.roundsDir;
	const indexPath = path.join(roundsDir, LEGACY_INDEX_FILENAME);
	const semblrDir = path.dirname(roundsDir);
	const statsPath = path.join(semblrDir, "chain-read-stats.json");
	const sessionsDir = path.join(config.agentDir, "sessions");
	const requestedOutDir = options.outDir ?? parseArgValue(args, "--out");
	const snapshotDir = requestedOutDir
		? path.resolve(expandHome(requestedOutDir, homedir))
		: path.join(semblrDir, "snapshots", `corpus-${timestampForPath(now)}`);

	if (!fsImpl.existsSync(roundsDir)) {
		err.error(`Source rounds directory does not exist: ${roundsDir}`);
		return 1;
	}
	if (!fsImpl.statSync(roundsDir).isDirectory()) {
		err.error(`Source rounds path is not a directory: ${roundsDir}`);
		return 1;
	}
	// Issue #149/#158: the index is a set of per-host SQLite artifacts
	// (`index.<hostId>.sqlite`); legacy CSV shards are not part of the read
	// set (A-2). The snapshot copies the whole rounds dir (artifacts included).
	// The existence check recognizes SQLite artifacts, not only legacy CSV.
	const artifacts = discoverIndexArtifacts(roundsDir, fsImpl).filter(
		// The existence check recognizes SQLite artifacts, not legacy CSV shards
		// (issue #158 unit-017; A-2: legacy shards are not part of the read set).
		(artifact) => artifact.ownership !== "legacy",
	);
	if (artifacts.length === 0) {
		err.error(`Source index does not exist: ${indexPath}`);
		return 1;
	}
	if (fsImpl.existsSync(snapshotDir)) {
		err.error(`Snapshot target already exists: ${snapshotDir}`);
		return 1;
	}

	fsImpl.mkdirSync(path.dirname(snapshotDir), { recursive: true });
	fsImpl.mkdirSync(snapshotDir, { recursive: true });
	const snapshotRoundsDir = path.join(snapshotDir, "rounds");
	const roundsRoot = path.resolve(roundsDir);
	try {
		fsImpl.cpSync(roundsDir, snapshotRoundsDir, {
			recursive: true,
			filter: (source) => {
				const absoluteSource = path.resolve(source);
				return (
					path.dirname(absoluteSource) !== roundsRoot || !isSqliteArtifactOrSidecar(path.basename(absoluteSource))
				);
			},
		});
		for (const artifact of artifacts) {
			copySqliteArtifact(artifact.path, path.join(snapshotRoundsDir, artifact.name), { fsImpl });
		}
	} catch (error) {
		fsImpl.rmSync(snapshotDir, { recursive: true, force: true });
		err.error(`Snapshot aborted; request a fresh derivative: ${errorMessage(error)}`);
		return 1;
	}

	const snapshotStatsPath = path.join(snapshotDir, "chain-read-stats.json");
	if (fsImpl.existsSync(statsPath)) {
		fsImpl.copyFileSync(statsPath, snapshotStatsPath);
	} else {
		fsImpl.writeFileSync(snapshotStatsPath, JSON.stringify(createDefaultStatsState(now.toISOString()), null, 2));
	}

	const snapshotSessionsDir = path.join(snapshotDir, "sessions");
	if (fsImpl.existsSync(sessionsDir)) {
		fsImpl.cpSync(sessionsDir, snapshotSessionsDir, { recursive: true });
	} else {
		fsImpl.mkdirSync(snapshotSessionsDir, { recursive: true });
	}

	out.log(`Snapshot written to ${snapshotDir}`);
	return 0;
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runSnapshot();
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
