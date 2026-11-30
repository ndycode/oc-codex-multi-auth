# OpenCode Integration Notes

This page records the current host-integration surface that `oc-codex-multi-auth` relies on. It is an integration reference, not a proposal narrative.

## Host surfaces

| Surface | Current behavior |
| --- | --- |
| OpenCode V1 provider plugin | `index.ts` exports the provider runtime and registers the request pipeline, account tools, and disposal hooks. |
| OpenCode V1 TUI plugin | `tui.ts` renders quota status and account details beside the prompt. |
| OpenCode V2 plugin | The same package exports a `setup` hook that adapts routing, tools, status RPC, and TUI slots without duplicating account storage. |
| Installer | Registers package entries in OpenCode configuration and refreshes the package cache. It does not run a daemon. |

## Required contracts

- Codex chat requests remain stateless: `store: false` plus `reasoning.encrypted_content`.
- Account credentials and runtime state stay under `~/.opencode`; OpenCode-owned configuration remains under `~/.config/opencode`.
- The OAuth callback listener uses localhost port `1455`.
- V2 status is exposed through the plugin RPC boundary so remote TUI clients do not read credential files.
- Model and provider catalogs remain owned by OpenCode; this package only installs optional catalog entries and adapts supported Codex chat traffic.

## Compatibility checks

Before changing host integration code, run:

```bash
npm run typecheck
npx vitest run test/opencode-v2.test.ts test/opencode-v2-tui.test.ts test/tui-slot-lifecycle.test.ts
```

The maintainer architecture reference is [development/ARCHITECTURE.md](development/ARCHITECTURE.md).
