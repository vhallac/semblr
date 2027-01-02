import { describe, expect, it } from "vitest";
import {
	assertVectorBlobSchema,
	decodeVectorBlob,
	encodeVectorBlob,
	findVectorBlobColumn,
	hasVectorBlobColumn,
	isVectorBlobSchema,
	parseVectorJson,
	vectorBlobFromValue,
} from "./index-sqlite-vector.ts";

describe("shared SQLite derived-vector codec and schema", () => {
	it("uses four-byte little-endian float32 lanes and direct decode", () => {
		const encoded = encodeVectorBlob([1, -2.5, 0.5]);
		expect(Buffer.from(encoded).toString("hex")).toBe("0000803f000020c00000003f");
		expect(decodeVectorBlob(encoded)).toEqual([1, -2.5, 0.5]);
		expect(decodeVectorBlob(new Uint8Array())).toEqual([]);
	});

	it("rejects a malformed derived value whose byte length is not divisible by four", () => {
		expect(() => decodeVectorBlob(new Uint8Array([0, 0, 0]))).toThrow(
			"malformed vector_blob: byte length is not divisible by four",
		);
	});

	it("recognizes and validates the nullable BLOB schema", () => {
		const columns = [{ name: "vector_blob", type: "BLOB", notnull: 0 }];
		expect(findVectorBlobColumn(columns)).toEqual(columns[0]);
		expect(hasVectorBlobColumn(columns)).toBe(true);
		expect(isVectorBlobSchema(columns[0])).toBe(true);
		expect(() => assertVectorBlobSchema(columns)).not.toThrow();
		expect(hasVectorBlobColumn([{ name: "vector", type: "TEXT", notnull: 1 }])).toBe(false);
		expect(() => assertVectorBlobSchema([{ ...columns[0], notnull: 1 }])).toThrow(
			"vector_blob must be a nullable BLOB column",
		);
	});

	it("parses original JSON and normalizes SQLite byte values", () => {
		expect(parseVectorJson("[1,-2.5,0.5]")).toEqual([1, -2.5, 0.5]);
		expect(vectorBlobFromValue(null)).toBeNull();
		const bytes = new Uint8Array([0, 0, 128, 63]);
		expect(vectorBlobFromValue(bytes)).toBe(bytes);
		expect(vectorBlobFromValue(bytes.buffer)).toEqual(bytes);
		expect(() => vectorBlobFromValue("not bytes")).toThrow("malformed vector_blob: expected bytes or NULL");
	});
});
