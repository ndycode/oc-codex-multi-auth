/**
 * Tool registry.
 *
 * `ToolContext` bundles the plugin-closure state and helpers each
 * `codex-*` tool needs. The plugin builds a `ToolContext` inside
 * `OpenAIOAuthPlugin` and passes it to `createToolRegistry` so that every
 * tool factory can access closure state (mutable refs, helpers) without
 * living inside the plugin function body.
 *
 * **Status**: all registered `codex-*` tools live in per-tool modules under
 * `lib/tools/`. The plugin entrypoint wires the shared context once and
 * exposes the returned registry on the OpenCode plugin surface.
 *
 * See `lib/tools/AGENTS.md` for the per-tool factory pattern.
 */

import type {
	AccountManager,
	AccountSelectionExplainability,
} from "../accounts.js";
import type {
	AccountStorageV3,
	FlaggedAccountMetadataV1,
} from "../storage.js";
import type { UiRuntimeOptions } from "../ui/runtime.js";
import type {
	BeginnerAccountSnapshot,
	BeginnerDiagnosticSeverity,
	BeginnerRuntimeSnapshot,
} from "../ui/beginner.js";
import type { ModelFamily } from "../prompts/codex.js";
import type { RoutingVisibilitySnapshot, RuntimeMetrics } from "../runtime.js";
import type { ToolDefinition } from "@opencode-ai/plugin/tool";

import { createCodexHelpTool } from "./codex-help.js";
import { createCodexNextTool } from "./codex-next.js";
import { createCodexSetupTool } from "./codex-setup.js";
import { createCodexListTool } from "./codex-list.js";
import { createCodexAccountSwitcher, createCodexSwitchTool } from "./codex-switch.js";
import { createCodexWarmTool } from "./codex-warm.js";
import { createCodexStatusTool } from "./codex-status.js";
import { createCodexLimitsTool } from "./codex-limits.js";
import { createCodexResetTool } from "./codex-reset.js";
import { createCodexMetricsTool } from "./codex-metrics.js";
import { createCodexDoctorTool } from "./codex-doctor.js";
import { createCodexLabelTool } from "./codex-label.js";
import { createCodexTagTool } from "./codex-tag.js";
import { createCodexPoolTool } from "./codex-pool.js";
import { createCodexNoteTool } from "./codex-note.js";
import { createCodexDashboardTool } from "./codex-dashboard.js";
import { createCodexHealthTool } from "./codex-health.js";
import { createCodexEnableTool } from "./codex-enable.js";
import { createCodexRemoveTool } from "./codex-remove.js";
import { createCodexRefreshTool } from "./codex-refresh.js";
import { createCodexExportTool } from "./codex-export.js";
import { createCodexImportTool } from "./codex-import.js";
import { createCodexDiagTool } from "./codex-diag.js";
import { createCodexDiffTool } from "./codex-diff.js";
import { createCodexKeychainTool } from "./codex-keychain.js";

export { createCodexDiagTool } from "./codex-diag.js";
export { createCodexDiffTool } from "./codex-diff.js";
export { createCodexKeychainTool } from "./codex-keychain.js";

/**
 * Mutable reference wrapper.
 *
 * Used for plugin-closure state that tools both read and write
 * (e.g. `cachedAccountManager`). The plugin hands a single `MutableRef`
 * to every factory so writes made inside a tool propagate to the outer
 * closure and all other tools without depending on module-level state.
 */
export type MutableRef<T> = { current: T };

/**
 * Shared tool context.
 *
 * Every `codex-*` tool factory receives this object. Fields fall into
 * three groups:
 *
 * - Plugin-state refs (`cachedAccountManagerRef`, …) — mutable
 * - Read-only runtime handles (`runtimeMetrics`, `beginnerSafeModeRef`)
 * - Helper functions captured from the plugin closure
 *
 * The factory `create<Name>Tool(ctx)` returns a standard `tool({...})`
 * result. Keeping the surface in one type lets us evolve it without
	 * threading dozens of arguments through 24 call sites.
 *
 * The type lists the closure state and helpers used across the current
 * registry. Each tool only destructures the subset it uses.
 */
export interface ToolContext {
	readonly accountCacheGeneration: number;
	// --- Mutable plugin-closure state ---------------------------------------
	cachedAccountManagerRef: MutableRef<AccountManager | null>;
	accountManagerPromiseRef: MutableRef<Promise<AccountManager> | null>;
	reloadCachedAccountManager: () => Promise<void>;
	/** Reload after a tool's own account write, in order with account switches. */
	reloadAccountManagerAfterWrite: () => Promise<void>;

	// --- Read-only plugin-closure state -------------------------------------
	runtimeMetrics: RuntimeMetrics;
	beginnerSafeModeRef: { readonly current: boolean };

	// --- Closure helpers ----------------------------------------------------
	resolveUiRuntime: () => UiRuntimeOptions;
	getStatusMarker: (
		ui: UiRuntimeOptions,
		status: "ok" | "warning" | "error",
	) => string;
	formatCommandAccountLabel: (
		account:
			| {
					email?: string;
					accountId?: string;
					accountUserId?: string;
					accountLabel?: string;
					accountTags?: string[];
					accountNote?: string;
			  }
			| undefined,
		index: number,
		options?: {
			maskEmail?: boolean;
			peerAccounts?: readonly ({ accountUserId?: string } | undefined)[];
			omitSeat?: boolean;
		},
	) => string;
	resolveMaskEmail: () => boolean;
	normalizeAccountTags: (raw: string) => string[];
	supportsInteractiveMenus: () => boolean;
	promptAccountIndexSelection: (
		ui: UiRuntimeOptions,
		storage: AccountStorageV3,
		title: string,
	) => Promise<number | null>;
	resolveActiveIndex: (
		storage: {
			activeIndex: number;
			activeIndexByFamily?: Partial<Record<ModelFamily, number>>;
			accounts: unknown[];
		},
		family?: ModelFamily,
	) => number;
	getRateLimitResetTimeForFamily: (
		account: { rateLimitResetTimes?: Record<string, number | undefined> },
		now: number,
		family: ModelFamily,
	) => number | null;
	formatRateLimitEntry: (
		account: { rateLimitResetTimes?: Record<string, number | undefined> },
		now: number,
		family?: ModelFamily,
	) => string | null;
	formatQuotaExhaustionEntry: (
		account: { quotaExhaustedUntil?: number },
		now: number,
	) => string | null;
	buildJsonAccountIdentity: (
		index: number,
		options?: {
			includeSensitive?: boolean;
			account?: {
				email?: string;
				accountId?: string;
				accountUserId?: string;
				accountLabel?: string;
				accountTags?: string[];
				accountNote?: string;
			};
			label?: string;
			peerAccounts?: readonly ({ accountUserId?: string } | undefined)[];
		},
	) => Record<string, unknown>;
	buildRoutingVisibilitySnapshot: (overrides?: {
		modelFamily?: ModelFamily | null;
		effectiveModel?: string | null;
		quotaKey?: string | null;
		selectedAccountIndex?: number | null;
		selectionExplainability?: AccountSelectionExplainability[];
	}) => RoutingVisibilitySnapshot;
	appendRoutingVisibilityText: (
		lines: string[],
		routing: RoutingVisibilitySnapshot,
		options?: { includeExplainability?: boolean },
	) => void;
	appendRoutingVisibilityUi: (
		ui: UiRuntimeOptions,
		lines: string[],
		routing: RoutingVisibilitySnapshot,
		options?: { includeExplainability?: boolean },
	) => void;
	toBeginnerAccountSnapshots: (
		storage: AccountStorageV3,
		activeIndex: number,
		now: number,
	) => BeginnerAccountSnapshot[];
	getBeginnerRuntimeSnapshot: () => BeginnerRuntimeSnapshot;
	formatDoctorSeverity: (
		ui: UiRuntimeOptions,
		severity: BeginnerDiagnosticSeverity,
	) => string;
	formatDoctorSeverityText: (severity: BeginnerDiagnosticSeverity) => string;
	buildSetupChecklistState: () => Promise<{
		now: number;
		storage: AccountStorageV3 | null;
		activeIndex: number;
		snapshots: BeginnerAccountSnapshot[];
		runtime: BeginnerRuntimeSnapshot;
		checklist: ReturnType<
			typeof import("../ui/beginner.js").buildBeginnerChecklist
		>;
		summary: ReturnType<
			typeof import("../ui/beginner.js").summarizeBeginnerAccounts
		>;
		nextAction: string;
	}>;
	renderSetupChecklistOutput: (
		ui: UiRuntimeOptions,
		state: Awaited<ReturnType<ToolContext["buildSetupChecklistState"]>>,
	) => string;
	runSetupWizard: (
		ui: UiRuntimeOptions,
		state: Awaited<ReturnType<ToolContext["buildSetupChecklistState"]>>,
	) => Promise<string>;
	invalidateAccountManagerCache: (clearedSnapshots?: Readonly<AccountStorageV3["accounts"]>) => void;
	onResetRedeemed?: () => void;
	upsertFlaggedAccountRecord: (
		accounts: FlaggedAccountMetadataV1[],
		record: FlaggedAccountMetadataV1,
	) => void;
}

/**
 * Build the codex-* tool registry from a prepared context.
 *
 * Returned shape matches the `tool: { … }` map the plugin exposes on the
 * `Plugin` output object.
 *
 * Every exported entry below maps directly to a per-file tool factory.
 */
export type CodexToolRegistry = Record<string, ToolDefinition>;

export function createToolRegistry(ctx: ToolContext, switchAccount = createCodexAccountSwitcher(ctx)): CodexToolRegistry {
	return {
		"codex-list": createCodexListTool(ctx),
		"codex-switch": createCodexSwitchTool(ctx, switchAccount),
		"codex-warm": createCodexWarmTool(ctx),
		"codex-status": createCodexStatusTool(ctx),
		"codex-limits": createCodexLimitsTool(ctx),
		"codex-reset": createCodexResetTool(ctx),
		"codex-metrics": createCodexMetricsTool(ctx),
		"codex-help": createCodexHelpTool(ctx),
		"codex-setup": createCodexSetupTool(ctx),
		"codex-doctor": createCodexDoctorTool(ctx),
		"codex-next": createCodexNextTool(ctx),
		"codex-label": createCodexLabelTool(ctx),
		"codex-tag": createCodexTagTool(ctx),
		"codex-pool": createCodexPoolTool(ctx),
		"codex-note": createCodexNoteTool(ctx),
		"codex-dashboard": createCodexDashboardTool(ctx),
		"codex-health": createCodexHealthTool(ctx),
		"codex-enable": createCodexEnableTool(ctx),
		"codex-remove": createCodexRemoveTool(ctx),
		"codex-refresh": createCodexRefreshTool(ctx),
		"codex-export": createCodexExportTool(ctx),
		"codex-import": createCodexImportTool(ctx),
		"codex-diag": createCodexDiagTool(ctx),
		"codex-diff": createCodexDiffTool(ctx),
		"codex-keychain": createCodexKeychainTool(ctx),
	};
}
