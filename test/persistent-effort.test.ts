import { afterEach, describe, expect, it, vi } from "vitest";
import {
	PERSISTENT_WIRE_EFFORT,
	isPersistentReasoningEffort,
	modelSupportsPersistentEffort,
	persistentEffortBlocksFallback,
	resolveStreamLimitsForEffort,
} from "../lib/request/helpers/persistent-effort.js";
import { getEffortSuffix } from "../lib/request/helpers/effort-suffix.js";
import {
	clampReasoningForModel,
	getReasoningConfig,
	normalizeModel,
	transformRequestBody,
} from "../lib/request/request-transformer.js";
import {
	getUnsupportedCodexModelInfo,
	handleErrorResponse,
	transformRequestForCodex,
} from "../lib/request/fetch-helpers.js";
import { inferReasoningVariantFromModelId } from "../lib/tui-status.js";
import type { RequestBody } from "../lib/types.js";

const ASTRA_63 = "gpt-6.3-astra";

describe("persistent reasoning effort", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("parses the -persistent selector suffix on gpt-6.3-astra only", () => {
		expect(getEffortSuffix(`${ASTRA_63}-persistent`)).toBe("persistent");
		expect(normalizeModel(`openai/${ASTRA_63}-persistent`)).toBe(ASTRA_63);
		expect(inferReasoningVariantFromModelId(`openai/${ASTRA_63}-persistent`)).toBe("persistent");
		expect(modelSupportsPersistentEffort(`openai/${ASTRA_63}-persistent`)).toBe(true);
		expect(modelSupportsPersistentEffort("gpt-6.2-astra")).toBe(false);
		expect(modelSupportsPersistentEffort(undefined)).toBe(false);
	});

	it("sends persistent as the Responses API value Codex uses", () => {
		expect(PERSISTENT_WIRE_EFFORT).toBe("disabled");
		for (const effort of ["persistent", "PERSISTENT", " Persistent ", "disabled"] as const) {
			expect(
				getReasoningConfig(ASTRA_63, {
					reasoningEffort: effort as "persistent",
				}).effort,
			).toBe("disabled");
		}
	});

	it("never swaps persistent for another effort, even on models without it", () => {
		for (const model of ["gpt-6.2-astra", "gpt-5.5", "gpt-5-codex", "gpt-5.1-codex-mini"]) {
			expect(getReasoningConfig(model, { reasoningEffort: "persistent" }).effort).toBe("disabled");
		}
		const reasoning = { effort: "disabled" as const, summary: "detailed" as const };
		expect(clampReasoningForModel(reasoning, "gpt-6.2-astra")).toBe(reasoning);
	});

	it("blocks a model fallback onto a target without persistent", () => {
		expect(isPersistentReasoningEffort("disabled")).toBe(true);
		expect(isPersistentReasoningEffort("max")).toBe(false);
		expect(persistentEffortBlocksFallback({ effort: "disabled" }, "gpt-6.2-astra")).toBe(true);
		expect(persistentEffortBlocksFallback({ effort: "persistent" }, "gpt-5.6-luna")).toBe(true);
		expect(persistentEffortBlocksFallback({ effort: "disabled" }, ASTRA_63)).toBe(false);
		expect(persistentEffortBlocksFallback({ effort: "max" }, "gpt-6.2-astra")).toBe(false);
		expect(persistentEffortBlocksFallback(undefined, "gpt-6.2-astra")).toBe(false);
	});

	it("lifts the non-streaming stall and total caps for persistent turns only", () => {
		const configured = { streamStallTimeoutMs: 45_000, maxStreamDurationMs: 300_000 };
		expect(resolveStreamLimitsForEffort("high", configured)).toBe(configured);
		expect(resolveStreamLimitsForEffort(undefined, configured)).toBe(configured);
		expect(resolveStreamLimitsForEffort("disabled", configured)).toEqual({
			streamStallTimeoutMs: 300_000,
			maxStreamDurationMs: 24 * 60 * 60 * 1000,
		});
		// A larger configured value still wins.
		expect(
			resolveStreamLimitsForEffort("persistent", {
				streamStallTimeoutMs: 900_000,
				maxStreamDurationMs: 48 * 60 * 60 * 1000,
			}),
		).toEqual({ streamStallTimeoutMs: 900_000, maxStreamDurationMs: 48 * 60 * 60 * 1000 });
	});

	it("skips fast-session tuning for a persistent request", async () => {
		const input = Array.from({ length: 3 }, (_, index) => ({
			type: "message" as const,
			role: "user" as const,
			content: `turn ${index}`,
		}));
		const run = (effort: string) =>
			transformRequestBody(
				{
					model: ASTRA_63,
					input: structuredClone(input),
					reasoning: { effort: effort as "disabled" },
				},
				"You are Codex.",
				{ global: {}, models: {} },
				true,
				true,
				"always",
				1,
			);
		const userTurns = (result: RequestBody) =>
			(result.input ?? []).filter((item) => item.role === "user").length;

		// Control: an ordinary effort is floored and the input trimmed.
		const tuned = await run("high");
		expect(tuned.reasoning?.effort).toBe("low");
		expect(userTurns(tuned)).toBeLessThan(input.length);

		const persistent = await run("persistent");
		expect(persistent.reasoning?.effort).toBe("disabled");
		expect(userTurns(persistent)).toBe(input.length);

		// An empty body effort falls through to the configured persistent one,
		// and the fast-session decision has to see that too.
		const configured = await transformRequestBody(
			{
				model: ASTRA_63,
				input: structuredClone(input),
				reasoning: { effort: "" as "disabled" },
			},
			"You are Codex.",
			{ global: { reasoningEffort: "persistent" }, models: {} },
			true,
			true,
			"always",
			1,
		);
		expect(configured.reasoning?.effort).toBe("disabled");
		expect(userTurns(configured)).toBe(input.length);
	});

	it.each(["native", "legacy"] as const)(
		"puts reasoning.effort disabled on the wire in %s mode",
		async (requestTransformMode) => {
			if (requestTransformMode === "legacy") {
				vi.stubGlobal(
					"fetch",
					vi.fn(async (input: RequestInfo | URL) => {
						if (String(input).includes("api.github.com/repos/openai/codex/releases")) {
							return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Response("You are Codex. ".repeat(32), {
							status: 200,
							headers: { etag: '"persistent-test-prompt"' },
						});
					}),
				);
			}
			const transformed = await transformRequestForCodex(
				{ method: "POST" },
				"https://chatgpt.com/backend-api/codex/responses",
				{ global: {}, models: {} },
				true,
				{
					model: `openai/${ASTRA_63}-persistent`,
					input: [{ type: "message", role: "user", content: "hi" }],
					reasoning: { effort: "persistent" as "disabled" },
				},
				{ requestTransformMode },
			);
			const wire = JSON.parse(String(transformed?.updatedInit.body)) as {
				model: string;
				reasoning?: { effort?: string };
			};
			expect(wire.model).toBe(ASTRA_63);
			expect(wire.reasoning?.effort).toBe("disabled");
		},
	);

	it("turns a backend rejection into a clear 400 that is not a rate limit or model gate", async () => {
		const upstream = {
			error: {
				message:
					"Invalid value: 'disabled'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.",
				type: "invalid_request_error",
				param: "reasoning.effort",
				code: "invalid_value",
			},
		};
		const result = await handleErrorResponse(
			new Response(JSON.stringify(upstream), {
				status: 400,
				headers: { "content-type": "application/json" },
			}),
		);
		expect(result.response.status).toBe(400);
		expect(result.rateLimit).toBeUndefined();
		expect(result.retryAsServerError).toBe(false);
		expect(getUnsupportedCodexModelInfo(result.errorBody).isUnsupported).toBe(false);
		const payload = result.errorBody as { error: { message: string; code: string } };
		expect(payload.error.code).toBe("invalid_value");
		expect(payload.error.message).toContain("'persistent' reasoning effort");
		expect(payload.error.message).toContain("Invalid value: 'disabled'");
	});

	it.each([
		"Invalid value: 'ultra'. Supported values are: 'low' and 'high'.",
		"Invalid value: 'bogus'. Supported values are: 'low', 'disabled'.",
		"Invalid value: 'bogus'. Allowed values: 'persistent'.",
	])("leaves other reasoning.effort errors alone: %s", async (message) => {
		const upstream = {
			error: {
				message,
				type: "invalid_request_error",
				param: "reasoning.effort",
				code: "invalid_value",
			},
		};
		const result = await handleErrorResponse(new Response(JSON.stringify(upstream), { status: 400 }));
		expect((result.errorBody as { error: { message: string } }).error.message).toBe(
			upstream.error.message,
		);
	});
});
