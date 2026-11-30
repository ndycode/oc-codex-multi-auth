/**
 * Thin public entrypoint for the Codex quota TUI plugin.
 *
 * The status implementation imports the storage, usage, and formatting graph;
 * loading it only when the host invokes a hook keeps plugin discovery cheap
 * and lets the compile cache activate before that graph is compiled.
 */

import { enableCompileCache } from "node:module";
import type { TuiPluginModule } from "@opencode-ai/plugin/tui";

enableCompileCache();

type RuntimeModule = typeof import("./tui-runtime.js");

let runtimeModulePromise: Promise<RuntimeModule> | undefined;

function loadRuntimeModule(): Promise<RuntimeModule> {
	runtimeModulePromise ??= import("./tui-runtime.js");
	return runtimeModulePromise;
}

export { protectQuotaStatusSlot } from "./lib/tui-status-slot.js";

const module: TuiPluginModule = {
	id: "oc-codex-multi-auth.status",
	async tui(api, options, meta) {
		const runtime = await loadRuntimeModule();
		return runtime.default.tui(api, options, meta);
	},
};

export default {
	...module,
	/** V2 loads terminal status through CLI slots rather than V1 prompt hooks. */
	async setup(context: import("@opencode/plugin/tui").Plugin.Context) {
		const { setupV2Tui } = await import("./lib/opencode-v2-tui.js");
		return setupV2Tui(context);
	},
};
