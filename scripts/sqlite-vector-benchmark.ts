import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { indexRoundFileFromPath } from "../lib/index-io.ts";

export const SQLITE_BACKUP_FILENAME = "backup.sqlite";

const SOURCE_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

export type SourceHashSnapshot = Record<string, string | null>;

export interface VerifiedBackupEvidence {
	source: string;
	outputDirectory: string;
	backup: string;
	writeTargets: string[];
	sourceHashes: {
		beforeOpen: SourceHashSnapshot;
		afterClose: SourceHashSnapshot;
	};
	integrityCheck: string;
	rowCount: number;
	roundCount: number;
}

export interface CreateVerifiedBackupOptions {
	/** Test seam for proving that a source change is detected before success is returned. */
	beforeBackup?: (sourcePath: string) => void;
}

function isPathWithin(parent: string, candidate: string): boolean {
	const relative = path.relative(parent, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function validatePaths(source: string, outputDirectory: string): void {
	if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
		throw new Error(`Source SQLite artifact does not exist or is not a file: ${source}`);
	}
	if (fs.existsSync(outputDirectory)) {
		throw new Error(`Destination already exists; refusing to reuse it: ${outputDirectory}`);
	}

	// Derivatives must have their own directory, not share the source artifact's
	// directory or contain the source artifact.
	if (isPathWithin(outputDirectory, source) || isPathWithin(path.dirname(source), outputDirectory)) {
		throw new Error(`Unsafe source/destination overlap: ${source} and ${outputDirectory}`);
	}
}

/** Hash the DB and every possible SQLite sidecar, retaining missing files as null. */
export function hashSourceFiles(sourcePath: string): SourceHashSnapshot {
	const snapshot: SourceHashSnapshot = {};
	for (const suffix of SOURCE_FILE_SUFFIXES) {
		const filePath = `${sourcePath}${suffix}`;
		snapshot[filePath] = fs.existsSync(filePath)
			? crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")
			: null;
	}
	return snapshot;
}

function sourceHashesEqual(before: SourceHashSnapshot, after: SourceHashSnapshot): boolean {
	const beforeKeys = Object.keys(before);
	const afterKeys = Object.keys(after);
	return beforeKeys.length === afterKeys.length && beforeKeys.every((key) => before[key] === after[key]);
}

function inspectBackup(db: DatabaseSync): Pick<VerifiedBackupEvidence, "integrityCheck" | "rowCount" | "roundCount"> {
	const integrityRows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
	const integrityCheck = integrityRows.map((row) => String(row.integrity_check)).join("; ");
	if (integrityRows.length !== 1 || integrityRows[0].integrity_check !== "ok") {
		throw new Error(`Backup integrity_check failed: ${integrityCheck || "no result"}`);
	}

	const countRow = db.prepare("SELECT COUNT(*) AS count FROM index_rows").get() as { count: number | bigint };
	const pathRows = db.prepare("SELECT file_path FROM index_rows").all() as Array<{ file_path: unknown }>;
	const roundCount = new Set(pathRows.map((row) => indexRoundFileFromPath(String(row.file_path)))).size;
	return {
		integrityCheck,
		rowCount: Number(countRow.count),
		roundCount,
	};
}

/**
 * Create one consistent derivative through SQLite's backup API. The source is
 * opened read-only and all source/sidecar hashes are compared after the final
 * source connection closes; any change makes the evidence inconclusive.
 */
export async function createVerifiedBackup(
	sourcePath: string,
	outputDirectory: string,
	options: CreateVerifiedBackupOptions = {},
): Promise<VerifiedBackupEvidence> {
	const source = path.resolve(sourcePath);
	const output = path.resolve(outputDirectory);
	validatePaths(source, output);

	const beforeOpen = hashSourceFiles(source);
	fs.mkdirSync(output, { recursive: true });
	const backupPath = path.join(output, SQLITE_BACKUP_FILENAME);
	if (fs.existsSync(backupPath)) {
		throw new Error(`Backup destination already exists: ${backupPath}`);
	}

	let sourceDb: DatabaseSync | undefined;
	let operationError: unknown;
	let inspection: Pick<VerifiedBackupEvidence, "integrityCheck" | "rowCount" | "roundCount"> | undefined;
	try {
		sourceDb = new DatabaseSync(source, { readOnly: true });
		options.beforeBackup?.(source);
		await backup(sourceDb, backupPath);

		const copyDb = new DatabaseSync(backupPath, { readOnly: true });
		try {
			inspection = inspectBackup(copyDb);
		} finally {
			copyDb.close();
		}
	} catch (error) {
		operationError = error;
	} finally {
		if (sourceDb !== undefined) {
			try {
				sourceDb.close();
			} catch (error) {
				operationError ??= error;
			}
		}
	}

	const afterClose = hashSourceFiles(source);
	if (!sourceHashesEqual(beforeOpen, afterClose)) {
		throw new Error(`Source hash changed during backup; source evidence is inconclusive: ${source}`);
	}
	if (operationError !== undefined) throw operationError;
	if (inspection === undefined) throw new Error("Backup did not produce verification evidence");

	return {
		source,
		outputDirectory: output,
		backup: backupPath,
		writeTargets: [output, backupPath],
		sourceHashes: { beforeOpen, afterClose },
		...inspection,
	};
}

function parseArgs(args: readonly string[]): { source: string; output: string } {
	let source: string | undefined;
	let output: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg !== "--source" && arg !== "--output" && arg !== "--out") {
			throw new Error(`Unknown argument: ${arg}`);
		}
		const value = args[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`Missing value for ${arg}`);
		}
		if (arg === "--source") source = value;
		else output = value;
		index += 1;
	}
	if (source === undefined || output === undefined) {
		throw new Error("Usage: sqlite-vector-benchmark.ts --source <artifact> --output <fresh-directory>");
	}
	return { source, output };
}

export interface RunSqliteVectorBenchmarkOptions {
	args?: string[];
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error">;
}

export async function runSqliteVectorBenchmark(options: RunSqliteVectorBenchmarkOptions = {}): Promise<number> {
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	try {
		const { source, output } = parseArgs(options.args ?? process.argv.slice(2));
		const evidence = await createVerifiedBackup(source, output);
		out.log(JSON.stringify(evidence, null, 2));
		return 0;
	} catch (error) {
		err.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main(): Promise<void> {
	const exitCode = await runSqliteVectorBenchmark();
	if (exitCode !== 0) process.exitCode = exitCode;
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exitCode = 1;
	});
}
