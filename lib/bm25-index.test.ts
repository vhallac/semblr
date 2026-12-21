import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { buildBm25Index, loadBm25Index, normalizeBm25Scores, scoreBm25Query, tokenizeBm25 } from "./bm25-index.ts";

function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "semblr-bm25-"));
}

describe("bm25 index", () => {
	it("stems plural words ending in ies to y", () => {
		expect(tokenizeBm25("queries")).toEqual(["query"]);
	});

	it("normalizes scores with a sigmoid scaled by the median top score", () => {
		const normalized = normalizeBm25Scores(
			new Map([
				["low.json", 1],
				["middle.json", 2],
				["high.json", 4],
			]),
		);

		expect(normalized.get("low.json")).toBeCloseTo(1 / (1 + Math.exp(-0.5)));
		expect(normalized.get("middle.json")).toBeCloseTo(1 / (1 + Math.exp(-1)));
		expect(normalized.get("high.json")).toBeCloseTo(1 / (1 + Math.exp(-2)));
	});

	it("scores exact identifier matches higher than unrelated text", () => {
		const index = buildBm25Index([
			{
				fileName: "exact.json",
				text: "Debug get_round_details failing for rounds/abc.json in the native tool registry.",
			},
			{
				fileName: "conceptual.json",
				text: "Discussed semantic retrieval and long running context memory.",
			},
		]);

		const scores = scoreBm25Query(index, "get_round_details rounds/abc.json");

		expect(scores.get("exact.json")).toBeGreaterThan(0);
		expect(scores.get("exact.json")).toBeGreaterThan(scores.get("conceptual.json") ?? 0);
	});
});

describe("bm25 prototype-chain hygiene (PR !131)", () => {
	it("indexes the token 'constructor' as a numeric frequency, not the inherited function", () => {
		// `tf[token] ?? 0` resolved through the prototype chain: for the token
		// "constructor" it produced "function Object() { [native code] }1".
		const doc = buildBm25Index([{ fileName: "a.json", text: "constructor constructor field" }]).documents["a.json"];
		expect(doc.termFrequencies.constructor).toBe(2);
	});

	// The retained parser (D-e — the one-time importer's sole JSON parser)
	// validates a persisted index containing the token 'constructor'. The
	// runtime JSON writer was retired (issue #159 unit-005); the fixture is
	// written directly.
	it("a persisted index containing the token 'constructor' still validates on load", () => {
		const dir = tmpDir();
		const file = path.join(dir, "index.bm25.json");
		const index = buildBm25Index([{ fileName: "a.json", text: "constructor constructor" }]);
		fs.writeFileSync(file, JSON.stringify(index));
		const loaded = loadBm25Index(file);
		expect(Object.keys(loaded.documents)).toEqual(["a.json"]);
		expect(loaded.documents["a.json"].termFrequencies.constructor).toBe(2);
	});
});
