import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeBm25Scores, tokenizeBm25 } from "./bm25-index.ts";
import { resolveHostId } from "./host-id.ts";
import { discardCorruptArtifactGuarded, type RecoveryLockAcquire } from "./index-sqlite-recovery.ts";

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
		const termFrequencies: Record<string, number> = {};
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
			const findDocId = this.#db.prepare("SELECT id FROM docs WHERE file_name = ?");
			const deletePostingsOf = this.#db.prepare("DELETE FROM postings WHERE doc_id = ?");
			const deleteDoc = this.#db.prepare("DELETE FROM docs WHERE file_name = ?");
			const insertDoc = this.#db.prepare("INSERT INTO docs (file_name, length) VALUES (?, ?)");
			const insertPosting = this.#db.prepare("INSERT INTO postings (doc_id, term, tf) VALUES (?, ?, ?)");
			for (const doc of docs) {
				const existing = findDocId.get(doc.fileName) as { id: number } | undefined;
				if (existing !== undefined) {
					deletePostingsOf.run(existing.id);
					deleteDoc.run(doc.fileName);
				}
				const { termFrequencies, length } = documentFromText(doc.text);
				const inserted = insertDoc.run(doc.fileName, length);
				const docId = Number(inserted.lastInsertRowid);
				for (const [term, tf] of Object.entries(termFrequencies)) {
					insertPosting.run(docId, term, tf);
				}
			}
		});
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
	const termFrequencies: Record<string, number> = {};
	let length = 0;
	for (const token of tokenizeBm25(text)) {
		// Own-property semantics — the "constructor" prototype-chain hazard
		// that corrupted the legacy JSON index (PR !131) cannot arise here:
		// the frequencies are counted into SQL rows, not a JS object.
		termFrequencies[token] = (Object.hasOwn(termFrequencies, token) ? termFrequencies[token] : 0) + 1;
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
}

/**
 * True when `artifactPath` is a readable SQLite file carrying the BM25
 * store's `docs` table — the store's corrupt-artifact predicate. A missing,
 * unreadable, or schema-less file (including a zero-byte file) is not
 * healthy.
 */
function isBm25ArtifactHealthy(artifactPath: string): boolean {
	try {
		const db = new DatabaseSync(artifactPath, { readOnly: true });
		try {
			db.prepare("SELECT COUNT(*) AS n FROM docs").get();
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
 * a corrupt existing artifact (unreadable file, or no `docs` table) is
 * discarded under the recovery lock with a health re-check under it
 * (D-033 concurrency), and the open is retried once on a fresh empty store;
 * the next write starts from an empty store and the rebuild-from-rounds
 * path (unit-002) is driven by the scan register (D-010). A lock-busy
 * outcome rethrows the original open error.
 */
export function openBm25Store(roundsDir: string, opts: OpenBm25StoreOptions = {}): Bm25Store {
	const fsImpl = opts.fsImpl ?? fs;
	fsImpl.mkdirSync(roundsDir, { recursive: true });
	const ownPath = ownBm25SqlitePath(roundsDir, opts);
	try {
		return new Bm25Store(openAndSchema(ownPath));
	} catch (err) {
		if (!fsImpl.existsSync(ownPath) || isBm25ArtifactHealthy(ownPath)) throw err;
		const reason = err instanceof Error ? err.message : String(err);
		const outcome = discardCorruptArtifactGuarded(ownPath, opts.recoveryLockAcquire);
		if (outcome === "lock-busy") throw err;
		if (outcome === "discarded") {
			console.warn(
				`Discarding corrupt BM25 SQLite artifact ${ownPath}: ${reason} — ` +
					`treating the store as empty; it will be rebuilt from the round files`,
			);
		}
		return new Bm25Store(openAndSchema(ownPath));
	}
}

function openAndSchema(ownPath: string): DatabaseSync {
	const db = new DatabaseSync(ownPath);
	db.exec(BM25_STORE_SCHEMA);
	return db;
}
