# Configuration & Operations

## ACP-Compatible Agents

WebAgent works with any agent that implements the [Agent Client Protocol](https://agentclientprotocol.com/). Agents are configured explicitly as `[agents.<id>]` tables; the table key is the agent id (also its display name) and `cmd` is the whitespace-split launch command. `default_agent` is required and decides the agent for a task with no binding to inherit from (a first task, Root's first use, an inbox message, a `/clear` onto the default). There is no implicit PATH detection.

### Startup, laziness, and availability

- Configuration declares agents; it does not start them. Server boot starts **zero** agent processes, and so does any read: listing tasks, reading a task or its snapshot, `/config`, `/version`, shares, and deletion all work without an agent.
- An agent's process starts the first time a task bound to it has to execute — a prompt, a restore, a replacement, or an explicit `POST /clear`. Exactly one flight owns an agent's process: concurrent demand shares the same start attempt, a reload runs inside that same flight (a start and a reload can never produce two live processes), and demand that arrives during a reload waits for it. A failed start leaves no process behind and the next demand retries.
- A missing or broken binary is a **runtime** condition. The service starts, the task stays readable, and the unavailable agent is reported when an operation actually needs it. It is not a startup gate and does not trip the daemon supervisor. **There is no startup probe**: boot does not run `which` on any configured agent. Agents start on demand, and the real reason a start fails (missing command, handshake, or authentication) is the 503 the first use returns. The agent directory on `GET /api/v1/config` is configuration (`{ id }`), so a listed agent may still fail to start.
- Configuration is read once at startup. There is no hot reload: adding, removing, or editing an `[agents.<id>]` table requires restarting the service before the directory, the create validation, and the rescue line reflect it.
- A task whose binding agent has left the configuration keeps its binding until an explicit `POST /clear` or its next use, which rotates it to `default_agent`. Creating a child under such a task does not rotate the parent.

### Native ACP support

These agents speak ACP directly:

| Agent                                                     | Command          | Install                            |
| --------------------------------------------------------- | ---------------- | ---------------------------------- |
| [Copilot CLI](https://github.com/github/copilot-cli)      | `copilot --acp`  | `npm i -g @github/copilot`         |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | `gemini --acp`   | `npm i -g @google/gemini-cli`      |
| [OpenCode](https://opencode.ai/)                          | `opencode acp`   | `npm i -g opencode-ai`             |

### Via ACP adapter

These agents need a separate adapter package that wraps the underlying CLI into an ACP-compatible process. Install the adapter — its binary is what WebAgent talks to.

| Agent                                                                | Adapter binary       | Install                                            |
| -------------------------------------------------------------------- | -------------------- | -------------------------------------------------- |
| [Claude Code](https://docs.anthropic.com/en/docs/agents/claude-code) | `claude-agent-acp`   | `npm i -g @agentclientprotocol/claude-agent-acp`   |
| [Codex](https://github.com/openai/codex)                             | `codex-acp`          | `npm i -g @zed-industries/codex-acp`               |
| [Pi](https://github.com/earendil-works/pi)                           | `pi-acp`             | Fork from source — see the Pi caveat below         |
| [Qwen Code](https://github.com/QwenLM/qwen-code)                     | `qwen --acp`         | `npm i -g @qwen-code/qwen-code`                    |

To configure an agent explicitly:

```toml
default_agent = "claude"

[agents.claude]
cmd = "claude-agent-acp"
```

See the [ACP Registry](https://agentclientprotocol.com/get-started/registry) for the full list (30+ agents).

### Per-agent caveats

Different agents implement ACP with different conventions. Things that have surprised us in dogfood:

**Codex (`@zed-industries/codex-acp`) — agent's shell tool uses process cwd.**
Codex runs normally under WebAgent — task listing, file edits, and permission scoping all honor the WebAgent task's `cwd` passed during ACP session creation. The only subtle point is **Codex's own internal shell tool** (the `/bin/bash -lc` calls the LLM makes via codex-rs) uses the **process working directory** of `codex-acp` itself, not the per-task cwd:

- Inside the agent's shell tool, `pwd`, `ls *.md`, `cat a.txt`, `find .` all resolve from the directory where you launched `webagent`, not from the task's chosen cwd.
- Absolute paths and file-edit tools (which take absolute paths anyway) work correctly per-task, including permission boundary checks against `task.cwd`.
- In practice the agent uses absolute paths most of the time, so this is rarely visible. If you want `pwd` and shell-relative paths to also match the task cwd, launch `webagent` from your project directory (`cd ~/myproject && webagent`).

**This does NOT affect WebAgent's own `!command` shell** — that always honors the current task's cwd (`spawn(..., { cwd: task.cwd })` in `src/task/bash.ts`), regardless of which agent is in use. The caveat above is purely about the shell tool that the Codex *agent itself* invokes.

This is by design in `codex-rs` (Zed's editor spawns one `codex-acp` per project, so process cwd ≡ task cwd by construction). Copilot CLI and Claude Code instead honor ACP `task.cwd` in their own shell tools too.

**Codex mode names differ from Copilot/Claude/Gemini/OpenCode:**

| Concept           | Copilot CLI | Claude Code         | Codex          | Gemini CLI         | OpenCode               |
| ----------------- | ----------- | ------------------- | -------------- | ------------------ | ---------------------- |
| Default           | `agent`     | `default`           | `read-only`    | `default`          | `build`                |
| Plan-only         | `plan`      | `plan`              | `read-only`*   | `plan`             | `plan`                 |
| Auto-allow (full) | `autopilot` | `bypassPermissions` | `full-access`  | `yolo`             | (configurable agent)   |
| Other built-ins   | —           | `acceptEdits`, `dontAsk`, `auto` | `auto` | `autoEdit`         | `general` + user-defined |

*Codex doesn't have a separate plan mode; `read-only` is both the default and the read-only mode. WebAgent shows the `READ-ONLY` pill for it (as a meaningful safety state), not as a hidden default.

**OpenCode modes are user-extensible.** Beyond the built-in `build` / `plan` / `general`, anything the user defines under `~/.config/opencode/` as a non-subagent, non-hidden agent will appear as a selectable mode. WebAgent treats them as default-bucket modes (shown in the pill, no auto-approve).

In auto-allow modes (`bypassPermissions`, `full-access`, `yolo`), the agent itself skips emitting `permission_request` entirely — the agent self-handles it. WebAgent's auto-approve code path is therefore mostly relevant to Copilot-style agents that still emit permission requests in autopilot. Gemini's `autoEdit` is a partial autopilot (auto-approves edits only, still prompts for shell/web) — WebAgent treats it as a default-bucket mode and forwards permission requests as-is.

**Pi (`pi-acp`) — needs Pi 0.99+ and the LelouchHe `pi-acp` fork, not the npm release.**
Pi reaches WebAgent through an adapter, and WebAgent's Pi support depends on a fork maintained alongside this project:

- [`LelouchHe/pi-acp`](https://github.com/LelouchHe/pi-acp) keeps multiple ACP sessions alive on one connection instead of closing the previous `pi` subprocess, and hands the MCP server definitions from ACP `session/new` and `session/load` to Pi's built-in MCP support, mapping the per-server `_meta.directTools` hint to Pi's `direct` exposure. Upstream `pi-acp` replaces the previous session when another one is created — so switching Tasks kills the other Task's agent — and ignores session MCP servers entirely.
- Pi 0.99 or later provides the built-in MCP support. With it, the injected `lelouchhe_webagent` server's tools appear as native tools named `mcp__lelouchhe_webagent__<tool>` (for example `mcp__lelouchhe_webagent__task_send`). Remove extensions that replace the built-in MCP support, such as `pi-mcp-adapter`: while one is installed, Pi disables its built-in MCP support and the session servers do not attach. The task control plane is optional for the session itself either way (see [How the server reaches the agent](task-mcp.md#how-the-server-reaches-the-agent)).

The fork is not published to npm, and `npm i -g pi-acp` installs the upstream release without the behavior above. The fork's README covers installing it from a checkout; once installed, point an agent entry at the built entry point:

```toml
default_agent = "pi"

[agents.pi]
cmd = "/path/to/pi-acp/dist/index.js --approve --extension-commands"
```

`--approve` trusts project-local Pi settings and resources for every subprocess the adapter starts, and `--extension-commands` exposes extension slash commands that support headless execution; both are optional and, for untrusted projects, should stay off.

## Configuration

Configuration is via TOML files, passed with `--config`:

```bash
webagent --config config.toml
```

An agent table and `default_agent` are required, so a config file must define both; every other setting has a built-in default. See `config.toml` for the checked-in reference settings and `config.dev.toml` for development.

| Key                                  | Default                     | Description                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`                               | `6800`                      | HTTP server port                                                                                                                                                                                                                                                                                                     |
| `host`                               | `127.0.0.1`                 | Network interface to bind. Default `127.0.0.1` = loopback only (not reachable from LAN; pair with a reverse proxy / tunnel like cloudflared for external access). Set to `0.0.0.0` to listen on all IPv4 interfaces, `::` for IPv6/dual-stack, or a specific NIC IP on a multi-homed host. Prefer explicit `127.0.0.1` over `localhost` — the latter resolves via DNS and may pick IPv6 (`::1`) depending on `/etc/hosts` order. |
| `data_dir`                           | `data`                      | SQLite + uploads directory                                                                                                                                                                                                                                                                                           |
| `default_cwd`                        | `process.cwd()`             | Working directory for new tasks. Must be absolute or start with `~`: a relative value is refused at task creation, because it would resolve against wherever the service process happens to run.                                                                                                                   |
| `public_dir`                         | `dist`                      | Static assets directory                                                                                                                                                                                                                                                                                              |
| `default_agent`                      | — (required)                | Id of the agent a task targets when it has no binding to inherit from (first task, Root's first use, an inbox message, `/clear` without `agentId`). Must name one of the `[agents.<id>]` tables.                                                                                                                     |
| `agents.<id>.cmd`                    | — (required)                | ACP launch command for that agent, split on whitespace. `<id>` must match `[a-z0-9][a-z0-9-]*`. Paths containing spaces are not supported.                                                                                                                                                                          |
| `hosts.<name>.url`                   | —                           | Owner WebAgent HTTP(S) base URL. `<name>` follows the agent-id pattern `[a-z0-9][a-z0-9-]*`.                                                                                                                                                                                                                        |
| `hosts.<name>.token`                 | —                           | Owner-issued Bearer token, either a literal or a command prefixed with `!`. Commands run through `/bin/sh -c` on each connection attempt; trimmed stdout is kept only in memory.                                                                                                                                        |
| `limits.bash_output`                 | `1048576` (1 MB)            | Max bash output stored in DB per command                                                                                                                                                                                                                                                                             |
| `limits.image_upload`                | `10485760` (10 MB)          | Max image upload size                                                                                                                                                                                                                                                                                                |
| `limits.file_upload`                 | `52428800` (50 MB)          | Max non-image attachment upload size. Server picks the cap from sniffed MIME (`image/*` → `image_upload`, otherwise → `file_upload`).                                                                                                                                                                                |
| `limits.silence_timeout`             | `15` (minutes)              | No-activity threshold for the requester's `no_activity` notice while a dispatch account is open: a running turn, or a `waiting` with no visible wake source. See [Task Obligations](task-obligations.md#silence). |
| `limits.remote_delivery_timeout`     | `10` (minutes; max `1440`)  | Offline handoff timeout for queued hub→owner messages not yet confirmed by `202` or receipt. Only counts while the link has no active watch; receipts and notices do not time out. |
| `limits.cancel_timeout`              | `10000` (10s)               | Time to wait for an agent cancel acknowledgement before marking it unconfirmed; the task stays busy and cancel remains retryable. `0` disables the timeout marker.                                                                                                                                                |
| `limits.recent_paths`                | `10`                        | Max recent paths shown in the `/new` / `+` path pickers; 0 = show all                                                                                                                                                                                                                                                  |
| `limits.recent_paths_ttl`            | `30`                        | Days to keep unused paths before auto-cleanup; 0 = keep forever                                                                                                                                                                                                                                                      |
| `push.vapid_subject`                 | `mailto:webagent@localhost` | VAPID subject for Web Push (email or URL). **Note:** iOS/APNs rejects `localhost` domains — use a real-looking address (e.g. `mailto:noreply@example.com`) in production.                                                                                                                                            |
| `push.global_visibility_suppression` | `true`                      | When `true`, a single client viewing task X suppresses push for task X on **all** endpoints/devices. Set to `false` to disable cross-device suppression as an emergency rollback without code change. See [Visibility Sync & Push Suppression](architecture/client.md#visibility-sync--push-suppression).      |
| `messages.unprocessed_ttl_days`      | `30`                        | Days before an unprocessed unbound inbox message is auto-cleaned. `0` = keep forever. Bound messages attached to tasks are not affected. See [Messages / Inbox](messages.md).                                                                                                                                     |
| `debug.level`                        | `"off"`                     | Inline log level — one of `off \| debug \| info \| warn \| error`. When `level != "off"`, frontend `log.*` records above that level emit both to the DevTools console and inline into the conversation flow (as system messages). Override per page via `?debug=<level>` URL param or persist a local browser override via `/log <level>` (`/log reset` follows config again). |
| `share.enabled`                      | `false`                     | Master kill switch for the share-link feature. When `false`, all `/api/v1/tasks/*/share*` and `/s/*` routes return 410 and `/share` slash commands are hidden. See [Share Links](share.md).                                                                                                                       |
| `share.ttl_hours`                    | `0`                         | Auto-expiry for activated shares. `0` = no expiry; `>0` = hours (capped at 168 / 7d).                                                                                                                                                                                                                                |
| `share.csp_enforce`                  | `true`                      | When `true`, the viewer page sets `Content-Security-Policy`. When `false`, sets `Content-Security-Policy-Report-Only` (browser logs violations to console without blocking — for development).                                                                                                                       |
| `share.viewer_origin`                | `""`                        | Override the base URL returned in `public_url` (e.g. `https://share.example.com`). Empty = same host as the API server.                                                                                                                                                                                              |
| `share.internal_hosts`               | `[]`                        | Hostnames the sanitizer scrubs from outgoing event text (replaced with placeholders). Set to your private domains so internal URLs don't leak to viewers.                                                                                                                                                            |

Unknown top-level keys and unknown keys inside the existing nested tables
(`limits`/`push`/`debug`/`messages`/`share`/`auth`) are ignored, so a config
shared with another build can carry its own sections. Agent and host entries
are strict: a typo such as `cmdd` under `[agents.<id>]` or `toekn` under
`[hosts.<name>]` fails startup.

To use a different ACP-compatible agent backend, change `default_agent` and add its table:

```toml
default_agent = "claude"

[agents.claude]
cmd = "claude-agent-acp"
```

### Multi-host connection

Run WebAgent on both machines. The destination instance must be reachable from
the caller, either on a trusted network or through a private proxy or tunnel.
The default listen address (`127.0.0.1`) is local only.

On the destination, issue a named `api` token
([token API](security.md#token-storage)). On the calling instance, add that
destination under `[hosts.<name>]`. The name is the alias used in Task creation:

```toml
[hosts.workstation]
url = "https://workstation.example.net"
token = "!security find-generic-password -a webagent-workstation -w"
```

This example reads the token from macOS Keychain. `token` can also be the
literal token; keep it private. The `!` command form resolves a fresh value on
every connection attempt. A failed or empty command, rejected token, network
failure, or incompatible protocol makes only that host unreachable; it does
not prevent startup.

After restarting the caller with the new configuration, check
[`GET /api/v1/hosts`](api.md#hosts) or try
[`/new @workstation:`](task-ux.md#choose-an-agent-or-host). The destination does
not need a reverse `[hosts.*]` entry for this connection.

## Pre-1.0 storage reset

Storage changes before 1.0 may be breaking. If a release announces a reset,
follow the [pre-1.0 reset policy](schema.md#pre-10-reset-policy) before starting
it. Resetting only the database keeps `auth.json`; resetting the whole data
directory also removes credentials and attachments.

## Generating a Config

A config file is required. It must declare at least one `[agents.<id>]` table and set `default_agent`; every other setting falls back to a default. `webagent config init` scaffolds one:

```bash
webagent config init                  # write ./config.toml (well-commented template)
webagent config init --force          # overwrite an existing config.toml

webagent config show                          # print the effective merged config (defaults + any overrides) as TOML
webagent config show --config /path/to.toml   # show what a specific config file resolves to
```

`config init` copies the package's bundled `config.toml` — the single source of truth that documents every key with its default and a one-line description. `config show` is useful for "what is actually in effect right now" — handy for debugging an override that isn't taking.

## Service Management

WebAgent includes a built-in daemon with crash recovery:

```bash
webagent start --config config.toml   # start as background daemon
webagent stop                          # stop the daemon
webagent restart                       # atomic restart (Unix) / stop+start (Windows)
webagent status                        # show running state
```

The daemon writes a PID file (`webagent.pid`) into the configured `data_dir`, and a log file (`webagent.log`) in the current directory. The PID file living in `data_dir` lets multiple instances coexist on the same machine — each `--config` points at its own `data_dir` — but `stop`/`status`/`restart` must still see the same `--config` (or run from the same cwd if you rely on defaults) so they resolve to the same PID file. The log file, by contrast, is per-shell.

Pre-1.0 schema changes are breaking and are not migrated or detected: when a
release says so, back up and reset the data directory as described in
[Pre-1.0 reset policy](schema.md#pre-10-reset-policy).

For auto-start on boot, see [Auto-Start on Boot](autostart.md) (launchd, systemd, crontab, and Windows Task Scheduler examples).

## Upgrading the Agent CLI

WebAgent spawns the agent as a child process (e.g. `copilot --acp`). When the agent releases a new version, the running process still uses the old binary. To pick up the update:

1. Update the agent CLI (e.g. `copilot update`, `npm update -g`, etc.)
2. Restart WebAgent — the new process will spawn the updated agent

You can verify versions after restart via `GET /api/v1/version` or the `?` help command in the UI.

## Troubleshooting: Agent Shell Environment

The agent (Copilot CLI) runs its bash tool in a bash task that does **not** source user shell config files (`~/.bashrc`, `~/.zprofile`, `~/.zshrc`, etc.). Instead, the agent's bash tasks inherit the environment of the **parent process** — i.e. the WebAgent server.

If tools like `docker`, `node`, or other CLI programs work in your terminal but not through the agent, it means the WebAgent server process was started without those entries in its PATH.

**Fix**: Ensure the WebAgent startup script (e.g. `run.sh` in the service directory) sets up the required PATH and tool initialization before launching the server. A convenient pattern is to maintain a `~/.bashrc` with environment-only setup (no aliases or interactive config) and `source ~/.bashrc` at the top of the startup script. Restart the service after changes.
