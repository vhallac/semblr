import { describe, expect, it } from "vitest";
import { describeShardSet } from "./index-shards.ts";

describe("describeShardSet", () => {
	it("lists the shard file names", () => {
		expect(describeShardSet(["/rounds/index.host-a", "/rounds/index.host-b"])).toBe("index.host-a, index.host-b");
	});

	it("labels an empty shard set", () => {
		expect(describeShardSet([])).toBe("none (empty shard set)");
	});
});
