import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeContentHash } from "./hash.ts";
import {
	encodeVectorIndexLine,
	findStaleContentMatches,
	indexRoundFileFromPath,
	splitVectorIndexMetadata,
} from "./index-io.ts";

let tempDir = "";

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "semblr-index-io-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("index I/O helpers", () => {
	it("round-trips a vector row through the legacy CSV codec", () => {
		// The codec is the write-side counterpart of the A-2 importer's parse:
		// base64url vector, right-to-left metadata columns (issue #158 unit-010 —
		// the general CSV reader/writer is retired; the importer's fixtures and
		// the importer itself still use this format).
		const line = encodeVectorIndexLine([0.5, 1], "round.json:prompt", "m1", "hash-1");

		const firstComma = line.indexOf(",");
		const vector = JSON.parse(Buffer.from(line.slice(0, firstComma), "base64url").toString("utf-8"));
		const { filePath, model, embeddingInputHash } = splitVectorIndexMetadata(line.slice(firstComma + 1));

		expect(vector).toEqual([0.5, 1]);
		expect(filePath).toBe("round.json:prompt");
		expect(model).toBe("m1");
		expect(embeddingInputHash).toBe("hash-1");
	});

	it("keeps the round-file helper correct for labeled paths", () => {
		expect(indexRoundFileFromPath("dir/one.json:prompt")).toBe("dir/one.json");
		expect(indexRoundFileFromPath("dir/one.json:response")).toBe("dir/one.json");
		expect(indexRoundFileFromPath("dir/one.json:round")).toBe("dir/one.json");
	});

	it("finds stale round files by content hash and skips corrupt/current files", () => {
		const roundFile = `${computeContentHash("Prompt", "Response")}.json`;
		fs.writeFileSync(
			path.join(tempDir, roundFile),
			JSON.stringify({ userPrompt: "Prompt", responseSequence: "Response" }),
		);
		fs.writeFileSync(
			path.join(tempDir, "stale.json"),
			JSON.stringify({ userPrompt: "Prompt", responseSequence: "Response" }),
		);
		fs.writeFileSync(
			path.join(tempDir, "other.json"),
			JSON.stringify({ userPrompt: "Prompt", responseSequence: "Different" }),
		);
		fs.writeFileSync(path.join(tempDir, "bad.json"), "not json");
		fs.writeFileSync(
			path.join(tempDir, "index.json"),
			JSON.stringify({ userPrompt: "Prompt", responseSequence: "Response" }),
		);

		expect(findStaleContentMatches(tempDir, roundFile)).toEqual(["stale.json"]);
	});
});
