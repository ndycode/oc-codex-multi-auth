import {
	DAYBREAK_BLUE_MODEL_ID,
	DAYBREAK_RED_MODEL_ID,
	GPT_55_MODEL_ID,
	GPT_56_CYBER_MODEL_ID,
	GPT_56_SOL_MODEL_ID,
	GPT_6_ASTRA_MODEL_ID,
	GPT_61_SOL_MODEL_ID,
	GPT_62_SOL_MODEL_ID,
	getNormalizedModel,
} from "./model-map.js";
import { stripEffortSuffix } from "./effort-suffix.js";

/**
 * Canonical fallback-chain key for a model selector.
 *
 * Known aliases and effort variants collapse onto their canonical chain node,
 * because retry policy belongs to the backend model rather than to the requested
 * reasoning tier. Unknown backend slugs are different: PR #310 intentionally
 * sends them verbatim, so their effort-looking suffixes may distinguish two
 * backend selectors and must remain distinct chain keys.
 */
export function canonicalizeFallbackModelKey(model: string | undefined): string | undefined {
	if (!model) return undefined;
	const trimmed = model.trim();
	if (!trimmed) return undefined;
	const stripped = trimmed.includes("/")
		? (trimmed.split("/").pop() ?? trimmed)
		: trimmed;
	// Recognition is case-insensitive so mixed-case known aliases still find
	// their canonical chain node. The unknown-selector return below keeps the
	// configured/backend casing verbatim because unknown IDs pass through on the wire.
	const lookup = stripped.toLowerCase();
	const withoutEffort = stripEffortSuffix(lookup);

	// Keep legacy alias distinctions (for example gpt-5.3-codex-spark vs gpt-5.3-codex)
	// while collapsing rejected dated GPT-5.5 release aliases onto the public Codex ids.
	// `gpt-5.5-pro*` also collapses here: GPT-5.5 Pro is ChatGPT-only per the
	// 2026-04-23 launch, so anything still typed as Pro is treated as a 5.5 request
	// so the gpt-5.5 -> gpt-5.4 fallback chain can rescue it.
	if (
		withoutEffort === "gpt-5.5" ||
		withoutEffort === "gpt-5.5-20260423" ||
		withoutEffort === "gpt-5.5-fast" ||
		withoutEffort === "gpt-5.5-pro" ||
		withoutEffort === "gpt-5.5-pro-20260423"
	) {
		return GPT_55_MODEL_ID;
	}

	// Bare `gpt-5.6` is the Sol flagship alias (see MODEL_MAP). The request path
	// normalizes it before dispatch, but direct helper callers and custom chains
	// keyed as `gpt-5.6` need the same collapse for chain lookups to work.
	if (withoutEffort === "gpt-5.6") {
		return GPT_56_SOL_MODEL_ID;
	}

	// Same collapse for the GPT-6 aliases: bare `gpt-6`, and `gpt-6-astra-pro`,
	// which is not a Codex-routable id and rides the base tier's chain.
	if (
		withoutEffort === "gpt-6" ||
		withoutEffort === "gpt-6-astra-pro"
	) {
		return GPT_6_ASTRA_MODEL_ID;
	}

	// Bare `gpt-6.1` collapses onto Sol (Terra has its own id), so a custom
	// chain or attempted list keyed that way resolves to the same node.
	if (withoutEffort === "gpt-6.1") {
		return GPT_61_SOL_MODEL_ID;
	}

	// Bare `gpt-6.2` is the plugin's Sol convenience alias. The official API
	// ids are the explicit `-astra` and `-sol` forms.
	if (withoutEffort === "gpt-6.2") {
		return GPT_62_SOL_MODEL_ID;
	}

	// Daybreak short forms collapse onto the catalog's `-latest` slugs so a
	// custom chain keyed either way resolves to the same node.
	if (withoutEffort === "gpt-daybreak-blue") {
		return DAYBREAK_BLUE_MODEL_ID;
	}
	if (withoutEffort === "gpt-daybreak-red") {
		return DAYBREAK_RED_MODEL_ID;
	}

	// `gpt-5.6-cyber` must not fall into the bare `gpt-5.6` -> Sol collapse
	// above; it is its own Daybreak-gated id with no chain of its own.
	if (withoutEffort === GPT_56_CYBER_MODEL_ID) {
		return GPT_56_CYBER_MODEL_ID;
	}

	// Unknown slugs pass through verbatim. A known exact selector or a known
	// base with a recognized effort suffix still collapses to the base chain
	// node; unknown selectors keep their complete suffix so `model` and
	// `model-high` can carry independent custom rows.
	if (
		getNormalizedModel(lookup) === undefined &&
		getNormalizedModel(withoutEffort) === undefined
	) {
		return stripped;
	}

	return withoutEffort;
}
