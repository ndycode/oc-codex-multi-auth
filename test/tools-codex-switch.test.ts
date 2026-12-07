import { beforeEach, describe, expect, it, vi } from "vitest";
import { createUsageAccountFingerprint } from "../lib/codex-usage.js";
import { MODEL_FAMILIES } from "../lib/prompts/codex.js";
import { createCodexAccountSwitcher } from "../lib/tools/codex-switch.js";
import type { ToolContext } from "../lib/tools/index.js";
import type { AccountStorageV3 } from "../lib/storage/migrations.js";

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), persist: vi.fn(), clear: vi.fn(), reload: vi.fn() }));
vi.mock("../lib/storage.js", () => ({ withAccountStorageTransaction: mocks.transaction }));
vi.mock("../lib/tui-quota-cache.js", () => ({ clearTuiQuotaSnapshot: mocks.clear }));
vi.mock("../lib/accounts.js", () => ({ AccountManager: { loadFromDisk: mocks.reload } }));

describe("Codex account switch transaction", () => {
	let pool: AccountStorageV3;
	let ctx: ToolContext;
	const signal = new AbortController().signal;

	beforeEach(() => {
		vi.resetAllMocks();
		pool = {
			version: 3, activeIndex: 0, activeIndexByFamily: {},
			accounts: [
				{ refreshToken: "FAKE_FIRST", addedAt: 1, lastUsed: 0 },
				{ refreshToken: "FAKE_SECOND", addedAt: 2, lastUsed: 0 },
			],
		};
		mocks.transaction.mockImplementation(async (apply) => apply(pool, mocks.persist));
		ctx = {
			formatCommandAccountLabel: () => "Fixture",
			resolveMaskEmail: () => true,
			cachedAccountManagerRef: { current: {} },
			accountManagerPromiseRef: { current: null },
		} as unknown as ToolContext;
	});

	it("persists the current and per-family selection and refreshes the serving cache", async () => {
		const refreshed = {};
		mocks.reload.mockResolvedValueOnce(refreshed);
		const fingerprint = createUsageAccountFingerprint(pool.accounts[1]!);
		await expect(createCodexAccountSwitcher(ctx)(2, { fingerprint, signal })).resolves.toMatchObject({ kind: "ok" });
		expect(mocks.persist).toHaveBeenCalledWith(expect.objectContaining({
			activeIndex: 1,
			activeIndexByFamily: Object.fromEntries(MODEL_FAMILIES.map((family) => [family, 1])),
		}));
		expect(mocks.clear).toHaveBeenCalledOnce();
		expect(ctx.cachedAccountManagerRef.current).toBe(refreshed);
	});

	it("does not write a different or disabled account after the picker opens", async () => {
		const fingerprint = createUsageAccountFingerprint(pool.accounts[1]!);
		pool.accounts.reverse();
		const switchAccount = createCodexAccountSwitcher(ctx);
		await expect(switchAccount(2, { fingerprint, signal })).resolves.toMatchObject({ kind: "changed" });
		pool.accounts[1]!.enabled = false;
		await expect(switchAccount(2, { signal })).resolves.toMatchObject({ kind: "disabled" });
		await expect(switchAccount(3, { signal })).resolves.toMatchObject({ kind: "invalid" });
		expect(pool.activeIndex).toBe(0);
		expect(mocks.persist).not.toHaveBeenCalled();
		expect(mocks.clear).not.toHaveBeenCalled();
	});
});
