# Features

## Chat

- Real-time streaming responses with Markdown rendering + syntax highlighting
- LaTeX math rendering: inline `$E=mc^2$` and display `$$\sum_i x_i$$` (Temml → MathML, lazy-loaded). Display math must be on its own line (`$$\n…\n$$`), per GitHub/Obsidian/Jupyter convention. CSP-safe (no inline styles).
- Collapsible thinking process display
- Tool call display (status animation, expandable details, diff rendering)
- Agent execution plan display (pending `[ ]` / in-progress `[~]` / done
  `[x]`) with a pinned, scrollable panel above the input. The current plan is
  kept in server memory across turns and page refreshes, then cleared when all
  entries complete or the agent bridge/service restarts.
- Permission confirmation dialog for sensitive operations (Allow / Deny), synced across devices; auto-approved in autopilot mode
- Smart scroll: force-scrolls on load/switch/send, soft auto-scroll during streaming

## Attachments

- Upload any file (button or `^U` shortcut), not just images
- Paste images from clipboard (non-image clipboard items must use the file picker)
- Preview before sending + removable, supports multiple files; images get an inline thumbnail and other files render as a name chip
- Streaming multipart upload — no base64 in the browser
- Server-side storage under `<data_dir>/tasks/<sid>/attachments/`, classified as `image` or `file` from sniffed MIME (drives size cap and per-prompt auto-approve gating)
- Image attachments are referenced by `attachmentId` in the wire protocol; the browser never sees raw bytes after upload, and the server resolves the on-disk path itself

## File Viewer

- `/view` opens a live picker rooted at the current task cwd; type a path to
  filter, tap a folder to enter one level, or use the `..` row to go back
- Dotfiles stay out of the listing until the typed segment starts with `.`, so
  `~/.config` or `.env` are reachable without filling every menu with them
- Absolute `/...` and `~/...` paths can browse anywhere available to the
  single-operator WebAgent process
- Markdown and code/text up to 1 MiB render with the existing chat pipeline,
  syntax highlighting, and line numbers; supported images render inline
- Larger text/images and unknown binaries use the same signed URL for an
  immediate, complete, streaming browser download
- Full-screen viewer with a top-right close button on mobile; responsive
  right-side split keeps chat visible on desktop
- Read-only throughout: special files are rejected, mutable content is not
  cached, and public share links cannot access the local file API

## Bash Execution

- `!<command>` to run shell commands directly
- Real-time output streaming (stderr in red)
- Collapsible output with exit code display
- Cancel running processes
- Cancel is task-scoped inside WebAgent: it requests cancellation of the current ACP turn and stops WebAgent-owned task work (like local `!` bash), but it cannot stop host-level tasks started outside the WebAgent server/runtime
- Agent cancellation remains visibly pending until the agent acknowledges it. If acknowledgement times out, the cancel button stays retryable instead of reporting a false success.
- An unconfirmed agent cancel can also be recovered with `/reload`, which reloads that agent's process and interrupts its in-flight work. A local bash run is app-local: the first cancel sends `SIGINT`, and if the same process is still alive after a short grace period it is killed (`SIGKILL`; Windows uses forced `taskkill`). The run stays tracked until it actually closes, so a repeated cancel, a reload, or a teardown can always reach it, and a replaced run's late close never drops the task's current one.

## Task Management

- Auto-resumes last task on page open, no manual switching needed
- After server restart, restores task context via ACP `loadTask` so conversations can continue
- Task titles: explicitly set via `+<title>` or `/rename`; an unnamed task falls back to its stable id
- Task history persisted in SQLite, survives restarts
- `/switch` lists active tasks (git-branch style, `*` marks current in green)
- `/archive` detaches the current task and its subtree without deleting anything; archived tasks stay runnable but leave `/switch` and the default task list. See [Task Lifecycle](task-lifecycle.md#archived-trees).
- Switching tasks replays full message history
- Rows that name another task mark each reference: struck through once that task exits, struck and followed by its current name once it is renamed. See [Task UX](task-ux.md#task-paths)

## Multiple agents

One server instance can drive several ACP CLIs at once — Copilot, Claude Code,
Gemini CLI, OpenCode, and anything else that speaks ACP. Configure each as its
own `[agents.<id>]` table and name one as `default_agent`; see
[Configuration](configuration.md#acp-compatible-agents). The id is the display
name: it is what you type in a coordinate and what the status bar shows.

- **A Task's agent is provenance, not a scope.** There is one task tree, not one
  per agent. Every Task records the agent it was created for, and every list,
  search, and `@` reference spans all of them.
- **Choose it at creation.** `/new copilot:~/repo` and `+docs copilot:~/repo`
  parse the optional `<agent-id>:` prefix; without it a Task inherits the current
  Task's agent. A relative or `~` path is expanded against the current Task's
  cwd, and a coordinate with no path starts in that same cwd — choosing a
  different agent never moves the new Task.
- **Rotate it in place.** `/clear copilot:` replaces the execution: the Task,
  its history, attachments, cwd, and position in the tree stay, the new agent
  starts a fresh ACP session, and the transcript records the rotation.
- **Agents come and go independently.** Nothing starts at boot; an agent starts
  on demand, and a missing CLI makes only that agent's Tasks unavailable — the
  server, the other agents, and their Tasks keep working.
- **Children may run elsewhere.** `task_create` accepts `agent`, so a parent on
  one agent can dispatch to a child on another; `model` and `thinking` are
  passed through and validated by the target session, and an unknown agent or an
  unsupported value fails with the target's own candidates.

### Unattended dispatched work

A turn opened by an agent's message or by a runtime reminder is **delegated**:
nobody is watching that Task's own page, so the host answers its tool-permission
requests itself (`allow_once`, otherwise `allow_always`) instead of waiting for
a click that will never come. Each answer is a stored `permission_response`, so
the audit is complete even though nothing was asked.

Your own turns are untouched: a turn you open still prompts for permissions,
still respects the Task's `mode` (an autopilot-classified mode answers for you),
and still pages or pushes when the tab is not focused. An agent that messages a
Task makes that turn unattended — including a Task you are watching.

Stop dispatched work with `task_cancel` (the agent-side tool) or the cancel
button: it ends the current execution, keeps the Task and its history, and
leaves a two-sided transcript row naming who cancelled what and why.

Only agents that consume the injected `mcpServers` entry can collaborate; one
that ignores it still works as a chat backend, it just cannot call `task_*`
tools. See [Task MCP Control Plane](task-mcp.md).

## Slash Commands

Type `/` to trigger an autocomplete menu with arrow keys to navigate, Esc to close.

| Key       | In menu                       | Without menu       |
| --------- | ----------------------------- | ------------------ |
| `Tab`     | Fill selected item into input | —                  |
| `Enter`   | Send current input            | Send current input |
| Click/Tap | Fill and send (Tab + Enter)   | —                  |

Commands with submenus (`/model`, `/mode`, `/think`, `/notify`, `/switch`, `/clear`, `/view`, `/inbox`, `/log`, `/plan`) show a picker after typing the command and a space. Tab completes the selection into the input so you can review or edit before pressing Enter to send. Task creation and collaboration use `+` / `@` autocomplete.

| Command               | Description                                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `/help` (or `?`)      | Show help                                                                                                                     |
| `+<title> [<cwd>]` | Create a named child task without switching to it; the title is the `@` address and an optional `<cwd>` (spaces allowed) sets its working directory. Send the first instruction separately with `@<title> <body>`. |
| `@<task-path>` | Navigate to a visible Task, or browse one level with a trailing `/` (for example `@../`). |
| `@<task-path> <body>` | Send a graceful collaboration message to a reachable parent, direct child, or sibling Task selected through the path picker. Targets marked `navigation` are rejected for delivery. |
| `/model [name]`       | Switch model (fuzzy match, e.g. `/model opus`)                                                                                |
| `/new [cwd]`          | Create an unnamed child task under the current task, optionally in another cwd (recent-paths picker; use `+` to name it)       |
| `/mode [name]`        | Switch mode (Agent / Plan / Autopilot)                                                                                        |
| `/think [level]`      | Set thinking effort (low / medium / high)                                                                                     |
| `/notify [on\|off]`   | Toggle push notifications                                                                                                     |
| `/inbox`              | Manage inbox — pick a pending message to consume (opens a new task), or use `/inbox dismiss` to ack it. See [Messages / Inbox](messages.md). |
| `/log [level]`        | Set local log level (`off`, `debug`, `info`, `warn`, `error`, `reset`). Log records render inline as system messages.         |
| `/plan [show\|hide\|toggle]`  | Toggle, show, or hide the current pinned plan panel                                                                           |
| `/cancel`             | Cancel current response                                                                                                       |
| `/clear [agent:][cwd]` | Clear current context while keeping task history, optionally in another cwd or on another local agent (relative paths resolve against the current task's cwd; model/think inherited when agent is unchanged) |
| `/compact`            | Summarize the current conversation; the visible history stays and the next message continues with a compacted context         |
| `/reset`              | Reset local frontend state for this device (keeps login token)                                                                |
| `/switch <title\|id>` | Switch task (match by title or ID prefix)                                                                                  |
| `/archive [query]`    | No argument: archive the current task and its subtree (no confirmation; Root is refused). With a query: open a matching archived task (match by title or ID prefix). `/archive restore <query>` re-attaches a unique archived tree top to its original parent, or to Root when that parent is gone. |
| `/rename <new title>` | Rename task                                                                                                                |
| `/exit`               | End current task and return to its parent; on Root, reset Root and delete its descendant tree                            |
| `/reload`             | Reload agent subprocess (pick up CLI upgrades, new skills)                                                                    |
| `/logout`             | Log out — clear local token and return to login page                                                                          |
| `/token`              | Manage API tokens (list, create, revoke) — see [Auth & Security](security.md)                                                 |
| `/share`              | List active public shares · Enter creates a read-only snapshot (preview → `^P` publish / `^C` cancel). See [Share Links](share.md). |
| `/view [path]`        | Browse local folders; preview supported files up to their cap or directly download larger/unknown files                               |

Type `?` for inline help listing all commands and shortcuts. See [Task UX](task-ux.md) for the complete `+` / `@` path, autocomplete, and Enter / Tab / Click contract.

### Agent commands (`//`)

Agent commands are agent-specific: they are advertised and implemented by the
current Agent, not by WebAgent. Type `//` to see the commands available for the
current task. WebAgent sends the selected command as a normal Agent turn, so
it cannot run while that task is busy. Command names, arguments, and behavior
may differ between Agent implementations or versions.

WebAgent stores and displays the original `//command` text, then converts it to
the Agent's canonical `/command` form only at the ACP boundary. Commands are
validated against the latest command list before they are sent.

Some commands may conflict with WebAgent's own state or may not work fully when
they depend on CLI-only UI or behavior that ACP does not expose. WebAgent can
synchronize a change only when the Agent reports it through ACP. For example,
model changes normally arrive through a configuration update and appear in the
status bar. ACP currently has no task working-directory update, so an Agent
command that changes cwd can leave the Agent's internal cwd different from
WebAgent's status bar, local `!` bash cwd, persisted task cwd, and
restart/restore cwd. Prefer WebAgent's local command when an equivalent exists;
otherwise treat the Agent command as an agent-side operation whose effects may
not be reflected everywhere in WebAgent.

## Keyboard Shortcuts

| Shortcut      | Action                                                      |
| ------------- | ----------------------------------------------------------- |
| `Enter`       | Send message                                                |
| `Shift+Enter` | New line                                                    |
| `Ctrl+C`      | Cancel current response (native copy when text is selected) |
| `Ctrl+M`      | Cycle mode (Agent → Plan → Autopilot)                       |
| `Ctrl+U`      | Attach file (any type)                                      |

Tap the `❯` prompt indicator to cycle mode.

### iOS PWA keyboard recovery

iOS WebKit can rarely leave the input focused while the keyboard is unusable.
If the keyboard is completely hidden, tap the input once to clear the stale
focus, then tap it again to reopen the keyboard. If the keyboard accessory bar
is still visible but the main keys are missing, double-tap the bottom status
bar (`model · cwd`), then tap the input. The status-bar gesture avoids
interfering with native double-tap text selection inside the textarea.

## Theme

- Dark / light / system, toggle with `◑`
- Terminal-style UI (monospace font, `>_` logo)
- Preference saved to localStorage

## Push notifications

`/notify on` subscribes the current device; push is suppressed for a task while
any of your clients is viewing it.

- **Activating on a new device**
  1. **iOS**: install the PWA to the home screen (Add to Home Screen) — Safari
     tabs do not support the Push API.
  2. Open the app and type `/notify on`, then allow the browser's notification
     permission prompt.
  3. If notifications stop after a server update or a VAPID key change,
     re-install the PWA (remove it from the home screen and add it again), then
     `/notify on` again. Toggling `/notify off` → `/notify on` may not be enough
     while the service worker cache is stale.
- **Lost notifications** — run `/notify off` then `/notify on` to re-subscribe
  with a fresh endpoint; an old endpoint may have been removed after repeated
  delivery failures.
- **iOS and the VAPID subject** — Apple's push service rejects VAPID subjects
  with a `localhost` domain (`403 BadJwtToken`); set `push.vapid_subject` to a
  real-looking address such as `mailto:noreply@example.com`
  ([Configuration](configuration.md)). After changing it, delete
  `data/vapid.json` to regenerate the keys; every client must subscribe again.

## Other

- PWA support (installable to home screen)
- Web Push notifications — background alerts when no browser tab is visible (use `/notify on`)
- Inbox (`/inbox`) — a structured-notification primitive for cron jobs, webhooks, and other local tools. External senders `POST` to `/api/v1/messages`; the user engages on their own terms. See [Messages / Inbox](messages.md).
- SSE auto-reconnect (3s retry on disconnect)
- 15s SSE heartbeat keepalive (also drives push visibility refresh — see [architecture](architecture/client.md#visibility-sync--push-suppression))
- Auto-expanding input box
- Mobile-friendly layout
- Multi-client broadcast (events synced across devices)
