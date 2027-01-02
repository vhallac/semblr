/**
 * Shared codec and schema primitives for SQLite index vectors.
 *
 * Issue #181 stores the original vector as JSON and, on expanded artifacts,
 * also stores a derived little-endian float32 BLOB. Read paths select the derived
 * representation for expanded artifacts and retain JSON decoding for legacy
 * JSON-only artifacts; this module provides the shared representation and schema rules.
 */

export interface SqliteColumnInfo {
	name?: unknown;
	type?: unknown;
	notnull?: unknown;
}

/** Find the optional derived-vector column in an index_rows schema. */
export function findVectorBlobColumn(columns: readonly SqliteColumnInfo[]): SqliteColumnInfo | undefined {
	return columns.find((column) => column.name === "vector_blob");
}

/** Whether an artifact has the optional derived-vector column. */
export function hasVectorBlobColumn(columns: readonly SqliteColumnInfo[]): boolean {
	return findVectorBlobColumn(columns) !== undefined;
}

/** Whether a vector_blob column has the required nullable BLOB shape. */
export function isVectorBlobSchema(column: SqliteColumnInfo | undefined): boolean {
	return column !== undefined && String(column.type).toUpperCase() === "BLOB" && Number(column.notnull) === 0;
}

/** Reject an invalid derived-vector column while allowing an old JSON-only schema. */
export function assertVectorBlobSchema(columns: readonly SqliteColumnInfo[]): void {
	const column = findVectorBlobColumn(columns);
	if (column !== undefined && !isVectorBlobSchema(column)) {
		throw new Error("vector_blob must be a nullable BLOB column");
	}
}

/**
 * Encode a JSON vector as consecutive four-byte little-endian float32 lanes.
 * Empty vectors have zero bytes.
 */
export function encodeVectorBlob(vector: readonly number[]): Uint8Array {
	if (!Array.isArray(vector)) throw new Error("malformed nonempty vector: expected an array");
	const bytes = Buffer.alloc(vector.length * 4);
	for (let index = 0; index < vector.length; index++) {
		const value = vector[index];
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new Error(`malformed nonempty vector at lane ${index}`);
		}
		const lane = Math.fround(value);
		if (!Number.isFinite(lane)) throw new Error(`vector lane ${index} is outside float32 range`);
		bytes.writeFloatLE(lane, index * 4);
	}
	return bytes;
}

/** Decode lanes directly; no JSON or base64 representation is involved. */
export function decodeVectorBlob(blob: Uint8Array): number[] {
	if (!(blob instanceof Uint8Array)) throw new Error("malformed vector_blob: expected bytes");
	if (blob.byteLength % 4 !== 0) throw new Error("malformed vector_blob: byte length is not divisible by four");
	const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
	const vector: number[] = [];
	for (let offset = 0; offset < blob.byteLength; offset += 4) vector.push(view.getFloat32(offset, true));
	return vector;
}

/** Parse the original JSON vector stored in an index row. */
export function parseVectorJson(value: unknown): number[] {
	if (typeof value !== "string") throw new Error("malformed nonempty vector: expected JSON text");
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (error) {
		throw new Error("malformed nonempty vector: invalid JSON", { cause: error });
	}
	if (!Array.isArray(parsed)) throw new Error("malformed nonempty vector: expected a JSON array");
	return parsed as number[];
}

/** Normalize the SQLite byte representations accepted for vector_blob. */
export function vectorBlobFromValue(value: unknown): Uint8Array | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	throw new Error("malformed vector_blob: expected bytes or NULL");
}

/** Decode a full-row vector using the artifact's schema-selected representation. */
export function decodeVectorRow(row: { vector?: unknown; vector_blob?: unknown }, hasVectorBlob: boolean): number[] {
	if (!hasVectorBlob) return parseVectorJson(row.vector);
	const blob = vectorBlobFromValue(row.vector_blob);
	if (blob === null) throw new Error("missing required vector_blob");
	return decodeVectorBlob(blob);
}
