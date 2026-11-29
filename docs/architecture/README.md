# Architecture

WebAgent is a thin-client, heavy-server system. Three kinds of callers reach a
WebAgent instance, every caller enters through a thin entrypoint, and one neutral
server behind those entrypoints holds the logic. Instances can link to each
other, so a task may run on another machine and still be addressed the same way.

## Principle

- **External interfaces stay stable.** Clients use the HTTP API (REST + SSE),
  agents use MCP tools, and peer instances use a host-scoped slice of the same
  HTTP API. Each surface is shaped for its caller, and none needs to know how
  the server works inside.
- **The server is neutral.** An entrypoint only parses input, authenticates the
  caller, and presents the result. The same capability behaves the same no
  matter which entrypoint reached it.
- **Remote equals local.** Where a task runs is the server's concern. A
  cross-host operation behaves like the same operation on one host; the network
  adds one more way to fail, nothing else.
- **Mechanism, not policy.** The server guarantees facts and documents effects;
  how and when to use them belongs to clients, skills, prompts, and
  configuration.

## The whole system

```text
  Browser / REST clients        ACP agents (in a Task)         Peer WebAgent instance
          |                             |                     (hub or owner of a Task)
          | REST + SSE                  | MCP tools                     |
          | bearer token                | per-execution capability     | host-scoped token
          v                             v                               v
 +---------------------------------------------------------------------------------+
 | Entry          http/  (REST, SSE feed, auth gate, ops idempotency, static)      |
 |                mcp/   (capability -> caller, tool registration)                 |
 |                       parse, authenticate, present -- no business logic         |
 +---------------------------------------------------------------------------------+
 | Neutral API    api/        service interfaces and DTOs (TaskOps, DirectoryOps,  |
 |                            Task*Service, SystemService, ports)                  |
 |                contracts/  OpenAPI 3.1 + JSON Schema -> generated Zod / TS      |
 +---------------------------------------------------------------------------------+
 | Core           task-ops, task-mutations / task-reads / task-prompt / task-bash, |
 |                system-ops, inbox-ops, obligations, execution authority          |
 |                       authorize, decide, record caller-side facts               |
 +---------------------------------------------------------------------------------+
 | Host ports     host/api.ts   neutral ports; Core never sees which side runs it  |
 |        +-------------------------------+   +-----------------------------------+|
 |        | host/local/                   |   | host/remote/                      ||
 |        |   run here                    |   |   HostConnection: request + link  ||--+
 |        +---------------+---------------+   +-----------------------------------+|  |
 +------------------------|--------------------------------------------------------+  |
 | Execution & storage    v                                                        |  |
 |   task/      TaskManager: tasks, prompts, deliveries, buffers, bash, rotation   |  |
 |   AgentRegistry -> ExecutionAdapter -> AgentBridge (one ACP process per agent,  |  |
 |                  started on demand)                                             |  |
 |   store/     SQLite: tasks, raw ACP events, deliveries, link outbox, ops        |  |
 +---------------------------------------------------------------------------------+  |
 | Egress   event-handler -> Store -> projection at commit -> SSE feed / link feed |  |
 +---------------------------------------------------------------------------------+  |
                                                                                      |
            peer instance's Entry (same HTTP API, host scope)  <----------------------+
```

`src/server.ts` is the only composition root: it builds each layer and injects
it into the one above. ESLint (`no-restricted-imports`) enforces the direction
with zero exceptions; see [Module boundaries](server.md#module-boundaries).

| Layer | Does | Does not |
| --- | --- | --- |
| Entry (`http/`, `mcp/`) | Parse, authenticate, map errors to the wire, HTTP idempotency (`ops`) | Import Core, Host, Store, or Task code; decide anything |
| Neutral API (`api/`, `contracts/`) | Define service interfaces, DTOs, and the wire schema once | Hold behavior or import implementations |
| Core | Authorize the caller, apply domain rules, record caller-side facts | Import concrete Host implementations (only `host/api.ts`) |
| Host (`host/`) | Run an operation here (`local/`) or on a peer (`remote/`) and return the fact | Choose policy; `local/` and `remote/` never import each other; `remote/` never touches Store or TaskManager |
| Execution & storage | Run ACP processes, persist raw events and facts | Know which entrypoint asked |
| Egress | Project stored events at commit time and publish them | Rewrite stored events (security-sensitive fields stay raw) |

## Core nouns

| Term | Meaning |
| --- | --- |
| **task** | The stable product entity: a conversation with an agent, its event log, and its place in the task tree. |
| **current execution binding** | The one `(agent, ACP session)` pair that executes a task now. Replaceable; a task has at most one. |
| **execution environment** | One configured agent's process and what dies with it (config schema cache, identity). Started on demand, none at boot. |
| **agent** | A configured ACP CLI (`[agents.<id>]`). Discoverable through the agent directory. |
| **host** | Another WebAgent instance configured under `[hosts.<name>]`. |
| **link** | The durable connection between two instances for one task relation: an ordered outbox, a feed, and receipts. |

Full definitions: [Vocabulary](../vocabulary.md).

## Three flows

**A command** (create, cancel, send, read, directory lookup):

```text
 REST / MCP --> Core (authorize, rules) --> Host port --> local: TaskManager / Store
                                                     \--> remote: request to the peer's REST
                                                          (peer runs the same path locally)
```

MCP reaches Core through `TaskOps`. REST reaches the Core services in
`api/task-services.ts`; task create and cancel go through the same `TaskOps` and
Host port, so a remote target is handled in one place. The agent directory
(`DirectoryOps`) is the one Host-layer entry: `host/directory.ts` routes local or
remote and runs the same Core authority gate, injected at composition. See
[Request paths](server.md#request-paths).

**An event** (agent output):

```text
 ACP process --> AgentBridge --> event-handler --> Store (raw event) + TaskState
             --> at outer commit: projection (delivery status, labels, signed URLs)
             --> SSE feed to clients        (and Web Push when nobody is looking)
             --> link outbox to a peer      (collaboration messages, receipts, notices)
```

Stored events stay raw; display-only labels and fresh signed URLs are added at
egress. See [Events and egress](server.md#events-and-egress) and
[Client Architecture](client.md).

**Across hosts**: a hub and an owner talk in exactly two ways. State that must
not be lost (messages, reports, receipts, notices) travels on the **link**,
committed locally first and delivered in order. Everything else is one
**request** with three outcomes: success, rejected, or unknown. See
[Multi-host](multi-host.md#two-paths-for-every-remote-call).

## Contracts and the client SDK

- **One wire contract.** `contracts/openapi.json` and `contracts/schemas/*.json`
  are the single source for REST, the SSE feed, and the peer link. Zod schemas
  and TypeScript types are generated from them (`npm run codegen`), and the
  bundled document is served at `GET /api/v1/openapi.json`. See
  [API Reference](../api.md).
- **One client sync primitive.** `src/shared/sync/` provides request (op id,
  bounded retry, three outcomes), feed consumption (ordered positions,
  catch-up), and the outbox. The browser, the peer `HostConnection`, and future
  SDK clients use the same code. See
  [`src/shared/sync/README.md`](../../src/shared/sync/README.md).

## Where the server is not yet neutral

- **Two shapes of command surface.** MCP calls `TaskOps` / `DirectoryOps`. REST
  calls the Core services, which use `TaskManager` directly; only task create
  and cancel share `TaskOps` and the Host port with MCP.
- **Entry-specific behavior inside shared commands.** Create applies different
  caller defaults; cancel keeps MCP parent/child authorization, generation
  fencing, and audit separate from REST's bearer authorization.
- **Entry-specific mechanisms.** HTTP idempotency (`ops`) lives at the HTTP
  boundary; errors have a REST and an MCP presentation.

[Server Architecture](server.md#where-the-server-is-not-yet-neutral) keeps the
details.

## Parts

| Part | Document | Covers |
| --- | --- | --- |
| Client entry | [Client Architecture](client.md) | The browser client: modules, connection lifecycle, data flow, task switching, event handling |
| Agent entry | [MCP](mcp.md) | The MCP endpoint: how an agent reaches it, how the caller is authenticated, what the entry does |
| Server | [Server Architecture](server.md) | Entrypoints, domain core, execution, events and egress, cross-cutting mechanisms, request paths, module boundaries |
| Multi-host | [Multi-host](multi-host.md) | Linked instances: addresses, link transport, requests, create / read / dispatch / cancel / delete across hosts, agent directory |

## Document map

| Part | Reference documents |
| --- | --- |
| Client entry | [API Reference](../api.md), [Features](../features.md), [Task UX](../task-ux.md), [Slash Menu](../slash-menu.md), [Streaming Render Performance](../performance.md), [Agent image rendering](../image-rendering.md) |
| Agent entry | [Task MCP Control Plane](../task-mcp.md) (tool reference), [Task Manual](../task-manual.md), [Task Examples](../task-examples.md) |
| Server | [Task Lifecycle](../task-lifecycle.md), [Task Obligations](../task-obligations.md), [Database Schema](../schema.md), [ACP Integration](../acp.md), [Attachments](../uploads.md), [Messages / Inbox](../messages.md), [Share Links](../share.md), [Security](../security.md) |
| All parts | [Implementation Invariants](../implementation-invariants.md), [Vocabulary](../vocabulary.md), [Known Issues](../known-issues.md) |
| Operations | [Configuration & Operations](../configuration.md), [Auto-Start on Boot](../autostart.md), [Development](../development.md) |
