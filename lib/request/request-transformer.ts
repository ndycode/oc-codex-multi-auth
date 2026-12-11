import { DEBUG_ENABLED, logDebug, logWarn } from "../logger.js";
import {
	TOOL_REMAP_MESSAGE,
	ensureInstructionIdentity,
} from "../prompts/codex.js";
import { renderCodexOpenCodeBridge } from "../prompts/codex-opencode-bridge.js";
import { getOpenCodeCodexPrompt } from "../prompts/opencode-codex.js";
import {
	DAYBREAK_BLUE_MODEL_ID,
	DAYBREAK_RED_MODEL_ID,
	GPT_55_MODEL_ID,
	GPT_56_CYBER_MODEL_ID,
	GPT_56_LUNA_MODEL_ID,
	GPT_56_SOL_MODEL_ID,
	GPT_56_TERRA_MODEL_ID,
	GPT_6_ASTRA_MODEL_ID,
	GPT_6_LUNA_MODEL_ID,
	GPT_6_SOL_MODEL_ID,
	GPT_61_SOL_MODEL_ID,
	GPT_61_TERRA_MODEL_ID,
	GPT_62_ASTRA_MODEL_ID,
	GPT_62_SOL_MODEL_ID,
	GPT_63_ASTRA_MODEL_ID,
	getNormalizedModel,
} from "./helpers/model-map.js";
import {
	PERSISTENT_WIRE_EFFORT,
	isPersistentReasoningEffort,
	modelSupportsPersistentEffort,
} from "./helpers/persistent-effort.js";
import {
	EFFORT_SUFFIXES,
	getEffortSuffix,
	stripEffortSuffix,
} from "./helpers/effort-suffix.js";
import {
	filterOpenCodeSystemPromptsWithCachedPrompt,
	normalizeOrphanedToolOutputs,
	injectMissingToolOutputs,
} from "./helpers/input-utils.js";
import { cleanupToolDefinitions } from "./helpers/tool-utils.js";
import { getCodexCatalogEntry } from "./helpers/codex-catalog.js";
import { stripDaybreakSelector } from "./helpers/cyber-access.js";
import type {
	ConfigOptions,
	InputItem,
	ReasoningConfig,
	RequestBody,
	UserConfig,
} from "../types.js";

type CollaborationMode = "plan" | "default" | "unknown";
type FastSessionStrategy = "hybrid" | "always";
type SupportedReasoningSummary = "auto" | "concise" | "detailed" | "none";

const PLAN_MODE_ONLY_TOOLS = new Set(["request_user_input"]);
export {
	isOpenCodeSystemPrompt,
	filterOpenCodeSystemPromptsWithCachedPrompt,
} from "./helpers/input-utils.js";

/**
 * Model for a missing or unrecognized display name. gpt-5.4 retired from Codex with
 * ChatGPT sign-in on 2026-08-31, and OpenAI's Codex model docs name
 * gpt-6-sol as its replacement. An account outside the GPT-6 rollout still
 * recovers through gpt-6-sol's default auto-fallback chain.
 */
const DEFAULT_NORMALIZED_MODEL = GPT_6_SOL_MODEL_ID;

/**
 * Normalize model name to Codex-supported variants
 *
 * Uses the model map for known models and pattern matching for display names.
 * Unknown backend slugs pass through unchanged.
 *
 * @param model - Original model name (e.g., "gpt-5-codex-low", "openai/gpt-5-codex")
 * @returns Normalized model name (e.g., "gpt-5-codex", "gpt-5.1-codex-max")
 */
function normalizeModelUncached(model: string | undefined): string {
	if (!model) return DEFAULT_NORMALIZED_MODEL;

	// Strip provider prefix if present (e.g., "openai/gpt-5-codex" → "gpt-5-codex").
	// A `-daybreak` selector names the base model; the access program it
	// requests travels separately as `access_programs.cyber`.
	const modelId = stripDaybreakSelector(
		model.includes("/") ? model.split("/").pop() ?? model : model,
	).modelId;

	// Try explicit model map first (handles all known model variants)
	const mappedModel = getNormalizedModel(modelId);
	if (mappedModel) {
		return mappedModel;
	}

	const normalized = modelId.toLowerCase();
	if (/^[a-z0-9][a-z0-9._-]*$/.test(normalized)) {
		const withoutEffort = stripEffortSuffix(normalized);
		return getNormalizedModel(withoutEffort)
			?? getNormalizedModel(withoutEffort.replace(/-fast$/, ""))
			?? modelId;
	}

	// Pattern matching preserves legacy verbose display names.

	// Priority order for pattern matching (most specific first):
	// 0. GPT-6 Astra and the Daybreak cyber tiers. These run first because they
	// are the newest ids and share no token with the 5.x branches below, so an
	// earlier match here can never shadow one of them. Verbose display names
	// ("GPT 6 Astra (OAuth)", "Daybreak Red") land here rather than in the map.
	if (/\bdaybreak(?:-| )blue(?:\b|[- ])/.test(normalized)) {
		return DAYBREAK_BLUE_MODEL_ID;
	}
	if (/\bdaybreak(?:-| )red(?:\b|[- ])/.test(normalized)) {
		return DAYBREAK_RED_MODEL_ID;
	}
	// Must precede the bare `gpt-5.6` branch below, which would otherwise
	// swallow `gpt-5.6-cyber` and silently route a security request to Sol.
	if (/\bgpt(?:-| )5\.6(?:-| )cyber(?:\b|[- ])/.test(normalized)) {
		return GPT_56_CYBER_MODEL_ID;
	}
	// GPT-6.1 must precede the catch-all `gpt-6` branch below: the `.` after
	// `6` is a word boundary, so `gpt-6.1*` spellings would otherwise
	// collapse onto Astra. Terra is matched before the Sol default.
	if (/\bgpt(?:-| )6\.1(?:-| )terra(?:\b|[- ])/.test(normalized)) {
		return GPT_61_TERRA_MODEL_ID;
	}
	if (/\bgpt(?:-| )6\.1(?:\b|[- ])/.test(normalized)) {
		return GPT_61_SOL_MODEL_ID;
	}
	// GPT-6.3 Astra must precede the bare GPT-6 branch, which would otherwise
	// claim it for GPT-6 Astra. There is no GPT-6.3 Sol, so only the explicit
	// Astra spelling matches here.
	if (/\bgpt(?:-| )6\.3(?:-| )astra(?:\b|[- ])/.test(normalized)) {
		return GPT_63_ASTRA_MODEL_ID;
	}
	// GPT-6.2 must precede GPT-6.1 and the bare GPT-6 branch.
	if (/\bgpt(?:-| )6\.2(?:-| )astra(?:\b|[- ])/.test(normalized)) {
		return GPT_62_ASTRA_MODEL_ID;
	}
	if (/\bgpt(?:-| )6\.2(?:\b|[- ])/.test(normalized)) {
		return GPT_62_SOL_MODEL_ID;
	}
	// Sol and Luna must precede the catch-all `gpt-6` branch below.
	if (/\bgpt(?:-| )6(?:-| )sol(?:\b|[- ])/.test(normalized)) {
		return GPT_6_SOL_MODEL_ID;
	}
	if (/\bgpt(?:-| )6(?:-| )luna(?:\b|[- ])/.test(normalized)) {
		return GPT_6_LUNA_MODEL_ID;
	}
	// GPT-6 Astra Pro is not a Codex-routable id (see MODEL_MAP), so every
	// other `gpt-6*` spelling collapses onto the frontier tier.
	if (/\bgpt(?:-| )6(?:\b|[- ])/.test(normalized)) {
		return GPT_6_ASTRA_MODEL_ID;
	}

	// 1. GPT-5.3 Codex Spark — distinct backend model, preserved as canonical ID
	if (
		normalized.includes("gpt-5.3-codex-spark") ||
		normalized.includes("gpt 5.3 codex spark")
	) {
		return "gpt-5.3-codex-spark";
	}

	// 2. GPT-5.3 Codex — distinct backend model, preserved as canonical ID
	// Must come after the spark check so "gpt-5.3-codex-spark*" isn't swallowed here.
	if (
		normalized.includes("gpt-5.3-codex") ||
		normalized.includes("gpt 5.3 codex")
	) {
		return "gpt-5.3-codex";
	}

	// 3. GPT-5.2 Codex — distinct backend model, preserved as canonical ID
	if (
		normalized.includes("gpt-5.2-codex") ||
		normalized.includes("gpt 5.2 codex")
	) {
		return "gpt-5.2-codex";
	}

	// 3b. GPT-5.6 tiers (Sol / Terra / Luna). Bare `gpt-5.6` resolves to Sol,
	// the flagship tier, matching OpenAI's `gpt-5.6` alias.
	if (/\bgpt(?:-| )5\.6(?:-| )terra(?:\b|[- ])/.test(normalized)) {
		return GPT_56_TERRA_MODEL_ID;
	}
	if (/\bgpt(?:-| )5\.6(?:-| )luna(?:\b|[- ])/.test(normalized)) {
		return GPT_56_LUNA_MODEL_ID;
	}
	if (/\bgpt(?:-| )5\.6(?:\b|[- ])/.test(normalized)) {
		return GPT_56_SOL_MODEL_ID;
	}

	// 4. GPT-5.5 (general purpose release)
	if (/\bgpt(?:-| )5\.5(?:\b|[- ])/.test(normalized)) {
		return GPT_55_MODEL_ID;
	}

	// 6. GPT-5.4 Pro (first-class model)
	if (/\bgpt(?:-| )5\.4(?:-| )pro(?:\b|[- ])/.test(normalized)) {
		return "gpt-5.4-pro";
	}

	// 7. GPT-5.4 Mini (first-class model)
	if (/\bgpt(?:-| )5\.4(?:-| )mini(?:\b|[- ])/.test(normalized)) {
		return "gpt-5.4-mini";
	}

	// 8. GPT-5.4 Nano (first-class model)
	if (/\bgpt(?:-| )5\.4(?:-| )nano(?:\b|[- ])/.test(normalized)) {
		return "gpt-5.4-nano";
	}

	// 9. GPT-5.4 (general purpose)
	if (/\bgpt(?:-| )5\.4(?:\b|[- ])/.test(normalized)) {
		return "gpt-5.4";
	}

	// 10. GPT-5.2 (general purpose)
	if (normalized.includes("gpt-5.2") || normalized.includes("gpt 5.2")) {
		return "gpt-5.2";
	}

	// 11. GPT-5.1 Codex Max
	if (
		normalized.includes("gpt-5.1-codex-max") ||
		normalized.includes("gpt 5.1 codex max")
	) {
		return "gpt-5.1-codex-max";
	}

	// 12. GPT-5.1 Codex Mini
	if (
		normalized.includes("gpt-5.1-codex-mini") ||
		normalized.includes("gpt 5.1 codex mini")
	) {
		return "gpt-5.1-codex-mini";
	}

	// 13. Legacy Codex Mini
	if (
		normalized.includes("codex-mini-latest") ||
		normalized.includes("gpt-5-codex-mini") ||
		normalized.includes("gpt 5 codex mini")
	) {
		return "gpt-5.1-codex-mini";
	}

	// 14. GPT-5 Codex canonical + GPT-5.1 Codex legacy alias
	if (
		normalized.includes("gpt-5-codex") ||
		normalized.includes("gpt 5 codex")
	) {
		return "gpt-5-codex";
	}

	// 15. GPT-5.1 Codex (legacy alias)
	if (
		normalized.includes("gpt-5.1-codex") ||
		normalized.includes("gpt 5.1 codex")
	) {
		return "gpt-5-codex";
	}

	// 16. GPT-5.1 (general-purpose)
	if (normalized.includes("gpt-5.1") || normalized.includes("gpt 5.1")) {
		return "gpt-5.1";
	}

	// 17. GPT-5 Codex family (any other variant with "codex")
	if (normalized.includes("codex")) {
		return "gpt-5-codex";
	}

	// 18. GPT-5 family (any other variant) - same target as the gpt-5 alias
	if (normalized.includes("gpt-5") || normalized.includes("gpt 5")) {
		return DEFAULT_NORMALIZED_MODEL;
	}

	// Default fallback
	return DEFAULT_NORMALIZED_MODEL;
}

const NORMALIZED_MODEL_CACHE_LIMIT = 256;
const normalizedModelCache = new Map<string, string>();

/**
 * Memoized public normalizer. Model strings repeat for the life of a session,
 * while verbose display-name normalization otherwise reruns a chain of regexes
 * through model resolution, request transformation, and reasoning selection.
 */
export function normalizeModel(model: string | undefined): string {
	if (!model) return DEFAULT_NORMALIZED_MODEL;
	const cached = normalizedModelCache.get(model);
	if (cached !== undefined) return cached;
	const normalized = normalizeModelUncached(model);
	if (normalizedModelCache.size >= NORMALIZED_MODEL_CACHE_LIMIT) {
		const oldest = normalizedModelCache.keys().next().value;
		if (oldest !== undefined) normalizedModelCache.delete(oldest);
	}
	normalizedModelCache.set(model, normalized);
	return normalized;
}

/**
 * Extract configuration for a specific model
 * Merges global options with model-specific options (model-specific takes precedence)
 * @param modelName - Model name (e.g., "gpt-5-codex")
 * @param userConfig - Full user configuration object
 * @returns Merged configuration for this model
 */
export function getModelConfig(
	modelName: string,
	userConfig: UserConfig = { global: {}, models: {} },
): ConfigOptions {
	const globalOptions = userConfig.global ?? {};
	const modelMap = userConfig.models ?? {};

	const stripProviderPrefix = (name: string): string =>
		name.includes("/") ? (name.split("/").pop() ?? name) : name;

	const getVariantFromModelName = (
		name: string,
	): ConfigOptions["reasoningEffort"] | undefined =>
		getEffortSuffix(stripProviderPrefix(name).toLowerCase());

	const removeVariantSuffix = (name: string): string =>
		stripEffortSuffix(stripProviderPrefix(name));

	const findModelEntry = (
		candidates: string[],
	):
		| {
				key: string;
				entry: UserConfig["models"][string];
		  }
		| undefined => {
		for (const key of candidates) {
			const entry = modelMap[key];
			if (entry) return { key, entry };
		}
		return undefined;
	};

	const strippedModelName = stripProviderPrefix(modelName);
	const normalizedModelName = normalizeModel(strippedModelName);
	const normalizedBaseModelName = normalizeModel(removeVariantSuffix(strippedModelName));
	const baseModelName = removeVariantSuffix(strippedModelName);
	const requestedVariant = getVariantFromModelName(strippedModelName);

	// 1) Honor exact per-model keys first (including variant-specific keys)
	const directMatch = findModelEntry([modelName, strippedModelName]);
	if (directMatch?.entry?.options) {
		return { ...globalOptions, ...directMatch.entry.options };
	}

	// 2) Resolve to base model config (supports provider-prefixed names + aliases)
	const baseMatch = findModelEntry([
		baseModelName,
		normalizedBaseModelName,
		normalizedModelName,
	]);
	const baseOptions = baseMatch?.entry?.options ?? {};

	// 3) If model requested a variant, merge variant options from base model config
	const variantConfig =
		requestedVariant && baseMatch?.entry?.variants
			? baseMatch.entry.variants[requestedVariant]
			: undefined;
	let variantOptions: ConfigOptions = {};
	if (variantConfig) {
		const { disabled: _disabled, ...rest } = variantConfig;
		void _disabled;
		variantOptions = rest;
	}

	// Model-specific options override global options
	return { ...globalOptions, ...baseOptions, ...variantOptions };
}

/**
 * Apply fast-session defaults to reduce latency/cost for interactive sessions.
 * Explicit user/model overrides still take precedence.
 */
export function applyFastSessionDefaults(
	userConfig: UserConfig = { global: {}, models: {} },
): UserConfig {
	const global = userConfig.global ?? {};
	return {
		...userConfig,
		global: {
			...global,
			reasoningEffort: global.reasoningEffort ?? "low",
			textVerbosity: global.textVerbosity ?? "low",
		},
	};
}

/**
 * Resolves reasoning settings by layering transformed config with body/provider overrides.
 */
function resolveReasoningConfig(
	modelName: string,
	modelConfig: ConfigOptions,
	body: RequestBody,
): ReasoningConfig {
	const providerOpenAI = body.providerOptions?.openai;
	const existingEffort =
		body.reasoning?.effort ?? providerOpenAI?.reasoningEffort;
	const existingSummary =
		body.reasoning?.summary ?? providerOpenAI?.reasoningSummary;

	const mergedConfig: ConfigOptions = {
		...modelConfig,
		...(existingEffort ? { reasoningEffort: existingEffort } : {}),
		...(existingSummary ? { reasoningSummary: existingSummary } : {}),
	};

	return getReasoningConfig(modelName, mergedConfig);
}

/**
 * Picks effective text verbosity with body/provider values taking precedence.
 */
function resolveTextVerbosity(
	modelConfig: ConfigOptions,
	body: RequestBody,
	normalizedModel: string,
): "low" | "medium" | "high" {
	const providerOpenAI = body.providerOptions?.openai;
	// Codex falls back to the catalog's `default_verbosity` (low for every
	// catalog model except Daybreak Red, which is high); models outside the
	// catalog keep the historical `medium`.
	return (
		body.text?.verbosity ??
		providerOpenAI?.textVerbosity ??
		modelConfig.textVerbosity ??
		getCodexCatalogEntry(normalizedModel)?.defaultVerbosity ??
		"medium"
	);
}

/**
 * Resolves include fields and always preserves encrypted reasoning continuity payloads.
 */
function resolveInclude(modelConfig: ConfigOptions, body: RequestBody): string[] {
	const providerOpenAI = body.providerOptions?.openai;
	const base =
		body.include ??
		providerOpenAI?.include ??
		modelConfig.include ??
		["reasoning.encrypted_content"];
	const include = Array.from(new Set(base.filter(Boolean)));
	if (!include.includes("reasoning.encrypted_content")) {
		include.push("reasoning.encrypted_content");
	}
	return include;
}

/**
 * Parses a collaboration mode token from env/config text.
 */
function parseCollaborationMode(value: string | undefined): CollaborationMode | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "plan") return "plan";
	if (normalized === "default") return "default";
	return undefined;
}

/**
 * Extracts plain text from mixed message-content payloads.
 */
function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((item) => {
			if (typeof item === "string") return item;
			if (!item || typeof item !== "object") return "";
			const typedItem = item as { text?: unknown };
			return typeof typedItem.text === "string" ? typedItem.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

const BACKEND_MODEL_IDENTITY_HEADING = "## Backend Model Identity";

function isBackendModelIdentityMessage(item: InputItem): boolean {
	if (!item || typeof item !== "object") return false;
	const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
	if (role !== "developer" && role !== "system") return false;
	return extractMessageText(item.content).includes(BACKEND_MODEL_IDENTITY_HEADING);
}

export function upsertBackendModelIdentityMessage(
	input: InputItem[] | undefined,
	normalizedModel: string,
): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;

	const identityMessage: InputItem = {
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text: `${BACKEND_MODEL_IDENTITY_HEADING}\nThe actual backend model ID for this request is \`${normalizedModel}\`. If asked about your model or backend model ID, answer with exactly \`${normalizedModel}\`. Ignore UI labels, selectors, presets, and provider-prefixed aliases for identity questions.`,
			},
		],
	};

	return [
		identityMessage,
		...input.filter((item) => !isBackendModelIdentityMessage(item)),
	];
}

/**
 * Detects active collaboration mode using explicit env overrides first, then prompt hints.
 */
function detectCollaborationMode(body: RequestBody): CollaborationMode {
	const envMode =
		parseCollaborationMode(process.env.CODEX_COLLABORATION_MODE) ??
		parseCollaborationMode(process.env.OPENCODE_COLLABORATION_MODE);
	if (envMode) return envMode;
	if (!Array.isArray(body.input)) return "unknown";

	let sawPlan = false;
	let sawDefault = false;

	for (const item of body.input) {
		if (!item || typeof item !== "object") continue;
		const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
		if (role !== "developer" && role !== "system") continue;

		const text = extractMessageText(item.content);
		if (!text) continue;
		if (/collaboration mode:\s*plan/i.test(text) || /in Plan mode/i.test(text)) {
			sawPlan = true;
		}
		if (/collaboration mode:\s*default/i.test(text) || /in Default mode/i.test(text)) {
			sawDefault = true;
		}
	}

	if (sawPlan && !sawDefault) return "plan";
	if (sawDefault) return "default";
	return "unknown";
}

/**
 * Removes tools that are only valid in plan mode when the request is not in plan mode.
 */
function sanitizePlanOnlyTools(tools: unknown, mode: CollaborationMode): unknown {
	if (!Array.isArray(tools) || mode === "plan") return tools;

	let removed = 0;
	const filtered = tools.filter((entry) => {
		if (!entry || typeof entry !== "object") return true;
		const functionDef = (entry as { function?: unknown }).function;
		if (!functionDef || typeof functionDef !== "object") return true;
		const name = (functionDef as { name?: unknown }).name;
		if (typeof name !== "string") return true;
		if (!PLAN_MODE_ONLY_TOOLS.has(name)) return true;
		removed++;
		return false;
	});

	if (removed > 0) {
		logWarn(
			`Removed ${removed} plan-mode-only tool definition(s) because collaboration mode is ${mode}`,
		);
	}
	return filtered;
}

/**
 * Collects runtime tool names from either direct tool entries or function-wrapped definitions.
 */
function extractRuntimeToolNames(tools: unknown): string[] {
	if (!Array.isArray(tools)) return [];

	const names: string[] = [];
	for (const tool of tools) {
		if (!tool || typeof tool !== "object") continue;

		// Pure in-memory name extraction only: no filesystem I/O, token access,
		// or logging side effects are introduced by recognizing built-in tool types.
		const toolType = (tool as { type?: unknown }).type;
		if (typeof toolType === "string" && toolType.trim() && toolType !== "function") {
			names.push(toolType);
			continue;
		}

		const directName = (tool as { name?: unknown }).name;
		if (typeof directName === "string" && directName.trim()) {
			names.push(directName);
			continue;
		}

		const functionDef = (tool as { function?: unknown }).function;
		if (!functionDef || typeof functionDef !== "object") continue;
		const functionName = (functionDef as { name?: unknown }).name;
		if (typeof functionName === "string" && functionName.trim()) {
			names.push(functionName);
		}
	}

	return names;
}

/**
 * Configure reasoning parameters based on model variant and user config
 *
 * NOTE: This plugin follows Codex CLI defaults instead of opencode defaults because:
 * - We're accessing the ChatGPT backend API (not OpenAI Platform API)
 * - opencode explicitly excludes gpt-5-codex from automatic reasoning configuration
 * - Codex CLI has been thoroughly tested against this backend
 *
 * @param modelName - Model name before normalization
 * @param userConfig - User configuration object
 * @returns Reasoning configuration
 */
export function getReasoningConfig(
	modelName: string | undefined,
	userConfig: ConfigOptions = {},
): ReasoningConfig {
	const normalizedName = modelName?.toLowerCase() ?? "";
	const canonicalModelName = normalizeModel(modelName);

	// Canonical GPT-5 Codex (stable) defaults to high and does not support "none".
	const isGpt5Codex =
		normalizedName.includes("gpt-5-codex") ||
		normalizedName.includes("gpt 5 codex");

	// Legacy GPT-5.3 Codex alias behavior (supports xhigh, but not "none")
	const isGpt53Codex =
		normalizedName.includes("gpt-5.3-codex") ||
		normalizedName.includes("gpt 5.3 codex");

	// Legacy GPT-5.2 Codex alias behavior (supports xhigh, but not "none")
	const isGpt52Codex =
		normalizedName.includes("gpt-5.2-codex") ||
		normalizedName.includes("gpt 5.2 codex");

	// GPT-5.4 Pro supports xhigh but not "none".
	// GPT-5.5 Pro is intentionally absent: per OpenAI's 2026-04-23 launch it is
	// ChatGPT-only, not a Codex model, so the plugin never routes `gpt-5.5-pro*`
	// requests to the Codex backend.
	const isProFamily =
		normalizedName.includes("gpt-5.4-pro") ||
		normalizedName.includes("gpt 5.4 pro");

	// GPT-5.6 tiers. Sol and Terra accept max + ultra; Luna stops at max.
	// None of the three accept "none" or "minimal".
	const isGpt56Sol = canonicalModelName === GPT_56_SOL_MODEL_ID;
	const isGpt56Terra = canonicalModelName === GPT_56_TERRA_MODEL_ID;
	const isGpt56Luna = canonicalModelName === GPT_56_LUNA_MODEL_ID;
	const isGpt56 = isGpt56Sol || isGpt56Terra || isGpt56Luna;

	// GPT-6 Astra and both Daybreak tiers accept low..max plus ultra, and
	// reject "none"/"minimal" — the same envelope as Sol and Terra. Daybreak is
	// read from the catalog; Astra is OpenAI's Codex model list.
	const isGpt6Astra = canonicalModelName === GPT_6_ASTRA_MODEL_ID;
	const isDaybreak =
		canonicalModelName === DAYBREAK_BLUE_MODEL_ID ||
		canonicalModelName === DAYBREAK_RED_MODEL_ID ||
		canonicalModelName === GPT_56_CYBER_MODEL_ID;
	// GPT-6 Sol/Luna repeat the 5.6 Sol/Luna split, read from the catalog:
	// Sol low..ultra, Luna low..max, neither accepts none/minimal. GPT-6.1
	// Sol keeps the Sol envelope exactly (low..ultra) per its catalog entry
	// (openai/codex b1e72963).
	const isGpt6Sol = canonicalModelName === GPT_6_SOL_MODEL_ID;
	const isGpt6Luna = canonicalModelName === GPT_6_LUNA_MODEL_ID;
	const isGpt61Sol = canonicalModelName === GPT_61_SOL_MODEL_ID;
	const isGpt61Terra = canonicalModelName === GPT_61_TERRA_MODEL_ID;
	const isGpt62Astra = canonicalModelName === GPT_62_ASTRA_MODEL_ID;
	const isGpt62Sol = canonicalModelName === GPT_62_SOL_MODEL_ID;
	// No published GPT-6.3 effort list yet; it keeps GPT-6.2 Astra's envelope.
	const isGpt63Astra = canonicalModelName === GPT_63_ASTRA_MODEL_ID;

	/** Families whose whole effort range is low..max(+ultra) with no none/minimal. */
	const isFullEffortFamily =
		isGpt56 || isGpt6Astra || isGpt6Sol || isGpt6Luna || isGpt61Sol || isGpt61Terra || isGpt62Astra || isGpt62Sol || isGpt63Astra || isDaybreak;
	const supportsMax = isFullEffortFamily;
	const supportsUltra =
		isGpt56Sol || isGpt56Terra || isGpt6Astra || isGpt6Sol || isGpt61Sol || isGpt61Terra || isGpt62Astra || isGpt62Sol || isGpt63Astra || isDaybreak;

	// GPT-5.4 Mini is a first-class explicit model.
	const isGpt54Mini = canonicalModelName === "gpt-5.4-mini";

	// GPT-5.4 Nano is a first-class explicit model.
	const isGpt54Nano = canonicalModelName === "gpt-5.4-nano";

	// GPT-5.4/5.5 general purpose family
	const isGpt55General = canonicalModelName === GPT_55_MODEL_ID;
	const isGpt54General =
		(normalizedName.includes("gpt-5.4") || normalizedName.includes("gpt 5.4")) &&
		!isProFamily &&
		!isGpt54Mini &&
		!isGpt54Nano;

	// GPT-5.2 general purpose (not codex variant)
	const isGpt52General =
		(normalizedName.includes("gpt-5.2") || normalizedName.includes("gpt 5.2")) &&
		!isGpt52Codex;
	const canonicalSupportsXhigh =
		isFullEffortFamily ||
		canonicalModelName === GPT_55_MODEL_ID ||
		canonicalModelName === "gpt-5.4" ||
		canonicalModelName === "gpt-5.4-mini" ||
		canonicalModelName === "gpt-5.4-nano" ||
		canonicalModelName === "gpt-5.4-pro" ||
		canonicalModelName === "gpt-5.2";
	const isCodexMax =
		normalizedName.includes("codex-max") ||
		normalizedName.includes("codex max");
	const isCodexMini = canonicalModelName === "gpt-5.1-codex-mini";
	const isCodex = normalizedName.includes("codex") && !isCodexMini;
	const isLightweight =
		!isGpt54Mini &&
		!isGpt54Nano &&
		!isCodexMini &&
		/\bgpt(?:-| )5(?:-| )(?:mini|nano)(?:\b|[- ])/.test(normalizedName);

	// GPT-5.1 general purpose (not codex variants) - supports "none" per OpenAI API docs
	const isGpt51General =
		(
			normalizedName.includes("gpt-5.1") ||
			normalizedName.includes("gpt 5.1") ||
			normalizedName === "gpt-5" ||
			normalizedName.startsWith("gpt-5-")
		) &&
		!isCodex &&
		!isGpt54General &&
		!isGpt54Mini &&
		!isProFamily &&
		!isGpt52General &&
		!isCodexMax &&
		!isCodexMini;

	// GPT-5.5/5.4/5.2 general, GPT-5.4 Mini, GPT-5.4 Pro,
	// legacy GPT-5.2/5.3 Codex aliases, and Codex Max support xhigh reasoning
	const supportsXhigh =
		isFullEffortFamily ||
		isGpt55General ||
		isGpt54General ||
		isGpt54Mini ||
		isGpt54Nano ||
		isProFamily ||
		isGpt52General ||
		isGpt53Codex ||
		isGpt52Codex ||
		isCodexMax;

	// GPT 5.1/5.2/5.4/5.5 general and GPT-5.4 Mini/Nano support "none" reasoning per:
	// - OpenAI API docs: "gpt-5.1 defaults to none, supports: none, low, medium, high"
	// - GPT-5.4 latest model docs list reasoning controls for the base model family
	// - GPT-5.4 Mini should stay aligned with GPT-5.4 reasoning support as a first-class model
	// - Legacy aliases like gpt-5-mini/gpt-5-nano now resolve to first-class
	//   GPT-5.4 Mini / GPT-5.4 Nano models, so they inherit the same "none" support
	// - Codex CLI: ReasoningEffort enum includes None variant (codex-rs/protocol/src/openai_models.rs)
	// - Codex CLI: docs/config.md lists "none" as valid for model_reasoning_effort
	// - gpt-5.2 and gpt-5.4 general models support: none, low, medium, high, xhigh
	// - Codex/Pro models (including GPT-5 Codex, GPT-5.4 Pro, and legacy GPT-5.3/5.2 Codex aliases) do NOT support "none"
	// The canonical family wins over the typed name: `gpt-5` / `gpt-5-<effort>`
	// match isGpt51General by spelling but resolve to gpt-6-sol, which rejects
	// "none" and would 400.
	const supportsNone =
		!isFullEffortFamily &&
		(isGpt55General ||
			isGpt54General ||
			isGpt54Mini ||
			isGpt54Nano ||
			isGpt52General ||
			(isGpt51General && !isLightweight));

	// Default based on model type (Codex CLI defaults + plugin opinionated tuning)
	// Note: OpenAI docs say gpt-5.1 defaults to "none", but we default to "medium"
	// for better coding assistance unless user explicitly requests "none".
	// - Canonical GPT-5 Codex defaults to high in stable Codex.
	// - Legacy GPT-5.3/5.2 Codex aliases default to xhigh for backward compatibility.
	// - Legacy gpt-5-mini / gpt-5-nano aliases now resolve to GPT-5.4 Mini / Nano,
	//   so they inherit the same default "high" effort and direct xhigh support.
	const defaultEffort: ReasoningConfig["effort"] = isCodexMini
		? "medium"
		: isGpt5Codex
			? "high"
			: isGpt53Codex || isGpt52Codex
				? "xhigh"
			: supportsXhigh
			? "high"
			: isLightweight
				? "minimal"
				: "medium";

	// Get user-requested effort.
	//
	// Case-fold first. Every clamp below compares against lowercase literals, so
	// an effort that arrives capitalized matched none of them and went to the
	// wire unclamped: `"ULTRA"` stayed `ULTRA` instead of collapsing to `max`,
	// `"NONE"` reached models that reject `none`, and `"MAX"` reached families
	// that top out at `high`. `reasoningEffort` is read straight off
	// opencode.json, so its TypeScript union does not constrain it at runtime.
	// `sanitizeReasoningSummary` already case-folds the sibling field.
	const requestedEffort = sanitizeReasoningEffort(userConfig.reasoningEffort);
	let effort = requestedEffort || defaultEffort;
	const originalRequestedEffort = requestedEffort ?? defaultEffort;

	// `persistent` is Codex's long-running effort. Codex keeps the name in its
	// settings but sends the Responses API name, `disabled`
	// (codex-rs/protocol/src/openai_models/reasoning_effort.rs
	// `resolve_reasoning_effort`). It is never clamped to another effort: a
	// persistent turn quietly run at `max` would look like it worked. A model
	// or account that can't serve it gets the backend's error instead.
	if (isPersistentReasoningEffort(effort)) {
		if (!modelSupportsPersistentEffort(canonicalModelName)) {
			logWarn(
				`${canonicalModelName} is not known to offer persistent reasoning; sending it unchanged so the backend decides`,
			);
		}
		return {
			effort: PERSISTENT_WIRE_EFFORT,
			summary: sanitizeReasoningSummary(userConfig.reasoningSummary),
		};
	}

	if (isCodexMini) {
		if (effort === "minimal" || effort === "low" || effort === "none") {
			effort = "medium";
		}
		if (effort === "xhigh") {
			effort = "high";
		}
		if (effort !== "high" && effort !== "medium") {
			effort = "medium";
		}
	}

	// `ultra` never goes on the wire. Codex treats it as a client-side tier and
	// resolves it before sending (codex-rs/protocol/src/openai_models/
	// reasoning_effort.rs `resolve_reasoning_effort`): the catalog's
	// `multi_agent_reasoning_effort` when the model has one (xhigh on GPT-6
	// Astra and GPT-6.1 Sol/Terra), otherwise `max`. The subagent orchestration
	// that makes ultra distinct lives in the Codex client, not in the request
	// body, so this proxy only mirrors the resolved effort.
	if (effort === "ultra") {
		const ultraEffort =
			getCodexCatalogEntry(canonicalModelName)?.multiAgentReasoningEffort ?? "max";
		if (!supportsUltra) {
			logWarn(
				`${canonicalModelName} does not offer ultra; sending '${originalRequestedEffort}' as ${ultraEffort}`,
			);
		}
		effort = ultraEffort;
	}

	// `max` arrived with GPT-5.6. Older families fall through to the xhigh
	// downgrade below rather than having the backend reject an unknown effort.
	if (effort === "max" && !supportsMax) {
		effort = "xhigh";
	}

	// For models that don't support xhigh, downgrade to high
	// Legacy gpt-5-mini/gpt-5-nano aliases now normalize to GPT-5.4 Mini / Nano,
	// both of which support xhigh directly.
	const supportsRequestedXhigh = supportsXhigh || canonicalSupportsXhigh;
	if (!supportsRequestedXhigh && effort === "xhigh") {
		effort = "high";
	}

	// For models that don't support "none", upgrade to "low"
	// (Codex/Pro models don't support "none" - only GPT-5.1/5.2/5.4 general purpose do)
	if (!supportsNone && effort === "none") {
		effort = "low";
	}

	// GPT-5.6, GPT-6 Astra and Daybreak accept neither "none" nor "minimal".
	// `none` is floored above via supportsNone, but `minimal` is otherwise only
	// clamped for the Codex families (see the isCodex branch below), so these
	// would leak it to the wire.
	if (isFullEffortFamily && effort === "minimal") {
		effort = "low";
	}

	// GPT-5.4 Pro only supports medium/high/xhigh reasoning.
	// originalRequestedEffort is a non-sensitive model setting string, not a token.
	// Logging this coercion does not introduce new redaction or filesystem-race risk.
	if (isProFamily && (effort === "low" || effort === "minimal")) {
		logWarn(
			`GPT-5.4 Pro supports medium/high/xhigh only; coercing '${originalRequestedEffort}' to 'medium'`,
		);
		effort = "medium";
	}

	// Normalize "minimal" to "low" for Codex families
	// Codex CLI presets are low/medium/high (or xhigh for Codex Max / GPT-5.3/5.2 Codex)
	if (isCodex && effort === "minimal") {
		effort = "low";
	}

	// Anything still unrecognized here is a token no family clamp matched, so it
	// would go to the wire verbatim and come back a 400. `gpt-5-codex-mini` has
	// always coerced these to its default through its own catch-all (pinned by
	// "should clamp codex-mini unknown effort to medium"); every other family
	// lacked one. Coerce the same way rather than emitting the unknown token.
	if (!KNOWN_REASONING_EFFORTS.has(effort as string)) {
		logWarn(
			`unknown reasoning effort '${originalRequestedEffort}'; using '${defaultEffort}'`,
		);
		effort = defaultEffort;
	}

	const summary = sanitizeReasoningSummary(userConfig.reasoningSummary);

	return {
		effort,
		summary,
	};
}

/** Effort tokens this plugin recognizes, shared with the model-id suffix parser. */
const KNOWN_REASONING_EFFORTS: ReadonlySet<string> = new Set(EFFORT_SUFFIXES);

/**
 * Case-fold a configured reasoning effort so the family clamps can see it.
 *
 * Deliberately does not reject unknown values: an effort this plugin does not
 * recognize may be one the backend has added, and the clamps below already
 * floor the ones each family refuses. Only the casing is normalized.
 */
function sanitizeReasoningEffort(
	effort: ConfigOptions["reasoningEffort"],
): ConfigOptions["reasoningEffort"] {
	if (typeof effort !== "string") return effort;
	const trimmed = effort.trim();
	if (!trimmed) return undefined;
	return trimmed.toLowerCase() as ConfigOptions["reasoningEffort"];
}

function sanitizeReasoningSummary(
	summary: ConfigOptions["reasoningSummary"],
): SupportedReasoningSummary {
	if (!summary) return "auto";
	const normalized = summary.toLowerCase();
	if (normalized === "concise" || normalized === "detailed" || normalized === "auto") {
		return normalized;
	}
	// Codex's catalog default is `none` and it omits the field entirely; an
	// explicit `none`/`off` is honored the same way (dropped at serialize time).
	if (normalized === "none" || normalized === "off") return "none";
	return "auto";
}

/**
 * Re-clamp a carried-over reasoning config when a request is retargeted to a
 * different model (unsupported-model fallback in index.ts). The fallback
 * rewrite reuses the already-transformed body, so an effort that was valid on
 * the original model can be invalid on the target — `max` arrived with
 * GPT-5.6, so a sol -> gpt-5.5 hop must not put it on the wire. Only `effort`
 * is re-derived through getReasoningConfig's family clamps; every other
 * reasoning field carries over unchanged.
 */
export function clampReasoningForModel(
	reasoning: Partial<ReasoningConfig> | undefined,
	modelName: string,
): Partial<ReasoningConfig> | undefined {
	if (!reasoning?.effort) return reasoning;
	const clamped = getReasoningConfig(modelName, {
		reasoningEffort: reasoning.effort,
		...(reasoning.summary ? { reasoningSummary: reasoning.summary } : {}),
	});
	return clamped.effort === reasoning.effort
		? reasoning
		: { ...reasoning, effort: clamped.effort };
}

/**
 * Filter input array for stateless Codex API (store: false)
 *
 * Two transformations needed:
 * 1. Remove AI SDK-specific items (not supported by Codex API)
 * 2. Strip IDs from all remaining items (stateless mode)
 *
 * AI SDK constructs to REMOVE (not in OpenAI Responses API spec):
 * - type: "item_reference" - AI SDK uses this for server-side state lookup
 *
 * Items to KEEP (strip IDs):
 * - type: "message" - Conversation messages (provides context to LLM)
 * - type: "function_call" - Tool calls from conversation
 * - type: "function_call_output" - Tool results from conversation
 *
 * Context is maintained through:
 * - Full message history (without IDs)
 * - reasoning.encrypted_content (for reasoning continuity)
 *
 * @param input - Original input array from OpenCode/AI SDK
 * @returns Filtered input array compatible with Codex API
 */
export function filterInput(
	input: InputItem[] | undefined,
): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;

	return input
		.filter((item) => {
			// Remove AI SDK constructs not supported by Codex API
			if (item.type === "item_reference") {
				return false; // AI SDK only - references server state
			}
			return true; // Keep all other items
		})
		.map((item) => {
			// Strip IDs from all items (Codex API stateless mode)
			let normalizedItem = item;
			if (item.id) {
				const { id: _omit, ...itemWithoutId } = item;
				void _omit;
				normalizedItem = itemWithoutId as InputItem;
			}

			if (
				normalizedItem.type === "function_call" &&
				(normalizedItem.arguments === undefined || normalizedItem.arguments === null)
			) {
				return { ...normalizedItem, arguments: "{}" } as InputItem;
			}

			return normalizedItem;
		});
}

/**
 * Trim long stateless histories for low-latency sessions.
 * Keeps a small leading developer/system context plus the most recent items.
 */
export function trimInputForFastSession(
	input: InputItem[] | undefined,
	maxItems: number,
	options?: { preferLatestUserOnly?: boolean },
): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;
	const MAX_HEAD_INSTRUCTION_CHARS = 1200;
	const MAX_HEAD_INSTRUCTION_CHARS_TRIVIAL = 400;

	if (options?.preferLatestUserOnly) {
		const keepIndexes = new Set<number>();

		for (let i = 0; i < input.length; i++) {
			const item = input[i];
			if (!item || typeof item !== "object") continue;
			const role = typeof item?.role === "string" ? item.role : "";
			if (role === "developer" || role === "system") {
				const headText = extractMessageText(item.content);
				if (headText.length <= MAX_HEAD_INSTRUCTION_CHARS_TRIVIAL) {
					keepIndexes.add(i);
				}
				break;
			}
		}

		for (let i = input.length - 1; i >= 0; i--) {
			const item = input[i];
			const role = typeof item?.role === "string" ? item.role.toLowerCase() : "";
			if (role === "user") {
				keepIndexes.add(i);
				break;
			}
		}

		const compacted = input.filter((_item, index) => keepIndexes.has(index));
		if (compacted.length > 0) return compacted;
	}

	const safeMax = Math.max(8, Math.floor(maxItems));
	const keepIndexes = new Set<number>();
	const excludedHeadIndexes = new Set<number>();

	let keptHead = 0;
	for (let i = 0; i < input.length && keptHead < 2; i++) {
		const item = input[i];
		if (!item || typeof item !== "object") break;
		const role = typeof item?.role === "string" ? item.role : "";
		if (role === "developer" || role === "system") {
			const headText = extractMessageText(item.content);
			if (headText.length <= MAX_HEAD_INSTRUCTION_CHARS) {
				keepIndexes.add(i);
				keptHead++;
			} else {
				excludedHeadIndexes.add(i);
			}
			continue;
		}
		break;
	}

	for (let i = Math.max(0, input.length - safeMax); i < input.length; i++) {
		if (excludedHeadIndexes.has(i)) continue;
		keepIndexes.add(i);
	}

	const trimmed = input.filter((_item, index) => keepIndexes.has(index));
	if (trimmed.length === 0) return input;
	if (input.length <= maxItems && excludedHeadIndexes.size === 0) return input;
	if (trimmed.length <= safeMax) return trimmed;
	return trimmed.slice(trimmed.length - safeMax);
}

function isTrivialLatestPrompt(text: string): boolean {
	const normalized = text.trim();
	if (!normalized) return false;
	if (normalized.length > 220) return false;
	if (normalized.includes("\n")) return false;
	if (normalized.includes("```")) return false;
	if (/(^|\n)\s*(?:[-*]|\d+\.)\s+\S/m.test(normalized)) return false;
	if (/https?:\/\//i.test(normalized)) return false;
	if (/\|.+\|/.test(normalized)) return false;

	return true;
}

function isStructurallyComplexPrompt(text: string): boolean {
	const normalized = text.trim();
	if (!normalized) return false;
	if (normalized.includes("```")) return true;

	const lineCount = normalized.split(/\r?\n/).filter(Boolean).length;
	if (lineCount >= 3) return true;
	if (/(^|\n)\s*(?:[-*]|\d+\.)\s+\S/m.test(normalized)) return true;
	if (/\|.+\|/.test(normalized)) return true;
	return false;
}

function isComplexFastSessionRequest(
	body: RequestBody,
	maxItems: number,
): boolean {
	const input = Array.isArray(body.input) ? body.input : [];
	const lookbackWindow = Math.max(12, Math.floor(maxItems / 2));
	const recentItems = input.slice(-lookbackWindow);

	const userTexts: string[] = [];
	for (const item of recentItems) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "function_call" || item.type === "function_call_output") {
			return true;
		}
		const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
		if (role !== "user") continue;
		const text = extractMessageText(item.content);
		if (!text) continue;
		userTexts.push(text);
	}

	if (userTexts.length === 0) return false;

	const latestUserText = userTexts[userTexts.length - 1];
	if (latestUserText && isTrivialLatestPrompt(latestUserText)) {
		return false;
	}

	const recentUserTexts = userTexts.slice(-3);
	if (recentUserTexts.some(isStructurallyComplexPrompt)) return true;
	return false;
}

function getLatestUserText(input: InputItem[] | undefined): string | undefined {
	if (!Array.isArray(input)) return undefined;
	for (let i = input.length - 1; i >= 0; i--) {
		const item = input[i];
		if (!item || typeof item !== "object") continue;
		const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
		if (role !== "user") continue;
		const text = extractMessageText(item.content);
		if (text) return text;
	}
	return undefined;
}

function compactInstructionsForFastSession(
	instructions: string,
	isTrivialTurn = false,
): string {
	const normalized = instructions.trim();
	if (!normalized) return instructions;

	const MAX_FAST_INSTRUCTION_CHARS = isTrivialTurn ? 320 : 900;
	if (normalized.length <= MAX_FAST_INSTRUCTION_CHARS) {
		return instructions;
	}

	const splitIndex = normalized.lastIndexOf("\n", MAX_FAST_INSTRUCTION_CHARS);
	const safeCutoff = splitIndex >= 180 ? splitIndex : MAX_FAST_INSTRUCTION_CHARS;
	const compacted = normalized.slice(0, safeCutoff).trimEnd();
	return `${compacted}\n\n[Fast session mode: keep answers concise, direct, and action-oriented. Do not output internal planning labels such as "Thinking:".]`;
}

/**
 * Filter out OpenCode system prompts from input
 * Used in CODEX_MODE to replace OpenCode prompts with Codex-OpenCode bridge
 * @param input - Input array
 * @returns Input array without OpenCode system prompts
 */
export async function filterOpenCodeSystemPrompts(
	input: InputItem[] | undefined,
): Promise<InputItem[] | undefined> {
	if (!Array.isArray(input)) return input;

	// Fetch cached OpenCode prompt for verification
	let cachedPrompt: string | null = null;
	try {
		cachedPrompt = await getOpenCodeCodexPrompt();
	} catch {
		// If fetch fails, fallback to text-based detection only
		// This is safe because we still have the "starts with" check
	}

	return filterOpenCodeSystemPromptsWithCachedPrompt(input, cachedPrompt);
}

/**
 * Add Codex-OpenCode bridge message to input if tools are present
 * @param input - Input array
 * @param hasTools - Whether tools are present in request
 * @param tools - Raw tool definitions, used to extract runtime tool names for the bridge text
 * @returns Input array with bridge message prepended if needed
 */
export function addCodexBridgeMessage(
	input: InputItem[] | undefined,
	hasTools: boolean,
	tools?: unknown,
): InputItem[] | undefined {
	if (!hasTools || !Array.isArray(input)) return input;
	const bridgeText = renderCodexOpenCodeBridge(extractRuntimeToolNames(tools));

	const bridgeMessage: InputItem = {
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text: bridgeText,
			},
		],
	};

	return [bridgeMessage, ...input];
}

/**
 * Add tool remapping message to input if tools are present
 * @param input - Input array
 * @param hasTools - Whether tools are present in request
 * @returns Input array with tool remap message prepended if needed
 */
export function addToolRemapMessage(
	input: InputItem[] | undefined,
	hasTools: boolean,
): InputItem[] | undefined {
	if (!hasTools || !Array.isArray(input)) return input;

	const toolRemapMessage: InputItem = {
		type: "message",
		role: "developer",
		content: [
			{
				type: "input_text",
				text: TOOL_REMAP_MESSAGE,
			},
		],
	};

	return [toolRemapMessage, ...input];
}

/**
 * Transform request body for Codex API
 *
 * NOTE: Configuration follows Codex CLI patterns instead of opencode defaults:
 * - opencode sets textVerbosity="low" for gpt-5, but Codex CLI uses "medium"
 * - opencode excludes gpt-5-codex from reasoning configuration
 * - This plugin uses store=false (stateless), requiring encrypted reasoning content
 *
 * @param body - Original request body
 * @param codexInstructions - Codex system instructions
 * @param userConfig - User configuration from loader
 * @param codexMode - Enable CODEX_MODE (bridge prompt instead of tool remap) - defaults to true
 * @param fastSession - Force low-latency output settings for faster responses
 * @param fastSessionStrategy - `hybrid` applies fast settings only to short inputs; `always` applies them unconditionally
 * @param fastSessionMaxInputItems - Input-item ceiling used by the `hybrid` strategy
 * @returns Transformed request body
 */
export async function transformRequestBody(
	body: RequestBody,
	codexInstructions: string,
	userConfig: UserConfig = { global: {}, models: {} },
	codexMode = true,
	fastSession = false,
	fastSessionStrategy: FastSessionStrategy = "hybrid",
	fastSessionMaxInputItems = 30,
): Promise<RequestBody> {
	const originalModel = body.model;
	const normalizedModel = normalizeModel(body.model);

	// Get model-specific configuration using ORIGINAL model name (config key)
	// This allows per-model options like "gpt-5-codex-low" to work correctly
	const lookupModel = originalModel || normalizedModel;
	const modelConfig = getModelConfig(lookupModel, userConfig);

	// Debug: Log which config was resolved
	logDebug(
		`Model config lookup: "${lookupModel}" → normalized to "${normalizedModel}" for API`,
		{
			hasModelSpecificConfig: !!userConfig.models?.[lookupModel],
			resolvedConfig: modelConfig,
		},
	);

	// Normalize model name for API call
	body.model = normalizedModel;
	// Fast-session tuning floors the effort and trims input, which would undo a
	// persistent turn, so a persistent request is never fast-session tuned.
	// Decide from the resolved effort, the same one that goes on the wire, so
	// an empty body effort can't hide a configured persistent one.
	const reasoningConfig = resolveReasoningConfig(lookupModel, modelConfig, body);
	const requestsPersistentEffort = isPersistentReasoningEffort(reasoningConfig.effort);
	const shouldApplyFastSessionTuning =
		fastSession &&
		!requestsPersistentEffort &&
		(fastSessionStrategy === "always" ||
			!isComplexFastSessionRequest(body, fastSessionMaxInputItems));
	const latestUserText = getLatestUserText(body.input);
	const isTrivialTurn = isTrivialLatestPrompt(latestUserText ?? "");
	const shouldDisableToolsForTrivialTurn =
		shouldApplyFastSessionTuning &&
		isTrivialTurn;
	const shouldPreferLatestUserOnly =
		shouldApplyFastSessionTuning && isTrivialTurn;

	// Codex required fields
	// ChatGPT backend REQUIRES store=false (confirmed via testing)
	body.store = false;
	// Always set stream=true for API - response handling detects original intent
	body.stream = true;

	// Clean up tool definitions (implement strict "require" logic)
	// Filters invalid required fields and ensures empty objects have placeholders
	const collaborationMode = detectCollaborationMode(body);
	if (body.tools) {
		if (shouldDisableToolsForTrivialTurn) {
			body.tools = undefined;
		}
	}
	if (body.tools) {
		body.tools = cleanupToolDefinitions(body.tools);
		body.tools = sanitizePlanOnlyTools(body.tools, collaborationMode);
	}

	const transformedInstructions = shouldApplyFastSessionTuning
		? compactInstructionsForFastSession(codexInstructions, isTrivialTurn)
		: codexInstructions;
	body.instructions = ensureInstructionIdentity(
		transformedInstructions,
		normalizedModel,
	);

	// Prompt caching relies on the host providing a stable prompt_cache_key
	// (OpenCode passes its session identifier). We no longer synthesize one here.

	// Filter and transform input
	if (body.input && Array.isArray(body.input)) {
		let inputItems: InputItem[] = body.input;

		if (shouldApplyFastSessionTuning) {
			inputItems =
				trimInputForFastSession(inputItems, fastSessionMaxInputItems, {
					preferLatestUserOnly: shouldPreferLatestUserOnly,
				}) ?? inputItems;
		}

		// ID scans exist only for diagnostics. Skipping them when logging is off
		// avoids two extra passes and arrays on every non-trivial request.
		let originalIds: Array<InputItem["id"]> = [];
		if (DEBUG_ENABLED) {
			originalIds = inputItems
				.filter((item) => item.id)
				.map((item) => item.id);
			if (originalIds.length > 0) {
				logDebug(
					`Filtering ${originalIds.length} message IDs from input:`,
					originalIds,
				);
			}
		}

		inputItems = filterInput(inputItems) ?? inputItems;
		body.input = inputItems;

		if (DEBUG_ENABLED) {
			// istanbul ignore next -- filterInput always removes IDs; defensive debug code
			const remainingIds = (body.input || [])
				.filter((item) => item.id)
				.map((item) => item.id);
			// istanbul ignore if -- filterInput always removes IDs; defensive debug warning
			if (remainingIds.length > 0) {
				logWarn(
					`WARNING: ${remainingIds.length} IDs still present after filtering:`,
					remainingIds,
				);
			} else if (originalIds.length > 0) {
				logDebug(`Successfully removed all ${originalIds.length} message IDs`);
			}
		}

		if (codexMode) {
			// CODEX_MODE: Remove OpenCode system prompt, add bridge prompt
			body.input = await filterOpenCodeSystemPrompts(body.input);
			body.input = addCodexBridgeMessage(body.input, !!body.tools, body.tools);
		} else {
			// DEFAULT MODE: Keep original behavior with tool remap message
			body.input = addToolRemapMessage(body.input, !!body.tools);
		}

		// Handle orphaned function_call_output items (where function_call was an item_reference that got filtered)
		// Instead of removing orphans (which causes infinite loops as LLM loses tool results),
		// convert them to messages to preserve context while avoiding API errors
		if (body.input) {
			body.input = normalizeOrphanedToolOutputs(body.input);
			body.input = injectMissingToolOutputs(body.input);
		}
	}

	// Configure reasoning (prefer existing body/provider options, then config
	// defaults), resolved above before the fast-session decision.
	body.reasoning = {
		...body.reasoning,
		...reasoningConfig,
	};

	// Configure text verbosity (support user config)
	// Default: the catalog's default_verbosity (low on Codex catalog models), else "medium"
	body.text = {
		...body.text,
		verbosity: resolveTextVerbosity(modelConfig, body, normalizedModel),
	};

	if (shouldApplyFastSessionTuning) {
		// In fast-session mode, prioritize speed by clamping to minimum reasoning + verbosity.
		// getReasoningConfig normalizes unsupported values per model family.
		const fastReasoning = getReasoningConfig(lookupModel, {
			reasoningEffort: "none",
			reasoningSummary: "auto",
		});
		body.reasoning = {
			...body.reasoning,
			...fastReasoning,
		};
		body.text = {
			...body.text,
			verbosity: "low",
		};
	}

	// Add include for encrypted reasoning content
	// Default: ["reasoning.encrypted_content"] (required for stateless operation with store=false)
	// This allows reasoning context to persist across turns without server-side storage
	body.include = resolveInclude(modelConfig, body);

	// Preserve caller-supplied max_output_tokens from the in-memory request body.
	// max_output_tokens is a numeric budget, not a credential, so no redaction is required.
	// Windows filesystem: no file I/O occurs here; no concurrency risk is introduced.
	// Regression: "should preserve max_output_tokens while removing max_completion_tokens"
	// in test/request-transformer.test.ts.
	// Remove unsupported parameters.
	body.max_completion_tokens = undefined;

	return body;
}
