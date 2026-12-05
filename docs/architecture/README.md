# Architecture

WebAgent is a thin-client, heavy-server system. Three kinds of callers reach a
WebAgent instance, every caller enters through a thin entrypoint, and one neutral
server behind those entrypoints holds the logic. Instances can link to each
other, so a task may run on another machine and still be addressed the same way.

## Principle

- **External interfaces stay stable.** Clients use the HTTP API (REST + SSE),
  agents use MCP tools, and peer instances use owner-issued `api` credentials
  on the same HTTP API. Each surface is shaped for its caller, and none needs
  to know how the server works inside.
- **The server is neutral.** An entrypoint only parses input, authenticates the
  caller, and presents the result. The same capability behaves the same no
  matter which entrypoint reached it.
- **Remote equals local.** Where a task runs is the server's concern. A
  cross-host operation behaves like the same operation on one host; the network
  adds one more way to fail, nothing else.
- **Mechanism, not policy.** The server guarantees facts and documents effects;
  how and when to use them belongs to clients, skills, prompts, and
  configuration.
- **REST is the base surface.** Clients and peer instances both use the HTTP
  API; MCP is an adapter for agents over the same core. One contract
  (`contracts/`) defines requests, responses, and shared values, and the
  shared sync model is the basis of the client SDK.

## The whole system

```text
  Browser / REST clients        ACP agents (in a Task)         Peer WebAgent instance
          |                             |                     (hub or owner of a Task)
          | REST + SSE                  | MCP tools                     |
          | bearer token                | per-execution capability     | api bearer token
          v                             v                               v
 +---------------------------------------------------------------------------------+
 | Entry          http/  (REST, SSE feed, auth gate, ops idempotency, static)      |
 |                       task routing layer: task id local -> below;             |
 |                       elsewhere -> raw forward down a child edge (host/remote) |
 |                mcp/   (capability -> caller, tool registration)                 |
 |                       parse, authenticate, present -- no business logic         |
 +---------------------------------------------------------------------------------+
 | Neutral API    api/        TaskOps (every task command), DirectoryOps,          |
 |                            SystemService, ports, DTOs                           |
 |                contracts/  OpenAPI 3.1 + JSON Schema -> generated Zod / TS      |
 +---------------------------------------------------------------------------------+
 | Core           commands/   TaskOps: authorize, decide, normalize results;       |
 |                            one routed TaskHost call per command (lint-closed)   |
 |                system-ops, inbox-ops, share, obligations, execution authority   |
 +---------------------------------------------------------------------------------+
 | Host ports     host/api.ts   TaskHost port; host/tasks.ts routes local | remote |
 |        +-------------------------------+   +-----------------------------------+|
 |        | host/local/                   |   | host/remote/                      ||
 |        |   task-reads / writes /       |   |   HostConnection: request + link  ||--+
 |        |   lifecycle / prompt / ...    |   |   forward: raw REST by task id    ||  |
 |        |   routing / sse-facts         |   |   sse-relay: upstream per edge    ||  |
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
            peer instance's Entry (same HTTP API, peer relation facts)  <-------------+
```

`src/server.ts` is the only composition root: it builds each layer and injects
it into the one above. ESLint (`no-restricted-imports`) enforces the direction
with zero exceptions; see [Module boundaries](server.md#module-boundaries).

| Layer | Does | Does not |
| --- | --- | --- |
| Entry (`http/`, `mcp/`) | Parse, authenticate, map errors to the wire, HTTP idempotency (`ops`), MCP capability/init checks | Import Core commands, Host, Store, or Task code; decide domain policy |
| Neutral API (`api/`, `contracts/`) | Define `TaskOps` / `DirectoryOps` / `SystemService` interfaces, DTOs, and the wire schema once | Hold behavior or import implementations |
| Core commands (`commands/`) | Authorize caller-level rules, apply pure domain decisions, normalize recognized failures at the command boundary, delegate each command to one routed `TaskHost` or `DirectoryHost` call | Import `store/`, `task/`, concrete `host/` implementations, or arbitrary top-level modules (ESLint closed allowlist) |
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
 REST --> routing layer --(task local)--> Core (authorize, rules) --> Host port --> local
                     \--(elsewhere)--> same raw request to a child edge's peer
                                       (peer routes and runs the same path locally)
 MCP  --> Core --> Host port --> local, or remote: explicit request along a direct edge
```

Both REST task routes and MCP task tools reach Core through the single `TaskOps`
command surface (`src/commands/`), and each command executes through exactly one
routed `TaskHost` port call (`src/host/api.ts`) whose local implementation lives
in `src/host/local/` and whose existing remote branches live in `src/host/tasks.ts`
and `src/host/remote/`. The MCP agent directory (`DirectoryOps`) follows the
same two-layer pattern: `src/commands/directory.ts` delegates each method to the
neutral `DirectoryHost` port (`src/host/api.ts`), and `src/host/directory.ts`
enforces caller generation authority before routing local or remote. REST agent
list/get/probe routes go through `SystemService`, alongside other non-task
capabilities (inbox, share, uploads/downloads, file viewer, link sync,
bearer SSE) outside `src/commands/`. See
[Request paths](server.md#request-paths).

**An event** (agent output):

```text
 ACP process --> AgentBridge --> event-handler --> Store (raw event) + TaskState
             --> at outer commit: projection (delivery status, labels, signed URLs)
             --> SSE feed to clients        (and Web Push when nobody is looking)
             --> scoped SSE to parent hosts (each remote child edge subscribes;
                 frames relayed raw up the task's ancestor path)
             --> link outbox to a peer      (collaboration messages, receipts, notices)
```

Stored events stay raw; display-only labels and fresh signed URLs are added at
egress. See [Events and egress](server.md#events-and-egress) and
[Client Architecture](client.md).

**Across hosts**: the machine holding an edge's parent is a client of the
machine holding its child, in exactly three ways. State that must not be lost
(messages, reports, receipts, notices) travels on the **link**, committed
locally first and delivered in order. Commands are a **request** (explicit MCP
calls, or browser REST forwarded raw by task id) with three outcomes: success,
rejected, or unknown. Live events come up the **SSE relay**, one scoped
subscription per remote child edge. See
[Multi-host](multi-host.md#three-paths-for-every-remote-call).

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

## Caller rules

Every `TaskOps` command declares the explicit subset of callers it supports
(`user`, `agent`) rather than treating all callers interchangeably or
fabricating a user fallback for peer credentials. Commands with distinct
product semantics — REST vs MCP task listing, event/history reads, and
collaboration message sending — remain separate commands on `TaskOps`; shared
commands (`create`, `cancel`, `delete`, `getStatus`, `getDetail`, `getEvents`)
apply explicit caller-typed rules inside the Host operation. See
[Caller rules](server.md#caller-rules).

## Entry mechanisms

Mechanisms that belong to a wire protocol stay in the entrypoints by design:
HTTP bearer/scope authentication, the HTTP `ops` idempotency adapter, JSON/Zod
request parsing (including lazy body reading on the seven routes whose
pre-body checks govern status precedence), wire error presentation, and MCP
capability / initialization-window checks. See
[Entry mechanisms](server.md#entry-mechanisms).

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
