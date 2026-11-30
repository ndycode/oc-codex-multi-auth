import type { ManagedAccount, AccountManager } from "./accounts.js";
import type { ModelFamily } from "./prompts/codex.js";
import { createLogger } from "./logger.js";
import {
	getHealthTracker,
	getTokenTracker,
} from "./rotation.js";
import { getQuotaKey, isQuotaExhausted } from "./accounts/rate-limits.js";

const log = createLogger("parallel-probe");

export interface ProbeCandidate {
	account: ManagedAccount;
	controller: AbortController;
}

export interface ProbeResult<T> {
	type: "success" | "failure";
	account: ManagedAccount;
	response?: T;
	error?: Error;
}

export interface ParallelProbeOptions {
	maxConcurrency: number;
	timeoutMs: number;
}

/**
 * Get top N candidates ranked by hybrid score WITHOUT mutating AccountManager state.
 * Uses the manager's readonly live accounts when available and ranks by health + tokens + freshness.
 */
export function getTopCandidates(
	accountManager: AccountManager,
	modelFamily: ModelFamily,
	model: string | null,
	maxCandidates: number,
): ManagedAccount[] {
	if (maxCandidates <= 0) return [];
	// Selection is read-only: expired reset stamps already fail the `now < reset`
	// comparison, so the old clone-then-clear snapshot work could not affect the
	// answer. Real managers expose their live readonly array; the snapshot
	// fallback keeps small test doubles and external implementations working.
	const readonlySource = accountManager as AccountManager & {
		getAccountsReadonly?: () => readonly ManagedAccount[];
	};
	const accounts =
		readonlySource.getAccountsReadonly?.() ?? accountManager.getAccountsSnapshot();
	if (accounts.length === 0) return [];

	const quotaKey = model ? `${modelFamily}:${model}` : modelFamily;
	const baseQuotaKey = getQuotaKey(modelFamily);
	const modelQuotaKey = model ? getQuotaKey(modelFamily, model) : undefined;
	const healthTracker = getHealthTracker();
	const tokenTracker = getTokenTracker();
	const now = Date.now();
	const limit = Math.floor(maxCandidates);
	const top: Array<{ score: number; account: ManagedAccount }> = [];

	for (const account of accounts) {
		if (account.enabled === false) continue;
		if (account.coolingDownUntil !== undefined && account.coolingDownUntil > now) continue;
		if (isQuotaExhausted(account, now)) continue;

		const resetTimes = account.rateLimitResetTimes;
		const modelReset = modelQuotaKey ? resetTimes[modelQuotaKey] : undefined;
		if (modelReset !== undefined && now < modelReset) continue;
		const baseReset = resetTimes[baseQuotaKey];
		if (baseReset !== undefined && now < baseReset) continue;

		const health = healthTracker.getScore(account.index, quotaKey);
		const tokens = tokenTracker.getTokens(account.index, quotaKey);
		const hoursSinceUsed = (now - account.lastUsed) / (1000 * 60 * 60);
		const score = health * 2 + tokens * 5 + hoursSinceUsed * 2.0;

		// maxCandidates is normally one or two. Inserting only winners preserves
		// the old stable descending sort order without allocating metric objects,
		// an availability array, a scored array, or a full O(n log n) sort.
		let position = top.length;
		while (position > 0 && (top[position - 1]?.score ?? -Infinity) < score) {
			position -= 1;
		}
		if (position >= limit) continue;
		top.splice(position, 0, { score, account });
		if (top.length > limit) top.pop();
	}

	return top.map((entry) => entry.account);
}

interface ProbeOutcome<T> {
	ok: boolean;
	response?: T;
	error?: Error;
}

/**
 * Probe accounts in parallel with first-success-wins racing.
 * Immediately aborts losing candidates when a winner is found.
 *
 * Each probe runs on its own AbortController linked to the candidate's
 * controller (winner-loser aborts flow through) and bounded by
 * `options.timeoutMs`: a hung probe rejects on timeout even if it ignores
 * the abort signal. `options.maxConcurrency` caps how many probes are in
 * flight — waiting candidates only launch when a slot frees, so the cap is
 * a real limit rather than a scheduling hint. A probe resolving to
 * `null`/`undefined` counts as a failure: an empty response must not win
 * the race and bypass the success gate downstream relies on.
 */
export async function probeAccountsInParallel<T>(
	candidates: ProbeCandidate[],
	probeFn: (account: ManagedAccount, signal: AbortSignal) => Promise<T>,
	options: Partial<ParallelProbeOptions> = {},
): Promise<ProbeResult<T> | null> {
	// Sparse/malformed entries cannot race at all — a lone `undefined` in the
	// array used to skip the single-candidate guard and then reject the whole
	// probe through an unguarded destructure.
	const valid = candidates.filter(
		(c): c is ProbeCandidate => !!c && !!c.account && !!c.controller,
	);
	if (valid.length === 0) {
		return null;
	}

	const timeoutMs =
		typeof options.timeoutMs === "number" &&
		Number.isFinite(options.timeoutMs) &&
		options.timeoutMs > 0
			? Math.floor(options.timeoutMs)
			: undefined;

	const runProbe = async (candidate: ProbeCandidate): Promise<ProbeOutcome<T>> => {
		const probeController = new AbortController();
		const linkAbort = (): void => {
			probeController.abort(candidate.controller.signal.reason);
		};
		if (candidate.controller.signal.aborted) {
			linkAbort();
		} else {
			candidate.controller.signal.addEventListener("abort", linkAbort, {
				once: true,
			});
		}

		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		let timeoutPromise: Promise<never> | undefined;
		if (timeoutMs !== undefined) {
			const timeoutError = new Error(
				`Account probe timed out after ${timeoutMs}ms`,
			);
			timeoutError.name = "ProbeTimeoutError";
			timeoutPromise = new Promise<never>((_, reject) => {
				timeoutId = setTimeout(() => {
					// Abort first so a signal-respecting probe unwinds promptly;
					// the rejection below bounds even a probe that ignores it.
					probeController.abort(timeoutError);
					reject(timeoutError);
				}, timeoutMs);
			});
			// Once this probe has settled nobody races the timer anymore —
			// swallow a late fire so it cannot surface unhandled.
			timeoutPromise.catch(() => {});
		}

		try {
			const probePromise = probeFn(candidate.account, probeController.signal);
			const response = await (timeoutPromise
				? Promise.race([probePromise, timeoutPromise])
				: probePromise);
			if (response === null || response === undefined) {
				return {
					ok: false,
					error: new Error("Account probe returned an empty response"),
				};
			}
			return { ok: true, response };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error : new Error(String(error)),
			};
		} finally {
			if (timeoutId !== undefined) clearTimeout(timeoutId);
			candidate.controller.signal.removeEventListener("abort", linkAbort);
		}
	};

	if (valid.length === 1) {
		const candidate = valid[0];
		if (!candidate) return null;
		const outcome = await runProbe(candidate);
		if (outcome.ok) {
			return {
				type: "success",
				account: candidate.account,
				response: outcome.response,
			};
		}
		return {
			type: "failure",
			account: candidate.account,
			error: outcome.error ?? new Error("Account probe failed"),
		};
	}

	log.debug(`Probing ${valid.length} accounts in parallel`);

	const rawConcurrency = options.maxConcurrency;
	const maxConcurrency =
		typeof rawConcurrency === "number" && Number.isFinite(rawConcurrency)
			? Math.max(1, Math.floor(rawConcurrency))
			: valid.length;

	return new Promise<ProbeResult<T> | null>((resolve) => {
		let settled = false;
		let launched = 0;
		let settledCount = 0;
		let nextIndex = 0;

		const finish = (result: ProbeResult<T> | null): void => {
			if (settled) return;
			settled = true;
			resolve(result);
		};

		const launchNext = (): void => {
			while (
				!settled &&
				launched - settledCount < maxConcurrency &&
				nextIndex < valid.length
			) {
				const candidate = valid[nextIndex];
				if (!candidate) break;
				nextIndex++;
				launched++;
				void runProbe(candidate).then((outcome) => {
					settledCount++;
					if (settled) return;
					if (outcome.ok) {
						const winner: ProbeResult<T> = {
							type: "success",
							account: candidate.account,
							response: outcome.response,
						};
						log.debug(
							`Parallel probe succeeded with account ${candidate.account.index + 1}`,
						);
						for (const c of valid) {
							if (c !== candidate) {
								c.controller.abort();
							}
						}
						finish(winner);
						return;
					}
					if (settledCount === valid.length) {
						finish(null);
						return;
					}
					launchNext();
				});
			}
		};

		launchNext();
	});
}

export function createProbeCandidates(accounts: ManagedAccount[]): ProbeCandidate[] {
	return accounts.map((account) => ({
		account,
		controller: new AbortController(),
	}));
}
