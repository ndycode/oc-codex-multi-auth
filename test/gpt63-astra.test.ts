import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { getNormalizedModel, MODEL_MAP } from "../lib/request/helpers/model-map.js";
import { getModelFamily, MODEL_FAMILIES } from "../lib/prompts/codex.js";
import { getReasoningConfig, normalizeModel } from "../lib/request/request-transformer.js";
import {
	DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN,
	getUnsupportedCodexModelInfo,
	handleErrorResponse,
	isEntitlementError,
	resolveUnsupportedCodexFallbackModel,
} from "../lib/request/fetch-helpers.js";
import { usesResponsesLite } from "../lib/request/helpers/responses-lite.js";
import { getCodexCatalogEntry } from "../lib/request/helpers/codex-catalog.js";
import { MAX_QUOTA_FALLBACK_SWITCHES } from "../lib/constants.js";

const ASTRA_63 = "gpt-6.3-astra";
const ASTRA_62 = "gpt-6.2-astra";
const EFFORTS_62 = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
const EFFORTS = [...EFFORTS_62, "persistent"] as const;

// The body the ChatGPT-account Codex backend returned for gpt-6.3-astra on
// 2026-12-12, while the model was live on the API but not in that catalog.
const CATALOG_REJECTION = {
	error: {
		message: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.",
		type: "invalid_request_error",
		param: "model",
		code: "model_not_found",
		subreason: "model_not_in_accessible_catalog",
	},
};

describe("GPT-6.3 Astra model support", () => {
	afterEach(() => delete process.env.CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK);

	it("normalizes the API id, effort selectors, and display names", () => {
		expect(normalizeModel(ASTRA_63)).toBe(ASTRA_63);
		expect(getNormalizedModel(ASTRA_63)).toBe(ASTRA_63);
		for (const effort of EFFORTS) {
			expect(normalizeModel(`${ASTRA_63}-${effort}`)).toBe(ASTRA_63);
			expect(normalizeModel(`openai/${ASTRA_63}-${effort}`)).toBe(ASTRA_63);
		}
		expect(normalizeModel("GPT 6.3 Astra (OAuth)")).toBe(ASTRA_63);
		expect(getModelFamily(`${ASTRA_63}-high`)).toBe(ASTRA_63);
		expect(getModelFamily("GPT 6.3 Astra (OAuth)")).toBe(ASTRA_63);
	});

	it("keeps GPT-6.2 Astra and the bare GPT-6 alias where they were", () => {
		expect(normalizeModel(ASTRA_62)).toBe(ASTRA_62);
		expect(getModelFamily(ASTRA_62)).toBe(ASTRA_62);
		expect(normalizeModel("gpt-6")).toBe("gpt-6-astra");
		expect(MODEL_MAP["gpt-6.3"]).toBeUndefined();
	});

	it("does not expose the rejected none/minimal efforts", () => {
		expect(MODEL_MAP[`${ASTRA_63}-none`]).toBeUndefined();
		expect(MODEL_MAP[`${ASTRA_63}-minimal`]).toBeUndefined();
	});

	it("mirrors GPT-6.2 Astra's family, lite shape, catalog metadata, and efforts", () => {
		expect(MODEL_FAMILIES).toContain(ASTRA_63);
		expect(usesResponsesLite(ASTRA_63)).toBe(true);
		expect(getCodexCatalogEntry(ASTRA_63)).toEqual(getCodexCatalogEntry(ASTRA_62));
		expect(getReasoningConfig(ASTRA_63, { reasoningEffort: "max" }).effort).toBe("max");
		expect(getReasoningConfig(ASTRA_63, { reasoningEffort: "ultra" }).effort).toBe("xhigh");
		expect(getReasoningConfig(ASTRA_63, { reasoningEffort: "none" }).effort).toBe("low");
	});

	it("steps down to GPT-6.2 Astra first, then follows its chain", () => {
		expect(DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN[ASTRA_63]).toEqual([
			ASTRA_62,
			...(DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN[ASTRA_62] ?? []),
		]);
		expect(DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN[ASTRA_63]?.length).toBeLessThanOrEqual(
			MAX_QUOTA_FALLBACK_SWITCHES,
		);
	});

	it("treats the live catalog rejection as an unsupported-model gate, not a plan or quota error", () => {
		const info = getUnsupportedCodexModelInfo(CATALOG_REJECTION);
		expect(info.isUnsupported).toBe(true);
		expect(info.unsupportedModel).toBe(ASTRA_63);
		expect(
			isEntitlementError(CATALOG_REJECTION.error.code, JSON.stringify(CATALOG_REJECTION)),
		).toBe(false);
	});

	it("auto-falls back to GPT-6.2 Astra on the catalog rejection, behind the GPT-6 opt-out", () => {
		const options = {
			requestedModel: `openai/${ASTRA_63}-high`,
			errorBody: CATALOG_REJECTION,
			attemptedModels: [ASTRA_63],
			fallbackOnUnsupportedCodexModel: false,
			fallbackToGpt52OnUnsupportedGpt53: true,
		};
		expect(resolveUnsupportedCodexFallbackModel(options)).toBe(ASTRA_62);
		process.env.CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK = "1";
		expect(resolveUnsupportedCodexFallbackModel(options)).toBeUndefined();
	});

	it("normalizes the upstream 400 into a clear unsupported error with no rate limit", async () => {
		const response = new Response(JSON.stringify(CATALOG_REJECTION), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
		const result = await handleErrorResponse(response);
		expect(result.response.status).toBe(400);
		expect(result.rateLimit).toBeUndefined();
		expect(result.retryAsServerError).toBe(false);
		expect(result.errorBody).toMatchObject({
			error: {
				code: "model_not_supported_with_chatgpt_account",
				type: "entitlement_error",
				unsupported_model: ASTRA_63,
			},
		});
		expect(
			resolveUnsupportedCodexFallbackModel({
				requestedModel: ASTRA_63,
				errorBody: result.errorBody,
				attemptedModels: [ASTRA_63],
				fallbackOnUnsupportedCodexModel: false,
				fallbackToGpt52OnUnsupportedGpt53: true,
			}),
		).toBe(ASTRA_62);
	});

	it("ships 6.2 Astra's six effort variants plus persistent in both config templates", () => {
		type ModelEntry = { name?: string; limit?: unknown; variants?: Record<string, unknown>; options?: unknown };
		const modern = JSON.parse(readFileSync("config/opencode-modern.json", "utf8")) as {
			provider: { openai: { models: Record<string, ModelEntry> } };
		};
		const legacy = JSON.parse(readFileSync("config/opencode-legacy.json", "utf8")) as {
			provider: { openai: { models: Record<string, ModelEntry> } };
		};
		const modernModels = modern.provider.openai.models;
		expect(Object.keys(modernModels[ASTRA_63]?.variants ?? {})).toEqual([...EFFORTS]);
		expect(modernModels[ASTRA_63]?.limit).toEqual(modernModels[ASTRA_62]?.limit);
		const { persistent, ...sharedVariants } = modernModels[ASTRA_63]?.variants ?? {};
		expect(sharedVariants).toEqual(modernModels[ASTRA_62]?.variants);
		expect(persistent).toMatchObject({ reasoningEffort: "persistent" });

		const legacyModels = legacy.provider.openai.models;
		expect(Object.keys(legacyModels).filter((id) => id.startsWith(`${ASTRA_63}-`))).toEqual(
			EFFORTS.map((effort) => `${ASTRA_63}-${effort}`),
		);
		expect(legacyModels[`${ASTRA_63}-persistent`]?.options).toMatchObject({
			reasoningEffort: "persistent",
		});
		for (const effort of EFFORTS_62) {
			expect(legacyModels[`${ASTRA_63}-${effort}`]?.options).toEqual(
				legacyModels[`${ASTRA_62}-${effort}`]?.options,
			);
		}
	});
});
