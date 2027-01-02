import { describe, expect, it } from "vitest";
import { createRoundFilePath } from "./hash.ts";
import {
	applyMessageEndToState,
	buildAgentEndChainEntry,
	buildAgentEndEmbeddingTexts,
	buildAgentEndRoundData,
	buildAgentEndRoundFile,
	buildAgentEndToolSummary,
	buildPromptEmbeddingInput,
	cleanPromptNoise,
	DEFAULT_PROMPT_NOISE_CLEANUP,
	deriveRoundFile,
	embeddingMaxTokensToResponseBytes,
	extractAgentEndResponseText,
	extractAgentEndUserPrompt,
	extractAndStripFollowupMarker,
	getAgentEndParentId,
	getRelatedParentIdFromGroup,
	hashEmbeddingInput,
	isPromptOnlyRound,
	type MessageEndProcessingState,
	readAndClearFollowupFlag,
} from "./round-capture.ts";
import type { ToolCallDetail } from "./round-data.ts";

describe("extractAndStripFollowupMarker", () => {
	it("returns cleaned text and needsFollowup=true when marker is present", () => {
		const result = extractAndStripFollowupMarker("The capital is Paris.\n\nround_needs_followup");
		expect(result.needsFollowup).toBe(true);
		expect(result.cleanedText).toBe("The capital is Paris.");
	});

	it("returns original text and needsFollowup=false when marker is absent", () => {
		const result = extractAndStripFollowupMarker("The capital is Paris.");
		expect(result.needsFollowup).toBe(false);
		expect(result.cleanedText).toBe("The capital is Paris.");
	});

	it("trims trailing whitespace after stripping the marker", () => {
		const result = extractAndStripFollowupMarker("The capital is Paris.  \n\nround_needs_followup");
		expect(result.needsFollowup).toBe(true);
		expect(result.cleanedText).toBe("The capital is Paris.");
	});

	it("does not match marker mid-text", () => {
		const result = extractAndStripFollowupMarker("round_needs_followup is a marker\nThe capital is Paris.");
		expect(result.needsFollowup).toBe(false);
		expect(result.cleanedText).toBe("round_needs_followup is a marker\nThe capital is Paris.");
	});

	it("handles empty string", () => {
		const result = extractAndStripFollowupMarker("");
		expect(result.needsFollowup).toBe(false);
		expect(result.cleanedText).toBe("");
	});

	it("handles marker without leading newline (when response ends with it)", () => {
		const result = extractAndStripFollowupMarker("some textround_needs_followup");
		expect(result.needsFollowup).toBe(false);
		expect(result.cleanedText).toBe("some textround_needs_followup");
	});
});

describe("readAndClearFollowupFlag", () => {
	it("returns null when file does not exist", () => {
		const fsMock = {
			existsSync: () => false,
			readFileSync: () => "",
			writeFileSync: () => {},
			renameSync: () => {},
		};
		expect(readAndClearFollowupFlag("/nonexistent.json", fsMock)).toBeNull();
	});

	it("returns null when file has no needsFollowup flag", () => {
		const fsMock = {
			existsSync: () => true,
			readFileSync: () => JSON.stringify({ userPrompt: "hi", responseSequence: "hello" }),
			writeFileSync: () => {},
			renameSync: () => {},
		};
		expect(readAndClearFollowupFlag("/file.json", fsMock)).toBeNull();
	});

	it("returns the round data without clearing the flag", () => {
		let writeCalled = false;
		const fsMock = {
			existsSync: () => true,
			readFileSync: () => JSON.stringify({ userPrompt: "hi", responseSequence: "hello", needsFollowup: true }),
			writeFileSync: () => {
				writeCalled = true;
			},
			renameSync: () => {},
		};
		const result = readAndClearFollowupFlag("/file.json", fsMock);
		expect(result).not.toBeNull();
		expect(result?.userPrompt).toBe("hi");
		expect(result?.responseSequence).toBe("hello");
		expect(result?.needsFollowup).toBe(true);
		expect(writeCalled).toBe(false);
	});

	it("returns null when file has invalid JSON", () => {
		const fsMock = {
			existsSync: () => true,
			readFileSync: () => "not valid json",
			writeFileSync: () => {},
			renameSync: () => {},
		};
		expect(readAndClearFollowupFlag("/file.json", fsMock)).toBeNull();
	});
});

describe("extractAgentEndUserPrompt", () => {
	it("returns cached prompt when provided", () => {
		expect(extractAgentEndUserPrompt("cached prompt")).toBe("cached prompt");
	});

	it("extracts from messages when no cached prompt", () => {
		const messages = [
			{ role: "assistant", content: "hi" },
			{ role: "user", content: "hello there" },
		];
		expect(extractAgentEndUserPrompt(null, messages)).toBe("hello there");
	});

	it("extracts from array content in messages", () => {
		const messages = [
			{
				role: "user",
				content: [
					{ type: "text", text: "hello" },
					{ type: "text", text: "world" },
				],
			},
		];
		expect(extractAgentEndUserPrompt(null, messages)).toBe("hello world");
	});

	it("returns empty string when no prompt or messages", () => {
		expect(extractAgentEndUserPrompt(null)).toBe("");
	});

	it("returns empty string when no user messages found", () => {
		const messages = [{ role: "assistant", content: "hi" }];
		expect(extractAgentEndUserPrompt(null, messages)).toBe("");
	});
});

describe("extractAgentEndResponseText", () => {
	it("joins accumulated text", () => {
		expect(extractAgentEndResponseText(["Hello", "World"])).toBe("Hello\n\nWorld");
	});

	it("extracts from messages when no accumulated text", () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: "response text" },
		];
		expect(extractAgentEndResponseText([], messages)).toBe("response text");
	});

	it("extracts from array content in messages", () => {
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "text", text: "hello" },
					{ type: "text", text: "world" },
				],
			},
		];
		expect(extractAgentEndResponseText([], messages)).toBe("hello world");
	});

	it("returns empty string when nothing available", () => {
		expect(extractAgentEndResponseText([])).toBe("");
	});

	// Bug #94: thinking-only messages fallback path must not return empty
	it("extracts from messages with only thinking blocks", () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{
				role: "assistant",
				content: [{ type: "thinking", text: "Let me reason about this carefully..." }],
			},
		];
		expect(extractAgentEndResponseText([], messages)).toBe(
			"[thinking] Let me reason about this carefully... [/thinking]",
		);
	});
});

describe("buildAgentEndToolSummary", () => {
	it("formats with tool count", () => {
		expect(buildAgentEndToolSummary(3, ["bash", "edit", "read"])).toBe("3 tools (bash, edit, read)");
	});

	it("formats discussion-only", () => {
		expect(buildAgentEndToolSummary(0, [])).toBe("0 tools (discussion)");
	});
});

describe("buildAgentEndChainEntry", () => {
	it("builds a chain entry", () => {
		const entry = buildAgentEndChainEntry("round.json", "prompt", "response", 1, ["bash"]);
		expect(entry.fileName).toBe("round.json");
		expect(entry.userPrompt).toBe("prompt");
		expect(entry.responseSequence).toBe("response");
		expect(entry.toolSummary).toBe("1 tools (bash)");
	});
});

describe("getAgentEndParentId", () => {
	it("returns null for chain shorter than 2", () => {
		expect(getAgentEndParentId([])).toBeNull();
		expect(getAgentEndParentId([{ fileName: "a.json" }])).toBeNull();
	});

	it("returns second-to-last filename for longer chains", () => {
		const chain = [{ fileName: "a.json" }, { fileName: "b.json" }, { fileName: "c.json" }];
		expect(getAgentEndParentId(chain)).toBe("b.json");
	});
});

describe("embeddingMaxTokensToResponseBytes", () => {
	it("preserves the existing 8K-token clipping default", () => {
		expect(embeddingMaxTokensToResponseBytes(8000)).toBe(24000);
	});

	it("converts configured embedding max tokens into the response byte clip budget", () => {
		expect(embeddingMaxTokensToResponseBytes(1234)).toBe(3702);
	});
});

describe("buildAgentEndEmbeddingTexts", () => {
	it("combines prompt and clipped response", () => {
		const result = buildAgentEndEmbeddingTexts("What is 2+2?", "4");
		expect(result.clippedResponse).toBe("4");
		expect(result.combinedText).toBe("What is 2+2?\n\n4");
	});

	it("strips REDACTED markers", () => {
		const response = "Before[Tool call REDACTED: expand]\nAfter[REDACTED: something]\nDone";
		const result = buildAgentEndEmbeddingTexts("prompt", response);
		expect(result.clippedResponse).not.toContain("REDACTED");
		expect(result.clippedResponse).toContain("Before");
		expect(result.clippedResponse).toContain("After");
		expect(result.clippedResponse).toContain("Done");
	});

	it("clips response to maxResponseBytes", () => {
		const longResponse = "x".repeat(50000);
		const result = buildAgentEndEmbeddingTexts("prompt", longResponse, 100);
		expect(Buffer.byteLength(result.clippedResponse, "utf-8")).toBeLessThanOrEqual(120);
	});
});

describe("hashEmbeddingInput / buildPromptEmbeddingInput (issue #106 migration stamp)", () => {
	it("hashes text deterministically and distinctly (sha256 base64url)", () => {
		expect(hashEmbeddingInput("abc")).toBe(hashEmbeddingInput("abc"));
		expect(hashEmbeddingInput("abc")).not.toBe(hashEmbeddingInput("abd"));
		expect(hashEmbeddingInput("abc")).toMatch(/^[A-Za-z0-9_-]+$/);
	});

	it("buildPromptEmbeddingInput returns cleaned full text and its hash", () => {
		const noisy = `explain\n${"-".repeat(500)}\nend`;
		const { text, hash } = buildPromptEmbeddingInput(noisy);
		expect(text).toContain("[REPEAT: '-'");
		expect(hash).toBe(hashEmbeddingInput(text));
	});

	it("respects custom noise options", () => {
		const noisy = `explain\n${"-".repeat(500)}\nend`;
		const noCollapse = buildPromptEmbeddingInput(noisy, { fenceMaxChars: 600, jsonMaxChars: 600, repeatMaxChars: 0 });
		expect(noCollapse.text).toBe(noisy);
		expect(noCollapse.hash).toBe(hashEmbeddingInput(noisy));
	});
});

describe("buildPromptEmbeddingInput prompt clip (issue #107 F4)", () => {
	it("clips the cleaned prompt to the budget and hashes the exact final input", () => {
		// Varied prose: cleanup is a no-op here (no fences, JSON, or repeat runs), so
		// the clip is the only transform — and the hash stamps the exact clipped input.
		const raw = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
		const { text, hash } = buildPromptEmbeddingInput(raw, DEFAULT_PROMPT_NOISE_CLEANUP, 100);
		expect(text).toBe(raw.slice(0, 100));
		expect(hash).toBe(hashEmbeddingInput(text));
	});

	it("runs cleanup BEFORE the clip: collapsed noise keeps the prompt under budget (tail survives)", () => {
		// The legacy convention clipped the RAW prompt; the restored convention cleans
		// first, so a prompt whose noise collapses under the budget keeps its whole
		// cleaned text — the budget never cuts the meaningful tail.
		const fenceBody = Array.from({ length: 100 }, (_, i) => `line-${i} = ${i};`).join("\n");
		const raw = `Analyze this:\n\`\`\`ts\n${fenceBody}\n\`\`\`\nConcluding sentence.`;
		const budget = 400;
		expect(raw.length).toBeGreaterThan(budget);
		const cleaned = cleanPromptNoise(raw);
		expect(cleaned.length).toBeLessThanOrEqual(budget);
		const { text, hash } = buildPromptEmbeddingInput(raw, DEFAULT_PROMPT_NOISE_CLEANUP, budget);
		expect(text).toBe(cleaned);
		expect(text.endsWith("Concluding sentence.")).toBe(true);
		expect(hash).toBe(hashEmbeddingInput(text));
	});

	it("clips AFTER cleanup when the cleaned text still exceeds the budget", () => {
		// High-entropy prose is not collapsible noise: the clip is what bounds it
		// (the F4 concern — unbounded embedding inputs for cleanup-proof prompts).
		const raw = Array.from({ length: 2000 }, (_, i) => `word${i}`).join(" ");
		const budget = 500;
		const { text, hash } = buildPromptEmbeddingInput(raw, DEFAULT_PROMPT_NOISE_CLEANUP, budget);
		expect(text).toBe(cleanPromptNoise(raw).slice(0, budget));
		expect(text.length).toBe(budget);
		expect(hash).toBe(hashEmbeddingInput(text));
	});

	it("leaves under-budget prompts untouched and hashes them verbatim", () => {
		const raw = "a short prompt";
		const { text, hash } = buildPromptEmbeddingInput(raw, DEFAULT_PROMPT_NOISE_CLEANUP, 8000);
		expect(text).toBe(raw);
		expect(hash).toBe(hashEmbeddingInput(raw));
	});

	it("treats a non-positive budget as clip disabled (noise-option convention)", () => {
		const raw = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
		const { text, hash } = buildPromptEmbeddingInput(raw, DEFAULT_PROMPT_NOISE_CLEANUP, 0);
		expect(text).toBe(raw);
		expect(hash).toBe(hashEmbeddingInput(raw));
	});
});

describe("cleanPromptNoise", () => {
	it("leaves small fences and plain prose untouched", () => {
		const prompt = "Fix this:\n```ts\nconst a = 1;\n```\nthen run tests.";
		expect(cleanPromptNoise(prompt)).toBe(prompt);
	});

	it("collapses a large code fence to a placeholder with lang and first/last line", () => {
		const body = Array.from({ length: 50 }, (_, i) => `line-${i} = ${i};`).join("\n");
		const prompt = `Intro text here.\n\n\`\`\`python\n${body}\n\`\`\`\n\nOutro.`;
		const cleaned = cleanPromptNoise(prompt, { fenceMaxChars: 100, jsonMaxChars: 0, repeatMaxChars: 200 });
		expect(cleaned).toContain("Intro text here.");
		expect(cleaned).toContain("Outro.");
		expect(cleaned).toContain("[CODE_BLOCK: ~");
		expect(cleaned).toContain("python");
		expect(cleaned).toContain('first line: "line-0 = 0;"');
		expect(cleaned).toContain('last line: "line-49 = 49;"');
		expect(cleaned).not.toContain("line-25");
	});

	it("falls back to plain when the fence info is not a language token", () => {
		const body = "x".repeat(400);
		const cleaned = cleanPromptNoise(`\`\`\`[\n${body}\n\`\`\``, {
			fenceMaxChars: 100,
			jsonMaxChars: 0,
			repeatMaxChars: 200,
		});
		expect(cleaned).toContain("[CODE_BLOCK: ~401 chars, plain,");
	});

	it("collapses a tilde fence and clips long placeholder lines", () => {
		const body = `start ${"y".repeat(200)}\n${"z".repeat(200)} end`;
		const cleaned = cleanPromptNoise(`before\n~~~ruby\n${body}\n~~~\nafter`, {
			fenceMaxChars: 50,
			jsonMaxChars: 0,
			repeatMaxChars: 200,
		});
		expect(cleaned).toContain("ruby");
		expect(cleaned).toContain('first line: "start');
		expect(cleaned).toContain("last line: ");
		expect(cleaned).not.toContain("y".repeat(200));
	});

	it("leaves an unterminated fence alone", () => {
		const body = Array.from({ length: 40 }, (_, i) => `value-${i} = ${i * 7};`).join("\n");
		const prompt = `prose\n\`\`\`ts\n${body}`;
		expect(cleanPromptNoise(prompt, { fenceMaxChars: 100, jsonMaxChars: 0, repeatMaxChars: 200 })).toBe(prompt);
	});

	it("collapses a large pretty-printed JSON dump", () => {
		const dump = JSON.stringify(
			{ items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}` })) },
			null,
			2,
		);
		const prompt = `Load this config:\n${dump}\nthanks`;
		const cleaned = cleanPromptNoise(prompt, { fenceMaxChars: 0, jsonMaxChars: 200, repeatMaxChars: 200 });
		expect(cleaned).toContain("Load this config:");
		expect(cleaned).toContain("thanks");
		expect(cleaned).toMatch(/\[JSON_DUMP: ~\d+ chars\]/);
		expect(cleaned).not.toContain("item-20");
	});

	it("collapses a large minified single-line JSON array", () => {
		const dump = JSON.stringify(Array.from({ length: 60 }, (_, i) => `entry-${i}`));
		const cleaned = cleanPromptNoise(`data: ${dump}`, { fenceMaxChars: 0, jsonMaxChars: 100, repeatMaxChars: 200 });
		expect(cleaned).toContain("data: ");
		expect(cleaned).toMatch(/\[JSON_DUMP: ~/);
	});

	it("does not collapse parse-failing braces in prose or code", () => {
		const prompt = `Use {"key": value} shapes. Also:\nif (a) {\n\tlog("${"x".repeat(300)}");\n}`;
		const cleaned = cleanPromptNoise(prompt, { fenceMaxChars: 0, jsonMaxChars: 50, repeatMaxChars: 0 });
		expect(cleaned).toBe(prompt);
	});

	it("prefers the fence collapse for fenced JSON and does not double-process placeholders", () => {
		const dump = JSON.stringify({ rows: Array.from({ length: 30 }, (_, i) => [i, `r-${i}`]) }, null, 2);
		const prompt = `\`\`\`json\n${dump}\n\`\`\``;
		const cleaned = cleanPromptNoise(prompt, { fenceMaxChars: 100, jsonMaxChars: 100, repeatMaxChars: 200 });
		expect(cleaned).toContain("[CODE_BLOCK:");
		expect(cleaned).toContain("json");
		expect(cleaned).not.toContain("[JSON_DUMP:");
	});

	it("disables collapse with non-positive thresholds", () => {
		const dump = JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => `x-${i}`) }, null, 2);
		const prompt = `\`\`\`ts\n${"c".repeat(300)}\n\`\`\`\n${dump}`;
		expect(cleanPromptNoise(prompt, { fenceMaxChars: 0, jsonMaxChars: 0, repeatMaxChars: 0 })).toBe(prompt);
	});

	it("collapses a long single-char repeat run to a REPEAT placeholder", () => {
		const cleaned = cleanPromptNoise(`oops:${"p".repeat(8100)}end`, {
			fenceMaxChars: 0,
			jsonMaxChars: 0,
			repeatMaxChars: 200,
		});
		expect(cleaned).toContain("oops:");
		expect(cleaned).toContain("[REPEAT: 'p' × 8100]");
		expect(cleaned).toContain("end");
		expect(cleaned).not.toContain("ppppp");
	});

	it("leaves repeat runs at or below the threshold untouched", () => {
		const prompt = `sep\n${"─".repeat(178)}\n${"━".repeat(44)}\nprose`;
		expect(cleanPromptNoise(prompt, { fenceMaxChars: 0, jsonMaxChars: 0, repeatMaxChars: 200 })).toBe(prompt);
	});

	it("collapses a solid base64-like token to a LONG_TOKEN placeholder", () => {
		const blob = Array.from({ length: 40 }, (_, i) => Buffer.from(`segment-${i}-`).toString("base64")).join("");
		const cleaned = cleanPromptNoise(`key: ${blob}`, { fenceMaxChars: 0, jsonMaxChars: 0, repeatMaxChars: 200 });
		expect(cleaned).toBe(`key: [LONG_TOKEN: ~${blob.length} chars]`);
	});

	it("collapses periodic junk runs via the long-token guard", () => {
		const cleaned = cleanPromptNoise(`noise ${"ab".repeat(150)} done`, {
			fenceMaxChars: 0,
			jsonMaxChars: 0,
			repeatMaxChars: 200,
		});
		expect(cleaned).toBe("noise [LONG_TOKEN: ~300 chars] done");
	});

	it("escapes whitespace characters in REPEAT placeholders", () => {
		const cleaned = cleanPromptNoise(`a${"\n".repeat(250)}b`, {
			fenceMaxChars: 0,
			jsonMaxChars: 0,
			repeatMaxChars: 200,
		});
		expect(cleaned).toBe("a[REPEAT: '\\n' × 250]b");
	});

	it("prefers the fence collapse for degenerate runs inside fences", () => {
		const cleaned = cleanPromptNoise(`\`\`\`text\n${"p".repeat(500)}\n\`\`\``, {
			fenceMaxChars: 100,
			jsonMaxChars: 0,
			repeatMaxChars: 200,
		});
		expect(cleaned).toContain("[CODE_BLOCK: ~501 chars, text,");
		expect(cleaned).not.toContain("[REPEAT:");
	});

	it("handles empty prompt", () => {
		expect(cleanPromptNoise("")).toBe("");
	});
});

describe("cleanPromptNoise JSON-scan depth cap (issue #107 r4 F3)", () => {
	/** A `depth`-deep nested JSON array wrapping `leaf`. */
	function nestedArrayDump(depth: number, leaf: unknown): string {
		let value: unknown = leaf;
		for (let i = 0; i < depth; i++) value = [value];
		return JSON.stringify(value);
	}

	it("still collapses sane-depth nested JSON", () => {
		const dump = nestedArrayDump(40, `leaf ${"x".repeat(700)}`);
		const cleaned = cleanPromptNoise(`data: ${dump}`, {
			fenceMaxChars: 0,
			jsonMaxChars: 600,
			repeatMaxChars: 0,
		});
		expect(cleaned).toContain("data: ");
		expect(cleaned).toMatch(/\[JSON_DUMP: ~\d+ chars\]/);
	});

	it("does not collapse JSON nested beyond the scan-depth cap", () => {
		// 400 levels ≈ 802 chars: the whole dump exceeds jsonMaxChars (and parses), but every
		// inner sub-candidate is ~130 chars — so pre-fix it collapsed wholesale, post-fix the
		// depth bail leaves it verbatim (the pathological outer scans abort).
		const dump = nestedArrayDump(400, 1);
		const cleaned = cleanPromptNoise(`data: ${dump}`, {
			fenceMaxChars: 0,
			jsonMaxChars: 600,
			repeatMaxChars: 0,
		});
		expect(cleaned).toBe(`data: ${dump}`);
	});

	// CPU-bound regression probe: keep this opt-in because host load can affect a timing bound.
	it("aborts the per-opener scan on unbalanced opener runs (perf smoke, generous bound)", {
		tags: ["load"],
		timeout: 15_000,
	}, () => {
		// The old quadratic scan takes ~8.8s at this size; the depth-capped scan stays linear.
		const input = "[".repeat(100_000);
		const t0 = performance.now();
		const cleaned = cleanPromptNoise(input);
		const elapsed = performance.now() - t0;
		expect(cleaned).toBe("[REPEAT: '[' × 100000]");
		expect(elapsed).toBeLessThan(2_000);
	});
});

describe("buildAgentEndRoundData", () => {
	it("builds round data with all fields", () => {
		const result = buildAgentEndRoundData({
			userPrompt: "test prompt",
			responseText: "test response",
			turnIndex: 5,
			toolCallCount: 2,
			toolCallNames: ["bash", "edit"],
			toolCalls: [
				{ index: 0, name: "bash", arguments: "{}", result_summary: "ok" },
				{ index: 1, name: "edit", arguments: "{}", result_summary: "ok" },
			],
			responseSegments: [{ type: "text", text: "test response" }],
			parentId: "parent.json",
		});

		expect(result.userPrompt).toBe("test prompt");
		expect(result.responseSequence).toBe("test response");
		expect(result.turnIndex).toBe(5);
		expect(result.toolCallCount).toBe(2);
		expect(result.toolCallNames).toEqual(["bash", "edit"]);
		expect(result.parentId).toBe("parent.json");
		expect(result.needsFollowup).toBe(false);
		expect(result.relatedParentId).toBeNull();
		expect(result.promptEmbedding).toBeUndefined();
	});

	it("uses defaults for optional fields", () => {
		const result = buildAgentEndRoundData({
			userPrompt: "test",
			responseText: "resp",
			turnIndex: null,
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
			parentId: null,
		});

		expect(result.turnIndex).toBe(0);
		expect(result.needsFollowup).toBe(false);
	});

	it("passes through needsFollowup flag", () => {
		const result = buildAgentEndRoundData({
			userPrompt: "test",
			responseText: "resp",
			turnIndex: 0,
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
			parentId: null,
			needsFollowup: true,
		});

		expect(result.needsFollowup).toBe(true);
	});
});

describe("getRelatedParentIdFromGroup", () => {
	it("returns null for single round groups", () => {
		const group = { rounds: [{ fileName: "a.json" }] };
		expect(getRelatedParentIdFromGroup(group, { fileName: "a.json" })).toBeNull();
	});

	it("returns null when round is first in group", () => {
		const group = { rounds: [{ fileName: "a.json" }, { fileName: "b.json" }] };
		expect(getRelatedParentIdFromGroup(group, { fileName: "a.json" })).toBeNull();
	});

	it("returns previous round fileName when round is not first", () => {
		const roundA = { fileName: "a.json" };
		const roundB = { fileName: "b.json" };
		const group = { rounds: [roundA, roundB] };
		expect(getRelatedParentIdFromGroup(group, roundB)).toBe("a.json");
	});

	it("returns null for empty groups", () => {
		expect(getRelatedParentIdFromGroup({ rounds: [] }, { fileName: "a.json" })).toBeNull();
	});
});

describe("applyMessageEndToState", () => {
	it("handles null/undefined message", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(null, state);
		expect(state.accumulatedText).toEqual([]);
	});

	it("handles user messages (no side effects)", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState({ role: "user", content: "hello" }, state);
		expect(state.accumulatedText).toEqual([]);
	});

	it("extracts text from assistant messages with array content", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [{ type: "text", text: "Hello world" }],
			},
			state,
		);
		expect(state.accumulatedText).toEqual(["Hello world"]);
		expect(state.responseSegments).toEqual([{ type: "text", text: "Hello world" }]);
	});

	it("handles assistant toolCall blocks", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Let me check." },
					{ type: "toolCall", name: "bash", id: "tc1", arguments: { command: "ls" } },
				],
			},
			state,
		);
		expect(state.toolCallCount).toBe(1);
		expect(state.toolCallNames).toEqual(["bash"]);
		expect(state.toolCalls).toHaveLength(1);
		expect(state.toolCalls[0].name).toBe("bash");
		expect(state.toolCalls[0].arguments).toBe('{"command":"ls"}');
		expect(state.responseSegments).toHaveLength(2);
		expect(state.responseSegments[1]).toEqual({ type: "toolCall", toolCallIndex: 0 });
	});

	it("skips toolCall blocks without name or id", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [{ type: "toolCall" }],
			},
			state,
		);
		expect(state.toolCallCount).toBe(1);
		expect(state.toolCalls).toHaveLength(0);
	});

	it("handles toolResult messages by pairing with tool calls", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: ["thinking..."],
			toolCallCount: 1,
			toolCallNames: ["bash"],
			toolCalls: [{ index: 0, name: "bash", arguments: "{}", result_summary: "" }],
			responseSegments: [{ type: "text", text: "thinking..." }],
		};
		applyMessageEndToState(
			{
				role: "toolResult",
				toolCallId: "tc1",
				content: [{ type: "text", text: "file1.txt\nfile2.txt" }],
			},
			state,
		);
		expect(state.toolCalls[0].result_summary).toBe("file1.txt\nfile2.txt".slice(0, 300));
		expect(state.toolCalls[0].result_full).toBe("file1.txt\nfile2.txt");
	});

	it("handles toolResult without toolCallId", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "toolResult",
				content: [{ type: "text", text: "result" }],
			},
			state,
		);
		// No toolCallId, so nothing should happen
		expect(state.toolCalls).toHaveLength(0);
	});

	it("skips text blocks without text", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [{ type: "text" }],
			},
			state,
		);
		expect(state.accumulatedText).toEqual([]);
		expect(state.responseSegments).toEqual([]);
	});

	it("BUG: mismatches results when they arrive in forward order (issue #90)", () => {
		// Simulates the bug from https://github.com/vhallac/semblr/issues/90:
		// When multiple tool calls are made in parallel and results arrive in forward
		// (call) order, the position-based sequential matching (which scans backward
		// for the last call without a result) pairs every result with the wrong call.
		//
		// Two calls: [0] cmd-AAA produces "output-of-aaa", [1] cmd-BBB produces "output-of-bbb"
		// If results arrive in forward order: AAA-result first, then BBB-result,
		// the backward scan finds [1] empty first and assigns AAA-result there, then
		// finds [0] empty and assigns BBB-result there — everything swapped.
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};

		// Assistant makes two parallel bash calls
		applyMessageEndToState(
			{
				role: "assistant",
				content: [
					{ type: "toolCall", name: "bash", id: "cmd-aaa", arguments: { command: "echo aaa" } },
					{ type: "toolCall", name: "bash", id: "cmd-bbb", arguments: { command: "echo bbb" } },
				],
			},
			state,
		);

		expect(state.toolCalls).toHaveLength(2);
		expect(state.toolCalls[0].index).toBe(0);
		expect(state.toolCalls[1].index).toBe(1);

		// Results arrive in FORWARD order (cmd-aaa first, cmd-bbb second)
		applyMessageEndToState(
			{ role: "toolResult", toolCallId: "cmd-aaa", content: [{ type: "text", text: "output-of-aaa" }] },
			state,
		);
		applyMessageEndToState(
			{ role: "toolResult", toolCallId: "cmd-bbb", content: [{ type: "text", text: "output-of-bbb" }] },
			state,
		);

		// BUG: with backward sequential matching, #0 gets "output-of-bbb" and #1 gets "output-of-aaa"
		// Instead, #0 should have "output-of-aaa" and #1 should have "output-of-bbb"
		expect(state.toolCalls[0].result_summary).toBe("output-of-aaa");
		expect(state.toolCalls[1].result_summary).toBe("output-of-bbb");
	});

	// Bug #94: thinking-only blocks are silently dropped
	it("extracts text from assistant thinking blocks with [thinking] marker", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [{ type: "thinking", text: "Let me reason about this..." }],
			},
			state,
		);
		expect(state.accumulatedText).toEqual(["[thinking] Let me reason about this... [/thinking]"]);
		expect(state.responseSegments).toEqual([
			{ type: "text", text: "[thinking] Let me reason about this... [/thinking]" },
		]);
	});

	it("handles assistant messages with only thinking blocks (no text blocks)", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [
					{ type: "thinking", text: "Step 1: analyze..." },
					{ type: "thinking", text: "Step 2: conclude..." },
				],
			},
			state,
		);
		expect(state.accumulatedText).toEqual([
			"[thinking] Step 1: analyze... [/thinking]",
			"[thinking] Step 2: conclude... [/thinking]",
		]);
		expect(state.toolCallCount).toBe(0);
	});

	it("handles mixed text, thinking, and toolCall blocks", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: [],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [
					{ type: "thinking", text: "I should check..." },
					{ type: "text", text: "Let me check." },
					{ type: "toolCall", name: "bash", id: "tc1", arguments: { command: "ls" } },
					{ type: "thinking", text: "Results look good." },
					{ type: "text", text: "Done." },
				],
			},
			state,
		);
		expect(state.accumulatedText).toEqual([
			"[thinking] I should check... [/thinking]",
			"Let me check.",
			"[thinking] Results look good. [/thinking]",
			"Done.",
		]);
		expect(state.toolCallCount).toBe(1);
		expect(state.toolCalls).toHaveLength(1);
	});

	it("does not add duplicate tool call names", () => {
		const state: MessageEndProcessingState = {
			accumulatedText: [],
			toolCallCount: 0,
			toolCallNames: ["bash"],
			toolCalls: [],
			responseSegments: [],
		};
		applyMessageEndToState(
			{
				role: "assistant",
				content: [
					{ type: "toolCall", name: "bash", id: "tc2", arguments: {} },
					{ type: "toolCall", name: "edit", id: "tc3", arguments: {} },
				],
			},
			state,
		);
		expect(state.toolCallNames).toEqual(["bash", "edit"]);
		expect(state.toolCallCount).toBe(2);
	});
});

describe("deriveRoundFile (F1 shared hash derivation, PR !131)", () => {
	it("strips the marker, flags needsFollowup, and hashes the cleaned text", () => {
		const derived = deriveRoundFile("prompt", "answer body\nround_needs_followup", [
			{ arguments: "{}", result_summary: "ok" },
		]);
		expect(derived.cleanedText).toBe("answer body");
		expect(derived.needsFollowup).toBe(true);
		expect(derived.fileName).toBe(
			createRoundFilePath("prompt", "answer body", [{ arguments: "{}", result_summary: "ok" }]),
		);
	});

	it("leaves marker-less text untouched with needsFollowup=false", () => {
		const derived = deriveRoundFile("prompt", "answer body");
		expect(derived.cleanedText).toBe("answer body");
		expect(derived.needsFollowup).toBe(false);
		expect(derived.fileName).toBe(createRoundFilePath("prompt", "answer body"));
	});

	it("live↔derivation parity: buildAgentEndRoundFile derives the same filename for a marker round", () => {
		const live = buildAgentEndRoundFile("prompt", ["answer body\nround_needs_followup"], undefined, []);
		expect(live).not.toBeNull();
		const derived = deriveRoundFile("prompt", "answer body\nround_needs_followup", []);
		expect(live?.fileName).toBe(derived.fileName);
		expect(live?.needsFollowup).toBe(true);
		expect(live?.responseText).toBe(derived.cleanedText);
	});
});

describe("isPromptOnlyRound / buildAgentEndRoundFile prompt-only skip (PR !131 F1)", () => {
	it("flags rounds with no response text and no tool calls", () => {
		expect(isPromptOnlyRound("", [])).toBe(true);
		expect(isPromptOnlyRound("", undefined)).toBe(true);
	});

	it("does not flag rounds with response text or tool calls", () => {
		expect(isPromptOnlyRound("answer", [])).toBe(false);
		expect(isPromptOnlyRound("", [{ name: "t", arguments: "{}", result_summary: "" } as ToolCallDetail])).toBe(false);
	});

	it("buildAgentEndRoundFile returns null for a prompt-only round", () => {
		expect(buildAgentEndRoundFile("question", [], undefined, [])).toBeNull();
		expect(buildAgentEndRoundFile("question", [""], undefined, [])).toBeNull();
	});

	it("buildAgentEndRoundFile still saves a round with empty text but tool calls", () => {
		const toolCalls = [{ name: "bash", arguments: "{}", result_summary: "ok" } as ToolCallDetail];
		const saved = buildAgentEndRoundFile("question", [], undefined, toolCalls);
		expect(saved).not.toBeNull();
		expect(saved?.userPrompt).toBe("question");
	});
});
