/**
 * The `persistent` reasoning effort, Codex's long-running mode.
 *
 * Codex keeps `persistent` in its local settings but sends the Responses API
 * name, `disabled` (openai/codex
 * `codex-rs/protocol/src/openai_models/reasoning_effort.rs`,
 * `resolve_reasoning_effort`). This plugin does the same, and never trades
 * the effort for a different one.
 */
import { GPT_63_ASTRA_MODEL_ID, getNormalizedModel } from "./model-map.js";
import { stripEffortSuffix } from "./effort-suffix.js";

/** Responses API wire value Codex sends for the `persistent` effort. */
export const PERSISTENT_WIRE_EFFORT = "disabled" as const;

/** Models whose effort list includes `persistent`. */
const PERSISTENT_EFFORT_MODELS: ReadonlySet<string> = new Set([GPT_63_ASTRA_MODEL_ID]);

/**
 * Whether an effort is the persistent one, in either spelling: the
 * `persistent` setting name or the `disabled` wire value already resolved
 * from it (a fallback re-clamp sees the wire value).
 */
export function isPersistentReasoningEffort(
	effort: unknown,
): effort is "persistent" | typeof PERSISTENT_WIRE_EFFORT {
	if (typeof effort !== "string") return false;
	const normalized = effort.trim().toLowerCase();
	return normalized === "persistent" || normalized === PERSISTENT_WIRE_EFFORT;
}

export function modelSupportsPersistentEffort(model: string | undefined): boolean {
	if (!model) return false;
	const id = (model.includes("/") ? (model.split("/").pop() ?? model) : model)
		.trim()
		.toLowerCase();
	const canonical = getNormalizedModel(id) ?? getNormalizedModel(stripEffortSuffix(id));
	return canonical !== undefined && PERSISTENT_EFFORT_MODELS.has(canonical);
}

/**
 * Whether a model fallback must not happen because the request carries the
 * persistent effort and the target can't serve it. Degrading would need the
 * effort quietly changed, or fail with a less useful error than the original,
 * so the caller surfaces the original error instead.
 */
export function persistentEffortBlocksFallback(
	reasoning: { effort?: unknown } | undefined,
	targetModel: string,
): boolean {
	return (
		isPersistentReasoningEffort(reasoning?.effort) &&
		!modelSupportsPersistentEffort(targetModel)
	);
}
