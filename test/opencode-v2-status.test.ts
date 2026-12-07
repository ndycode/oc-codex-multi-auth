import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	overview: vi.fn(),
	cachedOverview: vi.fn(),
	promptStatus: vi.fn(),
	resetsParams: vi.fn(),
	sharedSnapshot: vi.fn(),
	loadAccounts: vi.fn(),
	projectRoot: null as string | null,
	freshSnapshot: true,
	quotaStatus: undefined as Record<string, unknown> | undefined,
	realFormat: false,
	overviewAccounts: [] as unknown[],
}));

vi.mock("../lib/config.js", async (original) => ({
	...await original<typeof import("../lib/config.js")>(),
	loadPluginConfig: () => ({ codexTuiMaskEmail: true, quotaStatus: mocks.quotaStatus }),
	getCodexTuiMaskEmail: () => true,
}));
vi.mock("../lib/storage.js", () => ({
	getStoragePath: () => "/tmp/opencode/accounts.json",
	loadAccounts: mocks.loadAccounts,
}));
vi.mock("../lib/storage/state.js", () => ({
	getCurrentProjectRoot: () => mocks.projectRoot,
}));
vi.mock("../lib/tui-quota-cache.js", () => ({
	readTuiQuotaSnapshot: mocks.sharedSnapshot,
	readTuiQuotaOverviewSnapshot: mocks.cachedOverview,
	isFreshTuiQuotaSnapshot: () => mocks.freshSnapshot,
	TUI_QUOTA_OVERVIEW_CACHE_FILE: "overview.json",
}));
vi.mock("../lib/tui-quota-overview.js", () => ({
	fetchTuiQuotaOverview: mocks.overview,
	toQuotaOverviewAccounts: () => mocks.overviewAccounts,
}));
vi.mock("../lib/tui-status.js", async (original) => {
	const real = await original<typeof import("../lib/tui-status.js")>();
	return {
		...real,
		formatPromptStatusText: (options: Parameters<typeof real.formatPromptStatusText>[0]) => {
			mocks.promptStatus(options);
			return mocks.realFormat ? real.formatPromptStatusText(options) : "quota";
		},
		formatQuotaResetsStatusLines: (params: unknown) => { mocks.resetsParams(params); return []; },
		formatQuotaOverviewStatusLines: (params: Parameters<typeof real.formatQuotaOverviewStatusLines>[0]) =>
			mocks.realFormat ? real.formatQuotaOverviewStatusLines(params) : ["pool 40%"],
	};
});
import { readV2Status, readV2SwitchAccounts, resetV2StatusThrottle } from "../lib/opencode-v2-status.js";
import { resolveDisplayEmail } from "../lib/account-display.js";
import { createUsageAccountFingerprint } from "../lib/codex-usage.js";
import { displayWidth } from "../lib/ui/display-text.js";

beforeEach(() => {
	resetV2StatusThrottle();
	mocks.overview.mockReset();
	mocks.cachedOverview.mockReset();
	mocks.sharedSnapshot.mockReset();
	mocks.sharedSnapshot.mockResolvedValue(null);
	mocks.loadAccounts.mockReset().mockResolvedValue({ activeIndex: 1, accounts: [
		{ email: "first@example.com", refreshToken: "private-refresh", accessToken: "private-access", enabled: false },
		{ accountLabel: "Work", email: "second@example.com", refreshToken: "another-refresh" },
	] });
	mocks.quotaStatus = undefined;
	mocks.projectRoot = null;
	mocks.freshSnapshot = true;
});

it("lists the real picker rows with masked, disambiguated identities and no quota I/O", async () => {
	const base = { email: "shared@example.com", accountId: "FAKE_WORKSPACE_000001" };
	const accounts = [
		{ ...base, accountUserId: "FAKE_MEMBER_111111", refreshToken: "FAKE_REFRESH_A", accessToken: "FAKE_ACCESS_A", enabled: false },
		{ ...base, accountUserId: "FAKE_MEMBER_222222", refreshToken: "FAKE_REFRESH_B" },
		{ ...base, accountId: "FAKE_WORKSPACE_000002", refreshToken: "FAKE_REFRESH_C" },
		{ ...base, accountLabel: "Work", refreshToken: "FAKE_REFRESH_D" },
	];
	mocks.loadAccounts.mockResolvedValueOnce({ activeIndex: 1, accounts });
	const rows = await readV2SwitchAccounts();
	expect(rows).toEqual([
		{ index: 1, active: false, enabled: false, label: "sh***@example.com · id:000001 · seat:111111", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
		{ index: 2, active: true, enabled: true, label: "sh***@example.com · id:000001 · seat:222222", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
		{ index: 3, active: false, enabled: true, label: "sh***@example.com · id:000002", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
		{ index: 4, active: false, enabled: true, label: "Work", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
	]);
	expect(JSON.stringify(rows)).not.toMatch(/FAKE_REFRESH|FAKE_ACCESS|shared@example\.com/);
	expect(mocks.overview).not.toHaveBeenCalled();
	expect(mocks.cachedOverview).not.toHaveBeenCalled();
	expect(mocks.sharedSnapshot).not.toHaveBeenCalled();
});

it.each([null, { activeIndex: 0, accounts: [] }])("lists no picker rows for an empty pool (%j)", async (pool) => {
	mocks.loadAccounts.mockResolvedValueOnce(pool);
	await expect(readV2SwitchAccounts()).resolves.toEqual([]);
	expect(mocks.overview).not.toHaveBeenCalled();
	expect(mocks.sharedSnapshot).not.toHaveBeenCalled();
});

it("does not render short account or seat IDs beside colliding masked emails", async () => {
	const accounts = ["short1", "short2"].map(id => ({
		email: "shared@example.com", accountId: id, accountUserId: id, refreshToken: `FAKE_${id}`,
	}));
	mocks.loadAccounts.mockResolvedValueOnce({ activeIndex: 0, accounts });
	expect((await readV2SwitchAccounts()).map(row => row.label)).toEqual(["sh***@example.com", "sh***@example.com"]);
});

it("reports the effective account storage scope", async () => {
	mocks.overview.mockResolvedValue(null);
	expect((await readV2Status({ width: 80 })).accountStorage).toBe("global");
	mocks.projectRoot = "/tmp/opencode/project";
	expect((await readV2Status({ width: 80 })).accountStorage).toBe("project");
});

it("lists every account with masked identities even when quota is unavailable", async () => {
	mocks.overview.mockResolvedValue(null);
	const result = await readV2Status({ width: 80 });
	expect(result.accounts).toEqual([
		{ index: 1, label: resolveDisplayEmail("first@example.com", true), active: false, enabled: false },
		{ index: 2, label: "Work", active: true, enabled: true },
	]);
	expect(JSON.stringify(result)).not.toMatch(/private-refresh|private-access|another-refresh|first@example.com|second@example.com/);
});

it("marks the account serving requests rather than the selected pool account", async () => {
	mocks.overview.mockResolvedValue(null);
	mocks.sharedSnapshot.mockResolvedValue({
		source: "headers", fingerprint: createUsageAccountFingerprint({ refreshToken: "private-refresh" }),
		fetchedAt: Date.now(), limits: [],
	});
	expect((await readV2Status({ width: 80 })).accounts.map((account) => account.active)).toEqual([true, false]);
	mocks.freshSnapshot = false;
	expect((await readV2Status({ width: 80 })).accounts.map((account) => account.active)).toEqual([false, true]);
	mocks.freshSnapshot = true;

	// Another project or a removed account must not influence this pool's sidebar.
	mocks.sharedSnapshot.mockResolvedValue({ source: "headers", fingerprint: "other-pool", fetchedAt: Date.now(), limits: [] });
	expect((await readV2Status({ width: 80 })).accounts.map((account) => account.active)).toEqual([false, true]);
});

it("does not attribute a shared headers snapshot to another seeded project", async () => {
	mocks.overview.mockResolvedValue(null);
	mocks.sharedSnapshot.mockResolvedValue({
		source: "headers", fingerprint: createUsageAccountFingerprint({ refreshToken: "private-refresh" }),
		fetchedAt: Date.now(), limits: [],
	});
	mocks.projectRoot = "/tmp/opencode/project-a";
	expect((await readV2Status({ width: 80 })).accounts.map((account) => account.active)).toEqual([false, true]);
	mocks.projectRoot = "/tmp/opencode/project-b";
	expect((await readV2Status({ width: 80 })).accounts.map((account) => account.active)).toEqual([false, true]);
});

it("does not mistake a usage poll for a serving-account change", async () => {
	mocks.overview.mockResolvedValue(null);
	mocks.sharedSnapshot.mockResolvedValue({
		source: "usage", fingerprint: createUsageAccountFingerprint({ refreshToken: "private-refresh" }),
		fetchedAt: Date.now(), limits: [],
	});
	expect((await readV2Status({ width: 80 })).accounts.map((account) => account.active)).toEqual([false, true]);
});

it("uses a one-based account index in the V2 quota status", async () => {
	mocks.overview.mockResolvedValue({
		fetchedAt: Date.now(),
		accounts: [{ fingerprint: createUsageAccountFingerprint({ refreshToken: "another-refresh" }), limits: [] }],
	});
	await readV2Status({ width: 80 });
	expect(mocks.promptStatus).toHaveBeenLastCalledWith(expect.objectContaining({
		quota: expect.objectContaining({ accountIndex: 2, accountCount: 2 }),
	}));
});

it("does not re-fetch the pool on every poll while the snapshot stays stale", async () => {
	const stale = { fetchedAt: 0, accounts: [] };
	mocks.overview.mockResolvedValue(stale);
	mocks.cachedOverview.mockResolvedValue(stale);
	for (let poll = 0; poll < 5; poll += 1) await readV2Status({ width: 80 });
	expect(mocks.overview).toHaveBeenCalledTimes(1);
	expect(mocks.cachedOverview).toHaveBeenCalledTimes(4);
});

it("skips an empty resets screen instead of blanking the status line", async () => {
	mocks.quotaStatus = { mode: ["resets"] };
	const snapshot = { fetchedAt: Date.now(), accounts: [] };
	mocks.overview.mockResolvedValue(snapshot);
	mocks.cachedOverview.mockResolvedValue(snapshot);
	expect((await readV2Status({ width: 80 })).text).toBe("");

	resetV2StatusThrottle();
	mocks.quotaStatus = { mode: ["overview", "resets"], rotateMs: 1_000 };
	const seen = new Set<string>();
	const now = vi.spyOn(Date, "now");
	for (const at of [0, 1_000, 2_000, 3_000]) {
		now.mockReturnValue(at);
		seen.add((await readV2Status({ width: 80 })).text);
	}
	now.mockRestore();
	expect([...seen]).toEqual(["pool 40%"]);
});

it("keeps the fetched pool when writing its cache failed", async () => {
	mocks.quotaStatus = { mode: ["overview"] };
	mocks.overview.mockResolvedValue({ fetchedAt: Date.now(), accounts: [] });
	mocks.cachedOverview.mockResolvedValue(undefined);
	expect((await readV2Status({ width: 80 })).text).toBe("pool 40%");
	expect((await readV2Status({ width: 80 })).text).toBe("pool 40%");
	expect(mocks.overview).toHaveBeenCalledTimes(1);
});

it("passes resetsMinUsedPercent to the V2 resets screen", async () => {
	mocks.quotaStatus = { mode: ["resets"], resetsMinUsedPercent: 80 };
	mocks.overview.mockResolvedValue({ fetchedAt: Date.now(), accounts: [] });
	await readV2Status({ width: 80 });
	expect(mocks.resetsParams).toHaveBeenLastCalledWith(expect.objectContaining({ resetsMinUsedPercent: 80 }));
});


it.each([
	"OpenAI ",
	"中文 ",
	"e\u0301 ",
])("puts the V2 prefix %s before the line", async (prefix) => {
	mocks.overview.mockResolvedValue(null);
	mocks.quotaStatus = { prefix };
	expect((await readV2Status({ width: 80 })).text).toBe(`${prefix}quota`);
});

describe("V2 prefix width budget", () => {
	beforeEach(() => {
		mocks.realFormat = true;
		mocks.overview.mockResolvedValue({ fetchedAt: Date.now(), accounts: [] });
		mocks.sharedSnapshot.mockResolvedValue({
			source: "headers", fingerprint: createUsageAccountFingerprint({ refreshToken: "another-refresh" }),
			fetchedAt: Date.now(), accountIndex: 2, accountCount: 2, accountEmail: "second@example.com",
			limits: [
				{ label: "5h", leftPercent: 8, resetAtMs: Date.now() + 2 * 3_600_000 + 60_000 },
				{ label: "7d", leftPercent: 83 },
			],
		});
	});
	afterEach(() => {
		mocks.realFormat = false;
		mocks.overviewAccounts = [];
	});

	it("keeps the width tier of the bare line when a prefix is set", async () => {
		const bare = (await readV2Status({ width: 78 })).text;
		// A 78-column terminal gets 42 columns; the next tier down gets 32.
		expect(displayWidth(bare)).toBeGreaterThan(32);
		expect(displayWidth(bare)).toBeLessThanOrEqual(41);
		mocks.quotaStatus = { prefix: ">" };
		expect((await readV2Status({ width: 78 })).text).toBe(`>${bare}`);
	});

	it("takes the prefix out of the width tier's budget", async () => {
		const snapshot = await mocks.sharedSnapshot();
		mocks.sharedSnapshot.mockResolvedValue({ ...snapshot, accountEmail: "second@eng.university.example.com" });
		const bare = (await readV2Status({ width: 130 })).text;
		// A 130-column terminal gets 64 columns.
		expect(displayWidth(bare)).toBeGreaterThan(64 - 7);
		expect(displayWidth(bare)).toBeLessThanOrEqual(64);
		mocks.quotaStatus = { prefix: "OpenAI " };
		const { text } = await readV2Status({ width: 130 });
		expect(text.startsWith("OpenAI ")).toBe(true);
		expect(displayWidth(text)).toBeLessThanOrEqual(64);
	});

	it("hides the line when the prefix leaves no room", async () => {
		mocks.overviewAccounts = [1, 2, 3].map((index) => ({
			index,
			email: `user${index}@example.com`,
			planType: "plus",
			windows: [{ leftPercent: 40 + index, resetAtMs: Date.now() + 3 * 86_400_000, windowMinutes: 10_080 }],
		}));
		mocks.quotaStatus = { mode: "overview" };
		expect((await readV2Status({ width: 40 })).text).not.toBe("");
		mocks.quotaStatus = { mode: "overview", prefix: "\u4e2d".repeat(20) };
		expect((await readV2Status({ width: 40 })).text).toBe("");
	});
});
