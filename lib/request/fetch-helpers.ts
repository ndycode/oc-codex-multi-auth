/**
 * Helper functions for the custom fetch implementation
 * These functions break down the complex fetch logic into manageable, testable units
 */

import type { Auth, OpencodeClient } from "@opencode-ai/sdk";
import {
	coordinatePersistedRefresh,
	type PersistedRefreshIdentity,
} from "../storage/coordinated-refresh.js";
import { logRequest, logError, logWarn, maskString } from "../logger.js";
import {
	ensureInstructionIdentity,
	getCodexInstructions,
	getModelFamily,
} from "../prompts/codex.js";
import {
	transformRequestBody,
	normalizeModel,
	upsertBackendModelIdentityMessage,
	clampReasoningForModel,
	getModelConfig,
} from "./request-transformer.js";
import {
	SERVICE_TIER_PRIORITY,
	buildRoutingHint,
	getCodexCatalogEntry,
	resolveServiceTierForModel,
} from "./helpers/codex-catalog.js";
import {
	GPT_55_MODEL_ID,
	GPT_56_LUNA_MODEL_ID,
	GPT_56_SOL_MODEL_ID,
	GPT_56_TERRA_MODEL_ID,
	GPT_6_ASTRA_MODEL_ID,
	GPT_6_LUNA_MODEL_ID,
	GPT_6_SOL_MODEL_ID,
	GPT_61_SOL_MODEL_ID,
	GPT_62_ASTRA_MODEL_ID,
	GPT_62_SOL_MODEL_ID,
	GPT_63_ASTRA_MODEL_ID,
} from "./helpers/model-map.js";
import { stripEffortSuffix } from "./helpers/effort-suffix.js";
import { PERSISTENT_WIRE_EFFORT } from "./helpers/persistent-effort.js";
import { canonicalizeFallbackModelKey } from "./helpers/fallback-model-key.js";
import {
	applyCyberAccessProgram,
	normalizeCyberAccessProgram,
	stripDaybreakSelector,
	type CyberAccessProgram,
} from "./helpers/cyber-access.js";
import {
	RESPONSES_LITE_HEADER,
	RESPONSES_LITE_HEADER_VALUE,
	shapeBodyForModel,
	usesResponsesLite,
} from "./helpers/responses-lite.js";
import { ensureFunctionToolStrictFalse } from "./helpers/tool-utils.js";
import { resolveClientIdentity } from "./helpers/client-identity.js";
import { convertSseToJson, ensureContentType, readBoundedResponseText } from "./response-handler.js";
import type { OAuthAuthDetails, UserConfig, RequestBody } from "../types.js";
import {
	CodexAuthError,
	StorageTransactionContentionError,
} from "../errors.js";
import {
	DEACTIVATED_WORKSPACE_ERROR_CODE,
	isInvalidatedAuthTokenMessage,
} from "../error-sentinels.js";
import {
	getQuotaExhaustedResetAtMs,
	isQuotaWindowDisabled,
	MAX_QUOTA_RESET_HORIZON_MS,
	parseCodexQuotaWindows,
} from "../quota-windows.js";
import { isRecord } from "../utils.js";
import {
        CODEX_BASE_URL,
        HTTP_STATUS,
        OPENAI_HEADERS,
        OPENAI_HEADER_VALUES,
        URL_PATHS,
        ERROR_MESSAGES,
        LOG_STAGES,
} from "../constants.js";

export interface RateLimitInfo {
        retryAfterMs: number;
        code?: string;
}

export interface EntitlementError {
        isEntitlement: true;
        code: string;
        message: string;
}

/**
 * Build an AbortError for caller-cancellation during retry/backoff waits.
 *
 * The request retry loop (index.ts) awaits sleeps that watch the caller
 * AbortSignal. A bare `new Error("Aborted")` surfaced as an opaque, unnamed
 * error and dropped `signal.reason` (issue #176). This mirrors the fetch-path
 * behavior and the `isAbortError` convention in lib/codex-usage.ts: when the
 * signal carries an Error reason it is propagated as-is; otherwise a fresh
 * Error named "AbortError" is returned (carrying a string reason if present).
 */
export function createAbortError(signal?: AbortSignal | null): Error {
        const reason = signal?.reason;
        if (reason instanceof Error) {
                // Preserve the original message/stack, but ensure the result is
                // recognizable as an abort by isAbortError (lib/codex-usage.ts checks
                // name === "AbortError"). A caller may abort with a generic Error.
                if (reason.name !== "AbortError") {
                        reason.name = "AbortError";
                }
                return reason;
        }
        const err = new Error(
                typeof reason === "string" && reason.length > 0 ? reason : "Aborted",
        );
        err.name = "AbortError";
        return err;
}

const CODEX_BASE_URL_OBJECT = new URL(CODEX_BASE_URL);
const CODEX_BASE_PATH_PREFIX = CODEX_BASE_URL_OBJECT.pathname.endsWith("/")
	? CODEX_BASE_URL_OBJECT.pathname.slice(0, -1)
	: CODEX_BASE_URL_OBJECT.pathname;

const CHATGPT_CODEX_UNSUPPORTED_MODEL_CODE = "model_not_supported_with_chatgpt_account";
const CHATGPT_CODEX_UNSUPPORTED_MODEL_PATTERN =
	/model is not supported when using codex with a chatgpt account/i;
const NORMALIZED_UNSUPPORTED_MODEL_PATTERN =
	/the model ['"]([^'"]+)['"] is not currently available for this chatgpt account/i;
export const DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN: Record<string, string[]> = {
	// GPT-6.3 Astra is on the OpenAI API but not yet in the ChatGPT-account
	// Codex catalog, which rejects it with `model_not_in_accessible_catalog`.
	// It steps down to GPT-6.2 Astra first, then follows that row. Nine
	// targets, so MAX_QUOTA_FALLBACK_SWITCHES must allow nine hops.
	[GPT_63_ASTRA_MODEL_ID]: [
		GPT_62_ASTRA_MODEL_ID,
		GPT_62_SOL_MODEL_ID,
		GPT_61_SOL_MODEL_ID,
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	// GPT-6.2 rows follow the same general ladder and end at the terminal Luna
	// tier.
	[GPT_62_ASTRA_MODEL_ID]: [
		GPT_62_SOL_MODEL_ID,
		GPT_61_SOL_MODEL_ID,
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	[GPT_62_SOL_MODEL_ID]: [
		GPT_61_SOL_MODEL_ID,
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	// The general rows follow one order, most capable first:
	//
	//   gpt-6-astra > gpt-6.1-sol > gpt-6-sol > gpt-5.6-sol > gpt-5.6-terra
	//     > gpt-5.5 > gpt-6-luna > gpt-5.6-luna
	//
	// and each row is that order's tail after its own model. The resolver walks
	// the chain of whichever model it is CURRENTLY on, so a row that is not a
	// suffix of the others dead-ends the walk early. Every walk ends on the
	// terminal, `gpt-5.6-luna`, whose row lists everything else (minus Astra),
	// so every entry point reaches every live general model.
	//
	// The terminal is `gpt-5.6-luna`, not `gpt-5.5`: OpenAI's Codex model docs
	// say GPT-5.5 retires from Codex with ChatGPT sign-in on 2026-10-14. 5.6
	// Luna is listed for every plan and has no retirement date. `gpt-5.2`, the
	// terminal before that, left the catalog in openai/codex #44250.
	//
	// A GPT-6 tier crosses to the matching 5.6 tier before its GPT-6 sibling:
	// Sol and Luna joined the catalog on 2026-09-22 (openai/codex 49e95cc7), so
	// an entitlement 400 on one GPT-6 tier most likely means the account is not
	// in the GPT-6 rollout yet, and the sibling would fail the same way.
	//
	// Astra is never a target: it is the frontier tier, so nothing degrades
	// into it. The Daybreak tiers are absent entirely. They are cyber-specialty
	// models (`model_specialty: "cyber"`); silently degrading a Daybreak request
	// onto a general model would answer a security-research prompt with a model
	// that was never asked for. They fail loudly instead.
	[GPT_6_ASTRA_MODEL_ID]: [
		GPT_61_SOL_MODEL_ID,
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	// GPT-6.1 Sol sits directly under Astra: OpenAI markets it as "near-Astra
	// performance", and it became the default catalog model on 2026-09-29
	// (openai/codex b1e72963). Its row is the general order's tail after it.
	[GPT_61_SOL_MODEL_ID]: [
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	[GPT_6_SOL_MODEL_ID]: [
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	[GPT_56_SOL_MODEL_ID]: [
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	[GPT_56_TERRA_MODEL_ID]: [GPT_55_MODEL_ID, GPT_6_LUNA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	// The catalog names `gpt-6-sol` as gpt-5.5's `upgrade`, so its row leads
	// with it rather than being a plain suffix. `gpt-6.1-sol` follows as the
	// remaining live general above 5.5 in the order, keeping the invariant
	// that every entry point reaches every live general model.
	[GPT_55_MODEL_ID]: [
		GPT_6_SOL_MODEL_ID,
		GPT_61_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_6_LUNA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	// The two Luna tiers end the order, so both rows go up after trying each
	// other: a walk hops between them, and whichever row it is on then has to
	// list the rest, or the walk dead-ends. gpt-5.6-luna leads with gpt-6-luna,
	// its catalog `upgrade`. The warm ping starts at gpt-6-luna and reaches 7
	// models, exactly WARM_ATTEMPT_HARD_CEILING (lib/accounts/warm-request.ts).
	[GPT_6_LUNA_MODEL_ID]: [
		GPT_56_LUNA_MODEL_ID,
		GPT_61_SOL_MODEL_ID,
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
	],
	[GPT_56_LUNA_MODEL_ID]: [
		GPT_6_LUNA_MODEL_ID,
		GPT_61_SOL_MODEL_ID,
		GPT_6_SOL_MODEL_ID,
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_55_MODEL_ID,
	],

	// Retired ids lead with the successor OpenAI names for them: gpt-5.4 ->
	// gpt-6-sol, gpt-5.4-mini -> gpt-6-luna (Codex models docs; both retired
	// from Codex on 2026-08-31). `gpt-5.4-mini` has since left the catalog
	// entirely (#44250), but Codex keeps migrating saved selections of it to
	// Luna, so this row keeps doing the same. Each row ends on the terminal.
	"gpt-5.4": [GPT_6_SOL_MODEL_ID, GPT_56_TERRA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	"gpt-5.4-mini": [GPT_6_LUNA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	// `gpt-5.4-nano` never had a catalog entry, so no upgrade directive to
	// follow; it takes the budget line like its mini sibling.
	"gpt-5.4-nano": [GPT_6_LUNA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	// GPT-5.4 Pro has no catalog entry either; it inherits the 5.4 line's
	// successor rather than degrading onto retired gpt-5.4 first.
	"gpt-5.4-pro": [GPT_6_SOL_MODEL_ID, GPT_56_TERRA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	// gpt-5-codex was shut down on 2026-07-23 (API deprecations page); a
	// hand-typed selection still gets a way out.
	"gpt-5-codex": [GPT_56_TERRA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	// gpt-5.1-codex-max and gpt-5.1-codex-mini went down in the same 2026-07-23
	// API shutdown and are still routed when typed by hand. The docs name
	// gpt-5.6-sol as the max successor and gpt-5.6-terra as the mini successor
	// (docs/configuration.md); both rows end on the terminal so a blocked
	// successor still walks out like every other retired-model row.
	"gpt-5.1-codex-max": [
		GPT_56_SOL_MODEL_ID,
		GPT_56_TERRA_MODEL_ID,
		GPT_56_LUNA_MODEL_ID,
	],
	"gpt-5.1-codex-mini": [GPT_56_TERRA_MODEL_ID, GPT_56_LUNA_MODEL_ID],
	// Legacy selectors normalize to `gpt-5-codex` before lookup during the
	// request path. Keep these historical entries for direct helper callers and
	// custom-chain documentation; the canonical `gpt-5-codex` edge above is the
	// runtime path for default OpenCode selectors.
	"gpt-5.3-codex-spark": ["gpt-5-codex", "gpt-5.3-codex", "gpt-5.2-codex"],
	"gpt-5.3-codex": ["gpt-5-codex", "gpt-5.2-codex"],
	"gpt-5.2-codex": ["gpt-5-codex"],
	"gpt-5.1-codex": ["gpt-5-codex"],
};

const DEFAULT_AUTO_FALLBACK_ENTRY_OPT_OUT_ENV: Record<string, string> = {
	[GPT_55_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT55_AUTO_FALLBACK",
	"gpt-5-codex": "CODEX_AUTH_DISABLE_CODEX_AUTO_FALLBACK",
	// GPT-5.6 shipped as a limited preview, so entitlement 400s on these
	// default selectors are expected for most accounts. Auto-degrading down the
	// tier chain (sol -> terra -> luna -> gpt-5.5) keeps the documented preview
	// behavior without requiring `unsupportedCodexPolicy: "fallback"` (#196).
	[GPT_56_SOL_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT56_AUTO_FALLBACK",
	[GPT_56_TERRA_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT56_AUTO_FALLBACK",
	[GPT_56_LUNA_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT56_AUTO_FALLBACK",
	// Every GPT-6 tier is mid-rollout, so the same reasoning applies one
	// generation up. One switch covers the generation, like the 5.6 one.
	[GPT_6_ASTRA_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
	[GPT_6_SOL_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
	[GPT_6_LUNA_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
	[GPT_61_SOL_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
	[GPT_62_ASTRA_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
	[GPT_62_SOL_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
	[GPT_63_ASTRA_MODEL_ID]: "CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK",
};

function getDefaultAutoFallbackOptOutEnv(model: string): string | undefined {
	return Object.hasOwn(DEFAULT_AUTO_FALLBACK_ENTRY_OPT_OUT_ENV, model)
		? DEFAULT_AUTO_FALLBACK_ENTRY_OPT_OUT_ENV[model]
		: undefined;
}

/**
 * Models the default auto-fallback may keep degrading *from* after it has
 * already hopped off an entry model.
 *
 * Entry models (those in DEFAULT_AUTO_FALLBACK_ENTRY_OPT_OUT_ENV) resolve
 * themselves, so only non-entry intermediates need listing, and only those that
 * own a row in DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN: membership here gates
 * *whether* auto-fallback is allowed to continue, but the resolver still reads
 * `chain[currentModel]`, so a member with no row of its own returns undefined
 * either way.
 */
const DEFAULT_AUTO_FALLBACK_CONTINUATION_MODELS = new Set([
	"gpt-5.4",
	"gpt-5.4-mini",
]);

function resolveAutoFallbackEntryModel(
	currentModel: string,
	attempted: Set<string>,
): string | undefined {
	if (getDefaultAutoFallbackOptOutEnv(currentModel) !== undefined) {
		return currentModel;
	}
	if (!DEFAULT_AUTO_FALLBACK_CONTINUATION_MODELS.has(currentModel)) {
		return undefined;
	}
	for (const model of attempted) {
		if (getDefaultAutoFallbackOptOutEnv(model) !== undefined) {
			return model;
		}
	}
	return undefined;
}

export interface UnsupportedCodexModelInfo {
	isUnsupported: boolean;
	code?: string;
	message?: string;
	unsupportedModel?: string;
}

export interface ResolveUnsupportedCodexFallbackOptions {
	requestedModel: string | undefined;
	errorBody: unknown;
	attemptedModels?: Iterable<string>;
	fallbackOnUnsupportedCodexModel: boolean;
	fallbackToGpt52OnUnsupportedGpt53: boolean;
	customChain?: Record<string, string[]>;
}

function canonicalizeModelName(model: string | undefined): string | undefined {
	return canonicalizeFallbackModelKey(model);
}

function normalizeFallbackChain(
	customChain: Record<string, string[]> | undefined,
): Record<string, string[]> {
	// Null-prototype: both the keys written here and the keys read out of it are
	// caller-controlled. A `customChain` entry named `__proto__` reassigns a
	// plain object's prototype instead of adding a row, and a lookup for
	// `constructor` returns an inherited member rather than `undefined`.
	const normalized: Record<string, string[]> = Object.create(null);
	for (const [key, values] of Object.entries(DEFAULT_UNSUPPORTED_CODEX_FALLBACK_CHAIN)) {
		const normalizedKey = canonicalizeModelName(key);
		if (!normalizedKey) continue;
		normalized[normalizedKey] = values
			.map((value) => canonicalizeModelName(value))
			.filter((value): value is string => !!value);
	}

	if (!customChain) {
		return normalized;
	}

	for (const [key, values] of Object.entries(customChain)) {
		const normalizedKey = canonicalizeModelName(key);
		if (!normalizedKey || !Array.isArray(values)) continue;
		const normalizedValues = values
			.map((value) => canonicalizeModelName(value))
			.filter((value): value is string => !!value);
		if (normalizedValues.length > 0) {
			normalized[normalizedKey] = normalizedValues;
		}
	}

	return normalized;
}

export function extractUnsupportedCodexModelFromText(bodyText: string): string | undefined {
	const directMatch = bodyText.match(
		/['"]([^'"]+)['"]\s+model is not supported when using codex with a chatgpt account/i,
	);
	if (directMatch?.[1]) {
		return canonicalizeModelName(directMatch[1]);
	}
	const normalizedMatch = bodyText.match(NORMALIZED_UNSUPPORTED_MODEL_PATTERN);
	if (normalizedMatch?.[1]) {
		return canonicalizeModelName(normalizedMatch[1]);
	}
	return undefined;
}

/**
 * Both unsupported-model wordings the verdict can legitimately fire on: the
 * raw upstream ChatGPT phrasing AND the phrasing this plugin itself emits in
 * normalizeErrorPayload. A peer plugin/proxy, or a re-normalized payload
 * flowing back through handleErrorResponse, only carries the normalized
 * wording — gating the verdict on the upstream phrasing alone let those
 * errors sail past the fallback resolver.
 */
function isUnsupportedCodexModelMessage(text: string): boolean {
	return (
		CHATGPT_CODEX_UNSUPPORTED_MODEL_PATTERN.test(text) ||
		NORMALIZED_UNSUPPORTED_MODEL_PATTERN.test(text)
	);
}

function isUnsupportedCodexModelForChatGpt(status: number, bodyText: string): boolean {
	if (status !== HTTP_STATUS.BAD_REQUEST) return false;
	if (!bodyText) return false;
	return isUnsupportedCodexModelMessage(bodyText);
}

export function getUnsupportedCodexModelInfo(
	errorBody: unknown,
): UnsupportedCodexModelInfo {
	if (!isRecord(errorBody)) {
		return { isUnsupported: false };
	}

	const directDetail =
		typeof errorBody.detail === "string" ? errorBody.detail : undefined;
	const maybeError = errorBody.error;
	if (!isRecord(maybeError)) {
		const unsupportedModel = directDetail
			? extractUnsupportedCodexModelFromText(directDetail)
			: undefined;
		return {
			isUnsupported: directDetail
				? isUnsupportedCodexModelMessage(directDetail)
				: false,
			message: directDetail,
			unsupportedModel: unsupportedModel ?? undefined,
		};
	}

	const code = typeof maybeError.code === "string" ? maybeError.code : undefined;
	const message =
		typeof maybeError.message === "string" ? maybeError.message : undefined;
	const unsupportedModelFromPayload =
		typeof maybeError.unsupported_model === "string"
			? maybeError.unsupported_model
			: undefined;
	const unsupportedModel = unsupportedModelFromPayload
		? canonicalizeModelName(unsupportedModelFromPayload)
		: extractUnsupportedCodexModelFromText(message ?? "");
	const isUnsupported =
		code === CHATGPT_CODEX_UNSUPPORTED_MODEL_CODE ||
		(message ? isUnsupportedCodexModelMessage(message) : false);

	return {
		isUnsupported,
		code,
		message,
		unsupportedModel: unsupportedModel ?? undefined,
	};
}

/**
 * Whether the default auto-fallback (the one that does NOT require
 * `unsupportedCodexPolicy: "fallback"`) currently applies to `currentModel`.
 *
 * Exported so a caller degrading for a reason OTHER than an entitlement 400 —
 * notably a fully quota-blocked pool — gates on exactly the same entry models
 * and opt-out env vars instead of inventing a second policy.
 */
export function isDefaultAutoFallbackModel(
	currentModel: string,
	attemptedModels?: Iterable<string>,
): boolean {
	const attempted = new Set<string>();
	for (const model of attemptedModels ?? []) {
		const normalized = canonicalizeModelName(model);
		if (normalized) attempted.add(normalized);
	}
	const entryModel = resolveAutoFallbackEntryModel(
		canonicalizeModelName(currentModel) ?? currentModel,
		attempted,
	);
	const optOutEnv = entryModel
		? getDefaultAutoFallbackOptOutEnv(entryModel)
		: undefined;
	return !!optOutEnv && process.env[optOutEnv] !== "1";
}

export interface PickFallbackChainTargetOptions {
	currentModel: string;
	attemptedModels?: Iterable<string>;
	customChain?: Record<string, string[]>;
	fallbackToGpt52OnUnsupportedGpt53?: boolean;
}

/**
 * Walk the fallback chain and return the next model worth trying.
 *
 * This is the single chain-walking policy: both the entitlement fallback and
 * the quota/rate-limit fallback go through it, so the two can never drift.
 * It decides only what comes NEXT in the chain — whether degrading is allowed
 * at all is the caller's gate.
 */
export function pickFallbackChainTarget(
	options: PickFallbackChainTargetOptions,
): string | undefined {
	const currentModel = canonicalizeModelName(options.currentModel);
	if (!currentModel) return undefined;

	const attempted = new Set<string>();
	for (const model of options.attemptedModels ?? []) {
		const normalized = canonicalizeModelName(model);
		if (normalized) attempted.add(normalized);
	}

	const chain = normalizeFallbackChain(options.customChain);
	const targets = chain[currentModel] ?? [];
	// `Array.isArray`, not just a length check. `currentModel` comes from the
	// caller's `body.model`, so it can be any `Object.prototype` member name. On
	// a plain object `chain["constructor"]` returns the Object constructor: a
	// truthy non-array whose `.length` is 1, so an emptiness check passes it
	// through and the `for...of` below throws `targets is not iterable` inside
	// the request path. The chain is null-prototype now as well; this guard also
	// covers a `customChain` value that is not an array.
	if (!Array.isArray(targets) || targets.length === 0) return undefined;

	for (const target of targets) {
		if (!options.fallbackToGpt52OnUnsupportedGpt53 &&
			currentModel === "gpt-5.3-codex" &&
			target === "gpt-5.2-codex") {
			continue;
		}
		if (target === currentModel) continue;
		if (attempted.has(target)) continue;
		return target;
	}

	return undefined;
}

export function resolveUnsupportedCodexFallbackModel(
	options: ResolveUnsupportedCodexFallbackOptions,
): string | undefined {
	const unsupported = getUnsupportedCodexModelInfo(options.errorBody);
	if (!unsupported.isUnsupported) return undefined;

	const requestedModel = canonicalizeModelName(options.requestedModel);
	const currentModel = requestedModel ?? unsupported.unsupportedModel;
	if (!currentModel) return undefined;

	const attempted = new Set<string>();
	for (const model of options.attemptedModels ?? []) {
		const normalized = canonicalizeModelName(model);
		if (normalized) attempted.add(normalized);
	}

	// The backend gates some public selector ids per account/workspace. When the
	// selected id is a default UI selector, auto-fallback prevents exhausting every
	// pooled account with the same unsupported-model response. Continuation models
	// such as `gpt-5.4` only auto-fallback when the attempted set proves the chain
	// started from a default entry point; direct user selection remains strict.
	const autoFallbackEntryModel = resolveAutoFallbackEntryModel(
		currentModel,
		attempted,
	);
	const autoFallbackOptOutEnv = autoFallbackEntryModel
		? getDefaultAutoFallbackOptOutEnv(autoFallbackEntryModel)
		: undefined;
	const shouldAutoFallbackForDefaultSelector =
		!!autoFallbackOptOutEnv && process.env[autoFallbackOptOutEnv] !== "1";

	if (
		!options.fallbackOnUnsupportedCodexModel &&
		!shouldAutoFallbackForDefaultSelector
	) {
		return undefined;
	}

	return pickFallbackChainTarget({
		currentModel,
		attemptedModels: attempted,
		customChain: options.customChain,
		fallbackToGpt52OnUnsupportedGpt53: options.fallbackToGpt52OnUnsupportedGpt53,
	});
}

/**
 * Returns true when the legacy `gpt-5.3-codex -> gpt-5.2-codex` edge is available.
 */
export function shouldFallbackToGpt52OnUnsupportedGpt53(
	requestedModel: string | undefined,
	errorBody: unknown,
): boolean {
	if (canonicalizeModelName(requestedModel) !== "gpt-5.3-codex") {
		return false;
	}

	return (
		resolveUnsupportedCodexFallbackModel({
			requestedModel,
			errorBody,
			// Skip the canonical `gpt-5-codex` step and probe whether the legacy
			// gpt-5.2 edge is still active under current policy/toggles.
			attemptedModels: ["gpt-5-codex"],
			fallbackOnUnsupportedCodexModel: true,
			fallbackToGpt52OnUnsupportedGpt53: true,
		}) === "gpt-5.2-codex"
	);
}

/**
 * Checks if an error code indicates an entitlement/subscription issue
 * These errors should NOT be treated as rate limits because:
 * 1. They won't resolve by waiting
 * 2. They won't resolve by switching accounts (all accounts likely have same issue)
 * 3. User needs to upgrade their subscription
 */
export function isEntitlementError(code: string, bodyText: string): boolean {
        const haystack = `${code} ${bodyText}`.toLowerCase();
        // "usage_not_included" means the subscription doesn't include this feature
        // This is different from "usage_limit_reached" which is a temporary quota limit
        return /usage_not_included|not.included.in.your.plan|subscription.does.not.include/i.test(haystack);
}

/**
 * Creates a user-friendly entitlement error response
 */
export function createEntitlementErrorResponse(_bodyText: string): Response {
        const message = 
                "This model is not included in your ChatGPT subscription. " +
                "Please check that your account or workspace has access to Codex models (Plus/Pro/Business/Enterprise). " +
                "If you recently subscribed or switched workspaces, try logging out and back in with `opencode auth login`.";
        
        const payload = {
                error: {
                        message,
                        type: "entitlement_error",
                        code: "usage_not_included",
                },
        };

        return new Response(JSON.stringify(payload), {
                status: 403, // Forbidden - not a rate limit
                statusText: "Forbidden",
                headers: { "content-type": "application/json; charset=utf-8" },
        });
}

export interface ErrorHandlingResult {
        response: Response;
        rateLimit?: RateLimitInfo;
        errorBody?: unknown;
        retryAsServerError?: boolean;
        /**
         * Whether this response's `x-codex-*` quota headers describe the account's
         * real quota state. See {@link isQuotaHeaderAuthority}.
         */
        quotaHeadersAuthoritative?: boolean;
}

export interface ErrorHandlingOptions {
	requestCorrelationId?: string;
	threadId?: string;
}

export interface ErrorDiagnostics {
	requestId?: string;
	cfRay?: string;
	correlationId?: string;
	threadId?: string;
	httpStatus?: number;
}

function getStructuredErrorCode(errorBody: unknown): string | undefined {
	if (!isRecord(errorBody)) return undefined;

	const directCode = errorBody.code;
	if (typeof directCode === "string" && directCode.trim()) return directCode.trim();

	const detail = errorBody.detail;
	if (isRecord(detail)) {
		const detailCode = detail.code;
		if (typeof detailCode === "string" && detailCode.trim()) return detailCode.trim();
	}

	const nestedError = errorBody.error;
	if (isRecord(nestedError)) {
		const nestedCode = nestedError.code ?? nestedError.type;
		if (typeof nestedCode === "string" && nestedCode.trim()) return nestedCode.trim();
	}

	return undefined;
}

function getStructuredErrorMessage(errorBody: unknown): string | undefined {
	if (typeof errorBody === "string") return errorBody.trim() || undefined;
	if (!isRecord(errorBody)) return undefined;

	const nestedError = errorBody.error;
	if (isRecord(nestedError) && typeof nestedError.message === "string" && nestedError.message.trim()) {
		return nestedError.message;
	}

	const directMessage = errorBody.message;
	if (typeof directMessage === "string" && directMessage.trim()) return directMessage;

	const detail = errorBody.detail;
	if (typeof detail === "string" && detail.trim()) return detail;
	if (isRecord(detail) && typeof detail.message === "string" && detail.message.trim()) {
		return detail.message;
	}

	return undefined;
}

/**
 * Auth error codes the Codex/OpenAI backend uses for a specifically invalidated
 * or revoked OAuth token. Kept deliberately narrow: generic codes like
 * `unauthorized` (permission-denied) or `invalid_api_key` (wrong key) are
 * excluded so the status-less code/message fallback cannot cool down a healthy
 * account on a non-token error. HTTP 401 remains the primary signal; these are
 * only a fallback for paths that carry a structured code but no status. Distinct
 * from rate limits (429) and entitlement gates (403/`model_not_supported_*`),
 * which have their own rotation/fallback paths.
 */
const INVALIDATED_AUTH_TOKEN_CODE_PATTERN =
	/^(?:invalid_token|invalid_grant|token_expired|token_revoked)$/i;

/**
 * Detects the "authentication token invalidated" failure on the *request* path
 * (as opposed to the token-refresh path in {@link refreshAndUpdateToken}).
 *
 * The backend returns HTTP 401 with a body like
 * "Your authentication token has been invalidated. Please try signing in
 * again." When the access token presented for a request is rejected, the owning
 * account must be cooled down and the request rotated to the next healthy
 * account — otherwise persisted family routing keeps pinning every request to
 * the dead account slot (issue #171).
 *
 * Driven primarily by the HTTP 401 status; the structured code and message are
 * fallbacks for paths (probe/exception) that only carry an error string.
 */
export function isInvalidatedAuthTokenError(errorBody: unknown, status?: number): boolean {
	if (status === HTTP_STATUS.UNAUTHORIZED) return true;
	const code = getStructuredErrorCode(errorBody);
	if (code && INVALIDATED_AUTH_TOKEN_CODE_PATTERN.test(code)) return true;
	return isInvalidatedAuthTokenMessage(getStructuredErrorMessage(errorBody));
}

function isServerOverloadedError(errorBody: unknown): boolean {
	if (!isRecord(errorBody)) return false;

	const maybeError = errorBody.error;
	if (!isRecord(maybeError)) return false;
	const code = typeof maybeError.code === "string" ? maybeError.code : undefined;
	const type = typeof maybeError.type === "string" ? maybeError.type : undefined;
	const maybeMessage = typeof maybeError.message === "string"
		? maybeError.message.toLowerCase()
		: "";

	if (code === "server_is_overloaded") {
		return true;
	}

	if (type === "service_unavailable_error") {
		return true;
	}

	if (code === "server_error" && type === "server_error") {
		return true;
	}

	const maybeContext = maybeError.context;
	return (
		isRecord(maybeContext) &&
		typeof maybeContext.type === "string" &&
		maybeContext.type === "service_unavailable_error" &&
		/overloaded|try again later/.test(maybeMessage)
	);
}

export function isDeactivatedWorkspaceError(errorBody: unknown, status?: number): boolean {
	if (status !== undefined && status !== 402) return false;
	const code = getStructuredErrorCode(errorBody);
	return code === DEACTIVATED_WORKSPACE_ERROR_CODE;
}

/**
 * Determines if the current auth token needs to be refreshed
 * @param auth - Current authentication state
 * @param skewMs - Refresh this many ms before actual expiry (clamped to >= 0)
 * @returns True if token is expired, invalid, or expires within `skewMs`
 */
export function shouldRefreshToken(auth: Auth, skewMs = 0): boolean {
	if (auth.type !== "oauth") return true;
	if (!auth.access) return true;

	// Non-finite input is corrupt state, not a policy decision. NaN skew made
	// `expires <= now + NaN` permanently false (an expired token was used
	// forever); Infinity skew made it permanently true (a refresh on every
	// request). A non-finite expiry means the stored credential is unreadable
	// — refreshing is the repair path.
	if (!Number.isFinite(auth.expires)) return true;
	const safeSkewMs = Number.isFinite(skewMs)
		? Math.max(0, Math.floor(skewMs))
		: 0;
	return auth.expires <= Date.now() + safeSkewMs;
}

/**
 * Refreshes the OAuth token and updates stored credentials
 * @param currentAuth - Current auth state
 * @param client - Opencode client for updating stored credentials
 * @returns Updated auth (throws on failure)
 */
export async function refreshAndUpdateToken(
	currentAuth: OAuthAuthDetails,
	client: OpencodeClient | undefined,
	identity: Omit<PersistedRefreshIdentity, "refreshToken"> = {},
): Promise<OAuthAuthDetails> {
	const refreshToken = currentAuth.refresh;
	let refreshResult: Awaited<ReturnType<typeof coordinatePersistedRefresh>>;
	try {
		refreshResult = await coordinatePersistedRefresh({ ...identity, refreshToken });
	} catch (error) {
		if (error instanceof StorageTransactionContentionError) {
			throw new CodexAuthError(error.message, {
				cause: error,
				retryable: true,
				refreshFailureReason: "storage_contention",
			});
		}
		throw error;
	}

	if (refreshResult.type === "failed") {
		// Distinguish transient failures (network blip / upstream 5xx) from
		// genuine auth invalidation. Transient failures must NOT count toward
		// permanent account removal — the credentials are still valid.
		const reason = refreshResult.reason;
		const statusCode =
			typeof refreshResult.statusCode === "number"
				? refreshResult.statusCode
				: undefined;
		const isTransient =
			reason === "network_error" ||
			reason === "invalid_response" ||
			(reason === "http_error" &&
				statusCode !== undefined &&
				statusCode >= 500);
		throw new CodexAuthError(ERROR_MESSAGES.TOKEN_REFRESH_FAILED, {
			retryable: isTransient,
			refreshFailureReason: reason,
			statusCode,
		});
	}

	const currentScope = currentAuth.scope;
	const nextScope = refreshResult.scope ?? currentScope;

	await client?.auth.set({
		path: { id: "openai" },
		body: {
			type: "oauth",
			access: refreshResult.access,
			refresh: refreshResult.refresh,
			expires: refreshResult.expires,
			scope: nextScope,
			multiAccount: true,
		} as Parameters<OpencodeClient["auth"]["set"]>[0]["body"],
	});

	currentAuth.access = refreshResult.access;
	currentAuth.refresh = refreshResult.refresh;
	currentAuth.expires = refreshResult.expires;
	currentAuth.scope = nextScope;

	return currentAuth;
}

/**
 * Extracts URL string from various request input types
 * @param input - Request input (string, URL, or Request object)
 * @returns URL string
 */
export function extractRequestUrl(input: Request | string | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

/**
 * Rewrites OpenAI API URLs to Codex backend URLs
 * @param url - Original URL
 * @returns Rewritten URL for Codex backend
 */
export function rewriteUrlForCodex(url: string): string {
	const parsedUrl = new URL(url);
	// A path that is already Codex-shaped must not be rewritten again:
	// `/responses` is a substring of `/codex/responses`, so the naive replace
	// produced `/backend-api/codex/codex/responses` for already-prefixed input
	// (e.g. a caller passing a Codex URL straight through, or a double pass of
	// this helper).
	const rewrittenPath = parsedUrl.pathname.includes(URL_PATHS.CODEX_RESPONSES)
		? parsedUrl.pathname
		: parsedUrl.pathname.includes(URL_PATHS.RESPONSES)
			? parsedUrl.pathname.replace(
					URL_PATHS.RESPONSES,
					URL_PATHS.CODEX_RESPONSES,
				)
			: parsedUrl.pathname;
	const normalizedPath =
		rewrittenPath === CODEX_BASE_PATH_PREFIX ||
		rewrittenPath.startsWith(`${CODEX_BASE_PATH_PREFIX}/`)
			? rewrittenPath
			: `${CODEX_BASE_PATH_PREFIX}${rewrittenPath.startsWith("/") ? rewrittenPath : `/${rewrittenPath}`}`;

	parsedUrl.protocol = CODEX_BASE_URL_OBJECT.protocol;
	parsedUrl.username = "";
	parsedUrl.password = "";
	parsedUrl.host = CODEX_BASE_URL_OBJECT.host;
	parsedUrl.pathname = normalizedPath;

	return parsedUrl.toString();
}

/**
 * Transforms request body and logs the transformation
 * Fetches model-specific Codex instructions based on the request model
 *
 * @param init - Request init options
 * @param url - Request URL
 * @param userConfig - User configuration
 * @param codexMode - Enable CODEX_MODE (bridge prompt instead of tool remap)
 * @param parsedBody - Pre-parsed body to avoid double JSON.parse (optional)
 * @param options - Transform overrides: `requestTransformMode` (`native` | `legacy`),
 *   `fastSession`, `fastSessionStrategy`, and `fastSessionMaxInputItems`
 * @returns Transformed body and updated init, or undefined if no body
 */
/**
 * The service tier the user or host asked for, before per-model filtering.
 * Precedence: the body's `service_tier` (the host's `serviceTier` provider
 * option), then `providerOptions.openai.serviceTier`, then the plugin's
 * per-model/global `serviceTier` config, then a `-fast` model selector
 * (e.g. `gpt-5.5-fast`), which means Codex's Fast tier.
 */
export function getRequestedServiceTier(
	originalModel: string | undefined,
	body: RequestBody,
	userConfig: UserConfig,
): string | undefined {
	const fromBody = body.service_tier;
	if (typeof fromBody === "string" && fromBody.trim()) return fromBody;
	const fromProvider = body.providerOptions?.openai?.serviceTier;
	if (typeof fromProvider === "string" && fromProvider.trim()) return fromProvider;
	if (originalModel) {
		const fromConfig = getModelConfig(originalModel, userConfig).serviceTier;
		if (typeof fromConfig === "string" && fromConfig.trim()) return fromConfig;
		const bare = originalModel.includes("/")
			? (originalModel.split("/").pop() ?? originalModel)
			: originalModel;
		if (stripEffortSuffix(bare.trim().toLowerCase()).endsWith("-fast")) {
			return SERVICE_TIER_PRIORITY;
		}
	}
	return undefined;
}

/**
 * Daybreak access program asked for by the request: an explicit body value,
 * the provider option, the per-model config option, or a `-daybreak` selector
 * (`daybreak_blue`). Undefined leaves `access_programs` off the wire.
 */
export function getRequestedCyberAccessProgram(
	originalModel: string | undefined,
	body: RequestBody,
	userConfig: UserConfig,
): CyberAccessProgram | undefined {
	const fromBody = body.access_programs;
	if (fromBody && typeof fromBody === "object") {
		const program = normalizeCyberAccessProgram((fromBody as { cyber?: unknown }).cyber);
		if (program) return program;
	}
	const fromProvider = normalizeCyberAccessProgram(body.providerOptions?.openai?.cyberAccessProgram);
	if (fromProvider) return fromProvider;
	if (!originalModel) return undefined;
	const fromConfig = normalizeCyberAccessProgram(getModelConfig(originalModel, userConfig).cyberAccessProgram);
	if (fromConfig) return fromConfig;
	const bare = originalModel.includes("/")
		? (originalModel.split("/").pop() ?? originalModel)
		: originalModel;
	return stripDaybreakSelector(bare.trim().toLowerCase()).daybreak ? "daybreak_blue" : undefined;
}

/** Put the resolved tier on the body, or remove the field when none applies. */
export function applyServiceTier(body: RequestBody, requestedServiceTier: string | undefined): void {
	const tier = resolveServiceTierForModel(body.model, requestedServiceTier);
	if (tier) body.service_tier = tier;
	else delete body.service_tier;
}

export async function transformRequestForCodex(
	init: RequestInit | undefined,
	url: string,
	userConfig: UserConfig,
	codexMode = true,
	parsedBody?: Record<string, unknown>,
	options?: {
		requestTransformMode?: "native" | "legacy";
		fastSession?: boolean;
		fastSessionStrategy?: "hybrid" | "always";
		fastSessionMaxInputItems?: number;
	},
): Promise<
	| {
			body: RequestBody;
			updatedInit: RequestInit;
			/** Tier asked for before per-model filtering; re-resolved on model fallback. */
			requestedServiceTier?: string;
			/** Daybreak program on the wire (`access_programs.cyber`), if any. */
			requestedCyberAccessProgram?: CyberAccessProgram;
	  }
	| undefined
> {
	const hasParsedBody =
		parsedBody !== undefined &&
		parsedBody !== null &&
		typeof parsedBody === "object" &&
		Object.keys(parsedBody).length > 0;
	if (!init?.body && !hasParsedBody) return undefined;

	try {
		// Use pre-parsed body if provided, otherwise parse from init.body
		let body: RequestBody;
		if (hasParsedBody) {
			body = parsedBody as RequestBody;
		} else {
			if (typeof init?.body !== "string") return undefined;
			body = JSON.parse(init.body) as RequestBody;
		}
		const originalModel = body.model;
		const requestTransformMode = options?.requestTransformMode ?? "legacy";
		const requestedServiceTier = getRequestedServiceTier(originalModel, body, userConfig);
		const requestedCyberAccessProgram = getRequestedCyberAccessProgram(originalModel, body, userConfig);

		// OpenCode's AI SDK adapter omits `strict` on function tools, and the
		// Responses backend treats an omitted flag as strict mode — making
		// optional parameters effectively required, so models fabricate values
		// (e.g. a sessionID for OpenCode's subagent tool) and fresh subagent
		// creation fails. Codex CLI pins strict: false on every function tool
		// for the same reason (codex-rs/tools/src/responses_api.rs). Applies to
		// both transform modes; explicitly set values are preserved.
		if (Array.isArray(body.tools)) {
			body.tools = ensureFunctionToolStrictFalse(body.tools);
		}

		if (requestTransformMode === "native") {
			logRequest(LOG_STAGES.BEFORE_TRANSFORM, {
				url,
				originalModel,
				model: originalModel,
				hasTools: !!body.tools,
				hasInput: !!body.input,
				inputLength: body.input?.length,
				requestTransformMode,
				body: body as unknown as Record<string, unknown>,
			});

			const normalizedModel = normalizeModel(originalModel);
			body.model = normalizedModel;
			body.instructions = ensureInstructionIdentity(
				body.instructions,
				normalizedModel,
			);
			body.input = upsertBackendModelIdentityMessage(body.input, normalizedModel);
			// Native mode keeps the host's effort but still applies the
			// family clamps legacy mode does: `ultra` is a client-side tier
			// sent as `max`, and `none`/`max`/`xhigh` step to what the
			// family accepts. Without this, the default mode put a host
			// variant's `ultra` on the wire verbatim.
			if (body.reasoning?.effort) {
				body.reasoning = clampReasoningForModel(body.reasoning, normalizedModel);
			}
			applyServiceTier(body, requestedServiceTier);
			applyCyberAccessProgram(body, requestedCyberAccessProgram);
			// Codex always sends the catalog default_verbosity when nothing
			// chose one (core/src/client.rs); native mode does the same rather
			// than leaving the backend to its own default.
			const defaultVerbosity = getCodexCatalogEntry(normalizedModel)?.defaultVerbosity;
			if (defaultVerbosity && !body.text?.verbosity) {
				body.text = { ...body.text, verbosity: defaultVerbosity };
			}

			// Native mode is a lighter transform, not a passthrough: the
			// stateless/privacy invariants apply on EVERY Codex-bound request.
			// The ChatGPT backend requires store=false and the encrypted-reasoning
			// include, and honoring a body that omits (or contradicts) them either
			// 400s upstream or silently stores the request server-side.
			body.store = false;
			const include = Array.isArray(body.include) ? [...body.include] : [];
			if (!include.includes("reasoning.encrypted_content")) {
				include.push("reasoning.encrypted_content");
			}
			body.include = include;

			logRequest(LOG_STAGES.AFTER_TRANSFORM, {
				url,
				originalModel,
				normalizedModel,
				hasTools: !!body.tools,
				hasInput: !!body.input,
				inputLength: body.input?.length,
				requestTransformMode,
				body: body as unknown as Record<string, unknown>,
			});

			// `body` stays classic; lite is a serialize-time view (see shapeBodyForModel).
			return {
				body,
				updatedInit: {
					...(init ?? {}),
					body: JSON.stringify(shapeBodyForModel(body)),
				},
				requestedServiceTier,
				requestedCyberAccessProgram,
			};
		}

		// Normalize model first to determine which instructions to fetch
		// This ensures we get the correct model-specific prompt
		const normalizedModel = normalizeModel(originalModel);
		const modelFamily = getModelFamily(normalizedModel);

		// Log original request
		logRequest(LOG_STAGES.BEFORE_TRANSFORM, {
			url,
			originalModel,
			model: body.model,
			hasTools: !!body.tools,
			hasInput: !!body.input,
			inputLength: body.input?.length,
			codexMode,
			requestTransformMode,
			body: body as unknown as Record<string, unknown>,
		});

		// Fetch model-specific Codex instructions (cached per model family)
		const codexInstructions = await getCodexInstructions(normalizedModel);

		// Transform request body
		const transformedBody = await transformRequestBody(
			body,
			codexInstructions,
			userConfig,
			codexMode,
			options?.fastSession ?? false,
			options?.fastSessionStrategy ?? "hybrid",
			options?.fastSessionMaxInputItems ?? 30,
		);
		applyServiceTier(transformedBody, requestedServiceTier);
		applyCyberAccessProgram(transformedBody, requestedCyberAccessProgram);

		// Log transformed request
		logRequest(LOG_STAGES.AFTER_TRANSFORM, {
			url,
			originalModel,
			normalizedModel: transformedBody.model,
			modelFamily,
			hasTools: !!transformedBody.tools,
			hasInput: !!transformedBody.input,
			inputLength: transformedBody.input?.length,
			reasoning: transformedBody.reasoning as unknown,
			textVerbosity: transformedBody.text?.verbosity,
			include: transformedBody.include,
			requestTransformMode,
			body: transformedBody as unknown as Record<string, unknown>,
		});

			// `transformedBody` stays classic so the unsupported-model fallback can
			// re-serialize it for a non-lite model. Lite shaping happens here, per
			// attempt, against the model actually being sent.
			return {
				body: transformedBody,
				updatedInit: {
					...(init ?? {}),
					body: JSON.stringify(shapeBodyForModel(transformedBody)),
				},
				requestedServiceTier,
				requestedCyberAccessProgram,
			};
	} catch (e) {
		logError(`${ERROR_MESSAGES.REQUEST_PARSE_ERROR}`, e);
		return undefined;
	}
}

/**
 * Creates headers for Codex API requests
 * @param init - Request init options
 * @param accountId - ChatGPT account ID
 * @param accessToken - OAuth access token
 * @param opts - Optional parameters including model, promptCacheKey, and organizationId
 * @returns Headers object with all required Codex headers
 */
export function createCodexHeaders(
    init: RequestInit | undefined,
    accountId: string,
    accessToken: string,
    opts?: {
        model?: string;
        promptCacheKey?: string;
        organizationId?: string;
        /** Resolved `service_tier` on the wire, for `x-codex-routing-hint`. */
        serviceTier?: string;
        /** Sticky-routing token captured earlier in the same turn. */
        turnState?: string;
    },
): Headers {
	const headers = new Headers(init?.headers ?? {});
	headers.delete("x-api-key"); // Remove any existing API key
	headers.set("Authorization", `Bearer ${accessToken}`);
	headers.set(OPENAI_HEADERS.ACCOUNT_ID, accountId);
	headers.set(OPENAI_HEADERS.BETA, OPENAI_HEADER_VALUES.BETA_RESPONSES);

	// GPT-5.6, GPT-6 Astra and the Daybreak tiers are served over the
	// responses-lite path.
	if (usesResponsesLite(opts?.model)) {
		headers.set(RESPONSES_LITE_HEADER, RESPONSES_LITE_HEADER_VALUE);
	} else {
		headers.delete(RESPONSES_LITE_HEADER);
	}

	// Originator and UA must agree: the backend evaluates model entitlement
	// per originator and reads the client version from the UA product token.
	// gpt-5.6 tiers default to the host (opencode) identity — the one plain
	// opencode passes sol with on accounts that reject `codex_cli_rs` (#196);
	// everything else keeps the Codex CLI identity from PR #199. The host's
	// own UA (when the runtime injected one) keeps the advertised opencode
	// version in sync with the real host build.
	const hostUserAgent = headers.get("user-agent") ?? undefined;
	const identity = resolveClientIdentity(opts?.model, hostUserAgent);
	headers.set(OPENAI_HEADERS.ORIGINATOR, identity.originator);
	if (process.env.CODEX_AUTH_DISABLE_CODEX_USER_AGENT !== "1") {
		headers.set("user-agent", identity.userAgent);
	}
	// Codex's provider config sends `version: <client version>` on every
	// request (codex-rs/model-provider-info). Only meaningful when claiming
	// the Codex CLI identity; plain opencode does not send it.
	const codexVersion =
		identity.originator === OPENAI_HEADER_VALUES.ORIGINATOR_CODEX
			? /^codex_cli_rs\/(\S+)/.exec(identity.userAgent)?.[1]
			: undefined;
	if (codexVersion) headers.set(OPENAI_HEADERS.VERSION, codexVersion);
	else headers.delete(OPENAI_HEADERS.VERSION);

	// Codex sends `x-codex-routing-hint: model=<slug>[;tier=<tier>]` on every
	// ChatGPT-backend request (codex-rs/core/src/client.rs
	// `build_routing_hint_header`).
	if (opts?.model) {
		headers.set(OPENAI_HEADERS.ROUTING_HINT, buildRoutingHint(opts.model, opts.serviceTier));
	} else {
		headers.delete(OPENAI_HEADERS.ROUTING_HINT);
	}
	if (opts?.turnState) headers.set(OPENAI_HEADERS.TURN_STATE, opts.turnState);
	else headers.delete(OPENAI_HEADERS.TURN_STATE);

    // Codex 0.166 sends `session-id`/`thread-id` (codex-api/src/requests/
    // headers.rs); the underscored `session_id`/`conversation_id` pair is the
    // pre-May-2026 form, still sent alongside for backends that key on it.
    const cacheKey = opts?.promptCacheKey;
    for (const name of [
        OPENAI_HEADERS.CONVERSATION_ID,
        OPENAI_HEADERS.SESSION_ID,
        OPENAI_HEADERS.SESSION_ID_V2,
        OPENAI_HEADERS.THREAD_ID,
    ]) {
        if (cacheKey) headers.set(name, cacheKey);
        else headers.delete(name);
    }

    // Upstream Codex never sends `openai-organization` on ChatGPT-Codex
    // requests — workspace routing is carried entirely by `chatgpt-account-id`.
    // Pinning an org can shift the backend's entitlement evaluation to a
    // workspace outside a limited preview and 400 an otherwise-entitled
    // account (gpt-5.6-sol, #196). Legacy behavior stays opt-in for multi-org
    // setups that relied on it.
    const organizationId = opts?.organizationId;
    if (
        organizationId &&
        process.env.CODEX_AUTH_SEND_ORGANIZATION_HEADER === "1"
    ) {
        headers.set(OPENAI_HEADERS.ORGANIZATION_ID, organizationId);
    } else {
        headers.delete(OPENAI_HEADERS.ORGANIZATION_ID);
    }

    headers.set("accept", "text/event-stream");
    return headers;
}

/**
 * Handles error responses from the Codex API
 * @param response - Error response from API
 * @param options - Diagnostic-extraction options used to enrich the error
 * @returns An `ErrorHandlingResult` bundling the (possibly remapped) response,
 *   parsed rate-limit info, and the decoded error body
 */
export async function handleErrorResponse(
        response: Response,
        options?: ErrorHandlingOptions,
): Promise<ErrorHandlingResult> {
        const bodyText = await safeReadBody(response);
        const mapped = mapUsageLimit404WithBody(response, bodyText);
        
        // Entitlement errors return a ready-to-use Response with 403 status
        if (mapped && mapped.status === HTTP_STATUS.FORBIDDEN) {
                return { response: mapped, rateLimit: undefined, errorBody: undefined };
        }
        
        const finalResponse = mapped ?? response;

        let errorBody: unknown;
        try {
                errorBody = bodyText ? JSON.parse(bodyText) : undefined;
        } catch {
                errorBody = { message: bodyText };
        }

        const diagnostics = extractErrorDiagnostics(finalResponse, options);
        const normalizedError = normalizeErrorPayload(
                errorBody,
                bodyText,
                finalResponse.statusText,
                finalResponse.status,
                diagnostics,
        );
        const errorResponse = ensureJsonErrorResponse(finalResponse, normalizedError);
        const retryAsServerError = isServerOverloadedError(normalizedError);
        // Decide once, from the same overload verdict the caller branches on, so
        // the durable block and the retry-after delay can never disagree about
        // whether these headers mean anything.
        const quotaHeadersAuthoritative = isQuotaHeaderAuthority(
                finalResponse.status,
                retryAsServerError,
        );
        const rateLimit = extractRateLimitInfoFromBody(
                finalResponse,
                bodyText,
                quotaHeadersAuthoritative,
        );

        if (finalResponse.status === HTTP_STATUS.UNAUTHORIZED) {
                logWarn("Codex upstream returned 401 Unauthorized", diagnostics);
        }

        logRequest(LOG_STAGES.ERROR_RESPONSE, {
                status: finalResponse.status,
                statusText: finalResponse.statusText,
                diagnostics,
        });

        return {
		response: errorResponse,
		rateLimit,
		errorBody: normalizedError,
		retryAsServerError,
		quotaHeadersAuthoritative: quotaHeadersAuthoritative && rateLimit !== undefined,
	};
}

/**
 * Handles successful responses from the Codex API
 * Converts SSE to JSON for non-streaming requests (generateText)
 * Passes through SSE for streaming requests (streamText)
 * @param response - Success response from API
 * @param isStreaming - Whether this is a streaming request (stream=true in body)
 * @param options - Optional `streamStallTimeoutMs` (inter-chunk gap) and
 *   `maxStreamDurationMs` (total post-headers deadline) overrides
 * @returns Processed response (SSE→JSON for non-streaming, stream for streaming)
 */
export async function handleSuccessResponse(
    response: Response,
    isStreaming: boolean,
    options?: {
        streamStallTimeoutMs?: number;
        maxStreamDurationMs?: number;
        signal?: AbortSignal | null;
    },
): Promise<Response> {
    // Check for deprecation headers (RFC 8594)
    const deprecation = response.headers.get("Deprecation");
    const sunset = response.headers.get("Sunset");
    if (deprecation || sunset) {
        logWarn(`API deprecation notice`, { deprecation, sunset });
    }

    const responseHeaders = ensureContentType(response.headers);

	// For non-streaming requests (generateText), convert SSE to JSON
	if (!isStreaming) {
		return await convertSseToJson(response, responseHeaders, options);
	}

	// For streaming requests (streamText), return stream as-is
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: responseHeaders,
	});
}

/**
 * Read an error/diagnostic body under a hard byte cap and a total timeout,
 * then run it through the logger's secret masking.
 *
 * The old `clone().text()` was unbounded (a 150MB error body spiked the heap
 * by ~300MB) and had no deadline (a body that dripped forever hung the whole
 * error path — the stall machinery only exists on the SSE path). And the raw
 * text flowed into `error.message` verbatim, so a reverse-proxy HTML page
 * with internal IPs or an echoed `Bearer`/`sk-*` token leaked to the client.
 * The bounded reader cancels the stream at the cap so backpressure reaches
 * the socket, and maskString is the same redaction the request logger uses.
 */
async function safeReadBody(response: Response): Promise<string> {
        try {
                const text = await readBoundedResponseText(response.clone());
                return maskString(text);
        } catch {
                return "";
        }
}

function mapUsageLimit404WithBody(response: Response, bodyText: string): Response | null {
        if (response.status !== HTTP_STATUS.NOT_FOUND) return null;
        if (!bodyText) return null;

	let code = "";
	try {
		const parsed = JSON.parse(bodyText) as { error?: { code?: string | number; type?: string } };
		code = (parsed?.error?.code ?? parsed?.error?.type ?? "").toString();
	} catch {
		code = "";
	}

	// Check for entitlement errors first - these should NOT be treated as rate limits
	if (isEntitlementError(code, bodyText)) {
		return createEntitlementErrorResponse(bodyText);
	}

	const haystack = `${code} ${bodyText}`.toLowerCase();
	if (!/usage_limit_reached|rate_limit_exceeded|usage limit/i.test(haystack)) {
		return null;
	}

        const headers = new Headers(response.headers);
        return new Response(bodyText, {
                status: HTTP_STATUS.TOO_MANY_REQUESTS,
                statusText: "Too Many Requests",
                headers,
        });
}

/**
 * Whether the `x-codex-*` quota headers on an error response may be trusted as
 * the account's real quota state.
 *
 * They are believable only when the backend weighed this very request against
 * the quota and refused it for a usage limit — HTTP 429, including a 404 that
 * `mapUsageLimit404WithBody` remapped. Every other error class can echo a stale
 * snapshot alongside an unrelated failure: entitlement errors (issues #16/#17),
 * auth failures, 5xx, and upstream overloads dressed up as a 429. Acting on
 * that echo is what blocked healthy accounts for hours.
 *
 * Every consumer of those headers routes through this predicate, so the rule
 * lives in exactly one place instead of being re-derived per call site.
 */
function isQuotaHeaderAuthority(
        status: number,
        isServerOverload: boolean,
): boolean {
        return status === HTTP_STATUS.TOO_MANY_REQUESTS && !isServerOverload;
}

function extractRateLimitInfoFromBody(
        response: Response,
        bodyText: string,
        quotaHeadersAuthoritative: boolean,
): RateLimitInfo | undefined {
        const isStatusRateLimit =
                response.status === HTTP_STATUS.TOO_MANY_REQUESTS;
        const parsedErrorBody = parseStructuredErrorBody(bodyText);
        const parsed = parseRateLimitBody(parsedErrorBody);
        const isServerOverload = isServerOverloadedError(parsedErrorBody);

        if (isServerOverload && !isStatusRateLimit) {
                return undefined;
        }

        const haystack = `${parsed?.code ?? ""} ${bodyText}`.toLowerCase();
        
        // Entitlement errors should not be treated as rate limits
        if (isEntitlementError(parsed?.code ?? "", bodyText)) {
                return undefined;
        }
        
        const isRateLimit =
                isStatusRateLimit ||
                isServerOverload ||
                /usage_limit_reached|rate_limit_exceeded|rate_limit|usage limit/i.test(
                        haystack,
                );
        if (!isRateLimit) return undefined;

        // The uncapped exhausted-window reset rides on the same authority rule as
        // the durable block: on any status other than a genuine 429 a stale
        // `used-percent: 100` would otherwise become an hours-long, uncappable
        // `retryAfterMs` and freeze the account through `markRateLimitedWithReason`
        // — the exact block the caller-side gate was added to prevent.
        const retryAfterMs =
                parseRetryAfterMs(response, parsed, quotaHeadersAuthoritative) ?? 60000;

        return { retryAfterMs, code: parsed?.code };
}

interface RateLimitErrorBody {
	error?: {
		code?: string | number;
		type?: string;
		context?: {
			type?: string;
		};
		resets_at?: number;
		reset_at?: number;
		retry_after_ms?: number;
		retry_after?: number;
	};
}

function parseRateLimitBody(
	parsedBody: RateLimitErrorBody | undefined,
): { code?: string; type?: string; contextType?: string; resetsAt?: number; retryAfterMs?: number } | undefined {
	if (!parsedBody) return undefined;
	const error = parsedBody.error ?? {};
	const code = (error.code ?? error.type ?? "").toString();
	const type = typeof error.type === "string" ? error.type : undefined;
	const contextType = typeof error.context?.type === "string" ? error.context.type : undefined;
	const resetsAt = toNumber(error.resets_at ?? error.reset_at);
	// `retry_after_ms` is milliseconds; `retry_after` is seconds. Keep their
	// scales distinct: collapsing them and feeding the result through
	// normalizeRetryAfter's <1000 "looks like seconds" heuristic turned a
	// sub-second `retry_after_ms` (e.g. 500) into a multi-minute backoff.
	const retryAfterMsRaw = toNumber(error.retry_after_ms);
	const retryAfterSeconds = toNumber(error.retry_after);
	const retryAfterMs =
		retryAfterMsRaw !== undefined
			? retryAfterMsRaw
			: retryAfterSeconds !== undefined
				? retryAfterSeconds * 1000
				: undefined;
	return { code, type, contextType, resetsAt, retryAfterMs };
}

function parseStructuredErrorBody(body: string): RateLimitErrorBody | undefined {
	if (!body) return undefined;
	try {
		return JSON.parse(body) as RateLimitErrorBody;
	} catch {
		return undefined;
	}
}

type ErrorPayload = {
        error: {
                message: string;
                type?: string;
                code?: string | number;
                context?: {
                        type?: string;
                };
                unsupported_model?: string;
                diagnostics?: ErrorDiagnostics;
        };
};

/**
 * Upper bound for text that lands in `error.message`. The raw-body fallback
 * below used to echo the whole upstream body verbatim — a multi-hundred-KB
 * HTML error page, truncated mid-string or not, is not a message.
 */
const MAX_ERROR_MESSAGE_CHARS = 2_000;

/**
 * Flatten and bound text destined for `error.message`: upstream bodies are
 * multi-line and arbitrarily large, and neither property belongs in a field
 * that callers render and log verbatim. The bounded read upstream caps the
 * source; this caps what survives normalization.
 */
function toErrorMessageText(text: string): string {
        const normalized = text.replace(/\s+/g, " ").trim();
        if (normalized.length <= MAX_ERROR_MESSAGE_CHARS) return normalized;
        return `${normalized.slice(0, MAX_ERROR_MESSAGE_CHARS)}…[truncated]`;
}

/**
 * A 400 that names `reasoning.effort` and the persistent effort (either the
 * `disabled` wire value or the `persistent` setting name). Plain request
 * errors already go straight back to the caller without rotating accounts;
 * this only swaps in a message that says what happened.
 */
function getPersistentEffortRejection(
        errorBody: unknown,
        status: number,
): { message: string; type?: string; code?: string } | undefined {
        if (status !== HTTP_STATUS.BAD_REQUEST || !isRecord(errorBody)) return undefined;
        const error = errorBody.error;
        if (!isRecord(error) || typeof error.message !== "string") return undefined;
        const param = typeof error.param === "string" ? error.param : "";
        const namesEffort =
                param === "reasoning.effort" || /reasoning\.effort/i.test(error.message);
        // Only the rejected value counts, not the list of accepted ones: a
        // future "Supported values are: ..., 'disabled'" must not blame a
        // persistent request that was never made.
        const rejectedPart = error.message.split(/\b(?:supported|allowed|valid) values?\b/i)[0] ?? "";
        const namesPersistent = new RegExp(
                `['"](?:persistent|${PERSISTENT_WIRE_EFFORT})['"]`,
                "i",
        ).test(rejectedPart);
        if (!namesEffort || !namesPersistent) return undefined;
        return {
                message: error.message,
                type: typeof error.type === "string" ? error.type : undefined,
                code: typeof error.code === "string" ? error.code : undefined,
        };
}

function normalizeErrorPayload(
        errorBody: unknown,
        bodyText: string,
        statusText: string,
        status: number,
        diagnostics?: ErrorDiagnostics,
): ErrorPayload {
	if (isDeactivatedWorkspaceError(errorBody, status)) {
		const payload: ErrorPayload = {
			error: {
				message:
					"The selected ChatGPT workspace is deactivated. This workspace entry should be removed from rotation or re-authorized before retrying.",
				type: "workspace_deactivated",
				code: DEACTIVATED_WORKSPACE_ERROR_CODE,
			},
		};
		if (diagnostics && Object.keys(diagnostics).length > 0) {
			payload.error.diagnostics = diagnostics;
		}
		return payload;
	}

        const persistentRejection = getPersistentEffortRejection(errorBody, status);
        if (persistentRejection) {
                const payload: ErrorPayload = {
                        error: {
                                message:
                                        "The backend rejected the 'persistent' reasoning effort (sent as reasoning.effort " +
                                        `'${PERSISTENT_WIRE_EFFORT}', the way Codex sends it). This model or account does not offer ` +
                                        "persistent reasoning yet. Pick another effort; the plugin never swaps it for one silently. " +
                                        `Upstream said: ${toErrorMessageText(persistentRejection.message)}`,
                                type: persistentRejection.type ?? "invalid_request_error",
                                code: persistentRejection.code ?? "invalid_value",
                        },
                };
                if (diagnostics && Object.keys(diagnostics).length > 0) {
                        payload.error.diagnostics = diagnostics;
                }
                return payload;
        }

        if (isUnsupportedCodexModelForChatGpt(status, bodyText)) {
                const unsupportedModel =
			extractUnsupportedCodexModelFromText(bodyText) ?? "requested model";
				const payload: ErrorPayload = {
						error: {
								message:
										`The model '${unsupportedModel}' is not currently available for this ChatGPT account when using Codex OAuth. ` +
										"This is an account/workspace entitlement gate, not a temporary rate limit. " +
										"Default gpt-5.6 tiers, gpt-5.5, and gpt-5-codex selectors auto-degrade down their fallback chains " +
										"(opt out via CODEX_AUTH_DISABLE_GPT56_AUTO_FALLBACK/GPT55/CODEX=1). " +
										"Try 'gpt-5.5' (latest general), 'gpt-5-codex' (canonical), or legacy aliases like 'gpt-5.3-codex'/'gpt-5.2-codex', or enable automatic fallback via " +
										'unsupportedCodexPolicy: "fallback" (or CODEX_AUTH_UNSUPPORTED_MODEL_POLICY=fallback). ' +
										"(Legacy: CODEX_AUTH_FALLBACK_UNSUPPORTED_MODEL=1 or fallbackOnUnsupportedCodexModel).",
								type: "entitlement_error",
								code: CHATGPT_CODEX_UNSUPPORTED_MODEL_CODE,
								unsupported_model: unsupportedModel,
						},
				};
                if (diagnostics && Object.keys(diagnostics).length > 0) {
                        payload.error.diagnostics = diagnostics;
                }
                return payload;
        }

        if (isRecord(errorBody)) {
                const maybeError = errorBody.error;
                if (isRecord(maybeError) && typeof maybeError.message === "string") {
                        const payload: ErrorPayload = {
                                error: {
                                        message: toErrorMessageText(maybeError.message),
                                },
                        };
                        if (typeof maybeError.type === "string") {
                                payload.error.type = maybeError.type;
                        }
                        if (typeof maybeError.code === "string" || typeof maybeError.code === "number") {
                                payload.error.code = maybeError.code;
                        }
                        if (
                                isRecord(maybeError.context) &&
                                typeof maybeError.context.type === "string"
                        ) {
                                payload.error.context = { type: maybeError.context.type };
                        }
                        if (diagnostics && Object.keys(diagnostics).length > 0) {
                                payload.error.diagnostics = diagnostics;
                        }
                        if (status === HTTP_STATUS.UNAUTHORIZED) {
                                payload.error.message = `${payload.error.message} (run \`opencode auth login\` if this persists)`;
                        }
                        return payload;
                }

                if (typeof errorBody.message === "string") {
                        const payload: ErrorPayload = { error: { message: toErrorMessageText(errorBody.message) } };
                        if (diagnostics && Object.keys(diagnostics).length > 0) {
                                payload.error.diagnostics = diagnostics;
                        }
                        if (status === HTTP_STATUS.UNAUTHORIZED) {
                                payload.error.message = `${payload.error.message} (run \`opencode auth login\` if this persists)`;
                        }
                        return payload;
                }

                // FastAPI-style bodies carry the human-readable error on a
                // top-level `detail` field (string, or a record holding
                // message/code/type). Without this branch they surfaced as
                // the raw JSON string of the whole body.
                const detail = errorBody.detail;
                const detailMessage =
                        typeof detail === "string"
                                ? detail
                                : isRecord(detail) && typeof detail.message === "string"
                                        ? detail.message
                                        : undefined;
                if (typeof detailMessage === "string" && detailMessage.trim()) {
                        const payload: ErrorPayload = {
                                error: { message: toErrorMessageText(detailMessage) },
                        };
                        if (isRecord(detail)) {
                                if (typeof detail.type === "string") {
                                        payload.error.type = detail.type;
                                }
                                if (
                                        typeof detail.code === "string" ||
                                        typeof detail.code === "number"
                                ) {
                                        payload.error.code = detail.code;
                                }
                        }
                        if (diagnostics && Object.keys(diagnostics).length > 0) {
                                payload.error.diagnostics = diagnostics;
                        }
                        if (status === HTTP_STATUS.UNAUTHORIZED) {
                                payload.error.message = `${payload.error.message} (run \`opencode auth login\` if this persists)`;
                        }
                        return payload;
                }
        }

        const trimmed = bodyText.trim();
        if (trimmed) {
                const payload: ErrorPayload = { error: { message: toErrorMessageText(trimmed) } };
                if (diagnostics && Object.keys(diagnostics).length > 0) {
                        payload.error.diagnostics = diagnostics;
                }
                if (status === HTTP_STATUS.UNAUTHORIZED) {
                        payload.error.message = `${payload.error.message} (run \`opencode auth login\` if this persists)`;
                }
                return payload;
        }

        if (statusText) {
                const payload: ErrorPayload = { error: { message: toErrorMessageText(statusText) } };
                if (diagnostics && Object.keys(diagnostics).length > 0) {
                        payload.error.diagnostics = diagnostics;
                }
                if (status === HTTP_STATUS.UNAUTHORIZED) {
                        payload.error.message = `${payload.error.message} (run \`opencode auth login\` if this persists)`;
                }
                return payload;
        }

        const payload: ErrorPayload = { error: { message: "Request failed" } };
        if (diagnostics && Object.keys(diagnostics).length > 0) {
                payload.error.diagnostics = diagnostics;
        }
        if (status === HTTP_STATUS.UNAUTHORIZED) {
                payload.error.message = `${payload.error.message} (run \`opencode auth login\` if this persists)`;
        }
        return payload;
}

function ensureJsonErrorResponse(response: Response, payload: ErrorPayload): Response {
        const headers = new Headers(response.headers);
        headers.set("content-type", "application/json; charset=utf-8");
        return new Response(JSON.stringify(payload), {
                status: response.status,
                statusText: response.statusText,
                headers,
	});
}

function parseRetryAfterMs(
        response: Response,
        parsedBody: { resetsAt?: number; retryAfterMs?: number } | undefined,
        trustExhaustedWindows: boolean,
): number | null {
        // A window the backend reports as fully spent (`used-percent >= 100`)
        // outranks every other signal, and is deliberately uncapped. Its reset
        // is the earliest moment the account can serve again; a `retry-after`
        // of 30s or the sooner 5h reset would just put the account back into
        // rotation to fail again (issue #218). Only honour it when the caller
        // says those headers are authoritative for this response.
        if (trustExhaustedWindows) {
                const exhaustedResetAtMs = getQuotaExhaustedResetAtMs(response.headers);
                if (exhaustedResetAtMs !== undefined) {
                        const delta = exhaustedResetAtMs - Date.now();
                        if (delta > 0) return delta;
                }
        }

        if (parsedBody?.retryAfterMs !== undefined) {
                // Already normalized to milliseconds in parseRateLimitBody (ms field
                // used verbatim, seconds field converted via *1000). Do NOT pass
                // through a <1000 "looks like seconds" heuristic, which would
                // mis-scale a genuine sub-second value into minutes. Cap at 5 min.
                const ms = parsedBody.retryAfterMs;
                if (Number.isFinite(ms) && ms > 0) {
                        // Floor at 1ms: a sub-ms value like retry_after_ms: 0.5
                        // floored to 0 flowed into markRateLimitedWithReason(0),
                        // where a zero delay means "window elapsed" and DELETES
                        // existing rate-limit blocks — a hostile 429 could clear
                        // every block on the account.
                        return Math.min(Math.max(1, Math.floor(ms)), MAX_RETRY_DELAY_MS);
                }
        }

        // The header paths mirror the body fields above and get the same 5-min
        // cap: an oversized or bogus `retry-after` must not freeze an account
        // far past the cap the body path enforces. The reset-at paths below are
        // deliberately uncapped — quota windows legitimately reset hours out.
        const retryAfterMsHeader = response.headers.get("retry-after-ms");
        if (retryAfterMsHeader) {
                const parsed = Number.parseInt(retryAfterMsHeader, 10);
                if (!Number.isNaN(parsed) && parsed > 0) {
                        return Math.min(parsed, MAX_RETRY_DELAY_MS);
                }
        }

        const retryAfterHeader = response.headers.get("retry-after");
        if (retryAfterHeader) {
                const parsed = Number.parseInt(retryAfterHeader, 10);
                if (!Number.isNaN(parsed) && parsed > 0) {
                        return Math.min(parsed * 1000, MAX_RETRY_DELAY_MS);
                }
                // RFC 7231 also permits an absolute HTTP-date
                // ("Retry-After: Wed, 21 Oct 2099 07:28:00 GMT"). parseInt on
                // one is NaN, so only the non-numeric branch reaches
                // Date.parse — a numeric-but-non-positive value (0, negative)
                // keeps its existing "ignore and fall through" verdict. A
                // past/unparseable date likewise falls through rather than
                // manufacturing a delay; future dates get the same 5-min cap.
                if (Number.isNaN(parsed)) {
                        const dateMs = Date.parse(retryAfterHeader);
                        if (!Number.isNaN(dateMs)) {
                                const delta = dateMs - Date.now();
                                if (delta > 0) {
                                        return Math.min(
                                                Math.floor(delta),
                                                MAX_RETRY_DELAY_MS,
                                        );
                                }
                        }
                }
        }

        // No window claimed exhaustion, so this is an ordinary throttle rather
        // than a spent quota: the soonest reset is the right one to wait for.
        const now = Date.now();
        const resetCandidates: number[] = [];

        // Read the Codex windows through the shared parser rather than the
        // reset-at header alone, so a 429 carrying only `-reset-after-seconds`
        // or an ISO `-reset-at` produces a candidate instead of falling back to
        // the 60s default. Windows the plan has switched off are skipped: their
        // reset says nothing about when this request can go through.
        //
        // This is the second uncapped read of the same `x-codex-*` headers, so it
        // takes the same authority gate as the exhausted-window shortcut above:
        // otherwise an untrusted snapshot walks straight back in through the
        // "ordinary throttle" door and produces the very hours-long delay the
        // shortcut was gated to prevent. The generic `x-ratelimit-reset`
        // header and the body `resets_at` sit on the same uncapped delay path
        // and take the same gate: on any status other than a genuine 429 they
        // are untrusted echoes, and honoring one hands a stale or hostile
        // value an uncapped multi-year block through markRateLimitedWithReason.
        if (trustExhaustedWindows) {
                for (const window of parseCodexQuotaWindows(response.headers, now)) {
                        if (isQuotaWindowDisabled(window)) continue;
                        const resetAtMs = window.resetAtMs;
                        if (typeof resetAtMs !== "number" || !Number.isFinite(resetAtMs)) continue;
                        const delta = resetAtMs - now;
                        if (delta > 0) resetCandidates.push(delta);
                }

                const resetAtHeaders = ["x-ratelimit-reset"];
                for (const header of resetAtHeaders) {
                        const value = response.headers.get(header);
                        if (!value) continue;
                        const parsed = Number.parseInt(value, 10);
                        if (!Number.isNaN(parsed) && parsed > 0) {
                                // The <10^10 discriminator keeps epoch seconds
                                // distinct from epoch milliseconds; flipping or
                                // dropping it mis-scales every value by 1000x.
                                const timestamp =
                                        parsed < 10_000_000_000 ? parsed * 1000 : parsed;
                                const delta = timestamp - now;
                                // Same MAX_QUOTA_RESET_HORIZON_MS guard the
                                // x-codex-* parser applies in withinResetHorizon:
                                // without it a hostile `x-ratelimit-reset` wrote
                                // a monotonic, effectively-forever persisted
                                // block that no later 429 could shorten.
                                if (delta > 0 && delta <= MAX_QUOTA_RESET_HORIZON_MS) {
                                        resetCandidates.push(delta);
                                }
                        }
                }

                if (parsedBody?.resetsAt) {
                        const timestamp =
                                parsedBody.resetsAt < 10_000_000_000
                                        ? parsedBody.resetsAt * 1000
                                        : parsedBody.resetsAt;
                        const delta = timestamp - now;
                        if (delta > 0 && delta <= MAX_QUOTA_RESET_HORIZON_MS) {
                                resetCandidates.push(delta);
                        }
                }
        }

        if (resetCandidates.length > 0) {
                return Math.min(...resetCandidates);
        }

        return null;
}

const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;

function toNumber(value: unknown): number | undefined {
        if (value === null || value === undefined) return undefined;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : undefined;
}

function extractErrorDiagnostics(
        response: Response,
        options?: ErrorHandlingOptions,
): ErrorDiagnostics | undefined {
        const requestId =
                response.headers.get("x-request-id") ??
                response.headers.get("request-id") ??
                response.headers.get("openai-request-id") ??
                response.headers.get("x-openai-request-id") ??
                undefined;
        const cfRay = response.headers.get("cf-ray") ?? undefined;

        const diagnostics: ErrorDiagnostics = {
                httpStatus: response.status,
                requestId,
                cfRay,
                correlationId: options?.requestCorrelationId,
                threadId: options?.threadId,
        };

        for (const [key, value] of Object.entries(diagnostics)) {
                if (value === undefined || value === "") {
                        delete diagnostics[key as keyof ErrorDiagnostics];
                }
        }

        return Object.keys(diagnostics).length > 0 ? diagnostics : undefined;
}
