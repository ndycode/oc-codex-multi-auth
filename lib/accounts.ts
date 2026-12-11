/**
 * AccountManager — slim orchestrator that composes four domain services:
 *
 *  - {@link AccountState}       — in-memory account registry + per-family indices
 *  - {@link AccountPersistence} — debounced disk saves, shutdown-flush lifecycle
 *  - {@link AccountRotation}    — selection, rate-limit and cooldown management
 *  - {@link AccountRecovery}    — auth-failure tracking, Codex CLI hydration,
 *                                  merge-safe removal
 *
 * This module preserves the public API that existed before the RC-7 split so
 * that `new AccountManager(...)` and every instance method keeps working for
 * external callers (`index.ts`, `lib/tools/*`, `lib/parallel-probe.ts`, etc.).
 */

import type { Auth } from "@opencode-ai/sdk";
import { loadAccounts, type AccountStorageV3, type CooldownReason } from "./storage.js";
import { withPinnedStorageScope } from "./storage/state.js";
import type { HybridSelectionOptions } from "./rotation.js";
import type { RotationStrategy } from "./config.js";
import type { CustomSelectionRequest } from "./custom-rotation/selection.js";
import type { OAuthAuthDetails } from "./types.js";
import type { ModelFamily } from "./prompts/codex.js";
import {
	AccountPersistence,
} from "./accounts/persistence.js";
import { AccountRecovery } from "./accounts/recovery.js";
import { AccountRotation } from "./accounts/rotation.js";
import {
	AccountState,
	type AccountSelectionExplainability,
	type ManagedAccount,
} from "./accounts/state.js";
import { formatWaitTime, type RateLimitReason } from "./accounts/rate-limits.js";
import { nowMs } from "./utils.js";
import { logWarn } from "./logger.js";
import { formatSeatSuffix, resolveDisplayEmail } from "./account-display.js";

export type { AccountSelectionExplainability, ManagedAccount } from "./accounts/state.js";

export {
	extractAccountId,
	extractAccountEmail,
	getAccountIdCandidates,
	selectBestAccountCandidate,
	shouldUpdateAccountIdFromToken,
	resolveRequestAccountId,
	sanitizeEmail,
	type AccountIdCandidate,
} from "./auth/token-utils.js";

export {
	parseRateLimitReason,
	getQuotaKey,
	clampNonNegativeInt,
	clearExpiredRateLimits,
	isRateLimitedForQuotaKey,
	isRateLimitedForFamily,
	formatWaitTime,
	type QuotaKey,
	type BaseQuotaKey,
	type RateLimitReason,
	type RateLimitState,
	type RateLimitedEntity,
} from "./accounts/rate-limits.js";

export {
	lookupCodexCliTokensByEmail,
	type CodexCliTokenCacheEntry,
} from "./accounts/recovery.js";

export class AccountManager {
	private readonly state: AccountState;
	private readonly persistence: AccountPersistence;
	private readonly rotation: AccountRotation;
	private readonly recovery: AccountRecovery;

	/**
	 * Alias to `state.authFailuresByRefreshToken`. Preserved as a property on
	 * the orchestrator so that pre-split tests and diagnostics that reach in
	 * via `Reflect.get(manager, "authFailuresByRefreshToken")` continue to see
	 * the live map without edits. Internal use only.
	 */
	private get authFailuresByRefreshToken(): Map<string, number> {
		return this.state.authFailuresByRefreshToken;
	}

	constructor(authFallback?: OAuthAuthDetails, stored?: AccountStorageV3 | null) {
		this.state = new AccountState();
		this.persistence = new AccountPersistence(this.state);
		this.rotation = new AccountRotation(this.state);
		this.recovery = new AccountRecovery(this.state, this.persistence);
		this.state.initializeFromStorage(authFallback, stored);
	}

	static loadFromDisk(authFallback?: OAuthAuthDetails): Promise<AccountManager> {
		return withPinnedStorageScope(() => AccountManager.loadPinned(authFallback));
	}

	private static async loadPinned(authFallback?: OAuthAuthDetails): Promise<AccountManager> {
		const stored = await loadAccounts();
		const manager = new AccountManager(authFallback, stored);
		await manager.recovery.hydrateFromCodexCli();
		// `initializeFromStorage` repairs accounts an earlier build wrongly
		// disabled for missing scopes, but only in memory. Flush it once so the
		// TUI, the CLI, and any other direct storage reader stop reporting the
		// stale disabled state and re-auth note (issue #213). A failed write is
		// not fatal: the in-memory repair still holds for this process, and the
		// next load repeats it.
		if (manager.state.consumeScopeRepairs()) {
			try {
				await manager.persistence.saveToDisk(true);
			} catch (error) {
				logWarn(
					`Failed to persist OAuth scope repair: ${
						(error as Error)?.message ?? String(error)
					}`,
				);
			}
		}
		return manager;
	}

	// ----- state delegations -----

	hasRefreshToken(refreshToken: string): boolean {
		return this.state.hasRefreshToken(refreshToken);
	}

	getAccountCount(): number {
		return this.state.getAccountCount();
	}

	getActiveIndex(): number {
		return this.state.getActiveIndexForFamily("codex");
	}

	getActiveIndexForFamily(family: ModelFamily): number {
		return this.state.getActiveIndexForFamily(family);
	}

	getAccountsSnapshot(): ManagedAccount[] {
		return this.state.getAccountsSnapshot();
	}

	/** Live read-only view for selection-only callers; do not mutate. */
	getAccountsReadonly(): readonly ManagedAccount[] {
		return this.state.getAccountsReadonly();
	}

	/** The live account at this index, for a caller that chose it from the selection explainability. */
	getAccountAt(index: number): ManagedAccount | null {
		return this.state.accounts[index] ?? null;
	}

	getSelectionExplainability(
		family: ModelFamily,
		model?: string | null,
		now = nowMs(),
	): AccountSelectionExplainability[] {
		return this.state.getSelectionExplainability(family, model, now);
	}

	setActiveIndex(index: number): ManagedAccount | null {
		return this.state.setActiveIndex(index);
	}

	getCurrentAccount(): ManagedAccount | null {
		return this.state.getCurrentAccountForFamily("codex");
	}

	getCurrentAccountForFamily(family: ModelFamily): ManagedAccount | null {
		return this.state.getCurrentAccountForFamily(family);
	}

	shouldShowAccountToast(accountIndex: number, debounceMs = 30000): boolean {
		return this.state.shouldShowAccountToast(accountIndex, debounceMs);
	}

	markToastShown(accountIndex: number): void {
		this.state.markToastShown(accountIndex);
	}

	updateFromAuth(account: ManagedAccount, auth: OAuthAuthDetails): void {
		this.state.updateFromAuth(account, auth);
	}

	toAuthDetails(account: ManagedAccount): Auth {
		return this.state.toAuthDetails(account);
	}

	markSwitched(
		account: ManagedAccount,
		reason: "rate-limit" | "initial" | "rotation",
		family: ModelFamily,
	): void {
		this.state.markSwitched(account, reason, family);
	}

	removeAccount(account: ManagedAccount): boolean {
		return this.state.removeAccount(account);
	}

	removeAccountByIndex(index: number): boolean {
		return this.state.removeAccountByIndex(index);
	}

	disableAccountsWithSameRefreshToken(account: ManagedAccount): number {
		return this.recovery.disableAccountsWithSameRefreshToken(account);
	}

	disableAccountsByWorkspaceIdentity(account: ManagedAccount): number {
		return this.recovery.disableAccountsByWorkspaceIdentity(account);
	}

	setAccountEnabled(index: number, enabled: boolean): ManagedAccount | null {
		return this.state.setAccountEnabled(index, enabled);
	}

	isAccountCoolingDown(account: ManagedAccount): boolean {
		return this.state.isAccountCoolingDown(account);
	}

	clearAccountCooldown(account: ManagedAccount): void {
		this.state.clearAccountCooldown(account);
	}

	// ----- rotation delegations -----

	getCustomCandidates(request: CustomSelectionRequest): readonly ManagedAccount[] {
		return this.rotation.getCustomCandidates(request);
	}

	acceptCustomCandidate(account: ManagedAccount, request: CustomSelectionRequest): ManagedAccount | null {
		return this.rotation.acceptCustomCandidate(account, request);
	}

	getCurrentOrNext(): ManagedAccount | null {
		return this.rotation.getCurrentOrNextForFamily("codex");
	}

	getCurrentOrNextForFamily(
		family: ModelFamily,
		model?: string | null,
	): ManagedAccount | null {
		return this.rotation.getCurrentOrNextForFamily(family, model);
	}

	getNextForFamily(family: ModelFamily, model?: string | null): ManagedAccount | null {
		return this.rotation.getNextForFamily(family, model);
	}

	getCurrentOrNextForFamilyHybrid(
		family: ModelFamily,
		model?: string | null,
		options?: HybridSelectionOptions,
	): ManagedAccount | null {
		return this.rotation.getCurrentOrNextForFamilyHybrid(family, model, options);
	}

	getCurrentOrNextForFamilySticky(
		family: ModelFamily,
		model?: string | null,
	): ManagedAccount | null {
		return this.rotation.getCurrentOrNextForFamilySticky(family, model);
	}

	/**
	 * Strategy-aware account selection (issue #183). Routes to the configured
	 * load-balancing algorithm. `hybrid` is the historical default and is
	 * behavior-identical to calling {@link getCurrentOrNextForFamilyHybrid}
	 * directly, so existing callers/tests are unaffected.
	 */
	getAccountForStrategy(
		strategy: RotationStrategy,
		family: ModelFamily,
		model?: string | null,
		options?: HybridSelectionOptions,
		preferredAccountIds?: readonly string[],
		poolMode: "preferred" | "strict" = "preferred",
		excludedIndices?: ReadonlySet<number>,
	): ManagedAccount | null {
		switch (strategy) {
			case "custom": {
				const request = { family, model, preferredAccountIds, poolMode, excludedIndices };
				const candidate = this.rotation.getCustomCandidates(request)[0];
				return candidate ? this.rotation.acceptCustomCandidate(candidate, request) : null;
			}
			case "sticky":
				return this.rotation.getCurrentOrNextForFamilySticky(
					family,
					model,
					preferredAccountIds,
					poolMode === "strict",
					excludedIndices,
				);
			case "round-robin":
				return this.rotation.getCurrentOrNextForFamily(
					family,
					model,
					preferredAccountIds,
					poolMode === "strict",
					excludedIndices,
				);
			default:
				return this.rotation.getCurrentOrNextForFamilyHybrid(
					family,
					model,
					options,
					preferredAccountIds,
					poolMode === "strict",
					excludedIndices,
				);
		}
	}

	recordSuccess(
		account: ManagedAccount,
		family: ModelFamily,
		model?: string | null,
	): void {
		this.rotation.recordSuccess(account, family, model);
	}

	recordRateLimit(
		account: ManagedAccount,
		family: ModelFamily,
		model?: string | null,
	): void {
		this.rotation.recordRateLimit(account, family, model);
	}

	recordFailure(
		account: ManagedAccount,
		family: ModelFamily,
		model?: string | null,
	): void {
		this.rotation.recordFailure(account, family, model);
	}

	consumeToken(
		account: ManagedAccount,
		family: ModelFamily,
		model?: string | null,
	): boolean {
		return this.rotation.consumeToken(account, family, model);
	}

	refundToken(
		account: ManagedAccount,
		family: ModelFamily,
		model?: string | null,
	): boolean {
		return this.rotation.refundToken(account, family, model);
	}

	markRateLimited(
		account: ManagedAccount,
		retryAfterMs: number,
		family: ModelFamily,
		model?: string | null,
	): void {
		this.rotation.markRateLimited(account, retryAfterMs, family, model);
	}

	markRateLimitedWithReason(
		account: ManagedAccount,
		retryAfterMs: number,
		family: ModelFamily,
		reason: RateLimitReason,
		model?: string | null,
	): void {
		this.rotation.markRateLimitedWithReason(account, retryAfterMs, family, reason, model);
	}

	/**
	 * Block an account until a fully-spent quota window resets. See
	 * {@link AccountRotation.markQuotaExhausted}.
	 *
	 * @returns true when a new (or longer) block was written.
	 */
	markQuotaExhausted(
		account: ManagedAccount,
		resetAtMs: number,
		family: ModelFamily,
		model?: string | null,
	): boolean {
		return this.rotation.markQuotaExhausted(account, resetAtMs, family, model);
	}

	markAccountCoolingDown(
		account: ManagedAccount,
		cooldownMs: number,
		reason: CooldownReason,
	): void {
		this.rotation.markAccountCoolingDown(account, cooldownMs, reason);
	}

	markAccountsWithRefreshTokenCoolingDown(
		refreshToken: string,
		cooldownMs: number,
		reason: CooldownReason,
	): number {
		return this.rotation.markAccountsWithRefreshTokenCoolingDown(
			refreshToken,
			cooldownMs,
			reason,
		);
	}

	getMinWaitTime(): number {
		return this.rotation.getMinWaitTimeForFamily("codex");
	}

	getMinWaitTimeForFamily(
		family: ModelFamily,
		model?: string | null,
		accountIds?: readonly string[],
		excludedIndices?: ReadonlySet<number>,
	): number {
		return this.rotation.getMinWaitTimeForFamily(family, model, accountIds, excludedIndices);
	}

	// ----- persistence delegations -----

	async saveToDisk(): Promise<void> {
		await this.persistence.saveToDisk();
	}

	saveToDiskDebounced(delayMs = 500): void {
		this.persistence.saveToDiskDebounced(delayMs);
	}

	async flushPendingSave(): Promise<void> {
		await this.persistence.flushPendingSave();
	}

	static applyManualEnable(record: AccountStorageV3["accounts"][number], clearedAuthFailureCooldown = true): void {
		AccountPersistence.applyManualEnable(record, clearedAuthFailureCooldown);
	}

	stagePendingDisables(accounts: readonly AccountStorageV3["accounts"][number][]): () => void {
		return this.persistence.stagePendingDisables(accounts);
	}

	disposeShutdownHandler(externalReload = false, clearedSnapshots?: Readonly<AccountStorageV3["accounts"]>): void {
		this.persistence.disposeShutdownHandler(externalReload, clearedSnapshots);
	}

	// ----- recovery delegations -----

	async incrementAuthFailures(account: ManagedAccount): Promise<number> {
		return this.recovery.incrementAuthFailures(account);
	}

	getAuthFailures(account: ManagedAccount): number {
		return this.recovery.getAuthFailures(account);
	}

	clearAuthFailures(account: ManagedAccount): void {
		this.recovery.clearAuthFailures(account);
	}

	removeAccountsWithSameRefreshToken(account: ManagedAccount): number {
		return this.recovery.removeAccountsWithSameRefreshToken(account);
	}

	removeAccountsByWorkspaceIdentity(account: ManagedAccount): number {
		return this.recovery.removeAccountsByWorkspaceIdentity(account);
	}
}

export function formatAccountLabel(
	account:
		| { email?: string; accountId?: string; accountUserId?: string; accountLabel?: string }
		| undefined,
	index: number,
	options: {
		maskEmail?: boolean;
		peerAccounts?: readonly ({ accountUserId?: string } | undefined)[];
	} = {},
): string {
	const accountLabel = account?.accountLabel?.trim();
	const email = resolveDisplayEmail(account?.email, options.maskEmail ?? false);
	const accountId = account?.accountId?.trim();
	const idSuffix = accountId
		? accountId.length > 6
			? accountId.slice(-6)
			: accountId
		: null;
	// `accountId` names the workspace, which every member of a Business
	// workspace shares. Without the seat, four distinct members printed one
	// identical `id:` string (see `formatSeatSuffix`).
	const seatSuffix = formatSeatSuffix(
		account?.accountUserId,
		options.peerAccounts?.map((peer) => peer?.accountUserId),
	);

	const details: string[] = [];
	if (accountLabel) details.push(accountLabel);
	if (email) details.push(email);
	if (idSuffix) {
		// The id has always rendered bare when it is the only thing known about
		// an account. Once a seat sits beside it, an unprefixed pair of suffixes
		// would not say which is which, so the prefix goes back on.
		const idIsOnlyDetail = !accountLabel && !email && !seatSuffix;
		details.push(idIsOnlyDetail ? idSuffix : `id:${idSuffix}`);
	}
	if (seatSuffix) details.push(`seat:${seatSuffix}`);

	if (details.length === 0) return `Account ${index + 1}`;
	return `Account ${index + 1} (${details.join(", ")})`;
}

export function formatCooldown(
	account: { coolingDownUntil?: number; cooldownReason?: string },
	now = nowMs(),
): string | null {
	if (typeof account.coolingDownUntil !== "number") return null;
	const remaining = account.coolingDownUntil - now;
	if (remaining <= 0) return null;
	const reason = account.cooldownReason ? ` (${account.cooldownReason})` : "";
	return `${formatWaitTime(remaining)}${reason}`;
}
