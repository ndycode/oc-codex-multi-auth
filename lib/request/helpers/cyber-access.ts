/**
 * OpenAI Daybreak ("Trusted Access for Cyber") access programs.
 *
 * Daybreak is not a model: a request selects it with the Responses body field
 * `access_programs: { cyber: "standard" | "daybreak_blue" | "daybreak_red" }`
 * on a model whose catalog entry lists that program for the account
 * (`available_access_programs.cyber` in `/backend-api/codex/models`). The
 * ChatGPT Codex backend does not default to Daybreak: an omitted field is
 * served as `standard`.
 *
 * Observed backend behavior (2026-11) that shapes the routing here:
 * - an incompatible model answers 403 `{"detail":"Daybreak isn't available
 *   for this model. ..."}` on every account;
 * - an account without the program answers 200 and echoes
 *   `access_programs.cyber: "standard"` - a silent downgrade, not an error.
 *
 * See https://developers.openai.com/api/docs/guides/daybreak.
 */

import type { RequestBody } from "../../types.js";
import { RequestError } from "../../errors.js";
import {
	DEFAULT_MAX_STREAM_DURATION_MS,
	DEFAULT_STREAM_STALL_TIMEOUT_MS,
	MAX_SSE_SIZE,
	processSsePayload,
	type ParsedSseResult,
} from "../response-handler.js";
import { getEffortSuffix, stripEffortSuffix } from "./effort-suffix.js";

export const CYBER_ACCESS_PROGRAMS = ["standard", "daybreak_blue", "daybreak_red"] as const;
export type CyberAccessProgram = (typeof CYBER_ACCESS_PROGRAMS)[number];

/** Selector suffix that asks for `daybreak_blue` on a mainline model, e.g. `gpt-6-sol-daybreak`. */
export const DAYBREAK_SELECTOR_SUFFIX = "-daybreak";

export function normalizeCyberAccessProgram(value: unknown): CyberAccessProgram | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return (CYBER_ACCESS_PROGRAMS as readonly string[]).includes(normalized)
		? (normalized as CyberAccessProgram)
		: undefined;
}

/** True for a program that changes safeguards, i.e. anything but `standard`. */
export function isDaybreakProgram(program: CyberAccessProgram | undefined): program is Exclude<CyberAccessProgram, "standard"> {
	return program !== undefined && program !== "standard";
}

/**
 * Split a `-daybreak` selector into the backend model id and the flag.
 * Accepts `<model>-daybreak` and `<model>-daybreak-<effort>`; the effort
 * suffix is kept on the returned id so effort parsing still sees it.
 * Input must already have its provider prefix removed.
 */
export function stripDaybreakSelector(modelId: string): { modelId: string; daybreak: boolean } {
	const effort = getEffortSuffix(modelId);
	const withoutEffort = effort ? stripEffortSuffix(modelId) : modelId;
	if (!withoutEffort.toLowerCase().endsWith(DAYBREAK_SELECTOR_SUFFIX)) {
		return { modelId, daybreak: false };
	}
	const base = withoutEffort.slice(0, -DAYBREAK_SELECTOR_SUFFIX.length);
	if (!base) return { modelId, daybreak: false };
	return { modelId: effort ? `${base}-${effort}` : base, daybreak: true };
}

/**
 * Account-pool and entitlement key for a request. A Daybreak request uses its
 * own key (`gpt-6-sol-daybreak`, `gpt-6-sol-daybreak-red`) so a pool for it
 * never restricts the model's standard traffic.
 */
export function getCyberAccessPoolKey(
	model: string | undefined,
	program: CyberAccessProgram | undefined,
): string | undefined {
	if (!model || !isDaybreakProgram(program)) return model;
	return program === "daybreak_red" ? `${model}${DAYBREAK_SELECTOR_SUFFIX}-red` : `${model}${DAYBREAK_SELECTOR_SUFFIX}`;
}

/** Put the program on the body, or remove the field when none was requested. */
export function applyCyberAccessProgram(body: RequestBody, program: CyberAccessProgram | undefined): void {
	if (program) body.access_programs = { cyber: program };
	else delete body.access_programs;
}

/**
 * `model`: the model cannot run the program on any account (fail the request).
 * `account`: this account lacks the program (try the next account).
 */
export type CyberAccessFailure = "model" | "account";

const MODEL_UNAVAILABLE = /daybreak isn'?t available for this model/i;

/** Classify an upstream error caused by the requested access program. */
export function classifyCyberAccessError(status: number, errorBody: unknown): CyberAccessFailure | undefined {
	const text = typeof errorBody === "string" ? errorBody : JSON.stringify(errorBody ?? "");
	if (/access_program_not_enabled/.test(text)) return "account";
	if (/invalid_access_program|unsupported_access_program/.test(text)) return "model";
	if (status === 403 && MODEL_UNAVAILABLE.test(text)) return "model";
	return undefined;
}

/** True for terminal stream errors that represent retryable upstream server failure. */
export function isRetryableTerminalStreamError(error: {
	message: string;
	type?: string;
	code?: string | number;
}): boolean {
	return error.code === "server_is_overloaded" ||
		error.type === "service_unavailable_error" ||
		(error.code === "server_error" && error.type === "server_error");
}

const MAX_PEEK_BYTES = 64 * 1024;

type TerminalStreamError = Extract<ParsedSseResult, { kind: "error" }>["error"];

type ReaderReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

type PeekOptions = {
	signal?: AbortSignal | null;
	streamStallTimeoutMs?: number;
	maxStreamDurationMs?: number;
};

function abortError(signal: AbortSignal | null | undefined): Error {
	const reason = signal?.reason;
	if (reason instanceof Error) {
		if (reason.name !== "AbortError") reason.name = "AbortError";
		return reason;
	}
	const error = new Error(typeof reason === "string" && reason ? reason : "Aborted");
	error.name = "AbortError";
	return error;
}

function timeoutError(): RequestError {
	return new RequestError("Timed out waiting for the first Daybreak response event", {
		code: "STREAM_STALL_TIMEOUT",
	});
}

async function readWithDeadline(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	timeoutMs: number,
	signal: AbortSignal | null | undefined,
): Promise<ReaderReadResult> {
	if (signal?.aborted) throw abortError(signal);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await new Promise<ReaderReadResult>((resolve, reject) => {
			timer = setTimeout(() => reject(timeoutError()), timeoutMs);
			if (signal) {
				onAbort = () => reject(abortError(signal));
				signal.addEventListener("abort", onAbort, { once: true });
			}
			reader.read().then(resolve, reject);
		});
	} finally {
		if (timer) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function cancelAndRelease(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	void reader.cancel().catch(() => undefined).finally(() => {
		try {
			reader.releaseLock();
		} catch {
			// A cancellation implementation can keep a read pending; the discarded
			// response is never replayed in that case, so there is nothing to unlock.
		}
	});
}

/**
 * Read the stream up to the first event that carries a `response` object and
 * report its `access_programs.cyber`. The returned response replays every
 * byte already read, so the caller can forward it unchanged.
 * `served` is `null` when the response carries no program (standard) and
 * `undefined` when no response object appeared within the peek window.
 */
export async function peekServedCyberAccessProgram(
	response: Response,
	options: PeekOptions = {},
): Promise<{
	response: Response;
	served: CyberAccessProgram | null | undefined;
	terminalError: TerminalStreamError | undefined;
	elapsedMs: number;
}> {
	if (!response.body) return { response, served: undefined, terminalError: undefined, elapsedMs: 0 };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	let byteLimit = MAX_PEEK_BYTES;
	let served: CyberAccessProgram | null | undefined;
	let terminalError: TerminalStreamError | undefined;
	let done = false;
	let readerDiscarded = false;
	const startedAt = Date.now();
	const stallTimeoutMs = Math.max(
		1_000,
		Math.floor(options.streamStallTimeoutMs ?? DEFAULT_STREAM_STALL_TIMEOUT_MS),
	);
	const maxDurationMs = Math.max(
		1_000,
		Math.floor(options.maxStreamDurationMs ?? DEFAULT_MAX_STREAM_DURATION_MS),
	);
	const deadline = startedAt + maxDurationMs;
	const discardReader = (): void => {
		if (readerDiscarded) return;
		readerDiscarded = true;
		cancelAndRelease(reader);
	};
	try {
		while (served === undefined && size < byteLimit) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw timeoutError();
			let result: ReaderReadResult;
			try {
				result = await readWithDeadline(
					reader,
					Math.min(stallTimeoutMs, remaining),
					options.signal,
				);
			} catch (error) {
				discardReader();
				throw error;
			}
			if (result.done) {
				done = true;
				text += decoder.decode();
				break;
			}
			chunks.push(result.value);
			size += result.value.byteLength;
			text += decoder.decode(result.value, { stream: true });
			if (byteLimit === MAX_PEEK_BYTES && size >= MAX_PEEK_BYTES && isPlainJsonCandidate(text)) {
				byteLimit = MAX_SSE_SIZE;
			}
			const scan = findServedProgram(text, false);
			served = scan.served;
			terminalError = scan.terminalError;
			if (terminalError) break;
		}
	} catch (error) {
		discardReader();
		throw error;
	}
	if (served === undefined && terminalError === undefined && done) {
		const scan = findServedProgram(text, true);
		served = scan.served;
		terminalError = scan.terminalError;
	}
	const replay = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			if (done) controller.close();
		},
		async pull(controller) {
			if (done) return;
			const result = await reader.read();
			if (result.done) controller.close();
			else controller.enqueue(result.value);
		},
		cancel(reason) {
			return reader.cancel(reason).finally(() => {
				try {
					reader.releaseLock();
				} catch {
					// A cancellation implementation can keep a read pending; the
					// underlying source is already cancelled in that case.
				}
			});
		},
	});
	return {
		response: new Response(replay, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		}),
		served,
		terminalError,
		elapsedMs: Date.now() - startedAt,
	};
}

function extractAccessProgram(response: unknown): CyberAccessProgram | null | undefined {
	if (!response || typeof response !== "object") return undefined;
	const programs = (response as { access_programs?: unknown }).access_programs;
	if (!programs || typeof programs !== "object") return null;
	return normalizeCyberAccessProgram((programs as { cyber?: unknown }).cyber) ?? null;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function isPlainJsonCandidate(text: string): boolean {
	const trimmed = text.trimStart();
	return trimmed.startsWith("{") && !trimmed.includes("\ndata:");
}

function findServedProgram(text: string, eof: boolean): { served: CyberAccessProgram | null | undefined; terminalError: TerminalStreamError | undefined } {
	// WHATWG SSE accepts LF, CRLF, and CR line endings. Normalize for analysis only;
	// the byte chunks replayed to the caller are never rewritten.
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const frames = normalized.split("\n\n");
	const completeFrames = eof ? frames : frames.slice(0, -1);
	for (const frame of completeFrames) {
		const payloads: string[] = [];
		for (const line of frame.split("\n")) {
			if (!line.startsWith("data:")) continue;
			payloads.push(line.slice(5).replace(/^ /, "").trimEnd());
		}
		if (payloads.length === 0) continue;
		const joined = payloads.join("\n");
		if (!joined || joined === "[DONE]") continue;
		const event = parseJson(joined);
		const terminal = typeof event === "string" ? null : processSsePayload(joined);
		if (terminal?.kind === "error") return { served: undefined, terminalError: terminal.error };
		const responseObject = event && typeof event === "object"
			? (event as { response?: unknown }).response
			: undefined;
		const served = extractAccessProgram(responseObject);
		const eventType = event && typeof event === "object"
			? (event as { type?: unknown }).type
			: undefined;
		const carriesProgramField = responseObject !== null &&
			typeof responseObject === "object" &&
			Object.hasOwn(responseObject, "access_programs");
		if (served !== undefined && (
			served !== null ||
			carriesProgramField ||
			eventType === "response.completed" ||
			eventType === "response.done"
		)) {
			return { served, terminalError: undefined };
		}
	}

	// Non-streaming Responses payloads are plain JSON rather than SSE. They may
	// arrive in several chunks, so only a parseable complete object is evidence.
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") || trimmed.startsWith("{") && trimmed.includes("\ndata:")) {
		return { served: undefined, terminalError: undefined };
	}
	// A plain JSON response is one object, not a stream of independent frames.
	// Until its closing brace arrives, parsing the growing buffer after every
	// chunk both fails and repeats quadratic work for large responses.
	if (!eof && !trimmed.endsWith("}")) {
		return { served: undefined, terminalError: undefined };
	}
	const json = parseJson(trimmed);
	return { served: extractAccessProgram(json), terminalError: undefined };
}
