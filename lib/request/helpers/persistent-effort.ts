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
 * Inter-chunk gap a persistent turn may go quiet for. Codex's own stream
 * idle timeout (`DEFAULT_STREAM_IDLE_TIMEOUT_MS` in
 * codex-rs/model-provider-info/src/lib.rs) is five minutes for every effort.
 */
export const PERSISTENT_STREAM_STALL_TIMEOUT_MS = 300_000;

/**
 * Total post-headers deadline for a persistent turn. Persistent turns can run
 * for hours, so the non-streaming five-minute cap would kill them. This stays
 * finite (setTimeout clamps anything past ~24.8 days to 1ms) and the caller's
 * abort signal still ends the turn at any time.
 */
export const PERSISTENT_MAX_STREAM_DURATION_MS = 24 * 60 * 60 * 1000;

/**
 * Stream limits for one response. Persistent turns get at least the
 * persistent limits above; a larger configured value still wins. Everything
 * else keeps the configured limits.
 */
export function resolveStreamLimitsForEffort(
	effort: unknown,
	limits: { streamStallTimeoutMs: number; maxStreamDurationMs: number },
): { streamStallTimeoutMs: number; maxStreamDurationMs: number } {
	if (!isPersistentReasoningEffort(effort)) return limits;
	return {
		streamStallTimeoutMs: Math.max(limits.streamStallTimeoutMs, PERSISTENT_STREAM_STALL_TIMEOUT_MS),
		maxStreamDurationMs: Math.max(limits.maxStreamDurationMs, PERSISTENT_MAX_STREAM_DURATION_MS),
	};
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
