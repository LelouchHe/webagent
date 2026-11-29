# Server Architecture

The server holds WebAgent's logic. Clients stay thin: the browser and any other
REST client reach it through the HTTP API, and agents reach it through MCP
tools. The design principle is that **the server is neutral**: a capability
behaves the same whichever entrypoint invoked it, and the entrypoints only
parse, authenticate, and present.

This document describes the server **as it is built today**, including the
places where it is not yet neutral (see
[Where the server is not yet neutral](#where-the-server-is-not-yet-neutral)).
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
 |  auth, REST, SSE, static      |     |                                  |
 |  request boundary             |     |  capability token -> TaskCaller  |
 |  auth gate + /tokens admin    |     |  tool registration (mcp/tools.ts)|
 |  ops adapter (ops-adapter.ts) |     +----------------+-----------------+
 |  share / files sub-routers    |                      |
 |  /api/v1 & /api/beta handlers |                      |
 +---------------+---------------+                      v
                 |                      |
                 +----------+-----------+
                            |
                            v
                  TaskOps port (api/tasks.ts)
                            |
              +-------------+-------------+
              |                           |
              v                           v
      Local Task operations      Core create command
              |               (task-ops.ts)
              |                           |
              |                           v
              |                 one Host create port
              |                    (host selection)
              |                      /         \
              |                     v           v
              +----------------> LocalHost   RemoteHost
                                      |           |
                                      v           v
 +--------------------------------------------------------------------------+
 | Domain core                                                              |
 |  TaskManager (task/): tasks, prompts, buffers, deliveries,               |
 |    bash processes, rotation, deletion                                    |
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

 Host layer (src/host/remote/): outbound connections to other instances
```

MCP task commands, the general REST task-create entry, and REST task cancellation
reach the domain core through the same `TaskOps` port instance. Creation's
shared Core command receives `{ agentId, host? }`, authorizes the
caller, then calls one injected Host create port exactly once. The Host
implementation alone selects LocalHost or RemoteHost; neither HTTP nor MCP nor
Core chooses a concrete adapter. The MCP list/history/send router also resolves
linked remote children there. The other REST routes call the neutral Core
services in `api/task-services.ts` (prompt, mutations, reads, permissions,
bash, compact), which use `TaskManager` and the Store directly rather than the
Host port. The agent directory is served by `DirectoryOps`
(`host/directory.ts`), which routes local or remote and runs the injected Core
authority gate. Shared commands retain each entrypoint's request, authorization,
audit, and response presentation.

## Entrypoints

### HTTP

`createRequestHandler()` in `src/http/index.ts` owns the HTTP dispatcher and
handles requests in this order. The composition root injects the shared
`TaskOps` instance; the `POST /api/v1/tasks` and task cancel branches parse and
present REST data while calling that port once.

1. **MCP** — `/mcp` is claimed first; that endpoint authenticates with its own
   per-session capability, not with a Bearer token.
2. **Auth gate** — any `/api/**` path outside the public whitelist in
   `src/auth-middleware.ts` requires a Bearer token. A `host`-scope token is
   further limited to its explicit connection, task read, create, cancel,
   delete, and dispatch allowlist; `/api/v1/tokens` writes also enforce
   `admin` scope here before idempotency replay.
3. **HTTP `ops` idempotency adapter** (`src/http/ops-adapter.ts`) — handles
   `X-Client-Op-Id` across `/api/**` writes before sub-routers run: rejects
   unsupported credential/upload routes (`400 op_id_not_supported`) and
   malformed/duplicate headers (`400 invalid_op_id`), passes headerless writes
   and fact-based routes straight through, and deduplicates all other writes
   through `OpsStore` (`src/store/ops.ts`, 24h TTL) and in-flight coalescing.
4. **Share routes** (`src/share/routes.ts`) — public viewer paths and owner
   share endpoints, claimed before the generic API branch.
5. **File routes** (`src/http/files.ts`) — task-less, read-only access to
   local paths (`/api/v1/files/{info,list,content}`); `content` is served only
   through an HMAC-signed URL.
6. **`/api/v1` and `/api/beta` routes** — tasks, messages, permissions, config,
   recent paths, tokens, bash, attachments, SSE streams, inbox, push, and the
   rest of the [API Reference](../api.md).
7. **Static files** — the app shell and hashed bundles; HTML entrypoints are
   registered in `HTML_ENTRYPOINTS`.

`withRequestErrorBoundary()` (`src/request-boundary.ts`) wraps the handler so a
malformed request or an unexpected throw answers with an error instead of
crashing the process. An `EventSource` cannot send a header, so SSE streams
authenticate with a short-lived single-use ticket minted by
`POST /api/v1/sse-ticket` (`src/sse-ticket.ts`). Token, ticket, signed-URL, and
CSP rules are in [Security](../security.md).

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
PushService, ClientRegistry, AuthStore, TicketStore, and HostRegistry, wires the
broadcast callbacks, creates the LocalHost `TaskOps`, the Host create selector, and the Core create
command, injects that same routed
instance into the HTTP router and MCP entry factory, builds the request
handler, and creates one transport per agent with its event listener. It also
owns graceful shutdown. `src/startup-checks.ts` and `src/preflight.ts` run
before any of this on every launch path, and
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
   reject list (/tokens, /sse-ticket, /attachments) ──────► 400 op_id_not_supported
   empty / >128 / duplicate physical header ──────────────► 400 invalid_op_id
   bypass list (/tasks, /tasks/:id/messages, /link/entries)► run fact-based handler
   read full body (abort before EOF → close, no claim)
   key = opIdentity(OPS_NAMESPACE, host:<n>|token:<n>, opId)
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
Store keeps a thin delegate; the route never imports `src/store/`. Unlike the
multi-host collaborators above, `CollaborationMessagesStore` opens its own
transaction:

```text
 http/index.ts   authentication and route scope (401/403)
        │ dispatch
        ▼
 http/collaboration-messages-route.ts
   host-scope token → 403; X-Client-Op-Id present but invalid → 400; body shape → 400
   messageId = opIdentity(fixed ns, token:<authenticated name>, opId) | random if no header
        │ store.createOrReplayCollaborationMessage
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
- **Agent reload**: `bridge.restart()` kills and re-spawns the agent subprocess without restarting the server. Cancels active prompts, flushes buffers, cleans up state. Tasks restore lazily via `ensureResumed()`. Triggered by `/reload` slash command or `POST /api/v1/agents/reload`. Retries start 3× with exponential backoff.
- **Task restore**: `bridge.loadSession()` restores ACP context after server restart, preferring advertised `session/resume` over advertised `session/load`. Capability gates come from `InitializeResponse.agentCapabilities`, with resume/retirement under `sessionCapabilities`; neither restore capability means a user-actionable failure, never a fresh session. During restore, `restoringTasks` Set suppresses duplicate transcript storage/broadcast.
- **Silent sessions**: The bridge's silent-session variant suppresses normal UI events for internally created sessions and for the temporary text capture behind compact summarization. Silence is an execution property, not a creation property: a session mapped to a real Task is never silent, so a persisted, user-visible Task keeps streaming and persisting from its first prompt. Suppressing a Task's *creation announcement* is a separate decision (`announce: false`, used by inbox consume); it must not also mute the execution. `promptForText` restores whatever silence a session already had instead of unmuting it when the capture ends. Automatic task-title generation was removed; titles come from creation (`+<title>`, `/rename`) or default to the task id.

## Events and egress

`AgentBridge` emits `AgentEvent`s. `handleAgentEvent()` in
`src/event-handler.ts` is the single consumer: it aggregates streamed chunks,
persists events to the Store, updates `TaskState`, and hands frames to the
`SseManager`. `PushService` receives the notifiable events.

- **SSE** — `SseManager.broadcast()` sends an ephemeral event to every global
  client; committed persisted rows use the outer-commit feed path, and there is
  no per-task SSE filter. A named heartbeat frame every 15 seconds keeps
  proxies from closing idle streams and re-checks token revocation.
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
  `POST /api/v1/tokens`, `POST /api/v1/sse-ticket`, and
  `POST /api/v1/tasks/:id/attachments` reject `X-Client-Op-Id` with `400`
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

**A browser creates a task** (`/new`, `+`): `POST /api/v1/tasks` → the narrow
HTTP entry parses its REST fields and calls `TaskOps.create()` with a user caller,
explicit parent, and independent inheritance source → the Core command parses
the target coordinate and calls the one Host create port → Host selects
LocalHost → LocalHost chooses the target agent, resolves its transport, and calls
`TaskManager.createTask()` → the task row, binding, and creation record are
persisted → `task_created` is broadcast.

**A browser or agent creates a remote task** (`agent@host` in UI, split fields
on the wire): both entrypoints
call the same `TaskOps.create()` → the Core command validates the initiating
caller/parent, produces `{agentId, host}`, and calls the one Host create port →
Host selects RemoteHost → RemoteHost re-checks through the Core-supplied fence,
performs one request through the configured Host connection and returns the
effective `task` plus optional `session` result → the peer
executes its existing `POST /api/v1/tasks` as a Host-scoped caller → a Task,
empty execution binding, and external-parent link commit without ACP → the
initiator records only its child link and preserves the REST or MCP response
shape. The owner request carries a short agent id and therefore enters LocalHost
without another remote dispatch.

**An agent creates a task** (`task_create`): MCP → the same
`TaskOps.create()` command with an agent caller → Core validates the
generation-fenced principal, resolves the structured target, and calls the same
Host create port → Host selects LocalHost for a short agent id → LocalHost
resolves cwd relative to the caller and calls `TaskManager.createTask()` →
the caller's transcript records the creation.

**A user sends a prompt**: `POST /api/v1/tasks/:id/prompt` → the route reserves
the task's submission slot, resolves its execution (resuming it if needed), and
submits through `AgentBridge` → ACP events stream back through
`handleAgentEvent()` → SSE.

**A user cancels a task**: `POST /api/v1/tasks/:id/cancel` → after the HTTP
`ops` entry check, the route checks task existence → `TaskOps.cancel()` resolves only an
already-running execution, with no agent warm-up → the existing cancellation
state machine and SSE behavior apply. Unlike MCP cancellation, this user command
does not write agent cancellation audit rows.

**An agent dispatches to a child** (`task_send`): MCP → `TaskOps.send()` → the
message and its delivery are committed → the recipient is kicked → the
delivery is drained into the child's next turn, and an obligation account opens
when it is handed over.

**An agent asks for permission**: a `permission_request` event is persisted,
broadcast, and pushed → `POST /api/v1/tasks/:id/permissions/:reqId` answers
through the transport that holds the pending request.

## Module boundaries

ESLint's `no-restricted-imports` enforces direct static dependencies:
`src/http/**` and `src/mcp/**` cannot import each other, `src/store/**`,
`src/task/**`, or `src/host/**` (zero exceptions); entrypoints depend only on
neutral `src/api/index.ts` contracts. Core receives only the neutral
`src/host/api.ts` port and cannot import `src/host/index.ts` or concrete Host
implementations. Core and host modules cannot import either entrypoint except
in the assembly root (`src/server.ts`). All package directories (`store/`,
`task/`, `api/`, `http/`, `mcp/`, `shared/sync/`) expose `index.ts` as their
sole external entrypoint, and `host/` exposes `host/api.ts` (Core port) and
`host/index.ts` (composition root/tests); internal submodules import sibling
files directly and never back-import their own `index.ts`. `src/api/**` is
neutral; `src/host/local/` and `src/host/remote/` cannot import each other;
`src/host/remote/` cannot import Store or TaskManager; browser code in
`public/js/**` cannot import `http/`, `mcp/`, `host/`, `store/`, or `task/`.
The rules cover nested paths and static value, type, and re-export imports.
See `eslint.config.js` for the exact scope of the rules.

## Where the server is not yet neutral

- **Two command surfaces.** MCP goes through `TaskOps` and `DirectoryOps`.
  REST handlers depend only on the neutral Core services in `api/` (zero ESLint
  exceptions), but those services call `TaskManager` and the Store directly;
  only task creation and cancellation share `TaskOps` and the Host port with
  MCP. The prompt service orchestrates reserve, resume, submit, and release
  through several `TaskManager` calls.
- **Entry-specific behavior.** Creating a task applies intentionally different
  caller defaults inside the shared command. Cancellation deliberately keeps
  MCP parent/child authorization, generation fencing, and source/target audit
  separate from REST's bearer authorization and existing replay/no-audit path.
- **Entry-specific mechanisms.** Request idempotency lives at the HTTP wire
  boundary (`ops` keyed by authenticated caller and op id, plus fact-based ids
  on create, collaboration messages, and link entries); errors have two
  presentations.

[Multi-host](multi-host.md) describes the direction: every entrypoint converges
on one server interface, below which execution is dispatched to the local
instance or another one.
