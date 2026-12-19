# Compatibility Layer and Resources

`prototype/` holds Waxwing's configuration resources and deprecated `0.1`
compatibility entry points. Every implementation lives under `src/`; the
forwarders here re-export those modules and start the CLI, MCP, server, and
Worker entry points when invoked directly. The compatibility layer is retained
through `0.3.x` and removed in `0.4.0`.

New integrations use the `waxwing` and `waxwing-mcp` binaries and import
`src/` modules directly.

## Module boundaries

| Path | Responsibility |
| --- | --- |
| `manager.mjs` | Deprecated forwarder to `src/manager.mjs` (coordinator) |
| `server.mjs` | Deprecated forwarder to `src/server.mjs` (loopback HTTP gateway) |
| `worker.mjs` | Deprecated forwarder to `src/worker.mjs` (round Worker process) |
| `usage.mjs` | Deprecated forwarder to `src/usage/legacy.mjs` (old usage call shape) |
| `cli.mjs` / `mcp.mjs` | Deprecated forwarders to `src/adapters/` |
| `client.mjs` / `common.mjs` / `config.mjs` | Deprecated forwarders for the loopback client, context/path helpers, and configuration loader |
| `budget.mjs` / `effort.mjs` / `budget-plugin.mjs` | Deprecated forwarders to `src/tasks/` and `src/providers/` |
| `providers/` | Deprecated forwarders to `src/providers/` |
| `config.json`, `config.example.json`, `config.local.example.json` | Configuration resources |
| `execution-policy.md`, `pricing.json` | Execution policy and local pricing resources |

All runtime modules live under `src/`: `src/manager.mjs`, `src/server.mjs`,
`src/worker.mjs`, `src/tasks`, `src/workspace`, `src/runtime`, `src/acceptance`,
`src/research`, `src/usage`, `src/providers`, and `src/adapters`.

## Configuration

```text
prototype/config.json
  <- prototype/config.local.json
  <- WAXWING_* environment variables
  <- legacy DSH_SUBAGENT_* / DSH_PROTOTYPE_* aliases
```

Relative paths are resolved from the directory containing the selected config.
The default data root is the platform per-user Waxwing directory, not the
repository. `WAXWING_HOME` overrides it.

Important fields:

```json
{
  "dshRepo": "../deepseek-harness",
  "credentialsFile": "../deepseek-harness/data/.credentials.yaml",
  "node": "",
  "providersDir": "",
  "defaultProvider": "dsh-sdk",
  "fallbackProvider": "dsh-sdk",
  "workspaceMode": "auto",
  "worktreeContainerName": ".waxwing-worktrees"
}
```

An empty `node` uses the Node executable already running the manager. An empty
`providersDir` resolves to `<WAXWING_HOME>/providers`.
Research scratch workspaces default to `<WAXWING_HOME>-research` and can be
changed with `WAXWING_RESEARCH_ROOT` or the `researchRoot` config field.

## Task lifecycle

```text
create -> running -> awaiting_review
                      |-- accept -> accepted -> close -> closed
                      |-- rework -> running -> awaiting_review
                      |-- cancel -> cancelled
                      `-- error/timeout -> failed
```

A live task holds its workspace and overlapping containing/nested workspaces.
The lock is released only after runtime exit is confirmed. Waxwing never
terminates an unrelated process.

## Round protocol

```text
run -> ack -> events/heartbeat -> result|error -> released
```

A task event contains a monotonic sequence and `roundId`. Rework and Provider
fallback wait for `released`. Busy workers return `worker_busy`; stale,
duplicate, and late messages are recorded and rejected. Runtime identity records
allow verified recovery after a manager restart.

## Parallel research

`research_start` creates multiple shard tasks for one read-only question. Each
shard owns a separate scratch workspace and runs concurrently. Results are
captured before shard runtimes close, failed shards do not erase successful
ones, and `research_collect` writes one aggregate Markdown report.

Use CLI `research-start`, `research-wait`, `research-status`,
`research-collect`, and `research-cancel`, or the matching MCP tools with the
`waxwing_` prefix. The deprecated `ds_` aliases remain through `0.3.x` and are
removed in `0.4.0`. This path deliberately does not support multiple execution Agents
writing concurrently in one physical project directory; use isolated
worktrees, or serialize writes through `workspaceMode=shared`.

## Providers

`dsh-sdk` is built in and uses the global `dshRepo`, credentials file, and
model. OpenAI-compatible Providers are JSON files under the Provider directory.

```json
{
  "name": "my-provider",
  "type": "openai-chat",
  "baseUrl": "https://api.example.com/v1",
  "apiKeyEnv": "OPENAI_API_KEY",
  "model": "your-model",
  "supportsTools": true,
  "supportsReasoning": false,
  "stream": true,
  "maxToolRequests": null
}
```

`maxToolRequests` omitted, `null`, or `0` means unlimited. A positive integer is
an explicit tool-loop limit. An empty final response returns `empty_response`;
neither condition is treated as success.

## Usage and limits

`src/usage/metrics.mjs` reads assistant message and round events, deduplicates by message ID,
and stores metadata-only indexes. Message bodies are not copied into the index.

`usageLimits.enabled=false` is the default. Request and cost values are still
reported, but no warning or block occurs. If explicitly enabled, a blocking
threshold refuses only later rework; it never terminates the current round.
`overrideLimits:true` plus a non-empty reason can approve one round.

Costs are local estimates from `pricing.json`, not Provider invoices.

## Response contract

Default `list`, `status`, and mutation responses are bounded summaries. Read full
content through paginated views:

```powershell
waxwing status <id> --view result
waxwing status <id> --view history
waxwing status <id> --view report
waxwing status <id> --view workspace
waxwing status <id> --view diff
waxwing status <id> --view log
waxwing status <id> --view usage
```

`offset` defaults to `0`; `limit` defaults to `2000` and is capped at `4000`.
Paging never splits a UTF-16 surrogate pair.

The HTTP API binds to `127.0.0.1`, requires a runtime bearer token, and remains
internal and unstable. Stable entry points are CLI, MCP, and the desktop app.

## Tests

```powershell
npm test
```

Tests use isolated temporary data roots, require no model credentials, and must
not touch real task data. Live Provider smoke checks may consume quota and are
excluded from CI.

## Known limitations

- A fresh runtime cannot restore an old DSH `sessionId`; create a new task.
- There is no cross-machine scheduling, distributed lock, or global quota pool.
- Acceptance evidence is stored but cannot be proven to have been executed.
- Browser origins are rejected; do not call the manager directly from a page.
- The Windows `0.1` desktop artifact is unsigned.

## Compatibility retirement

The `0.1` compatibility surface is deprecated as a whole: the `prototype/`
entry points and import paths, the `ds_*` MCP tool aliases, and the
`DSH_SUBAGENT_*` / `DSH_PROTOTYPE_*` environment aliases are retained through
`0.3.x` and removed in `0.4.0`. The MCP alias and its retirement version are
declared in `src/adapters/mcp.mjs`.
