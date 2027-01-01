import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { atomicWriteFileSync } from "../lib/atomic-write.ts";
import { clearForeignBacklog, describeForeignIndexArtifacts, readForeignBacklog } from "../lib/foreign-backlog.ts";
import { ownSqliteArtifactPath, resolveIndexArtifacts } from "../lib/index-sqlite.ts";
import { assertSqliteDerivativeDisjoint, copySqliteArtifact } from "../lib/index-sqlite-copy.ts";
import {
	type ExpandIndexSqliteResult,
	expandIndexSqliteArtifact,
	framedFingerprint,
	type IndexSqliteBackfillVerification,
	verifyIndexSqliteBackfill,
} from "../lib/index-sqlite-migrate.ts";
import { queryIndexSqlite } from "../lib/index-sqlite-query.ts";
import {
	decodeVectorBlob,
	encodeVectorBlob,
	findVectorBlobColumn,
	isVectorBlobSchema,
	vectorBlobFromValue,
} from "../lib/index-sqlite-vector.ts";
import { readIndexSqliteRows } from "../lib/index-sqlite-write.ts";
import type { IndexEntry } from "../lib/index-storage.ts";
import { reportForeignArtifacts, resolveScriptConfig, type ScriptConfigOptions } from "../lib/script-config.ts";

interface ArtifactRow {
	[key: string]: unknown;
}

interface ArtifactSnapshot {
	fingerprint: string;
	columns: ArtifactRow[];
	rows: ArtifactRow[];
	markers: ArtifactRow[];
}

export interface RetrievalVerification {
	checked: boolean;
	orderedIdsEqual: boolean;
	maxCosineDrift: number | null;
	error?: string;
}

export interface MigrationVerification {
	passed: boolean;
	retention: boolean;
	dimensions: boolean;
	metadata: boolean;
	emptyAndMalformed: boolean;
	retrieval: RetrievalVerification;
	errors: string[];
}

export interface MigrationReport {
	mode: "rehearse" | "apply";
	status: "passed" | "failed";
	artifactPath: string;
	derivativePath?: string;
	reportPath?: string;
	derivativeDiscarded: boolean;
	applyAllowed: boolean;
	formatSwitchBlocked: boolean;
	expansion?: ExpandIndexSqliteResult;
	liveExpansion?: ExpandIndexSqliteResult;
	verification?: MigrationVerification;
	/** Revalidation of the live artifact against the baseline after the apply. */
	postApplyVerification?: MigrationVerification;
	/** Set when the completed own backlog entry could not be cleared after a successful apply. */
	backlogClearError?: string;
	error?: string;
}

export interface RunMigrateOptions extends ScriptConfigOptions {
	args?: string[];
	apply?: boolean;
	approve?: string;
	derivativePath?: string;
	stdout?: Pick<typeof console, "log">;
	stderr?: Pick<typeof console, "error" | "warn">;
	fsImpl?: typeof fs;
	/** Test seam for forcing a verification failure without touching a live artifact. */
	verifyExpansion?: (sourcePath: string, expandedPath: string) => MigrationVerification;
	/** Test seam for changing the source immediately before pre-apply revalidation. */
	beforeApply?: () => void;
}

/** Operator evidence required before an offline cutover eligibility report. */
export interface CutoverHostAttestation {
	hostId: string;
	/** The deployed semblr major version; cutover requires exactly "181". */
	version: string;
	preExpandWriter: boolean;
	derivativeVerified: boolean;
	dualWriterAttested: boolean;
}

export interface CutoverGateReport {
	gate: "hosts" | "writers" | "backfill" | "derivative_verification" | "dual_writers" | "foreign";
	passed: boolean;
	errors: string[];
}

export interface CutoverArtifactReport {
	artifactPath: string;
	owner: string;
	ownership: "own" | "foreign" | "legacy";
	rows: number;
	complete: boolean;
	current: boolean;
	verified: boolean;
	derivativeVerified: boolean;
	dualWriterAttested: boolean;
	errors: string[];
}

export interface CutoverForeignReport {
	shard: string;
	owner: string;
	rows: number;
	roundFiles: string[];
	backlogEntries: number;
	unchanged: boolean;
}

export interface CutoverPreflightReport {
	status: "passed" | "failed";
	/** Eligibility is offline evidence only, never live apply or deployment approval. */
	cutover: "eligible" | "blocked";
	gates: CutoverGateReport[];
	artifacts: CutoverArtifactReport[];
	foreign: CutoverForeignReport[];
	applyAllowed: false;
	liveApplyApproval: "required";
	formatSwitchBlocked: boolean;
	error?: string;
}

export interface CutoverPreflightOptions extends ScriptConfigOptions {
	attestations?: readonly CutoverHostAttestation[];
	stdout?: Pick<typeof console, "log">;
	fsImpl?: typeof fs;
}

function cutoverOwner(artifactName: string): string {
	return artifactName.startsWith("index.") && artifactName.endsWith(".sqlite")
		? artifactName.slice("index.".length, -".sqlite".length)
		: artifactName;
}

/**
 * Run the Issue #182 offline cutover gates without expanding or writing any
 * artifact. Host version, writer state, derivative verification, and dual-writer
 * state are explicit attestations because the SQLite artifacts do not persist
 * deployment history. Every gate fails closed when its evidence is absent.
 */
export function runCutoverPreflight(options: CutoverPreflightOptions = {}): CutoverPreflightReport {
	const config = resolveScriptConfig(options);
	const fsImpl = options.fsImpl ?? fs;
	const out = options.stdout ?? console;
	const roundsDir = path.resolve(config.roundsDir);
	const resolved = resolveIndexArtifacts(roundsDir, { configuredHostId: config.hostId, fsImpl });
	const discovered = resolved.artifacts;
	const sqliteArtifacts = discovered.filter((artifact) => artifact.ownership !== "legacy");
	const expectedHosts = new Set<string>([config.hostId]);
	for (const artifact of sqliteArtifacts) {
		expectedHosts.add(artifact.ownership === "own" ? config.hostId : cutoverOwner(artifact.name));
	}

	const attestations = new Map<string, CutoverHostAttestation>();
	const hostErrors: string[] = [];
	const writerErrors: string[] = [];
	const derivativeErrors: string[] = [];
	const dualWriterErrors: string[] = [];
	for (const candidate of options.attestations ?? []) {
		if (
			typeof candidate?.hostId !== "string" ||
			candidate.hostId.length === 0 ||
			typeof candidate.version !== "string" ||
			typeof candidate.preExpandWriter !== "boolean" ||
			typeof candidate.derivativeVerified !== "boolean" ||
			typeof candidate.dualWriterAttested !== "boolean"
		) {
			hostErrors.push("malformed host attestation");
			continue;
		}
		if (attestations.has(candidate.hostId)) {
			hostErrors.push(`duplicate host attestation: ${candidate.hostId}`);
			continue;
		}
		attestations.set(candidate.hostId, candidate);
	}
	for (const hostId of expectedHosts) {
		const attestation = attestations.get(hostId);
		if (!attestation) {
			hostErrors.push(`missing host attestation: ${hostId}`);
			writerErrors.push(`pre-expansion writer state unattested: ${hostId}`);
			derivativeErrors.push(`derivative verification not attested: ${hostId}`);
			dualWriterErrors.push(`dual-writer attestation missing: ${hostId}`);
			continue;
		}
		if (attestation.version !== "181") hostErrors.push(`host ${hostId} is not attested on #181`);
		if (attestation.preExpandWriter !== false) {
			writerErrors.push(`pre-expansion writer remains or is unattested: ${hostId}`);
		}
		if (attestation.derivativeVerified !== true) {
			derivativeErrors.push(`derivative verification not attested: ${hostId}`);
		}
		if (attestation.dualWriterAttested !== true) {
			dualWriterErrors.push(`dual-writer attestation missing: ${hostId}`);
		}
	}
	for (const [hostId, attestation] of attestations) {
		if (!expectedHosts.has(hostId)) {
			hostErrors.push(`attestation names unknown host: ${hostId}`);
			if (attestation.preExpandWriter) writerErrors.push(`pre-expansion writer remains: ${hostId}`);
		}
	}

	const backfillErrors: string[] = [];
	const artifactReports: CutoverArtifactReport[] = [];
	for (const artifact of discovered) {
		const owner = artifact.ownership === "own" ? config.hostId : cutoverOwner(artifact.name);
		if (artifact.ownership === "legacy") {
			const error = `legacy artifact requires approved conversion: ${artifact.name}`;
			backfillErrors.push(error);
			artifactReports.push({
				artifactPath: artifact.path,
				owner,
				ownership: "legacy",
				rows: 0,
				complete: false,
				current: false,
				verified: false,
				derivativeVerified: false,
				dualWriterAttested: false,
				errors: [error],
			});
			continue;
		}

		let verification: IndexSqliteBackfillVerification;
		try {
			verification = verifyIndexSqliteBackfill(artifact.path);
		} catch (error) {
			verification = {
				artifactPath: artifact.path,
				rows: 0,
				complete: false,
				current: false,
				verified: false,
				errors: [errorMessage(error)],
			};
		}
		const attestation = attestations.get(owner);
		const derivativeVerified = attestation?.derivativeVerified === true;
		const dualWriterAttested = attestation?.dualWriterAttested === true;
		const errors = [...verification.errors];
		if (!derivativeVerified) errors.push(`derivative verification not attested: ${owner}`);
		if (!dualWriterAttested) errors.push(`dual-writer attestation missing: ${owner}`);
		artifactReports.push({
			artifactPath: artifact.path,
			owner,
			ownership: artifact.ownership,
			rows: verification.rows,
			complete: verification.complete,
			current: verification.current,
			verified: verification.verified && derivativeVerified && dualWriterAttested,
			derivativeVerified,
			dualWriterAttested,
			errors,
		});
		if (!verification.verified) {
			backfillErrors.push(
				...(verification.errors.length > 0 ? verification.errors : [`backfill verification failed: ${owner}`]),
			);
		}
	}

	const foreignArtifacts = sqliteArtifacts.filter((artifact) => artifact.ownership === "foreign");
	const foreignBefore = new Map<string, Buffer>();
	const foreignErrors: string[] = [];
	for (const artifact of foreignArtifacts) {
		try {
			foreignBefore.set(artifact.path, fsImpl.readFileSync(artifact.path));
		} catch (error) {
			foreignErrors.push(`could not snapshot foreign artifact ${artifact.name}: ${errorMessage(error)}`);
		}
	}
	let foreignDescriptions: ReturnType<typeof describeForeignIndexArtifacts> = [];
	try {
		foreignDescriptions = describeForeignIndexArtifacts(roundsDir, { configuredHostId: config.hostId, fsImpl });
	} catch (error) {
		foreignErrors.push(`could not describe foreign artifacts: ${errorMessage(error)}`);
	}
	const backlog = readForeignBacklog(roundsDir, fsImpl);
	const foreignReports: CutoverForeignReport[] = foreignDescriptions.map((description) => {
		const artifact = foreignArtifacts.find((candidate) => candidate.name === description.shard);
		let unchanged = false;
		if (artifact) {
			const before = foreignBefore.get(artifact.path);
			try {
				unchanged = before !== undefined && fsImpl.readFileSync(artifact.path).equals(before);
			} catch (error) {
				foreignErrors.push(`could not recheck foreign artifact ${artifact.name}: ${errorMessage(error)}`);
			}
		}
		return {
			shard: description.shard,
			owner: cutoverOwner(description.shard),
			rows: description.rows,
			roundFiles: description.roundFiles,
			backlogEntries: backlog.filter((entry) => entry.shard === description.shard).length,
			unchanged,
		};
	});
	for (const artifact of foreignArtifacts) {
		const report = foreignReports.find((candidate) => candidate.shard === artifact.name);
		if (!report) foreignErrors.push(`foreign artifact was not reported: ${artifact.name}`);
		else if (!report.unchanged) foreignErrors.push(`foreign artifact changed during preflight: ${artifact.name}`);
	}

	const gates: CutoverGateReport[] = [
		{ gate: "hosts", passed: hostErrors.length === 0, errors: hostErrors },
		{ gate: "writers", passed: writerErrors.length === 0, errors: writerErrors },
		{ gate: "backfill", passed: backfillErrors.length === 0, errors: backfillErrors },
		{ gate: "derivative_verification", passed: derivativeErrors.length === 0, errors: derivativeErrors },
		{ gate: "dual_writers", passed: dualWriterErrors.length === 0, errors: dualWriterErrors },
		{ gate: "foreign", passed: foreignErrors.length === 0, errors: foreignErrors },
	];
	const passed = gates.every((gate) => gate.passed);
	const report: CutoverPreflightReport = {
		status: passed ? "passed" : "failed",
		cutover: passed ? "eligible" : "blocked",
		gates,
		artifacts: artifactReports,
		foreign: foreignReports,
		applyAllowed: false,
		liveApplyApproval: "required",
		formatSwitchBlocked: !passed,
	};
	if (!passed) report.error = gates.flatMap((gate) => gate.errors).join("; ");
	out.log(JSON.stringify(report));
	return report;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function expandHome(value: string): string {
	return value.replace(/^~(?=$|\/)/, os.homedir());
}

function parseArgs(args: readonly string[]): { apply: boolean; approve: string | null; derivativePath: string | null } {
	let apply = false;
	let approve: string | null = null;
	let derivativePath: string | null = null;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--apply") {
			apply = true;
		} else if (arg === "--approve" || arg === "--derivative") {
			const value = args[index + 1];
			if (!value) throw new Error(`${arg} requires a path`);
			if (arg === "--approve") approve = value;
			else derivativePath = value;
			index++;
		} else {
			throw new Error(`unknown migration argument: ${arg}`);
		}
	}
	return { apply, approve, derivativePath };
}

function normalizedValue(value: unknown): unknown {
	if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString("hex") };
	if (value instanceof ArrayBuffer) return { $blob: Buffer.from(value).toString("hex") };
	if (typeof value === "bigint") return { $bigint: value.toString() };
	return value;
}

function normalizedRow(row: ArtifactRow): ArtifactRow {
	return Object.fromEntries(
		Object.keys(row)
			.sort()
			.map((key) => [key, normalizedValue(row[key])]),
	);
}

function readTable(
	db: DatabaseSync,
	table: "index_rows" | "import_marker",
	orderBy: string,
	includeRowid = false,
): ArtifactRow[] {
	const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
	if (!exists) return [];
	const rowId = includeRowid ? "rowid, " : "";
	return db.prepare(`SELECT ${rowId}* FROM ${table} ORDER BY ${orderBy}`).all() as ArtifactRow[];
}

export function scriptSnapshotFingerprint(
	columns: ReadonlyArray<ArtifactRow>,
	rows: ReadonlyArray<ArtifactRow>,
	markers: ReadonlyArray<ArtifactRow>,
): string {
	return framedFingerprint([columns, rows, markers].map((section) => section.map(normalizedRow)));
}

/** Read the complete original/schema state used for source revalidation. */
export function readArtifactSnapshot(artifactPath: string): ArtifactSnapshot {
	const db = new DatabaseSync(artifactPath, { readOnly: true });
	try {
		const columns = db.prepare("PRAGMA table_info(index_rows)").all() as ArtifactRow[];
		if (columns.length === 0) throw new Error(`SQLite index_rows table is missing: ${artifactPath}`);
		// Retrieval tie-breaks on rowid, so include it in the source fingerprint.
		const rows = readTable(db, "index_rows", "file_path, label, model, rowid", true);
		const markers = readTable(db, "import_marker", "id");
		return {
			fingerprint: scriptSnapshotFingerprint(columns, rows, markers),
			columns,
			rows,
			markers,
		};
	} finally {
		db.close();
	}
}

function originalRow(row: ArtifactRow): ArtifactRow {
	return Object.fromEntries(Object.entries(row).filter(([key]) => key !== "vector_blob"));
}

/** Pairwise equality over normalized rows: each comparison serializes one row, never an aggregate artifact string. */
function rowsEqual(left: ArtifactRow[], right: ArtifactRow[]): boolean {
	return (
		left.length === right.length && left.every((row, index) => JSON.stringify(row) === JSON.stringify(right[index]))
	);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && Buffer.from(left).equals(Buffer.from(right));
}

function retrievalId(entry: IndexEntry): string {
	return JSON.stringify([entry.filePath, entry.model ?? "", entry.vector, entry.embeddingInputHash ?? null]);
}

/** Compare production retrieval on isolated copies of the old and expanded artifacts. */
function verifyRetrievalParity(sourcePath: string, expandedPath: string): RetrievalVerification {
	const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-migrate-parity-"));
	try {
		const entries = readIndexSqliteRows(sourcePath);
		const queryVectors = new Map<string, number[]>();
		for (const entry of entries) {
			const model = entry.model ?? "";
			if (entry.vector.length > 0 && !queryVectors.has(model)) queryVectors.set(model, entry.vector);
		}
		if (queryVectors.size === 0) return { checked: true, orderedIdsEqual: true, maxCosineDrift: 0 };

		const baselineDir = path.join(temporaryRoot, "baseline");
		const expandedDir = path.join(temporaryRoot, "expanded");
		fs.mkdirSync(baselineDir, { recursive: true });
		fs.mkdirSync(expandedDir, { recursive: true });
		const baselineArtifact = path.join(baselineDir, "index.verification.sqlite");
		const expandedArtifact = path.join(expandedDir, "index.verification.sqlite");
		copySqliteArtifact(sourcePath, baselineArtifact);
		copySqliteArtifact(expandedPath, expandedArtifact);
		const queryOptions = {
			limit: Math.max(entries.length, 1),
			hostname: "verification",
			configuredHostId: "verification",
		};
		const baseline = queryIndexSqlite(baselineDir, queryVectors, queryOptions);
		const expanded = queryIndexSqlite(expandedDir, queryVectors, queryOptions);
		const orderedIdsEqual =
			baseline.length === expanded.length &&
			baseline.every((entry, index) => retrievalId(entry) === retrievalId(expanded[index]));
		let maxCosineDrift = 0;
		for (let index = 0; index < Math.min(baseline.length, expanded.length); index++) {
			maxCosineDrift = Math.max(maxCosineDrift, Math.abs(baseline[index].similarity - expanded[index].similarity));
		}
		return { checked: true, orderedIdsEqual, maxCosineDrift };
	} catch (error) {
		return { checked: false, orderedIdsEqual: false, maxCosineDrift: null, error: errorMessage(error) };
	} finally {
		fs.rmSync(temporaryRoot, { recursive: true, force: true });
	}
}

/**
 * Verify retention, metadata, dimensions, empty/malformed handling, and retrieval
 * parity. The source is a consistent pre-expansion derivative, never a live write.
 */
export function verifyMigration(sourcePath: string, expandedPath: string): MigrationVerification {
	const errors: string[] = [];
	let source: ArtifactSnapshot;
	let expanded: ArtifactSnapshot;
	try {
		source = readArtifactSnapshot(sourcePath);
		expanded = readArtifactSnapshot(expandedPath);
	} catch (error) {
		const message = errorMessage(error);
		return {
			passed: false,
			retention: false,
			dimensions: false,
			metadata: false,
			emptyAndMalformed: false,
			retrieval: { checked: false, orderedIdsEqual: false, maxCosineDrift: null, error: message },
			errors: [message],
		};
	}

	const sourceRows = source.rows.map(originalRow).map(normalizedRow);
	const expandedRows = expanded.rows.map(originalRow).map(normalizedRow);
	let retention = rowsEqual(sourceRows, expandedRows);
	const metadata =
		rowsEqual(source.markers.map(normalizedRow), expanded.markers.map(normalizedRow)) &&
		rowsEqual(
			source.rows.map((row) => normalizedRow(originalRow(row))),
			expanded.rows.map((row) => normalizedRow(originalRow(row))),
		);
	if (!retention) errors.push("original rows or vectors differ");
	if (!metadata) errors.push("metadata or import markers differ");

	const blobColumn = findVectorBlobColumn(expanded.columns);
	let dimensions = isVectorBlobSchema(blobColumn);
	let emptyAndMalformed = dimensions;
	if (!dimensions) errors.push("vector_blob must be a nullable BLOB column");
	const sourceByKey = new Map(
		source.rows.map((row) => [JSON.stringify([row.file_path, row.label, row.model]), row] as const),
	);
	for (const row of expanded.rows) {
		const key = JSON.stringify([row.file_path, row.label, row.model]);
		const sourceRow = sourceByKey.get(key);
		if (!sourceRow) {
			retention = false;
			errors.push(`unexpected expanded row: ${key}`);
			continue;
		}
		try {
			const vector = JSON.parse(String(row.vector)) as unknown;
			if (!Array.isArray(vector)) throw new Error("vector is not a JSON array");
			const expected = encodeVectorBlob(vector as number[]);
			const actual = vectorBlobFromValue(row.vector_blob);
			if (actual === null) throw new Error("vector_blob was not backfilled");
			if (actual.byteLength !== vector.length * 4 || decodeVectorBlob(actual).length !== vector.length) {
				dimensions = false;
				errors.push(`dimension mismatch: ${key}`);
			}
			if (!bytesEqual(actual, expected)) {
				emptyAndMalformed = false;
				errors.push(`derived vector differs from JSON: ${key}`);
			}
			if (vector.length === 0 && actual.byteLength !== 0) {
				emptyAndMalformed = false;
				errors.push(`empty vector is not zero-length: ${key}`);
			}
		} catch (error) {
			dimensions = false;
			emptyAndMalformed = false;
			errors.push(`${key}: ${errorMessage(error)}`);
		}
	}
	if (source.rows.length !== expanded.rows.length) {
		retention = false;
		errors.push("row count differs");
	}

	const retrieval = verifyRetrievalParity(sourcePath, expandedPath);
	if (
		!retrieval.checked ||
		!retrieval.orderedIdsEqual ||
		retrieval.maxCosineDrift === null ||
		retrieval.maxCosineDrift > 0.00001
	) {
		errors.push("retrieval parity check failed");
	}
	return {
		passed:
			retention &&
			dimensions &&
			metadata &&
			emptyAndMalformed &&
			retrieval.checked &&
			retrieval.orderedIdsEqual &&
			retrieval.maxCosineDrift !== null &&
			retrieval.maxCosineDrift <= 0.00001,
		retention,
		dimensions,
		metadata,
		emptyAndMalformed,
		retrieval,
		errors,
	};
}

function removeArtifactFiles(artifactPath: string, fsImpl: typeof fs): void {
	for (const suffix of ["", "-wal", "-shm", "-journal"]) fsImpl.rmSync(`${artifactPath}${suffix}`, { force: true });
}

function emptyVerification(): MigrationVerification {
	return {
		passed: true,
		retention: true,
		dimensions: true,
		metadata: true,
		emptyAndMalformed: true,
		retrieval: { checked: true, orderedIdsEqual: true, maxCosineDrift: 0 },
		errors: [],
	};
}

export async function runMigrate(options: RunMigrateOptions = {}): Promise<number> {
	const config = resolveScriptConfig(options);
	const fsImpl = options.fsImpl ?? fs;
	const out = options.stdout ?? console;
	const err = options.stderr ?? console;
	const args = options.args ?? process.argv.slice(2);
	const roundsDir = path.resolve(config.roundsDir);
	const ownArtifact = ownSqliteArtifactPath(roundsDir, { configuredHostId: config.hostId });
	const mode = options.apply || args.includes("--apply") ? "apply" : "rehearse";
	let runDir: string | undefined;
	let derivativePath: string | undefined;
	let baselinePath: string | undefined;
	let derivativeCreated = false;
	let expansion: ExpandIndexSqliteResult | undefined;
	let verification: MigrationVerification | undefined;
	let liveExpansion: ExpandIndexSqliteResult | undefined;
	let postApplyVerification: MigrationVerification | undefined;
	let postApplyError: string | undefined;
	let backlogClearError: string | undefined;
	// A failed post-apply revalidation must not be reported as current even
	// though the expansion commit itself succeeded.
	let postApplyInvalid = false;

	const complete = (report: MigrationReport, exitCode: number): number => {
		let finalCode = exitCode;
		// Once the live expansion returns, its commit is the outcome to report.
		// Report and cleanup failures must not turn that applied state into a failure
		// unless the post-apply revalidation found the artifact stale.
		if (liveExpansion) {
			// Once the live expansion returns, its commit is the outcome to report.
			// Report and cleanup failures must not turn that applied state into a failure
			// unless the post-apply revalidation found the artifact stale.
			report.status = postApplyInvalid ? "failed" : "passed";
			report.applyAllowed = !postApplyInvalid;
			report.formatSwitchBlocked = postApplyInvalid;
		}
		if (runDir) {
			report.reportPath = path.join(runDir, "report.json");
			try {
				atomicWriteFileSync(report.reportPath, `${JSON.stringify(report, null, 2)}\n`, fsImpl);
			} catch (error) {
				finalCode = 1;
				const reportError = `could not write migration report: ${errorMessage(error)}`;
				report.error = report.error ? `${report.error}; ${reportError}` : reportError;
				if (!liveExpansion) {
					report.status = "failed";
					report.applyAllowed = false;
					report.formatSwitchBlocked = true;
				}
			}
		}
		out.log(JSON.stringify(report));
		if (finalCode !== 0) err.error(report.error ?? "migration failed");
		return finalCode;
	};

	try {
		// This is the common decision-025 surface. Its backlog writes are advisory;
		// migration preserves pending entries until the approved live apply completes.
		reportForeignArtifacts(roundsDir, "migrate", path.basename(ownArtifact), config.hostId, out, {
			preserveBacklog: true,
		});
		const parsed = parseArgs(args);
		const apply = options.apply ?? parsed.apply;
		const approve = options.approve ?? parsed.approve;
		const requestedDerivative = options.derivativePath ?? parsed.derivativePath;
		if (approve && !apply) throw new Error("--approve requires --apply");
		if (apply && !approve) throw new Error("live apply requires separate explicit --approve <own-artifact> approval");
		if (approve && path.resolve(expandHome(approve)) !== ownArtifact) {
			throw new Error(`approval must name exactly the own artifact: ${ownArtifact}`);
		}
		if (!fsImpl.existsSync(ownArtifact)) {
			if (apply) throw new Error(`own artifact does not exist: ${ownArtifact}`);
			return complete(
				{
					mode,
					status: "passed",
					artifactPath: ownArtifact,
					derivativeDiscarded: false,
					applyAllowed: false,
					formatSwitchBlocked: false,
					verification: emptyVerification(),
				},
				0,
			);
		}

		runDir = fsImpl.mkdtempSync(path.join(path.dirname(roundsDir), ".migrate-"));
		derivativePath = requestedDerivative
			? path.resolve(expandHome(requestedDerivative))
			: path.join(runDir, path.basename(ownArtifact));
		baselinePath = path.join(runDir, "baseline.sqlite");
		const discoveredArtifacts = resolveIndexArtifacts(roundsDir).artifacts;
		assertSqliteDerivativeDisjoint(derivativePath, [
			ownArtifact,
			...discoveredArtifacts.filter((artifact) => artifact.ownership !== "legacy").map((artifact) => artifact.path),
		]);
		for (const artifact of discoveredArtifacts) {
			if (path.resolve(artifact.path) === path.resolve(derivativePath)) {
				throw new Error(`derivative must not overwrite a discovered artifact: ${derivativePath}`);
			}
		}

		const sourceBefore = readArtifactSnapshot(ownArtifact);
		copySqliteArtifact(ownArtifact, derivativePath, { fsImpl });
		derivativeCreated = true;
		copySqliteArtifact(derivativePath, baselinePath, { fsImpl });
		expansion = expandIndexSqliteArtifact(derivativePath);
		verification = (options.verifyExpansion ?? verifyMigration)(baselinePath, derivativePath);
		const sourceAfter = readArtifactSnapshot(ownArtifact);
		if (sourceBefore.fingerprint !== sourceAfter.fingerprint) {
			throw new Error("source changed during rehearsal; request a fresh derivative");
		}
		if (!verification.passed) throw new Error(`derivative verification failed: ${verification.errors.join("; ")}`);

		if (apply) {
			options.beforeApply?.();
			const beforeApply = readArtifactSnapshot(ownArtifact);
			if (beforeApply.fingerprint !== sourceBefore.fingerprint) {
				throw new Error("source changed before live apply; request a fresh derivative");
			}
			liveExpansion = expandIndexSqliteArtifact(ownArtifact);
			// Revalidate the live artifact against the pre-apply baseline before
			// treating the run as current: a concurrent JSON-only writer that
			// landed after the apply must keep the backlog entry and fail the run.
			// A thrown verification is a failed verification: the commit stands,
			// but the run must not report open gates without evidence.
			try {
				postApplyVerification = (options.verifyExpansion ?? verifyMigration)(baselinePath, ownArtifact);
			} catch (error) {
				postApplyVerification = undefined;
				postApplyInvalid = true;
				postApplyError = `post-apply verification failed: ${errorMessage(error)}`;
			}
			if (!postApplyVerification?.passed) {
				if (!postApplyInvalid) {
					postApplyInvalid = true;
					postApplyError = `post-apply verification failed: ${postApplyVerification?.errors.join("; ")}`;
				}
			} else {
				try {
					// The live expansion committed; only now may the completed own entry clear.
					clearForeignBacklog(roundsDir, "migrate", [path.basename(ownArtifact)], fsImpl);
				} catch (error) {
					// Advisory state: the applied commit stands, but the stale backlog entry
					// must not silently pretend the cleanup happened.
					backlogClearError = `could not clear completed migration backlog entry ${path.basename(ownArtifact)}: ${errorMessage(error)}`;
					err.warn(backlogClearError);
				}
			}
		}
		let cleanupError: string | undefined;
		try {
			removeArtifactFiles(baselinePath, fsImpl);
		} catch (error) {
			if (!liveExpansion) throw error;
			cleanupError = `could not clean up migration files: ${errorMessage(error)}`;
		}
		return complete(
			{
				mode,
				status: postApplyInvalid ? "failed" : "passed",
				artifactPath: ownArtifact,
				derivativePath,
				derivativeDiscarded: false,
				applyAllowed: Boolean(apply) && !postApplyInvalid,
				formatSwitchBlocked: postApplyInvalid,
				expansion,
				liveExpansion,
				verification,
				postApplyVerification,
				backlogClearError,
				error: [postApplyError, cleanupError].filter(Boolean).join("; ") || undefined,
			},
			postApplyError || cleanupError ? 1 : 0,
		);
	} catch (error) {
		const applied = liveExpansion !== undefined;
		// Gate derivation is uniform: an apply is only current when the live
		// expansion committed and post-apply validity holds; a thrown or failed
		// post-apply verification closes both gates. Rehearse runs stay closed.
		const appliedValid = applied && mode === "apply" && !postApplyInvalid;
		let cleanupError = "";
		try {
			if (applied) {
				if (baselinePath) removeArtifactFiles(baselinePath, fsImpl);
			} else {
				if (derivativeCreated && derivativePath) removeArtifactFiles(derivativePath, fsImpl);
				if (baselinePath) removeArtifactFiles(baselinePath, fsImpl);
			}
		} catch (cleanupFailure) {
			cleanupError = `; cleanup failed: ${errorMessage(cleanupFailure)}`;
		}
		return complete(
			{
				mode,
				status: appliedValid ? "passed" : "failed",
				artifactPath: ownArtifact,
				derivativePath,
				derivativeDiscarded: applied ? false : derivativeCreated,
				applyAllowed: appliedValid,
				formatSwitchBlocked: !appliedValid,
				...(applied ? { expansion, liveExpansion, verification, postApplyVerification } : {}),
				backlogClearError,
				error: `${errorMessage(error)}${cleanupError}`,
			},
			1,
		);
	}
}

export function isMainModule(metaUrl: string, argv1 = process.argv[1]): boolean {
	return argv1 ? pathToFileURL(argv1).href === metaUrl : false;
}

async function main() {
	const exitCode = await runMigrate();
	if (exitCode !== 0) process.exit(exitCode);
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error("❌ Error:", error);
		process.exit(1);
	});
}
