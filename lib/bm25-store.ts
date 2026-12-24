import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	LEGACY_BM25_FILENAME,
	loadBm25Index,
	normalizeBm25Scores,
	roundTextForBm25,
	tokenizeBm25,
} from "./bm25-index.ts";
import { resolveHostId } from "./host-id.ts";
import { discardCorruptArtifactGuarded, type RecoveryLockAcquire } from "./index-sqlite-recovery.ts";
import type { RoundData } from "./round-data.ts";

/**
 * BM25 served from SQLite (issue #159, Story B of epic #157): the keyword
 * index moves from the monolithic JSON artifacts (`index.bm25.json` /
 * `index.bm25.<hostId>.json`) onto the sibling per-host SQLite artifact
 * `index.bm25.<hostId>.sqlite`.
 *
 * This module is the store only — no consumer routing, no legacy-code
 * deletion (units 002–005 own those). Design decisions carried here:
 *
 * - D-a: a term -> doc -> tf postings schema, not FTS5. The non-goals of
 *   #159 freeze `tokenizeBm25` and the exact Okapi formula, so the store
 *   keeps a `docs` table (filename + length) and a `postings` table
 *   (term, doc id, term frequency) and evaluates the frozen formula
 *   pushed down to SQL. FTS5's own tokenizer and `bm25()` would change
 *   both.
 * - D-015: the SQLite journal/transaction is the atomic-write mechanism
 *   for the DB artifact — every write is one short transaction; a crash
 *   mid-write leaves the previous committed state intact. tmp+rename is
 *   replaced, the invariant (never a partial artifact) transfers.
 * - D-023/D-026: the host id lives only in the filename; the own artifact
 *   is `index.bm25.<hostId>.sqlite` in the rounds directory, the format
 *   successor of `index.bm25.<hostId>.json`.
 * - D-025: only the host's own artifact is opened for writing. A foreign
 *   `index.bm25.<hostId>.sqlite` is never opened through this module's
 *   write surface — `Bm25Store` is always own-artifact by construction
 *   (`openBm25Store` takes a rounds directory, not a path).
 * - A-3: heap cost of a query is O(query result) — term frequency lookup
 *   and scoring are evaluated in SQL over the query terms; only
 *   (doc, score) rows with score > 0 enter the map. The frozen
 *   `normalizeBm25Scores` (top-10-median sigmoid) runs over those rows.
 *
 * Scoring token-for-token equivalence with `scoreBm25Query`
 * (lib/bm25-index.ts, frozen): document frequency counts documents whose
 * term frequency is > 0, idf is `log(1 + (N - df + 0.5) / (df + 0.5))`,
 * the denominator is `tf + k1 * (1 - b + b * (length / avgdl))`, and only
 * documents with a positive total score are returned.
 */

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** Default busy timeout for every BM25 connection, including health checks. */
const DEFAULT_BM25_BUSY_TIMEOUT_MS = 30_000;

const BM25_STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
	id INTEGER PRIMARY KEY,
	file_name TEXT NOT NULL UNIQUE,
	length INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS postings (
	doc_id INTEGER NOT NULL REFERENCES docs(id),
	term TEXT NOT NULL,
	tf INTEGER NOT NULL,
	PRIMARY KEY (term, doc_id)
);
CREATE INDEX IF NOT EXISTS postings_term ON postings(term);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

/** fs surface needed for BM25 artifact resolution. */
export interface Bm25StoreFs {
	existsSync(filePath: string): boolean;
	mkdirSync(filePath: string, options?: { recursive?: boolean }): unknown;
}

/** The host's own BM25 artifact name: `index.bm25.<hostId>.sqlite` (D-023/D-026). */
export function ownBm25SqliteFilename(hostId: string): string {
	return `index.bm25.${hostId}.sqlite`;
}

/**
 * Absolute path of the host's own BM25 SQLite artifact inside `roundsDir`.
 * The host id resolves exactly like the legacy JSON artifact's
 * (`resolveHostId`: configured `SEMBLR_HOST_ID`, else the machine name) and
 * is only ever used as a filename component. The path resolves regardless
 * of existence — an absent artifact is created by the first write.
 */
export function ownBm25SqlitePath(
	roundsDir: string,
	deps: { configuredHostId?: string; hostname?: string } = {},
): string {
	const { hostId } = resolveHostId({
		configuredHostId: deps.configuredHostId,
		hostname: deps.hostname,
	});
	return path.join(roundsDir, ownBm25SqliteFilename(hostId));
}

/**
 * The BM25 store over the host's own SQLite artifact: documents (file name
 * + length), term postings (term -> doc -> tf), and store statistics
 * (document count, total length, average document length).
 *
 * Opened with `openBm25Store` — always own-artifact (D-025). The database
 * is opened read-write on every operation (no long-lived handle), so a
 * crash never leaves a held lock behind.
 */
export class Bm25Store {
	#db: DatabaseSync;

	/** @internal Use {@link openBm25Store}. */
	constructor(db: DatabaseSync) {
		this.#db = db;
	}

	/** The number of documents in the store. */
	get documentCount(): number {
		const row = this.#db.prepare("SELECT COUNT(*) AS n FROM docs").get() as { n: number | bigint };
		return Number(row.n);
	}

	/** The average document length (0 for an empty store — matches legacy). */
	get averageDocumentLength(): number {
		const row = this.#db.prepare("SELECT COALESCE(SUM(length), 0) AS total FROM docs").get() as {
			total: number | bigint;
		};
		const documentCount = this.documentCount;
		return documentCount > 0 ? Number(row.total) / documentCount : 0;
	}

	/** The stored document of `fileName`, or `undefined` when absent. */
	document(
		fileName: string,
	): { fileName: string; length: number; termFrequencies: Record<string, number> } | undefined {
		const docRow = this.#db.prepare("SELECT id, length FROM docs WHERE file_name = ?").get(fileName) as
			| { id: number; length: number }
			| undefined;
		if (docRow === undefined) return undefined;
		const termRows = this.#db.prepare("SELECT term, tf FROM postings WHERE doc_id = ?").all(docRow.id) as Array<{
			term: string;
			tf: number;
		}>;
		const termFrequencies = Object.create(null) as Record<string, number>;
		for (const row of termRows) termFrequencies[row.term] = row.tf;
		return { fileName, length: docRow.length, termFrequencies };
	}

	/** Insert or replace one round's document. */
	upsert(fileName: string, text: string): void {
		this.upsertMany([{ fileName, text }]);
	}

	/** Insert or replace several rounds' documents as ONE transaction (D-005/D-015). */
	upsertMany(docs: ReadonlyArray<{ fileName: string; text: string }>): void {
		if (docs.length === 0) return;
		this.#runInTransaction(() => {
			for (const doc of docs) {
				const { termFrequencies, length } = documentFromText(doc.text);
				this.#insertDocumentRow(doc.fileName, length, termFrequencies);
			}
		});
	}

	/**
	 * Import precomputed documents and record the one-time import marker as
	 * ONE serialized transaction (F3; D-015/D-024): rows and marker commit
	 * together or not at all, and the marker is re-checked INSIDE the
	 * transaction — a concurrent first writer that committed its import while
	 * this caller waited on the write lock makes this call a no-op (exactly
	 * once). An empty import (no documents) is still marked, so a legacy
	 * artifact is parsed at most once per host. The term frequencies are
	 * inserted verbatim (D-e): no re-tokenization, byte-equivalent to the
	 * legacy index. Returns true when this call performed the import.
	 */
	importDocumentsWithMarker(
		docs: ReadonlyArray<{ fileName: string; length: number; termFrequencies: Readonly<Record<string, number>> }>,
		markerKey: string,
		markerValue: string,
	): boolean {
		return this.importUnderMarkerOnce(markerKey, () => ({ docs, markerValue }));
	}

	/**
	 * The legacy import's ordered migration critical section (PR-177 R2.F2,
	 * mirroring lib/index-sqlite-adopt.ts): `attempt` — the source read/parse
	 * and the candidate selection — runs INSIDE one write transaction together
	 * with the row inserts and the marker commit, after the marker is
	 * re-checked inside that same transaction. There is no
	 * parse-before-transaction window: a concurrent first writer that is
	 * blocked on the write lock never parses the source it will skip, and the
	 * source is parsed at most once per host. An empty candidate set still
	 * commits the marker. `attempt` throwing (a source that vanished between
	 * the existence check and the read, or write-lock contention) rolls the
	 * transaction back with nothing committed and propagates to the caller —
	 * no marker, so a later write retries the import.
	 */
	importUnderMarkerOnce(
		markerKey: string,
		attempt: () => {
			docs: ReadonlyArray<{ fileName: string; length: number; termFrequencies: Readonly<Record<string, number>> }>;
			markerValue: string;
		},
	): boolean {
		let imported = false;
		this.#runInTransaction(() => {
			// Re-check INSIDE the write transaction: a concurrent writer that
			// committed its import while this process was blocked on the lock
			// is now visible, and this caller skips the import (exactly once).
			if (this.hasMetaKey(markerKey)) return;
			const result = attempt();
			for (const doc of result.docs) {
				this.#insertDocumentRow(doc.fileName, doc.length, doc.termFrequencies);
			}
			this.#setMeta(markerKey, result.markerValue);
			imported = true;
		});
		return imported;
	}

	/** Upsert the one-time markers (caller holds the transaction). */
	#setMeta(key: string, value: string): void {
		this.#db
			.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	/**
	 * Replace the whole document set from `docs` as ONE transaction — the
	 * rebuild-from-rounds path (extension 5.a; D-010: the DB is a derived
	 * cache, the round files are the truth, so a rebuild replaces rather
	 * than merges).
	 */
	rebuild(docs: ReadonlyArray<{ fileName: string; text: string }>): void {
		this.#runInTransaction(() => {
			this.#replaceAllDocuments(docs);
		});
	}

	/**
	 * Rebuild from a fresh round-file scan using short transactions.
	 *
	 * The scan runs outside the write transaction. Each attempt captures
	 * SQLite's `data_version` generation before scanning and re-checks it in
	 * the merge transaction. If another connection committed during the scan,
	 * the attempt retries with a fresh scan. Once the generation is stable,
	 * an empty store is replaced wholesale; a non-empty store is merged so a
	 * concurrent writer's rows and the historical round rows both survive.
	 * Repeated generation changes fail fast rather than holding a long lock.
	 * Returns the number of documents in the committed scan.
	 */
	rebuildFromScan(scan: () => ReadonlyArray<{ fileName: string; text: string }>): number {
		for (let attempt = 0; attempt < 2; attempt++) {
			const generation = this.#generation();
			const docs = scan();
			if (this.#mergeScan(generation, docs)) return docs.length;
		}
		throw new Error("BM25 recovery generation changed repeatedly; re-run the recovery");
	}

	/**
	 * Reconcile exact readable round-filename coverage without rewriting a
	 * complete store. Each attempt scans outside the write transaction; an
	 * incomplete store uses the same generation-checked merge as recovery.
	 * Returns true when a merge committed and false when coverage was complete.
	 */
	reconcileFromScan(scan: () => ReadonlyArray<{ fileName: string; text: string }>): boolean {
		for (let attempt = 0; attempt < 2; attempt++) {
			const generation = this.#generation();
			const docs = scan();
			if (this.#coversAllRounds(docs)) return false;
			if (this.#mergeScan(generation, docs)) return true;
		}
		throw new Error("BM25 recovery generation changed repeatedly; re-run the recovery");
	}

	#mergeScan(generation: number, docs: ReadonlyArray<{ fileName: string; text: string }>): boolean {
		let committed = false;
		this.#runInTransaction(() => {
			if (this.#generation() !== generation) return;
			if (this.documentCount === 0) {
				this.#replaceAllDocuments(docs);
			} else {
				for (const doc of docs) {
					const { termFrequencies, length } = documentFromText(doc.text);
					this.#insertDocumentRow(doc.fileName, length, termFrequencies);
				}
			}
			committed = true;
		});
		return committed;
	}

	#coversAllRounds(docs: ReadonlyArray<{ fileName: string; text: string }>): boolean {
		const covered = new Set(
			(this.#db.prepare("SELECT file_name FROM docs").all() as Array<{ file_name: string }>).map(
				(row) => row.file_name,
			),
		);
		return docs.every((doc) => covered.has(doc.fileName));
	}

	#generation(): number {
		const row = this.#db.prepare("PRAGMA data_version").get() as { data_version: number };
		return Number(row.data_version);
	}

	/** Delete every document row and insert `docs` (caller holds the transaction). */
	#replaceAllDocuments(docs: ReadonlyArray<{ fileName: string; text: string }>): void {
		this.#db.exec("DELETE FROM postings");
		this.#db.exec("DELETE FROM docs");
		for (const doc of docs) {
			const { termFrequencies, length } = documentFromText(doc.text);
			this.#insertDocumentRow(doc.fileName, length, termFrequencies);
		}
	}

	/** True when the meta table carries `key` — the one-time markers live here. */
	hasMetaKey(key: string): boolean {
		return this.#db.prepare("SELECT 1 AS present FROM meta WHERE key = ?").get(key) !== undefined;
	}

	/** Insert-or-replace one document row with its postings (caller holds the transaction). */
	#insertDocumentRow(fileName: string, length: number, termFrequencies: Readonly<Record<string, number>>): void {
		const existing = this.#db.prepare("SELECT id FROM docs WHERE file_name = ?").get(fileName) as
			| { id: number }
			| undefined;
		if (existing !== undefined) {
			this.#db.prepare("DELETE FROM postings WHERE doc_id = ?").run(existing.id);
			this.#db.prepare("DELETE FROM docs WHERE file_name = ?").run(fileName);
		}
		const inserted = this.#db.prepare("INSERT INTO docs (file_name, length) VALUES (?, ?)").run(fileName, length);
		const docId = Number(inserted.lastInsertRowid);
		const insertPosting = this.#db.prepare("INSERT INTO postings (doc_id, term, tf) VALUES (?, ?, ?)");
		for (const [term, tf] of Object.entries(termFrequencies)) {
			insertPosting.run(docId, term, tf);
		}
	}

	/** Delete one round's document (its postings go with it). */
	delete(fileName: string): void {
		this.#runInTransaction(() => {
			const docRow = this.#db.prepare("SELECT id FROM docs WHERE file_name = ?").get(fileName) as
				| { id: number }
				| undefined;
			if (docRow === undefined) return;
			this.#db.prepare("DELETE FROM postings WHERE doc_id = ?").run(docRow.id);
			this.#db.prepare("DELETE FROM docs WHERE file_name = ?").run(fileName);
		});
	}

	/**
	 * Score a keyword query with the frozen Okapi formula, pushed down to
	 * SQL over the query terms (A-3): only (doc, score) rows with score > 0
	 * are materialised, so the heap cost is O(query result), not O(corpus).
	 * The query is tokenized by the frozen `tokenizeBm25`.
	 */
	score(query: string): Map<string, number> {
		const queryTerms = [...new Set(tokenizeBm25(query))];
		const scores = new Map<string, number>();
		if (queryTerms.length === 0) return scores;
		const averageDocumentLength = this.averageDocumentLength;
		if (this.documentCount === 0 || averageDocumentLength === 0) return scores;

		// One statement per query term: idf over the postings' df, joined to
		// the docs' lengths and term frequencies — the exact legacy formula
		// (k1=1.2, b=0.75, idf=log(1+(N-df+0.5)/(df+0.5))) evaluated in SQL.
		const termScoreSql = `
			SELECT d.file_name AS file_name,
				p.tf * ${BM25_K1 + 1} /
					(p.tf + ${BM25_K1} * (1 - ${BM25_B} + ${BM25_B} * (d.length / ?))) AS term_score
			FROM postings p
			JOIN docs d ON d.id = p.doc_id
			WHERE p.term = ? AND p.tf > 0
		`;
		const dfSql = "SELECT COUNT(*) AS n FROM postings WHERE term = ? AND tf > 0";
		for (const term of queryTerms) {
			const df = Number((this.#db.prepare(dfSql).get(term) as { n: number | bigint }).n);
			const idf = Math.log(1 + (this.documentCount - df + 0.5) / (df + 0.5));
			for (const row of this.#db.prepare(termScoreSql).all(averageDocumentLength, term) as Array<{
				file_name: string;
				term_score: number;
			}>) {
				const score = idf * row.term_score;
				scores.set(row.file_name, (scores.get(row.file_name) ?? 0) + score);
			}
		}

		// Drop zero-score documents (the legacy guard `if (score > 0)`).
		for (const [fileName, score] of scores) {
			if (!(score > 0)) scores.delete(fileName);
		}
		return scores;
	}

	/**
	 * Score and normalize with the frozen `normalizeBm25Scores`
	 * (top-10-median sigmoid) — the normalization surface the read path
	 * consumes (unit-004 routes it; A-3 keeps it exactly).
	 */
	scoreNormalized(query: string): Map<string, number> {
		return normalizeBm25Scores(this.score(query));
	}

	#runInTransaction(body: () => void): void {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			body();
			this.#db.exec("COMMIT");
		} catch (err) {
			try {
				this.#db.exec("ROLLBACK");
			} catch {
				/* no open transaction to roll back */
			}
			throw err;
		}
	}
}

function documentFromText(text: string): { termFrequencies: Record<string, number>; length: number } {
	const termFrequencies = Object.create(null) as Record<string, number>;
	let length = 0;
	for (const token of tokenizeBm25(text)) {
		// Null-prototype storage preserves tokens such as "__proto__" as own
		// properties before they are inserted into the SQL postings rows.
		termFrequencies[token] = (termFrequencies[token] ?? 0) + 1;
		length++;
	}
	return { termFrequencies, length };
}

/** Options of {@link openBm25Store}. */
export interface OpenBm25StoreOptions {
	/** Configured host id (`SEMBLR_HOST_ID`), else the machine name is used. */
	configuredHostId?: string;
	/** Machine-name fallback for the host id; defaults to `os.hostname()`. */
	hostname?: string;
	/** fs surface for the rounds-directory creation; defaults to `node:fs`. */
	fsImpl?: Bm25StoreFs;
	/**
	 * Recovery-lock acquisition seam (D-033 concurrency): serializes the
	 * corrupt-artifact discard on `<artifact>.lock`. Defaults to the shared
	 * lockfile protocol; tests inject this to simulate lock contention.
	 */
	recoveryLockAcquire?: RecoveryLockAcquire;
	/**
	 * Busy timeout (ms) applied to every BM25 connection, including read-only
	 * artifact health checks. Defaults to 30s; tests inject a short bound.
	 */
	busyTimeoutMs?: number;
}

/**
 * True when `artifactPath` is a readable SQLite file carrying the complete
 * BM25 schema: docs(id, file_name, length), postings(doc_id, term, tf), and
 * meta(key, value). A missing, unreadable, schema-less, or incompatible file
 * (including a zero-byte file) is not healthy.
 */
function isBm25ArtifactHealthy(artifactPath: string, busyTimeoutMs: number): boolean {
	try {
		const db = new DatabaseSync(artifactPath, { readOnly: true });
		try {
			db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			db.prepare("SELECT id, file_name, length FROM docs LIMIT 0").get();
			db.prepare("SELECT doc_id, term, tf FROM postings LIMIT 0").get();
			db.prepare("SELECT key, value FROM meta LIMIT 0").get();
			return true;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/**
 * Open (creating if needed) the host's own BM25 SQLite artifact
 * `index.bm25.<hostId>.sqlite` and ensure its schema. The rounds directory
 * is created when missing; the rounds directory (not an arbitrary path) is
 * the argument, so the artifact is always the host's own (D-025).
 *
 * Corrupt-artifact tolerance (mirrors the embedding store's recovery shape):
 * a corrupt or wrong-schema existing artifact (unreadable file or an
 * incomplete/incompatible schema) is discarded under the recovery lock with a health re-check under it
 * (D-033 concurrency), and the open is retried once on a fresh empty store;
 * the next write starts from an empty store and the rebuild-from-rounds
 * path (unit-002) is driven by the scan register (D-010). A lock-busy
 * outcome rethrows the original open error.
 */
export function openBm25Store(roundsDir: string, opts: OpenBm25StoreOptions = {}): Bm25Store {
	const fsImpl = opts.fsImpl ?? fs;
	fsImpl.mkdirSync(roundsDir, { recursive: true });
	const ownPath = ownBm25SqlitePath(roundsDir, opts);
	const busyTimeoutMs = opts.busyTimeoutMs ?? DEFAULT_BM25_BUSY_TIMEOUT_MS;
	try {
		if (fsImpl.existsSync(ownPath) && !isBm25ArtifactHealthy(ownPath, busyTimeoutMs)) {
			throw new Error("BM25 SQLite artifact has an incompatible or incomplete schema");
		}
		return new Bm25Store(openAndSchema(ownPath, busyTimeoutMs));
	} catch (err) {
		if (!fsImpl.existsSync(ownPath)) throw err;
		const reason = err instanceof Error ? err.message : String(err);
		const outcome = discardCorruptArtifactGuarded(ownPath, opts.recoveryLockAcquire, (artifactPath) =>
			isBm25ArtifactHealthy(artifactPath, busyTimeoutMs),
		);
		if (outcome === "lock-busy") throw err;
		if (outcome === "discarded") {
			console.warn(
				`Discarding corrupt BM25 SQLite artifact ${ownPath}: ${reason} — ` +
					`treating the store as empty; it will be rebuilt from the round files`,
			);
		}
		return new Bm25Store(openAndSchema(ownPath, busyTimeoutMs));
	}
}

function openAndSchema(ownPath: string, busyTimeoutMs: number): DatabaseSync {
	const db = new DatabaseSync(ownPath);
	try {
		db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
		db.exec(BM25_STORE_SCHEMA);
		return db;
	} catch (err) {
		db.close();
		throw err;
	}
}

/** Meta key marking the one-time legacy JSON import as done. */
const LEGACY_IMPORT_MARKER = "legacyImported";

/** fs surface needed by the BM25 migration paths. */
export interface Bm25MigrationFs {
	existsSync(filePath: string): boolean;
	readFileSync(filePath: string, encoding: BufferEncoding): string;
	readdirSync(dirPath: string): string[];
}

/**
 * One-time legacy JSON import (extension 5.a; D-024 mechanism with a format
 * migration instead of rename, D-c covers both legacy artifact names): when
 * the store carries no import marker and a legacy JSON BM25 artifact is
 * present (`index.bm25.<hostId>.json` first, else `index.bm25.json`), its
 * documents are parsed once and inserted into the store verbatim. Rows and
 * the marker commit as ONE serialized transaction with the marker re-checked
 * inside it (F3): concurrent first writers import exactly once, an
 * interrupted import leaves nothing committed, and an empty import is still
 * marked. The marker makes every later call a no-op — the JSON is never
 * Insert-if-absent precedence (PR-177 R2.F4, unconditional): a legacy row
 * whose filename already carries a round-derived row is skipped — the round
 * files are the truth (D-010), so round-derived rows are never replaced by
 * stale legacy content. On a plain first write the store is empty, so every
 * legacy row is admitted there.
 *
 * parsed again (D-e: this importer path is the sole surviving legacy JSON
 * parser; the runtime reader/writer is deleted in unit-005). The JSON file
 * itself stays on disk (D-b: on-disk data files are an operator action). A
 * source that vanishes or becomes unreadable after candidate selection
 * aborts the import with nothing committed; a later write retries. Invalid
 * JSON is still accepted as an empty import and marked done. Lock contention
 * also aborts without a marker. Returns true when this call performed an
 * import.
 */
export function importLegacyBm25Json(
	store: Bm25Store,
	roundsDir: string,
	opts: {
		configuredHostId?: string;
		hostname?: string;
		fsImpl?: Pick<typeof fs, "existsSync" | "readFileSync">;
	} = {},
): boolean {
	const fsImpl = opts.fsImpl ?? fs;
	// Fast path: the marker makes every call after the first import a no-op
	// (the authoritative re-check lives inside the import transaction).
	if (store.hasMetaKey(LEGACY_IMPORT_MARKER)) return false;
	const { hostId } = resolveHostId({ configuredHostId: opts.configuredHostId, hostname: opts.hostname });
	const candidates = [path.join(roundsDir, `index.bm25.${hostId}.json`), path.join(roundsDir, LEGACY_BM25_FILENAME)];
	try {
		return store.importUnderMarkerOnce(LEGACY_IMPORT_MARKER, () => {
			// Candidate existence and per-host priority belong to the same
			// transaction as the marker re-check and source read/parse. A source
			// that appears while this writer waits is seen before the no-source
			// decision (PR-177 R4.F2).
			const present = candidates.filter((candidate) => fsImpl.existsSync(candidate));
			if (present.length === 0) {
				// No-source first write: the import is marked done anyway, so a
				// legacy JSON that only appears later is never imported (PR-177
				// R2.F2: once-only includes the empty/no-source case).
				return { docs: [], markerValue: "" };
			}
			const candidate = present[0];
			// loadBm25Index reads outside its parse catch: read/vanish errors
			// propagate through this transaction and roll back rows + marker;
			// invalid JSON is accepted as an empty index and still marked.
			const legacy = loadBm25Index(candidate, fsImpl);
			const docs = Object.entries(legacy.documents).map(([fileName, doc]) => ({
				fileName,
				length: doc.length,
				termFrequencies: doc.termFrequencies,
			}));
			// Insert-if-absent (PR-177 R2.F4, the unit-001 precedence,
			// unconditional): a legacy row whose filename already carries a
			// round-derived row is skipped — round-derived rows are never
			// replaced by stale legacy content. On a plain first write the store
			// is empty, so every legacy row is admitted there.
			const admitted = docs.filter((doc) => store.document(doc.fileName) === undefined);
			return { docs: admitted, markerValue: path.basename(candidate) };
		});
	} catch {
		// Lost race: the legacy file was claimed/removed between the existence
		// check and the read, or another first writer holds the write lock —
		// proceed with the store (D-024 semantics). No marker was committed,
		// so a later write retries the import.
		return false;
	}
}

/**
 * Rebuild the store from the round files (extension 5.a; BM25 is derivable,
 * unlike the embedding index): standalone rebuilds replace the whole document
 * set in ONE transaction (D-010: the DB is a derived cache, never the source
 * of truth). Recovery mode scans outside the write transaction and uses
 * generation-checked rescan/merge short transactions so concurrent writer rows
 * survive while historical rows are restored. Unreadable round files are
 * skipped and, when the caller passes `onUnreadableRound`, reported through it
 * (PR-177 F7: the standalone rebuild script restores its pre-#159 per-round
 * stderr warnings); artifact-shaped files (`index*`) and non-JSON files are
 * excluded exactly like the legacy scan. Returns the number of documents in
 * the committed scan.
 */
export function rebuildBm25StoreFromRounds(
	store: Bm25Store,
	roundsDir: string,
	opts: {
		fsImpl?: Bm25MigrationFs;
		/**
		 * PR-177 F7: called once per round file that could not be read or
		 * parsed during the rebuild (fileName + reason). The standalone
		 * rebuild script wires it to stderr; callers that pass nothing keep
		 * the silent skip.
		 */
		onUnreadableRound?: (fileName: string, reason: string) => void;
		/**
		 * Recovery mode: use generation-check-and-retry/rescan-merge instead
		 * of the former skip-on-nonempty guard. The legacy option name is
		 * retained for caller compatibility. Default false (standalone
		 * rebuild scripts keep unconditional replace semantics).
		 */
		emptyGuarded?: boolean;
	} = {},
): number {
	const fsImpl = opts.fsImpl ?? fs;
	const scan = (): Array<{ fileName: string; text: string }> =>
		scanBm25RoundFiles(fsImpl, roundsDir, opts.onUnreadableRound);
	if (opts.emptyGuarded) return store.rebuildFromScan(scan);
	const docs = scan();
	store.rebuild(docs);
	return docs.length;
}

type Bm25RoundScanOptions = {
	fsImpl?: Bm25MigrationFs;
	onUnreadableRound?: (fileName: string, reason: string) => void;
};

function scanBm25RoundFiles(
	fsImpl: Bm25MigrationFs,
	roundsDir: string,
	onUnreadableRound?: (fileName: string, reason: string) => void,
): Array<{ fileName: string; text: string }> {
	if (!fsImpl.existsSync(roundsDir)) return [];
	const roundFileNames = fsImpl
		.readdirSync(roundsDir)
		.filter((file) => file.endsWith(".json") && !file.startsWith("index"));
	const docs: Array<{ fileName: string; text: string }> = [];
	for (const fileName of roundFileNames) {
		try {
			const round = JSON.parse(fsImpl.readFileSync(path.join(roundsDir, fileName), "utf-8")) as RoundData;
			docs.push({ fileName, text: roundTextForBm25(round) });
		} catch (error) {
			// The unreadable round is skipped — the rebuild proceeds with the
			// remaining rounds — and reported when the caller passes a warning
			// seam (PR-177 F7).
			onUnreadableRound?.(fileName, error instanceof Error ? error.message : String(error));
		}
	}
	return docs;
}

/** Shared opener reconciliation: empty stores use recovery; non-empty stores merge only missing coverage. */
function reconcileBm25RoundCoverage(store: Bm25Store, roundsDir: string, opts: Bm25RoundScanOptions = {}): void {
	const fsImpl = opts.fsImpl ?? fs;
	if (store.documentCount === 0) {
		rebuildBm25StoreFromRounds(store, roundsDir, { ...opts, fsImpl, emptyGuarded: true });
		return;
	}
	store.reconcileFromScan(() => scanBm25RoundFiles(fsImpl, roundsDir, opts.onUnreadableRound));
}

/**
 * Load the store for reading with the read path's absent/corrupt rebuild
 * semantics (unit-004): the legacy `loadOrRebuildBm25Index` rebuilt an
 * in-memory index whenever the on-disk artifact was absent, empty, or
 * corrupt. The store preserves that shape —
 *
 * - no artifact on disk → open, rebuild from the round files, serve the
 *   rebuilt store (the next write persists it through the journal);
 * - corrupt artifact → `openBm25Store` discards it under the recovery lock
 *   and retries empty; the read load rebuilds from rounds and queries
 *   immediately work;
 * - a complete healthy artifact serves as-is; incomplete non-empty coverage is
 *   reconciled from readable round files through the generation-checked merge.
 */
export function loadOrRebuildBm25StoreForRead(
	roundsDir: string,
	opts: OpenBm25StoreOptions & {
		fsImpl?: Pick<typeof fs, "existsSync" | "mkdirSync" | "readdirSync" | "readFileSync">;
	} = {},
): Bm25Store {
	const fsImpl = opts.fsImpl ?? fs;
	const store = openBm25Store(roundsDir, opts);
	reconcileBm25RoundCoverage(store, roundsDir, { ...opts, fsImpl });
	return store;
}

/**
 * Consumer entry for the BM25 write paths (unit-003): open the host's own
 * store and run the one-time legacy JSON import as part of the first write.
 * Every BM25 write consumer routes through this — the import marker makes
 * later calls a no-op, so a host with no legacy JSON pays only the open.
 * Own-artifact only by construction (D-025): the argument is the rounds
 * directory, never an artifact path.
 *
 * Recovery state (PR-177 R3.F1): the opener explicitly handles the absent,
 * empty, and corrupt artifact — `openBm25Store` discards a corrupt artifact
 * under the recovery guard (D-033), and an absent or empty store is recovered
 * from the round files BEFORE the incremental upsert. Recovery scans outside
 * the write transaction and uses generation-check-and-retry/rescan-merge, so
 * a concurrent writer's committed rows survive while historical rows are
 * restored. Round-derived rows replace matching filenames; other concurrent
 * writer rows are preserved. The legacy import then runs insert-if-absent —
 * it fills only filenames with no round-derived row. A complete, healthy,
 * non-empty artifact skips recovery; incomplete coverage is reconciled first.
 */
export function openBm25StoreWithImport(
	roundsDir: string,
	opts: OpenBm25StoreOptions & {
		fsImpl?: Pick<typeof fs, "existsSync" | "mkdirSync" | "readFileSync" | "readdirSync">;
	} = {},
): Bm25Store {
	const fsImpl = opts.fsImpl ?? fs;
	const store = openBm25Store(roundsDir, opts);
	reconcileBm25RoundCoverage(store, roundsDir, { ...opts, fsImpl });
	importLegacyBm25Json(store, roundsDir, { ...opts, fsImpl });
	return store;
}
