import { beforeEach, describe, expect, it, vi } from "vitest";
import { createUsageAccountFingerprint } from "../lib/codex-usage.js";
import { MODEL_FAMILIES } from "../lib/prompts/codex.js";
import { createCodexAccountSwitcher, createCodexSwitchTool } from "../lib/tools/codex-switch.js";
import type { ToolContext } from "../lib/tools/index.js";
import type { AccountStorageV3 } from "../lib/storage/migrations.js";
import { createStorageScope, setStoragePathDirect } from "../lib/storage/state.js";

const mocks = vi.hoisted(() => ({ load: vi.fn(), transaction: vi.fn(), persist: vi.fn(), clear: vi.fn(), reload: vi.fn() }));
vi.mock("../lib/storage.js", () => ({ loadAccounts: mocks.load, withAccountStorageTransaction: mocks.transaction }));
vi.mock("../lib/tui-quota-cache.js", () => ({ clearTuiQuotaSnapshot: mocks.clear }));
vi.mock("../lib/accounts.js", () => ({ AccountManager: { loadFromDisk: mocks.reload } }));

describe("Codex account switch transaction", () => {
	let pool: AccountStorageV3;
	let ctx: ToolContext;
	const retire = vi.fn();
	const signal = new AbortController().signal;
	const refreshed = { getCurrentAccount: () => ({ index: 1 }) };

	beforeEach(() => {
		vi.resetAllMocks();
		pool = {
			version: 3, activeIndex: 0, activeIndexByFamily: {},
			accounts: [
				{ refreshToken: "FAKE_FIRST", addedAt: 1, lastUsed: 0 },
				{ refreshToken: "FAKE_SECOND", addedAt: 2, lastUsed: 0 },
			],
		};
		mocks.load.mockImplementation(async () => pool);
		mocks.transaction.mockImplementation(async (apply) => apply(pool, mocks.persist));
		ctx = {
			resolveUiRuntime: () => ({ v2Enabled: false }),
			formatCommandAccountLabel: () => "Fixture",
			resolveMaskEmail: () => true,
			cachedAccountManagerRef: { current: { disposeShutdownHandler: retire, flushPendingSave: async () => {}, stagePendingDisables: () => () => {} } },
			accountManagerPromiseRef: { current: null },
		} as unknown as ToolContext;
	});

	it("queues a tool switch behind an RPC switch whose reload is still pending", async () => {
		const reloadStarted = Promise.withResolvers<void>();
		const firstReload = Promise.withResolvers<unknown>();
		const firstManager = {
			...refreshed, disposeShutdownHandler: vi.fn(), flushPendingSave: async () => {}, stagePendingDisables: () => () => {},
		};
		const secondManager = { getCurrentAccount: () => ({ index: 0 }) };
		mocks.reload.mockImplementationOnce(() => {
			reloadStarted.resolve();
			return firstReload.promise;
		}).mockResolvedValueOnce(secondManager);
		const switchAccount = createCodexAccountSwitcher(ctx);
		const tool = createCodexSwitchTool(ctx, switchAccount);
		const first = switchAccount(2, { signal });
		await reloadStarted.promise;
		const second = tool.execute({ index: 1 }, {} as Parameters<typeof tool.execute>[1]);
		await Promise.resolve();
		expect(mocks.transaction).toHaveBeenCalledOnce();
		expect(pool.activeIndex).toBe(1);
		firstReload.resolve(firstManager);
		await expect(first).resolves.toMatchObject({ kind: "ok" });
		await expect(second).resolves.toBe("Switched to account: Fixture");
		expect(mocks.transaction).toHaveBeenCalledTimes(2);
		expect(pool.activeIndex).toBe(0);
		expect(firstManager.disposeShutdownHandler).toHaveBeenCalledOnce();
		expect(ctx.cachedAccountManagerRef.current).toBe(secondManager);
		await expect(ctx.accountManagerPromiseRef.current).resolves.toBe(secondManager);
	});

	it("persists the current and per-family selection and refreshes the serving cache", async () => {
		// A queued save gets the lease as soon as the switch releases it.
		mocks.transaction.mockImplementationOnce(async (apply) => {
			const outcome = await apply(pool, mocks.persist);
			if (retire.mock.calls.length === 0) pool.activeIndex = 0;
			return outcome;
		});
		mocks.reload.mockResolvedValueOnce(refreshed);
		const fingerprint = createUsageAccountFingerprint(pool.accounts[1]!);
		await expect(createCodexAccountSwitcher(ctx)(2, { fingerprint, signal })).resolves.toMatchObject({ kind: "ok" });
		expect(mocks.persist).toHaveBeenCalledWith(expect.objectContaining({
			activeIndex: 1,
			activeIndexByFamily: Object.fromEntries(MODEL_FAMILIES.map((family) => [family, 1])),
		}));
		expect(mocks.clear).toHaveBeenCalledOnce();
		expect(retire).toHaveBeenCalledOnce();
		expect(pool.activeIndex).toBe(1);
		expect(ctx.cachedAccountManagerRef.current).toBe(refreshed);
		await expect(ctx.accountManagerPromiseRef.current).resolves.toBe(refreshed);
	});

	it("waits for an uncached bootstrap before persisting and replaces both references", async () => {
		const bootstrap = Promise.withResolvers<NonNullable<ToolContext["cachedAccountManagerRef"]["current"]>>();
		const previous = ctx.cachedAccountManagerRef.current!;
		ctx.cachedAccountManagerRef.current = null;
		ctx.accountManagerPromiseRef.current = bootstrap.promise;
		void bootstrap.promise.then((manager) => { ctx.cachedAccountManagerRef.current = manager; });
		mocks.reload.mockImplementationOnce(async () => {
			expect(pool.activeIndex).toBe(1);
			return refreshed;
		});
		const switched = createCodexAccountSwitcher(ctx)(2, { signal });
		await Promise.resolve();
		expect(mocks.transaction).not.toHaveBeenCalled();
		bootstrap.resolve(previous);
		await expect(switched).resolves.toMatchObject({ kind: "ok" });
		expect(retire).toHaveBeenCalledOnce();
		expect(ctx.cachedAccountManagerRef.current).toBe(refreshed);
		await expect(ctx.accountManagerPromiseRef.current).resolves.toBe(refreshed);
	});

	it("loads the selected account even with a cold cache and no pending bootstrap", async () => {
		ctx.cachedAccountManagerRef.current = null;
		mocks.reload.mockResolvedValueOnce(refreshed);
		await expect(createCodexAccountSwitcher(ctx)(2, { signal })).resolves.toMatchObject({ kind: "ok" });
		expect(ctx.cachedAccountManagerRef.current).toBe(refreshed);
		await expect(ctx.accountManagerPromiseRef.current).resolves.toBe(refreshed);
	});

	it("rejects a queued switch if the pool changed away and back before dispatch", () => createStorageScope()(async () => {
		setStoragePathDirect("/tmp/FAKE_A.json");
		const switchAccount = createCodexAccountSwitcher(ctx);
		const queued = switchAccount(2, { signal });
		setStoragePathDirect("/tmp/FAKE_B.json");
		setStoragePathDirect("/tmp/FAKE_A.json");
		await expect(queued).resolves.toEqual({ kind: "changed" });
		expect(mocks.persist).not.toHaveBeenCalled();
	}));

	it("leaves the committed selection intact and allows another load after a stale readback", async () => {
		const dispose = vi.fn();
		mocks.reload.mockResolvedValueOnce({ getCurrentAccount: () => ({ index: 0 }), disposeShutdownHandler: dispose });
		await expect(createCodexAccountSwitcher(ctx)(2, { signal })).rejects.toThrow("could not be confirmed");
		expect(pool.activeIndex).toBe(1);
		expect(dispose).toHaveBeenCalledOnce();
		expect(ctx.cachedAccountManagerRef.current).toBeNull();
		expect(ctx.accountManagerPromiseRef.current).toBeNull();
	});

	it("does not write a different or disabled account after the picker opens", async () => {
		const fingerprint = createUsageAccountFingerprint(pool.accounts[1]!);
		pool.accounts.reverse();
		const switchAccount = createCodexAccountSwitcher(ctx);
		await expect(switchAccount(2, { fingerprint, signal })).resolves.toMatchObject({ kind: "changed" });
		pool.accounts[1]!.enabled = false;
		await expect(switchAccount(2, { signal })).resolves.toMatchObject({ kind: "disabled" });
		await expect(switchAccount(2)).resolves.toMatchObject({ kind: "disabled" });
		await expect(switchAccount(3, { signal })).resolves.toMatchObject({ kind: "invalid" });
		expect(pool.activeIndex).toBe(0);
		expect(mocks.persist).not.toHaveBeenCalled();
		expect(mocks.clear).not.toHaveBeenCalled();
	});

	it("distinguishes a disable after the selection was saved from a rejected selection", async () => {
		const loaded = { getCurrentAccount: () => ({ index: 1, enabled: false }) };
		mocks.reload.mockResolvedValueOnce(loaded);
		await expect(createCodexAccountSwitcher(ctx)(2, { signal })).resolves.toEqual({ kind: "saved-disabled" });
		expect(pool.activeIndex).toBe(1);
		expect(ctx.cachedAccountManagerRef.current).toBe(loaded);
	});
});
