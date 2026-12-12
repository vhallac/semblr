import type { RoundData } from "./round-data.ts";

/**
 * Issue #173: LLM relevance judge for golden-eval round selection.
 *
 * The human worksheet gate was infeasible: it asks a maintainer to make
 * ~18 relevance decisions per query from a 250-char excerpt that carries no
 * provenance. This module judges the *actual round data* instead. The only
 * question a maintainer would answer at the gate is whether a candidate round
 * belongs in the query round's retrieval set; the judge answers that same
 * question from the full prompts/responses.
 *
 * The model call is injected (`GoldenJudge`) so the prompt building, response
 * parsing, and orchestration are testable without a network call.
 */

export interface JudgeCandidate {
	file: string;
	prompt: string;
	response: string;
}

export interface JudgeQuery {
	prompt: string;
	response?: string;
}

export interface JudgeVerdict {
	file: string;
	relevant: boolean;
	reason: string;
}

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface JudgeModelConfig {
	baseUrl: string;
	model: string;
	apiKey: string;
	reasoningEffort?: string;
	maxCandidateChars?: number;
	/** Output budget; must leave room for both reasoning and the final JSON. */
	maxTokens?: number;
	timeoutMs?: number;
	maxRetries?: number;
	backoffMs?: number;
}

/** A judge is a function from a query plus its candidate rounds to verdicts, one per candidate. */
export type GoldenJudge = (query: JudgeQuery, candidates: readonly JudgeCandidate[]) => Promise<JudgeVerdict[]>;

export const GOLDEN_JUDGE_SYSTEM_PROMPT = [
	"You label a retrieval evaluation set for an AI coding agent's conversation memory.",
	"The memory system retrieves PAST conversation rounds to inject as context for a NEW query round.",
	"For each candidate past round, decide whether it is a TRUE retrieval label for the query round:",
	"would a retrieval system SHOULD return it as useful prior context when the user asks the query?",
	"",
	"A candidate is relevant when EITHER:",
	"- it is part of the same ongoing thread/work as the query round (prompt-to-prompt continuity), OR",
	"- its response materially informs or is needed to answer the query (query prompt to candidate response).",
	"",
	"It is NOT relevant merely because it shares vocabulary, tools, or a broad topic. Ask: if the agent",
	"had this candidate in context, would it materially help answer the query? Judge the actual content,",
	"not surface keyword overlap. A candidate that is a later reaction to the same subject is not prior",
	"context for the query unless it answers the query.",
	"",
	"Candidates proposed through conversation links (parentId / expansion) may look related under a",
	"different criterion. Judge them on the same retrieval-usefulness bar as every other candidate.",
	"",
	'Return STRICT JSON only, no prose: {"verdicts":[{"id":<candidate number>,',
	'"relevant":<true|false>,"reason":"<one short sentence>"}]}. Include every candidate exactly once.',
].join("\n");

export function truncateForJudge(text: string, maxChars: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= maxChars) return compact;
	if (maxChars <= 1) return compact.slice(0, maxChars);
	return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildJudgeUserMessage(
	query: JudgeQuery,
	candidates: readonly JudgeCandidate[],
	maxCandidateChars: number,
): string {
	const lines: string[] = ["QUERY ROUND", "prompt:", truncateForJudge(query.prompt, 4000)];
	if (query.response) {
		lines.push("", "response (excerpt):", truncateForJudge(query.response, 2000));
	}
	lines.push("", "CANDIDATE ROUNDS");
	for (const [index, candidate] of candidates.entries()) {
		lines.push(
			"",
			`[${index + 1}] file: ${candidate.file}`,
			"prompt:",
			truncateForJudge(candidate.prompt, maxCandidateChars),
			"response (excerpt):",
			truncateForJudge(candidate.response, maxCandidateChars),
		);
	}
	lines.push("", 'Return JSON only: {"verdicts":[{"id":1,"relevant":true,"reason":"..."}]}');
	return lines.join("\n");
}

function extractJsonObject(raw: string): string {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
	const body = fenced ? fenced[1] : raw;
	const start = body.indexOf("{");
	const end = body.lastIndexOf("}");
	if (start < 0 || end < start) throw new Error("Judge response contained no JSON object");
	return body.slice(start, end + 1);
}

export function parseJudgeVerdicts(raw: string, files: readonly string[]): JudgeVerdict[] {
	const parsed = JSON.parse(extractJsonObject(raw)) as { verdicts?: unknown };
	const list = Array.isArray(parsed.verdicts) ? parsed.verdicts : [];
	const byIndex = new Map<number, JudgeVerdict>();
	for (const entry of list) {
		if (typeof entry !== "object" || entry === null) continue;
		const id = (entry as { id?: unknown }).id;
		const index = typeof id === "number" ? id : Number.parseInt(String(id), 10);
		if (!Number.isInteger(index) || index < 1 || index > files.length) continue;
		const reason = (entry as { reason?: unknown }).reason;
		byIndex.set(index, {
			file: files[index - 1],
			relevant: (entry as { relevant?: unknown }).relevant === true,
			reason: typeof reason === "string" ? reason : "",
		});
	}
	return files.map(
		(file, index) => byIndex.get(index + 1) ?? { file, relevant: false, reason: "judge returned no verdict" },
	);
}

export interface ChatResponseLike {
	ok: boolean;
	status: number;
	text(): Promise<string>;
	json(): Promise<unknown>;
}

export type ChatFetch = (url: string, init: RequestInit) => Promise<ChatResponseLike>;

export interface ChatCompleteDeps {
	fetchImpl?: ChatFetch;
	sleep?: (ms: number) => Promise<void>;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chatCompletionsUrl(baseUrl: string): string {
	return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

function isNonRetryableClientError(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("Chat API error 4") && !error.message.includes("429");
}

export async function chatComplete(
	config: JudgeModelConfig,
	messages: readonly ChatMessage[],
	deps: ChatCompleteDeps = {},
): Promise<string> {
	const fetchImpl: ChatFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
	const sleepImpl = deps.sleep ?? sleep;
	const timeoutMs = config.timeoutMs ?? 120_000;
	const maxRetries = config.maxRetries ?? 4;
	const backoffMs = config.backoffMs ?? 1000;
	const body = {
		model: config.model,
		messages,
		max_tokens: config.maxTokens ?? 16_000,
		...(config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}),
	};
	let lastError: Error | undefined;
	for (let attempt = 0; attempt < maxRetries; attempt++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${config.apiKey}`,
				},
				body: JSON.stringify(body),
				signal: controller.signal,
			});
			if (!response.ok) {
				const errText = await response.text();
				const err = new Error(`Chat API error ${response.status}: ${errText}`);
				if (isNonRetryableClientError(err)) throw err;
				lastError = err;
			} else {
				const data = (await response.json()) as {
					choices?: Array<{ message?: { content?: string } }>;
				};
				const content = data.choices?.[0]?.message?.content;
				if (typeof content === "string" && content.trim() !== "") return content;
				lastError = new Error("Chat API returned an empty completion");
			}
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") {
				lastError = new Error(`Chat API timeout after ${timeoutMs}ms`);
			} else if (isNonRetryableClientError(error)) {
				throw error;
			} else {
				lastError = error instanceof Error ? error : new Error(String(error));
			}
		} finally {
			clearTimeout(timer);
		}
		if (attempt < maxRetries - 1) await sleepImpl(backoffMs * (attempt + 1));
	}
	throw lastError ?? new Error("Chat API request failed");
}

export function createChatJudge(config: JudgeModelConfig, deps: ChatCompleteDeps = {}): GoldenJudge {
	const maxCandidateChars = config.maxCandidateChars ?? 1500;
	return async (query, candidates) => {
		const messages: ChatMessage[] = [
			{ role: "system", content: GOLDEN_JUDGE_SYSTEM_PROMPT },
			{ role: "user", content: buildJudgeUserMessage(query, candidates, maxCandidateChars) },
		];
		const raw = await chatComplete(config, messages, deps);
		return parseJudgeVerdicts(
			raw,
			candidates.map((candidate) => candidate.file),
		);
	};
}

/** Build a judge query from a corpus round; the prompt is the fallback when the round is missing. */
export function judgeQueryFromRound(prompt: string, round: RoundData | undefined): JudgeQuery {
	return round ? { prompt, response: round.responseSequence } : { prompt };
}

/** Build a judge candidate from a corpus round; the pool excerpt is the fallback when the round is missing. */
export function judgeCandidateFromRound(file: string, excerpt: string, round: RoundData | undefined): JudgeCandidate {
	return round
		? { file, prompt: round.userPrompt, response: round.responseSequence }
		: { file, prompt: excerpt, response: "" };
}
