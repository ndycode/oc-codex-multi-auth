import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { convertSseToJson } from "../lib/request/response-handler.js";

vi.mock("@opencode-ai/plugin/tool", () => {
	const makeSchema = () => ({
		optional: () => makeSchema(),
		describe: () => makeSchema(),
	});

	const tool = (definition: any) => definition;
	(tool as any).schema = {
		number: () => makeSchema(),
		boolean: () => makeSchema(),
		string: () => makeSchema(),
		array: () => makeSchema(),
		enum: () => makeSchema(),
	};

	return { tool };
});

const transformState = vi.hoisted(() => ({
	requestedCyberAccessProgram: undefined as string | undefined,
}));
const accountState = vi.hoisted(() => ({ refunds: 0 }));

vi.mock("../lib/request/fetch-helpers.js", () => ({
	applyServiceTier: () => undefined,
	extractRequestUrl: (input: any) => (typeof input === "string" ? input : String(input)),
	rewriteUrlForCodex: (url: string) => url,
	transformRequestForCodex: async (init: any) => ({
		updatedInit: init,
		body: { model: transformState.requestedCyberAccessProgram ? "gpt-6-sol" : "gpt-5.1" },
		requestedCyberAccessProgram: transformState.requestedCyberAccessProgram,
	}),
	shouldRefreshToken: () => false,
	refreshAndUpdateToken: async (auth: any) => auth,
	createCodexHeaders: () => new Headers(),
	handleErrorResponse: async (response: Response) => {
		try {
			const body = await response.clone().json();
			const error = body?.error;
			const code = error?.code;
			const type = error?.type;
			const contextType = error?.context?.type;
			if (
				code === "server_is_overloaded" ||
				type === "service_unavailable_error" ||
				contextType === "service_unavailable_error" ||
				(code === "server_error" && type === "server_error")
			) {
				return { response, errorBody: body, retryAsServerError: true };
			}
			if (transformState.requestedCyberAccessProgram) return { response, errorBody: body };
		} catch {
			// Non-JSON responses are irrelevant to this focused retry regression.
		}

		return { response };
	},
	isDeactivatedWorkspaceError: () => false,
	createAbortError: (signal?: AbortSignal | null) => {
		const reason = (signal as any)?.reason;
		if (reason instanceof Error) {
			if (reason.name !== "AbortError") reason.name = "AbortError";
			return reason;
		}
		const err = new Error(typeof reason === "string" && reason.length > 0 ? reason : "Aborted");
		err.name = "AbortError";
		return err;
	},
	isInvalidatedAuthTokenError: (_errorBody: unknown, status?: number) => status === 401,
	resolveUnsupportedCodexFallbackModel: () => undefined,
	isDefaultAutoFallbackModel: () => false,
	pickFallbackChainTarget: () => undefined,
	getUnsupportedCodexModelInfo: () => ({
		isUnsupported: false,
		unsupportedModel: undefined,
		message: undefined,
	}),
	shouldFallbackToGpt52OnUnsupportedGpt53: () => false,
	handleSuccessResponse: async (response: Response) => {
		if (!response.headers.get("content-type")?.includes("text/event-stream")) return response;
		const text = await response.text();
		if (!text.includes('"type":"error"')) {
			return new Response(text, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		}
		return convertSseToJson(new Response(text, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		}), response.headers);
	},
}));

vi.mock("../lib/request/request-transformer.js", () => ({
	applyFastSessionDefaults: <T>(config: T) => config,
}));

vi.mock("../lib/accounts.js", () => {
	class AccountManager {
		private calls = 0;
		private readonly accounts = [
			null,
			{ index: 0, accountId: "account-1", email: "user@example.com" },
			{ index: 1, accountId: "account-2", email: "second@example.com" },
		] as const;

		static async loadFromDisk() {
			return new AccountManager();
		}

		getAccountCount() {
			return 2;
		}

		getCurrentOrNextForFamily() {
			const account = this.accounts[Math.min(this.calls, this.accounts.length - 1)];
			this.calls += 1;
			return account;
		}

		getCurrentOrNextForFamilyHybrid() {
			return this.getCurrentOrNextForFamily();
		}

		getAccountForStrategy() {
			return this.getCurrentOrNextForFamilyHybrid();
		}

		getSelectionExplainability() {
			return [];
		}

		recordSuccess() {}

		recordRateLimit() {}

		recordFailure() {}

		authFailures = 0;

		async incrementAuthFailures() {
			this.authFailures += 1;
			return this.authFailures;
		}

		clearAuthFailures() {
			this.authFailures = 0;
		}

		removeAccountsWithSameRefreshToken() {
			return 1;
		}

		markAccountsWithRefreshTokenCoolingDown() {
			return 1;
		}

	toAuthDetails() {
		return {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		};
	}

	hasRefreshToken(_token: string) {
		return true;
	}

	saveToDiskDebounced() {}

	updateFromAuth() {}

		async saveToDisk() {}

		async flushPendingSave() {}

		disposeShutdownHandler() {}

		markAccountCoolingDown() {}

		markRateLimited() {}

		markRateLimitedWithReason() {}

		consumeToken() { return true; }

		refundToken() {
			accountState.refunds += 1;
		}

		markSwitched() {}

		getMinWaitTimeForFamily() {
			return 1000;
		}

		// The terminal-error diagnostics read the live account list to report how
		// many accounts were never attempted, so this double has to expose it too.
		getAccountsSnapshot() {
			return this.accounts.filter((account) => account !== null);
		}

		shouldShowAccountToast() {
			return false;
		}

		markToastShown() {}
	}

	return {
		AccountManager,
		extractAccountEmail: () => "user@example.com",
		extractAccountId: () => "account-1",
		selectBestAccountCandidate: (candidates: Array<{ accountId: string }>) => candidates[0] ?? null,
		resolveRequestAccountId: (_storedId: string | undefined, _source: string | undefined, tokenId: string | undefined) => tokenId,
		formatAccountLabel: (_account: any, index: number) => `Account ${index + 1}`,
		formatCooldown: (ms: number) => `${ms}ms`,
		formatWaitTime: (ms: number) => `${ms}ms`,
		sanitizeEmail: (email: string) => email,
		parseRateLimitReason: () => "unknown",
		lookupCodexCliTokensByEmail: vi.fn(async () => null),
	};
});

vi.mock("../lib/storage.js", () => ({
	getStoragePath: () => "",
	loadAccounts: async () => null,
	saveAccounts: async () => {},
	withAccountStorageTransaction: async (
		handler: (
			current: null,
			persist: (storage: unknown) => Promise<void>,
		) => Promise<unknown>,
	) => handler(null, async () => {}),
	setStoragePath: () => {},
	exportAccounts: async () => {},
	importAccounts: async () => ({ imported: 0, total: 0 }),
	previewImportAccounts: async () => ({ imported: 0, total: 0, skipped: 0 }),
	createTimestampedBackupPath: () => "/tmp/codex-backup-test.json",
}));

vi.mock("../lib/auto-update-checker.js", () => ({
	checkAndNotify: async () => {},
	checkForUpdates: async () => ({ hasUpdate: false, currentVersion: "4.5.0", latestVersion: null, updateCommand: "" }),
	clearUpdateCache: () => {},
}));

describe("OpenAIAuthPlugin rate-limit retry", () => {
	const envKeys = [
		"CODEX_AUTH_RETRY_ALL_RATE_LIMITED",
		"CODEX_AUTH_RETRY_ALL_MAX_WAIT_MS",
		"CODEX_AUTH_RETRY_ALL_MAX_RETRIES",
		"CODEX_AUTH_TOKEN_REFRESH_SKEW_MS",
		"CODEX_AUTH_RATE_LIMIT_TOAST_DEBOUNCE_MS",
		"CODEX_AUTH_PREWARM",
	] as const;

	const originalEnv: Record<string, string | undefined> = {};
	const pluginDisposers: Array<() => Promise<void>> = [];
	let originalFetch: any;

	const trackPluginDisposal = (plugin: unknown): void => {
		if (
			plugin !== null &&
			typeof plugin === "object" &&
			"dispose" in plugin &&
			typeof plugin.dispose === "function"
		) {
			pluginDisposers.push(() => plugin.dispose());
		}
	};

	beforeEach(() => {
		for (const key of envKeys) originalEnv[key] = process.env[key];

		process.env.CODEX_AUTH_RETRY_ALL_RATE_LIMITED = "1";
		process.env.CODEX_AUTH_RETRY_ALL_MAX_WAIT_MS = "5000";
		process.env.CODEX_AUTH_RETRY_ALL_MAX_RETRIES = "1";
		process.env.CODEX_AUTH_TOKEN_REFRESH_SKEW_MS = "0";
		process.env.CODEX_AUTH_RATE_LIMIT_TOAST_DEBOUNCE_MS = "0";
		process.env.CODEX_AUTH_PREWARM = "0";
		// The credit-protection monitor polls on a self-rescheduling timer and is
		// on by default. Under fake timers `vi.runAllTimersAsync()` drains until no
		// timer remains, and each tick arms the next, so the queue never empties
		// and Vitest aborts at 10000 timers. These tests exercise retry backoff,
		// not quota polling, so switch the poller off for them.
		process.env.CODEX_AUTH_AUTO_PROTECT_CREDITS = "0";
		process.env.CODEX_AUTH_QUOTA_NOTIFICATIONS = "0";

		accountState.refunds = 0;
		vi.useFakeTimers();
		originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as any;
	});

	afterEach(async () => {
		for (const dispose of pluginDisposers.splice(0)) {
			await dispose();
		}
		transformState.requestedCyberAccessProgram = undefined;
		delete process.env.CODEX_AUTH_AUTO_PROTECT_CREDITS;
		delete process.env.CODEX_AUTH_QUOTA_NOTIFICATIONS;
		vi.useRealTimers();
		globalThis.fetch = originalFetch;

		for (const key of envKeys) {
			const value = originalEnv[key];
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}

		vi.restoreAllMocks();
		vi.resetModules();
	});

	it("waits and retries a local throttle without calling it an upstream rate limit", async () => {
		const { AccountManager } = await import("../lib/accounts.js");
		vi.spyOn(AccountManager.prototype, "getSelectionExplainability").mockReturnValue([
			{ index: 0, enabled: true, isCurrentForFamily: true, eligible: false,
				reasons: ["token-bucket-empty"], healthScore: 100, tokensAvailable: 0, lastUsed: 0 },
		]);
		const { OpenAIAuthPlugin } = (await import("../index.js")) as any;
		const client = {
			tui: { showToast: vi.fn() },
			auth: { set: vi.fn() },
		} as any;

		const plugin = await OpenAIAuthPlugin({ client } as any);
		trackPluginDisposal(plugin);

		const getAuth = async () => ({
			type: "oauth" as const,
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
			multiAccount: true,
		});

		const sdk = (await (plugin.auth as any).loader(getAuth, { options: {}, models: {} } as any)) as any;

		const fetchPromise = sdk.fetch("https://example.com", {});
		expect(globalThis.fetch).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1500);

		const response = await fetchPromise;
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
		expect(response.status).toBe(200);
		const notifications = JSON.stringify(client.tui.showToast.mock.calls);
		expect(notifications).toContain("local request throttle");
		expect(notifications).not.toContain("account(s) rate-limited");
	});

	it.each([
		["local throttle", { tokensAvailable: 0 }, 503, "accounts_temporarily_unavailable", "local request throttle"],
		["auth cooldown", { coolingDownUntil: 1000, cooldownReason: "auth-failure" as const }, 503, "accounts_temporarily_unavailable", "cooling down"],
		["upstream limit", { rateLimitedUntil: 1000 }, 429, "all_accounts_rate_limited", "1 enabled account(s)"],
		["upstream quota", { quotaExhaustedUntil: 1000 }, 429, "all_accounts_rate_limited", "quota-exhausted"],
		["mixed upstream and local", { rateLimitedUntil: 1000 }, 503, "accounts_temporarily_unavailable", "local request throttle"],
	])("classifies %s separately from disabled accounts", async (label, block, status, code, detail) => {
		process.env.CODEX_AUTH_RETRY_ALL_RATE_LIMITED = "0";
		const { AccountManager } = await import("../lib/accounts.js");
		const mixed = label === "mixed upstream and local";
		const getSnapshot = AccountManager.prototype.getAccountsSnapshot;
		vi.spyOn(AccountManager.prototype, "getAccountsSnapshot").mockImplementation(function () {
			return getSnapshot.call(this).map((account) => ({ ...account, enabled: mixed || account.index !== 0 }));
		});
		vi.spyOn(AccountManager.prototype, "getSelectionExplainability").mockReturnValue([
			{ index: 0, enabled: mixed, isCurrentForFamily: false, eligible: false,
				reasons: mixed ? ["token-bucket-empty"] : ["disabled"], healthScore: 100, tokensAvailable: mixed ? 0 : 50, lastUsed: 0 },
			{ index: 1, enabled: true, isCurrentForFamily: true, eligible: false,
				reasons: [], healthScore: 100, tokensAvailable: 50, lastUsed: 0, ...block },
		]);
		const { OpenAIAuthPlugin } = await import("../index.js");
		const client = { tui: { showToast: vi.fn() }, auth: { set: vi.fn() } };
		const plugin = await OpenAIAuthPlugin({ client } as unknown as Parameters<typeof OpenAIAuthPlugin>[0]);
		trackPluginDisposal(plugin);
		if (!plugin.auth || !("loader" in plugin.auth) || !plugin.auth.loader) throw new Error("Missing auth loader");
		const sdk = await plugin.auth.loader(async () => ({
			type: "oauth", access: "FAKE_ACCESS", refresh: "FAKE_REFRESH",
			expires: Date.now() + 60_000,
		}), { options: {}, models: {} } as Parameters<typeof plugin.auth.loader>[1]);
		const fetcher = sdk as { fetch: (url: string, init: RequestInit) => Promise<Response> };
		const response = await fetcher.fetch("https://example.com", {});
		const body = await response.json();
		expect(response.status).toBe(status);
		expect(body.error.code).toBe(code);
		expect(body.error.message).toContain(detail);
		if (!mixed) expect(body.error.message).toContain("1 configured account(s) are disabled");
		expect(body.error.message).not.toContain("All 2 account(s) are rate-limited");
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it("rejects with a named AbortError when the caller aborts mid retry-wait (#176)", async () => {
		const { OpenAIAuthPlugin } = (await import("../index.js")) as any;
		const client = {
			tui: { showToast: vi.fn() },
			auth: { set: vi.fn() },
		} as any;

		const plugin = await OpenAIAuthPlugin({ client } as any);
		trackPluginDisposal(plugin);
		const getAuth = async () => ({
			type: "oauth" as const,
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
			multiAccount: true,
		});
		const sdk = (await (plugin.auth as any).loader(getAuth, { options: {}, models: {} } as any)) as any;

		// All accounts are rate-limited, so the request enters sleepWithCountdown
		// (getMinWaitTimeForFamily=1000) BEFORE any fetch. Abort mid-wait.
		const controller = new AbortController();
		const fetchPromise = sdk.fetch("https://example.com", { signal: controller.signal });
		const assertion = expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" });

		// Let the wait begin, then abort with an explicit reason and drain timers.
		await vi.advanceTimersByTimeAsync(10);
		expect(globalThis.fetch).not.toHaveBeenCalled();
		controller.abort(new Error("client cancelled"));
		await vi.advanceTimersByTimeAsync(2000);

		await assertion;
		// The abort short-circuited the wait: no upstream request was issued.
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it.each([
		[
			"code + type overload payload",
			{
				type: "error",
				sequence_number: 2,
				error: {
					type: "service_unavailable_error",
					code: "server_is_overloaded",
					message: "Our servers are currently overloaded. Please try again later.",
					param: null,
				},
			},
		],
		[
			"type-only overload payload",
			{
				type: "error",
				sequence_number: 2,
				error: {
					type: "service_unavailable_error",
					message: "Our servers are currently overloaded. Please try again later.",
				},
			},
		],
	])("retries when the upstream returns %s", async (_label, overloadPayload) => {
		const { OpenAIAuthPlugin } = (await import("../index.js")) as any;
		const client = {
			tui: { showToast: vi.fn() },
			auth: { set: vi.fn() },
		} as any;

		const plugin = await OpenAIAuthPlugin({ client } as any);
		trackPluginDisposal(plugin);

		const getAuth = async () => ({
			type: "oauth" as const,
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
			multiAccount: true,
		});

		const sdk = (await (plugin.auth as any).loader(getAuth, { options: {}, models: {} } as any)) as any;
		const fetchMock = vi.mocked(globalThis.fetch);
		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify(overloadPayload),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(new Response("ok", { status: 200 }));

		const fetchPromise = sdk.fetch("https://example.com", {});
		expect(fetchMock).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1500);
		expect(fetchMock).toHaveBeenCalled();

		await vi.runAllTimersAsync();
		expect(fetchMock).toHaveBeenCalledTimes(2);

		const response = await fetchPromise;
		expect(response.status).toBe(200);
	});

	it("retries when the upstream returns a live server_error payload", async () => {
		const { OpenAIAuthPlugin } = (await import("../index.js")) as any;
		const client = {
			tui: { showToast: vi.fn() },
			auth: { set: vi.fn() },
		} as any;

		const plugin = await OpenAIAuthPlugin({ client } as any);
		trackPluginDisposal(plugin);

		const getAuth = async () => ({
			type: "oauth" as const,
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
			multiAccount: true,
		});

		const sdk = (await (plugin.auth as any).loader(getAuth, { options: {}, models: {} } as any)) as any;
		const fetchMock = vi.mocked(globalThis.fetch);
		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						sequence_number: 2,
						error: {
							type: "server_error",
							code: "server_error",
							message: "The server had an error processing your request.",
							param: null,
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(new Response("ok", { status: 200 }));

		const fetchPromise = sdk.fetch("https://example.com", {});
		expect(fetchMock).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1500);
		expect(fetchMock).toHaveBeenCalled();

		await vi.runAllTimersAsync();
		expect(fetchMock).toHaveBeenCalledTimes(2);

		const response = await fetchPromise;
		expect(response.status).toBe(200);
	});

	it("fails over to the next account when one returns a 401 token-invalidated error", async () => {
		const { OpenAIAuthPlugin } = (await import("../index.js")) as any;
		const client = {
			tui: { showToast: vi.fn() },
			auth: { set: vi.fn() },
		} as any;

		const plugin = await OpenAIAuthPlugin({ client } as any);
		trackPluginDisposal(plugin);

		const getAuth = async () => ({
			type: "oauth" as const,
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
			multiAccount: true,
		});

		const sdk = (await (plugin.auth as any).loader(getAuth, { options: {}, models: {} } as any)) as any;
		const fetchMock = vi.mocked(globalThis.fetch);
		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: {
							message:
								"Your authentication token has been invalidated. Please try signing in again.",
						},
					}),
					{ status: 401, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(new Response("ok", { status: 200 }));

		const fetchPromise = sdk.fetch("https://example.com", {});

		await vi.runAllTimersAsync();

		const response = await fetchPromise;
		// The first account's 401 must trigger rotation to the second account
		// rather than bubbling the 401 straight back (issue #171).
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(response.status).toBe(200);
	});
	describe("Daybreak access program", () => {
		const sse = (program: string | null) =>
			new Response(
				`data: ${JSON.stringify({ type: "response.created", response: { model: "gpt-6-sol", access_programs: program ? { cyber: program } : null } })}\n\n` +
					`data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6-sol" } })}\n\n`,
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);

		const loadFetcher = async () => {
			const { OpenAIAuthPlugin } = await import("../index.js");
			const client = { tui: { showToast: vi.fn() }, auth: { set: vi.fn() } };
			const plugin = await OpenAIAuthPlugin({ client } as unknown as Parameters<typeof OpenAIAuthPlugin>[0]);
		trackPluginDisposal(plugin);
			if (!plugin.auth || !("loader" in plugin.auth) || !plugin.auth.loader) throw new Error("Missing auth loader");
			const sdk = await plugin.auth.loader(async () => ({
				type: "oauth" as const,
				access: "a",
				refresh: "r",
				expires: Date.now() + 60_000,
			}), { options: {}, models: {} } as Parameters<typeof plugin.auth.loader>[1]);
			return sdk as { fetch: (url: string, init: RequestInit) => Promise<Response> };
		};

		it("moves to the next account when the backend silently downgrades to standard", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockResolvedValueOnce(sse("standard")).mockResolvedValueOnce(sse("daybreak_blue"));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(text).toContain('"cyber":"daybreak_blue"');
		});

		it("fails with access_program_not_enabled when no account serves the program", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockImplementation(async () => sse("standard"));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(response.status).toBe(403);
			const body = await response.json();
			expect(body.error.code).toBe("access_program_not_enabled");
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("rotates when the first response disconnects before verification", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock
				.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
					start(controller) {
						controller.error(new Error("socket reset"));
					},
				}), { status: 200, headers: { "content-type": "text/event-stream" } }))
				.mockResolvedValueOnce(sse("daybreak_blue"));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(response.status).toBe(200);
		});

		it("detects a plain-JSON downgrade instead of forwarding it", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock
				.mockResolvedValueOnce(new Response(JSON.stringify({
					model: "gpt-6-sol",
					access_programs: { cyber: "standard" },
				}), { status: 200, headers: { "content-type": "application/json" } }))
				.mockResolvedValueOnce(sse("daybreak_blue"));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(response.status).toBe(200);
		});

		it("preserves a terminal stream error instead of treating it as unverifiable", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockImplementation(async () => new Response(
				'data: {"type":"error","error":{"message":"contract error","code":"test_code"}}\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(response.status).toBe(502);
			const body = await response.json();
			expect(body.error).toMatchObject({ message: "contract error", code: "test_code" });
		});

		it("rotates a retryable terminal server error to the next account", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock
				.mockResolvedValueOnce(new Response(
					'data: {"type":"error","error":{"message":"overloaded","type":"server_error","code":"server_error"}}\n\n',
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				))
				.mockResolvedValueOnce(sse("daybreak_blue"));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(response.status).toBe(200);
		});

		it("preserves a flat upstream overload error when retries exhaust accounts", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockImplementation(async () => new Response(
				'data: {"type":"error","code":"server_is_overloaded","message":"upstream overloaded"}\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(response.status).toBe(502);
			const body = await response.json();
			expect(body.error).toMatchObject({ code: "server_is_overloaded", message: "upstream overloaded" });
		});

		it("refunds the local request token when the caller aborts during verification", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
				start() {
					// Never emits: the caller aborts while the first-event peek is pending.
				},
			}), { status: 200, headers: { "content-type": "text/event-stream" } }));

			const controller = new AbortController();
			const fetchPromise = sdk.fetch("https://example.com", { signal: controller.signal });
			await vi.advanceTimersByTimeAsync(2_000);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			controller.abort();
			await expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" });
			expect(accountState.refunds).toBe(1);
		});

		it("returns a model-level Daybreak refusal without trying other accounts", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockImplementation(async () => new Response(
				JSON.stringify({ detail: "Daybreak isn't available for this model. Turn off Daybreak or choose another model." }),
				{ status: 403, headers: { "content-type": "application/json" } },
			));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(response.status).toBe(403);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("forwards a matching Daybreak response unchanged", async () => {
			transformState.requestedCyberAccessProgram = "daybreak_blue";
			const sdk = await loadFetcher();
			const fetchMock = vi.mocked(globalThis.fetch);
			fetchMock.mockReset();
			fetchMock.mockResolvedValueOnce(sse("daybreak_blue"));

			const fetchPromise = sdk.fetch("https://example.com", {});
			await vi.runAllTimersAsync();
			const response = await fetchPromise;

			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(await response.text()).toContain("response.completed");
		});
	});
});
