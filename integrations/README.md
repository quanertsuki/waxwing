# Client Integrations

Every client starts one MCP stdio process and connects to the same local
manager. The installed command is `waxwing-mcp`; a source checkout can use
`node /absolute/path/to/waxwing/bin/waxwing-mcp.mjs` instead.

## Codex

Merge [`codex-config.toml`](codex-config.toml) into `~/.codex/config.toml`:

```toml
[mcp_servers.waxwing]
command = "waxwing-mcp"
startup_timeout_sec = 20
tool_timeout_sec = 330
```

Restart Codex and look for the `waxwing` server. Public tools use the
`waxwing_*` prefix. The `ds_*` catalogue is a deprecated `0.1` compatibility
alias retained through `0.3.x` and removed in `0.4.0`.

For a fan-out across several read-only sources, call
`waxwing_research_start`, block once with `waxwing_research_wait`, and then use
`waxwing_research_collect`. Research shards run in separate scratch
workspaces; multiple execution Agents must not write concurrently in one
physical project directory.

## Claude Code

Merge [`mcp.json`](mcp.json) into Claude Code's MCP configuration, or use:

```powershell
claude mcp add waxwing -- waxwing-mcp
```

## DeepSeek Harness

1. Copy [`waxwing-mcp.patch.json`](waxwing-mcp.patch.json).
2. Add the file to the DSH startup arguments with `--patch`.
3. Restart DSH so it refreshes the MCP tool catalogue.

[`Start-Waxwing-with-MCP.example.cmd`](Start-Waxwing-with-MCP.example.cmd)
shows the required Windows launcher structure. Replace every placeholder first.

The similarly named `dsh-mcp.patch.json` and
`Start-DSH-with-Subagent.example.cmd` files are compatibility wrappers for
existing scripts.

## Magpie

Magpie's agent-plugin sandbox exposes only `console`; it has no
`import.meta.url`, `process`, or Node modules. Magpie itself expands `~` and
`$VAR` in the plugin's `dir` and `config` paths.

From a source checkout, generate a machine-local plugin with the same data
directory and Provider directory the current Waxwing configuration uses:

```powershell
npm run magpie:plugin
magpie plugin add "<checkout>/integrations/.local/waxwing.agent.js"
```

The generated file contains local paths and is ignored by Git. Do not commit
it. Reload Magpie's plugins after adding or regenerating the file.

For an environment-managed installation, use the checked-in
[`waxwing.agent.js`](waxwing.agent.js) instead. Set `WAXWING_REPO` to the
Waxwing checkout or installation root and `WAXWING_PROVIDERS_DIR` to the
providers directory used by the manager before starting Magpie:

```powershell
$env:WAXWING_REPO = (Resolve-Path "<checkout>").Path
$env:WAXWING_PROVIDERS_DIR = (Resolve-Path "<checkout>\data\providers").Path
magpie plugin add "<checkout>\integrations\waxwing.agent.js"
```

A default packaged install uses
`%LOCALAPPDATA%\Waxwing\providers\magpie.json`, so its
`WAXWING_PROVIDERS_DIR` is
`%LOCALAPPDATA%\Waxwing\providers`.

[`set-waxwing-order.cmd`](set-waxwing-order.cmd) is a Windows model-order
example. Set `MAGPIE_CLI` when the CLI is not on `PATH`.
`magpie-ds-subagent.agent.js` and `set-dssubagent-order.cmd` remain as legacy
filenames that forward to the Waxwing definitions.

## Troubleshooting

Verify the local manager and MCP process independently:

```powershell
waxwing health
waxwing list
waxwing-mcp
```

If a client cannot see the tools:

- Confirm `waxwing-mcp` is on the client's `PATH`, or use its absolute path.
- Restart the client to reload its MCP catalogue.
- Check client logs for MCP initialization timeouts.
- Make sure multiple managers are not competing for the same loopback port.
- Keep task records, runtime directories, and credentials out of client config.

See [`DELEGATION.md`](DELEGATION.md) for recommended calling behavior.
