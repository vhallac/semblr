import { describe, expect, it, vi } from "vitest";
import {
	buildJudgeUserMessage,
	type ChatResponseLike,
	chatComplete,
	chatCompletionsUrl,
	createChatJudge,
	GOLDEN_JUDGE_SYSTEM_PROMPT,
	judgeCandidateFromRound,
	judgeQueryFromRound,
	parseJudgeVerdicts,
	truncateForJudge,
} from "../lib/golden-judge.ts";
import type { RoundData } from "../lib/round-data.ts";

function response(status: number, body: unknown): ChatResponseLike {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => JSON.stringify(body),
		json: async () => body,
	};
}

function completion(content: string, status = 200): ChatResponseLike {
	return response(status, { choices: [{ message: { content } }] });
}

describe("truncateForJudge", () => {
	it("collapses whitespace and keeps short text intact", () => {
		expect(truncateForJudge("  a\n b\tc  ", 100)).toBe("a b c");
	});

	it("truncates long text with an ellipsis", () => {
		const result = truncateForJudge("abcdefghij", 5);
		expect(result).toBe("abcd…");
		expect(result.length).toBe(5);
	});

	it("handles a non-positive budget without throwing", () => {
		expect(truncateForJudge("abcdef", 0)).toBe("");
		expect(truncateForJudge("abcdef", 1)).toBe("a");
	});
});

describe("buildJudgeUserMessage", () => {
	it("includes the query response only when present and truncates candidate text", () => {
		const withResponse = buildJudgeUserMessage(
			{ prompt: "query prompt", response: "query response" },
			[{ file: "c1.json", prompt: "p".repeat(50), response: "r".repeat(50) }],
			10,
		);
		expect(withResponse).toContain("QUERY ROUND");
		expect(withResponse).toContain("query response");
		expect(withResponse).toContain("[1] file: c1.json");
		expect(withResponse).toContain("Return JSON only");

		const withoutResponse = buildJudgeUserMessage({ prompt: "query prompt" }, [], 10);
		expect(withoutResponse).not.toContain("response (excerpt):");
	});
});

describe("parseJudgeVerdicts", () => {
	const files = ["a.json", "b.json", "c.json"];

	it("maps verdicts by candidate id and defaults missing ones to not relevant", () => {
		const raw = JSON.stringify({
			verdicts: [
				{ id: 1, relevant: true, reason: "same thread" },
				{ id: 3, relevant: false, reason: "later reaction" },
			],
		});
		expect(parseJudgeVerdicts(raw, files)).toEqual([
			{ file: "a.json", relevant: true, reason: "same thread" },
			{ file: "b.json", relevant: false, reason: "judge returned no verdict" },
			{ file: "c.json", relevant: false, reason: "later reaction" },
		]);
	});

	it("extracts JSON from a fenced block or surrounding prose", () => {
		const fenced = '```json\n{"verdicts":[{"id":1,"relevant":true,"reason":"ok"}]}\n```';
		expect(parseJudgeVerdicts(fenced, files)[0]).toEqual({ file: "a.json", relevant: true, reason: "ok" });
		const prose = 'Here you go: {"verdicts":[{"id":2,"relevant":true,"reason":"ok"}]} done.';
		expect(parseJudgeVerdicts(prose, files)[1]).toEqual({ file: "b.json", relevant: true, reason: "ok" });
	});

	it("accepts a string id and coerces a non-true relevant to false", () => {
		const raw = JSON.stringify({ verdicts: [{ id: "2", relevant: "yes", reason: 5 }] });
		expect(parseJudgeVerdicts(raw, files)[1]).toEqual({ file: "b.json", relevant: false, reason: "" });
	});

	it("ignores malformed entries and out-of-range ids", () => {
		const raw = JSON.stringify({ verdicts: [null, 7, { id: 9, relevant: true }, { id: 0, relevant: true }] });
		expect(parseJudgeVerdicts(raw, files).every((verdict) => verdict.relevant === false)).toBe(true);
	});

	it("treats a non-array verdicts field as no verdicts", () => {
		const raw = JSON.stringify({ verdicts: "nope" });
		expect(parseJudgeVerdicts(raw, files).map((verdict) => verdict.file)).toEqual(files);
	});

	it("throws when no JSON object is present", () => {
		expect(() => parseJudgeVerdicts("no json here", files)).toThrow("no JSON object");
	});

	it("throws when the JSON is malformed", () => {
		expect(() => parseJudgeVerdicts("{not valid", files)).toThrow();
	});
});

describe("chatCompletionsUrl", () => {
	it("appends the chat completions path and trims trailing slashes", () => {
		expect(chatCompletionsUrl("https://openrouter.ai/api/v1/")).toBe("https://openrouter.ai/api/v1/chat/completions");
	});
});

describe("chatComplete", () => {
	const config = {
		baseUrl: "https://openrouter.ai/api/v1",
		model: "deepseek/deepseek-v4.1-flash",
		apiKey: "secret",
		reasoningEffort: "high",
		timeoutMs: 10,
		maxRetries: 2,
		backoffMs: 5,
	};

	it("returns the completion content and sends the reasoning effort", async () => {
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => completion("hello"));
		const result = await chatComplete(config, [{ role: "user", content: "q" }], {
			fetchImpl,
			sleep: async () => {},
		});
		expect(result).toBe("hello");
		const init = fetchImpl.mock.calls[0][1] as RequestInit;
		expect(fetchImpl.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
		expect(JSON.parse(init.body as string)).toEqual({
			model: config.model,
			messages: [{ role: "user", content: "q" }],
			max_tokens: 16000,
			reasoning: { effort: "high" },
		});
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
	});

	it("omits the reasoning field when no effort is configured", async () => {
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => completion("ok"));
		await chatComplete({ ...config, reasoningEffort: undefined }, [], { fetchImpl, sleep: async () => {} });
		const init = fetchImpl.mock.calls[0][1] as RequestInit;
		expect(JSON.parse(init.body as string).reasoning).toBeUndefined();
	});

	it("retries a server error then succeeds", async () => {
		const fetchImpl = vi
			.fn(async (_url: string, _init: RequestInit) => response(500, { error: "boom" }))
			.mockResolvedValueOnce(response(500, { error: "boom" }))
			.mockResolvedValueOnce(completion("recovered"));
		const sleep = vi.fn(async () => {});
		expect(await chatComplete(config, [], { fetchImpl, sleep })).toBe("recovered");
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(sleep).toHaveBeenCalledWith(5);
	});

	it("retries a 429 but throws a non-retryable 4xx immediately", async () => {
		const rateLimited = vi
			.fn(async (_url: string, _init: RequestInit) => response(429, { error: "slow down" }))
			.mockResolvedValueOnce(response(429, { error: "slow down" }))
			.mockResolvedValueOnce(completion("ok"));
		expect(await chatComplete(config, [], { fetchImpl: rateLimited, sleep: async () => {} })).toBe("ok");

		const badRequest = vi.fn(async (_url: string, _init: RequestInit) => response(400, { error: "bad" }));
		await expect(chatComplete(config, [], { fetchImpl: badRequest, sleep: async () => {} })).rejects.toThrow(
			"Chat API error 400",
		);
		expect(badRequest).toHaveBeenCalledTimes(1);
	});

	it("retries an empty completion and ultimately fails", async () => {
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => response(200, { choices: [] }));
		await expect(
			chatComplete({ ...config, maxRetries: 2 }, [], { fetchImpl, sleep: async () => {} }),
		).rejects.toThrow("empty completion");
	});

	it("reports a timeout after exhausting retries", async () => {
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => {
			throw new DOMException("aborted", "AbortError");
		});
		await expect(
			chatComplete({ ...config, timeoutMs: 1, maxRetries: 2 }, [], { fetchImpl, sleep: async () => {} }),
		).rejects.toThrow("timeout after 1ms");
	});
});

describe("createChatJudge", () => {
	it("builds the messages and parses the model response", async () => {
		const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string);
			expect(body.messages[0].content).toBe(GOLDEN_JUDGE_SYSTEM_PROMPT);
			expect(body.messages[1].content).toContain("QUERY ROUND");
			return completion(JSON.stringify({ verdicts: [{ id: 1, relevant: true, reason: "yes" }] }));
		});
		const judge = createChatJudge(
			{ baseUrl: "https://x", model: "m", apiKey: "k" },
			{ fetchImpl, sleep: async () => {} },
		);
		const verdicts = await judge({ prompt: "q" }, [{ file: "c.json", prompt: "p", response: "r" }]);
		expect(verdicts).toEqual([{ file: "c.json", relevant: true, reason: "yes" }]);
	});
});

describe("round adapters", () => {
	const round = {
		userPrompt: "round prompt",
		responseSequence: "round response",
		turnIndex: 0,
	} satisfies RoundData;

	it("uses the round when present and the fallback otherwise", () => {
		expect(judgeQueryFromRound("pool prompt", round)).toEqual({
			prompt: "pool prompt",
			response: "round response",
		});
		expect(judgeQueryFromRound("pool prompt", undefined)).toEqual({ prompt: "pool prompt" });
		expect(judgeCandidateFromRound("c.json", "excerpt", round)).toEqual({
			file: "c.json",
			prompt: "round prompt",
			response: "round response",
		});
		expect(judgeCandidateFromRound("c.json", "excerpt", undefined)).toEqual({
			file: "c.json",
			prompt: "excerpt",
			response: "",
		});
	});
});
