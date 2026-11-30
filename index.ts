/**
 * Thin public entrypoint for the OpenAI ChatGPT (Codex) OAuth plugin.
 *
 * The implementation graph is intentionally loaded lazily: OpenCode imports
 * every configured plugin before it knows which host contract (V1 server hook
 * or V2 setup hook) it will invoke, and the full runtime graph carries a large
 * module-evaluation cost. Keeping this entrypoint small also lets the Node
 * compile cache be enabled before any implementation module is compiled.
 */

import * as nodeModule from "node:module";
import type { Plugin } from "@opencode-ai/plugin";

// Best-effort by design: Node treats compile-cache activation as an
// optimization rather than a hard dependency and reports failures instead of
// throwing. Call it before the implementation graph is dynamically imported.
// Node 20 is still exercised by CI even though compile caching only
// exists in newer runtimes; treat the API as optional.
(nodeModule as { enableCompileCache?: () => void }).enableCompileCache?.();

type RuntimeModule = typeof import("./index-runtime.js");

let runtimeModulePromise: Promise<RuntimeModule> | undefined;

function loadRuntimeModule(): Promise<RuntimeModule> {
	runtimeModulePromise ??= import("./index-runtime.js");
	return runtimeModulePromise;
}

/**
 * V1 server hook. The implementation is shared with V2 and loaded only when a
 * host actually instantiates the plugin.
 */
export const OpenAIOAuthPlugin: Plugin = async (input) => {
	const runtime = await loadRuntimeModule();
	return runtime.OpenAIOAuthPlugin(input);
};

// Backward-compat alias for the pre-rename export. Both names resolve to the
// same function, but they are still two exports: hosts that invoke every
// exported plugin-shaped value call it twice and boot two runtimes — two
// account managers and two storage watchers racing on one accounts file.
// Import only `OpenAIOAuthPlugin` (or the default export's `server` field,
// which is how `PluginModule` advertises the single entry point), never both.
export const OpenAIAuthPlugin = OpenAIOAuthPlugin;

export default {
	id: "oc-codex-multi-auth",
	server: OpenAIOAuthPlugin,
	/** V2 loads the same package through setup instead of the V1 server hook. */
	async setup(context: import("@opencode/plugin").Plugin.Context) {
		const [{ setupV2 }, runtime] = await Promise.all([
			import("./lib/opencode-v2.js"),
			loadRuntimeModule(),
		]);
		return setupV2(context, runtime.createPluginRuntimeForV2);
	},
};
