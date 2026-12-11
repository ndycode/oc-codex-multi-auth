/**
 * `codex-switch` tool — switch active Codex account by index or picker.
 * Extracted from `index.ts` per RC-1 Phase 2.
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool";
import { loadAccounts, withAccountStorageTransaction } from "../storage.js";
import { captureStorageScope } from "../storage/state.js";
import { AccountManager } from "../accounts.js";
import { logWarn } from "../logger.js";
import { createUsageAccountFingerprint } from "../codex-usage.js";
import { MODEL_FAMILIES } from "../prompts/codex.js";
import { clearTuiQuotaSnapshot } from "../tui-quota-cache.js";
import {
	formatUiHeader,
	formatUiItem,
	formatUiKeyValue,
} from "../ui/format.js";
import { rethrowIfRetryable, withToolErrorEnvelope } from "./output.js";
import type { ToolContext } from "./index.js";

type SwitchOutcome =
	| { kind: "invalid"; accountCount: number }
	| { kind: "disabled" | "changed" }
	| { kind: "save-failed"; label: string }
	| { kind: "ok"; label: string; retiredManager: AccountManager | null };

export function createAccountManagerUpdateQueue() {
	let pending: Promise<void> = Promise.resolve();
	return <T>(update: () => Promise<T>): Promise<T> => {
		const result = pending.then(update);
		pending = result.then(() => undefined, () => undefined);
		return result;
	};
}

export function createCodexAccountSwitcher(ctx: ToolContext, enqueue = createAccountManagerUpdateQueue()) {
	type Selection = { fingerprint?: string; signal: AbortSignal };
	async function apply(index: number, selection: Selection | undefined, isCurrent: () => boolean) {
		// An in-flight bootstrap can finish with the old selection (and may
		// itself write repairs). Let it settle before taking the storage lease.
		selection?.signal.throwIfAborted();
		if (!isCurrent()) return { kind: "changed" as const };
		for (let load = ctx.accountManagerPromiseRef.current; load && !ctx.cachedAccountManagerRef.current;
			load = ctx.accountManagerPromiseRef.current) {
			await load.catch(() => undefined);
			if (ctx.accountManagerPromiseRef.current === load) break;
		}
		if (ctx.cachedAccountManagerRef.current || ctx.accountManagerPromiseRef.current) {
			return publish(index, selection, isCurrent);
		}
		// Cold cache: hold the shared load slot so a bootstrap starting now
		// waits for this switch's manager instead of loading the old selection.
		let settle!: (manager: AccountManager) => void;
		let fail!: (error: Error) => void;
		const reserved = new Promise<AccountManager>((resolve, reject) => { settle = resolve; fail = reject; });
		void reserved.catch(() => undefined);
		ctx.accountManagerPromiseRef.current = reserved;
		let installed: AccountManager | undefined;
		try {
			const result = await publish(index, selection, isCurrent);
			if (result.kind === "ok" || result.kind === "saved-disabled") installed = ctx.cachedAccountManagerRef.current ?? undefined;
			return result;
		} finally {
			if (installed) {
				settle(installed);
			} else {
				// Free the slot rather than fill it: only a bootstrap's own load
				// carries the host credential fallback. A load that raced onto the
				// reservation fails once and the next request loads normally.
				if (ctx.accountManagerPromiseRef.current === reserved) ctx.accountManagerPromiseRef.current = null;
				fail(new Error("An account switch did not complete; retry the request."));
			}
		}
	}
	async function publish(index: number, selection: Selection | undefined, isCurrent: () => boolean) {
		const outcome = await withAccountStorageTransaction<SwitchOutcome>(async (current, persist) => {
			selection?.signal.throwIfAborted();
			if (!isCurrent()) return { kind: "changed" };
			const targetIndex = index - 1;
			const account = current?.accounts[targetIndex];
			if (!current || !Number.isSafeInteger(targetIndex) || !account) {
				return { kind: "invalid", accountCount: current?.accounts.length ?? 0 };
			}
			if (selection?.fingerprint !== undefined && selection.fingerprint !== createUsageAccountFingerprint(account)) {
				return { kind: "changed" };
			}
			const incumbent = ctx.cachedAccountManagerRef.current;
			const acknowledgeDisables = incumbent?.stagePendingDisables(current.accounts);
			if (account.enabled === false) return { kind: "disabled" };

			account.lastUsed = Date.now();
			account.lastSwitchReason = "rotation";
			current.activeIndex = targetIndex;
			current.activeIndexByFamily ??= {};
			for (const family of MODEL_FAMILIES) current.activeIndexByFamily[family] = targetIndex;

			const label = ctx.formatCommandAccountLabel(account, targetIndex, {
				maskEmail: ctx.resolveMaskEmail(),
				peerAccounts: current.accounts,
			});
			try {
				await persist(current);
				acknowledgeDisables?.();
			} catch (error) {
				rethrowIfRetryable(error);
				logWarn("Failed to save account switch", { error: String(error) });
				return { kind: "save-failed", label };
			}
			// Still under the storage lease: retire the old manager before a
			// queued save can write its selection over the committed switch.
			// Retired saves keep safety evidence without restoring the old selection.
			if (!isCurrent()) return { kind: "changed" };
			const retiredManager = ctx.cachedAccountManagerRef.current;
			retiredManager?.disposeShutdownHandler();
			return { kind: "ok", label, retiredManager };
		});
		if (outcome.kind !== "ok") return outcome;
		const { retiredManager } = outcome;

		try {
			await clearTuiQuotaSnapshot();
		} catch (error) {
			logWarn("Failed to clear TUI quota cache after account switch", { error: String(error) });
		}
		const previousLoad = ctx.accountManagerPromiseRef.current;
		const ownsCache = () => isCurrent() && ctx.cachedAccountManagerRef.current === retiredManager &&
			ctx.accountManagerPromiseRef.current === previousLoad;
		let reloadedManager: AccountManager;
		let selectedDisabled = false;
		try {
			// Flush after releasing the lease but before taking the snapshot
			// the new manager will serve. Pre-existing disables were committed
			// with the selection, so a transient flush failure cannot lose them.
			try {
				await retiredManager?.flushPendingSave();
			} catch {
				retiredManager?.saveToDiskDebounced();
				logWarn("Deferred the retired account manager's save after a switch");
			}
			reloadedManager = await AccountManager.loadFromDisk();
			if (!ownsCache()) {
				reloadedManager.disposeShutdownHandler();
				return { kind: "changed" as const };
			}
			if (selection) {
				const active = reloadedManager.getCurrentAccount();
				if (active?.index !== index - 1) {
					reloadedManager.disposeShutdownHandler();
					throw new Error("The selection was saved, but the active account could not be confirmed.");
				}
				selectedDisabled = active.enabled === false;
			}
		} catch (error) {
			// The disk switch is durable. Let the next request retry loading
			// it rather than reusing the retired manager or its promise.
			if (ownsCache()) {
				ctx.cachedAccountManagerRef.current = null;
				ctx.accountManagerPromiseRef.current = null;
			}
			throw error;
		}
		ctx.cachedAccountManagerRef.current = reloadedManager;
		ctx.accountManagerPromiseRef.current = Promise.resolve(reloadedManager);
		return selectedDisabled ? { kind: "saved-disabled" as const } : { kind: "ok" as const, label: outcome.label };
	}
	return (index: number, selection?: Selection) => {
		const pool = captureStorageScope();
		const generation = ctx.accountCacheGeneration;
		return enqueue(() => pool.run(() => apply(index, selection, () => pool.isCurrent() && generation === ctx.accountCacheGeneration)));
	};
}

export function createCodexSwitchTool(ctx: ToolContext, switchAccount: ReturnType<typeof createCodexAccountSwitcher>): ToolDefinition {
	const {
		resolveUiRuntime,
		promptAccountIndexSelection,
		supportsInteractiveMenus,
		getStatusMarker,
	} = ctx;
	const definition = tool({
		description:
			"Switch active Codex account by index (1-based) or interactive picker when index is omitted.",
		args: {
			index: tool.schema
				.number()
				.optional()
				.describe(
					"Account number to switch to (1-based, e.g., 1 for first account)",
				),
		},
		async execute({ index }: { index?: number } = {}) {
			const ui = resolveUiRuntime();
			// This read is only used to render the "no accounts" / interactive
			// picker UX. It is intentionally NOT the snapshot that gets mutated
			// and saved below -- the mutate+save happens inside
			// withAccountStorageTransaction against a freshly re-read snapshot so
			// a concurrent save (e.g. a rotation persisting rate-limit state)
			// between this read and the eventual save can't be clobbered.
			const initialStorage = await loadAccounts();
			if (!initialStorage || initialStorage.accounts.length === 0) {
				if (ui.v2Enabled) {
					return [
						...formatUiHeader(ui, "Switch account"),
						"",
						formatUiItem(ui, "No accounts configured.", "warning"),
						formatUiItem(ui, "Run: opencode auth login", "accent"),
					].join("\n");
				}
				return "No Codex accounts configured. Run: opencode auth login";
			}

			let resolvedIndex = index;
			if (resolvedIndex === undefined) {
				const selectedIndex = await promptAccountIndexSelection(
					ui,
					initialStorage,
					"Switch account",
				);
				if (selectedIndex === null) {
					if (supportsInteractiveMenus()) {
						if (ui.v2Enabled) {
							return [
								...formatUiHeader(ui, "Switch account"),
								"",
								formatUiItem(ui, "No account selected.", "warning"),
								formatUiItem(
									ui,
									"Run again and pick an account, or pass codex-switch index=2.",
									"muted",
								),
							].join("\n");
						}
						return "No account selected.";
					}
					if (ui.v2Enabled) {
						return [
							...formatUiHeader(ui, "Switch account"),
							"",
							formatUiItem(ui, "Missing account number.", "warning"),
							formatUiItem(ui, "Use: codex-switch index=2", "accent"),
						].join("\n");
					}
					return "Missing account number. Use: codex-switch index=2";
				}
				resolvedIndex = selectedIndex + 1;
			}

			const outcome = await switchAccount(resolvedIndex);

			if (outcome.kind === "invalid") {
				if (ui.v2Enabled) {
					return [
						...formatUiHeader(ui, "Switch account"),
						"",
						formatUiItem(
							ui,
							`Invalid account number: ${resolvedIndex}`,
							"danger",
						),
						formatUiKeyValue(
							ui,
							"Valid range",
							`1-${outcome.accountCount}`,
							"muted",
						),
					].join("\n");
				}
				return `Invalid account number: ${resolvedIndex}\n\nValid range: 1-${outcome.accountCount}`;
			}

			if (outcome.kind === "save-failed") {
				// The transaction only mutated its in-memory snapshot; the
				// persist() call that would have made it durable threw, so
				// nothing on disk actually changed. Wording must not imply the
				// switch happened -- it didn't.
				if (ui.v2Enabled) {
					return [
						...formatUiHeader(ui, "Switch account"),
						"",
						formatUiItem(
							ui,
							`Failed to switch to ${outcome.label}: account storage could not be updated.`,
							"danger",
						),
					].join("\n");
				}
				return `Failed to switch to ${outcome.label}: account storage could not be updated.`;
			}

			if (outcome.kind === "disabled") return `Account ${resolvedIndex} is disabled.`;
			if (outcome.kind !== "ok") return "Account selection changed.";

			if (ui.v2Enabled) {
				return [
					...formatUiHeader(ui, "Switch account"),
					"",
					formatUiItem(
						ui,
						`${getStatusMarker(ui, "ok")} Switched to ${outcome.label}`,
						"success",
					),
				].join("\n");
			}
			return `Switched to account: ${outcome.label}`;
		},
	});
	return withToolErrorEnvelope("codex-switch", definition);
}
