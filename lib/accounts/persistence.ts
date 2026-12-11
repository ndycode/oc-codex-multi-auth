/**
 * Persistence surface for {@link AccountManager}: debounced disk saves,
 * pending-save coalescing, and shutdown-flush registration.
 *
 * All on-disk format concerns live in `lib/storage.ts`. This module owns the
 * *lifecycle* (when to save, how to flush before exit, how to dispose the
 * shutdown hook) rather than the serialization shape itself.
 */

import { createLogger } from "../logger.js";
import { MODEL_FAMILIES, type ModelFamily } from "../prompts/codex.js";
import { registerCleanup, unregisterCleanup } from "../shutdown.js";
import {
	withAccountStorageTransaction,
	type AccountMetadataV3,
	type AccountStorageV3,
} from "../storage.js";
import { getWorkspaceIdentityKey } from "../storage/identity.js";
import { captureStorageScope, getStoragePath } from "../storage/state.js";
import { nowMs } from "../utils.js";
import { clampNonNegativeInt } from "./rate-limits.js";
import { appendAutoDisableNote, getEnforceableMissingOAuthScopesAcross, hasMissingScopeReauthNote, type AccountState, type ManagedAccount } from "./state.js";

const log = createLogger("accounts");

/**
 * Upper bound the shutdown handler will wait for `flushPendingSave` so that a
 * jammed save cannot stall SIGINT/SIGTERM indefinitely.
 */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000;

type PendingDisable = {
	refreshToken: string;
	marker: Parameters<typeof appendAutoDisableNote>[1];
};

function applyPendingDisable(record: Pick<AccountMetadataV3, "enabled" | "accountNote">, disable: PendingDisable): void {
	record.enabled = false;
	record.accountNote = appendAutoDisableNote(record.accountNote, disable.marker);
}

export class AccountPersistence {
	// A local write is deliberately ignored by the file watcher (and keychains
	// have no watcher). Deliver durable disables to already-loaded snapshots,
	// including one still hydrating before publication, without retaining them.
	private static readonly live = new Set<WeakRef<AccountPersistence>>();
	// Every manager, retired ones included: a retired manager's queued save
	// still carries its pending disables.
	private static readonly all = new Set<WeakRef<AccountPersistence>>();
	private readonly self = new WeakRef(this);
	private readonly pool = captureStorageScope();
	private saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingSave: Promise<void> | null = null;
	private shutdownHandler: (() => Promise<void>) | null = null;
	/**
	 * Set by {@link disposeShutdownHandler}. From that point this manager has
	 * been replaced, so its account list is no longer authoritative and every
	 * further write degrades to {@link mergeVolatileState}.
	 */
	private disposed = false;
	// Identity -> the refresh token that was failing when this manager disabled
	// the account. Comparing it to the on-disk token at merge time keeps the
	// disable from overriding a re-login: a rotated credential means another
	// process already repaired the slot, so its enabled state wins.
	private readonly pendingDisabledAccounts = new Map<string, PendingDisable>();
	private externalReloadSnapshot?: Map<string, Pick<AccountMetadataV3,
		"rateLimitResetTimes" | "coolingDownUntil" | "quotaExhaustedUntil" | "quotaExhaustedStampAt">>;

	constructor(private readonly state: AccountState) {
		for (const refs of [AccountPersistence.live, AccountPersistence.all]) {
			for (const ref of refs) if (!ref.deref()) refs.delete(ref);
			refs.add(this.self);
		}
	}

	/**
	 * A manual enable outranks an automatic disable this process queued but has
	 * not saved yet, and live managers adopt it like a delivered disable. Call it
	 * under the storage lease, after the enable persists, so no later save of
	 * this pool can re-apply the disable.
	 */
	static applyManualEnable(record: AccountMetadataV3, clearedAuthFailureCooldown = true): void {
		const path = getStoragePath();
		const identity = getWorkspaceIdentityKey(record);
		for (const ref of AccountPersistence.all) {
			const peer = ref.deref();
			if (!peer) {
				AccountPersistence.all.delete(ref);
				continue;
			}
			if (peer.pool.path !== path) continue;
			peer.pendingDisabledAccounts.delete(identity);
			if (!AccountPersistence.live.has(peer.self)) continue;
			for (const account of peer.state.accounts) {
				if (getWorkspaceIdentityKey(account) !== identity) continue;
				// Same required-scope rule a fresh load applies to this grant.
				if (getEnforceableMissingOAuthScopesAcross([record.oauthScope, account.oauthScope]).length > 0) continue;
				account.enabled = record.enabled;
				account.accountNote = record.accountNote;
				// Other cooldowns are fresh evidence this enable did not touch.
				if (clearedAuthFailureCooldown && account.cooldownReason === "auth-failure") {
					delete account.coolingDownUntil;
					delete account.cooldownReason;
				}
			}
		}
	}

	private deliverDisables(records: readonly AccountMetadataV3[], pending: ReadonlyMap<string, PendingDisable>): void {
		if (!pending.size) return;
		const committed = new Map<string, PendingDisable>();
		for (const record of records) {
			const key = getWorkspaceIdentityKey(record);
			const disable = pending.get(key);
			if (record.enabled === false && disable?.refreshToken === record.refreshToken) committed.set(key, disable);
		}
		for (const ref of AccountPersistence.live) {
			const peer = ref.deref();
			if (!peer || peer.pool.path !== this.pool.path) continue;
			for (const account of peer.state.accounts) {
				const disable = committed.get(getWorkspaceIdentityKey(account));
				if (disable?.refreshToken === account.refreshToken) applyPendingDisable(account, disable);
			}
		}
	}

	markAccountDisabled(account: ManagedAccount, marker: PendingDisable["marker"]): void {
		this.pendingDisabledAccounts.set(getWorkspaceIdentityKey(account), { refreshToken: account.refreshToken, marker });
	}

	stagePendingDisables(accounts: readonly AccountMetadataV3[]): () => void {
		// The switch transaction can belong to a newly selected pool while the
		// cached manager still belongs to its predecessor.
		if (this.pool.path !== getStoragePath()) return () => {};
		const pending = new Map(this.pendingDisabledAccounts);
		for (const account of accounts) {
			const disable = pending.get(getWorkspaceIdentityKey(account));
			if (disable?.refreshToken === account.refreshToken) applyPendingDisable(account, disable);
		}
		// Acknowledge only after the caller has durably saved this snapshot.
		return () => {
			this.deliverDisables(accounts, pending);
			this.clearSavedDisables(pending);
		};
	}

	async saveToDisk(repairScopes = false): Promise<void> {
		const activeIndexByFamily: Partial<Record<ModelFamily, number>> = {};
		for (const family of MODEL_FAMILIES) {
			const raw = this.state.currentAccountIndexByFamily[family];
			activeIndexByFamily[family] = clampNonNegativeInt(raw, 0);
		}

		const activeIndex = clampNonNegativeInt(activeIndexByFamily.codex, 0);

		const storage: AccountStorageV3 = {
			version: 3,
			accounts: this.state.accounts.map((account) => ({
				accountId: account.accountId,
				accountUserId: account.accountUserId,
				organizationId: account.organizationId,
				accountIdSource: account.accountIdSource,
				accountLabel: account.accountLabel,
				planType: account.planType,
				accountTags: account.accountTags,
				accountNote: account.accountNote,
				email: account.email,
				refreshToken: account.refreshToken,
				accessToken: account.access,
				expiresAt: account.expires,
				oauthScope: account.oauthScope,
				tokenRotatedAt: account.tokenRotatedAt,
				enabled: account.enabled === false ? false : undefined,
				addedAt: account.addedAt,
				lastUsed: account.lastUsed,
				lastSwitchReason: account.lastSwitchReason,
				// Copied, not referenced: adoptLongerDiskRateLimits merges the
				// on-disk blocks into this payload, and it must not reach back
				// through a shared reference into live rotation state.
				rateLimitResetTimes:
					Object.keys(account.rateLimitResetTimes).length > 0
						? { ...account.rateLimitResetTimes }
						: undefined,
				quotaExhaustedUntil: account.quotaExhaustedUntil,
				quotaExhaustedStampAt: account.quotaExhaustedStampAt,
				quotaExhaustedClearedAt: account.quotaExhaustedClearedAt,
				coolingDownUntil: account.coolingDownUntil,
				cooldownReason: account.cooldownReason,
			})),
			activeIndex,
			activeIndexByFamily,
		};

		// Read-modify-write under the storage lock. A plain saveAccounts()
		// would blind-overwrite the file from this process's snapshot: fine
		// for the documented lost-write set (rotation/health/rate-limit
		// state), fatal for credentials — refresh tokens are single-use, so
		// clobbering another process's freshly-rotated token kills the
		// account permanently. Adopt any newer on-disk credentials before
		// persisting. Membership comes from disk: another process may have
		// added an account before this manager's file watcher reloads it, or
		// explicitly removed one that this manager still holds in memory.
		await this.pool.run(() => withAccountStorageTransaction(async (current, persist) => {
			const pendingDisables = new Map(this.pendingDisabledAccounts);
			if (this.disposed) {
				// Disposal landed while this save was already in flight — after
				// the timer had fired, so cancelling the timer could not stop it.
				// Its account list belongs to a manager that has been replaced,
				// so persisting it wholesale would delete whatever the successor
				// has since loaded or added. Degrade to the volatile merge, which
				// keeps safety state without touching membership or selection.
				if (!current) return;
				const merged = this.mergeVolatileState(current, pendingDisables);
				await persist(merged);
				this.deliverDisables(merged.accounts, pendingDisables);
				this.clearSavedDisables(pendingDisables);
				return;
			}
			if (current) {
				// Before adoptNewerDiskCredentials: for records without workspace
				// ids the refresh token participates in the identity key, and
				// adopting a rotated token would change which disk record this
				// account matches.
				this.applyDiskQuotaClearTombstones(storage, current);
				this.adoptLongerDiskRateLimits(storage, current);
				this.adoptNewerDiskCredentials(storage, current);
				const mineByIdentity = new Map(
					storage.accounts.map((account) => [getWorkspaceIdentityKey(account), account]),
				);
				const membershipChanged =
					current.accounts.length !== storage.accounts.length ||
					current.accounts.some((account, index) => {
						const mine = storage.accounts[index];
						return !mine || getWorkspaceIdentityKey(account) !== getWorkspaceIdentityKey(mine);
					});
				storage.accounts = current.accounts.map((account) => {
					const mine = mineByIdentity.get(getWorkspaceIdentityKey(account));
					if (!mine) return account;
					// Take persisted enabled state from disk unless this manager just
					// disabled the account — and then only while the disk record still
					// carries the credential that failed. A rotated token means a
					// re-login already repaired the slot, and a stale snapshot must
					// not put it back out of rotation.
					const disable = pendingDisables.get(getWorkspaceIdentityKey(account));
					if (disable?.refreshToken === account.refreshToken) {
						const disabled = { ...mine, accountNote: account.accountNote };
						applyPendingDisable(disabled, disable);
						return disabled;
					}
					if (repairScopes && account.enabled === false &&
						hasMissingScopeReauthNote(account.accountNote) && mine.enabled !== false) {
						return { ...mine, enabled: true, accountNote: mine.accountNote };
					}
					return { ...mine, enabled: account.enabled, accountNote: account.accountNote };
				});
				// Membership comes from disk, but accounts this manager added in
				// memory are additions, not removals-in-waiting: append whichever
				// the on-disk store still lacks or the save drops them again.
				const addedKeys = this.state.peekAddedAccountIdentities();
				if (addedKeys.size > 0) {
					const mergedKeys = new Set(
						storage.accounts.map((account) => getWorkspaceIdentityKey(account)),
					);
					for (const [identityKey, mine] of mineByIdentity) {
						if (!addedKeys.has(identityKey) || mergedKeys.has(identityKey)) {
							continue;
						}
						storage.accounts.push(mine);
						mergedKeys.add(identityKey);
					}
				}
				if (membershipChanged) {
					storage.activeIndex = current.activeIndex;
					storage.activeIndexByFamily = current.activeIndexByFamily;
				}
			}
			await persist(storage);
			this.deliverDisables(storage.accounts, pendingDisables);
			this.clearSavedDisables(pendingDisables);
			this.state.consumeAddedAccountIdentities();
		}));
	}

	private clearSavedDisables(saved: ReadonlyMap<string, PendingDisable>): void {
		for (const [identity, disable] of saved) {
			if (this.pendingDisabledAccounts.get(identity) === disable) this.pendingDisabledAccounts.delete(identity);
		}
	}

	/**
	 * Persist only the volatile rotation state this manager holds: rate-limit
	 * blocks, cooldowns, and last-used stamps, each resolved to whichever side
	 * runs longer or later, plus pending disables for still-matching credentials.
	 *
	 * Account membership, credentials, and the active-index routing are taken
	 * from `disk` untouched. That is what makes the write safe for a manager
	 * that has already been replaced: a 429 recorded on it still reaches disk,
	 * and it cannot delete an account its successor loaded or added.
	 *
	 * Live in-memory state is left alone for the same reason
	 * {@link adoptLongerDiskRateLimits} leaves it alone: a missing block is
	 * self-correcting from the next response's quota headers.
	 */
	private mergeVolatileState(disk: AccountStorageV3, pendingDisables: ReadonlyMap<string, PendingDisable>): AccountStorageV3 {
		const now = nowMs();
		const mineByIdentity = new Map<string, AccountState["accounts"][number]>();
		for (const account of this.state.accounts) {
			mineByIdentity.set(getWorkspaceIdentityKey(account), account);
		}

		return {
			...disk,
			accounts: disk.accounts.map((record) => {
				const identity = getWorkspaceIdentityKey(record);
				const mine = mineByIdentity.get(identity);
				const disable = pendingDisables.get(identity);
				const merged: AccountMetadataV3 = { ...record };
				if (disable?.refreshToken === record.refreshToken) applyPendingDisable(merged, disable);
				if (!mine) return merged;
				const superseded = this.externalReloadSnapshot?.get(identity);

				// Longest-block-wins per quota key, matching adoptLongerDiskRateLimits.
				// Only blocks still in the future are carried, so an entry this
				// manager never pruned cannot resurrect an expired block.
				let resets: Record<string, number | undefined> | undefined;
				for (const [key, mineReset] of Object.entries(mine.rateLimitResetTimes ?? {})) {
					if (superseded && mineReset === superseded.rateLimitResetTimes?.[key]) continue;
					if (typeof mineReset !== "number" || !Number.isFinite(mineReset) || mineReset <= now) {
						continue;
					}
					const theirReset = record.rateLimitResetTimes?.[key];
					if (typeof theirReset === "number" && theirReset >= mineReset) continue;
					resets = { ...(resets ?? record.rateLimitResetTimes ?? {}), [key]: mineReset };
				}
				if (resets) merged.rateLimitResetTimes = resets;

				if (
					(!superseded || mine.coolingDownUntil !== superseded.coolingDownUntil) &&
					typeof mine.coolingDownUntil === "number" &&
					mine.coolingDownUntil > now &&
					mine.coolingDownUntil > (record.coolingDownUntil ?? 0)
				) {
					merged.coolingDownUntil = mine.coolingDownUntil;
					merged.cooldownReason = mine.cooldownReason;
				}

				// Account-wide quota exhaustion is monotonic like the per-family
				// blocks: keep whichever side's stamp runs longer. A doctor-clear
				// tombstone on the disk record outranks a snapshot stamp that was
				// not written after the clear (see applyDiskQuotaClearTombstones);
				// a stamp that IS newer displaces the tombstone.
				const diskClearedAt = record.quotaExhaustedClearedAt;
				const mineStampIsNewerThanClear =
					typeof diskClearedAt !== "number" ||
					(typeof mine.quotaExhaustedStampAt === "number" &&
						mine.quotaExhaustedStampAt > diskClearedAt);
				if (
					(!superseded || mine.quotaExhaustedUntil !== superseded.quotaExhaustedUntil ||
						mine.quotaExhaustedStampAt !== superseded.quotaExhaustedStampAt) &&
					typeof mine.quotaExhaustedUntil === "number" &&
					mine.quotaExhaustedUntil > now &&
					mine.quotaExhaustedUntil > (record.quotaExhaustedUntil ?? 0) &&
					mineStampIsNewerThanClear
				) {
					merged.quotaExhaustedUntil = mine.quotaExhaustedUntil;
					merged.quotaExhaustedStampAt = mine.quotaExhaustedStampAt;
					delete merged.quotaExhaustedClearedAt;
				}

				if (typeof mine.lastUsed === "number" && mine.lastUsed > (record.lastUsed ?? 0)) {
					merged.lastUsed = mine.lastUsed;
					merged.lastSwitchReason = mine.lastSwitchReason ?? record.lastSwitchReason;
				}

				return merged;
			}),
		};
	}

	/**
	 * Keep a `codex-doctor --fix` quota-stamp clear that landed on disk after
	 * this process loaded its snapshot.
	 *
	 * The #218 monotonic merge is one-directional by design: it adopts longer
	 * stamps so a stale process cannot wipe out a fresh week-long block, but
	 * that same direction resurrects a stamp a doctor verification just
	 * cleared — this process still holds the stamp in memory and writes it
	 * back verbatim on its next save. The doctor clear cannot distinguish
	 * "stale snapshot" from "new evidence" through values alone, so it dates
	 * its clear (`quotaExhaustedClearedAt`) and every authoritative stamp
	 * write dates itself (`quotaExhaustedStampAt`). A stamp at least as old
	 * as the clear stays cleared; a newer stamp (real 429/poller evidence
	 * recorded after the clear) wins and is kept.
	 *
	 * Stamps without provenance (`quotaExhaustedStampAt` undefined — written
	 * by pre-upgrade builds or hand-edited files) are treated as predating
	 * the clear, so the tombstone stays effective across mixed-version pools.
	 * The cost of a wrongly-suppressed legacy stamp is one upstream 429 that
	 * immediately re-stamps the account.
	 */
	private applyDiskQuotaClearTombstones(
		outgoing: AccountStorageV3,
		disk: AccountStorageV3,
	): void {
		const diskByIdentity = new Map<string, AccountMetadataV3>();
		for (const record of disk.accounts) {
			diskByIdentity.set(getWorkspaceIdentityKey(record), record);
		}

		for (const mine of outgoing.accounts) {
			if (!mine) continue;
			const theirs = diskByIdentity.get(getWorkspaceIdentityKey(mine));
			const clearedAt = theirs?.quotaExhaustedClearedAt;
			if (
				typeof clearedAt !== "number" ||
				!Number.isFinite(clearedAt) ||
				mine.quotaExhaustedUntil === undefined
			) {
				continue;
			}
			if ((mine.quotaExhaustedStampAt ?? 0) > clearedAt) continue;
			delete mine.quotaExhaustedUntil;
			delete mine.quotaExhaustedStampAt;
			mine.quotaExhaustedClearedAt = clearedAt;
		}
	}

	/**
	 * Merges still-active rate-limit blocks from `disk` into `outgoing`, keeping
	 * whichever block runs longer per quota key.
	 *
	 * Rate-limit state is otherwise last-writer-wins, which is fine for a 5h
	 * window that both processes rediscover within minutes. It is not fine for a
	 * quota block: a second opencode process holding a stale snapshot would save
	 * over the weekly block another process had just recorded, and the exhausted
	 * account would be back in rotation after the next reload (issue #218).
	 *
	 * Only blocks still in the future are adopted, so an expired entry another
	 * process has not pruned yet cannot be resurrected, and a block this process
	 * deliberately cleared stays cleared once it has elapsed. `codex-doctor --fix`
	 * is unaffected: it persists through its own storage transaction rather than
	 * this method.
	 *
	 * Live in-memory state is intentionally left alone — unlike a consumed
	 * refresh token, a missing block is self-correcting, since the very next
	 * response re-applies it from the quota headers.
	 */
	private adoptLongerDiskRateLimits(
		outgoing: AccountStorageV3,
		disk: AccountStorageV3,
	): void {
		const now = nowMs();
		const diskByIdentity = new Map<string, AccountMetadataV3>();
		for (const record of disk.accounts) {
			diskByIdentity.set(getWorkspaceIdentityKey(record), record);
		}

		for (const mine of outgoing.accounts) {
			if (!mine) continue;
			const theirs = diskByIdentity.get(getWorkspaceIdentityKey(mine));

			// Adopt a longer on-disk quota-exhaustion stamp for the same reason the
			// per-family blocks below are adopted (#218): a second process may have
			// recorded a week-long block after this one loaded. Handled before the
			// `theirResets` guard so a disk record carrying only a quota stamp is
			// not skipped. The stamp's provenance travels with it, and a freshly
			// adopted stamp displaces any tombstone (stamp writers never set both).
			const theirQuota = theirs?.quotaExhaustedUntil;
			if (
				typeof theirQuota === "number" &&
				Number.isFinite(theirQuota) &&
				theirQuota > now &&
				theirQuota > (mine.quotaExhaustedUntil ?? 0)
			) {
				mine.quotaExhaustedUntil = theirQuota;
				mine.quotaExhaustedStampAt = theirs?.quotaExhaustedStampAt;
				delete mine.quotaExhaustedClearedAt;
			}
			const theirResets = theirs?.rateLimitResetTimes;
			if (!theirResets) continue;

			for (const [key, theirReset] of Object.entries(theirResets)) {
				if (
					typeof theirReset !== "number" ||
					!Number.isFinite(theirReset) ||
					theirReset <= now
				) {
					continue;
				}
				const myReset = mine.rateLimitResetTimes?.[key];
				if (typeof myReset === "number" && myReset >= theirReset) continue;
				mine.rateLimitResetTimes = {
					...(mine.rateLimitResetTimes ?? {}),
					[key]: theirReset,
				};
			}
		}
	}

	/**
	 * Merges credentials from `disk` into `outgoing` (and the live in-memory
	 * accounts) for every account whose on-disk refresh token differs and
	 * carries a NEWER `tokenRotatedAt` stamp — i.e. another process rotated
	 * the token after this process loaded its snapshot. Records without a
	 * stamp (pre-upgrade files) keep this process's value, matching the old
	 * behavior. Only credential fields are merged; rotation/health/rate-limit
	 * state intentionally stays last-writer-wins.
	 */
	private adoptNewerDiskCredentials(
		outgoing: AccountStorageV3,
		disk: AccountStorageV3,
	): void {
		const diskByIdentity = new Map<string, AccountMetadataV3>();
		for (const record of disk.accounts) {
			diskByIdentity.set(getWorkspaceIdentityKey(record), record);
		}

		for (let i = 0; i < outgoing.accounts.length; i++) {
			const mine = outgoing.accounts[i];
			if (!mine) continue;
			const theirs = diskByIdentity.get(getWorkspaceIdentityKey(mine));
			if (!theirs?.refreshToken || theirs.refreshToken === mine.refreshToken) {
				continue;
			}
			if ((theirs.tokenRotatedAt ?? 0) <= (mine.tokenRotatedAt ?? 0)) {
				continue;
			}

			const mineIdentity = getWorkspaceIdentityKey(mine);
			mine.refreshToken = theirs.refreshToken;
			mine.accessToken = theirs.accessToken;
			mine.expiresAt = theirs.expiresAt;
			// Truthy, not `??`: a legacy record can hold an empty-string scope, and
			// `??` would let it overwrite a good in-memory value. Matches the live
			// mirror below (issue #213).
			mine.oauthScope = theirs.oauthScope || mine.oauthScope;
			mine.tokenRotatedAt = theirs.tokenRotatedAt;

			// Mirror into live state so this process stops refreshing with the
			// consumed token. Matched by identity key rather than array index:
			// outgoing is currently built from state.accounts in order, but the
			// mirror must not silently target the wrong account if that ever
			// changes. The identity key is computed from `mine` BEFORE the
			// credential adoption above, since the token participates in the
			// key for records without workspace ids.
			const live = this.state.accounts.find(
				(candidate) => getWorkspaceIdentityKey(candidate) === mineIdentity,
			);
			if (live) {
				live.refreshToken = theirs.refreshToken;
				live.access = theirs.accessToken;
				live.expires = theirs.expiresAt;
				if (theirs.oauthScope) live.oauthScope = theirs.oauthScope;
				live.tokenRotatedAt = theirs.tokenRotatedAt;
			}

			log.info("Adopted newer on-disk credentials during save", {
				accountIndex: i,
				rotatedAt: theirs.tokenRotatedAt,
			});
		}
	}

	/**
	 * A disposed manager still accepts saves. `index.ts` hands the request
	 * pipeline a manager reference and swaps the cached instance underneath it,
	 * so an in-flight request records its 429 block on the outgoing manager
	 * after the reload has already flushed and disposed it. Refusing the write
	 * there would lose the block entirely — the account would be handed straight
	 * back to rotation for another 429. `saveToDisk` routes it through
	 * {@link mergeVolatileState} instead, which is safe to run at any time.
	 */
	saveToDiskDebounced(delayMs = 500): void {
		if (!this.disposed) this.ensureShutdownFlushRegistered();
		if (this.saveDebounceTimer) {
			clearTimeout(this.saveDebounceTimer);
		}
		this.saveDebounceTimer = setTimeout(() => {
			this.saveDebounceTimer = null;
			const doSave = async () => {
				try {
					if (this.pendingSave) {
						await this.pendingSave;
					}
					this.pendingSave = this.saveToDisk().finally(() => {
						this.pendingSave = null;
					});
					await this.pendingSave;
				} catch (error) {
					log.warn("Debounced save failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			};
			void doSave();
		}, delayMs);
	}

	async flushPendingSave(): Promise<void> {
		if (this.saveDebounceTimer) {
			clearTimeout(this.saveDebounceTimer);
			this.saveDebounceTimer = null;
			await this.saveToDisk();
		}
		if (this.pendingSave) {
			await this.pendingSave;
		}
	}

	/**
	 * Registers a process-shutdown cleanup that awaits any pending debounced
	 * save. Without this, a rotation queued inside the 500ms debounce window
	 * would be lost when SIGINT/SIGTERM fires before the timer resolves.
	 * Registration is lazy (only when `saveToDiskDebounced` is first invoked)
	 * so idle managers do not leak handlers into the shutdown queue.
	 */
	private ensureShutdownFlushRegistered(): void {
		if (this.shutdownHandler) return;
		const handler = async (): Promise<void> => {
			// One-shot: clear the slot first so that if `runCleanup()` fires
			// externally (e.g. tests reusing a manager across cycles, or any
			// other caller that drains the global cleanup queue), a subsequent
			// `saveToDiskDebounced()` can re-register a fresh handler. Without
			// this the guard above returns early and the next pending save
			// goes unprotected on shutdown.
			this.shutdownHandler = null;
			let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
			try {
				await Promise.race([
					this.flushPendingSave(),
					new Promise<void>((_resolve, reject) => {
						timeoutTimer = setTimeout(() => {
							reject(
								new Error(
									`flushPendingSave timed out after ${SHUTDOWN_FLUSH_TIMEOUT_MS}ms`,
								),
							);
						}, SHUTDOWN_FLUSH_TIMEOUT_MS);
					}),
				]);
			} catch (error) {
				log.warn("Shutdown flush failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				if (timeoutTimer) clearTimeout(timeoutTimer);
			}
		};
		this.shutdownHandler = handler;
		registerCleanup(handler);
	}

	/**
	 * Tears down this manager's process-level side effects. Call this when
	 * replacing an `AccountManager` instance (e.g., on cache invalidation) to
	 * avoid unbounded growth of the global cleanup queue.
	 *
	 * From here on this manager's account list is no longer authoritative.
	 * Although live saves now take membership from disk, the replaced manager
	 * must not overwrite the successor's credentials or active selection.
	 *
	 * Neither the queued timer nor an already-started save is cancelled, which
	 * would drop real state: the only save a cancel can still reach is one
	 * armed *after* the caller's flush, and that is the fresh rate-limit or
	 * cooldown block an in-flight request just recorded, not a stale rotation
	 * stamp. Both paths are marked instead, and `saveToDisk` degrades them to
	 * {@link mergeVolatileState}: the block lands, membership stays as the
	 * successor left it. Marking rather than cancelling is also what covers the
	 * save that had already begun by the time this ran, which a `clearTimeout`
	 * cannot touch at all.
	 *
	 * The flag is set before the handler guard because the handler is one-shot —
	 * it clears its own slot when it runs, so a manager whose shutdown flush has
	 * already fired must still be marked here.
	 */
	disposeShutdownHandler(externalReload = false, clearedSnapshots?: readonly AccountMetadataV3[]): void {
		AccountPersistence.live.delete(this.self);
		if (clearedSnapshots) {
			this.externalReloadSnapshot = new Map(clearedSnapshots.map((account) => [
				getWorkspaceIdentityKey(account),
				{ ...account, rateLimitResetTimes: { ...account.rateLimitResetTimes } },
			]));
		}
		if (externalReload) {
			// Only evidence acquired after an external reload may be saved by an
			// in-flight request holding this superseded manager.
			this.pendingDisabledAccounts.clear();
			this.externalReloadSnapshot = new Map(this.state.accounts.map((account) => [
				getWorkspaceIdentityKey(account),
				{ ...account, rateLimitResetTimes: { ...account.rateLimitResetTimes } },
			]));
			if (this.saveDebounceTimer) clearTimeout(this.saveDebounceTimer);
			this.saveDebounceTimer = null;
		}
		this.disposed = true;
		if (!this.shutdownHandler) return;
		unregisterCleanup(this.shutdownHandler);
		this.shutdownHandler = null;
	}
}
