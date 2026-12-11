/**
 * `disposeShutdownHandler()` marks a manager as replaced. A debounced save
 * armed before that call fires up to 500ms later; a save that had already
 * started cannot be stopped at all.
 *
 * Disk is authoritative for account membership. A disposed manager also
 * preserves disk credentials and merges only its new volatile state.
 *
 * Dropping the write outright is not the answer either. The only save a
 * cancel can still reach is one armed *after* the caller's flush, and that is
 * the rate-limit block an in-flight request just recorded — losing it hands an
 * exhausted account straight back to rotation. So a disposed manager still
 * writes, with membership and credentials taken from disk.
 */
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { AccountManager } from "../lib/accounts.js";
import { saveAccounts, setStoragePathDirect, type AccountStorageV3 } from "../lib/storage.js";
import { createCodexAccountSwitcher } from "../lib/tools/codex-switch.js";
import type { ToolContext } from "../lib/tools/index.js";

vi.mock("../lib/tui-quota-cache.js", async (original) => ({
	...await original<typeof import("../lib/tui-quota-cache.js")>(),
	clearTuiQuotaSnapshot: vi.fn(async () => {}),
}));

/** Longer than the 500ms debounce, short enough to keep the suite fast. */
const PAST_DEBOUNCE_MS = 900;

const TEST_STORAGE_PATH = join(
	tmpdir(),
	`oc-codex-multi-auth-dispose-cancels-save-${process.pid}-${Date.now()}.json`,
);

const ON_DISK_ACCOUNTS = ["rt-user-1", "rt-user-2", "rt-user-3"] as const;

const managers: AccountManager[] = [];

function storageOf(refreshTokens: readonly string[]): AccountStorageV3 {
	return {
		version: 3,
		activeIndex: 0,
		accounts: refreshTokens.map((refreshToken, index) => ({
			refreshToken,
			addedAt: 1_700_000_000_000,
			lastUsed: 1_700_000_000_000 + index,
		})),
	};
}

/** A manager holding one account the on-disk store does not have. */
function managerWithForeignAccount(): AccountManager {
	const manager = new AccountManager(undefined, storageOf(["rt-from-a-dead-manager"]));
	managers.push(manager);
	return manager;
}

/** A manager holding an account the on-disk store also has. */
function managerSharingDiskAccount(): AccountManager {
	const manager = new AccountManager(undefined, storageOf([ON_DISK_ACCOUNTS[0]]));
	managers.push(manager);
	return manager;
}

async function readStored(): Promise<AccountStorageV3> {
	return JSON.parse(await fs.readFile(TEST_STORAGE_PATH, "utf8")) as AccountStorageV3;
}

async function storedRefreshTokens(): Promise<string[]> {
	return (await readStored()).accounts.map((account) => account.refreshToken);
}

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
	// Redirect account storage before any manager exists, so no save in this
	// file can reach the developer's real account file.
	setStoragePathDirect(TEST_STORAGE_PATH);
	await fs.writeFile(TEST_STORAGE_PATH, JSON.stringify(storageOf(ON_DISK_ACCOUNTS)));
});

afterEach(async () => {
	// Dispose and drain while the override is still active, so no write can
	// resolve the storage path after it is cleared.
	for (const manager of managers.splice(0)) {
		manager.disposeShutdownHandler();
		await manager.flushPendingSave();
	}
	setStoragePathDirect(null);
	await fs.rm(TEST_STORAGE_PATH, { force: true });
});

describe("AccountManager.disposeShutdownHandler", () => {
	it("does not stage the incumbent pool's pending disables into a new pool", async () => {
		const stored = storageOf(ON_DISK_ACCOUNTS);
		const incumbent = new AccountManager(undefined, stored);
		managers.push(incumbent);
		incumbent.disableAccountsByWorkspaceIdentity(incumbent.getAccountAt(1)!);
		incumbent.saveToDiskDebounced(60_000);
		const otherPath = `${TEST_STORAGE_PATH}.other`;
		setStoragePathDirect(otherPath);
		try {
			await saveAccounts(stored);
			const cachedAccountManagerRef = { current: incumbent };
			const switchAccount = createCodexAccountSwitcher({
				cachedAccountManagerRef, accountManagerPromiseRef: { current: Promise.resolve(incumbent) },
				resolveMaskEmail: () => true, formatCommandAccountLabel: () => "Fixture",
			} as ToolContext);
			await expect(switchAccount(2, { signal: new AbortController().signal })).resolves.toMatchObject({ kind: "ok" });
			managers.push(cachedAccountManagerRef.current);
			expect(cachedAccountManagerRef.current.getCurrentAccount()?.enabled).not.toBe(false);
			expect((await readStored()).accounts[1]?.enabled).toBe(false);
		} finally {
			setStoragePathDirect(TEST_STORAGE_PATH);
			await fs.rm(otherPath, { force: true });
		}
	});

	it.each([
		{ relogin: false, changePath: false },
		{ relogin: false, changePath: true },
		{ relogin: true, changePath: true },
	])("delivers a late disable only to the matching live credential ($relogin, $changePath)", async ({ relogin, changePath }) => {
		const stored = storageOf(ON_DISK_ACCOUNTS);
		stored.accounts[0]!.accountId = "FAKE_ID";
		await saveAccounts(stored);
		const manager = await AccountManager.loadFromDisk();
		managers.push(manager);
		const account = manager.getAccountAt(0)!;
		if (relogin) {
			stored.accounts[0]!.refreshToken = "FAKE_RELOGIN";
			await saveAccounts(stored);
		}
		const cachedAccountManagerRef = { current: manager };
		const switchAccount = createCodexAccountSwitcher({
			cachedAccountManagerRef, accountManagerPromiseRef: { current: Promise.resolve(manager) },
			resolveMaskEmail: () => true, formatCommandAccountLabel: () => "Fixture",
		} as ToolContext);
		await expect(switchAccount(2, { signal: new AbortController().signal })).resolves.toMatchObject({ kind: "ok" });
		const successor = cachedAccountManagerRef.current;
		managers.push(successor);
		expect(successor.getSelectionExplainability("codex")[0]?.eligible).toBe(true);
		// Global and project pools may contain identical credentials. Move the
		// ambient path before the old request finishes; neither the durable
		// write nor its in-memory notification belongs to the other pool.
		const otherPath = `${TEST_STORAGE_PATH}.other`;
		setStoragePathDirect(otherPath);
		try {
			await saveAccounts(stored);
			const other = await AccountManager.loadFromDisk();
			managers.push(other);
			if (!changePath) setStoragePathDirect(TEST_STORAGE_PATH);
			expect(manager.disableAccountsByWorkspaceIdentity(account)).toBe(1);
			manager.saveToDiskDebounced(60_000);
			await manager.flushPendingSave();
			expect(other.getSelectionExplainability("codex")[0]?.eligible).toBe(true);
			const otherDisk = JSON.parse(await fs.readFile(otherPath, "utf8")) as AccountStorageV3;
			expect(otherDisk.accounts[0]?.enabled).not.toBe(false);
		} finally {
			setStoragePathDirect(TEST_STORAGE_PATH);
			await fs.rm(otherPath, { force: true });
		}
		const persisted = await readStored();
		expect(persisted.accounts[0]?.enabled === false).toBe(!relogin);
		expect(successor.getSelectionExplainability("codex")[0]?.eligible).toBe(relogin);
		expect(successor.getCurrentAccount()?.index).toBe(1);
	});

	it("rejects a pending-disabled switch target without replacing the saved selection", async () => {
		const manager = new AccountManager(undefined, storageOf(ON_DISK_ACCOUNTS));
		managers.push(manager);
		expect(manager.disableAccountsWithSameRefreshToken(manager.getAccountAt(1)!)).toBe(1);
		manager.saveToDiskDebounced(60_000);
		const cachedAccountManagerRef = { current: manager };
		const switchAccount = createCodexAccountSwitcher({
			cachedAccountManagerRef, accountManagerPromiseRef: { current: Promise.resolve(manager) },
			resolveMaskEmail: () => true, formatCommandAccountLabel: () => "Fixture",
		} as ToolContext);

		await expect(switchAccount(2, { signal: new AbortController().signal })).resolves.toMatchObject({ kind: "disabled" });
		expect(cachedAccountManagerRef.current).toBe(manager);
		await manager.flushPendingSave();
		const persisted = await readStored();
		expect(persisted.activeIndex).toBe(0);
		expect(persisted.accounts[1]?.enabled).toBe(false);
	});

	it("does not replay a pre-reload disable after an external re-enable", async () => {
		const manager = new AccountManager(undefined, storageOf(ON_DISK_ACCOUNTS));
		managers.push(manager);
		expect(manager.disableAccountsWithSameRefreshToken(manager.getAccountAt(0)!)).toBe(1);
		manager.saveToDiskDebounced(60_000);
		const enabled = await readStored();
		enabled.accounts[0]!.enabled = true;
		enabled.accounts[0]!.accountNote = "Re-enabled externally";
		await saveAccounts(enabled);
		manager.disposeShutdownHandler(true);
		// An in-flight holder may still save on the retired manager. New
		// evidence lands without reapplying the superseded disable.
		expect(manager.disableAccountsWithSameRefreshToken(manager.getAccountAt(1)!)).toBe(1);
		await manager.saveToDisk();
		const persisted = await readStored();
		expect(persisted.accounts[0]?.enabled).not.toBe(false);
		expect(persisted.accounts[0]?.accountNote).toBe("Re-enabled externally");
		expect(persisted.accounts[1]?.enabled).toBe(false);
	});

	it("lets a manual enable cancel a disable a retired manager still has queued", async () => {
		const manager = new AccountManager(undefined, storageOf(ON_DISK_ACCOUNTS));
		const peer = new AccountManager(undefined, storageOf(ON_DISK_ACCOUNTS));
		managers.push(manager, peer);
		expect(peer.disableAccountsWithSameRefreshToken(peer.getAccountAt(0)!)).toBe(1);
		expect(manager.disableAccountsWithSameRefreshToken(manager.getAccountAt(0)!)).toBe(1);
		expect(manager.disableAccountsWithSameRefreshToken(manager.getAccountAt(1)!)).toBe(1);
		manager.saveToDiskDebounced(60_000);
		manager.disposeShutdownHandler();
		const stored = await readStored();
		stored.accounts[0]!.accountNote = "Enabled by hand";
		await saveAccounts(stored);
		AccountManager.applyManualEnable(stored.accounts[0]!);
		await manager.flushPendingSave();
		const persisted = await readStored();
		expect(persisted.accounts[0]?.enabled).not.toBe(false);
		expect(persisted.accounts[0]?.accountNote).toBe("Enabled by hand");
		expect(persisted.accounts[1]?.enabled).toBe(false);
		expect(peer.getAccountAt(0)?.enabled).not.toBe(false);
		expect(peer.getAccountAt(0)?.accountNote).toBe("Enabled by hand");
	});

	it("does not let a manual enable bypass a live peer's scope check", async () => {
		const storage = storageOf(ON_DISK_ACCOUNTS);
		storage.accounts[0]!.oauthScope = "openid profile";
		const peer = new AccountManager(undefined, storage);
		managers.push(peer);
		expect(peer.getAccountAt(0)?.enabled).toBe(false);
		const enabled = { ...storage.accounts[0]!, enabled: undefined, accountNote: "Enabled by hand" };
		AccountManager.applyManualEnable(enabled);
		expect(peer.getAccountAt(0)?.enabled).toBe(false);
	});

	it("keeps a peer's live cooldown when the account was already enabled", async () => {
		const peer = new AccountManager(undefined, storageOf(ON_DISK_ACCOUNTS));
		managers.push(peer);
		const account = peer.getAccountAt(0)!;
		account.coolingDownUntil = Date.now() + 60_000;
		account.cooldownReason = "auth-failure";
		const record = (await readStored()).accounts[0]!;
		AccountManager.applyManualEnable(record, false);
		expect(peer.getAccountAt(0)?.cooldownReason).toBe("auth-failure");
		AccountManager.applyManualEnable(record);
		expect(peer.getAccountAt(0)?.cooldownReason).toBeUndefined();
	});

	it.each([
		{ relogin: false, failFlush: false },
		{ relogin: true, failFlush: false },
		{ relogin: false, failFlush: true },
	])("settles a queued disable before publishing (re-login: $relogin, failed flush: $failFlush)", async ({ relogin, failFlush }) => {
		const storage = storageOf(ON_DISK_ACCOUNTS);
		const first = storage.accounts[0]!;
		first.accountId = "FAKE_FIRST_ACCOUNT";
		await saveAccounts(storage);
		const manager = new AccountManager(undefined, storage);
		managers.push(manager);
		expect(manager.disableAccountsByWorkspaceIdentity(manager.getAccountAt(0)!)).toBe(1);
		manager.saveToDiskDebounced(60_000);
		const flush = vi.spyOn(manager, "flushPendingSave");
		if (failFlush) flush.mockRejectedValueOnce(new Error("Temporary flush failure"));
		first.accountNote = "Edited while save was pending";
		if (relogin) first.refreshToken = "FAKE_REPLACEMENT_TOKEN";
		await saveAccounts(storage);
		const cachedAccountManagerRef = { current: manager };
		const accountManagerPromiseRef = { current: Promise.resolve(manager) };
		const switchAccount = createCodexAccountSwitcher({
			cachedAccountManagerRef, accountManagerPromiseRef,
			resolveMaskEmail: () => true, formatCommandAccountLabel: () => "Fixture",
		} as ToolContext);

		await expect(switchAccount(2, { signal: new AbortController().signal })).resolves.toMatchObject({ kind: "ok" });
		expect(flush).toHaveBeenCalledOnce();
		const successor = cachedAccountManagerRef.current;
		managers.push(successor);
		expect(successor).not.toBe(manager);
		await expect(accountManagerPromiseRef.current).resolves.toBe(successor);
		expect(successor.getCurrentAccount()?.index).toBe(1);
		expect(successor.getSelectionExplainability("codex")[0]?.eligible).toBe(relogin);
		let persisted = await readStored();
		expect(persisted.activeIndex).toBe(1);
		expect(persisted.activeIndexByFamily?.codex).toBe(1);
		expect(persisted.accounts[0]?.refreshToken).toBe(first.refreshToken);
		expect(persisted.accounts[0]?.enabled === false).toBe(!relogin);
		expect(persisted.accounts[0]?.accountNote).toBe(relogin
			? first.accountNote
			: `${first.accountNote} Disabled automatically after workspace deactivation.`);

		// The retired manager must not replay the already-settled disable.
		const savedAccount = persisted.accounts[0]!;
		savedAccount.enabled = true;
		savedAccount.accountNote = "Reviewed";
		await saveAccounts(persisted);
		await manager.saveToDisk();
		persisted = await readStored();
		expect(persisted.activeIndex).toBe(1);
		expect(persisted.accounts[0]?.enabled).not.toBe(false);
		expect(persisted.accounts[0]?.accountNote).toBe("Reviewed");
	});

	it("keeps the store's account membership when a queued save fires after disposal", async () => {
		// Given a store holding accounts this manager knows nothing about
		const manager = managerWithForeignAccount();

		// When a queued save is followed by disposal
		manager.saveToDiskDebounced();
		manager.disposeShutdownHandler();
		await sleep(PAST_DEBOUNCE_MS);

		// Then the store still holds exactly the accounts it started with
		await expect(storedRefreshTokens()).resolves.toEqual([...ON_DISK_ACCOUNTS]);
	});

	it("preserves new accounts even when the old manager is still live", async () => {
		// Given the same store and an identical queued save
		const manager = managerWithForeignAccount();

		// When the manager is left live instead of disposed
		manager.saveToDiskDebounced();
		await sleep(PAST_DEBOUNCE_MS);

		// The other process's accounts remain and the stale account is not
		// resurrected if it was deliberately removed from disk.
		await expect(storedRefreshTokens()).resolves.toEqual([...ON_DISK_ACCOUNTS]);
	});

	it("keeps membership when a save was already in flight at disposal", async () => {
		// Given a save that has already started, so no timer cancel can reach it
		const manager = managerWithForeignAccount();
		const inFlight = manager.saveToDisk();

		// When disposal lands before the storage transaction runs
		manager.disposeShutdownHandler();
		await inFlight;

		// Then the store still holds exactly the accounts it started with
		await expect(storedRefreshTokens()).resolves.toEqual([...ON_DISK_ACCOUNTS]);
	});

	it("still persists a rate-limit block recorded after the caller's flush", async () => {
		// Given a manager that shares an account with the store, flushed clean
		const manager = managerSharingDiskAccount();
		await manager.flushPendingSave();

		// When an in-flight request records a 429 on it and the reload disposes
		// it before the debounce fires
		const account = manager.getCurrentOrNextForFamilyHybrid("codex", "gpt-5.1");
		expect(account).not.toBeNull();
		manager.markRateLimited(account!, 60 * 60_000, "codex", "gpt-5.1");
		manager.saveToDiskDebounced();
		manager.disposeShutdownHandler();
		await sleep(PAST_DEBOUNCE_MS);

		// Then the block reached disk — dropping it would hand an exhausted
		// account straight back to rotation — and membership is untouched
		const stored = await readStored();
		expect(stored.accounts.map((entry) => entry.refreshToken)).toEqual([...ON_DISK_ACCOUNTS]);
		const blocked = stored.accounts.find(
			(entry) => entry.refreshToken === ON_DISK_ACCOUNTS[0],
		);
		const resets = Object.values(blocked?.rateLimitResetTimes ?? {});
		expect(resets.length).toBeGreaterThan(0);
		expect(Math.max(...(resets as number[]))).toBeGreaterThan(Date.now());
	});

	it("leaves an unrelated account's credentials alone while doing so", async () => {
		// Given a disposed manager whose snapshot omits two on-disk accounts
		const manager = managerSharingDiskAccount();
		await manager.flushPendingSave();
		const account = manager.getCurrentOrNextForFamilyHybrid("codex", "gpt-5.1");
		manager.markRateLimited(account!, 60 * 60_000, "codex", "gpt-5.1");
		manager.saveToDiskDebounced();
		manager.disposeShutdownHandler();
		await sleep(PAST_DEBOUNCE_MS);

		// Then the accounts it never held keep their own records verbatim
		const stored = await readStored();
		for (const refreshToken of ON_DISK_ACCOUNTS.slice(1)) {
			const untouched = stored.accounts.find((entry) => entry.refreshToken === refreshToken);
			expect(untouched?.rateLimitResetTimes).toBeUndefined();
			expect(untouched?.coolingDownUntil).toBeUndefined();
		}
	});
});
