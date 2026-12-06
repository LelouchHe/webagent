# Server Architecture

The server holds WebAgent's logic. Clients stay thin: the browser and any other
REST client reach it through the HTTP API, and agents reach it through MCP
tools. The design principle is that **the server is neutral**: a capability
behaves the same whichever entrypoint invoked it, and the entrypoints only
parse, authenticate, and present.

This document describes the server **as it is built today**, including its
caller-typed command rules ([Caller rules](#caller-rules)) and the protocol
mechanisms kept intentionally at the entrypoints
([Entry mechanisms](#entry-mechanisms)).
The entrypoint contracts live in [Client Architecture](client.md) and
[MCP](mcp.md); the cross-instance direction lives in
[Multi-host](multi-host.md). Rules that every change must keep are in
[Implementation Invariants](../implementation-invariants.md).

## Overview

```text
 Browser / REST clients                     ACP agents
   REST + SSE  (/api/v1/**)                  MCP tools  (/mcp, Streamable HTTP)
          |                                          |
          v                                          v
 +-------------------------------+     +----------------------------------+
 | HTTP router (http/index.ts)   |     | MCP entry  (mcp/index.ts)        |
 |  request boundary, auth gate  |     |  capability token -> AgentCaller |
 |  task routing layer           |     |  tool registration (mcp/tools.ts)|
 |   (http/task-routing.ts,      |     +----------------+------------+----+
 |    host/addressing.ts)        |                      |            |
 |   id elsewhere -> peer, raw   |                      |            |
 |   id local -> fall through    |                      |            |
 |  ops adapter (ops-adapter.ts) |                      |            |
 |  share / files sub-routers    |                      |            |
 |  task routes -> UserCaller    |                      |            |
 +---------------+---------------+                      |            |
                 |   task routes          task tools    |            | directory tools
                 +----------------+---------------------+            |
                                  v                                  v
          TaskOps (api/tasks.ts, api/task-commands.ts)    DirectoryOps (api/directory.ts)
                                  |                                  |
                                  v                                  v
 +--------------------------------------------------------------------------+
 | commands/  createTaskOps(host: TaskHost)                                 |
 |            createDirectoryOps(host: DirectoryHost)                       |
 |   ESLint-closed: only siblings, api/index.ts, host/api.ts, audited       |
 |   pure leaves                                                            |
 |   reads, writes, phased, lifecycle, collaboration, relations, directory  |
 |   caller rules, pure decisions, result normalization                     |
 +------------------------------------+-------------------------------------+
                                      | one routed call per command
                      +---------------+--------------------+
                      v                                    v
          TaskHost port (host/api.ts)          DirectoryHost port (host/api.ts)
          routed by host/tasks.ts              routed by host/directory.ts:
                      |                          caller generation gate, then
                      |                          agents, host omitted -> host/local/directory.ts
                      |                          agents, named -> HostConnection (Multi-host)
                      |                          hosts -> in-memory HostRegistry status
                      |
          +-----------+----------------------------+
          v                                        v
 +-----------------------------------+   +-------------------------------+
 | host/local/                       |   | host/remote/ (existing        |
 |  adapter.ts composes task-reads,  |   |  branches only): create,      |
 |  task-writes, task-lifecycle,     |   |  cancel, history reads, link  |
 |  task-prompt, task-compact,       |   |  send, list status, delete    |
 |  task-permissions, task-bash,     |   |  cascade                      |
 |  task-cancel-record               |   +-------------------------------+
 +-----------------+-----------------+
                   |
                   v
 +--------------------------------------------------------------------------+
 | Domain runtime                                                           |
 |  TaskManager (task/): tasks, turns, buffers, deliveries, rotation        |
 |  Store (store/): SQLite persistence of tasks and raw ACP events          |
 |  ExecutionAuthority, TaskState, ObligationController, TaskTreeLock       |
 +------------------------------------+-------------------------------------+
                                      |
                                      v
 +--------------------------------------------------------------------------+
 | Execution: AgentRegistry -> ExecutionAdapter -> AgentBridge              |
 |            (one ACP subprocess per started agent, started on demand)     |
 +------------------------------------+-------------------------------------+
                                      | ACP events
                                      v
 +--------------------------------------------------------------------------+
 | Egress: handleAgentEvent (event-handler.ts) -> Store + TaskState         |
 |         -> SseManager (sse-manager.ts) -> clients; PushService           |
 +--------------------------------------------------------------------------+

 Outside TaskOps: inbox, share, uploads / signed downloads, file viewer, link
 sync, bearer SSE streams, SystemService.
```

All REST task routes and all MCP task tools reach the domain core through the
single `TaskOps` command surface (`src/api/tasks.ts`, implemented in
`src/commands/`). Each task command in `src/commands/` makes exactly one routed
call to the neutral `TaskHost` port (`src/host/api.ts`), and ESLint enforces that
`src/commands/**` cannot import `store/`, `task/`, concrete `host/` modules, or
arbitrary helpers. The routed `TaskHost` (`src/host/tasks.ts`) delegates local
execution to `src/host/local/` (`adapter.ts` and `task-{reads,writes,lifecycle,prompt,compact,permissions,bash,cancel-record}.ts`)
and preserves the existing remote branches (`host/remote/`). The routed layer
does not read `store/` or `task/` directly; this is enforced by lint. The MCP
agent
directory follows the same two-layer pattern: `DirectoryOps`
(`src/api/directory.ts`, implemented in `src/commands/directory.ts`) makes one
routed call per command to the neutral `DirectoryHost` port (`src/host/api.ts`),
and the routed `DirectoryHost` (`src/host/directory.ts`) enforces caller
generation authority via `ExecutionAuthority` before dispatching local
(`src/host/local/directory.ts`) or remote (`HostRegistry`). REST agent
directory routes (`GET /api/v1/agents`, `GET /api/v1/agents/:id`,
`POST /api/v1/agents/:id/probe`) stay on `SystemService`, alongside other
non-task capabilities (inbox, share, uploads/downloads, file viewer, link sync,
bearer SSE) outside `src/commands/`. Shared and caller-specific commands
keep each entrypoint's request parsing, authorization rules, audit attribution,
and wire presentation.

## Entrypoints

### HTTP

`createRequestHandler()` in `src/http/index.ts` owns the HTTP dispatcher and
handles requests in this order. The composition root injects the shared
`TaskOps` instance; every REST task route that reaches it parses its HTTP
input, constructs a typed `UserCaller`, invokes one `TaskOps` method, and
serializes the typed result onto the wire. REST requests addressed by task id
first pass the task routing layer (step 3): only requests for local tasks
reach `TaskOps`; requests for tasks elsewhere are forwarded unchanged and
never enter Core.

1. **MCP** — `/mcp` is claimed first; that endpoint authenticates with its own
   per-session capability, not with a Bearer token.
2. **Auth gate** — any `/api/**` path outside the public whitelist in
   `src/auth-middleware.ts` requires a Bearer token (`admin` or `api` scope);
   `/api/v1/tokens` writes also enforce `admin` scope here before idempotency
   replay.
3. **Task routing layer** (`src/http/task-routing.ts`, decisions from
   `src/host/addressing.ts`) — for REST routes addressed by a task id
   (including `POST /api/v1/tasks/:id/create[?host=H]`), decides before any `ops`
   claim whether the target is local, forwarded to a direct child edge, or
   fanned out to child edges with `X-WebAgent-Parents`. Local requests fall
   through to the steps below; forwarded requests reuse the raw URL and body
   bytes with a per-hop bearer and return the executor's response unchanged.
   See [Addressing](./multi-host.md) for the rules and why they terminate.
4. **HTTP `ops` idempotency adapter** (`src/http/ops-adapter.ts`) — handles
   `X-Client-Op-Id` across `/api/**` writes before sub-routers run: rejects
   unsupported credential/upload routes (`400 op_id_not_supported`) and
   malformed/duplicate headers (`400 invalid_op_id`), passes headerless writes
   and fact-based routes straight through, and deduplicates all other writes
   through `OpsStore` (`src/store/ops.ts`, 24h TTL) and in-flight coalescing.
5. **Share routes** (`src/share/routes.ts`) — public viewer paths and owner
   share endpoints, claimed before the generic API branch.
6. **File routes** (`src/http/files.ts`) — task-less, read-only access to
   local paths (`/api/v1/files/{info,list,content}`); `content` is served only
   through an HMAC-signed URL.
7. **`/api/v1` and `/api/beta` routes** — tasks, messages, permissions, config,
   recent paths, tokens, bash, attachments, SSE streams, inbox, push, and the
   rest of the [API Reference](../api.md).
8. **Static files** — the app shell and hashed bundles; HTML entrypoints are
   registered in `HTML_ENTRYPOINTS`.

``withRequestErrorBoundary()` (`src/request-boundary.ts`) wraps the handler so a
malformed request or an unexpected throw answers with an error instead of
crashing the process. `GET /api/v1/events/stream` uses normal bearer auth and a
required `source` query. Token, signed-URL, and CSP rules are in
[Security](../security.md).

### MCP

`src/mcp/server.ts` serves the MCP control plane to ACP sessions over
Streamable HTTP. WebAgent mints a capability token for each session it starts
(`src/mcp/capability.ts`) and injects the `lelouchhe_webagent` server into that
session. Each request authenticates with the capability; the endpoint checks
that the task is active and freezes the caller as a `TaskCaller` (the task, its
agent, and the execution generation the capability was promoted for).
`src/mcp/tools.ts` registers the `task_*` tools and calls the `TaskOps` port;
the `task_create` description is rebuilt per request from the running
configuration. The tool contracts are in [Task MCP Control Plane](../task-mcp.md).

### Composition root

`src/server.ts` is the only place that assembles the server. It loads the
configuration, constructs the Store, TaskManager, AgentRegistry, SseManager,
PushService, ClientRegistry, AuthStore, and HostRegistry, wires the
broadcast callbacks, builds the routed `TaskHost` (`createTaskHost` over
`createLocalTaskHost` and `HostRegistry`) and the sole `TaskOps` instance via
`createTaskOps(host)` (`src/commands/index.ts`), builds the routed
`DirectoryHost` (`createDirectoryHost` over `createLocalAgentDirectory`,
`HostRegistry`, and `tasks.authority`) and `DirectoryOps` via
`createDirectoryOps(directoryHost)` (`src/commands/index.ts`), injects `TaskOps`
into `CoreServices` (HTTP router) and both `TaskOps` and `DirectoryOps` into the
MCP entry factory, builds the request handler, and creates one transport per
agent with its event listener. It also owns graceful shutdown. `src/startup-checks.ts` and
`src/preflight.ts` run before any of this on every launch path, and
`src/daemon.ts` implements the background service commands
([Configuration & Operations](../configuration.md)).

## Domain core

| Module | Responsibility |
| --- | --- |
| `src/task/` | Live task runtime (`index.ts` facade + `types.ts`, `bash.ts`, `turns.ts`, `config-warm.ts`, `delivery.ts`, `create.ts`, `execution.ts`, `lifecycle.ts`): creation (one entry point for REST create, inbox consume, and `task_create`), prompt submission slots, chunk buffers, collaboration delivery drain, bash processes, compaction and clear rotation, deletion and Root replacement. Real live-only facts broadcast through callbacks injected by `server.ts`; persisted facts publish from Store's outer commit. |
| `src/store/` | SQLite persistence: tasks, bindings, raw ACP events, messages and deliveries, attachments, shares, push subscriptions, HTTP `ops` records, recent paths. See [Database Schema](../schema.md). |
| `src/store/` | Store collaborators: `ops.ts` (`OpsStore`: bounded-TTL `ops` claim, complete, and sweep), `collaboration-messages.ts` (REST collaboration message create-or-replay by derived Message id), and for multi-host persistence `remote-relations.ts` (`remote_tasks`), `link-outbox.ts` (`outbox`, `outbox_cursors`, push cursor), `link-apply.ts` (inbound apply, receipts, notices, rejection and timeout failures), and `internal.ts` (the `StoreInternal` handle they share). See [Multi-host](./multi-host.md). |
| `src/execution-authority.ts` | Which execution may still write to a task: the binding, the per-task generation (not persisted), and the lease validated at the write boundaries. |
| `src/task-state.ts` | Per-task runtime state (busy, streaming, pending permissions, plan): a snapshot on connect plus incremental `state_patch` events. |
| `src/obligation-controller.ts`, `src/task-collaboration.ts`, `src/collaboration-message.ts` | Directed-dispatch accounts, reminders, and notices; the arming policy; runtime message titles. See [Task Obligations](../task-obligations.md). |
| `src/task-tree-lock.ts` | In-process hierarchical lock for structural tree mutations. |

`Store` is the only persistence entry point. It constructs the multi-host
collaborators once and keeps thin delegates, so callers never import
`src/store/`. The collaborators reach Store internals only through
`StoreInternal` and run on the same database handle inside the caller's
transaction:

```text
 TaskManager, host/, http/, link-sync
        │  store.<method>(…) / store.ops.<method>(…)
        ▼
 ┌─────────────────────────────────────────────────────────────────────┐
 │ Store (store/)    tasks, bindings, events, messages and deliveries,  │
 │                   attachments, shares …; writeOutbox / outbox flush; │
 │                   ops: OpsStore (store/ops.ts — ops table, 24h TTL); │
 │                   thin delegates for the link and relation API        │
 └──────┬──────────────────────────┬──────────────────────────┬─────────┘
        │ StoreInternal            │ StoreInternal            │ StoreInternal
        ▼                          ▼                          ▼
 RemoteRelationsStore       LinkOutboxStore  ◄────────  LinkApplyStore
 remote-relations.ts        link-outbox.ts              link-apply.ts
 remote_tasks rows,         outbox, outbox_cursors,     push / feed apply, receipts,
 parent / child lookups     enqueue, read, cursor       notices, rejection and
        ▲                   advance + absorption         timeout failures
        │                          ▲                          │
        └──────────────────────────┼──────────────────────────┘
                                   │
 Store.transitionDeliveryStatusInTransaction ── receipt enqueue (same tx)
```

General `/api/**` writes with `X-Client-Op-Id` pass through `createOpsAdapter()`
(`src/http/ops-adapter.ts`) backed by `OpsStore` (`src/store/ops.ts`):

```text
 http/index.ts   Bearer auth + host allowlist + static /tokens admin gate (401/403)
        │
        ▼
 http/ops-adapter.ts  (/api/** POST | PUT | PATCH | DELETE)
   no X-Client-Op-Id ─────────────────────────────────────► run innerHandler unbuffered
   reject list (/tokens, /attachments) ───────────────► 400 op_id_not_supported
   empty / >128 / duplicate physical header ──────────────► 400 invalid_op_id
   bypass list (/tasks, /tasks/:id/messages, /link/entries)► run fact-based handler
   read full body (abort before EOF → close, no claim)
   key = opIdentity(OPS_NAMESPACE, token:<name>, opId)
   fingerprint = sha256(method + "\0" + url + "\0" + rawBody)
        │
        ├─ inFlight.get(key)? ─ differs ──────────────────► 409 op_conflict
        │                     ─ same ─────────────────────► await promise ─► write response
        ▼
   store.ops.claim(key, fingerprint, now)  [one sync tx, 24h TTL]
        ├─ conflict (unexpired, fingerprint differs) ─────► 409 op_conflict
        ├─ pending  (unexpired, status IS NULL, no flight)► 409 op_aborted
        ├─ replay   (unexpired, status != NULL) ──────────► write stored {status, headers, body}
        └─ new      (missing or age >= 24h)
             │  buffer body on original req (WeakMap); register inFlight
             │  run innerHandler on ResponseCapture (reject or unended → 400/500)
             │  store.ops.complete(key, response, createdAt)  [persist before socket write]
             └────────────────────────────────────────────► write response to caller & waiters

 ops row lifecycle:
   (missing | age >= 24h) ──claim()──► pending (status = NULL) ──complete()──► completed
                                           │                                       │
                                  (process crash/exit)             sweep() (age >= 24h, not inFlight)
                                           ▼                                       ▼
                                   orphan pending → 409 op_aborted              deleted
```

The REST collaboration message route has its own handler and collaborator.
Store keeps a thin delegate; the route reaches it only through `TaskOps` → `TaskHost` → `host/local/`. Unlike the
multi-host collaborators above, `CollaborationMessagesStore` opens its own
transaction:

```text
 http/index.ts   authentication and route scope (401/403)
        │ dispatch
        ▼
 http/collaboration-messages-route.ts
   X-Client-Op-Id present but invalid → 400; body shape → 400
   messageId = opIdentity(fixed ns, token:<authenticated name>, opId) | random if no header
        │ TaskOps.sendCollaborationMessage(UserCaller, …)
        ▼
 commands/collaboration.ts ──► TaskHost.sendCollaborationMessage (host/tasks.ts, local only)
        ▼
 host/local/task-lifecycle.ts ──► store.createOrReplayCollaborationMessage
        ▼
 Store (delegate) ──► CollaborationMessagesStore (store/collaboration-messages.ts), one tx:
   source live? ─ no ─────────────────────────────► source_not_found ─► 404
   row for messageId? ─ yes, same content ────────► replayed ─────────► 202, no effects
                      ─ yes, differs ─────────────► conflict ─────────► 409
   target live? ─ no ─────────────────────────────► target_not_found ─► 404
   target = source? ─ yes ────────────────────────► same_task ────────► 400
   insert messages, projections, delivery, event ─► created ──────────► activity, SSE,
                                                                        202, then drain
```

Behavior that spans these modules:

- **Busy→idle unfinished-work recovery**: `TaskManager.syncBusy()` is the single normal state edge for recovery. When a task transitions from busy to idle, it schedules one microtask through its private `scheduleUnfinishedWorkRecovery()` helper if queued collaboration deliveries remain; the recovery drains deliveries and never submits a handoff reminder. Per-task deduplication prevents re-entry loops, and deletion/reset/rotation guards prevent work from being started during cleanup. The condition is intentionally independent of which busy source just ended, so new busy sources cannot silently strand work. **Reload exception:** `bridge.restart()` intentionally clears busy state directly while the ACP bridge is unavailable and cancels pending submissions; it does not submit recovery during restart, and queued work waits for the next explicit interaction/drain after the bridge is ready.
- **Model inheritance**: A newly created task inherits the current task's saved model when available; restored tasks keep their own persisted model. Mode is NOT inherited — new tasks always start in agent mode.

The task model — states, transitions, and what each keeps or drops — is in
[Task Lifecycle](../task-lifecycle.md); naming is in
[Vocabulary](../vocabulary.md).

## Execution

| Module | Responsibility |
| --- | --- |
| `src/agent-registry.ts` | Which agents exist, and a started adapter for one on demand. Starts and reloads share a single-flight slot per agent, so one agent never has two live processes. |
| `src/execution-adapter.ts` | One agent-scoped execution environment: the facts that belong to the process driving ACP sessions for one configured agent (config schema, agent identity), not to any task. |
| `src/bridge.ts` | `AgentBridge`: one ACP subprocess per started agent, multiplexing that agent's sessions; handshake, session create/restore/prompt/cancel, permission responses, and event emission. |
| `src/attachment-dispatch.ts`, `src/attachment-interceptor.ts` | Turning uploaded attachments into ACP prompt blocks; auto-approving agent reads of known attachment paths. |

A task's execution comes from its binding. No agent process starts at boot;
the first operation that needs a task's execution resolves its agent through
the registry. ACP compatibility and extensions are in
[ACP Integration](../acp.md).

Behavior of an agent's execution:

- **Handshake protocol version is checked**: `bridge.start()` refuses an agent whose `InitializeResponse.protocolVersion` is not exactly `PROTOCOL_VERSION`, on the same path as a refused handshake — the child process is reaped, the bridge stays not-ready, and the error names the version the agent reported. *Why:* `protocolVersion` is the only signal that says which event stream we will be reading, so an unknown version means every later render and persisted row would be an interpretation we cannot defend; a failed start is diagnosable, a silent mis-read is not. Capability gates (below) describe drift *within* v1; this refuses a different protocol.
- **Agent reload**: `bridge.restart()` kills and re-spawns the agent subprocess without restarting the server. Cancels active prompts, flushes buffers, cleans up state. Tasks restore lazily via `ensureResumed()`. Triggered by the `/reload` slash command through `POST /api/v1/tasks/:id/reload` (the bound agent of that task, routed to its owner) or the instance-level `POST /api/v1/agents/reload` (every agent already started on this instance). Retries start 3× with exponential backoff.
- **Task restore**: `bridge.loadSession()` restores ACP context after server restart, preferring advertised `session/resume` over advertised `session/load`. Capability gates come from `InitializeResponse.agentCapabilities`, with resume/retirement under `sessionCapabilities`; neither restore capability means a user-actionable failure, never a fresh session. During restore, `restoringTasks` Set suppresses duplicate transcript storage/broadcast.
- **Silent sessions**: The bridge's silent-session variant suppresses normal UI events for internally created sessions and for the temporary text capture behind compact summarization. Silence is an execution property, not a creation property: a session mapped to a real Task is never silent, so a persisted, user-visible Task keeps streaming and persisting from its first prompt. Suppressing a Task's *creation announcement* is a separate decision (`announce: false`, used by inbox consume); it must not also mute the execution. `promptForText` restores whatever silence a session already had instead of unmuting it when the capture ends. Automatic task-title generation was removed; titles come from creation (`+<title>`, `/rename`) or default to the task id.

## Events and egress

`AgentBridge` emits `AgentEvent`s. `handleAgentEvent()` in
`src/event-handler.ts` is the single consumer: it aggregates streamed chunks,
persists events to the Store, updates `TaskState`, and hands frames to the
`SseManager`. `PushService` receives the notifiable events.

- **SSE** — `SseManager.broadcast()` sends task and instance frames by source;
  committed persisted rows use the outer-commit feed path. A
  `linked-tasks` stream receives only task frames belonging to subtrees whose
  top-level external parent names the authenticated peer. One persistent
  linked-task reader per configured peer maps the outer `root` field back to a
  local parent and sends the frame through the same manager path as local
  frames; only that `root` routing field changes. `tasks` subscribers see all
  local and forwarded task frames. See [Multi-host SSE](multi-host.md#sse-relay).
  Every 15s, one heartbeat loop refreshes liveness and checks token-hash
  revocation for all sources.
- **Egress rewrites** — the internal lease stamp is dropped before an event
  leaves the server; attachment paths are relabeled and image URLs are signed at
  egress, never in storage
  ([Attachment label egress rewrite](../implementation-invariants.md#attachment-label-egress-rewrite)).
- **Event aggregation** — `message_chunk` / `thought_chunk` are buffered in memory, flushed to DB as full `assistant_message` / `thinking` on boundaries (tool_call, plan, prompt_done).
- **Multi-client** — every connected client receives the events of the tasks
  it watches, so permission responses, user messages, and bash output stay in
  sync across devices; `broadcast()` supports sender exclusion.
- **Push** — see [Web Push](#web-push).

The SSE frame formats and replay rules are in the
[API Reference](../api.md#sse-event-reference); the client side of the stream
is in [Client Architecture](client.md#connection-lifecycle).

### Web Push

`src/push-service.ts` sends VAPID-based Web Push notifications through
`web-push` for `permission_request`, `prompt_done`, and `bash_done`.
Subscriptions are stored in SQLite. The endpoints live under `/api/beta/`
because push is browser-specific; other client types would need their own
notification mechanism.

- **Global task visibility** — if any client is visible and viewing a task,
  push for that task is suppressed on every endpoint; a task the user is not
  looking at still pushes to all devices. `src/client-registry.ts` holds the
  visibility records; how and when clients report them is in
  [Client Architecture](client.md#visibility-sync--push-suppression).
- **Subscription cleanup** — a `410 Gone` removes the endpoint immediately; any
  other error repeated 5 times in a row (`MAX_CONSECUTIVE_FAILURES`) removes
  it; a successful send resets the count.

Activating push on a device and troubleshooting are in
[Features](../features.md#push-notifications).

## Cross-cutting mechanisms

- **Idempotency** — the browser sends `X-Client-Op-Id` with user actions.
  Task create, REST collaboration messages, and `POST /api/v1/link/entries`
  bypass `ops` and derive their fact ids directly
  ([Multi-host: Idempotent operations](./multi-host.md#idempotent-operations)).
  `POST /api/v1/tokens` and `POST /api/v1/tasks/:id/attachments` reject
  `X-Client-Op-Id` with `400`
  (`op_id_not_supported`). All other `/api/**` writes enter the HTTP `ops`
  adapter (`src/http/ops-adapter.ts` + `src/store/ops.ts`, 24h TTL) after
  Bearer authentication and static `/api/v1/tokens` admin checks: same
  `(caller, opId)` and request fingerprint replays the persisted response or
  coalesces in-flight; mismatched fingerprints return `409 op_conflict`;
  crash-orphaned `pending` rows return `409 op_aborted`. Prompt and task delete
  still forward the validated `X-Client-Op-Id` for SSE echo correlation. MCP
  callers supply no op id; `task_create` generates one and passes it to the
  shared create path.
- **Errors** — REST answers with an HTTP status and a JSON `{ error }` body;
  MCP answers with tool-error text written for the calling agent
  (`src/mcp/create-errors.ts` for `task_create`).
- **Logging** — runtime code uses `src/log.ts`, the mirror of the frontend
  logger; one `debug.level` setting controls both.
- **Configuration** — TOML parsed and validated in `src/config.ts`
  ([Configuration & Operations](../configuration.md)).
- **Timestamps** — storage and API use ISO-8601 UTC
  ([API Reference](../api.md#timestamps)).

## Request paths

**A browser creates a task** (`/new`, `+`): `POST /api/v1/tasks/:id/create` →
single-task routing addresses `:id` to its owner → the HTTP entry checks
`taskOps.executionAvailable`, parses its REST fields, and calls
`TaskOps.createFromRest()` with a `UserCaller` → `src/commands/lifecycle.ts` validates title/parent defaults and
target coordinates and calls `TaskHost.create()` once → Host selects
LocalHost (`src/host/local/adapter.ts`) → LocalHost chooses the target agent,
resolves its transport, and calls `TaskManager.createTask()` → the task row,
binding, and creation record are persisted → `task_created` is broadcast.

**A browser or agent creates a remote task** (`agent@host` in UI, `?host=<neighbor>`
on `POST /api/v1/tasks/:id/create` or `host` in MCP `task_create`): REST calls
`TaskOps.createFromRest()` and MCP calls `TaskOps.create()`, both delegating to
`TaskHost.create()` → Host validates the initiating caller/parent before
dispatch and sends `POST /api/v1/tasks` through the configured `HostConnection`
(with `{ parentId, agentId, ... }` and no `X-WebAgent-Parents`), checking the
`beforeSend` caller/parent fence after credential resolution before the initial
send and before every retry → the peer executes `POST /api/v1/tasks` locally
without addressing (external parent allowed) and commits a Task, execution
binding, and external-parent link before answering with the effective `task`
plus optional `session` result → back on the initiator, Host re-checks the
caller/parent after the peer response before recording its child link (failing
with `partial_success` if the caller rotated or the parent disappeared while the
placement request was in flight) and preserves the REST or MCP response shape.

**An agent creates a task** (`task_create`): MCP → `TaskOps.create()` with an
`AgentCaller` → `src/commands/lifecycle.ts` validates target coordinates and
calls `TaskHost.create()` → Host checks the generation-fenced principal and
selects LocalHost for a short agent id → LocalHost resolves cwd relative to the
caller and calls `TaskManager.createTask()` → the caller's transcript records
the creation.

**A user sends a prompt**: `POST /api/v1/tasks/:id/prompt` →
`TaskOps.submitPrompt()` → `TaskHost.submitPrompt()` →
`src/host/local/task-prompt.ts` runs resolve → reserve → resume → lazy body
read → persist/handoff → `bridge.prompt` → synchronous ack (a rejection before
transfer can reply synchronously before releasing the untransferred slot) → ACP
events stream back through `handleAgentEvent()` → SSE.

**A user cancels a task**: `POST /api/v1/tasks/:id/cancel` → after the HTTP
`ops` entry check, the route calls `TaskOps.cancel()` → `TaskHost.cancel()`
checks task existence (or linked remote child for user callers, or external
parent ownership for host callers) and cancels only an already-running
execution, with no agent warm-up → the existing cancellation state machine and
SSE behavior apply. Unlike MCP cancellation, user cancellation does not write
agent cancellation audit rows.

**An agent dispatches to a child** (`task_send`): MCP → `TaskOps.send()` →
`TaskHost.send()` → for local targets, delivery and source projection commit
atomically in one transaction and drain after commit; for linked remote
targets, one atomic outbox enqueue commits message, source audit, delivery, and
outbox entry; an obligation account opens when delivered to a direct child.

**An agent asks for permission**: a `permission_request` event is persisted,
broadcast, and pushed → `POST /api/v1/tasks/:id/permissions/:reqId` calls
`TaskOps.respondPermission()` → `src/host/local/task-permissions.ts` captures
the pending record and its original transport before lazily reading the body,
and answers through that captured transport.

## Module boundaries

ESLint's `no-restricted-imports` and `no-restricted-syntax` enforce static
dependency boundaries with zero exceptions:

- **Entrypoints (`src/http/**`, `src/mcp/**`)**: cannot import each other,
  `src/commands/**`, `src/store/**`, `src/task/**`, or `src/host/**`. Both
  depend on `src/api/index.ts`, `src/contracts/index.ts`, and pure shared
  helpers; `src/mcp/tools.ts` also imports the pure history wire formatters
  (`toTaskQueryWire`, `toTaskReadWire`) from `src/task-history.ts`.
- **Commands (`src/commands/**`)**: closed allowlist directory covering both
  `TaskOps` and `DirectoryOps`. Files in `src/commands/` may only import sibling
  `./*.ts` files, `../api/index.ts`, `../host/api.ts`, and the audited
  leaves `../shared/task-title.ts` and `../shared/task-relations.ts` (each locked
  to zero imports).
  `store/`, `task/`, concrete `host/` modules, entrypoints, dynamic `import()`,
  `require()`, and `TSImportType` are all banned. Only `src/server.ts` (and
  tests) may import `src/commands/index.ts`, which exposes
  `createTaskOps(host: TaskHost)` and `createDirectoryOps(host: DirectoryHost)`.
- **Other Core modules (`src/*.ts`)**: receive only the neutral
  `src/host/api.ts` port and cannot import `src/host/index.ts` or concrete Host
  implementations, nor either entrypoint (except `src/server.ts`). Non-task
  orchestration (`inbox-ops.ts`, `system-ops.ts`, `share/routes.ts`,
  `core-services.ts`, egress) remains outside `src/commands/`.
- **Packages & Host (`store/`, `task/`, `api/`, `http/`, `mcp/`, `commands/`, `shared/sync/`, `host/`)**:
  every package directory exposes `index.ts` as its sole external entrypoint
  (`host/` exposes `host/api.ts` for Core and `host/index.ts` for composition
  and tests); submodules import sibling files directly and never back-import
  their own `index.ts`. `src/api/**` is neutral; `src/host/local/` and
  `src/host/remote/` cannot import each other; `src/host/remote/` cannot import
  Store or TaskManager; browser code in `public/js/**` cannot import `http/`,
  `mcp/`, `host/`, `store/`, `task/`, or `commands/`.

The rules cover nested paths and static value, type, and re-export imports. The
`src/commands/` lint boundary guards against accidental architectural drift, not
deliberate evasion (e.g. reaching a loader via `process`, or URL syntax
`?`/`#`/`%` in relative specifiers); those are out of scope. See
`eslint.config.js` for the exact rule definitions.

## Caller rules

Every method on `TaskOps` declares the exact caller subset it accepts
(`UserCaller`, `AgentCaller`) rather than accepting an untyped caller or
inferring peer meaning from a token scope:

| Command | Supported callers | Notes |
| --- | --- | --- |
| `listRestTasks` | `user` | REST bare array: active or archived, `source`/`agent` filters, recent-first, merges remote children of filtered local parents plus external-parent placeholders. |
| `list` | `agent` | MCP family view: generation-fenced, returns self/parent/direct children (including linked remote children), sorted by relation then id, no external-parent placeholders. |
| `getStatus`, `getDetail`, `getEvents` | `user` | Local REST reads. `getDetail` keeps cold vs `warm=1` distinct; `getEvents` serves projected feed events. Peer-specific relation authorization, where applicable to the lifecycle protocol, is explicit in that command rather than inferred from scope. |
| `getSnapshot` | `user` | Local-only cold/warm snapshot with streaming watermark and active buffers. |
| `query`, `read` | `agent` | MCP history index and raw seq read (includes thinking, enforces MCP wire byte budgets, routes linked remote children via owner event reconstruction). |
| `listPermissions`, `respondPermission` | `user` | Local-only pending permissions list and response through captured transport. |
| `setTitle`, `startBash`, `cancelBash`, `clear`, `compact`, `setConfig`, `submitPrompt`, `bootstrap` | `user` | Local-only interactive/lifecycle operations (including single-flight `bootstrap` Root ensure). |
| `archive`, `unarchive` | `user` | Local-only archive/unarchive (`unarchive` atomically detaches any external parent link and enqueues `child_left`). |
| `delete` | `user` | Local delete (with cascade remote-child delete when local task owns remote children). At entry, a matching external-parent edge plus authenticated token name fixes the request as a peer delete; otherwise it is a normal delete. |
| `createFromRest` | `user` | REST task creation wrapper: validates REST title/parent rules, defaults `source` to `"auto"`, delegates to routed `TaskHost.create()`. |
| `create` | `agent \| user` | Shared routed create: `agent` is generation-fenced and inherits from self; `user` defaults omitted/null parent to Root and classifies an explicit id by local live/tombstone/not-local facts. |
| `cancel` | `user \| agent` | Shared routed cancel: every caller takes the same path; a body with `kind` only describes the asking actor for audit, and an agent actor forwarded by a peer leaves the `target` row when the Task has an external-parent edge. Agent cancellation enforces generation fence and direct-child scope and records source/target audit. |
| `sendCollaborationMessage` | `user` | REST user collaboration message: arbitrary two live local tasks, deterministic id from `(token, opId)`, replay/conflict semantics, one-shot post-202 drain hook. |
| `send` | `agent` | MCP agent send: generation-fenced, direct family or linked remote child/external-parent targets only; local targets commit atomically and trigger local drain, whereas linked remote targets enqueue onto the link outbox without a local drain. |
| `update` | `agent` | MCP typed status update (`waiting`/`done`/`blocked`): generation-fenced, atomic `settleAgentUpdate`; `done` and `blocked` deliver a report (local drain or outbox enqueue) only when an account source or fallback parent exists, whereas `waiting` only records status and delivers no report. |

`DirectoryOps` lives alongside `TaskOps` in `src/commands/directory.ts` over the
neutral `DirectoryHost` port (`src/host/api.ts` → `src/host/directory.ts`); its
four methods (`listAgents`, `getAgent`, `probeAgent`, `listHosts`) accept
`AgentCaller` and are generation-fenced in `DirectoryHost`. They back the three
MCP directory tools (`agent_list`, `agent_get`, `host_list`), where `agent_get`
calls `getAgent` and conditionally follows up with `probeAgent` when options
have not yet been observed (`src/mcp/tools.ts`). Other non-task subsystems
remain explicitly outside `src/commands/`: inbox ingress and consume, task share
and public share viewer, streaming attachment uploads and signed downloads, file
viewer, link outbox/watch/apply, bearer SSE, `SystemService` (including
REST agent directory routes), agent reload, and egress projection.

## Entry mechanisms

Protocol-specific mechanics remain intentionally in `src/http/**` and
`src/mcp/**` rather than inside `TaskOps`:

- **Authentication & scope gates**: HTTP Bearer auth and `/api/v1/tokens`
  `admin` checks run in `src/http/index.ts` and
  `src/auth-middleware.ts`. MCP capability lookup, active-task check, and
  initialization-window refusal run in `src/mcp/server.ts` and
  `src/mcp/tools.ts`.
- **HTTP `ops` idempotency vs MCP retries**: raw-body buffering, request
  fingerprinting, in-flight coalescing, and 24-hour response replay run in
  `src/http/ops-adapter.ts` before route dispatch. MCP has no HTTP-style
  response replay — a repeated admitted invocation is evaluated anew (for
  example, `task_create` mints a fresh UUID per call), so an agent retrying the
  same tool call executes twice (an intentional entry-level difference).
- **Input parsing & lazy body reads**: JSON/Zod parsing stays in the HTTP and
  MCP entrypoints. The seven REST writes whose status-code precedence or race
  semantics depend on checking state / claiming a slot / capturing a lease
  before reading the body (`submitPrompt`, `setConfig`, `respondPermission`,
  `clear`, `compact`, `startBash`, `setTitle`) pass a neutral `readInput`
  callback; all other commands (including all MCP tools) receive already-parsed
  values synchronously with no extra input-acquisition microtask yield.
- **Pre-body availability gates & response seams**: `POST /api/v1/tasks`,
  `POST /api/v1/tasks/:id/create`, and `POST /api/v1/tasks/:id/messages` check
  `taskOps.executionAvailable` before
  reading the request body; `submitPrompt` uses a synchronous typed `respond`
  callback before releasing its slot; `compact` uses a synchronous `onAccepted`
  seam to emit 202 before background continuation errors; and
  `sendCollaborationMessage` returns a one-shot `afterResponse` drain hook.
- **Wire error presentation**: `TaskOps` commands in `src/commands/` normalize
  recognized task command failures into typed discriminated results carrying all
  caller-needed fields (only after rollback/cleanup; internal transactions and
  retry fences still throw to abort). `DirectoryOps` commands in
  `src/commands/directory.ts` pass `DirectoryHost` errors through unchanged; MCP
  directory tools format `DirectoryError` into agent-facing error text
  (`src/mcp/tools.ts`). HTTP routes map typed results to status codes and JSON
  bodies and keep their existing catches for unrecognized errors (directory
  errors, SQLite unique constraints, unexpected throws); MCP task tools map
  typed results to agent-facing error text (`src/mcp/create-errors.ts` and
  history error JSON) and let unrecognized errors and remote history
  transport/HTTP errors reach the MCP SDK verbatim.
