import { getCodexTuiGlyphMode, getCodexTuiMaskEmail, getCodexTuiMaskEmailInQuotaDetails, getQuotaDisplay, getQuotaStatus, loadPluginConfig } from "./config.js";
import { fetchTuiQuotaOverview, toQuotaOverviewAccounts } from "./tui-quota-overview.js";
import { readTuiQuotaSnapshot, readTuiQuotaOverviewSnapshot, isFreshTuiQuotaSnapshot, TUI_QUOTA_OVERVIEW_CACHE_FILE } from "./tui-quota-cache.js";
import { formatPromptStatusText, formatQuotaDetailsText, formatQuotaCreditsStatusLines, formatQuotaOverviewStatusLines, formatQuotaResetsStatusLines, withStatusPrefix, type CompactQuotaStatus } from "./tui-status.js";
import { dirname, join } from "node:path";
import { getStoragePath, loadAccounts } from "./storage.js";
import { getCurrentProjectRoot } from "./storage/state.js";
import { createUsageAccountFingerprint } from "./codex-usage.js";
import { resolveDisplayEmail, resolveSeatSuffixes, seatIsDisclosable } from "./account-display.js";
import { displayWidth, sanitizeDisplayText } from "./ui/display-text.js";
import type { AccountStorageV3 } from "./storage/migrations.js";

/** Same cadence as the V1 prompt status poll. */
const OVERVIEW_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
type PoolOverview = Awaited<ReturnType<typeof fetchTuiQuotaOverview>>;
const lastOverviewAttempt = new Map<string, { at: number; snapshot: PoolOverview }>();

/** Test hook: forget when each pool was last fetched. */
export function resetV2StatusThrottle(): void {
	lastOverviewAttempt.clear();
}

/**
 * The TUI asks for status every two seconds, and a pool snapshot can stay stale
 * indefinitely (a failing account keeps its older reading and fetch time). Gate
 * the network pass on the last attempt, not the last success, so a stale cache
 * reads the file instead of re-fetching every account on every poll. The last
 * fetched snapshot is kept in memory too: if writing it to the cache failed,
 * the file is older and must not win.
 */
async function loadPoolOverview(cachePath: string): Promise<PoolOverview> {
	const now = Date.now();
	const last = lastOverviewAttempt.get(cachePath);
	if (last !== undefined && now - last.at < OVERVIEW_REFRESH_INTERVAL_MS) {
		const cached = await readTuiQuotaOverviewSnapshot(cachePath);
		if (!last.snapshot) return cached;
		return cached && cached.fetchedAt >= last.snapshot.fetchedAt ? cached : last.snapshot;
	}
	const entry: { at: number; snapshot: PoolOverview } = { at: now, snapshot: undefined };
	lastOverviewAttempt.set(cachePath, entry);
	entry.snapshot = await fetchTuiQuotaOverview({ cachePath, now });
	return entry.snapshot;
}

function accountRows(accounts: AccountStorageV3["accounts"], activeIndex: number | undefined, maskEmail: boolean) {
	const emails = accounts.map((account) => sanitizeDisplayText(resolveDisplayEmail(account.email, maskEmail)));
	const accountSuffixes = resolveSeatSuffixes(accounts.map((account) => account.accountId));
	const seatSuffixes = resolveSeatSuffixes(accounts.map((account) => account.accountUserId));
	return accounts.map((account, index) => {
		const email = emails[index];
		const customLabel = sanitizeDisplayText(account.accountLabel);
		let label = customLabel ?? email ?? `Account ${index + 1}`;
		if (!customLabel && email && emails.indexOf(email) !== emails.lastIndexOf(email)) {
			const accountSuffix = sanitizeDisplayText(accountSuffixes[index]);
			const seatSuffix = sanitizeDisplayText(seatSuffixes[index]);
			if (accountSuffix && seatIsDisclosable(account.accountId?.trim(), !maskEmail)) label += ` · id:${accountSuffix}`;
			if (seatSuffix && seatIsDisclosable(account.accountUserId?.trim(), !maskEmail)) label += ` · seat:${seatSuffix}`;
		}
		return { account, row: { index: index + 1, label, active: index === activeIndex, enabled: account.enabled !== false } };
	});
}

/** The picker needs saved selection and display labels, not a quota poll. */
export async function readV2SwitchAccounts() {
	const pool = await loadAccounts();
	const maskEmail = getCodexTuiMaskEmail(loadPluginConfig());
	return accountRows(pool?.accounts ?? [], pool?.activeIndex, maskEmail).map(({ row, account }) => ({
		...row,
		fingerprint: createUsageAccountFingerprint(account),
	}));
}

/** Format on the server so remote TUIs never need access to credentials. */
export async function readV2Status({ width }: { width: number }) {
	const config = loadPluginConfig();
	const status = getQuotaStatus(config);
	const quotaDisplay = getQuotaDisplay(config);
	const maskEmail = getCodexTuiMaskEmail(config);
	const glyphMode = getCodexTuiGlyphMode(config);
	const snapshot = await readTuiQuotaSnapshot();
	const pool = await loadAccounts();
	// The headers cache is global: project pools seeded from the same accounts
	// share fingerprints, so it cannot attribute a request to this project.
	const servingIndex = !getCurrentProjectRoot() && snapshot?.source === "headers" && isFreshTuiQuotaSnapshot(snapshot)
		? pool?.accounts.findIndex((account) => createUsageAccountFingerprint(account) === snapshot.fingerprint)
		: undefined;
	const owned = snapshot && pool?.accounts.some((account) => createUsageAccountFingerprint(account) === snapshot.fingerprint);
	let quota: CompactQuotaStatus = snapshot && owned
		? { ...snapshot, type: "ready", stale: !isFreshTuiQuotaSnapshot(snapshot) }
		: { type: pool?.accounts.length ? "unavailable" : "missing" };
	const wantsPool = status.screens.some((screen) => screen !== "active");
	const overview = pool?.accounts.length && (wantsPool || quota.type !== "ready" || quota.stale)
		? await loadPoolOverview(join(dirname(getStoragePath()), TUI_QUOTA_OVERVIEW_CACHE_FILE))
		: null;
	const active = pool?.accounts[pool.activeIndex];
	const usage = active && overview?.accounts.find((account) => account.fingerprint === createUsageAccountFingerprint(active));
	if (usage && overview) {
		quota = { type: "ready", limits: usage.limits, stale: !isFreshTuiQuotaSnapshot(overview),
			source: "usage", fetchedAt: overview.fetchedAt, accountIndex: pool ? pool.activeIndex + 1 : undefined,
			accountCount: pool?.accounts.length, accountEmail: active.email, accountLabel: active.accountLabel,
			planType: usage.planType };
	}
	// `width` is the raw terminal width the TUI reported; the formatters apply
	// their own single discount (`maxStatusChars` tiers, `maxOverviewStatusChars`
	// reserve), so it is passed through unadjusted — discounting it again here
	// would shrink the line twice.
	const prefix = status.prefix;
	const reservedChars = displayWidth(prefix);
	const activeText = formatPromptStatusText({ quota, width, reservedChars, quotaDisplay, maskEmail, glyphMode });
	const renderScreen = (screen: (typeof status.screens)[number]): string => {
		if (screen === "active" || !overview) return activeText;
		const format = screen === "resets"
			? formatQuotaResetsStatusLines
			: screen === "credits" ? formatQuotaCreditsStatusLines : formatQuotaOverviewStatusLines;
		return format({
			accounts: toQuotaOverviewAccounts(overview), width, reservedChars, maxRows: status.rows,
			resetsMinUsedPercent: status.resetsMinUsedPercent,
			options: { ...status, names: status.accountNames, mode: quotaDisplay, maskEmail },
		}).join("\n");
	};
	// Like V1, rotate only among screens with something to say: the resets
	// screen is empty until the pool is spent and must not blank the line.
	const rendered = status.screens.map(renderScreen).filter((text) => text.length > 0);
	const current = rendered.length > 0
		? rendered[Math.floor(Date.now() / status.rotateMs) % rendered.length] ?? ""
		: "";
	// Like V1, the prefix names the provider on the first row and the other rows indent under it.
	const text = current ? withStatusPrefix(current.split("\n"), prefix).join("\n") : "";
	return {
		text,
		glyphMode,
		accountStorage: getCurrentProjectRoot() ? "project" as const : "global" as const,
		accounts: accountRows(
			pool?.accounts ?? [], servingIndex !== undefined && servingIndex >= 0 ? servingIndex : pool?.activeIndex, maskEmail,
		).map(({ row }) => row),
		details: formatQuotaDetailsText(quota, Date.now(), { quotaDisplay, maskEmail: getCodexTuiMaskEmailInQuotaDetails(config) }),
		showFor: status.showFor,
	};
}
