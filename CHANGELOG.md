# Changelog

All notable changes to this project are documented in this file.
Dates use ISO format (`YYYY-MM-DD`).

This repository's current stable release line is `6.x`. Full release notes live in [`docs/releases/`](docs/releases/). Conventions: entry headings are `## [x.y.z] - YYYY-MM-DD`; section headings come from `Added`, `Changed`, `Fixed`, `Removed`, `Security`, `Internal`, and `Notes`; issue and pull-request references link as `[#N](https://github.com/ndycode/oc-codex-multi-auth/pull/N)`.

## [6.35.1] - 2026-12-27

The installer now respects an absolute `XDG_CONFIG_HOME` when writing OpenCode config files, and the custom rotation worker runs hidden on Windows without flashing a console window.
[Full notes](docs/releases/v6.35.1.md).

## [6.35.0] - 2026-12-12

GPT-6.3 Astra and the `persistent` reasoning effort are available, OpenCode V2 gets `/codex-switch`, and Codex OAuth connections default image generation to the subscription. The templates now cover 15 base models and 84 variants.
[Full notes](docs/releases/v6.35.0.md).

## [6.34.1] - 2026-12-01

Plugin entrypoints now load the runtime graph lazily. Request shaping uses copy-on-write payloads, shared prompt resolution work, cached backoff keys, and batched SSE decoding.
[Full notes](docs/releases/v6.34.1.md).

## [6.34.0] - 2026-11-30

Daybreak access programs can now be requested on mainline models with a `-daybreak` model ID or the `cyberAccessProgram` option. The request sends `access_programs.cyber`, uses a separate `<model>-daybreak` pool key, checks the echoed program before forwarding, rotates after a silent downgrade, and stays on the requested model.
[Full notes](docs/releases/v6.34.0.md).

## [6.33.0] - 2026-11-18

GPT-6.2 Astra and Sol now have canonical model IDs, aliases, reasoning efforts, prompt and request shaping, fallback chains, and entries in both OpenCode templates. The catalog now covers 14 base models and 77 variants.
[Full notes](docs/releases/v6.33.0.md).

## [6.32.0] - 2026-11-13

OpenCode V2 can route eligible Codex subscription image generation and editing through the host's native image provider, including `gpt-image-2`, while preserving the selected connection and keeping API-key routing unchanged.
[Full notes](docs/releases/v6.32.0.md).

## [6.31.0] - 2026-11-04

`quotaStatus.prefix` puts a label before the quota status line, for example `"OpenAI "`, so it reads clearly next to other providers' lines. Later rows indent under it, and it works in OpenCode V1 and V2. The prefix's display columns come out of the line's width budget, the line hides when nothing fits, and terminal control characters are stripped.
[Full notes](docs/releases/v6.31.0.md).

## [6.30.0] - 2026-10-31

GPT-6.1 Terra (`gpt-6.1-terra`) with `low`, `medium`, `high`, `xhigh`, `max`, and `ultra` efforts. It has its own model family and prompt cache (and no auto-fallback chain), uses responses-lite, and ships in both config templates with a `low` default. The catalog now covers 12 bases and 65 variants.
[Full notes](docs/releases/v6.30.0.md).

## [6.29.0] - 2026-10-11

Custom rotation policies: `rotationStrategy: "custom"` runs a user-supplied `.mjs` `select` module in a bounded child process (four-way concurrency cap, 1 MiB input, 64 KiB output, one-second selection deadline) with environment and preload stripped. Policies validate offline through `scripts/rotation-validate.js` against scenario fixtures, feed account-scoped quota observations into host eligibility, and ship a `/rotation` package export for the policy contract.
[Full notes](docs/releases/v6.29.0.md).

## [6.28.0] - 2026-10-06

`codex-enable` (25th registered tool) re-enables a disabled account by index or picker, strips the auto-disable marker, clears its auth-failure cooldown, and reloads the cached manager — concurrent enables serialize through the shared load slot so installs land in commit order, and a rejected in-flight load no longer blocks the reload. `codex-health` and `codex-refresh` accept `includeDisabled` to validate credentials without re-enabling.
[Full notes](docs/releases/v6.28.0.md).

## [6.27.0] - 2026-10-02

`spendCredits` (or `CODEX_AUTH_SPEND_CREDITS=1`, default off) opts the rotation in to spending Codex credit balances once every account entitled to the model is out of plan quota. Credit candidates respect `modelAccountPools` strict/preferred pools and are ordered by largest balance; balances come from `/wham/usage` and are refreshed by `x-codex-credits-*` response headers. A refused credits turn is parked until the quota reset (default 10 minutes), a toast announces when a request is running on paid credits, and the TUI status rotation gains a `credits` screen listing funded accounts.
[Full notes](docs/releases/v6.27.0.md).

## [6.26.0] - 2026-09-30

Support for `gpt-6.1-sol`, the new default model in the OpenAI Codex catalog (openai/codex PR #49318, 2026-09-29): normalization with a bare `gpt-6.1` alias, its own model family and instruction slug, responses-lite request shaping, low–ultra reasoning variants in the shipped `modern`/`legacy` catalogs (now 11 bases / 59 selectors), and default fallback-chain coverage between `gpt-6-astra` and `gpt-6-sol`.
[Full notes](docs/releases/v6.26.0.md).

## [6.25.2] - 2026-09-28

Credential writes no longer leak an open handle when an fsync wedges past the write deadline or `close()` stays pending after `sync()` resolves — the abandoned handle is closed under a bound or handed back so the caller retries the temp-file unlink when the fd releases, instead of leaving a token-bearing `.tmp` behind.
[Full notes](docs/releases/v6.25.2.md).

## [6.25.1] - 2026-09-28

The standalone `limits` report now reads the plugin's last readings by default — no upstream calls unless `--refresh` is passed — sorts accounts by account, usage, or reset time with `--sort`, names the Business workspace each seat belongs to, and prints readable percentages, renewal times, and plan lines for large pools.
[Full notes](docs/releases/v6.25.1.md).

## [6.25.0] - 2026-09-28

Same code as 6.25.1, which replaced it six minutes later with only a version change.
[Full notes](docs/releases/v6.25.0.md).

## [6.24.0] - 2026-09-25

OpenCode V2 (2.0.16+) is now supported, with the same account pool, Codex routing, account tools and quota status bar. See the README for setup. The installer's new `--v2` flag registers the plugin but will not touch an existing `opencode.jsonc` or V1 `plugin` entries.
[Full notes](docs/releases/v6.24.0.md).

## [6.23.0] - 2026-09-23

GPT-6 Sol (`gpt-6-sol`) and GPT-6 Luna (`gpt-6-luna`) are now supported and ship in the config templates. Turn off their auto-fallback with `CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK=1`.
[Full notes](docs/releases/v6.23.0.md).

## [6.22.0] - 2026-09-22

The credential store is now snapshotted before every significant write, landing in `backups/codex-credential-snapshot-*.json` (mode `0600` on POSIX only). Best-effort: a failed snapshot only warns and the write still goes through. Configurable retention via `credentialSnapshotsMaxCount` (default 10), disable with `credentialSnapshots: false`.
[Full notes](docs/releases/v6.22.0.md).

## [6.21.0] - 2026-09-15

The plugin now reloads live account state when another process (or window) changes the accounts file, no restart needed.
[Full notes](docs/releases/v6.21.0.md).

## [6.20.0] - 2026-09-14

Requests now fall back to a cheaper model when every account is quota-blocked upstream, instead of waiting or failing with 429, but local cooldowns never trigger it and strict pools still refuse it. Configurable via `unsupportedCodexFallbackChain`, opt out per family with `CODEX_AUTH_DISABLE_*_AUTO_FALLBACK=1`.
[Full notes](docs/releases/v6.20.0.md).

## [6.19.0] - 2026-09-08

The compact status line now shows which day a quota resets, e.g. `Tue 02:25` or `Sep 15 02:25`, instead of just a bare time.
[Full notes](docs/releases/v6.19.0.md).

## [6.18.0] - 2026-09-04

Paid Credits are now protected when your subscription quota is spent: accounts are polled every 30 minutes and rotation skips an exhausted one before it can burn Credits, but usage-endpoint errors fail open, so run `codex-limits` for immediate protection. On by default, opt out with `autoProtectCredits: false` or `CODEX_AUTH_AUTO_PROTECT_CREDITS=0`.
[Full notes](docs/releases/v6.18.0.md).

## [6.17.0] - 2026-09-04

GPT-6 Astra (`gpt-6-astra`) is now supported, with efforts `low` through `ultra`, and ships in the config templates. It's opt-in, neither `gpt-5` nor the plugin default resolves to it. Accounts outside the rollout auto-fall back through `gpt-6-astra → gpt-5.6-sol → gpt-5.6-terra → gpt-5.6-luna → gpt-5.5 → gpt-5.2`, or disable with `CODEX_AUTH_DISABLE_GPT6_AUTO_FALLBACK=1`.
[Full notes](docs/releases/v6.17.0.md).

## [6.16.0] - 2026-09-03

New OAuth method `Codex OAuth (Open URL Manually)`: binds the callback listener first and prints the login URL instead of opening a browser, handy for SSH with `-L 1455:localhost:1455`. The default browser login also no longer gives up if a browser can't launch, it now prints the URL and keeps waiting.
[Full notes](docs/releases/v6.16.0.md).

## [6.15.0] - 2026-08-31

Desktop quota notifications for macOS. Turn on with `quotaNotifications.enabled: true` (or `CODEX_AUTH_QUOTA_NOTIFICATIONS=1`); the plugin polls accounts and alerts via Notification Center when the 5-hour or weekly quota crosses 25%, 10%, or 0%. `notifyEveryCheck: true` alerts after every poll, `thresholds: []` turns alerts off, `intervalMs` defaults to 30 minutes with a 30-second floor. Off by default, macOS only.
[Full notes](docs/releases/v6.15.0.md).

## [6.14.4] - 2026-08-30

The manual OAuth paste flow (`Codex OAuth (Manual URL Paste)`) could mangle or drop the authorization code: spaces, backslashes, and `..` segments in the code were corrupted by `new URL()` normalization, and some valid inputs (like a bare `code:state` colon, or a `state=` value, or a `#value` fragment) lost the code entirely. Parsing no longer relies on `new URL()` for these cases. A callback pasted without its scheme (e.g. `127.0.0.1:1455/auth/callback?code=...`) is now parsed correctly too.
[Full notes](docs/releases/v6.14.4.md).

## [6.14.3] - 2026-08-27

An unbounded quota-reset header (from the backend, an intermediary, or a configured `OPENAI_BASE_URL` gateway) could take an account out of rotation permanently, in one measured case for 127 years. Implausible reset times are now rejected instead of accepted, since a garbled header says nothing about the real recovery time.
[Full notes](docs/releases/v6.14.3.md).

## [6.14.2] - 2026-08-25

Pool-exhaustion diagnostics could contradict themselves and undercount Business seats, because the account identity they were keyed on could rotate mid-request via refresh tokens. Counting now uses stable identity instead.
[Full notes](docs/releases/v6.14.2.md).

## [6.14.1] - 2026-08-25

A rate-limited strict model pool answered `503` with no retry hint instead of `429` with `Try again in <time>`, because the pool lookup matched accounts by raw account id instead of the seat identity routing actually uses.
[Full notes](docs/releases/v6.14.1.md).

## [6.14.0] - 2026-08-21

`OPENAI_BASE_URL` is now honored for ChatGPT OAuth requests, but only when `CODEX_AUTH_ALLOW_OPENAI_BASE_URL=1` is set. Remote gateways require HTTPS, only literal loopback addresses (never `localhost`) can use plain HTTP, URLs with credentials, a query string or a fragment are rejected, redirects are not followed, and a rejected value fails loudly instead of silently falling back.
[Full notes](docs/releases/v6.14.0.md).

## [6.13.0] - 2026-08-18

Business workspace seats are now separate identities. Each seat gets its own `accountUserId`, used for identity, dedup, model-pool routing, quota, and diagnostics. Older records are backfilled automatically where their token still decodes.
[Full notes](docs/releases/v6.13.0.md).

## [6.12.1] - 2026-08-12

A pool change that had already saved to disk could be reported as a fatal lock error, most often on Windows where an antivirus scanner or the search indexer holds the lock directory open. Release failures are now just a warning, since the config was already saved; a leftover lock directory is reclaimed as stale within ten seconds. Reported by @AceRothstein71.
[Full notes](docs/releases/v6.12.1.md).

## [6.12.0] - 2026-08-08

Model account pools can now route strictly, so a pool only matches its own assigned accounts instead of falling back to others.
[Full notes](docs/releases/v6.12.0.md).

## [6.11.4] - 2026-08-04

An account with no weekly quota left kept getting retried on every prompt, failing and rotating away each time instead of being remembered as spent. The plugin now reads the quota headers the backend already sends on every response, not just when a request fails. Windows the plan has switched off no longer block an account that still has quota. Reported by @Grelo4ka.
[Full notes](docs/releases/v6.11.4.md).

## [6.11.3] - 2026-08-02

A successful `opencode auth login` could add an account that was already disabled, annotated with a re-auth note listing all four required OAuth scopes as missing, which is what happens when scope metadata is absent rather than actually denied. Enforcement now only fires when the granted scope is genuinely known; an explicit partial grant still disables the account. Accounts wrongly disabled by 6.11.2 are automatically re-enabled and their note cleared on next load; accounts you disabled by hand stay disabled. Reported by @Grelo4ka.
[Full notes](docs/releases/v6.11.3.md).

## [6.11.2] - 2026-07-31

`warm` no longer fails every account with `HTTP 400`. The request body was missing a `content-type` header, so the backend rejected it before ever reading the model. Reported by @Grelo4ka.
[Full notes](docs/releases/v6.11.2.md).

## [6.11.1] - 2026-07-30

`warm` no longer fails every account with `HTTP 400`, from two separate causes. It was pinned to `gpt-5.4`, which isn't in the shipped catalog; the entry point is now `gpt-5.5`. An entitlement `400` also now falls back through the chain (`gpt-5.5` → `gpt-5.4` → `gpt-5.4-mini` → `gpt-5.4-nano`) instead of dead-ending, and warm failures report the real upstream error message. Reported by @Grelo4ka.
[Full notes](docs/releases/v6.11.1.md).

## [6.11.0] - 2026-07-28

A cache-only `update` command and provider-preserving `install --plugin-only` mode. Updating no longer needs the provider/model installer, and update notifications now recommend the config-safe command. Thanks @lubshad.
[Full notes](docs/releases/v6.11.0.md).

## [6.10.1] - 2026-07-23

Account verification no longer bricks accounts by consuming single-use refresh tokens without saving the rotation. `codex-health`, `codex-doctor --fix`, and `codex-refresh` now persist the rotated credential before reporting, so verified accounts don't come back as `refresh_token_reused`. Contributed by @lubshad.
[Full notes](docs/releases/v6.10.1.md).

## [6.10.0] - 2026-07-20

New `accountToasts` config field (default `true`, env override `CODEX_AUTH_ACCOUNT_TOASTS=0`) turns off just the `Using <account> (N/N)` toast shown when the plugin selects or rotates accounts. `CODEX_AUTH_TOAST_DURATION_MS` still has a 1000 ms floor. Warning and error toasts still show, and the setting survives upgrades. Reported by @aic0d3r.
[Full notes](docs/releases/v6.10.0.md).

## [6.9.1] - 2026-07-18

`gpt-5.6-sol` was still rejected through the plugin after the 6.8.2 fix. The GPT-5.6 tiers now present the host (opencode) identity by default instead of the Codex CLI identity, since some accounts fail sol entitlement checks under the Codex CLI identity. `CODEX_AUTH_CLIENT_IDENTITY=codex|opencode` (alias `host`) forces one identity for all models.
[Full notes](docs/releases/v6.9.1.md).

## [6.9.0] - 2026-07-17

New `modelAccountPools` config field pins a model to a preferred set of accounts (e.g. keep `gpt-5.6-sol` on just the accounts inside the Sol preview) instead of burning rotation attempts on accounts that will reject it. Falls back to the general pool if every preferred account is unavailable. Contributed by @lubshad.
[Full notes](docs/releases/v6.9.0.md).

## [6.8.2] - 2026-07-16

`gpt-5.6-sol` was rejected through the plugin while working fine in the Codex CLI/TUI for the same account. Requests now carry a Codex CLI `User-Agent` (`codex_cli_rs/<version> (<os>; <arch>)`), opt out with `CODEX_AUTH_DISABLE_CODEX_USER_AGENT=1` and override the version with `CODEX_AUTH_CLIENT_VERSION`. The plugin also no longer pins the `openai-organization` header by default, since it isn't sent by upstream Codex and could shift entitlement checks to the wrong workspace; restore it with `CODEX_AUTH_SEND_ORGANIZATION_HEADER=1`. Follow-up to the 6.8.1 fix, still needs verification by an affected preview account.
[Full notes](docs/releases/v6.8.2.md).

## [6.8.1] - 2026-07-15

`gpt-5.6-sol` (and the other 5.6 tiers) no longer hard-fail with "model not supported" for accounts outside the GPT-5.6 preview. They're now on the same auto-fallback path as `gpt-5.5`/`gpt-5-codex`, degrading `sol` -> `terra` -> `luna` -> `gpt-5.5` as documented. Opt out with `CODEX_AUTH_DISABLE_GPT56_AUTO_FALLBACK=1`. Bare `gpt-5.6` now resolves to `gpt-5.6-sol` in custom fallback chains too.
[Full notes](docs/releases/v6.8.1.md).

## [6.8.0] - 2026-07-14

New `codex-reset` tool: view banked Codex rate-limit reset credits and redeem one to clear current usage windows, the same thing the Codex desktop app, IDE extensions, and Codex CLI `/usage` screen let you do, now available to this plugin's users too (Linux users especially). Redeeming is irreversible: `action="consume"` only issues the request when `confirm=true`, otherwise it just previews. The listing path is verified live; the redeem path is tested against a mock but not yet a live redemption.
[Full notes](docs/releases/v6.8.0.md).

## [6.7.1] - 2026-07-10

**Action needed:** GPT-5.6 requests fail with `HTTP 400` on 6.7.0, upgrade now if you use `gpt-5.6-sol`, `gpt-5.6-terra`, or `gpt-5.6-luna`. The backend requires `reasoning.context = "all_turns"` on responses-lite requests, and 6.7.0 never set it, so every 5.6 turn hard-failed instead of falling back to `gpt-5.5`. Reported and fixed by @UnknOownU.
[Full notes](docs/releases/v6.7.1.md).

## [6.7.0] - 2026-07-10

GPT-5.6 support: `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`, plus bare `gpt-5.6` as an alias for Sol. Effort follows the Codex catalog: Sol/Terra go up to `max`/`ultra` (`ultra` is sent as `max`), Luna stops at `max`, `none`/`minimal` floor to `low`, and `max`/`ultra` on pre-5.6 models step down to `xhigh`, then `high`.
[Full notes](docs/releases/v6.7.0.md).

## [6.6.0] - 2026-07-09

`setShutdownOwnsProcess(boolean)` is now exported from `lib/shutdown.ts` so a standalone entrypoint can own process termination.
[Full notes](docs/releases/v6.6.0.md).

## [6.5.0] - 2026-06-30

New `oc-codex-multi-auth warm` CLI command warms up every enabled account's quota window directly, with no token cost, skipping disabled accounts. Supports `--json` and exits non-zero if any account fails.
[Full notes](docs/releases/v6.5.0.md).

## [6.4.1] - 2026-06-30

Local token-bucket depletion no longer leaks into persisted, cross-process state in `rateLimitResetTimes`, so one process's local limiter can't wrongly mark an account rate-limited for other processes.
[Full notes](docs/releases/v6.4.1.md).

## [6.4.0] - 2026-06-30

`rotationStrategy` config (env `CODEX_AUTH_ROTATION_STRATEGY`) picks the account load-balancing algorithm: `hybrid` (default), `sticky` (drain one account first, then move to the next), or `round-robin`.
[Full notes](docs/releases/v6.4.0.md).

## [6.3.4] - 2026-06-19

`codex-doctor --fix` now clears stale `auth-failure`/`network-error` cooldowns and stale `rateLimitResetTimes` so a dark account pool recovers without hand-editing JSON. This only happens on an explicit `codex-doctor --fix`, not automatically in the request path.
[Full notes](docs/releases/v6.3.4.md).

## [6.3.3] - 2026-06-17

A stored account whose token is invalidated server-side (HTTP 401) is now treated as an account-health failure: the token refunds, the refresh-token group cools down (or is removed past `MAX_AUTH_FAILURES_BEFORE_REMOVAL`), and the request rotates to the next healthy account.
[Full notes](docs/releases/v6.3.3.md).

## [6.3.2] - 2026-06-10

`gpt-5.3-codex-spark`, `gpt-5.3-codex`, and `gpt-5.2-codex` are no longer collapsed to `gpt-5-codex` before sending requests, so accounts without the base model stop getting `model_not_supported_with_chatgpt_account`.
[Full notes](docs/releases/v6.3.2.md).

## [6.3.1] - 2026-06-06

Bumped `hono` from 4.12.18 to 4.12.23, fixing four moderate advisories (GHSA-f577-qrjj-4474, GHSA-3hrh-pfw6-9m5x, GHSA-xrhx-7g5j-rcj5, GHSA-2gcr-mfcq-wcc3). `npm audit --omit=dev` now reports 0 vulnerabilities.
[Full notes](docs/releases/v6.3.1.md).

## [6.3.0] - 2026-06-06

Account emails are now masked across all display surfaces (commands, the auth menu, delete/refresh confirmations, the login menu, the account picker, rotation/auth-failure messages), not just the TUI. Raw emails stay only in opt-in `--includeSensitive` JSON.
[Full notes](docs/releases/v6.3.0.md).

## [6.2.0] - 2026-05-30

TUI email masking (opt-in): config keys `maskEmail`, `maskEmailInQuotaDetails`, env overrides `CODEX_TUI_MASK_EMAIL`, `CODEX_TUI_MASK_EMAIL_DETAILS`. Both default off.
[Full notes](docs/releases/v6.2.0.md).

## [6.1.10] - 2026-05-21

Added marketplace-ready plugin icon metadata (`.codex-plugin/plugin.json` `interface.composerIcon`) and a packaged `assets/icon.svg` for Codex marketplace display.
[Full notes](docs/releases/v6.1.10.md).

## [6.1.9] - 2026-05-11

Legacy Codex selectors like `gpt-5.2-codex`, `gpt-5.3-codex`, and Spark now recover from entitlement-gated `gpt-5-codex` responses by falling back through the GPT-5.4 family.
[Full notes](docs/releases/v6.1.9.md).

## [6.1.8] - 2026-04-29

Local `npm link` installs now run the CLI wrapper correctly by resolving symlinked bin paths before direct-execution detection.
[Full notes](docs/releases/v6.1.8.md).

## [6.1.7] - 2026-04-25

OpenCode TUI prompt status plugin showing the active Codex quota during sessions, with real response-header quota updates, account-aware display, color thresholds, and a quota details command.
[Full notes](docs/releases/v6.1.7.md).

## [6.1.6] - 2026-04-24

OpenCode TUI prompt status plugin showing the active Codex quota during sessions, with real response-header quota updates, account-aware display, color thresholds, and a quota details command.
[Full notes](docs/releases/v6.1.6.md).

## [6.1.5] - 2026-04-24

Default installer mode now writes the compact OAuth model catalog, so OpenCode's model picker shows base models only; reasoning depth is chosen via the variant picker.
[Full notes](docs/releases/v6.1.5.md).

## [6.1.4] - 2026-04-24

Ships the `gpt-5.5-fast` modern config entry and explicit `gpt-5.5-fast-{none,low,medium,high,xhigh}` legacy selectors, so OpenCode resolves `openai/gpt-5.5-fast-medium` before plugin routing.
[Full notes](docs/releases/v6.1.4.md).

## [6.1.3] - 2026-04-24

Explicit `gpt-5.5-fast` and `gpt-5.5-fast-{none,low,medium,high,xhigh}` model map entries, normalizing to `gpt-5.5`, fixing `All N account(s) failed` errors when picking OpenCode's built-in `GPT-5.5 Fast` catalog item.
[Full notes](docs/releases/v6.1.3.md).

## [6.1.2] - 2026-04-24

GPT-5.5 2026-04-23 release presets in the shipped OpenCode config templates.
[Full notes](docs/releases/v6.1.2.md).

## [6.1.1] - 2026-04-22

`service_unavailable_error` and `server_is_overloaded` errors are now retried as server faults even on non-5xx responses, and overload `retry_after` backoff is still honored when the account pool is exhausted.
[Full notes](docs/releases/v6.1.1.md).

## [6.1.0] - 2026-04-17

`codex-keychain` opt-in OS-keychain credential backend via `CODEX_KEYCHAIN=1` (macOS Keychain / Windows Credential Manager / Linux libsecret).
[Full notes](docs/releases/v6.1.0.md).

## [6.0.0] - 2026-04-06

Beginner commands: `codex-help`, `codex-setup` (with a wizard), `codex-doctor fix`, and `codex-next` for guided setup and recovery.
[Full notes](docs/releases/v6.0.0.md).

## [5.4.9] - 2026-03-24

The installer now defaults to a merged full model catalog, covering both modern and legacy presets without hand-editing `opencode.json`. `--modern` and `--legacy` still work as explicit opt-outs.
[Full notes](docs/releases/v5.4.9.md).

## [5.4.8] - 2026-03-24

Read-only Codex ops commands (status, metrics, dashboard, doctor) now support `format="json"` for automation.
[Full notes](docs/releases/v5.4.8.md).

## [5.4.7] - 2026-03-22

Config metadata refreshed for the GPT-5.4 family and Codex models, including current context-window values and new GPT-5.4 Pro/Nano entries.
[Full notes](docs/releases/v5.4.7.md).

## [5.4.6] - 2026-03-19

A `deactivated_workspace` response now removes and flags only that dead workspace, not healthy sibling accounts sharing the same user or refresh token.
[Full notes](docs/releases/v5.4.6.md).

## [5.4.5] - 2026-03-18

First-class `gpt-5.4-mini` support: model normalization, prompt routing, config templates, and docs, while keeping legacy `gpt-5-mini` / `gpt-5-nano` aliases working the same as before.
[Full notes](docs/releases/v5.4.5.md).

## [5.4.4] - 2026-03-08

`codex-limits` now times out cleanly on hung usage fetches instead of hanging, with capped and redacted error output.
[Full notes](docs/releases/v5.4.4.md).

## [5.4.3] - 2026-03-06

Dated snapshot IDs `gpt-5.4-2026-03-05*` and `gpt-5.4-pro-2026-03-05*` (including effort suffixes) now normalize correctly.
[Full notes](docs/releases/v5.4.3.md).

## [5.4.2] - 2026-03-05

`gpt-5.4` and optional `gpt-5.4-pro` are now supported, with normalization and request-transform coverage.
[Full notes](docs/releases/v5.4.2.md).

## [5.4.1] - 2026-03-02

When a grouped auth-refresh failure removes no accounts, the live accounts now get a refresh-token-scoped cooldown instead.
[Full notes](docs/releases/v5.4.1.md).

## [5.4.0] - 2026-02-28

Org-scoped account matching and dedupe now check account ID too, so distinct workspaces in the same org no longer get merged together.
[Full notes](docs/releases/v5.4.0.md).

## [5.3.4] - 2026-02-26

Beginner-friendly guided flows for account management, auth, and backup/import/export, with safety guardrails.
[Full notes](docs/releases/v5.3.4.md).

## [5.3.3] - 2026-02-24

Accounts sharing a refresh token now collapse into one canonical entry, with stable active-account selection after dedupe.
[Full notes](docs/releases/v5.3.3.md).

## [5.3.2] - 2026-02-24

Codex prompt rules and the OpenCode bridge now use the tool names your runtime actually provides (`patch`, `apply_patch`, `edit`) instead of remapping them.
[Full notes](docs/releases/v5.3.2.md).

## [5.3.1] - 2026-02-23

Stored Codex accounts are now used even when the host's own auth isn't OAuth, instead of silently falling back to API-key-only mode.
[Full notes](docs/releases/v5.3.1.md).

## [5.3.0] - 2026-02-22

OAuth workspace candidates are now kept as distinct accounts, so multi-workspace routing stays stable across sessions.
[Full notes](docs/releases/v5.3.0.md).

## [5.2.3] - 2026-02-21

Request handling now defaults to `native` mode, keeping OpenCode's own tool/payload shapes instead of Codex-style rewrites. Set `requestTransformMode: "legacy"` (or `CODEX_AUTH_REQUEST_TRANSFORM_MODE=legacy`) for the old behavior.
[Full notes](docs/releases/v5.2.3.md).

## [5.2.2] - 2026-02-20

Bridge/remap prompts now only let the model call tools that actually exist in the active schema, removing bad cross-environment assumptions.
[Full notes](docs/releases/v5.2.2.md).

## [5.2.1] - 2026-02-20

Added `OPENCODE_CODEX_PROMPT_URL` to override the prompt source, with cache metadata that keeps ETag checks bound to the same source.
[Full notes](docs/releases/v5.2.1.md).

## [5.2.0] - 2026-02-13

Support for `gpt-5.3-codex-spark` and its reasoning variants. Spark is entitlement-gated, and adding it to your config template is an optional manual step.
[Full notes](docs/releases/v5.2.0.md).

## [5.1.1] - 2026-02-08

`openai/<model>` ids now resolve to their base model config instead of falling back to global defaults.
[Full notes](docs/releases/v5.1.1.md).

## [5.1.0] - 2026-02-08

OAuth workspace auto-selection now prefers your org's default workspace, then the ID-token-selected workspace, then other non-personal org workspaces, before falling back to your personal ID.
[Full notes](docs/releases/v5.1.0.md).

## [5.0.0] - 2026-02-08

**Breaking:** `opencode auth login` now defaults to the Codex-style dashboard flow (actions/accounts/danger zone) instead of the old add/fresh-only prompt.
[Full notes](docs/releases/v5.0.0.md).

## [4.14.2] - 2026-02-08

Fallback from `gpt-5.3-codex` to `gpt-5.2-codex` on a ChatGPT entitlement rejection is now on by default. Turn it off with `fallbackToGpt52OnUnsupportedGpt53: false` or `CODEX_AUTH_FALLBACK_GPT53_TO_GPT52=0`.
[Full notes](docs/releases/v4.14.2.md).

## [4.14.1] - 2026-02-07

New `fastSession` mode for lower latency, with `hybrid`/`always` strategies and a configurable history window via `fastSessionMaxInputItems`.
[Full notes](docs/releases/v4.14.1.md).

## [4.14.0] - 2026-02-05

`gpt-5.3-codex` is now supported, with `low`, `medium`, `high`, and `xhigh` variants, and its own slot in account rotation.
[Full notes](docs/releases/v4.14.0.md).

## [4.13.0] - 2026-02-04

New `codex-metrics` tool shows live request, error, and latency counters for the running plugin.
[Full notes](docs/releases/v4.13.0.md).

## [4.12.5] - 2026-02-04

Project-scoped account files now live under `~/.opencode/projects/<project-key>/openai-codex-accounts.json` instead of inside `<project>/.opencode/`.
[Full notes](docs/releases/v4.12.5.md).

## [4.12.4] - 2026-02-03

Automatic retry on empty or malformed API responses. Config: `emptyResponseMaxRetries` (default 2) / `CODEX_AUTH_EMPTY_RESPONSE_MAX_RETRIES`, `emptyResponseRetryDelayMs` (default 1000ms) / `CODEX_AUTH_EMPTY_RESPONSE_RETRY_DELAY_MS`.
[Full notes](docs/releases/v4.12.4.md).

## [4.12.3] - 2026-02-03

Accounts were saved to the wrong location when `perProjectAccounts` was on, because `setStoragePath()` ran too late. Both OAuth methods (browser and manual URL paste) now set the storage path before saving.
[Full notes](docs/releases/v4.12.3.md).

## [4.12.2] - 2026-01-30

Fixed a TUI crash on the workspace prompt. It now auto-selects the default workspace instead of showing a redundant prompt (detected via a new `isNonInteractiveMode()` check).
[Full notes](docs/releases/v4.12.2.md).

## [4.12.1] - 2026-01-30

Added a rotating file audit log with structured entries.
[Full notes](docs/releases/v4.12.1.md).

## [4.12.0] - 2026-01-30

**Breaking:** all `openai-accounts-*` tools renamed to a shorter `codex-*` prefix: `openai-accounts` -> `codex-list`, `openai-accounts-switch` -> `codex-switch`, `openai-accounts-status` -> `codex-status`, `openai-accounts-health` -> `codex-health`, `openai-accounts-refresh` -> `codex-refresh`, `openai-accounts-remove` -> `codex-remove`.
[Full notes](docs/releases/v4.12.0.md).

## [4.11.2] - 2026-01-30

Windows account persistence: fixed a silent failure when saving accounts on Windows. Errors now log at WARN level with the storage path, and a toast notification appears if persistence fails.
[Full notes](docs/releases/v4.11.2.md).

## [4.11.1] - 2026-01-29

README now documents all 6 account management tools with example prompts.
[Full notes](docs/releases/v4.11.1.md).

## [4.11.0] - 2026-01-29

Per-project accounts now work from subdirectories too. The plugin walks up the directory tree to find the project root (`.git`, `package.json`, `pyproject.toml`, etc).
[Full notes](docs/releases/v4.11.0.md).

## [4.10.0] - 2026-01-29

Per-project accounts: each project now gets its own account storage, so no more conflicts working across repos with different ChatGPT accounts. Auto-detects project directories (`.git`, `package.json`, etc), falls back to global storage otherwise. Enable/disable with `perProjectAccounts` in config or `CODEX_AUTH_PER_PROJECT_ACCOUNTS=1`.
[Full notes](docs/releases/v4.10.0.md).

## [4.9.7] - 2026-01-29

New `CODEX_AUTH_ACCOUNT_ID` env var to force a specific workspace ID (non-interactive login).
[Full notes](docs/releases/v4.9.7.md).

## [4.9.5] - 2026-01-28

Account error handling: fixed an infinite retry loop when an account doesn't have access to Codex models. `usage_not_included` errors now return a 403 Forbidden with a clear message ("This model is not included in your ChatGPT subscription") instead of being treated as a rate limit and rotated through forever.
[Full notes](docs/releases/v4.9.5.md).

## [4.9.6] - 2026-01-27

TUI auth gating: non-tty/UI auth attempts now return a clear instruction to run `opencode auth login` in a terminal shell.
[Full notes](docs/releases/v4.9.6.md).

## [4.9.4] - 2026-01-27

TUI auth flow disabled: authentication now strictly requires `opencode auth login` in the terminal. The UI-based "Connect" flow is disabled with a clear message, to avoid issues in non-interactive environments.
[Full notes](docs/releases/v4.9.4.md).

## [4.9.3] - 2026-01-27

Strict schema validation: ported tool-cleaning logic from `antigravity-auth` to normalize tool definitions for strict models (Claude, Gemini): filters out `required` fields not in `properties`, flattens `anyOf`/`const` schemas into `enum` arrays, converts nullable array types to single types with a note, and adds placeholder properties for empty object parameters.
[Full notes](docs/releases/v4.9.3.md).

## [4.9.2] - 2026-01-27

Moved auth prompts into the TUI, avoiding readline input conflicts.
[Full notes](docs/releases/v4.9.2.md).

## [4.9.1] - 2026-01-26

Multi-account flow now always runs. Previously `authorize()` only entered the multi-account loop when `inputs` had keys, so calling it from `opencode auth login` (where `inputs` is `undefined`) fell back to single-account flow. The conditional check is gone, so adding multiple ChatGPT accounts works regardless of how `inputs` is passed.
[Full notes](docs/releases/v4.9.1.md).

## [4.9.0] - 2026-01-26

**Breaking:** package renamed from `opencode-openai-codex-auth-multi` to `oc-chatgpt-multi-auth`, to bypass opencode's plugin blocking (opencode skips any plugin with `opencode-openai-codex-auth` in the name).
[Full notes](docs/releases/v4.9.0.md).

## [4.7.0] - 2026-01-25

Session recovery system, ported from opencode-antigravity-auth: automatically recovers from common API errors that used to crash sessions, including interrupted tool executions (esc mid-run), corrupted thinking blocks in message history, and thinking blocks left over when switching to a non-thinking model. Shows toast notifications during recovery attempts.
[Full notes](docs/releases/v4.7.0.md).

## [4.6.0] - 2026-01-25

Context overflow handler: "prompt too long" / context length exceeded errors now return a helpful synthetic response instead of a raw 400, suggesting `/compact`, `/clear`, or `/undo` to reduce context size, so a session doesn't get locked.
[Full notes](docs/releases/v4.6.0.md).

## [4.5.0] - 2026-01-24

Strict tool validation: automatically cleans tool schemas for compatibility with strict models (Claude, Gemini).
[Full notes](docs/releases/v4.5.0.md).

## [4.3.1] - 2026-01-23

New `openai-accounts-status --json` for scriptable status output with email/ID labels.
[Full notes](docs/releases/v4.3.1.md).
