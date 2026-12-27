# Upgrade and Removal

Current installation and maintenance instructions for `oc-codex-multi-auth`.

## Update

```bash
npx -y oc-codex-multi-auth@latest update
```

`update` refreshes OpenCode's cached copy of the package without reading or rewriting your OpenCode configuration.

To refresh plugin registration as well, run the installer again:

```bash
npx -y oc-codex-multi-auth@latest
```

If an earlier version installed the plugin while `XDG_CONFIG_HOME` was set to an absolute path, run the installer again: `update` does not register the plugin in `$XDG_CONFIG_HOME/opencode`. Settings kept only in `~/.config/opencode` are not copied over, so copy them by hand. For a model catalog, use the same catalog flag as before.

The installer is idempotent. It preserves existing account credentials, plugin settings, quota caches, and other runtime state under `~/.opencode`.

## Verify after updating

```bash
oc-codex-multi-auth doctor
oc-codex-multi-auth status
```

`doctor` checks the installation, account pool, token state, and local storage. Add `--fix` to apply safe local repairs.

## Change install mode

Choose the mode that matches the OpenCode host:

```bash
npx -y oc-codex-multi-auth@latest           # OpenCode V1 plugin registration
npx -y oc-codex-multi-auth@latest --modern  # V1 registration plus compact model catalog
npx -y oc-codex-multi-auth@latest --full    # V1 registration plus compact and explicit catalog entries
npx -y oc-codex-multi-auth@latest --legacy  # V1 registration plus explicit-only catalog
npx -y oc-codex-multi-auth@latest --v2      # OpenCode V2 plugin registration
```

`--v2` writes only the V2 `plugins` entry. It refuses to run when `opencode.jsonc` exists or when `opencode.json` still has V1 `plugin` registrations. If `opencode.jsonc` exists, edit its `plugins` list manually instead of rerunning. Otherwise move/remove the V1 registrations yourself, then rerun the installer.

## Move between global and per-project pools

The global pool is the default. Set `CODEX_AUTH_PER_PROJECT_ACCOUNTS=1` or enable `perProjectAccounts` to use project-scoped pools under `~/.opencode/projects/<project-key>/`.

Changing this setting changes which pool is active; it does not copy or delete the other pool. Export and import accounts explicitly if you want to move them:

```bash
oc-codex-multi-auth doctor   # inspect active storage first
```

Inside OpenCode, use `codex-export` and `codex-import` for a guided transfer.

## Disable or uninstall

There is no automatic uninstall command. To disable the plugin:

1. Quit OpenCode.
2. Open `~/.config/opencode`, or `$XDG_CONFIG_HOME/opencode` when that variable is an absolute path.
3. Remove the `oc-codex-multi-auth` entry from `opencode.json` or `opencode.jsonc`, and from `tui.json` when present.
4. Restart OpenCode.

Account credentials and plugin state remain local under `~/.opencode`. Delete that state manually only when you no longer need it; see [privacy.md](privacy.md#deleting-your-data).

## Related

- [getting-started.md](getting-started.md)
- [configuration.md](configuration.md)
- [troubleshooting.md](troubleshooting.md)
