import { describe, expect, it } from "vitest";
import { canonicalizeFallbackModelKey } from "../lib/request/helpers/fallback-model-key.js";

describe("canonicalizeFallbackModelKey", () => {
	it.each([
		["gpt-6", "gpt-6-astra"],
		["openai/gpt-6-astra-pro-high", "gpt-6-astra"],
		["gpt-6.1", "gpt-6.1-sol"],
		["gpt-6.2", "gpt-6.2-sol"],
		["gpt-6.3-astra-persistent", "gpt-6.3-astra"],
		["GPT-6.3-Astra-High", "gpt-6.3-astra"],
		["gpt-daybreak-blue-high", "gpt-daybreak-blue-latest"],
		["gpt-daybreak-red", "gpt-daybreak-red-latest"],
		["gpt-5.6-cyber-max", "gpt-5.6-cyber"],
		["gpt-5.5-pro-xhigh", "gpt-5.5"],
		["gpt-5.6", "gpt-5.6-sol"],
	])("collapses %s onto %s", (input, expected) => {
		expect(canonicalizeFallbackModelKey(input)).toBe(expected);
	});

	it("keeps unknown selectors verbatim, suffix included", () => {
		expect(canonicalizeFallbackModelKey("openai/Some-Backend-Model-high")).toBe(
			"Some-Backend-Model-high",
		);
	});

	it("returns undefined for empty input", () => {
		expect(canonicalizeFallbackModelKey(undefined)).toBeUndefined();
		expect(canonicalizeFallbackModelKey("   ")).toBeUndefined();
	});
});
